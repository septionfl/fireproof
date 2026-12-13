import {
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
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
} from "@forge/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { EvidenceRecord, HistoryEntry } from "../../app/types";
import { VERDICT_LABELS, describeConstraint, describeProven } from "../../engine/explain";
import { verdictGroup } from "../../engine/group";
import type { FindingView, Recovery } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { BASIS_SHORT, VERDICT_APPEARANCE, evidenceSourceLabel, isTooLargeToRevalidate, recoveryActions, specPrefix, workItemText } from "../labels";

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

// A revision is named by the first 12 characters of its hash.
function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

type Props = {
  findingId: string;
  // For an import: the text of a failure that the modal can no longer show, and
  // undefined when the next revalidation is sent.
  onFailedUnseen: (message: string | undefined) => void;
};

// FindingDetail. The screen is mounted anew for another finding, so it starts
// as loading each time.
export function FindingDetail({ findingId, onFailedUnseen }: Props) {
  const [view, setView] = useState<Loaded<FindingView>>({ status: "loading" });
  // The finding is read again after every check and every call for a work item, and
  // what is shown stays until that answer is there. Until then the screen has the artifact of
  // before, and the modal of a revalidation would start from it. The buttons of the work item wait
  // in the same way.
  const [isReadingAgain, setIsReadingAgain] = useState(false);
  // The same as it is at this moment, for a click that reaches its handler after the
  // document has changed.
  const isReadingAgainNow = useRef(false);
  // The number of the reading that began last. It is
  // counted up in the turn in which a reading begins, and only the answer to that reading is taken.
  // The cleanup of an effect runs too late to tell the answers apart: the one to an earlier reading
  // came right after a check, was taken, and let the buttons go on the artifact of before.
  const latestReading = useRef(0);

  const readFinding = useCallback((): void => {
    latestReading.current += 1;
    const reading = latestReading.current;
    load<FindingView>("getFinding", { findingId }, (settled) => {
      if (reading !== latestReading.current) {
        return;
      }
      isReadingAgainNow.current = false;
      setView(settled);
      setIsReadingAgain(false);
    });
  }, [findingId]);

  useEffect(() => {
    readFinding();
  }, [readFinding]);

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
  return (
    <PageOfFinding
      view={view.data}
      isReadingAgain={isReadingAgain}
      isReadingAgainNow={isReadingAgainNow}
      onChecked={() => {
        isReadingAgainNow.current = true;
        setIsReadingAgain(true);
        readFinding();
      }}
      onFailedUnseen={onFailedUnseen}
    />
  );
}

type PageProps = {
  view: FindingView;
  isReadingAgain: boolean;
  isReadingAgainNow: { readonly current: boolean };
  onChecked: () => void;
  onFailedUnseen: (message: string | undefined) => void;
};

function PageOfFinding({ view, isReadingAgain, isReadingAgainNow, onChecked, onFailedUnseen }: PageProps) {
  const { row, live, spec } = view;
  const [isChecking, setIsChecking] = useState(false);
  // A second click can come before the button is drawn as disabled, as for a work item (plan G04,
  // step 5). It would send a second check, and the answer to the first would let the buttons go
  // while the second is under way.
  const isCheckingNow = useRef(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  function runCheck(): void {
    if (isCheckingNow.current) {
      return;
    }
    isCheckingNow.current = true;
    setFailure(undefined);
    setIsChecking(true);
    load<unknown>("runCheck", { findingId: row.id }, (settled) => {
      if (settled.status === "loaded") {
        onChecked();
      } else {
        setFailure(settled.message);
      }
      // The check is over for its buttons when the reading after it has begun. Every
      // update is a document of its own, and the one between the two had the button that opens the
      // modal enabled.
      isCheckingNow.current = false;
      setIsChecking(false);
    });
  }

  return (
    <Stack space="space.200">
      <Inline>
        <Lozenge appearance={VERDICT_APPEARANCE[row.verdict]}>{VERDICT_LABELS[row.verdict]}</Lozenge>
      </Inline>
      <Heading size="medium">
        {row.artifactName} · {row.elementId}
      </Heading>
      <Text>{live.explanation}</Text>
      {row.stale && (
        <SectionMessage appearance="information">
          <Text>This verdict was recalculated from stored evidence. History updates on the next check.</Text>
        </SectionMessage>
      )}
      <Heading size="small">Claim</Heading>
      <Text>
        {row.elementId} on artifact revision {shortHash(live.artifactHash)}
      </Text>
      <Heading size="small">Rule</Heading>
      <Stack space="space.050">
        <Text>
          {specPrefix(spec.label)} {spec.sourceVersion}: {describeConstraint(live.sourceConstraint)}
        </Text>
        <Text>
          {specPrefix(spec.label)} {spec.targetVersion}: {describeConstraint(live.targetConstraint)}
        </Text>
      </Stack>
      <Heading size="small">Evidence</Heading>
      {/* The text of a finding without evidence. It is not
          the emptyView of the table: @forge/react 12.6.1 types that prop as an element and sends
          it over the bridge as it is, where the cells are made into a ForgeDoc first. */}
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
      {view.canEdit && (
        <Inline space="space.100" alignBlock="center">
          <ButtonGroup>
            {/* A rule that is not evaluated has no check to run. */}
            {live.targetConstraint.kind === "ELEMENT" && (
              <Button isDisabled={isChecking} onClick={runCheck}>
                Run check
              </Button>
            )}
            <Revalidate
              findingId={row.id}
              artifact={view.artifact.resource}
              isDisabled={isChecking || isReadingAgain}
              isReadingAgainNow={isReadingAgainNow}
              onChecked={onChecked}
              onSent={() => {
                setFailure(undefined);
              }}
              onFailedUnseen={onFailedUnseen}
            />
          </ButtonGroup>
          {isChecking && <Spinner />}
        </Inline>
      )}
      {failure !== undefined && (
        <SectionMessage appearance="error">
          <Text>{failure}</Text>
        </SectionMessage>
      )}
      <WorkItem view={view} isReadingAgain={isReadingAgain} isReadingAgainNow={isReadingAgainNow} onAnswered={onChecked} onFailedUnseen={onFailedUnseen} />
      <Heading size="small">History</Heading>
      <DynamicTable head={HISTORY_HEAD} rows={view.history.map(historyRowOf)} />
    </Stack>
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
      { key: "recorded", content: record.createdAt },
    ],
  };
}

