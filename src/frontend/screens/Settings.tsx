import { Button, Heading, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Text } from "@forge/react";

import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "../../engine/registry-data";
import { ENGINE_VERSION, EVALUATOR_VERSION, NORMALIZATION_VERSION, REGISTRY_VERSION } from "../../engine/versions";
import { load } from "../api";
import { claimLine, invariantLine } from "../labels";
import { useWriteModal, type Write, type Writes } from "../writes";
import { CiGate } from "./CiGate";

type Props = {
  // The app's one write. writeUnderWay is that write as App draws it.
  writes: Writes;
  writeUnderWay: Write | undefined;
  onReset: () => void;
};

type SettingsProps = Props & {
  // As App counts them (writes.ts).
  tokenWritesEnded: number;
  datasetWritesEnded: number;
};

// The claims, the invariants and the versions are read from the modules that the engine itself
// uses. The CI gate is first, because an admin comes here for it most.
export function Settings({ writes, writeUnderWay, onReset, tokenWritesEnded, datasetWritesEnded }: SettingsProps) {
  return (
    <Stack space="space.200">
      <Heading size="medium">Settings</Heading>
      <CiGate writes={writes} writeUnderWay={writeUnderWay} tokenWritesEnded={tokenWritesEnded} datasetWritesEnded={datasetWritesEnded} />
      <Heading size="small">What ContextGuard checks</Heading>
      <Stack space="space.050">
        {SUPPORTED_CLAIMS.map((claim) => (
          <Text key={`${claim.profileCanonical} ${claim.elementId}`}>{claimLine(claim)}</Text>
        ))}
        {SUPPORTED_INVARIANTS.map((invariant) => (
          <Text key={`${invariant.profileCanonical} ${invariant.key}`}>{invariantLine(invariant)}</Text>
        ))}
        <Text>
          ContextGuard doesn't evaluate slicing, choice elements, terminology bindings, Must Support, or general FHIRPath. It doesn't establish US Core or
          FHIR conformance.
        </Text>
      </Stack>
      <Heading size="small">Versions</Heading>
      <Text>
        Engine {ENGINE_VERSION} · Evaluator {EVALUATOR_VERSION} · Normalization {NORMALIZATION_VERSION} · Registry {REGISTRY_VERSION}
      </Text>
      <Stack space="space.100" alignInline="start">
        <Text color="color.text.subtle">Reset demo data starts a fresh dataset for this project. Jira work items stay.</Text>
        <ResetDemoData writes={writes} writeUnderWay={writeUnderWay} onReset={onReset} />
      </Stack>
    </Stack>
  );
}

function ResetDemoData({ writes, writeUnderWay, onReset }: Props) {
  const modal = useWriteModal(writes);
  const { session, failure } = modal.drawn;
  const isResetting = writeUnderWay?.kind === "RESET";

  return (
    <>
      {/* The button waits for every write of the app. A reset under a
      write of a finding would leave that write to the dataset of after the reset. */}
      <Button
        appearance="danger"
        isDisabled={writeUnderWay !== undefined}
        onClick={() => {
          modal.open();
        }}
      >
        Reset demo data
      </Button>
      <ModalTransition>
        {session !== undefined && (
          <Modal
            onClose={() => {
              modal.close(session);
            }}
          >
            <ModalHeader>
              <ModalTitle>Reset demo data</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Starts a fresh dataset; previous demo records are no longer shown. Jira work items are not deleted.</Text>
                {failure !== undefined && (
                  <SectionMessage appearance="error">
                    <Text>{failure}</Text>
                  </SectionMessage>
                )}
              </Stack>
            </ModalBody>
            <ModalFooter>
              {isResetting && <Spinner label="Loading" />}
              {/* A reset that is under way cannot be called back, so the button waits for its answer. */}
              <Button
                appearance="subtle"
                isDisabled={isResetting}
                onClick={() => {
                  modal.close(session);
                }}
              >
                Cancel
              </Button>
              <Button
                appearance="danger"
                isDisabled={writeUnderWay !== undefined}
                onClick={() => {
                  modal.send<unknown>(
                    session,
                    "RESET",
                    (onSettled) => {
                      // The resolver takes this payload and no other, and it is sent from the modal
                      // that asks.
                      load("resetDemo", { confirm: true }, onSettled);
                    },
                    onReset,
                  );
                }}
              >
                Reset demo data
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}
