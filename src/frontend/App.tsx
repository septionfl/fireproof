import {
  Button,
  DynamicTable,
  Label,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  TextArea,
} from "@forge/react";
import { useEffect, useState } from "react";

import type { Result } from "../resolvers/result";
import { call } from "./api";
import { DevPanel } from "./DevPanel";
import { SHOW_DEV_PANEL } from "./flags";

type Ping = { pong: true };

type PingState =
  | { status: "loading" }
  | { status: "answered"; ping: Result<Ping> }
  | { status: "rejected"; reason: string };

export function App() {
  const [pingState, setPingState] = useState<PingState>({ status: "loading" });

  useEffect(() => {
    call<Ping>("ping").then(
      (ping) => {
        setPingState({ status: "answered", ping });
      },
      (reason: unknown) => {
        setPingState({ status: "rejected", reason: String(reason) });
      },
    );
  }, []);

  return (
    <Stack space="space.200">
      <PingStatus state={pingState} />
      {SHOW_DEV_PANEL && <DevPanel />}
      <UiKitSamples />
    </Stack>
  );
}

function PingStatus({ state }: { state: PingState }) {
  if (state.status === "loading") {
    return <Spinner />;
  }
  if (state.status === "rejected") {
    // Step 10 of the plan reads the runtime's own message to find a missing scope, so it is shown as is.
    return (
      <SectionMessage appearance="error">
        <Text>{state.reason}</Text>
      </SectionMessage>
    );
  }
  if (!state.ping.ok) {
    return (
      <SectionMessage appearance="error">
        <Text>{state.ping.error.message}</Text>
      </SectionMessage>
    );
  }
  // Ping answers with a fixed value, so there is no project or storage to name.
  return <Text>ContextGuard is running</Text>;
}

const ASSESSMENT_LIST_HEAD = {
  cells: [
    { key: "name", content: "Name" },
    { key: "specification", content: "Specification" },
    { key: "created", content: "Created" },
    { key: "evidenceStillValid", content: "Evidence still valid" },
    { key: "needsAction", content: "Needs action" },
    { key: "needsContext", content: "Needs context" },
    { key: "open" },
  ],
};

const FINDING_FILTER_OPTIONS = [
  { label: "All", value: "ALL" },
  { label: "Needs action", value: "NEEDS_ACTION" },
  { label: "Needs context", value: "NEEDS_CONTEXT" },
];

// Temporary: one example of each UI Kit component the plan uses,
// built the way the screen will use it, so a rendering problem shows up at G01. The screen replaces it.
function UiKitSamples() {
  const [isImportOpen, setIsImportOpen] = useState(false);

  const sampleAssessmentRows = [
    {
      key: "sample",
      cells: [
        { key: "name", content: "Meridian Health Integration" },
        { key: "specification", content: "US Core 3.1.1 → 6.1.0" },
        { key: "created", content: "2026-12-08" },
        { key: "evidenceStillValid", content: "3" },
        { key: "needsAction", content: "3" },
        { key: "needsContext", content: "1" },
        { key: "open", content: <Button>Open</Button> },
      ],
    },
  ];

  return (
    <Stack space="space.200">
      <SectionMessage appearance="information">
        <Text>
          Sample data is synthetic. Specifications are published HL7 US Core profiles, plus any synthetic
          specification marked as such.
        </Text>
      </SectionMessage>
      <Lozenge appearance="removed">Confirmed conflict</Lozenge>
      <DynamicTable head={ASSESSMENT_LIST_HEAD} rows={sampleAssessmentRows} />
      <Select options={FINDING_FILTER_OPTIONS} />
      <Button
        onClick={() => {
          setIsImportOpen(true);
        }}
      >
        Import assessment bundle
      </Button>
      <ModalTransition>
        {isImportOpen && (
          <Modal
            onClose={() => {
              setIsImportOpen(false);
            }}
          >
            <ModalHeader>
              <ModalTitle>Import assessment bundle</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <SectionMessage appearance="warning">
                  <Text>Use synthetic test data only. Do not paste patient data.</Text>
                </SectionMessage>
                <Label labelFor="assessment-bundle">Assessment bundle (JSON)</Label>
                <TextArea id="assessment-bundle" name="assessmentBundle" />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="primary"
                onClick={() => {
                  setIsImportOpen(false);
                }}
              >
                Import
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}
