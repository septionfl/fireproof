import { Button, ButtonGroup, Inline, Label, SectionMessage, Select, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useState } from "react";

import type { AssessmentListItem } from "../resolvers/views";
import { load, type Loaded } from "./api";
import { DevPanel } from "./DevPanel";
import { SHOW_DEV_PANEL } from "./flags";
import { chosenValue, newestFirst } from "./labels";
import { AssessmentDetail } from "./screens/AssessmentDetail";
import { ImportBundle, Onboarding, UnseenImportFailure } from "./screens/Onboarding";

// home is the assessment that was created last, and assessment
// is one that was chosen or has just been imported.
export type View = { name: "home" } | { name: "assessment"; id: string } | { name: "finding"; id: string; assessmentId: string } | { name: "settings" };

export function App() {
  const [view, setView] = useState<View>({ name: "home" });
  const [unseenImportFailure, setUnseenImportFailure] = useState<string | undefined>(undefined);

  return (
    <Stack space="space.300">
      <ButtonGroup>
        <Button
          isSelected={view.name === "home" || view.name === "assessment"}
          onClick={() => {
            setView({ name: "home" });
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
      {/* The screens of a finding and of Settings come later. Until then their views show nothing. */}
      <UnseenImportFailure
        message={unseenImportFailure}
        onDismiss={() => {
          setUnseenImportFailure(undefined);
        }}
      />
      {(view.name === "home" || view.name === "assessment") && (
        <Assessments openId={view.name === "assessment" ? view.id : undefined} onNavigate={setView} onImportFailedUnseen={setUnseenImportFailure} />
      )}
      {SHOW_DEV_PANEL && <DevPanel />}
    </Stack>
  );
}

// There is no screen with the list. Home opens the newest assessment, and a Select changes
// to another one; a project holds at most 10.
type AssessmentsProps = { openId: string | undefined; onNavigate: (view: View) => void; onImportFailedUnseen: (message: string | undefined) => void };

function Assessments({ openId, onNavigate, onImportFailedUnseen }: AssessmentsProps) {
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
    return <Onboarding onOpened={openImported} onImportFailedUnseen={onImportFailedUnseen} />;
  }
  return (
    <Stack space="space.200">
      {/* A second assessment is imported from here, without a reset. */}
      <Inline>
        <ImportBundle isDisabled={false} onOpened={openImported} onFailedUnseen={onImportFailedUnseen} />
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
