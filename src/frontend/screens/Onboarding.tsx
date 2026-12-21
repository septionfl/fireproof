import {
  Box,
  Button,
  ErrorMessage,
  Heading,
  Inline,
  Label,
  List,
  ListItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  TextArea,
  xcss,
} from "@forge/react";
import { useRef, useState } from "react";

import axid from "../../sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { load } from "../api";
import { isTooLargeToImport } from "../labels";
import { previewOf, readinessOf } from "../resource-preview";
import { CARD } from "../styles";
import { useIsThere, useWriteModal, type Write, type WriteModal, type Writes } from "../writes";

// What loadSample, importBundle and importResources answer with.
type Imported = { assessmentId: string; created: boolean };

type Props = {
  // The app's one write. writeUnderWay is that write as App draws it.
  writes: Writes;
  writeUnderWay: Write | undefined;
  onOpened: (assessmentId: string) => void;
};

type OnboardingProps = Props & { onOpenSettings: () => void };

// The content is at most as wide as a decision panel, so its lines stay short on a wide page.
const CONTENT = xcss({ maxWidth: "760px" });

// The screen for a project with no assessment. It has no heading with the app's name, because the
// Jira page shows that name above the screen. A new user reads what to do first in its three
// steps, which are numbered because they are an order.
export function Onboarding({ writes, writeUnderWay, onOpened, onOpenSettings }: OnboardingProps) {
  const [sampleFailure, setSampleFailure] = useState<string | undefined>(undefined);
  const isThere = useIsThere();

  // The button belongs to the Onboarding that drew it, and waits for every app write.
  function loadSample(): void {
    if (!isThere() || writes.underWay !== undefined) {
      return;
    }
    setSampleFailure(undefined);
    writes.begin("SAMPLE");
    load<Imported>("loadSample", undefined, (settled) => {
      if (settled.status === "loaded") {
        onOpened(settled.data.assessmentId);
        writes.end();
        return;
      }
      writes.end();
      // The user may have left Onboarding, and then App shows what the resolver refused.
      if (isThere()) {
        setSampleFailure(settled.message);
      } else {
        writes.failedUnseen(settled.message);
      }
    });
  }

  return (
    <Box xcss={CONTENT}>
      <Stack space="space.200">
        <Heading size="large">See which evidence still holds after a FHIR upgrade</Heading>
        <Text>
          When a FHIR specification changes, ContextGuard shows which recorded evidence still holds, which claims need a new check, and which are in
          conflict. Only a passing check resolves a finding; moving its Jira work item to Done doesn't.
        </Text>
        <Heading size="small">Get started in three steps</Heading>
        <Stack space="space.150">
          <Box xcss={CARD}>
            <Stack space="space.100" alignInline="start">
              <Heading size="xsmall">1. Try the sample</Heading>
              <Text>Load a synthetic migration with seven MedicationRequest artifacts. Together they show five different verdicts.</Text>
              <Inline space="space.100" alignBlock="center">
                <Button appearance="primary" isDisabled={writeUnderWay !== undefined} onClick={loadSample}>
                  Load sample migration (US Core 3.1.1 → 6.1.0)
                </Button>
                {writeUnderWay?.kind === "SAMPLE" && <Spinner label="Loading" />}
              </Inline>
            </Stack>
          </Box>
          <Box xcss={CARD}>
            <Stack space="space.100" alignInline="start">
              <Heading size="xsmall">2. Check your own MedicationRequest</Heading>
              <Text>
                Paste resources from your test system, a Synthea export, or an official HL7 example. ContextGuard checks them against US Core 6.1.0 right
                away.
              </Text>
              <ImportBundle writes={writes} writeUnderWay={writeUnderWay} onOpened={onOpened} />
            </Stack>
          </Box>
          <Box xcss={CARD}>
            <Stack space="space.100" alignInline="start">
              <Heading size="xsmall">3. Gate your releases</Heading>
              <Text>Give your CI pipeline a token. A build passes only when no finding needs action or context.</Text>
              {/* It only shows Settings and writes nothing, so it does not wait for the write under way. */}
              <Button onClick={onOpenSettings}>Set up the CI gate</Button>
            </Stack>
          </Box>
        </Stack>
        <Heading size="small">Terms used</Heading>
        <List type="unordered">
          <ListItem>Artifact: one output of your integration, such as one MedicationRequest that it sends.</ListItem>
          <ListItem>Claim: one rule of the specification that an artifact must meet, such as who requested the medication.</ListItem>
          <ListItem>Evidence: a recorded check of one artifact revision against one rule.</ListItem>
          <ListItem>Finding: one claim on one artifact, with its verdict and the next step.</ListItem>
        </List>
        <SectionMessage appearance="information">
          <Text>The sample is synthetic. Specifications are published HL7 US Core profiles, plus one synthetic specification that is marked as such.</Text>
        </SectionMessage>
        {sampleFailure !== undefined && (
          <SectionMessage appearance="error">
            <Text>{sampleFailure}</Text>
          </SectionMessage>
        )}
      </Stack>
    </Box>
  );
}

