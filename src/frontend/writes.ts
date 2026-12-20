import { useLayoutEffect, useRef, useState } from "react";

import type { Settled } from "./api";

// The app has one write at a time. A write is a call that changes what is stored: the three
// of the screen of a finding, the sample, an import and a reset. Two at once went wrong: a
// write of a finding whose handler waited for Jira wrote into the dataset of after a reset, and the
// confirmation of a modal that was cancelled reset the data under a check. So App keeps the write
// that is under way, above the screens, and while there is one no screen begins another.
// Two tabs remain a limitation.
// Creating and revoking the token of the CI gate are writes too.
export type Write = { kind: "CHECK" | "REVALIDATION" | "WORK_ITEM" | "SAMPLE" | "IMPORT" | "RESET" | "CREATE_TOKEN" | "REVOKE_TOKEN" };

// What the resolver refused of a write whose screen can
// no longer show it. It has an id, so that its Dismiss takes away this message and not the
// one of a later write.
export type FailedWrite = { id: number; message: string };

export type Writes = {
  // The write that was sent and is not answered, of whichever screen sent it. A callback asks this
  // one. A document is drawn from what App hands down, or from the state of the guard of a finding.
  underWay: Write | undefined;
  // What the screen of a finding that is mounted does when the write is answered. Undefined
  // while no such screen is there.
  whenAnswered: (() => void) | undefined;
  // The call is sent. What App still shows of an earlier failure goes with it.
  begin: (kind: Write["kind"]) => Write;
  // The answer has come: the write is over for every screen.
  end: () => void;
  failedUnseen: (message: string) => void;
  // The writes of the token that have ended, answered, refused or lost, of whichever
  // Settings sent them. A reading of the token that began before the last of them may show a state
  // that is gone, also in a Settings that was opened again while the write was under way.
  tokenWritesEnded: number;
};

// One for a session of the app. underWay, unseenFailure and the two counts are what App draws.
// datasetWritesEnded counts the samples, imports and resets that have ended, answered, refused or
// lost: one that is lost may have changed the assessments, so a list of them is read again after
// each.
export function useWrites(): {
  writes: Writes;
  underWay: Write | undefined;
  unseenFailure: FailedWrite | undefined;
  dismiss: (id: number) => void;
  tokenWritesEnded: number;
  datasetWritesEnded: number;
} {
  const [underWay, setUnderWay] = useState<Write | undefined>(undefined);
  const [unseenFailure, setUnseenFailure] = useState<FailedWrite | undefined>(undefined);
  const [tokenWritesEnded, setTokenWritesEnded] = useState(0);
  const [datasetWritesEnded, setDatasetWritesEnded] = useState(0);
  const [writes] = useState((): Writes => {
    let failures = 0;
    const made: Writes = {
      underWay: undefined,
      whenAnswered: undefined,
      tokenWritesEnded: 0,
      begin: (kind) => {
        const write = { kind };
        made.underWay = write;
        setUnderWay(write);
        setUnseenFailure(undefined);
        return write;
      },
      end: () => {
        if (made.underWay?.kind === "CREATE_TOKEN" || made.underWay?.kind === "REVOKE_TOKEN") {
          made.tokenWritesEnded += 1;
          setTokenWritesEnded(made.tokenWritesEnded);
        }
        if (made.underWay?.kind === "SAMPLE" || made.underWay?.kind === "IMPORT" || made.underWay?.kind === "RESET") {
          setDatasetWritesEnded((count) => count + 1);
        }
        made.underWay = undefined;
        setUnderWay(undefined);
        made.whenAnswered?.();
      },
      failedUnseen: (message) => {
        failures += 1;
        setUnseenFailure({ id: failures, message });
      },
    };
    return made;
  });

  function dismiss(id: number): void {
    setUnseenFailure((shown) => (shown?.id === id ? undefined : shown));
  }

  return { writes, underWay, unseenFailure, dismiss, tokenWritesEnded, datasetWritesEnded };
}

// Whether the component is there. A layout effect sets it: its cleanup runs when the component is
// taken away, and the one of an effect some time after that.
export function useIsThere(): () => boolean {
  const isThere = useRef(false);

  useLayoutEffect(() => {
    isThere.current = true;
    return () => {
      isThere.current = false;
    };
  }, []);

  return () => isThere.current;
}

type ModalState = {
  // The token of the modal that is open.
  session: number | undefined;
  // What was refused of the call of that modal.
  failure: string | undefined;
};

export type WriteModal = {
  // The modal as the newest document has it.
  drawn: ModalState;
  open: () => void;
  // Cancel, and Esc.
  close: (session: number) => void;
  // Whether this is the modal that is open, on a component that is there.
  isOpen: (session: number) => boolean;
  // A refusal of the screen itself, which sends nothing.
  refuse: (session: number, failure: string) => void;
  // call sends the write of this modal, and whenDone has what the resolver answered when it was done.
  send: <T>(session: number, kind: Write["kind"], call: (onSettled: (settled: Settled<T>) => void) => void, whenDone: (data: T) => void) => void;
};

// The modal of an import and the one of a reset, each of which asks and then sends one
// write. As the modals of a finding, every opening is a session with a token, and a
// callback of a session that is over, or of a component that was taken away, does nothing.
export function useWriteModal(writes: Writes): WriteModal {
  // now is the modal at this moment, which a callback asks; drawn is the one of the newest document.
  const [drawn, setDrawn] = useState<ModalState>({ session: undefined, failure: undefined });
  const now = useRef(drawn);
  const sessionsOpened = useRef(0);
  const isThere = useIsThere();

  function become(next: ModalState): void {
    now.current = next;
    setDrawn(next);
  }

  function isOpen(session: number): boolean {
    return isThere() && now.current.session === session;
  }

  // The button that opens the modal waits for every write of the app. A click
  // that arrives while the modal is open leaves that modal as it is.
  function open(): void {
    if (!isThere() || writes.underWay !== undefined || now.current.session !== undefined) {
      return;
    }
    sessionsOpened.current += 1;
    become({ session: sessionsOpened.current, failure: undefined });
  }

  function close(session: number): void {
    if (isOpen(session)) {
      become({ session: undefined, failure: undefined });
    }
  }

  function refuse(session: number, failure: string): void {
    if (isOpen(session)) {
      become({ session, failure });
    }
  }

  function send<T>(session: number, kind: Write["kind"], call: (onSettled: (settled: Settled<T>) => void) => void, whenDone: (data: T) => void): void {
    if (!isOpen(session) || writes.underWay !== undefined) {
      return;
    }
    become({ session, failure: undefined });
    writes.begin(kind);
    call((settled) => {
      if (settled.status === "loaded") {
        close(session);
        // whenDone takes the user to another screen. The write is over after that, so that a
        // finding that is shown now is not read again for nothing.
        whenDone(settled.data);
        writes.end();
        return;
      }
      writes.end();
      // Esc closes the modal while its call is under way, and the user may have left
      // the screen. What the resolver then refuses is shown by App.
      if (isOpen(session)) {
        become({ session, failure: settled.message });
      } else {
        writes.failedUnseen(settled.message);
      }
    });
  }

  return { drawn, open, close, isOpen, refuse, send };
}
