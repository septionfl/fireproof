import { Button, Code, CodeBlock, Heading, Inline, List, ListItem, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useRef, useState } from "react";

import { INCOMPLETE_TOKEN_TEXT, UNREADABLE_TOKEN_TEXT } from "../../ci/token-texts";
import type { AssessmentListItem, CiGateView, CiTokenState, CreatedCiToken } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { GATE_WORKFLOW } from "../ci-workflow";
import { assessmentOptions, formatTime } from "../labels";
import { useIsThere, useWriteModal, type Write, type Writes } from "../writes";

// A token that the section shows to someone who may revoke it. It is either active, or in a state
// that only a revocation clears (not stored completely, or not readable).
function offersRevocation(gate: Loaded<CiGateView>): boolean {
  return gate.status === "loaded" && gate.data.canManage && gate.data.token.state !== "NONE";
}

function lineOf(token: CiTokenState): string {
  switch (token.state) {
    case "NONE":
      return "No token.";
    case "ACTIVE":
      return `Token active since ${formatTime(token.createdAt)}`;
    case "INCOMPLETE":
      return INCOMPLETE_TOKEN_TEXT;
    case "UNREADABLE":
      return UNREADABLE_TOKEN_TEXT;
  }
}

// A reading, and how many writes that can change what it read had ended when it began. Token writes
// count for the token state; the sample, an import and a reset count for the list.
type Reading<T> = { afterWrites: number; read: Loaded<T> };

// A reading that began before the last of those writes ended may show a state that is gone, even
// when another screen sent that write. Until the next reading arrives, the section shows no state,
// offers no token button, and shows no assessment id.
function currentOf<T>(reading: Reading<T>, writesEnded: number): Loaded<T> {
  return reading.afterWrites === writesEnded ? reading.read : { status: "loading" };
}

type Props = {
  // The app's one write, as Settings has it.
  writes: Writes;
  writeUnderWay: Write | undefined;
  // As App counts them (writes.ts).
  tokenWritesEnded: number;
  datasetWritesEnded: number;
};

