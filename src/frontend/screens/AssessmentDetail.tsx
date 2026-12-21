import { Box, Button, DynamicTable, Heading, Inline, Label, Lozenge, SectionMessage, Select, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import { VERDICT_LABELS } from "../../engine/explain";
import { GROUP_LABELS, blockingVerdicts, verdictGroup, type VerdictGroup } from "../../engine/group";
import type { ChangeClass } from "../../engine/types";
import type { AssessmentPage, AssessmentScreenPage, FindingRow } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import {
  CHANGE_CLASS_LABELS,
  GROUP_HINTS,
  JIRA_STATUS_UNAVAILABLE,
  SPEC_LOZENGES,
  VERDICT_APPEARANCE,
  breakableClaim,
  chosenValue,
  claimName,
  describeChange,
  displayOrder,
  nextStepText,
  specHeading,
  workItemText,
} from "../labels";
import { CARD } from "../styles";

const SUMMARY_GROUPS: readonly VerdictGroup[] = ["STILL_VALID", "NEEDS_ACTION", "NEEDS_CONTEXT", "EXCLUDED"];

const CHANGE_CLASSES: readonly ChangeClass[] = ["MAPPED_SUPPORTED", "MAPPED_UNRESOLVED", "SUPPORTED_UNMAPPED", "NOT_EVALUATED"];

type Filter = "ALL" | "NEEDS_ACTION" | "NEEDS_CONTEXT";

const FILTER_OPTIONS: readonly { label: string; value: Filter }[] = [
  { label: "All findings", value: "ALL" },
  { label: GROUP_LABELS.NEEDS_ACTION, value: "NEEDS_ACTION" },
  { label: GROUP_LABELS.NEEDS_CONTEXT, value: "NEEDS_CONTEXT" },
];

const FINDINGS_HEAD = {
  cells: [
    // Without widths the table gave the room to the reasons, and a short artifact name wrapped. A
    // width is a percentage of the table. A long text still wraps, and none is cut. The explanation
    // ends with the note of a basis other than a server check, so the table has no column of the
    // basis.
    { key: "artifact", content: "Artifact", width: 12 },
    { key: "claim", content: "Claim", width: 18 },
    { key: "verdict", content: "Verdict", width: 12 },
    { key: "why", content: "Why", width: 28 },
    { key: "nextStep", content: "Next step", width: 20 },
    { key: "workItem", content: "Work item", width: 8 },
    { key: "inspect" },
  ],
};

type Props = { assessmentId: string; onInspect: (findingId: string) => void };

// The screen remounts for another assessment, so it starts as loading each time.
export function AssessmentDetail({ assessmentId, onInspect }: Props) {
  const [page, setPage] = useState<Loaded<AssessmentScreenPage>>({ status: "loading" });

  useEffect(() => {
    let isCurrent = true;
    load<AssessmentScreenPage>("getAssessment", { assessmentId }, (settled) => {
      if (isCurrent) {
        setPage(settled);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [assessmentId]);

  if (page.status === "loading") {
    return <Spinner label="Loading" />;
  }
  if (page.status === "failed") {
    return (
      <SectionMessage appearance="error">
        <Text>{page.message}</Text>
      </SectionMessage>
    );
  }
  return <PageOfAssessment page={page.data} onInspect={onInspect} />;
}

function PageOfAssessment({ page, onInspect }: { page: AssessmentScreenPage; onInspect: (findingId: string) => void }) {
  const [filter, setFilter] = useState<Filter>("ALL");
  // The rows that the filter leaves, with what the reader needs first.
  const shown = displayOrder(page.findings.filter((finding) => filter === "ALL" || verdictGroup(finding.verdict) === filter));

  return (
    <Stack space="space.200">
      <Heading size="medium">{page.assessment.name}</Heading>
      {page.specs.map((spec) => (
        <Inline key={spec.profileCanonical} space="space.100" alignBlock="center">
          <Text>{specHeading(spec)}</Text>
          <Lozenge>{SPEC_LOZENGES[spec.label]}</Lozenge>
        </Inline>
      ))}
      <GateStatus gateConsistent={page.gateConsistent} mappings={page.assessment.mappings} findings={page.findings} />
      {/* The number stands before its label, so that a card is read as
      "3 Evidence still valid". The hint says what the group counts. */}
      <Inline space="space.150" shouldWrap>
        {SUMMARY_GROUPS.map((group) => (
          <Box key={group} xcss={CARD}>
            <Stack space="space.050">
              <Text size="large" weight="bold">
                {String(page.summary[group])}
              </Text>
              <Text color="color.text.subtle">{GROUP_LABELS[group]}</Text>
              <Text size="small" color="color.text.subtle">
                {GROUP_HINTS[group]}
              </Text>
            </Stack>
          </Box>
        ))}
      </Inline>
      <DoneNotVerified count={page.jiraDoneNotVerified} />
      <Label labelFor="finding-filter">Show</Label>
      <Select
        inputId="finding-filter"
        options={FILTER_OPTIONS}
        value={FILTER_OPTIONS.find((option) => option.value === filter)}
        onChange={(chosen: unknown) => {
          setFilter(chosenValue(FILTER_OPTIONS, chosen) ?? "ALL");
        }}
      />
      <DynamicTable head={FINDINGS_HEAD} rows={shown.map((finding) => rowOf(finding, onInspect))} />
      {/* emptyView takes a React element, which the bridge does not draw, so the text is below the table. */}
      {shown.length === 0 && <Text>No findings match this filter.</Text>}
      {/* The findings come first. The changes are what a reader looks up after them. */}
      <Heading size="small">What changed in the specification</Heading>
      <Text color="color.text.subtle">ContextGuard compared the two versions. It evaluates only the supported changes; the others are listed so you can review them.</Text>
      <Stack space="space.050" alignInline="start">
        {CHANGE_CLASSES.map((changeClass) => (
          <ChangeEvents key={changeClass} label={CHANGE_CLASS_LABELS[changeClass]} events={page.changeGroups[changeClass]} />
        ))}
      </Stack>
    </Stack>
  );
}

// What the CI gate answers for this assessment, by the rule of the gate. A blocked gate names its
// verdicts in the order of the gate.
function GateStatus({
  gateConsistent,
  mappings,
  findings,
}: {
  gateConsistent: boolean;
  mappings: AssessmentPage["assessment"]["mappings"];
  findings: AssessmentPage["findings"];
}) {
  // The CI gate refuses an assessment that changed during each of its reads (saved-at-the-same-time),
  // and the findings of the page's last read may never have held at once.
  if (!gateConsistent) {
    return (
      <SectionMessage appearance="error" title="Release gate: unavailable">
        <Text>{"The assessment changed while it was read, so the gate can't be evaluated. Refresh to try again."}</Text>
      </SectionMessage>
    );
  }
  // The page leaves out a mapping whose finding couldn't be read, and the CI gate refuses such an
  // assessment (stored-data-unreadable). So the line doesn't judge the findings that are left.
  const shown = new Set(findings.map((finding) => finding.id));
  if (mappings.some((mapping) => !shown.has(mapping.findingId))) {
    return (
      <SectionMessage appearance="error" title="Release gate: unavailable">
        <Text>{"Some findings of this assessment couldn't be read, so the gate can't be evaluated. A project admin can reset the demo data in Settings."}</Text>
      </SectionMessage>
    );
  }
  const blocking = blockingVerdicts(findings.map((finding) => finding.verdict));
  if (blocking.length === 0) {
    return (
      <SectionMessage appearance="success" title="Release gate: passes">
        <Text>No finding needs action or context. A CI pipeline that asks the gate for this assessment gets a pass.</Text>
      </SectionMessage>
    );
  }
  const labels = blocking.map((verdict) => VERDICT_LABELS[verdict]).join(", ");
  return (
    <SectionMessage appearance="warning" title="Release gate: blocked">
      <Text>{`Blocked by: ${labels}. Resolve the findings below, then ask the gate again.`}</Text>
    </SectionMessage>
  );
}

// The number, or the text saying that Jira gave no status. A number above zero is a warning, and
// zero is a quiet line.
function DoneNotVerified({ count }: { count: AssessmentPage["jiraDoneNotVerified"] }) {
  if (count === "UNAVAILABLE") {
    return <Text>{JIRA_STATUS_UNAVAILABLE}</Text>;
  }
  if (count === 0) {
    return <Text color="color.text.subtle">Done in Jira, not verified: 0</Text>;
  }
  return (
    <SectionMessage appearance="warning" title={`Done in Jira, not verified: ${String(count)}`}>
      <Text>These work items are Done, but no passing check proves the fix yet.</Text>
    </SectionMessage>
  );
}

// The path breaks after a dot in this cell only, so a long claim does not widen the table. A named
// claim shows its name, with the path below it.
function claimCell(elementId: string) {
  const name = claimName(elementId);
  const path = breakableClaim(elementId);
  if (name === undefined) {
    return path;
  }
  return (
    <Stack>
      <Text>{name}</Text>
      <Text size="small" color="color.text.subtle">
        {path}
      </Text>
    </Stack>
  );
}

function rowOf(finding: FindingRow, onInspect: (findingId: string) => void) {
  return {
    key: finding.id,
    cells: [
      { key: "artifact", content: finding.artifactName },
      { key: "claim", content: claimCell(finding.elementId) },
      { key: "verdict", content: <Lozenge appearance={VERDICT_APPEARANCE[finding.verdict]}>{VERDICT_LABELS[finding.verdict]}</Lozenge> },
      { key: "why", content: finding.explanation },
      // The page offers no action of its own, so the text is the one of a finding that offers none.
      {
        key: "nextStep",
        content: nextStepText({ verdict: finding.verdict, workItem: finding.workItem, hasRecovery: false, offersCreate: false, offersCheck: false }),
      },
      { key: "workItem", content: workItemText(finding.workItem) },
      {
        key: "inspect",
        content: (
          <Button
            onClick={() => {
              onInspect(finding.id);
            }}
          >
            Inspect
          </Button>
        ),
      },
    ],
  };
}

// The line is "<label>: <n> change events", over a collapsible list. UI Kit has no collapsible
// component, so the line is a button that shows and hides the list.
function ChangeEvents({ label, events }: { label: string; events: AssessmentPage["changeGroups"][ChangeClass] }) {
  const [isOpen, setIsOpen] = useState(false);
  const title = `${label}: ${String(events.length)} change events`;
  if (events.length === 0) {
    return <Text>{title}</Text>;
  }
  return (
    <Stack space="space.050" alignInline="start">
      <Button
        appearance="subtle"
        iconAfter={isOpen ? "chevron-up" : "chevron-down"}
        onClick={() => {
          setIsOpen((wasOpen) => !wasOpen);
        }}
      >
        {title}
      </Button>
      {isOpen &&
        events.map(({ profileCanonical, change }, index) => (
          // A list of changes never changes its order, and two profiles can have the same change.
          <Text key={`${profileCanonical} ${String(index)}`}>{describeChange(change)}</Text>
        ))}
    </Stack>
  );
}
