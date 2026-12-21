import { RUN_CHECK_ENVELOPE_BYTES, utf8Bytes } from "../app/payload-bytes";
import type { ResourceLine } from "../app/resource-intake";
import type { EvidenceRecord, SpecLabel } from "../app/types";
import type { VerdictGroup } from "../engine/group";
import type { SupportedClaim, SupportedInvariant } from "../engine/registry-data";
import type { Card, Change, ChangeClass, Constraint, EvidenceOrigin, MaxCard, Verdict } from "../engine/types";
import type { AssessmentListItem, FindingRow, Recovery, WorkItemView } from "../resolvers/views";

// This module imports only types and src/app/payload-bytes.ts, which imports nothing, so that the
// browser bundle reaches no Node built-in through it.

export const VERDICT_APPEARANCE: Record<Verdict, "success" | "removed" | "moved" | "default"> = {
  RETAINED: "success",
  VERIFIED: "success",
  CONFLICT: "removed",
  REVALIDATE: "moved",
  UNKNOWN: "default",
  NOT_APPLICABLE: "default",
};

export const SPEC_LOZENGES: Record<SpecLabel, string> = {
  PUBLISHED: "Published HL7 US Core",
  SYNTHETIC: "Synthetic specification",
  CUSTOM: "Custom specification (source not verified)",
};

// A version is named with "US Core" only where the specification is the published one.
export function specPrefix(label: SpecLabel): "US Core" | "Specification" {
  return label === "PUBLISHED" ? "US Core" : "Specification";
}

export function specHeading(spec: { label: SpecLabel; sourceVersion: string; targetVersion: string }): string {
  return `${specPrefix(spec.label)} ${spec.sourceVersion} → ${spec.targetVersion}`;
}

export const BASIS_SHORT: Record<EvidenceOrigin, string> = {
  SERVER_CHECK: "Server check",
  ADMIN_ATTESTED: "Admin-attested",
  SIMULATED: "Simulated",
};

// The first class says that the change is supported, not that it was evaluated.
export const CHANGE_CLASS_LABELS: Record<ChangeClass, string> = {
  MAPPED_SUPPORTED: "Supported changes on mapped claims",
  MAPPED_UNRESOLVED: "On mapped claims that need context",
  SUPPORTED_UNMAPPED: "Supported, but no claim is mapped",
  NOT_EVALUATED: "Not evaluated by ContextGuard",
};

const WORK_ITEM_TEXTS: Record<Extract<WorkItemView, string>, string> = {
  NONE: "—",
  PENDING: "Creating…",
  UNCERTAIN: "Status unknown",
  UNAVAILABLE: "Unavailable",
  DUPLICATE: "Multiple work items",
};

export function workItemText(workItem: WorkItemView): string {
  return typeof workItem === "string" ? WORK_ITEM_TEXTS[workItem] : workItem.key;
}

function cardinalityText({ min, max }: Card): string {
  return `${String(min)}..${String(max)}`;
}

const INVARIANT_VERBS = { INVARIANT_ADDED: "added", INVARIANT_REMOVED: "removed", INVARIANT_CHANGED: "changed" } as const;

export function describeChange(change: Change): string {
  switch (change.type) {
    case "CARDINALITY_CHANGED":
      return `${change.elementId}: ${cardinalityText(change.from)} → ${cardinalityText(change.to)} (${change.direction.toLowerCase()})`;
    case "CONDITION_CHANGED":
      return `${change.elementId}: required-when rule changed`;
    case "INVARIANT_ADDED":
    case "INVARIANT_REMOVED":
    case "INVARIANT_CHANGED":
      return `Invariant ${change.key} ${INVARIANT_VERBS[change.type]} on ${change.elementId}${change.supported ? "" : " (not evaluated)"}`;
    case "ELEMENT_ADDED":
      return `${change.elementId} added`;
    case "ELEMENT_REMOVED":
      return `${change.elementId} removed`;
    case "UNSUPPORTED_FIELD_CHANGED":
      return `${change.elementId}: other definition changed (not evaluated)`;
  }
}

// The resolver measures the payload as it arrives, so the client measures the same envelope and not
// the text alone, where JSON escapes add bytes.
export function isTooLargeToImport(bundleJson: string): boolean {
  return utf8Bytes(JSON.stringify({ bundleJson })) > 400_000;
}