// The CI gate section in Settings, in the three steps of a setup. It lists the active generation's
// assessments with their ids, which a pipeline names in its query.
export function CiGate({ writes, writeUnderWay, tokenWritesEnded, datasetWritesEnded }: Props) {
  const [reading, setReading] = useState<Reading<CiGateView>>({ afterWrites: tokenWritesEnded, read: { status: "loading" } });
  const [listReading, setListReading] = useState<Reading<AssessmentListItem[]>>({ afterWrites: datasetWritesEnded, read: { status: "loading" } });
  const [failure, setFailure] = useState<string | undefined>(undefined);
  // The token is kept only while its modal is open (it is shown once). As with the other modals,
  // each opening is a session, so a Done or an Esc from an earlier one leaves it open.
  const [shownToken, setShownToken] = useState<{ session: number; token: string } | undefined>(undefined);
  const tokensShown = useRef(0);
  // What a callback asks: the token's current state, not the state in its click's document.
  const readingNow = useRef<Reading<CiGateView>>(reading);
  const isThere = useIsThere();
  const revoke = useWriteModal(writes);
  const gate = currentOf(reading, tokenWritesEnded);
  const list = currentOf(listReading, datasetWritesEnded);
  // Only who may create a token sees where to send it, and step 2 says below only when it is there.
  const shownUrl = gate.status === "loaded" && gate.data.canManage ? gate.data.url : undefined;

  function gateNow(): Loaded<CiGateView> {
    return currentOf(readingNow.current, writes.tokenWritesEnded);
  }

  useEffect(() => {
    let isCurrent = true;
    load<CiGateView>("getCiGate", undefined, (settled) => {
      if (isCurrent) {
        const read = { afterWrites: tokenWritesEnded, read: settled };
        readingNow.current = read;
        setReading(read);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [tokenWritesEnded]);

  // Read again when a sample, an import or a reset has ended, even one whose answer was lost. So no
  // id is shown that a pipeline can no longer name.
  useEffect(() => {
    let isCurrent = true;
    load<AssessmentListItem[]>("listAssessments", undefined, (settled) => {
      if (isCurrent) {
        setListReading({ afterWrites: datasetWritesEnded, read: settled });
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [datasetWritesEnded]);

  // As for every write: a click that arrives late does what the section offers now, or nothing.
  function create(): void {
    const now = gateNow();
    if (!isThere() || writes.underWay !== undefined || now.status !== "loaded" || !now.data.canManage || now.data.token.state !== "NONE") {
      return;
    }
    setFailure(undefined);
    writes.begin("CREATE_TOKEN");
    load<CreatedCiToken>("createCiToken", {}, (settled) => {
      // If Settings was left before the answer came, the token is never shown. An admin then
      // revokes it and creates another.
      if (isThere()) {
        if (settled.status === "loaded") {
          tokensShown.current += 1;
          setShownToken({ session: tokensShown.current, token: settled.data.token });
        } else {
          setFailure(settled.message);
        }
      } else if (settled.status === "failed") {
        writes.failedUnseen(settled.message);
      }
      writes.end();
    });
  }

  function closeToken(session: number): void {
    setShownToken((shown) => (shown?.session === session ? undefined : shown));
  }

  const { session, failure: revokeFailure } = revoke.drawn;
  const isRevoking = writeUnderWay?.kind === "REVOKE_TOKEN";

  return (
    <Stack space="space.100">
      <Heading size="small">CI gate</Heading>
      <Text>
        Let a CI pipeline ask ContextGuard whether a release can go ahead. The build passes only when no finding needs action or context. A pipeline can also
        send a changed artifact, which ContextGuard checks before it answers.
      </Text>
      <Heading size="xsmall">1. Create a token</Heading>
      {gate.status === "loading" && <Spinner label="Loading" />}
      {gate.status === "failed" && (
        <SectionMessage appearance="error">
          <Text>{gate.message}</Text>
        </SectionMessage>
      )}
      {gate.status === "loaded" && (
        <>
          <Text>{lineOf(gate.data.token)}</Text>
          {gate.data.canManage && (
            <Inline>
              {gate.data.token.state === "NONE" ? (
                <Button appearance="primary" isDisabled={writeUnderWay !== undefined} onClick={create}>
                  Create token
                </Button>
              ) : (
                <Button
                  isDisabled={writeUnderWay !== undefined}
                  onClick={() => {
                    revoke.open();
                  }}
                >
                  Revoke token
                </Button>
              )}
            </Inline>
          )}
          <Text color="color.text.subtle">ContextGuard shows a token once. Store it as a secret in your CI system.</Text>
          {!gate.data.canManage && <Text>Ask a project admin to create a token.</Text>}
        </>
      )}
      {failure !== undefined && (
        <SectionMessage appearance="error">
          <Text>{failure}</Text>
        </SectionMessage>
      )}
      <Heading size="xsmall">2. Add two secrets</Heading>
      <List type="unordered">
        <ListItem>{shownUrl !== undefined ? "CONTEXTGUARD_GATE_URL: the gate URL below." : "CONTEXTGUARD_GATE_URL: the gate URL, which a project admin can copy here."}</ListItem>
        <ListItem>CONTEXTGUARD_TOKEN: the token from step 1.</ListItem>
      </List>
      {shownUrl !== undefined && <Code>{shownUrl}</Code>}
      <Text color="color.text.subtle">Treat both as secrets. Don't paste them into chats, files, or screenshots.</Text>
      <Heading size="xsmall">3. Add the workflow</Heading>
      {/* The sentence asks for one of the ids listed below it, so it shows only when one is. */}
      {list.status === "loaded" && list.data.length > 0 && (
        <Text>Set the repository variable CONTEXTGUARD_ASSESSMENT_ID to one of these assessment ids, then add this workflow under .github/workflows/.</Text>
      )}
      {list.status === "failed" && (
        <SectionMessage appearance="error">
          <Text>{list.message}</Text>
        </SectionMessage>
      )}
      {list.status === "loaded" && list.data.length === 0 && <Text>Load the sample or import your data first. Each assessment then appears here with its id.</Text>}
      {list.status === "loaded" &&
        assessmentOptions(list.data).map(({ label, value }) => (
          <Inline key={value} space="space.100" alignBlock="center">
            <Text>{label}</Text>
            <Code>{value}</Code>
          </Inline>
        ))}
      <CodeBlock language="yaml" text={GATE_WORKFLOW} />
      <Text>Exit 0: the gate passes. Exit 1: it's blocked, and the answer names the verdicts that block it. Exit 2: ContextGuard couldn't evaluate it.</Text>
      <Text color="color.text.subtle">To send a changed artifact from the pipeline, use the second example workflow in the repository.</Text>
      <ModalTransition>
        {shownToken !== undefined && (
          <Modal
            onClose={() => {
              closeToken(shownToken.session);
            }}
          >
            <ModalHeader>
              <ModalTitle>Copy the token now</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <SectionMessage appearance="warning">
                  <Text>ContextGuard shows this token only once.</Text>
                </SectionMessage>
                <Code>{shownToken.token}</Code>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="primary"
                onClick={() => {
                  closeToken(shownToken.session);
                }}
              >
                Done
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
      <ModalTransition>
        {session !== undefined && (
          <Modal
            onClose={() => {
              revoke.close(session);
            }}
          >
            <ModalHeader>
              <ModalTitle>Revoke token</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Pipelines that use this token will fail until you create a new one.</Text>
                {revokeFailure !== undefined && (
                  <SectionMessage appearance="error">
                    <Text>{revokeFailure}</Text>
                  </SectionMessage>
                )}
              </Stack>
            </ModalBody>
            <ModalFooter>
              {isRevoking && <Spinner label="Loading" />}
              {/* As the modal of a reset: a revocation under way cannot be called back. */}
              <Button
                appearance="subtle"
                isDisabled={isRevoking}
                onClick={() => {
                  revoke.close(session);
                }}
              >
                Cancel
              </Button>
              <Button
                appearance="danger"
                isDisabled={writeUnderWay !== undefined || !offersRevocation(gate)}
                onClick={() => {
                  // A confirmation that arrives when the section no longer shows a token, such as
                  // after an answer that the bridge lost, sends nothing.
                  if (!offersRevocation(gateNow())) {
                    return;
                  }
                  // The state is read again when the write ends, whatever its answer, because the
                  // handler may have revoked the token (the revokeCiToken resolver).
                  revoke.send<unknown>(
                    session,
                    "REVOKE_TOKEN",
                    (onSettled) => {
                      // The resolver takes this payload and no other.
                      load<unknown>("revokeCiToken", { confirm: true }, onSettled);
                    },
                    () => undefined,
                  );
                }}
              >
                Revoke token
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}
