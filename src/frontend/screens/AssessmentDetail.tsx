import { Button, DynamicTable, Heading, Inline, Label, Lozenge, SectionMessage, Select, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import { VERDICT_LABELS } from "../../engine/explain";
import { GROUP_LABELS, verdictGroup, type VerdictGroup } from "../../engine/group";
import type { ChangeClass } from "../../engine/types";
import type { AssessmentPage, FindingRow } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { BASIS_SHORT, CHANGE_CLASS_LABELS, SPEC_LOZENGES, VERDICT_APPEARANCE, chosenValue, describeChange, specHeading, workItemText } from "../labels";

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
  const shown = page.findings.filter((finding) => filter === "ALL" || verdictGroup(finding.verdict) === filter);
  // "Done in Jira, not verified: 1". When Jira did not answer, the place of the
  // number has the text of a work item that is not available.
  const doneNotVerified = page.jiraDoneNotVerified === "UNAVAILABLE" ? workItemText("UNAVAILABLE") : String(page.jiraDoneNotVerified);

  return (
    <Stack space="space.200">
      <Heading size="medium">{page.assessment.name}</Heading>
      {page.specs.map((spec) => (
        <Inline key={spec.profileCanonical} space="space.100" alignBlock="center">
          <Text>{specHeading(spec)}</Text>
          <Lozenge>{SPEC_LOZENGES[spec.label]}</Lozenge>
        </Inline>
      ))}
      <Text>{SUMMARY_GROUPS.map((group) => `${GROUP_LABELS[group]} ${String(page.summary[group])}`).join(" · ")}</Text>
      <Text>Done in Jira, not verified: {doneNotVerified}</Text>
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

function rowOf(finding: FindingRow, onInspect: (findingId: string) => void) {
  return {
    key: finding.id,
    cells: [
      { key: "artifact", content: finding.artifactName },
      { key: "claim", content: finding.elementId },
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