// The same for pasted resources, whose envelope also names the version to check against.
export function isTooLargeToImportResources(resourcesText: string, against: "SOURCE" | "TARGET"): boolean {
  return utf8Bytes(JSON.stringify({ resourcesText, against })) > 400_000;
}

// The same for a revision, whose envelope also has the finding's id and the hash of the artifact it
// replaces.
export function isTooLargeToRevalidate(findingId: string, revisionJson: string, expectedArtifactHash: string): boolean {
  return utf8Bytes(JSON.stringify({ findingId, revisionJson, expectedArtifactHash })) > RUN_CHECK_ENVELOPE_BYTES;
}

// A line of the preview names what the check reads: the intent, and whether a requester is there.
export function resourceLineText({ position, intent, hasRequester }: ResourceLine): string {
  const intentText = intent === undefined ? "Intent missing or not a FHIR code" : `Intent ${intent}`;
  return `${String(position)}. ${intentText}, requester ${hasRequester ? "present" : "missing"}`;
}

// An attestation that nobody approved is not called attested.
export function evidenceSourceLabel(
  evidence: EvidenceRecord,
): "Server check" | "Admin-attested external evidence" | "Unapproved external evidence" | "Simulated external evidence" {
  switch (evidence.provenance.origin) {
    case "SERVER_CHECK":
      return "Server check";
    case "ADMIN_ATTESTED":
      return evidence.provenance.approvedBy === undefined ? "Unapproved external evidence" : "Admin-attested external evidence";
    case "SIMULATED":
      return "Simulated external evidence";
  }
}

export type RecoveryAction = "CHECK_AGAIN" | "CREATE_ANYWAY";

// Until retryNotBefore, a work item with an open outcome is only waited for. From then on both
// actions are offered, for PENDING_CREATE and UNCERTAIN alike. Without such a work item there is no
// recovery, and nothing to check again. Both times are in canonical form, where an earlier instant
// is a smaller text.
export function recoveryActions(recovery: Recovery | undefined, now: string): RecoveryAction[] {
  return recovery !== undefined && now >= recovery.retryNotBefore ? ["CHECK_AGAIN", "CREATE_ANYWAY"] : [];
}

// Home opens the assessment that was created last, whatever order the list has. A later instant is
// a greater text.
export function newestFirst(assessments: readonly AssessmentListItem[]): AssessmentListItem[] {
  return [...assessments].sort((one, other) => (one.createdAt < other.createdAt ? 1 : one.createdAt > other.createdAt ? -1 : 0));
}

// What a Select reports comes from the host page over the bridge. It is not an object that was
// given as an option, and its type is unchecked. It counts when its value equals an option's value.
export function chosenValue<V extends string>(options: readonly { value: V }[], chosen: unknown): V | undefined {
  if (typeof chosen !== "object" || chosen === null || !("value" in chosen)) {
    return undefined;
  }
  return options.find((option) => option.value === chosen.value)?.value;
}


// What needs the reader first stands first.
const DISPLAY_RANK: Record<Verdict, number> = { CONFLICT: 0, REVALIDATE: 1, UNKNOWN: 2, VERIFIED: 3, RETAINED: 3, NOT_APPLICABLE: 3 };

// The texts are compared as they are, so the order is the same in every browser locale.
function plainOrder(one: string, other: string): number {
  return one < other ? -1 : one > other ? 1 : 0;
}

export function displayOrder(rows: readonly FindingRow[]): FindingRow[] {
  return [...rows].sort(
    (one, other) =>
      DISPLAY_RANK[one.verdict] - DISPLAY_RANK[other.verdict] ||
      plainOrder(one.artifactName, other.artifactName) ||
      plainOrder(one.elementId, other.elementId) ||
      plainOrder(one.id, other.id),
  );
}

// The three buttons of a finding's panel: "Run check", "Update artifact and revalidate" and "Create
// work item".
export type FindingAction = "RUN_CHECK" | "REVALIDATE" | "CREATE_WORK_ITEM";

type FindingToActOn = { verdict: Verdict; workItem: WorkItemView; hasRecovery: boolean; offersCreate: boolean; offersCheck: boolean };

