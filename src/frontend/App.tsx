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

// home is the assessment that was created last, and assessment
// is one that was chosen or has just been imported. finding keeps the assessment that it was
// opened from, to go back to.
export type View = { name: "home" } | { name: "assessment"; id: string } | { name: "finding"; id: string; assessmentId: string } | { name: "settings" };

export function App() {
  const [view, setView] = useState<View>({ name: "home" });
  // Counts the resets of Settings, so that the assessments are read again after each, also when
  // their screen was opened while the reset was under way.
  const [resets, setResets] = useState(0);
  // Counts the imports of the app, so that the assessments are read again after each.
  // The page of the assessments kept the count, and an import that was
  // answered after the user had left that page and come back counted on the page that was gone.
  // The page that was there kept the list of before, without the Select, and Home opened the sample.
  const [imports, setImports] = useState(0);
  // The write that is under way is kept here, because the screen of a finding is mounted anew
  // every time the user comes back to it. It is the one write of the app, of whichever
  // screen sent it, and with it what was refused of a write whose screen can no longer show it.
  const { writes, underWay, unseenFailure, dismiss } = useWrites();
  // Rovo is asked once for the app, and not at every return to the
  // page of an assessment, so that the button is there when the page is drawn again.
  const agent = useAssuranceAgent();

  return (
    <Stack space="space.300">
      <ButtonGroup>
        <Button
          // A finding is of an assessment, so the button stays
          // selected on its screen.
          isSelected={view.name !== "settings"}
          onClick={() => {
            // The plan has no button that goes back from a finding, so this one opens the
            // assessment of the finding that is shown.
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
          onReset={() => {
            setResets((count) => count + 1);
            setView({ name: "home" });
          }}
        />
      )}
    </Stack>
  );
}

// What the resolver refused of a call whose modal was
// closed before the answer came: an import, a revalidation or a reset. And of a write of a
// finding whose screen was left before the answer came. It stays until it is dismissed or the next
// write is sent. App shows it, because the user may have left the screen of the call by then.
// Dismiss takes away the message that it was drawn with. The
// Dismiss of a message that is gone took away the one of a later write.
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

// There is no screen with the list. Home opens the newest assessment, and a Select changes
// to another one; a project holds at most 10.
type AssessmentsProps = {
  openId: string | undefined;
  // The imports of the app so far: the list is read again when there is one more.
  imports: number;
  onNavigate: (view: View) => void;
  onImported: (assessmentId: string) => void;
  writes: Writes;
  writeUnderWay: Write | undefined;
  agent: AssuranceAgent;
};

function Assessments({ openId, imports, onNavigate, onImported, writes, writeUnderWay, agent }: AssessmentsProps) {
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
    return <Spinner />;
  }
  if (list.status === "failed") {
    return (
      <SectionMessage appearance="error">
        <Text>{list.message}</Text>
      </SectionMessage>
    );
  }
  // UI pass, §4.2: the time is the one of the reader. The order is by the stored time.
  const options = assessmentOptions(list.data);
  const shownId = openId ?? options.at(0)?.value;
  if (shownId === undefined) {
    return <Onboarding writes={writes} writeUnderWay={writeUnderWay} onOpened={onImported} />;
  }
  return (
    <Stack space="space.200">
      {/* A second assessment is imported from here, without a reset.
          Beside it, the button that opens Rovo Chat with the agent of
          this app. It begins no write, so it does not wait for the one that is under way. */}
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
