import {
  Box,
  Button,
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
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  xcss,
} from "@forge/react";
import { useRef, useState } from "react";

import { load } from "../api";
import { isTooLargeToImport } from "../labels";
import { useIsThere, useWriteModal, type Write, type Writes } from "../writes";

// What loadSample and importBundle answer with.
type Imported = { assessmentId: string; created: boolean };

type Props = {
  // The one write of the app. writeUnderWay is that write as App draws it.
  writes: Writes;
  writeUnderWay: Write | undefined;
  onOpened: (assessmentId: string) => void;
};

// The content is as wide as the panel of a decision at most, so
// that its lines stay short on a wide page.
const CONTENT = xcss({ maxWidth: "760px" });

// Onboarding: the screen of a project that has no assessment. The texts above the
// message are the ones of the UI pass, which has no
// heading with the name of the app: the page of Jira has that name above the screen. The message
// and the buttons are the plan's.
export function Onboarding({ writes, writeUnderWay, onOpened }: Props) {
  const [sampleFailure, setSampleFailure] = useState<string | undefined>(undefined);
  const isThere = useIsThere();

  // The button belongs to the Onboarding that drew it, and waits for every write of the app.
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
      // The user may have left Onboarding, and then App shows what
      // the resolver refused.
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
          When a FHIR specification changes, ContextGuard shows which recorded verification evidence still holds, which claims need a new check, and
          which are in conflict. Only a passing check resolves a finding; moving its Jira work item to Done does not.
        </Text>
        <Heading size="small">How it works</Heading>
        <List type="ordered">
          <ListItem>Load the sample, or import an assessment bundle with your specifications, artifacts and recorded evidence.</ListItem>
          <ListItem>ContextGuard compares each claim’s evidence with the target specification and gives it a verdict.</ListItem>
          <ListItem>
            For a claim that needs action, create a work item to track the fix, then update the artifact and revalidate. ContextGuard doesn’t change the work
            item’s status in Jira.
          </ListItem>
        </List>
        <SectionMessage appearance="information">
          <Text>
            Sample data is synthetic. Specifications are published HL7 US Core profiles, plus any synthetic
            specification marked as such.
          </Text>
        </SectionMessage>
        {sampleFailure !== undefined && (
          <SectionMessage appearance="error">
            <Text>{sampleFailure}</Text>
          </SectionMessage>
        )}
        <Inline space="space.100" alignBlock="center">
          <Button appearance="primary" isDisabled={writeUnderWay !== undefined} onClick={loadSample}>
            Load sample migration (US Core 3.1.1 → 6.1.0)
          </Button>
          <ImportBundle writes={writes} writeUnderWay={writeUnderWay} onOpened={onOpened} />
          {writeUnderWay?.kind === "SAMPLE" && <Spinner />}
        </Inline>
      </Stack>
    </Box>
  );
}

// Onboarding: the button "Import assessment bundle" and its modal.
// The page of an assessment has them too, so that a second assessment
// is made without a reset.
export function ImportBundle({ writes, writeUnderWay, onOpened }: Props) {
  const modal = useWriteModal(writes);
  const { session, failure } = modal.drawn;
  // The text is read when Import is pressed and is not given back to the field as its value: a
  // bundle can be hundreds of kilobytes, and a value crosses the bridge with every change. It is
  // kept with the session whose field gave it, so that every modal begins without a text.
  const typed = useRef({ session: 0, bundleJson: "" });
  const isImporting = writeUnderWay?.kind === "IMPORT";

  function importBundle(ofSession: number): void {
    const bundleJson = typed.current.session === ofSession ? typed.current.bundleJson : "";
    // A bundle above the limit is not sent.
    if (isTooLargeToImport(bundleJson)) {
      modal.refuse(ofSession, "Too large to import. The limit is 400 KB.");
      return;
    }
    modal.send<Imported>(
      ofSession,
      "IMPORT",
      (onSettled) => {
        load("importBundle", { bundleJson }, onSettled);
      },
      ({ assessmentId }) => {
        onOpened(assessmentId);
      },
    );
  }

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
        Import assessment bundle
      </Button>
      <ModalTransition>
        {session !== undefined && (
          <Modal
            onClose={() => {
              modal.close(session);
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
                <TextArea
                  id="assessment-bundle"
                  name="assessmentBundle"
                  isMonospaced
                  minimumRows={10}
                  onChange={(event) => {
                    const value: unknown = event.target.value;
                    if (typeof value === "string" && modal.isOpen(session)) {
                      typed.current = { session, bundleJson: value };
                    }
                  }}
                />
                {failure !== undefined && (
                  <SectionMessage appearance="error">
                    <Text>{failure}</Text>
                  </SectionMessage>
                )}
              </Stack>
            </ModalBody>
            <ModalFooter>
              {isImporting && <Spinner />}
              {/* Coordinator, 12 Dec (Step 5): without it the modal closes on Esc only. An import that
                  is under way cannot be called back, so the button waits for its answer. */}
              <Button
                appearance="subtle"
                isDisabled={isImporting}
                onClick={() => {
                  modal.close(session);
                }}
              >
                Cancel
              </Button>
              <Button
                appearance="primary"
                isDisabled={writeUnderWay !== undefined}
                onClick={() => {
                  importBundle(session);
                }}
              >
                Import
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}