// The history is newest first, and an entry is added only at its end, so the time and the place
// from the end name an entry.
function historyRowOf(entry: HistoryEntry, index: number, history: readonly HistoryEntry[]) {
  const label = VERDICT_LABELS[entry.verdict];
  return {
    key: `${entry.at} ${String(history.length - index)}`,
    cells: [
      { key: "when", content: entry.at },
      { key: "who", content: <User accountId={entry.actor} /> },
      { key: "change", content: entry.from === undefined ? label : `${VERDICT_LABELS[entry.from]} → ${label}` },
      { key: "basis", content: entry.basis === null ? "" : BASIS_SHORT[entry.basis] },
      { key: "revision", content: shortHash(entry.artifactHash) },
    ],
  };
}

type RevalidateProps = {
  findingId: string;
  artifact: unknown;
  isDisabled: boolean;
  // Whether the finding is being read again at this moment, which the render that drew the button
  // does not say.
  isReadingAgainNow: { readonly current: boolean };
  onChecked: () => void;
  onSent: () => void;
  onFailedUnseen: (message: string | undefined) => void;
};

// The button "Update artifact and revalidate" and its modal, whose field starts with
// the artifact as it is stored.
function Revalidate({ findingId, artifact, isDisabled, isReadingAgainNow, onChecked, onSent, onFailedUnseen }: RevalidateProps) {
  const [isOpen, setIsOpen] = useState(false);
  // Whether the modal is open when an answer comes, which the state of the render that sent the
  // revision does not say.
  const isOpenNow = useRef(false);
  const [isRevalidating, setIsRevalidating] = useState(false);
  // A second click before the button is drawn as disabled, as for "Run check".
  const isRevalidatingNow = useRef(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const stored = JSON.stringify(artifact, null, 2);
  // The artifact of the newest render, which is what the field of the modal starts with. A click
  // on the button can reach its handler after the render that drew that button was replaced.
  const storedNow = useRef(stored);
  useLayoutEffect(() => {
    storedNow.current = stored;
  }, [stored]);
  // The text is read when Revalidate is pressed and is not given back to the field as its value,
  // as in the modal of an import.
  const revisionJson = useRef(stored);

  function show(isShown: boolean): void {
    isOpenNow.current = isShown;
    setIsOpen(isShown);
  }

  function revalidate(): void {
    if (isRevalidatingNow.current) {
      return;
    }
    // A revision above the limit is not sent.
    if (isTooLargeToRevalidate(findingId, revisionJson.current)) {
      setFailure("Too large. The limit is 100 KB.");
      return;
    }
    isRevalidatingNow.current = true;
    setFailure(undefined);
    onSent();
    onFailedUnseen(undefined);
    setIsRevalidating(true);
    load<unknown>("runCheck", { findingId, revisionJson: revisionJson.current }, (settled) => {
      if (settled.status === "loaded") {
        // The reading begins, then the modal closes, and the check is over for the
        // buttons last. In the other order a document had the modal closed and its button enabled
        // on the artifact of before, and a click on it opened the modal on that artifact.
        onChecked();
        show(false);
      } else if (isOpenNow.current) {
        setFailure(settled.message);
      } else {
        onFailedUnseen(settled.message);
      }
      isRevalidatingNow.current = false;
      setIsRevalidating(false);
    });
  }

  return (
    <>
      <Button
        isDisabled={isDisabled || isRevalidating}
        onClick={() => {
          // Late clicks follow the same rule as for a work item.
          // While the modal is open its text has had its start, and while the finding is read
          // again the document has this button as disabled: such a click does nothing. At any
          // other time the modal starts from the artifact that its field shows, and not from the
          // one of the render that drew the button of the click.
          if (isOpenNow.current || isReadingAgainNow.current) {
            return;
          }
          revisionJson.current = storedNow.current;
          setFailure(undefined);
          show(true);
        }}
      >
        Update artifact and revalidate
      </Button>
      <ModalTransition>
        {isOpen && (
          <Modal
            onClose={() => {
              show(false);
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
                  defaultValue={stored}
                  onChange={(event) => {
                    const value: unknown = event.target.value;
                    if (typeof value === "string") {
                      revisionJson.current = value;
                    }
                  }}
                />
                {failure !== undefined && (
                  <SectionMessage appearance="error">
                    <Text>{failure}</Text>
                  </SectionMessage>
                )}
              </Stack>
            </ModalBody>
            <ModalFooter>
              {isRevalidating && <Spinner />}
              {/* A check that is under way cannot be called back, so the button waits for its answer. */}
              <Button
                appearance="subtle"
                isDisabled={isRevalidating}
                onClick={() => {
                  show(false);
                }}
              >
                Cancel
              </Button>
              <Button appearance="primary" isDisabled={isRevalidating} onClick={revalidate}>
                Revalidate
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}

// The two texts are for a work item that is known, of a finding whose evidence is valid
// again. closedByCheckAfterWorkItem is there for such a work item and for no other.
function closingText(view: FindingView): string | undefined {
  if (view.closedByCheckAfterWorkItem === undefined || verdictGroup(view.row.verdict) !== "STILL_VALID") {
    return undefined;
  }
  return view.closedByCheckAfterWorkItem && view.lastCheck !== undefined
    ? `Closed by a check run on ${view.lastCheck.at}`
    : "No check has run since this work item was created.";
}

type WorkItemProps = {
  view: FindingView;
  isReadingAgain: boolean;
  // Whether the finding is being read again at this moment, which the render that
  // drew a button does not say.
  isReadingAgainNow: { readonly current: boolean };
  // The finding is read again after every answer. A call that was refused may have written too.
  onAnswered: () => void;
  onFailedUnseen: (message: string | undefined) => void;
};

// The work item of the finding, and the calls that
// create it or look for it. The section is there when it has something to show.
function WorkItem({ view, isReadingAgain, isReadingAgainNow, onAnswered, onFailedUnseen }: WorkItemProps) {
  const { row, recovery } = view;
  const { workItem } = row;
  const needsAction = verdictGroup(row.verdict) === "NEEDS_ACTION";
  const [isCalling, setIsCalling] = useState(false);
  // Plan G04, step 5: a second click can come before the button is drawn as disabled.
  const isCallingNow = useRef(false);
  // Whether the section is there when an answer comes.
  const isShownNow = useRef(true);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  // A layout effect: its cleanup runs when the section is taken away. The one of an effect runs
  // some time after that, and an answer that came in between would be taken for one that is seen.
  useLayoutEffect(() => {
    isShownNow.current = true;
    return () => {
      isShownNow.current = false;
    };
  }, []);

  // "Check again" sends recoverOnly, and "Create anyway" confirmCreateAnyway alone.
  function send(mode?: { recoverOnly: true } | { confirmCreateAnyway: true }): void {
    // A click can reach this after the document has
    // changed. It is refused for as long as the buttons wait: during a call, and
    // until the finding was read again. The answer to a call begins that reading in its own turn,
    // so no click comes between the two.
    if (isCallingNow.current || isReadingAgainNow.current) {
      return;
    }
    isCallingNow.current = true;
    setFailure(undefined);
    onFailedUnseen(undefined);
    setIsCalling(true);
    load<unknown>("createRemediation", { findingId: row.id, ...mode }, (settled) => {
      isCallingNow.current = false;
      if (!isShownNow.current) {
        // The user has left the finding, so the page shows
        // what was refused.
        if (settled.status === "failed") {
          onFailedUnseen(settled.message);
        }
        return;
      }
      if (settled.status === "failed") {
        setFailure(settled.message);
      }
      // The reading begins before the call is over for the buttons, so that they wait
      // without a gap.
      onAnswered();
      setIsCalling(false);
    });
  }

  const isWaiting = isCalling || isReadingAgain;
  const offersCreate = workItem === "NONE" && needsAction && view.canCreateWorkItem;
  // More than one issue with the label is an error. The resolver answers
  // CONFLICT for it as for an open outcome, so it is known by its text, which is the plan's.
  const isMultipleMatch = recovery !== undefined && failure === `More than one work item has label ${recovery.label}. Delete the duplicates in Jira, then choose Check again.`;
  const failureOfItsOwn = recovery === undefined || isMultipleMatch ? failure : undefined;
  const closing = closingText(view);

  if (recovery === undefined && workItem === "NONE" && !offersCreate && failure === undefined) {
    return null;
  }
  return (
    <>
      <Heading size="small">Work item</Heading>
      <Stack space="space.100">
        {recovery !== undefined && (
          <OpenOutcome
            // Its clock starts anew for another time to wait for.
            key={recovery.retryNotBefore}
            recovery={recovery}
            lastAnswer={isMultipleMatch ? undefined : failure}
            canAct={view.canCreateWorkItem}
            offersCreateAnyway={needsAction}
            isWaiting={isWaiting}
            isCalling={isCalling}
            onCheckAgain={() => {
              send({ recoverOnly: true });
            }}
            onCreateAnyway={() => {
              send({ confirmCreateAnyway: true });
            }}
          />
        )}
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
            {workItem.status.category === "done" && needsAction && (
              <SectionMessage appearance="warning" title="Work item is Done, finding still open">
                <Text>No passing check has been recorded for the current artifact revision. Moving the work item to Done does not resolve this finding.</Text>
              </SectionMessage>
            )}
          </>
        )}
        {/* The plan gives the text of a work item whose status Jira does not give. The other states
            come with a recovery; without one they have their texts of the table. */}
        {recovery === undefined && typeof workItem === "string" && workItem !== "NONE" && (
          <Text>{workItem === "UNAVAILABLE" ? "Work item unavailable" : workItemText(workItem)}</Text>
        )}
        {closing !== undefined && <Text>{closing}</Text>}
        {offersCreate && (
          <Inline space="space.100" alignBlock="center">
            <Button
              isDisabled={isWaiting}
              onClick={() => {
                send();
              }}
            >
              Create work item
            </Button>
            {isCalling && <Spinner />}
          </Inline>
        )}
        {failureOfItsOwn !== undefined && (
          <SectionMessage appearance="error">
            <Text>{failureOfItsOwn}</Text>
          </SectionMessage>
        )}
      </Stack>
    </>
  );
}

type OpenOutcomeProps = {
  recovery: Recovery;
  // What the resolver answered to the last call for this work item.
  lastAnswer: string | undefined;
  canAct: boolean;
  offersCreateAnyway: boolean;
  isWaiting: boolean;
  isCalling: boolean;
  onCheckAgain: () => void;
  onCreateAnyway: () => void;
};

// The recovery of a work item whose outcome is open, for PENDING_CREATE and for UNCERTAIN.
// Until retryNotBefore its buttons wait, and the time is shown as the local one.
function OpenOutcome({ recovery, lastAnswer, canAct, offersCreateAnyway, isWaiting, isCalling, onCheckAgain, onCreateAnyway }: OpenOutcomeProps) {
  const [now, setNow] = useState(() => new Date().toISOString());
  const [isAsking, setIsAsking] = useState(false);
  const actions = recoveryActions(recovery, now);
  const hasTimeCome = actions.length > 0;

  // Coordinator, 13 Dec: the buttons become active by themselves when the time has come. The
  // clock is read every second, and not once after the time that is left, which a timer of a tab
  // in the background or of a computer that slept would pass.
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

  // The message has "Creating…" before the text of the plan; here it is said of a create that is under
  // way, and not of one whose outcome is uncertain.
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
            <Button isDisabled={isWaiting || !actions.includes("CHECK_AGAIN")} onClick={onCheckAgain}>
              Check again
            </Button>
            {/* The resolver creates for a finding that needs action and for no other. */}
            {offersCreateAnyway && (
              <Button
                isDisabled={isWaiting || !actions.includes("CREATE_ANYWAY")}
                onClick={() => {
                  setIsAsking(true);
                }}
              >
                Create anyway
              </Button>
            )}
          </ButtonGroup>
          {isCalling && <Spinner />}
        </Inline>
      )}
      <ModalTransition>
        {isAsking && (
          <Modal
            onClose={() => {
              setIsAsking(false);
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
                  setIsAsking(false);
                }}
              >
                Cancel
              </Button>
              {/* The create that is confirmed is sent from here and from nowhere else.
                  The modal closes with it, so the answer is shown by the section, or by the page.
                  The question stays open when the
                  finding is read again, and nothing is confirmed for a finding that no longer needs
                  action or a user who can no longer create issues. */}
              <Button
                appearance="primary"
                isDisabled={isWaiting || !canAct || !offersCreateAnyway}
                onClick={() => {
                  setIsAsking(false);
                  onCreateAnyway();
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