function nextStep({ verdict, workItem, hasRecovery, offersCreate, offersCheck }: FindingToActOn): { action: FindingAction | undefined; text: string } {
  if (hasRecovery) {
    return { action: undefined, text: "Check whether the work item was created before you try again." };
  }
  switch (verdict) {
    case "CONFLICT":
      if (workItem === "NONE" && offersCreate) {
        return { action: "CREATE_WORK_ITEM", text: "Create a work item to track the fix, then update the artifact and revalidate." };
      }
      return typeof workItem === "object" && workItem.status.category === "done"
        ? { action: "REVALIDATE", text: "The work item is Done, but no passing check proves the fix. Update the artifact and revalidate." }
        : { action: "REVALIDATE", text: "Update the artifact with the fix, then revalidate." };
    case "REVALIDATE":
      return { action: offersCheck ? "RUN_CHECK" : undefined, text: "Run the selected check to see whether the evidence still holds." };
    case "UNKNOWN":
      return { action: undefined, text: "ContextGuard cannot decide this claim. Confirm with the integration owner whether it applies." };
    case "VERIFIED":
    case "RETAINED":
    case "NOT_APPLICABLE":
      return { action: undefined, text: "No action needed." };
  }
}

// The panel's one primary button, or none.
export function recommendedAction(finding: FindingToActOn): FindingAction | undefined {
  return nextStep(finding).action;
}

export function nextStepText(finding: FindingToActOn): string {
  return nextStep(finding).text;
}

// The five cardinalities that are given a meaning.
const CARDINALITY_GLOSSES: Record<string, string> = {
  "0..0": "not allowed",
  "0..1": "optional, at most one",
  "0..*": "optional, any number",
  "1..1": "required, exactly one",
  "1..*": "required, one or more",
};

export function cardinalityGloss(min: number, max: MaxCard): string | undefined {
  return CARDINALITY_GLOSSES[cardinalityText({ min, max })];
}

// A rule's line on a finding screen. described is what the engine's describeConstraint returns for
// the constraint. This module imports only the engine's types, so a rule's wording stays the
// engine's. The meaning follows the cardinality, which that text begins with, and comes before a
// condition.
export function ruleText(constraint: Constraint, described: string): string {
  if (constraint.kind !== "ELEMENT") {
    return described;
  }
  const cardinality = cardinalityText(constraint);
  const gloss = cardinalityGloss(constraint.min, constraint.max);
  return gloss === undefined || !described.startsWith(cardinality) ? described : `${cardinality} (${gloss})${described.slice(cardinality.length)}`;
}

// A time shown on a screen, as the reader's date and time. What is compared stays in canonical
// form. A text that is not a time is shown as it is.
export function formatTime(iso: string, locale?: string, timeZone?: string): string {
  return timeText(iso, "short", locale, timeZone);
}

const DAY_OF_A_STORED_TIME = /^(\d{4})-(\d{2})-(\d{2})/;

// Date reads a day the calendar does not have as a later day, 30 February as 2 March. So the text's
// day is made into a date, which counts only if it has the same year, month and day. A stored time
// begins with its day. A text that does not has no day to check, and is not a time. Date.UTC reads
// the years 0 to 99 as 1900 to 1999, while setUTCFullYear takes a year as it is. A stored time has
// a year from 0001 to 9999.
function instantOf(iso: string): Date | undefined {
  const day = DAY_OF_A_STORED_TIME.exec(iso);
  if (day === null) {
    return undefined;
  }
  const [year, month, dayOfMonth] = [Number(day[1]), Number(day[2]), Number(day[3])];
  const ofTheCalendar = new Date(0);
  ofTheCalendar.setUTCFullYear(year, month - 1, dayOfMonth);
  const isOfTheCalendar = year >= 1 && ofTheCalendar.getUTCFullYear() === year && ofTheCalendar.getUTCMonth() === month - 1 && ofTheCalendar.getUTCDate() === dayOfMonth;
  const instant = new Date(iso);
  return isOfTheCalendar && !Number.isNaN(instant.getTime()) ? instant : undefined;
}

// timeStyle "medium" has the second, and "short" ends at the minute.
function timeText(iso: string, timeStyle: "short" | "medium", locale: string | undefined, timeZone: string | undefined): string {
  const instant = instantOf(iso);
  return instant === undefined ? iso : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle, timeZone }).format(instant);
}

// A check resolves the finding, and ContextGuard changes no status in Jira. The finding screen and
// the issue panel both say so with this one text.
export function resolvedByCheckText(checkedAt: string): string {
  return `Finding resolved by a check run on ${formatTime(checkedAt)}. ContextGuard doesn’t change the work item’s status in Jira.`;
}

// The text for a status that Jira did not give. The issue panel uses it too.
export const JIRA_STATUS_UNAVAILABLE = "Jira status unavailable";

