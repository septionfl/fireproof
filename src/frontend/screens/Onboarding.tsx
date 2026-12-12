import {
  Button,
  Heading,
  Inline,
  Label,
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
} from "@forge/react";
import { useRef, useState } from "react";

import { load } from "../api";
import { isTooLargeToImport } from "../labels";

// What loadSample and importBundle answer with.
type Imported = { assessmentId: string; created: boolean };

// Onboarding: the screen of a project that has no assessment. Every text is the
// plan's.
export function Onboarding({ onOpened }: { onOpened: (assessmentId: string) => void }) {
  const [isLoadingSample, setIsLoadingSample] = useState(false);
  const [sampleFailure, setSampleFailure] = useState<string | undefined>(undefined);

  function loadSample(): void {
    setSampleFailure(undefined);
    setIsLoadingSample(true);
    load<Imported>("loadSample", undefined, (settled) => {
      setIsLoadingSample(false);
      if (settled.status === "loaded") {
        onOpened(settled.data.assessmentId);
      } else {
        setSampleFailure(settled.message);
      }
    });
  }

  return (
    <Stack space="space.200">
      <Heading size="large">ContextGuard</Heading>
      <Text>Find out which verification evidence still holds when a FHIR specification changes.</Text>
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
        <Button appearance="primary" isDisabled={isLoadingSample} onClick={loadSample}>
          Load sample migration (US Core 3.1.1 → 6.1.0)
        </Button>
        <ImportBundle isDisabled={isLoadingSample} onOpened={onOpened} />
        {isLoadingSample && <Spinner />}
      </Inline>
    </Stack>
  );
}

// Onboarding: the button "Import assessment bundle" and its modal.
// The page of an assessment has them too, so that a second assessment
// is made without a reset.
export function ImportBundle({ isDisabled, onOpened }: { isDisabled: boolean; onOpened: (assessmentId: string) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  // The text is read when Import is pressed and is not given back to the field as its value: a
  // bundle can be hundreds of kilobytes, and a value crosses the bridge with every change.
  const bundleJson = useRef("");

  function importBundle(): void {
    // A bundle above the limit is not sent.
    if (isTooLargeToImport(bundleJson.current)) {
      setFailure("Too large to import. The limit is 400 KB.");
      return;
    }
    setFailure(undefined);
    setIsImporting(true);
    load<Imported>("importBundle", { bundleJson: bundleJson.current }, (settled) => {
      setIsImporting(false);
      if (settled.status === "loaded") {
        setIsOpen(false);
        onOpened(settled.data.assessmentId);
      } else {
        setFailure(settled.message);
      }
    });
  }

  return (
    <>
      <Button
        isDisabled={isDisabled}
        onClick={() => {
          bundleJson.current = "";
          setFailure(undefined);
          setIsOpen(true);
        }}
      >
        Import assessment bundle
      </Button>
      <ModalTransition>
        {isOpen && (
          <Modal
            onClose={() => {
              setIsOpen(false);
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
                    if (typeof value === "string") {
                      bundleJson.current = value;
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
                  setIsOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button appearance="primary" isDisabled={isImporting} onClick={importBundle}>
                Import
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}
