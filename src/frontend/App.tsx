import { Button, ButtonGroup, Inline, Label, SectionMessage, Select, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import type { AssessmentListItem } from "../resolvers/views";
import { load, type Loaded } from "./api";
import { useAssuranceAgent, type AssuranceAgent } from "./assurance-agent";
import { assessmentOptions, chosenValue } from "./labels";
import { AssessmentDetail } from "./screens/AssessmentDetail";
import { FindingDetail } from "./screens/FindingDetail";
import { ImportBundle, Onboarding } from "./screens/Onboarding";
import { Settings } from "./screens/Settings";
import { useWrites, type FailedWrite, type Write, type Writes } from "./writes";

// home is the last-created assessment, and assessment is one that was chosen or just imported.
// finding keeps the assessment it was opened from, to go back to.
export type View = { name: "home" } | { name: "assessment"; id: string } | { name: "finding"; id: string; assessmentId: string } | { name: "settings" };

export function App() {
  const [view, setView] = useState<View>({ name: "home" });
  // Counts Settings' resets, so the assessments are read again after each, even when their screen
  // was opened while the reset was under way.
  const [resets, setResets] = useState(0);
  // Counts the app's imports, so the assessments are read again after each. The count lives here,
  // not on the assessments page. So an import answered after the user left that page and came back
  // counts on the page that is shown.
  const [imports, setImports] = useState(0);
  // The write under way is kept here, because a finding screen remounts every time the user returns
  // to it. It is the app's one write, from whichever screen sent it. Kept with it is what was
  // refused of a write whose screen can no longer show it.
  const { writes, underWay, unseenFailure, dismiss, tokenWritesEnded, datasetWritesEnded } = useWrites();
  // Rovo is asked once per app, not on every return to an assessment page, so the button is there
  // when the page is drawn again.
  const agent = useAssuranceAgent();

  return (
    <Stack space="space.300">
      <ButtonGroup>
        <Button
          // A finding belongs to an assessment, so the button stays selected on its screen.
          isSelected={view.name !== "settings"}
          onClick={() => {
            // A finding screen has no other way back, so this button opens the shown finding's
            // assessment.
            setView(view.name === "finding" ? { name: "assessment", id: view.assessmentId } : { name: "home" });
          }}
        >
          Assessments
        </Button>
        <Button
          isSelected={view.name === "settings"}
          onClick={() => {
            setView({ name: "settings" });
          }}
        >
          Settings
        </Button>
      </ButtonGroup>
      <UnseenFailure failure={unseenFailure} onDismiss={dismiss} />
      {(view.name === "home" || view.name === "assessment") && (
        <Assessments
          key={resets}
          openId={view.name === "assessment" ? view.id : undefined}
          imports={imports}
          onNavigate={setView}
          onOpenSettings={() => {
            setView({ name: "settings" });
          }}
          onImported={(assessmentId) => {
            setImports((count) => count + 1);
            setView({ name: "assessment", id: assessmentId });
          }}
          writes={writes}
          writeUnderWay={underWay}
          agent={agent}
        />
      )}
      {view.name === "finding" && <FindingDetail key={view.id} findingId={view.id} operations={writes} />}
      {view.name === "settings" && (
        <Settings
          writes={writes}
          writeUnderWay={underWay}
          tokenWritesEnded={tokenWritesEnded}
          datasetWritesEnded={datasetWritesEnded}
          onReset={() => {
            setResets((count) => count + 1);
            setView({ name: "home" });
          }}
        />
      )}
    </Stack>
  );
}

// What the resolver refused of a call whose modal closed before the answer came: an import, a
// revalidation or a reset. Or of a finding write whose screen was left before the answer came. It
// stays until it is dismissed or the next write is sent. App shows it, because the user may have
// left the call's screen by then. Dismiss removes the message it was drawn with, never a later
// write's message.
function UnseenFailure({ failure, onDismiss }: { failure: FailedWrite | undefined; onDismiss: (id: number) => void }) {
  if (failure === undefined) {
    return null;
  }
  return (
    <SectionMessage appearance="error">
      <Stack space="space.100" alignInline="start">
        <Text>{failure.message}</Text>
        <Button
          onClick={() => {
            onDismiss(failure.id);
          }}
        >
          Dismiss
        </Button>
      </Stack>
    </SectionMessage>
  );
}

// There is no list screen. Home opens the newest assessment, and a Select switches to another one;
// a project holds at most 10.
type AssessmentsProps = {
  openId: string | undefined;
  // The app's imports so far: the list is read again when there is one more.
  imports: number;
  onNavigate: (view: View) => void;
  // Onboarding's step of the CI gate opens Settings.
  onOpenSettings: () => void;
  onImported: (assessmentId: string) => void;
  writes: Writes;
  writeUnderWay: Write | undefined;
  agent: AssuranceAgent;
};

function Assessments({ openId, imports, onNavigate, onOpenSettings, onImported, writes, writeUnderWay, agent }: AssessmentsProps) {
  const [list, setList] = useState<Loaded<AssessmentListItem[]>>({ status: "loading" });

  useEffect(() => {
    let isCurrent = true;
    load<AssessmentListItem[]>("listAssessments", undefined, (settled) => {
      if (isCurrent) {
        setList(settled);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [imports]);

  if (list.status === "loading") {
    return <Spinner label="Loading" />;
  }
  if (list.status === "failed") {
    return (
      <SectionMessage appearance="error">
        <Text>{list.message}</Text>
      </SectionMessage>
    );
  }
  // The time is shown in the reader's local time. The order follows the stored time.
  const options = assessmentOptions(list.data);
  const shownId = openId ?? options.at(0)?.value;
  if (shownId === undefined) {
    return <Onboarding writes={writes} writeUnderWay={writeUnderWay} onOpened={onImported} onOpenSettings={onOpenSettings} />;
  }
  return (
    <Stack space="space.200">
      {/* A second assessment is imported from here, without a reset.
      Beside it, the button that opens Rovo Chat with the agent of this app. It begins
      no write, so it does not wait for the one that is under way. */}
      <Inline space="space.100">
        <ImportBundle writes={writes} writeUnderWay={writeUnderWay} onOpened={onImported} />
        {agent.ask !== undefined && <Button onClick={agent.ask}>Ask the Assurance Agent</Button>}
      </Inline>
      {agent.couldNotOpen && <Text>Rovo Chat could not open from this page. Open Rovo Chat from the top bar and choose ContextGuard Assurance Agent.</Text>}
      {options.length > 1 && (
        <Stack space="space.050">
          <Label labelFor="assessment-shown">Assessments</Label>
          <Select
            inputId="assessment-shown"
            options={options}
            value={options.find((option) => option.value === shownId)}
            onChange={(chosen: unknown) => {
              const id = chosenValue(options, chosen);
              if (id !== undefined) {
                onNavigate({ name: "assessment", id });
              }
            }}
          />
        </Stack>
      )}
      <AssessmentDetail
        key={shownId}
        assessmentId={shownId}
        onInspect={(findingId) => {
          onNavigate({ name: "finding", id: findingId, assessmentId: shownId });
        }}
      />
    </Stack>
  );
}