// The options of the Select that switches to another assessment, newest first, each with its
// assessment's name and time. Labels that would be equal show the time with seconds, so two imports
// with one name in one minute can be told apart. Labels that are still equal are numbered in
// createdAt order, and the first has no number.
export function assessmentOptions(assessments: readonly AssessmentListItem[], locale?: string, timeZone?: string): { label: string; value: string }[] {
  const labelOf = (item: AssessmentListItem, timeStyle: "short" | "medium"): string => `${item.name} · ${timeText(item.createdAt, timeStyle, locale, timeZone)}`;
  const newest = newestFirst(assessments);
  const toTheMinute = newest.map((item) => labelOf(item, "short"));
  const labels = newest.map((item, place) => (toTheMinute.filter((label) => label === toTheMinute[place]).length > 1 ? labelOf(item, "medium") : toTheMinute[place]));
  return newest.map((item, place) => {
    // The list is newest first, so the ones that were created before this one come after it.
    const createdBefore = labels.slice(place + 1).filter((label) => label === labels[place]).length;
    return { label: createdBefore === 0 ? labels[place] : `${labels[place]} (${String(createdBefore + 1)})`, value: item.id };
  });
}

// A zero-width space after every dot, so that a claim cell breaks after a dot and not within a
// word. It is for that cell alone; no stored or sent value has it.
export function breakableClaim(elementId: string): string {
  return elementId.replaceAll(".", ".\u200B");
}

// The sample's two claim names, word for word. A name is for a screen's reader. What is stored,
// what the agent says and what a work item says keep the path. The names are in a Map because a
// path is bundle text, and an object would answer "constructor" with its own member.
const CLAIM_NAMES: ReadonlyMap<string, string> = new Map([
  ["MedicationRequest.requester", "Who requested the medication"],
  ["MedicationRequest.dosageInstruction", "Dosage instructions"],
]);

export function claimName(elementId: string): string | undefined {
  return CLAIM_NAMES.get(elementId);
}

// The line that names a finding's claim, in its decision panel and in the issue panel: "<name> in
// <artifactName>", with the path where the claim has no name.
export function claimHeading(elementId: string, artifactName: string): string {
  return `${claimName(elementId) ?? elementId} in ${artifactName}`;
}

// What each card of the summary counts, below its label.
export const GROUP_HINTS: Record<VerdictGroup, string> = {
  STILL_VALID: "Earlier evidence or a new check proves the new rule.",
  NEEDS_ACTION: "A check failed, or the evidence must be checked again.",
  NEEDS_CONTEXT: "ContextGuard can't decide without more information.",
  EXCLUDED: "An approved scope record leaves these out.",
};

// The profiles of the registry by a name that a reader knows. A canonical is registry text, so the
// names are in a Map, as the claim names are.
export const PROFILE_NAMES: ReadonlyMap<string, string> = new Map([
  ["http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest", "US Core MedicationRequest"],
  ["https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest", "the synthetic sample profile"],
]);

export function profileName(canonical: string): string {
  return PROFILE_NAMES.get(canonical) ?? canonical;
}

export function claimLine(claim: Pick<SupportedClaim, "elementId" | "profileCanonical">): string {
  return `${claimName(claim.elementId) ?? claim.elementId} — ${claim.elementId}, ${profileName(claim.profileCanonical)}`;
}

// "a, b or c": the values of a rule are alternatives.
function alternatives(values: readonly string[]): string {
  const last = values.at(-1) ?? "";
  return values.length < 2 ? last : `${values.slice(0, -1).join(", ")} or ${last}`;
}

export function invariantLine(invariant: { key: string; appliesTo: string; rule: Pick<SupportedInvariant["rule"], "field" | "values"> }): string {
  const { key, appliesTo, rule } = invariant;
  return `${key}: ${appliesTo} is required when ${rule.field} is ${alternatives(rule.values)} (exact published expression).`;
}

// The Rovo agent that an assessment page opens. rovo.open takes an agent of the same app by its
// module's key and name. tests/rovo/manifest.test.ts holds these two to manifest.yml.
export const ASSURANCE_AGENT: { agentKey: string; agentName: string } = { agentKey: "contextguard-assistant", agentName: "ContextGuard Assurance Agent" };

// The question that the page hands to the agent. The key comes from the Forge context.
export function questionForAgent(projectKey: string): string {
  return `Summarize the ContextGuard assessment for Jira project ${projectKey}: which claims need action, and which work items are Done in Jira but not verified.`;
}
