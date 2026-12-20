import { DEFINITE_REJECTION_STATUSES, JiraError, LONGEST_ISSUE_REF, isNeedsAuthenticationError, type AdfDoc, type IssueBinding, type IssueRef, type JiraClient } from "../adapters/jira";
import { VERDICT_LABELS } from "../engine/explain";
import { verdictGroup } from "../engine/group";
import { InputError, NotFoundError, type Actor, type AppDeps } from "./assessment";
import { wasMadeUnderTheCurrentRules } from "./evaluate";
import { instantAfter } from "./instant";
import { remediationLabel } from "./remediation-label";
import { ConcurrencyError, KEYS, LIMITS, assertBelowLimit, assertStorable, type Repository } from "./repository";
import { getFindingState } from "./revalidate";
import { FindingSchema, type FindingState, type Remediation, type SpecLabel } from "./types";

type SpecContext = { label: SpecLabel; sourceVersion: string; targetVersion: string };

// Every text of a work item is the plan's.
function specTextOf(spec: SpecContext): string {
  const versions = `${spec.sourceVersion} → ${spec.targetVersion}`;
  switch (spec.label) {
    case "PUBLISHED":
      return `US Core ${versions}`;
    case "SYNTHETIC":
      return `Synthetic specification ${versions}`;
    case "CUSTOM":
      return `Custom specification ${versions} (source not verified)`;
  }
}

