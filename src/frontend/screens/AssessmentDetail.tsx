import { Box, Button, DynamicTable, Heading, Inline, Label, Lozenge, SectionMessage, Select, Spinner, Stack, Text, xcss } from "@forge/react";
import { useEffect, useState } from "react";

import { VERDICT_LABELS } from "../../engine/explain";
import { GROUP_LABELS, verdictGroup, type VerdictGroup } from "../../engine/group";
import type { ChangeClass } from "../../engine/types";
import type { AssessmentPage, FindingRow } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { BASIS_SHORT, CHANGE_CLASS_LABELS, JIRA_STATUS_UNAVAILABLE, SPEC_LOZENGES, VERDICT_APPEARANCE, breakableClaim, chosenValue, claimName, describeChange, displayOrder, specHeading, workItemText } from "../labels";

const SUMMARY_GROUPS: readonly VerdictGroup[] = ["STILL_VALID", "NEEDS_ACTION", "NEEDS_CONTEXT", "EXCLUDED"];

const CHANGE_CLASSES: readonly ChangeClass[] = ["MAPPED_SUPPORTED", "MAPPED_UNRESOLVED", "SUPPORTED_UNMAPPED", "NOT_EVALUATED"];

type Filter = "ALL" | "NEEDS_ACTION" | "NEEDS_CONTEXT";

// "All / Needs action / Needs context".
const FILTER_OPTIONS: readonly { label: string; value: Filter }[] = [
  { label: "All", value: "ALL" },
  { label: GROUP_LABELS.NEEDS_ACTION, value: "NEEDS_ACTION" },
  { label: GROUP_LABELS.NEEDS_CONTEXT, value: "NEEDS_CONTEXT" },
];

const FINDINGS_HEAD = {
  cells: [
    // Coordinator, 12 Dec (Step 5): the table gave the room to the reasons, and "integration-f"
    // wrapped. The width is a percentage of the table; a long name still wraps, and none is cut.
    { key: "artifact", content: "Artifact", width: 15 },
    { key: "claim", content: "Claim" },
    { key: "verdict", content: "Verdict" },
    { key: "basis", content: "Basis" },
    { key: "reason", content: "Reason" },
    { key: "workItem", content: "Work item" },
    { key: "inspect" },
  ],
};

// UI pass: the border of a card of the summary.
// @forge/react 12.6.1 has no radius "border.radius.200", so the radius is "radius.large".
const CARD = xcss({ borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.large", padding: "space.150" });

type Props = { assessmentId: string; onInspect: (findingId: string) => void };

// AssessmentDetail. The screen is mounted anew for another assessment, so it
// starts as loading each time.
export function AssessmentDetail({ assessmentId, onInspect }: Props) {
  const [page, setPage] = useState<Loaded<AssessmentPage>>({ status: "loading" });

  useEffect(() => {
    let isCurrent = true;
    load<AssessmentPage>("getAssessment", { assessmentId }, (settled) => {
      if (isCurrent) {
        setPage(settled);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [assessmentId]);

  if (page.status === "loading") {
    return <Spinner />;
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

function PageOfAssessment({ page, onInspect }: { page: AssessmentPage; onInspect: (findingId: string) => void }) {
  const [filter, setFilter] = useState<Filter>("ALL");
  // UI pass, §2.3: the rows that the filter leaves, with what needs the reader first.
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
      {/* UI pass, §2.1: the number stands before its label, so that a card is read as "3 Evidence still valid". */}
      <Inline space="space.150" shouldWrap>
        {SUMMARY_GROUPS.map((group) => (
          <Box key={group} xcss={CARD}>
            <Stack space="space.050">
              <Text size="large" weight="bold">
                {String(page.summary[group])}
              </Text>
              <Text color="color.text.subtle">{GROUP_LABELS[group]}</Text>
            </Stack>
          </Box>
        ))}
      </Inline>
      <DoneNotVerified count={page.jiraDoneNotVerified} />
      <Heading size="small">Change events</Heading>
      <Stack space="space.050" alignInline="start">
        {CHANGE_CLASSES.map((changeClass) => (
          <ChangeEvents key={changeClass} label={CHANGE_CLASS_LABELS[changeClass]} events={page.changeGroups[changeClass]} />
        ))}
      </Stack>
      <Label labelFor="finding-filter">Verdict</Label>
      <Select
        inputId="finding-filter"
        options={FILTER_OPTIONS}
        value={FILTER_OPTIONS.find((option) => option.value === filter)}
        onChange={(chosen: unknown) => {
          setFilter(chosenValue(FILTER_OPTIONS, chosen) ?? "ALL");
        }}
      />
      <DynamicTable head={FINDINGS_HEAD} rows={shown.map((finding) => rowOf(finding, onInspect))} />
    </Stack>
  );
}

// The number, or the text that Jira gave no status.
// UI pass, §2.2: a number above zero is a warning, and zero is a quiet line.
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

// UI pass, §2.4: the path breaks after a dot in this cell alone, so that a long claim does not
// widen the table. A claim that has a name shows it, with the path below it.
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
      { key: "basis", content: finding.basis === null ? "" : BASIS_SHORT[finding.basis] },
      { key: "reason", content: finding.explanation },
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

// "<label>: <n> change events" with a list that folds. UI Kit has no component that
// folds, so the line is a button that shows and hides the list.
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