// The "Import your data" button and its modal. The assessment page has them too, so a second
// assessment can be made without a reset.
export function ImportBundle({ writes, writeUnderWay, onOpened }: Props) {
  const modal = useWriteModal(writes);
  const { session, failure } = modal.drawn;

  return (
    <>
      {/* The button waits for every write of the app. A modal that was opened
          again would take the answer to the first import for its own. */}
      <Button
        isDisabled={writeUnderWay !== undefined}
        onClick={() => {
          modal.open();
        }}
      >
        Import your data
      </Button>
      <ModalTransition>
        {session !== undefined && (
          <ImportModal key={session} session={session} failure={failure} modal={modal} writeUnderWay={writeUnderWay} onOpened={onOpened} />
        )}
      </ModalTransition>
    </>
  );
}

type CheckAgainst = "SOURCE" | "TARGET";

function isCheckAgainst(value: unknown): value is CheckAgainst {
  return value === "SOURCE" || value === "TARGET";
}

const AGAINST_OPTIONS = [
  { name: "check-against", value: "TARGET", label: "US Core 6.1.0 — does each resource pass the new rule now?" },
  { name: "check-against", value: "SOURCE", label: "US Core 3.1.1 — record a check against the old version, then see what still holds in 6.1.0" },
];

// Printed once, so a click on an example puts the same text in the field every time.
const EXAMPLES = [
  { label: "Use example: Axid order", text: JSON.stringify(axid, null, 2) },
  { label: "Use example: Tylenol (self-prescribed)", text: JSON.stringify(tylenol, null, 2) },
];

const TOO_LARGE = "Too large to import. The limit is 400 KB.";

type ImportModalProps = {
  session: number;
  failure: string | undefined;
  modal: WriteModal;
  writeUnderWay: Write | undefined;
  onOpened: (assessmentId: string) => void;
};

