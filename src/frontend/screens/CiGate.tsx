import { Button, Code, Heading, Inline, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Text } from "@forge/react";
import { useEffect, useRef, useState } from "react";

import type { AssessmentListItem, CiGateView, CiTokenState, CreatedCiToken } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { assessmentOptions, formatTime } from "../labels";
import { useIsThere, useWriteModal, type Write, type Writes } from "../writes";

// A token that the section shows, to one who may revoke it: an active one, or one that only a
// revocation clears (not stored completely; points 8 and 9: not readable).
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
      return "The last token was not stored completely. Revoke it before you create a new one.";
    case "UNREADABLE":
      return "The stored token could not be read. Revoke it before you create a new one.";
  }
}

// A reading, and how many writes that can change what it read had ended when it began: the writes
// of the token for the state of the token, and the sample, an import and a reset for the list.
type Reading<T> = { afterWrites: number; read: Loaded<T> };

// A reading that began before the end of the last of those writes is
// of a state that may be gone, also when another screen sent that write. Until the reading after it
// has come, the section shows no state and offers no button of the token, and shows
// no id of an assessment.
function currentOf<T>(reading: Reading<T>, writesEnded: number): Loaded<T> {
  return reading.afterWrites === writesEnded ? reading.read : { status: "loading" };
}

type Props = {
  // The one write of the app, as Settings has it.
  writes: Writes;
  writeUnderWay: Write | undefined;
  // As App counts them (writes.ts).
  tokenWritesEnded: number;
  datasetWritesEnded: number;
};

// The section of the CI gate in Settings, with the approved copy of the spec
// (section 8), and the assessments of the active generation with their ids, which a pipeline names
// in its query.
export function CiGate({ writes, writeUnderWay, tokenWritesEnded, datasetWritesEnded }: Props) {
  const [reading, setReading] = useState<Reading<CiGateView>>({ afterWrites: tokenWritesEnded, read: { status: "loading" } });
  const [listReading, setListReading] = useState<Reading<AssessmentListItem[]>>({ afterWrites: datasetWritesEnded, read: { status: "loading" } });
  const [failure, setFailure] = useState<string | undefined>(undefined);
  // The token is kept only while its modal is open (it is shown once).
  // As with the other modals, each opening is a session, so a Done or an Esc of an earlier one leaves it open.
  const [shownToken, setShownToken] = useState<{ session: number; token: string } | undefined>(undefined);
  const tokensShown = useRef(0);
  // What a callback asks: the state of the token now, not the one of the document of its click.
  const readingNow = useRef<Reading<CiGateView>>(reading);
  const isThere = useIsThere();
  const revoke = useWriteModal(writes);
  const gate = currentOf(reading, tokenWritesEnded);
  const list = currentOf(listReading, datasetWritesEnded);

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

  // Read again when a sample, an import or a reset has ended, also one whose answer
  // was lost, so that no id is shown that a pipeline can no longer name.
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

  // For every write: a click that arrives late does what the section offers now,
  // or nothing.
  function create(): void {
    const now = gateNow();
    if (!isThere() || writes.underWay !== undefined || now.status !== "loaded" || !now.data.canManage || now.data.token.state !== "NONE") {
      return;
    }
    setFailure(undefined);
    writes.begin("CREATE_TOKEN");
    load<CreatedCiToken>("createCiToken", {}, (settled) => {
      // When Settings was left before the answer came, the token is never shown, and
      // an admin revokes it and creates another.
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
        A CI pipeline can ask whether an assessment of this project passes. Only a passing check resolves a finding. It can also send a changed artifact, which ContextGuard checks before it answers.
      </Text>
      {gate.status === "loading" && <Spinner />}
      {gate.status === "failed" && (
        <SectionMessage appearance="error">
          <Text>{gate.message}</Text>
        </SectionMessage>
      )}
      {gate.status === "loaded" && (
        <>
          {gate.data.canManage && (
            <Inline space="space.100" alignBlock="center">
              <Text>Gate URL</Text>
              <Code>{gate.data.url}</Code>
            </Inline>
          )}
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
        </>
      )}
      {failure !== undefined && (
        <SectionMessage appearance="error">
          <Text>{failure}</Text>
        </SectionMessage>
      )}
      {list.status === "failed" && (
        <SectionMessage appearance="error">
          <Text>{list.message}</Text>
        </SectionMessage>
      )}
      {list.status === "loaded" &&
        assessmentOptions(list.data).map(({ label, value }) => (
          <Inline key={value} space="space.100" alignBlock="center">
            <Text>{label}</Text>
            <Code>{value}</Code>
          </Inline>
        ))}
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
              {isRevoking && <Spinner />}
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
                  // A confirmation that arrives when the section no longer shows a
                  // token, such as after an answer that the bridge lost, sends nothing.
                  if (!offersRevocation(gateNow())) {
                    return;
                  }
                  // The state is read again when the write ends, whatever its answer,
                  // because the handler may have revoked the token (the resolver revokeCiToken).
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
