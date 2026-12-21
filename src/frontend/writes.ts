import { useLayoutEffect, useRef, useState } from "react";

import type { Settled } from "./api";

// The app has one write at a time. A write is a call that changes what is stored: the three on a
// finding screen, the sample, an import and a reset. Two at once went wrong. A finding write whose
// handler waited for Jira wrote into the dataset after a reset. And a cancelled modal's
// confirmation reset the data under a check. So App keeps the write under way, above the screens,
// and while there is one no screen begins another. Two tabs remain a limit. Creating and revoking
// the CI gate token are writes too.
export type Write = { kind: "CHECK" | "REVALIDATION" | "WORK_ITEM" | "SAMPLE" | "IMPORT" | "RESET" | "CREATE_TOKEN" | "REVOKE_TOKEN" };

// What the resolver refused of a write whose screen can no longer show it. It has an id, so its
// Dismiss removes this message and not a later write's.
export type FailedWrite = { id: number; message: string };

export type Writes = {
  // The write that was sent and not yet answered, from whichever screen sent it. A callback asks
  // this one. A document is drawn from what App hands down, or from a finding guard's state.
  underWay: Write | undefined;
  // What a mounted finding screen does when the write is answered. Undefined while no such screen
  // is mounted.
  whenAnswered: (() => void) | undefined;
  // The call is sent. Whatever App still shows of an earlier failure is cleared with it.
  begin: (kind: Write["kind"]) => Write;
  // The answer has come: the write is over for every screen.
  end: () => void;
  failedUnseen: (message: string) => void;
  // Token writes that have ended (answered, refused or lost), from whichever Settings sent them. A
  // token reading that began before the last of them may show a state that is gone. That holds even
  // in a Settings reopened while the write was under way.
  tokenWritesEnded: number;
};

// One per app session. underWay, unseenFailure and the two counts are what App draws.
// datasetWritesEnded counts the samples, imports and resets that have ended (answered, refused or
// lost). A lost one may have changed the assessments, so their list is read again after each.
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

// Whether the component is mounted. A layout effect sets it: its cleanup runs when the component is
// removed, and a plain effect's cleanup runs some time after that.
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
  // The open modal's token.
  session: number | undefined;
  // What was refused of that modal's call.
  failure: string | undefined;
};

export type WriteModal = {
  // The modal as the newest document has it.
  drawn: ModalState;
  open: () => void;
  // Cancel, and Esc.
  close: (session: number) => void;
  // Whether this is the open modal, on a mounted component.
  isOpen: (session: number) => boolean;
  // Whether send would send this modal's write now: the modal is open and no app write is under way.
  maySend: (session: number) => boolean;
  // A refusal of the screen itself, which sends nothing.
  refuse: (session: number, failure: string) => void;
  // The modal shows something else than what was refused, so the refusal goes.
  clearFailure: (session: number) => void;
  // call sends this modal's write, and whenDone receives what the resolver answered when it was
  // done. holdsWhatWasSent says whether the modal still holds the input that was sent. Without it a
  // refusal is always about what the modal holds.
  send: <T>(
    session: number,
    kind: Write["kind"],
    call: (onSettled: (settled: Settled<T>) => void) => void,
    whenDone: (data: T) => void,
    holdsWhatWasSent?: () => boolean,
  ) => void;
};

// The import modal and the reset modal, each of which asks and then sends one write. As with a
// finding's modals, every opening is a session with a token. A callback from an ended session, or
// from a removed component, does nothing.
export function useWriteModal(writes: Writes): WriteModal {
  // now is the current modal, which a callback reads; drawn is the newest document's modal.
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

  function maySend(session: number): boolean {
    return isOpen(session) && writes.underWay === undefined;
  }

  // The button that opens the modal waits for every app write. A click that arrives while the modal
  // is open leaves that modal as it is.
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

  // Every keystroke calls this. A document crosses the bridge, so one is drawn only when a refusal
  // goes.
  function clearFailure(session: number): void {
    if (isOpen(session) && now.current.failure !== undefined) {
      become({ session, failure: undefined });
    }
  }

  function send<T>(
    session: number,
    kind: Write["kind"],
    call: (onSettled: (settled: Settled<T>) => void) => void,
    whenDone: (data: T) => void,
    holdsWhatWasSent: () => boolean = () => true,
  ): void {
    if (!maySend(session)) {
      return;
    }
    become({ session, failure: undefined });
    writes.begin(kind);
    call((settled) => {
      if (settled.status === "loaded") {
        close(session);
        // whenDone takes the user to another screen. The write ends after that, so a finding shown
        // now is not read again for nothing.
        whenDone(settled.data);
        writes.end();
        return;
      }
      writes.end();
      // Esc closes the modal while its call is under way, and the user may have left the screen.
      // What the resolver then refuses is shown by App.
      // A refusal of an input that the user has since changed is about nothing on the screen.
      if (isOpen(session)) {
        if (holdsWhatWasSent()) {
          become({ session, failure: settled.message });
        }
      } else {
        writes.failedUnseen(settled.message);
      }
    });
  }

  return { drawn, open, close, isOpen, maySend, refuse, clearFailure, send };
}
