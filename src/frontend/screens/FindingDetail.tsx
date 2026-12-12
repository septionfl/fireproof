import {
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
  Inline,
  Label,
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
import { useEffect, useRef, useState } from "react";

import type { EvidenceRecord, HistoryEntry } from "../../app/types";
import { VERDICT_LABELS, describeConstraint, describeProven } from "../../engine/explain";
import type { FindingView } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { BASIS_SHORT, VERDICT_APPEARANCE, evidenceSourceLabel, isTooLargeToRevalidate, specPrefix } from "../labels";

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
  // Counts the checks of this screen, so that the finding is read again after each. What is shown
  // stays until the new answer is there.
  const [checks, setChecks] = useState(0);
  // Until that answer is there, the screen has the artifact of before the check, and the
  // modal of a revalidation would start from it.
  const [isReadingAgain, setIsReadingAgain] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    load<FindingView>("getFinding", { findingId }, (settled) => {
      if (isCurrent) {
        setView(settled);
        setIsReadingAgain(false);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [findingId, checks]);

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
      onChecked={() => {
        setIsReadingAgain(true);
        setChecks((count) => count + 1);
      }}
      onFailedUnseen={onFailedUnseen}
    />
  );
}

type PageProps = { view: FindingView; isReadingAgain: boolean; onChecked: () => void; onFailedUnseen: (message: string | undefined) => void };

function PageOfFinding({ view, isReadingAgain, onChecked, onFailedUnseen }: PageProps) {
  const { row, live, spec } = view;
  const [isChecking, setIsChecking] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  function runCheck(): void {
    setFailure(undefined);
    setIsChecking(true);
    load<unknown>("runCheck", { findingId: row.id }, (settled) => {
      setIsChecking(false);
      if (settled.status === "loaded") {
        onChecked();
      } else {
        setFailure(settled.message);
      }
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
  onChecked: () => void;
  onSent: () => void;
  onFailedUnseen: (message: string | undefined) => void;
};

// The button "Update artifact and revalidate" and its modal, whose field starts with
// the artifact as it is stored.
function Revalidate({ findingId, artifact, isDisabled, onChecked, onSent, onFailedUnseen }: RevalidateProps) {
  const [isOpen, setIsOpen] = useState(false);
  // Whether the modal is open when an answer comes, which the state of the render that sent the
  // revision does not say.
  const isOpenNow = useRef(false);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const stored = JSON.stringify(artifact, null, 2);
  // The text is read when Revalidate is pressed and is not given back to the field as its value,
  // as in the modal of an import.
  const revisionJson = useRef(stored);

  function show(isShown: boolean): void {
    isOpenNow.current = isShown;
    setIsOpen(isShown);
  }

  function revalidate(): void {
    // A revision above the limit is not sent.
    if (isTooLargeToRevalidate(findingId, revisionJson.current)) {
      setFailure("Too large. The limit is 100 KB.");
      return;
    }
    setFailure(undefined);
    onSent();
    onFailedUnseen(undefined);
    setIsRevalidating(true);
    load<unknown>("runCheck", { findingId, revisionJson: revisionJson.current }, (settled) => {
      setIsRevalidating(false);
      if (settled.status === "loaded") {
        show(false);
        onChecked();
      } else if (isOpenNow.current) {
        setFailure(settled.message);
      } else {
        onFailedUnseen(settled.message);
      }
    });
  }

  return (
    <>
      <Button
        isDisabled={isDisabled || isRevalidating}
        onClick={() => {
          revisionJson.current = stored;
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
