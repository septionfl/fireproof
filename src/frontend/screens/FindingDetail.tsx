import {
  Box,
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  User,
  xcss,
} from "@forge/react";
import { useEffect, useState } from "react";

import { CI_ACTOR_ID } from "../../app/ci-actor";
import type { EvidenceRecord, HistoryEntry } from "../../app/types";
import { VERDICT_LABELS, describeConstraint, describeProven } from "../../engine/explain";
import { verdictGroup } from "../../engine/group";
import type { FindingView, Recovery } from "../../resolvers/views";
import {
  BASIS_SHORT,
  VERDICT_APPEARANCE,
  claimHeading,
  claimName,
  evidenceSourceLabel,
  formatTime,
  nextStepText,
  recommendedAction,
  resolvedByCheckText,
  recoveryActions,
  ruleText,
  specPrefix,
  workItemText,
  type FindingAction,
} from "../labels";
import type { Writes } from "../writes";
import { isBusy, isIdle, needsAction, offersCheck, offersCheckAgain, offersCreate, offersCreateAnyway, offersRevalidation, useFindingGuard, type FindingGuard } from "./finding-guard";

const EVIDENCE_HEAD = {
  cells: [
    { key: "source", content: "Source" },
    { key: "observation", content: "Observation" },
    { key: "revision", content: "Artifact revision" },
    { key: "rule", content: "Rule version" },
    { key: "evaluator", content: "Evaluator" },
    { key: "recorded", content: "Recorded" },
  ],
};

const HISTORY_HEAD = {
  cells: [
    { key: "when", content: "When" },
    { key: "who", content: "Who" },
    { key: "change", content: "Change" },
    { key: "basis", content: "Basis" },
    { key: "revision", content: "Artifact revision" },
  ],
};

function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

type Props = {
  findingId: string;
  // The write under way, which App keeps while this screen comes and goes. It is the app's one
  // write.
  operations: Writes;
};

// The screen remounts for another finding, so it starts as loading each time. Its guard sends every
// call of the screen. The guard lives here, so it stays while a failed reading shows its message in
// place of the finding.
export function FindingDetail({ findingId, operations }: Props) {
  const guard = useFindingGuard(findingId, operations);
  const { view } = guard.drawn;

  if (view.status === "loading") {
    return <Spinner />;
  }
  if (view.status === "failed") {
    return (
      <SectionMessage appearance="error">
        <Text>{view.message}</Text>
      </SectionMessage>
    );
  }
  return <PageOfFinding view={view.data} guard={guard} />;
}

type PageProps = { view: FindingView; guard: FindingGuard };

// The decision panel, then the sections, which have no action buttons.
function PageOfFinding({ view, guard }: PageProps) {
  const { row, live, spec } = view;

  return (
    <Stack space="space.200">
      <Decision view={view} guard={guard} />
      <Heading size="small">Claim</Heading>
      <Text>
        {row.elementId} on artifact revision {shortHash(live.artifactHash)}
      </Text>
      <Heading size="small">Rule</Heading>
      {/* The line says what the cardinality means. The engine words the rule. */}
      <Stack space="space.050">
        <Text>
          {specPrefix(spec.label)} {spec.sourceVersion}: {ruleText(live.sourceConstraint, describeConstraint(live.sourceConstraint))}
        </Text>
        <Text>
          {specPrefix(spec.label)} {spec.targetVersion}: {ruleText(live.targetConstraint, describeConstraint(live.targetConstraint))}
        </Text>
      </Stack>
      <Heading size="small">Evidence</Heading>
      {/* The text of a finding without evidence. It is not the emptyView of the table:
      @forge/react 12.6.1 types that prop as an element and sends it over the bridge as it is,
      where the cells are made into a ForgeDoc first. */}
      {view.evidence.length === 0 ? (
        <Text>No evidence recorded.</Text>
      ) : (
        <DynamicTable head={EVIDENCE_HEAD} rows={view.evidence.map((record) => evidenceRowOf(record, spec.targetHash))} />
      )}
      <Heading size="small">Scope and limitations</Heading>
      <Text>{live.scope}</Text>
      <List type="unordered">
        {live.limitations.map((limitation) => (
          <ListItem key={limitation}>{limitation}</ListItem>
        ))}
      </List>
      <RevalidationModal view={view} guard={guard} />
      <WorkItem view={view} guard={guard} />
      <Heading size="small">History</Heading>
      <DynamicTable head={HISTORY_HEAD} rows={view.history.map(historyRowOf)} />
    </Stack>
  );
}