// One session of the modal. It is keyed by its session, so every modal starts on the tab of
// resources with empty fields, and a closed modal's callbacks change nothing that is drawn.
function ImportModal({ session, failure, modal, writeUnderWay, onOpened }: ImportModalProps) {
  const [tab, setTab] = useState(0);
  const [against, setAgainst] = useState<CheckAgainst>("TARGET");
  const [preview, setPreview] = useState("");
  const [problem, setProblem] = useState("");
  // An example goes into the field as the first text of a new field, which its key draws.
  const [field, setField] = useState({ key: 0, text: "" });
  // The texts are read when a button is pressed and are not fed back to a field as its value. A
  // text can be hundreds of kilobytes, and a value crosses the bridge with every change. The choice
  // is kept with them, so any click of this modal sends what the modal shows now.
  const typed = useRef<{ resourcesText: string; bundleJson: string; against: CheckAgainst }>({ resourcesText: "", bundleJson: "", against: "TARGET" });
  // The tab and the field of resources that the modal shows now. The host can hand over a callback
  // of an earlier document, such as the field that an example replaced or a button of the other tab.
  // Such a callback does not find its tab or its field here, so it does nothing. Each value changes
  // before the state that draws it. The bundle field is never drawn anew, so its session is enough.
  const current = useRef({ tab: 0, resourcesFieldKey: 0 });
  // The tab whose text was refused last. A refusal can come after the user picked the other tab, and
  // it is about the text of the tab that sent it, so it shows there only.
  const refusedOn = useRef(0);
  // The revision of each tab's text. It goes up with every edit and every example, so an answer can
  // tell whether the tab still holds the text that was sent.
  const revisions = useRef([0, 0]);
  const isImporting = writeUnderWay?.kind === "IMPORT";
  const [sentence = "", ...resourceLines] = preview.split("\n");
  const resourcesFieldKey = field.key;

  function typesResources(resourcesText: string): void {
    typed.current.resourcesText = resourcesText;
    const shown = previewOf(resourcesText);
    setPreview(shown.lines);
    setProblem(shown.problem);
  }

  // A refusal that is shown goes with the tab that it was about.
  function clearsRefusalOf(tab: number): void {
    if (refusedOn.current === tab) {
      modal.clearFailure(session);
    }
  }

  // A refusal goes when the text that it was about changes, and one that is still on its way is not
  // shown.
  function changesTextOn(tab: number): void {
    revisions.current[tab] += 1;
    clearsRefusalOf(tab);
  }

  // The tab that sends, and whether it holds the same text when the answer comes. A change of tab
  // alone changes no text, so the refusal waits on its tab. Only a click that sends, or that the
  // modal refuses itself, becomes the sender, so it is called once the modal may send.
  function sendsFrom(tab: number): () => boolean {
    refusedOn.current = tab;
    const sent = revisions.current[tab];
    return () => revisions.current[tab] === sent;
  }

  // The host can hand over a button of an earlier document while a write is under way. The write
  // lock turns such a click away, so it changes nothing, not even which tab sent last.
  function importResources(): void {
    if (!modal.maySend(session)) {
      return;
    }
    const { resourcesText, against: chosen } = typed.current;
    const readiness = readinessOf(resourcesText, chosen);
    if (readiness.kind === "UNREADABLE") {
      setPreview("");
      setProblem(readiness.message);
      return;
    }
    if (readiness.kind === "REFUSED") {
      return;
    }
    const holdsWhatWasSent = sendsFrom(0);
    if (readiness.kind === "TOO_LARGE") {
      modal.refuse(session, TOO_LARGE);
      return;
    }
    modal.send<Imported>(
      session,
      "IMPORT",
      (onSettled) => {
        load("importResources", { resourcesText, against: chosen }, onSettled);
      },
      ({ assessmentId }) => {
        onOpened(assessmentId);
      },
      holdsWhatWasSent,
    );
  }

  function importBundle(): void {
    if (!modal.maySend(session)) {
      return;
    }
    const { bundleJson } = typed.current;
    const holdsWhatWasSent = sendsFrom(1);
    // A bundle above the limit is not sent.
    if (isTooLargeToImport(bundleJson)) {
      modal.refuse(session, TOO_LARGE);
      return;
    }
    modal.send<Imported>(
      session,
      "IMPORT",
      (onSettled) => {
        load("importBundle", { bundleJson }, onSettled);
      },
      ({ assessmentId }) => {
        onOpened(assessmentId);
      },
      holdsWhatWasSent,
    );
  }

  return (
    <Modal
      onClose={() => {
        modal.close(session);
      }}
    >
      <ModalHeader>
        <ModalTitle>Import data</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.100">
          <Tabs
            id="import-data"
            selected={tab}
            onChange={(index) => {
              if (modal.isOpen(session) && index !== current.current.tab) {
                // A refusal that is shown goes with its tab. One that waits on the other tab stays.
                clearsRefusalOf(current.current.tab);
                current.current.tab = index;
                setTab(index);
              }
            }}
          >
            <TabList>
              <Tab>MedicationRequest resources</Tab>
              <Tab>Assessment bundle (JSON)</Tab>
            </TabList>
            <TabPanel>
              <Stack space="space.100">
                <Text>
                  Paste FHIR R4 MedicationRequest resources. ContextGuard turns them into an assessment for US Core 3.1.1 → 6.1.0 and checks them right
                  away.
                </Text>
                <Inline space="space.100">
                  {EXAMPLES.map((example) => (
                    <Button
                      key={example.label}
                      onClick={() => {
                        if (modal.isOpen(session) && current.current.tab === 0) {
                          current.current.resourcesFieldKey += 1;
                          typesResources(example.text);
                          changesTextOn(0);
                          setField({ key: current.current.resourcesFieldKey, text: example.text });
                        }
                      }}
                    >
                      {example.label}
                    </Button>
                  ))}
                </Inline>
                <Text size="small" color="color.text.subtle">
                  Examples are official HL7 US Core 6.1.0 examples.
                </Text>
                <Label labelFor="medication-requests">MedicationRequest resources (JSON)</Label>
                <TextArea
                  key={field.key}
                  id="medication-requests"
                  name="medicationRequests"
                  isMonospaced
                  minimumRows={12}
                  placeholder="One resource, a JSON array, a FHIR Bundle, or one resource per line (NDJSON). Up to 8 MedicationRequest resources."
                  defaultValue={field.text}
                  onChange={(event) => {
                    const value: unknown = event.target.value;
                    if (typeof value === "string" && modal.isOpen(session) && resourcesFieldKey === current.current.resourcesFieldKey) {
                      typesResources(value);
                      changesTextOn(0);
                    }
                  }}
                />
                {problem !== "" && <ErrorMessage>{problem}</ErrorMessage>}
                {preview !== "" && (
                  <Stack space="space.050">
                    <Text>{sentence}</Text>
                    <List type="unordered">
                      {resourceLines.map((line) => (
                        <ListItem key={line}>{line}</ListItem>
                      ))}
                    </List>
                  </Stack>
                )}
                {/* The reconciler puts a prefix before id and labelFor but not before
                    aria-labelledby, so the label names the group by its place. */}
                <Label labelFor="check-against">Check against</Label>
                <RadioGroup
                  name="check-against"
                  options={AGAINST_OPTIONS}
                  value={against}
                  onChange={(event) => {
                    const value: unknown = event.target.value;
                    if (isCheckAgainst(value) && modal.isOpen(session) && value !== typed.current.against) {
                      typed.current.against = value;
                      setAgainst(value);
                      // The choice is sent with the resources, so a new choice is a change of what
                      // they would send, as an edit of the text is.
                      changesTextOn(0);
                    }
                  }}
                />
                <Text color="color.text.subtle">
                  ContextGuard checks one rule here: who requested the medication (MedicationRequest.requester, with us-core-21). It doesn't check the other
                  changes in US Core 6.1.0.
                </Text>
                <SectionMessage appearance="warning">
                  <Text>Use synthetic or test data only. Don't paste patient data. ContextGuard doesn't detect patient data.</Text>
                </SectionMessage>
              </Stack>
            </TabPanel>
            <TabPanel>
              <Stack space="space.100">
                <SectionMessage appearance="warning">
                  <Text>Use synthetic test data only. Do not paste patient data.</Text>
                </SectionMessage>
                <Label labelFor="assessment-bundle">Assessment bundle (JSON)</Label>
                <TextArea
                  id="assessment-bundle"
                  name="assessmentBundle"
                  isMonospaced
                  minimumRows={10}
                  onChange={(event) => {
                    const value: unknown = event.target.value;
                    if (typeof value === "string" && modal.isOpen(session)) {
                      typed.current.bundleJson = value;
                      changesTextOn(1);
                    }
                  }}
                />
              </Stack>
            </TabPanel>
          </Tabs>
          {failure !== undefined && refusedOn.current === tab && (
            <SectionMessage appearance="error">
              <Text>{failure}</Text>
            </SectionMessage>
          )}
        </Stack>
      </ModalBody>
      <ModalFooter>
        {isImporting && <Spinner label="Loading" />}
        {/* Without it the modal closes on Esc only. An import that is under way cannot be
        called back, so the button waits for its answer. */}
        <Button
          appearance="subtle"
          isDisabled={isImporting}
          onClick={() => {
            modal.close(session);
          }}
        >
          Cancel
        </Button>
        {tab === 0 ? (
          <Button
            appearance="primary"
            isDisabled={writeUnderWay !== undefined || preview === ""}
            onClick={() => {
              if (current.current.tab === 0) {
                importResources();
              }
            }}
          >
            Import and check
          </Button>
        ) : (
          <Button
            appearance="primary"
            isDisabled={writeUnderWay !== undefined}
            onClick={() => {
              if (current.current.tab === 1) {
                importBundle();
              }
            }}
          >
            Import
          </Button>
        )}
      </ModalFooter>
    </Modal>
  );
}
