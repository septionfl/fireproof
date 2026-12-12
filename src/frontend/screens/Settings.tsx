import { Button, Heading, Inline, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Text } from "@forge/react";
import { useRef, useState } from "react";

import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "../../engine/registry-data";
import { ENGINE_VERSION, EVALUATOR_VERSION, NORMALIZATION_VERSION, REGISTRY_VERSION } from "../../engine/versions";
import { load } from "../api";

type Props = {
  onReset: () => void;
  // For an import: the text of a failure that the modal can no longer show, and
  // undefined when the next reset is sent.
  onFailedUnseen: (message: string | undefined) => void;
};

// Settings: the texts are the plan's, and the claims, the invariants and the
// versions are read from the modules that the engine itself uses.
export function Settings({ onReset, onFailedUnseen }: Props) {
  return (
    <Stack space="space.200">
      <Heading size="medium">Settings</Heading>
      <Heading size="small">Supported claims</Heading>
      <Stack space="space.050">
        {SUPPORTED_CLAIMS.map((claim) => (
          <Text key={`${claim.profileCanonical} ${claim.elementId}`}>{claim.elementId}</Text>
        ))}
        {SUPPORTED_INVARIANTS.map((invariant) => (
          <Text key={`${invariant.profileCanonical} ${invariant.key}`}>{invariant.key} (exact published expression)</Text>
        ))}
      </Stack>
      <Heading size="small">Not evaluated</Heading>
      <Text>Slicing, choice elements, terminology bindings, Must Support, general FHIRPath</Text>
      <Heading size="small">Versions</Heading>
      <Text>
        Engine {ENGINE_VERSION} · Evaluator {EVALUATOR_VERSION} · Normalization {NORMALIZATION_VERSION} · Registry {REGISTRY_VERSION}
      </Text>
      <Inline>
        <ResetDemoData onReset={onReset} onFailedUnseen={onFailedUnseen} />
      </Inline>
    </Stack>
  );
}

function ResetDemoData({ onReset, onFailedUnseen }: Props) {
  const [isOpen, setIsOpen] = useState(false);
  // Whether the modal is open when the answer comes, which the state of the render that sent the
  // reset does not say.
  const isOpenNow = useRef(false);
  const [isResetting, setIsResetting] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  function show(isShown: boolean): void {
    isOpenNow.current = isShown;
    setIsOpen(isShown);
  }

  function reset(): void {
    setFailure(undefined);
    onFailedUnseen(undefined);
    setIsResetting(true);
    // The resolver takes this payload and no other, and it is sent from the modal
    // that asks.
    load<unknown>("resetDemo", { confirm: true }, (settled) => {
      setIsResetting(false);
      if (settled.status === "loaded") {
        show(false);
        onReset();
      } else if (isOpenNow.current) {
        setFailure(settled.message);
      } else {
        onFailedUnseen(settled.message);
      }
    });
  }

  return (
    <>
      <Button
        appearance="danger"
        isDisabled={isResetting}
        onClick={() => {
          setFailure(undefined);
          show(true);
        }}
      >
        Reset demo data
      </Button>
      <ModalTransition>
        {isOpen && (
          <Modal
            onClose={() => {
              show(false);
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
              {isResetting && <Spinner />}
              {/* A reset that is under way cannot be called back, so the button waits for its answer. */}
              <Button
                appearance="subtle"
                isDisabled={isResetting}
                onClick={() => {
                  show(false);
                }}
              >
                Cancel
              </Button>
              <Button appearance="danger" isDisabled={isResetting} onClick={reset}>
                Reset demo data
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
}
