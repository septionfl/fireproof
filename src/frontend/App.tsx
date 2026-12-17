import { Button, ButtonGroup, Inline, Label, SectionMessage, Select, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import type { AssessmentListItem } from "../resolvers/views";
import { load, type Loaded } from "./api";
import { DevPanel } from "./DevPanel";
import { SHOW_DEV_PANEL } from "./flags";
import { chosenValue, newestFirst } from "./labels";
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
  // The write that is under way is kept here, because the screen of a finding is mounted anew
  // every time the user comes back to it. It is the one write of the app, of whichever
  // screen sent it, and with it what was refused of a write whose screen can no longer show it.
  const { writes, underWay, unseenFailure, dismiss } = useWrites();

  return (
    <Stack space="space.300">
      <ButtonGroup>
        <Button
          isSelected={view.name === "home" || view.name === "assessment"}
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
        <Assessments key={resets} openId={view.name === "assessment" ? view.id : undefined} onNavigate={setView} writes={writes} writeUnderWay={underWay} />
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
      {SHOW_DEV_PANEL && <DevPanel />}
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
type AssessmentsProps = { openId: string | undefined; onNavigate: (view: View) => void; writes: Writes; writeUnderWay: Write | undefined };

function Assessments({ openId, onNavigate, writes, writeUnderWay }: AssessmentsProps) {
  const [list, setList] = useState<Loaded<AssessmentListItem[]>>({ status: "loading" });
  // Counts the imports of this screen, so that the list is read again after each.
  const [imports, setImports] = useState(0);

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
  const options = newestFirst(list.data).map((item) => ({ label: `${item.name} · ${item.createdAt}`, value: item.id }));
  const shownId = openId ?? options.at(0)?.value;
  const openImported = (assessmentId: string): void => {
    setImports((count) => count + 1);
    onNavigate({ name: "assessment", id: assessmentId });
  };
  if (shownId === undefined) {
    return <Onboarding writes={writes} writeUnderWay={writeUnderWay} onOpened={openImported} />;
  }
  return (
    <Stack space="space.200">
      {/* A second assessment is imported from here, without a reset. */}
      <Inline>
        <ImportBundle writes={writes} writeUnderWay={writeUnderWay} onOpened={openImported} />
      </Inline>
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