function paragraph(text: string): unknown {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function bulletList(items: string[]): unknown {
  return { type: "bulletList", content: items.map((item) => ({ type: "listItem", content: [paragraph(item)] })) };
}

export function buildRemediationIssue(
  state: FindingState,
  context: { spec: SpecContext },
  correlationKey: string,
): { summary: string; description: AdfDoc; labels: string[]; binding: IssueBinding } {
  const { finding, live } = state;
  // The group of the live verdict decides, as the page shows it. The recorded one may be behind.
  if (verdictGroup(live.verdict) !== "NEEDS_ACTION") {
    throw new InputError("Only findings that need action can get a work item.");
  }
  const element = finding.elementId.slice(finding.elementId.indexOf(".") + 1);
  const summary = live.verdict === "CONFLICT" ? `Resolve ${element} conflict in ${finding.artifactName}` : `Revalidate ${element} for ${finding.artifactName}`;
  const description: AdfDoc = {
    type: "doc",
    version: 1,
    content: [
      paragraph(`Created by ContextGuard from a migration assessment (${specTextOf(context.spec)}).`),
      bulletList([
        `Claim: ${finding.elementId} on artifact ${finding.artifactName}`,
        `Artifact revision: ${live.artifactHash.slice(0, 12)}`,
        `Verdict: ${VERDICT_LABELS[live.verdict]} — ${live.explanation}`,
        // The text for a finding that has no evidence.
        `Evidence: ${live.evidenceIds.length === 0 ? "none recorded" : live.evidenceIds.join(", ")}`,
      ]),
      { type: "paragraph", content: [{ type: "text", text: "Acceptance criteria", marks: [{ type: "strong" }] }] },
      bulletList([
        "Update the synthetic artifact so it satisfies the target rule.",
        "Run the selected check in ContextGuard.",
        "This finding resolves only when a passing check is recorded for the current artifact revision. Moving this work item to Done does not resolve it.",
      ]),
    ],
  };
  return {
    summary,
    description,
    labels: ["contextguard", remediationLabel(correlationKey)],
    // What the issue property says, so that a label alone binds no issue to this finding.
    binding: { findingId: finding.id, correlationKey, artifactHash: live.artifactHash },
  };
}

// A create that began this long ago is no longer taken to be under way, and a create whose outcome
// is not known is searched for by its label after this long. A tenant test found a new issue by its
// label within a second, so both stay a minute.
export const PENDING_TIMEOUT_MS = 60_000;
export const RETRY_NOT_BEFORE_MS = 60_000;

// rejectionStatuses: the statuses with which Jira is known to have created nothing.
// noteUnsavedOutcome: Told the failure of a write that the caller does not get,
// because the error that asks for access leaves in its place. The resolver logs it.
export type RemediationDeps = AppDeps & {
  jira: JiraClient;
  newKey: () => string;
  rejectionStatuses?: ReadonlySet<number>;
  noteUnsavedOutcome: (failure: unknown) => void;
};

// Every text below is the plan's, including the recovery text. A text that the user is shown names the
// label of a work item and never an issue.
const ALREADY_BEING_CREATED = "A work item is already being created for this finding.";
const CHANGED_MEANWHILE = "The finding changed while the work item was being prepared. Reload and try again.";
const OTHER_RULES = "Re-import this assessment to use the current rules.";
// For the log only: the resolver shows a ConcurrencyError with the concurrency message.
const NO_WORK_ITEM_TO_CHECK = "This finding has no work item to check again.";

// The outcome of a create is not known, no issue of it was found, or its issue is not linked yet.
// The resolver shows the message as CONFLICT. cause: the failure that left the outcome open.
export class UncertainOutcomeError extends Error {
  readonly correlationKey: string;
  readonly retryNotBefore?: string;

  constructor(message: string, correlationKey: string, retryNotBefore?: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "UncertainOutcomeError";
    this.correlationKey = correlationKey;
    this.retryNotBefore = retryNotBefore;
  }
}

// More than one issue is bound to the work item, and the app links none of them.
export class MultipleMatchesError extends Error {
  readonly label: string;

  constructor(label: string) {
    super(`More than one work item has label ${label}. Delete the duplicates in Jira, then choose Check again.`);
    this.name = "MultipleMatchesError";
    this.label = label;
  }
}

// What a try with the key of an earlier one leaves when it made no issue. The earlier
// try may have made one, which is bound to the revision that the artifact had then, so the
// key and that revision stay, and the outcome is open from now.
function openAgain(earlier: { correlationKey: string; forArtifactHash: string }, since: string): Extract<Remediation, { state: "UNCERTAIN" }> {
  return {
    state: "UNCERTAIN",
    correlationKey: earlier.correlationKey,
    since,
    retryNotBefore: instantAfter(since, RETRY_NOT_BEFORE_MS),
    forArtifactHash: earlier.forArtifactHash,
  };
}

type PendingCreate = Extract<Remediation, { state: "PENDING_CREATE" }>;

// Another writer can store a new revision of the finding while a create
// is under way, such as a check by the CI gate, which keeps the remediation that it found. The
// outcome of the try is then written onto the latest revision while that revision still holds this
// try, so the verdict and the history of the other writer stay. When the finding moves on again
// meanwhile, the outcome is tried again, TRIES_OF_AN_OUTCOME times in all.
const TRIES_OF_AN_OUTCOME = 3;

function isThisTry(remediation: Remediation | undefined, theTry: PendingCreate): boolean {
  return (
    remediation?.state === "PENDING_CREATE" &&
    remediation.correlationKey === theTry.correlationKey &&
    remediation.startedAt === theTry.startedAt &&
    remediation.forArtifactHash === theTry.forArtifactHash
  );
}

// Whether the outcome was written. A finding that no longer holds this try has the outcome of
// another call, which is left as it is.
async function wroteTheOutcome(repo: Repository, findingId: string, theTry: PendingCreate, outcome: Remediation | undefined): Promise<boolean> {
  for (let tried = 1; ; tried += 1) {
    const latest = await repo.getFinding(findingId);
    if (latest === undefined || !isThisTry(latest.remediation, theTry)) {
      return false;
    }
    try {
      await repo.putFinding({ ...latest, remediation: outcome }, latest.revision);
      return true;
    } catch (error: unknown) {
      if (!(error instanceof ConcurrencyError) || tried === TRIES_OF_AN_OUTCOME) {
        throw error;
      }
    }
  }
}

// No create is promised to happen exactly once. A create whose outcome is open is looked for by its
// label, and made again only when the caller says so.
// The issue is given when CREATED is stored, and only then.
// Every path whose last write was stored asks at its end whether the project was
// reset meanwhile. So does the path that gives an issue and writes nothing.
// "Check again" asks with recoverOnly, and such a call never asks Jira to create. It
// gives the issue that is stored or that the search finds, and refuses a finding that has no work
// item: the view that offered the check is out of date. actor is in the signature of the plan; no
// record of a work item names who asked for it.
export async function createRemediation(
  deps: RemediationDeps,
  projectId: string,
  findingId: string,
  actor: Actor,
  opts?: { confirmCreateAnyway?: boolean; recoverOnly?: boolean },
): Promise<IssueRef> {
  const { repo, jira } = deps;
  const found = await getFindingState(deps, findingId);
  if (found === undefined) {
    throw new NotFoundError(`Finding ${findingId} is not stored.`);
  }
  const { state, assessment, mapping, source, target } = found;
  // The work item would describe a verdict of rules that this assessment was not made with.
  if (!wasMadeUnderTheCurrentRules(assessment.versions)) {
    throw new InputError(OTHER_RULES);
  }
  const { finding } = state;
  const stored = finding.remediation;
  const now = deps.now();
  const key = KEYS.finding(findingId);

  if (stored?.state === "CREATED") {
    // The work item was read from the generation that this call opened. After a reset
    // the project has another one, in which the same finding may have no work item.
    await repo.assertGenerationIsActive();
    return { id: stored.issueId, key: stored.issueKey };
  }
  // Stored times are in the canonical form, where an earlier instant is a smaller text.
  if (stored?.state === "PENDING_CREATE" && now < instantAfter(stored.startedAt, PENDING_TIMEOUT_MS)) {
    throw new ConcurrencyError(key, ALREADY_BEING_CREATED);
  }
  if (stored?.state === "UNCERTAIN" && now < stored.retryNotBefore) {
    throw new UncertainOutcomeError(
      `ContextGuard is still waiting for Jira search to catch up. Check again after ${stored.retryNotBefore}.`,
      stored.correlationKey,
      stored.retryNotBefore,
    );
  }

  const recoverOnly = opts?.recoverOnly === true;
  let correlationKey: string;
  if (stored === undefined) {
    if (recoverOnly) {
      throw new ConcurrencyError(key, NO_WORK_ITEM_TO_CHECK);
    }
    correlationKey = deps.newKey();
  } else {
    // The create may have made an issue: the one whose property holds what that create wrote.
    // A search that Jira could not answer in full fails, and nothing is
    // linked or created.
    const label = remediationLabel(stored.correlationKey);
    const issues = await jira.findIssuesByLabel(projectId, label, { findingId, correlationKey: stored.correlationKey, artifactHash: stored.forArtifactHash });
    if (issues.length > 1) {
      throw new MultipleMatchesError(label);
    }
    const issue = issues.at(0);
    if (issue !== undefined) {
      // The time at which the app came to know the issue, so that no check before it counts as a
      // check after the work item.
      const linked: Remediation = { state: "CREATED", correlationKey: stored.correlationKey, issueId: issue.id, issueKey: issue.key, createdAt: now, forArtifactHash: stored.forArtifactHash };
      await repo.putFinding({ ...finding, remediation: linked }, finding.revision);
      await repo.assertGenerationIsActive();
      return issue;
    }
    if (recoverOnly || opts?.confirmCreateAnyway !== true) {
      throw new UncertainOutcomeError(`No work item with label ${label} was found. If you are sure none was created, choose Create anyway.`, stored.correlationKey);
    }
    // The label of the first try, so that an issue of that try stays findable beside the new one.
    correlationKey = stored.correlationKey;
  }

  const pair = assessment.specPairs.find((candidate) => candidate.profileCanonical === mapping.profileCanonical);
  if (pair === undefined) {
    throw new NotFoundError(`The specification pair of finding ${findingId} is not stored.`);
  }
  // The live verdict is checked here, before anything is written or sent: buildRemediationIssue
  // refuses a finding that needs no action.
  const content = buildRemediationIssue(state, { spec: { label: pair.label, sourceVersion: source.version, targetVersion: target.version } }, correlationKey);
  // a create writes the finding twice, so both revisions have to be free before the
  // first is taken. Otherwise the issue would exist and the finding could never name it.
  assertBelowLimit(key, finding.revision + 1, LIMITS.maxRevisionsPerRecord);
  const forArtifactHash = state.live.artifactHash;
  // Of the records that this create can write, CREATED is the largest,
  // and all of it is known here but the id and the key of the issue. It is measured with the
  // longest that the adapter takes, so that Jira makes no issue that the finding has no room to
  // name. A time has one length in the canonical form.
  const largest: Remediation = { state: "CREATED", correlationKey, issueId: LONGEST_ISSUE_REF.id, issueKey: LONGEST_ISSUE_REF.key, createdAt: now, forArtifactHash };
  assertStorable(key, { ...finding, remediation: largest, revision: finding.revision + 2 }, FindingSchema);
  const theTry: PendingCreate = { state: "PENDING_CREATE", correlationKey, startedAt: now, forArtifactHash };
  // Of two calls that got here together, the repository lets one write (ConcurrencyError).
  await repo.putFinding({ ...finding, remediation: theTry }, finding.revision);

  // Jira and the repository share no transaction, so the finding is read again before Jira
  // is asked for anything. A new revision takes the work item of a first try away; no revision
  // is deleted. A try with the key of an earlier one leaves that key.
  const again = await getFindingState(deps, findingId);
  if (again === undefined || again.state.live.artifactHash !== forArtifactHash || verdictGroup(again.state.live.verdict) !== "NEEDS_ACTION") {
    await wroteTheOutcome(repo, findingId, theTry, stored === undefined ? undefined : openAgain(stored, deps.now()));
    await repo.assertGenerationIsActive();
    throw new ConcurrencyError(key, CHANGED_MEANWHILE);
  }

  let issue: IssueRef;
  try {
    issue = await jira.createIssue({ projectId, issueTypeId: await jira.pickIssueTypeId(projectId), ...content });
  } catch (error: unknown) {
    // A definite rejection: this try created nothing. The next call starts clean only
    // when the key was new. A try with the key of an earlier one says nothing about that one, whose
    // issue may exist where this caller cannot see it, so the key stays and the outcome stays open.
    const wasRejected = error instanceof JiraError && (deps.rejectionStatuses ?? DEFINITE_REJECTION_STATUSES).has(error.status);
    if (stored === undefined && wasRejected) {
      await wroteTheOutcome(repo, findingId, theTry, undefined);
      await repo.assertGenerationIsActive();
      throw error;
    }
    // After a rejection the open question is the earlier try, with its revision. Anything else
    // says nothing about whether this try made an issue, for the revision of now.
    const since = deps.now();
    const open = openAgain(stored !== undefined && wasRejected ? stored : { correlationKey, forArtifactHash }, since);
    const { retryNotBefore } = open;
    // Forge gets the error that asks for access, whatever the storage does.
    // The write of the open outcome is still tried; when it fails, PENDING_CREATE keeps the key,
    // and the failure is noted, not thrown. The generation is not asked about: this path claims no
    // success, and that read can fail too.
    if (isNeedsAuthenticationError(error)) {
      try {
        await wroteTheOutcome(repo, findingId, theTry, open);
      } catch (unsaved: unknown) {
        deps.noteUnsavedOutcome(unsaved);
      }
      throw error;
    }
    await wroteTheOutcome(repo, findingId, theTry, open);
    await repo.assertGenerationIsActive();
    throw new UncertainOutcomeError(`We could not confirm whether a work item was created. Check again after ${retryNotBefore}.`, correlationKey, retryNotBefore);
  }
  // The time at which Jira had answered. A change of the artifact during the create leaves
  // the work item with the revision that it was prepared for.
  const created: Remediation = { state: "CREATED", correlationKey, issueId: issue.id, issueKey: issue.key, createdAt: deps.now(), forArtifactHash };
  let linked: boolean;
  let unsaved: unknown;
  try {
    linked = await wroteTheOutcome(repo, findingId, theTry, created);
  } catch (error: unknown) {
    linked = false;
    unsaved = error;
  }
  if (!linked) {
    // The issue exists and the finding does not name it, so the call gives neither the issue nor
    // the failure of the write. The state stays PENDING_CREATE, unless another call has taken this
    // try over, and the label links the issue once the create is no longer taken to be under way:
    // the time at which it began and the timeout.
    // Who creates an issue cannot always see it (issue security), so
    // the text names the label and never the key. The generation is not asked about: a storage that
    // refused this write may refuse that read too, and its failure would take the place of what the
    // caller has to be told.
    const retryNotBefore = instantAfter(now, PENDING_TIMEOUT_MS);
    throw new UncertainOutcomeError(
      `A work item with label ${remediationLabel(correlationKey)} was created, but ContextGuard could not save the link yet. Choose Check again after ${retryNotBefore}.`,
      correlationKey,
      retryNotBefore,
      unsaved,
    );
  }
  await repo.assertGenerationIsActive();
  return issue;
}