// The panel's border is the summary card's border ("radius.large", since @forge/react 12.6.1 has no
// "border.radius.200" radius). Its width keeps the explanation's lines short.
const PANEL = xcss({ borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.large", padding: "space.200", maxWidth: "760px" });

// The page's one primary button is the next step's action.
function appearanceOf(action: FindingAction, recommended: FindingAction | undefined): "primary" | "default" {
  return action === recommended ? "primary" : "default";
}

// The decision panel comes first on a finding: the verdict, the claim, the explanation, the next
// step, and every button that acts on the finding. A button appears and waits under the same
// conditions it had in its section. The panel changes where it stands and which one is primary.
function Decision({ view, guard }: PageProps) {
  const { row, live, recovery } = view;
  const { drawn } = guard;
  const finding = { verdict: row.verdict, workItem: row.workItem, hasRecovery: recovery !== undefined, offersCreate: offersCreate(view), offersCheck: offersCheck(view) };
  const recommended = recommendedAction(finding);
  // What the resolver refused of "Create work item". With an open outcome the answer comes from the
  // recovery, which shows it in the work item section.
  const createFailure = recovery === undefined ? drawn.workItemFailure : undefined;

  return (
    <Box xcss={PANEL}>
      <Stack space="space.150">
        <Inline>
          <Lozenge appearance={VERDICT_APPEARANCE[row.verdict]}>{VERDICT_LABELS[row.verdict]}</Lozenge>
        </Inline>
        {/* A claim that has a name is named with it, and keeps its path below the heading. */}
        <Stack space="space.050">
          <Heading size="medium">{claimHeading(row.elementId, row.artifactName)}</Heading>
          {claimName(row.elementId) !== undefined && (
            <Text size="small" color="color.text.subtle">
              {row.elementId}
            </Text>
          )}
        </Stack>
        <Text>{live.explanation}</Text>
        {row.stale && (
          <SectionMessage appearance="information">
            <Text>This verdict was recalculated from stored evidence. History updates on the next check.</Text>
          </SectionMessage>
        )}
        {/* Strong of @forge/react 12.6.1 is a UI Kit 1 component, so the bold part is a Text. */}
        <Text>
          <Text as="strong">Next step:</Text>
          {` ${nextStepText(finding)}`}
        </Text>
        {(offersRevalidation(view) || offersCreate(view)) && (
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <ButtonGroup>
              {offersCheck(view) && (
                <Button
                  appearance={appearanceOf("RUN_CHECK", recommended)}
                  isDisabled={!isIdle(drawn)}
                  onClick={() => {
                    guard.runCheck(drawn.turn);
                  }}
                >
                  Run check
                </Button>
              )}
              {/* The button waits for every write of the app and for the reading after it. */}
              {offersRevalidation(view) && (
                <Button
                  appearance={appearanceOf("REVALIDATE", recommended)}
                  isDisabled={!isIdle(drawn)}
                  onClick={() => {
                    guard.openRevalidation(drawn.turn);
                  }}
                >
                  Update artifact and revalidate
                </Button>
              )}
              {offersCreate(view) && (
                <Button
                  appearance={appearanceOf("CREATE_WORK_ITEM", recommended)}
                  isDisabled={!isIdle(drawn)}
                  onClick={() => {
                    guard.createWorkItem(drawn.turn);
                  }}
                >
                  Create work item
                </Button>
              )}
            </ButtonGroup>
            {/* Why the buttons wait, in the place of the spinner of each button. */}
            {!isIdle(drawn) && (
              <>
                <Spinner />
                <Text>Waiting for the current action to finish.</Text>
              </>
            )}
          </Inline>
        )}
        {drawn.checkFailure !== undefined && (
          <SectionMessage appearance="error">
            <Text>{drawn.checkFailure}</Text>
          </SectionMessage>
        )}
        {createFailure !== undefined && (
          <SectionMessage appearance="error">
            <Text>{createFailure}</Text>
          </SectionMessage>
        )}
      </Stack>
    </Box>
  );
}

function evidenceRowOf(record: EvidenceRecord, targetHash: string) {
  return {
    key: record.id,
    cells: [
      { key: "source", content: evidenceSourceLabel(record) },
      { key: "observation", content: describeProven(record.proven) },
      { key: "revision", content: shortHash(record.artifactHash) },
      { key: "rule", content: record.specHash === targetHash ? "target" : "source" },
      { key: "evaluator", content: `${record.evaluator.name} ${record.evaluator.version}` },
      // Every time on the screen is shown as the reader's local time.
      { key: "recorded", content: formatTime(record.createdAt) },
    ],
  };
}

// The history is newest first, and entries are added only at its end. So an entry's time and its
// position from the end identify it. The CI gate is not a user, so its entries name it in words.
function historyRowOf(entry: HistoryEntry, index: number, history: readonly HistoryEntry[]) {
  const label = VERDICT_LABELS[entry.verdict];
  return {
    key: `${entry.at} ${String(history.length - index)}`,
    cells: [
      { key: "when", content: formatTime(entry.at) },
      { key: "who", content: entry.actor === CI_ACTOR_ID ? "CI pipeline" : <User accountId={entry.actor} /> },
      { key: "change", content: entry.from === undefined ? label : `${VERDICT_LABELS[entry.from]} → ${label}` },
      { key: "basis", content: entry.basis === null ? "" : BASIS_SHORT[entry.basis] },
      { key: "revision", content: shortHash(entry.artifactHash) },
    ],
  };
}

// The "Update artifact and revalidate" modal, whose field starts with the stored artifact. The
// modal sends its own field's text. After a refused check the finding is read again while the modal
// is open. So the modal is drawn for its session, not for the view. It stays, with what was
// refused, when that reading's view no longer offers a revalidation. Its Revalidate then waits, as
// the "Create anyway" confirmation does.
function RevalidationModal({ view, guard }: PageProps) {
  const { drawn } = guard;
  const modal = drawn.session?.kind === "REVALIDATION" ? drawn.session : undefined;
  // While the modal is open, the one write that can be under way is its own check.
  const isChecking = isBusy(drawn);

  return (
    <ModalTransition>
      {modal !== undefined && (
        <Modal
          // Another modal means another field, because the host keeps the text of a field that
          // stays.
          key={modal.token}
          onClose={() => {
            guard.closeModal(modal.token);
          }}
        >
          <ModalHeader>
            <ModalTitle>Update artifact and revalidate</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.100">
              {/* The field takes pasted text as the one of an import does, so it has the same warning. */}
              <SectionMessage appearance="warning">
                <Text>Use synthetic test data only. Do not paste patient data.</Text>
              </SectionMessage>
              <Label labelFor="artifact-revision">Artifact revision (JSON)</Label>
              <TextArea
                id="artifact-revision"
                name="artifactRevision"
                isMonospaced
                minimumRows={10}
                // I1: the text that the modal began with, even when the finding is read again while
                // it is open.
                defaultValue={modal.startText}
                onChange={(event) => {
                  const value: unknown = event.target.value;
                  if (typeof value === "string") {
                    guard.typeRevision(modal.token, value);
                  }
                }}
              />
              <HelperMessage>Paste the whole artifact as one FHIR resource in JSON. To try the sample, paste case-t.fixed.json from the README.</HelperMessage>
              {modal.failure !== undefined && (
                <SectionMessage appearance="error">
                  <Text>{modal.failure}</Text>
                </SectionMessage>
              )}
            </Stack>
          </ModalBody>
          <ModalFooter>
            {drawn.operation?.kind === "REVALIDATION" && <Spinner />}
            {/* A check that is under way cannot be called back, so the button waits for its answer. */}
            <Button
              appearance="subtle"
              isDisabled={isChecking}
              onClick={() => {
                guard.closeModal(modal.token);
              }}
            >
              Cancel
            </Button>
            <Button
              appearance="primary"
              isDisabled={isChecking || !offersRevalidation(view)}
              onClick={() => {
                guard.revalidate(modal.token);
              }}
            >
              Revalidate
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </ModalTransition>
  );
}

// The two texts are for a known work item of a finding whose evidence is valid again.
// closedByCheckAfterWorkItem exists for such a work item and no other. The check resolves the
// finding. ContextGuard changes no status in Jira, and the text says so.
function resolutionText(view: FindingView): string | undefined {
  if (view.closedByCheckAfterWorkItem === undefined || verdictGroup(view.row.verdict) !== "STILL_VALID") {
    return undefined;
  }
  return view.closedByCheckAfterWorkItem && view.lastCheck !== undefined
    ? resolvedByCheckText(view.lastCheck.at)
    : "No check has run since this work item was created.";
}

// More than one issue with the label is an error. The resolver answers CONFLICT for it as for an
// open outcome, so it is known by its text.
function isMultipleMatch(recovery: Recovery, failure: string | undefined): boolean {
  return failure === `More than one work item has label ${recovery.label}. Delete the duplicates in Jira, then choose Check again.`;
}

// The finding's work item, and the recovery of one with an open outcome. The section is always
// shown, and says so when the finding has no work item. "Create work item" and what the resolver
// refused of it are in the panel.
function WorkItem({ view, guard }: PageProps) {
  const { row, recovery } = view;
  const { workItem } = row;
  const failure = guard.drawn.workItemFailure;
  const duplicates = recovery !== undefined && isMultipleMatch(recovery, failure) ? failure : undefined;
  const resolution = resolutionText(view);

  return (
    <>
      <Heading size="small">Work item</Heading>
      <Stack space="space.100">
        {recovery !== undefined && (
          <OpenOutcome
            // Its clock restarts for another time to wait for.
            key={recovery.retryNotBefore}
            view={view}
            recovery={recovery}
            lastAnswer={duplicates === undefined ? failure : undefined}
            guard={guard}
          />
        )}
        {recovery === undefined && workItem === "NONE" && <Text>No work item.</Text>}
        {recovery === undefined && typeof workItem === "object" && (
          <>
            <Inline space="space.100" alignBlock="center">
              <Text>
                <Link href={`/browse/${workItem.key}`} openNewTab>
                  {workItem.key}
                </Link>
              </Text>
              <Lozenge>{`Jira: ${workItem.status.statusName}`}</Lozenge>
            </Inline>
            {!workItem.forCurrentRevision && <Text>Created for an earlier artifact revision.</Text>}
            {workItem.status.category === "done" && needsAction(view) && (
              <SectionMessage appearance="warning" title="Work item is Done, finding still open">
                <Text>No passing check has been recorded for the current artifact revision. Moving the work item to Done does not resolve this finding.</Text>
              </SectionMessage>
            )}
          </>
        )}
        {/* A work item whose status Jira does not give has a text of its own. The other states
        come with a recovery; without one they have their texts of the table. */}
        {recovery === undefined && typeof workItem === "string" && workItem !== "NONE" && (
          <Text>{workItem === "UNAVAILABLE" ? "Work item unavailable" : workItemText(workItem)}</Text>
        )}
        {resolution !== undefined && <Text>{resolution}</Text>}
        {duplicates !== undefined && (
          <SectionMessage appearance="error">
            <Text>{duplicates}</Text>
          </SectionMessage>
        )}
      </Stack>
    </>
  );
}

type OpenOutcomeProps = {
  view: FindingView;
  recovery: Recovery;
  // What the resolver answered to the last call for this work item.
  lastAnswer: string | undefined;
  guard: FindingGuard;
};

// The recovery of a work item with an open outcome, for PENDING_CREATE and UNCERTAIN. Until
// retryNotBefore its buttons wait, and the time is shown in local time.
function OpenOutcome({ view, recovery, lastAnswer, guard }: OpenOutcomeProps) {
  const [now, setNow] = useState(() => new Date().toISOString());
  const { drawn } = guard;
  const canAct = view.canCreateWorkItem;
  const hasTimeCome = recoveryActions(recovery, now).length > 0;
  const question = drawn.session?.kind === "CREATE_ANYWAY" ? drawn.session : undefined;

  // The buttons become active by themselves when the time comes. The clock is read every second,
  // not once after the remaining time. A timer in a background tab, or on a computer that slept,
  // would overshoot that time.
  useEffect(() => {
    if (!canAct || hasTimeCome) {
      return undefined;
    }
    const ticking = setInterval(() => {
      setNow(new Date().toISOString());
    }, 1000);
    return () => {
      clearInterval(ticking);
    };
  }, [canAct, hasTimeCome]);

  // "Creating…" here means a create under way, not one with an uncertain outcome.
  const waitingText = `${recovery.state === "PENDING_CREATE" ? "Creating… " : ""}You can check again after ${new Date(recovery.retryNotBefore).toLocaleTimeString()}`;

  return (
    <>
      <SectionMessage appearance="warning" title="Work item status unknown">
        <Stack space="space.050">
          {lastAnswer !== undefined && <Text>{lastAnswer}</Text>}
          <Text>{recovery.label}</Text>
          {canAct && !hasTimeCome && <Text>{waitingText}</Text>}
        </Stack>
      </SectionMessage>
      {canAct && (
        <Inline space="space.100" alignBlock="center">
          <ButtonGroup>
            {/* With an open outcome this is the action that the panel names. */}
            <Button
              appearance="primary"
              isDisabled={!isIdle(drawn) || !offersCheckAgain(view, now)}
              onClick={() => {
                guard.checkAgain(drawn.turn);
              }}
            >
              Check again
            </Button>
            {/* The resolver creates for a finding that needs action and for no other. */}
            {needsAction(view) && (
              <Button
                isDisabled={!isIdle(drawn) || !offersCreateAnyway(view, now)}
                onClick={() => {
                  guard.askCreateAnyway(drawn.turn);
                }}
              >
                Create anyway
              </Button>
            )}
          </ButtonGroup>
          {drawn.operation?.kind === "WORK_ITEM" && <Spinner />}
        </Inline>
      )}
      <ModalTransition>
        {question !== undefined && (
          <Modal
            key={question.token}
            onClose={() => {
              guard.closeModal(question.token);
            }}
          >
            <ModalHeader>
              <ModalTitle>Create anyway</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>{`Create a new work item? Do this only if Jira has no work item with label ${recovery.label}.`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="subtle"
                onClick={() => {
                  guard.closeModal(question.token);
                }}
              >
                Cancel
              </Button>
              {/* The create that is confirmed is sent from here and from nowhere else.
                  The question closes with it. I3: the guard confirms for
                  the question that is open, and for a view that still offers the create. */}
              <Button
                appearance="primary"
                isDisabled={isBusy(drawn) || !offersCreateAnyway(view, now)}
                onClick={() => {
                  guard.confirmCreateAnyway(question.token);
                }}
              >
                Create anyway
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}
