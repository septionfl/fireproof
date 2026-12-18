import { Inline, Lozenge, SectionMessage, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import { VERDICT_LABELS } from "../../engine/explain";
import type { IssueFinding } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { JIRA_STATUS_UNAVAILABLE, VERDICT_APPEARANCE, claimHeading, claimName, resolvedByCheckText } from "../labels";

type LinkedFinding = Exclude<IssueFinding, "NOT_LINKED">;

// One of three, in this order. A finding that is counted under "Done in Jira, not verified"
// has the warning, one that a check resolved has the text of the screen of the finding,
// and any other has its next step. The texts are quoted word for word.
function Outcome({ finding }: { finding: LinkedFinding }) {
  if (finding.doneInJiraNotVerified === true) {
    return (
      <SectionMessage appearance="warning" title="Done in Jira, not verified">
        <Text>No passing check has been recorded for the current artifact revision. Moving the work item to Done does not resolve this finding.</Text>
      </SectionMessage>
    );
  }
  if (finding.resolvedAt !== undefined) {
    return <Text>{resolvedByCheckText(finding.resolvedAt)}</Text>;
  }
  return (
    <>
      {/* Jira gave no status, so the panel cannot say whether the work item is Done. */}
      {finding.doneInJiraNotVerified === "UNAVAILABLE" && <Text>{JIRA_STATUS_UNAVAILABLE}</Text>}
      <Text>{`Next step: ${finding.nextStep}`}</Text>
      <Text>Open ContextGuard on the project page to act on it.</Text>
    </>
  );
}

// The panel of a Jira issue. It asks its resolver once for the finding whose work item the
// issue is, and has no button: a finding is acted on in ContextGuard on the project page.
export function IssuePanel() {
  const [finding, setFinding] = useState<Loaded<IssueFinding>>({ status: "loading" });

  useEffect(() => {
    let isCurrent = true;
    load<IssueFinding>("issueFinding", undefined, (settled) => {
      if (isCurrent) {
        setFinding(settled);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, []);

  if (finding.status === "loading") {
    return <Spinner />;
  }
  if (finding.status === "failed") {
    return (
      <SectionMessage appearance="error">
        <Text>{finding.message}</Text>
      </SectionMessage>
    );
  }
  if (finding.data === "NOT_LINKED") {
    return <Text>This work item is not linked to a ContextGuard finding.</Text>;
  }
  return (
    <Stack space="space.100">
      <Inline>
        <Lozenge appearance={VERDICT_APPEARANCE[finding.data.verdict]}>{VERDICT_LABELS[finding.data.verdict]}</Lozenge>
      </Inline>
      {/* As the panel of the decision names the claim, with its path below the name. */}
      <Stack space="space.050">
        <Text>{claimHeading(finding.data.elementId, finding.data.artifactName)}</Text>
        {claimName(finding.data.elementId) !== undefined && (
          <Text size="small" color="color.text.subtle">
            {finding.data.elementId}
          </Text>
        )}
      </Stack>
      <Text>{`Assessment: ${finding.data.assessmentName}`}</Text>
      <Outcome finding={finding.data} />
    </Stack>
  );
}
