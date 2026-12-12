import { Button, ButtonGroup, CodeBlock, Heading, Stack, Text } from "@forge/react";
import { useState } from "react";

import type { Result } from "../resolvers/result";
import type { AssessmentListItem, AssessmentPage, FindingRow, FindingView, WorkItemView } from "../resolvers/views";
import { CASE_T } from "../sample/case-t";
import { buildMaxBundle } from "../sample/max-bundle";
import { call } from "./api";
import { isCheckAgainOffered } from "./check-again";

// row is the row of the assessment page, whose work item comes from the search by label, and
// finding is the view of the finding, whose work item comes from the status of the stored issue.
// G03 notes both, because the search of Jira can be behind the issue.
type CaseTShown = { jiraDoneNotVerified: AssessmentPage["jiraDoneNotVerified"]; row: FindingRow; finding: FindingView | undefined };

function workItemText(workItem: WorkItemView): string {
  return typeof workItem === "string"
    ? workItem
    : `${workItem.key}, status ${workItem.status.statusName}, statusCategory ${workItem.status.category}, forCurrentRevision ${String(workItem.forCurrentRevision)}`;
}

// Temporary: the buttons of the backend loop of G03, before the screens of
// Tasks 16 and 17 exist. The final cleanup removes it. The two buttons of R13 are not in the plan:
// the measurement has the maximum bundle imported and getAssessment measured on the tenant, and no screen imports a
// bundle yet. The time of a call is the round trip as the browser sees it, so it is never less
// than the time of the resolver.
export function DevPanel() {
  const [caseT, setCaseT] = useState<CaseTShown | undefined>(undefined);
  const [lines, setLines] = useState<string[]>([]);
  const [isBusy, setIsBusy] = useState(false);

  function note(line: string): void {
    setLines((earlier) => [...earlier, `${new Date().toISOString()} ${line}`]);
  }

  async function timed<T>(name: string, payload?: object): Promise<Result<T>> {
    const startedAt = Date.now();
    const answer = await call<T>(name, payload);
    const outcome = answer.ok ? "ok" : `${answer.error.code}: ${answer.error.message}`;
    note(`${name} took ${String(Date.now() - startedAt)} ms: ${outcome}`);
    return answer;
  }

  async function showCaseT(): Promise<void> {
    const list = await timed<AssessmentListItem[]>("listAssessments");
    const sample = list.ok ? list.data.find((item) => item.origin === "BUNDLED") : undefined;
    const page = sample === undefined ? undefined : await timed<AssessmentPage>("getAssessment", { assessmentId: sample.id });
    const row = page?.ok === true ? page.data.findings.find((candidate) => candidate.artifactName === "case-t") : undefined;
    if (page?.ok !== true || row === undefined) {
      setCaseT(undefined);
      return;
    }
    const finding = await timed<FindingView>("getFinding", { findingId: row.id });
    setCaseT({ jiraDoneNotVerified: page.data.jiraDoneNotVerified, row, finding: finding.ok ? finding.data : undefined });
  }

  async function measureMaxBundle(): Promise<void> {
    const { name } = buildMaxBundle();
    const list = await timed<AssessmentListItem[]>("listAssessments");
    const imported = list.ok ? list.data.find((item) => item.origin === "CUSTOM" && item.name === name) : undefined;
    if (imported === undefined) {
      note("the maximum bundle is not imported");
      return;
    }
    const page = await timed<AssessmentPage>("getAssessment", { assessmentId: imported.id });
    if (page.ok) {
      note(`the page of the maximum bundle has ${String(page.data.findings.length)} findings`);
    }
  }

  // Every button ends with the state of Case T as the resolver gives it then.
  function run(action: () => Promise<unknown>): void {
    setIsBusy(true);
    action()
      .then(() => showCaseT())
      .then(
        () => {
          setIsBusy(false);
        },
        (reason: unknown) => {
          note(`rejected: ${String(reason)}`);
          setIsBusy(false);
        },
      );
  }

  const findingId = caseT?.row.id;
  const needsCaseT = isBusy || findingId === undefined;

  return (
    <Stack space="space.200">
      <Heading size="small">Dev panel</Heading>
      <ButtonGroup>
        <Button
          isDisabled={isBusy}
          onClick={() => {
            run(() => timed("resetDemo", { confirm: true }));
          }}
        >
          Reset
        </Button>
        <Button
          isDisabled={isBusy}
          onClick={() => {
            run(() => timed("loadSample"));
          }}
        >
          Load sample
        </Button>
        <Button
          isDisabled={needsCaseT}
          onClick={() => {
            run(() => timed("runCheck", { findingId }));
          }}
        >
          Run check case-t
        </Button>
        <Button
          isDisabled={needsCaseT}
          onClick={() => {
            run(() => timed("runCheck", { findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed) }));
          }}
        >
          Revalidate case-t (fixed)
        </Button>
        <Button
          isDisabled={needsCaseT}
          onClick={() => {
            run(() => timed("createRemediation", { findingId }));
          }}
        >
          Create work item case-t
        </Button>
        <Button
          isDisabled={needsCaseT || !isCheckAgainOffered(caseT?.finding?.recovery)}
          onClick={() => {
            // This view can be out of date, so the call may recover and not create.
            run(() => timed("createRemediation", { findingId, recoverOnly: true }));
          }}
        >
          Check again
        </Button>
        <Button
          isDisabled={isBusy}
          onClick={() => {
            run(() => Promise.resolve());
          }}
        >
          Refresh
        </Button>
      </ButtonGroup>
      <ButtonGroup>
        <Button
          isDisabled={isBusy}
          onClick={() => {
            run(() => timed("importBundle", { bundleJson: JSON.stringify(buildMaxBundle()) }));
          }}
        >
          Import max bundle (R13)
        </Button>
        <Button
          isDisabled={isBusy}
          onClick={() => {
            run(measureMaxBundle);
          }}
        >
          Measure getAssessment (R13)
        </Button>
      </ButtonGroup>
      {caseT === undefined ? (
        <Text>case-t: not shown</Text>
      ) : (
        <Stack space="space.050">
          <Text>verdict: {caseT.row.verdict}</Text>
          <Text>reasonCode: {caseT.row.reasonCode}</Text>
          <Text>workItem (getAssessment, search by label): {workItemText(caseT.row.workItem)}</Text>
          <Text>workItem (getFinding, status of the issue): {caseT.finding === undefined ? "not shown" : workItemText(caseT.finding.row.workItem)}</Text>
          <Text>jiraDoneNotVerified: {String(caseT.jiraDoneNotVerified)}</Text>
        </Stack>
      )}
      {caseT?.finding !== undefined && <CodeBlock language="json" text={JSON.stringify(caseT.finding, null, 2)} />}
      <CodeBlock language="text" text={lines.join("\n")} />
    </Stack>
  );
}
