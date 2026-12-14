import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { verdictGroup } from "../../engine/group";
import type { FindingView } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { isTooLargeToRevalidate, recoveryActions } from "../labels";

// The one guard for the operations of the screen of a finding. Three reviews found the same
// kind of fault on that screen: a callback that arrived late, or a part of the screen that was
// mounted anew, sent the artifact of before or a call that no longer applied. Each part of the
// screen kept the state of its own call, so a rule held only where a part knew of the others. Here
// that state is in one place, which is there for as long as the screen is: also while a reading
// that failed has its message in the place of the finding.
//
// What holds, whatever the order of clicks and answers:
//   I1  a revalidation sends the text of the modal that is open, and that modal alone sends it;
//   I2  the screen has at most one write under way, from when its call is sent until the reading
//       after it was answered;
//   I3  no call is sent by a callback whose condition the newest view no longer meets.
// tests/frontend/finding-guard.property.test.ts holds the three for orders that are drawn.

// The modal that is open: the one of a revalidation, with the text that its field began with and
// what the resolver refused of it, or the question of "Create anyway".
export type Session = { kind: "REVALIDATION"; token: number; startText: string; failure: string | undefined } | { kind: "CREATE_ANYWAY"; token: number };

// The call that was sent and is not answered.
export type Operation = { kind: "CHECK" | "REVALIDATION" | "WORK_ITEM"; token: number };

export type GuardState = {
  view: Loaded<FindingView>;
  // The number of the modal or the call that began last. A modal and a call have it as their
  // token, and a button of the page belongs to the turn in which its document was drawn.
  turn: number;
  session: Session | undefined;
  operation: Operation | undefined;
  // The finding is read again after a write, and that reading is not answered yet.
  isReadingAgain: boolean;
  // What the resolver refused of "Run check", and of the last call for the work item.
  checkFailure: string | undefined;
  workItemFailure: string | undefined;
};

export type FindingGuard = {
  // The state as the newest document has it.
  drawn: GuardState;
  // A click of the page gives the turn of its document, and a callback of a modal the token of
  // that modal: one that is not of now begins nothing.
  runCheck: (turn: number) => void;
  openRevalidation: (turn: number) => void;
  typeRevision: (session: number, text: string) => void;
  revalidate: (session: number) => void;
  createWorkItem: (turn: number) => void;
  checkAgain: (turn: number) => void;
  askCreateAnyway: (turn: number) => void;
  confirmCreateAnyway: (session: number) => void;
  closeModal: (session: number) => void;
};

// I2: a write is under way from its call to the answer of the reading after it.
export function isBusy(state: GuardState): boolean {
  return state.operation !== undefined || state.isReadingAgain;
}

// Nothing is under way and no modal is open: a button of the page can begin something.
export function isIdle(state: GuardState): boolean {
  return !isBusy(state) && state.session === undefined;
}

// What a view offers. The screen draws its buttons from these, and the guard asks them again when
// a click arrives (I3), so what is drawn and what is taken cannot differ.

// A rule that is not evaluated has no check to run.
export function offersCheck(view: FindingView): boolean {
  return view.canEdit && view.live.targetConstraint.kind === "ELEMENT";
}

export function offersRevalidation(view: FindingView): boolean {
  return view.canEdit;
}

export function needsAction(view: FindingView): boolean {
  return verdictGroup(view.row.verdict) === "NEEDS_ACTION";
}

// For a finding that needs action, a user who can create issues, and no
// work item.
export function offersCreate(view: FindingView): boolean {
  return view.row.workItem === "NONE" && needsAction(view) && view.canCreateWorkItem;
}

// From retryNotBefore on, for whoever can create issues.
export function offersCheckAgain(view: FindingView, now: string): boolean {
  return view.canCreateWorkItem && recoveryActions(view.recovery, now).includes("CHECK_AGAIN");
}

// The resolver creates for a finding that needs action and for no other.
export function offersCreateAnyway(view: FindingView, now: string): boolean {
  return view.canCreateWorkItem && needsAction(view) && recoveryActions(view.recovery, now).includes("CREATE_ANYWAY");
}

const AT_FIRST: GuardState = { view: { status: "loading" }, turn: 0, session: undefined, operation: undefined, isReadingAgain: false, checkFailure: undefined, workItemFailure: undefined };

function revalidationOf(state: GuardState, token: number): Extract<Session, { kind: "REVALIDATION" }> | undefined {
  return state.session?.kind === "REVALIDATION" && state.session.token === token ? state.session : undefined;
}

// The clock of the browser, which the buttons of an open outcome are drawn by.
function timeOfNow(): string {
  return new Date().toISOString();
}

// onFailedUnseen: The text of a failure that the screen can no
// longer show, and undefined when the next call of that kind is sent.
export function useFindingGuard(findingId: string, onFailedUnseen: (message: string | undefined) => void): FindingGuard {
  // now is the state at this moment, which a callback asks; drawn is the state of the newest
  // document. The two are set together, and every change is one document: none is
  // between the answer to a call and the beginning of the reading after it.
  const now = useRef(AT_FIRST);
  const [drawn, setDrawn] = useState(AT_FIRST);
  // The number of the reading that began last. Only its answer is taken.
  const latestReading = useRef(0);
  // The text of the field of the revalidation that is open. It is read when Revalidate is pressed
  // and is not given back to the field as its value.
  const revisionText = useRef("");
  // Whether the screen is there when an answer comes. A layout effect: its cleanup runs when the
  // screen is taken away, and the one of an effect some time after that.
  const isThere = useRef(true);
  useLayoutEffect(() => {
    isThere.current = true;
    return () => {
      isThere.current = false;
    };
  }, []);

  const become = useCallback((next: GuardState): void => {
    now.current = next;
    setDrawn(next);
  }, []);

  const read = useCallback((): void => {
    latestReading.current += 1;
    const reading = latestReading.current;
    load<FindingView>("getFinding", { findingId }, (settled) => {
      if (reading === latestReading.current) {
        become({ ...now.current, view: settled, isReadingAgain: false });
      }
    });
  }, [findingId, become]);

  useEffect(() => {
    read();
  }, [read]);

  // The view for a click of the page: its document is the one of now, nothing is under way, and
  // no modal is open.
  function viewFor(turn: number): FindingView | undefined {
    const state = now.current;
    return turn === state.turn && isIdle(state) && state.view.status === "loaded" ? state.view.data : undefined;
  }

  function begin(kind: Operation["kind"], changes: Partial<GuardState>): number {
    const token = now.current.turn + 1;
    become({ ...now.current, ...changes, turn: token, operation: { kind, token } });
    return token;
  }

  // The call is over, and the reading after it has begun, in one change.
  function readAgain(changes: Partial<GuardState>): void {
    become({ ...now.current, ...changes, operation: undefined, isReadingAgain: true });
    read();
  }

  function runCheck(turn: number): void {
    const view = viewFor(turn);
    if (view === undefined || !offersCheck(view)) {
      return;
    }
    const token = begin("CHECK", { checkFailure: undefined });
    load<unknown>("runCheck", { findingId }, (settled) => {
      if (now.current.operation?.token !== token || !isThere.current) {
        return;
      }
      if (settled.status === "loaded") {
        readAgain({});
      } else {
        become({ ...now.current, operation: undefined, checkFailure: settled.message });
      }
    });
  }

  // The modal begins with the artifact of the view of now, and what it sends without
  // a change is what its field shows.
  function openRevalidation(turn: number): void {
    const view = viewFor(turn);
    if (view === undefined || !offersRevalidation(view)) {
      return;
    }
    const token = now.current.turn + 1;
    const startText = JSON.stringify(view.artifact.resource, null, 2);
    revisionText.current = startText;
    become({ ...now.current, turn: token, session: { kind: "REVALIDATION", token, startText, failure: undefined } });
  }

  function typeRevision(session: number, text: string): void {
    if (revalidationOf(now.current, session) !== undefined) {
      revisionText.current = text;
    }
  }

  function revalidate(session: number): void {
    const state = now.current;
    const modal = revalidationOf(state, session);
    if (modal === undefined || isBusy(state) || state.view.status !== "loaded" || !offersRevalidation(state.view.data)) {
      return;
    }
    const revisionJson = revisionText.current;
    // A revision above the limit is not sent.
    if (isTooLargeToRevalidate(findingId, revisionJson)) {
      become({ ...state, session: { ...modal, failure: "Too large. The limit is 100 KB." } });
      return;
    }
    const token = begin("REVALIDATION", { session: { ...modal, failure: undefined }, checkFailure: undefined });
    onFailedUnseen(undefined);
    load<unknown>("runCheck", { findingId, revisionJson }, (settled) => {
      const answered = now.current;
      if (answered.operation?.token !== token) {
        return;
      }
      if (settled.status === "loaded") {
        // The reading begins, the modal closes and the check is over, in one document.
        if (isThere.current) {
          readAgain({ session: undefined });
        }
        return;
      }
      // Esc closes the modal while the check is under way. What the resolver then refuses is shown
      // by the page, as when the user has left the finding.
      const modalOfTheCheck = isThere.current ? revalidationOf(answered, session) : undefined;
      if (modalOfTheCheck !== undefined) {
        become({ ...answered, operation: undefined, session: { ...modalOfTheCheck, failure: settled.message } });
        return;
      }
      become({ ...answered, operation: undefined });
      onFailedUnseen(settled.message);
    });
  }

  // "Check again" sends recoverOnly, and "Create anyway" confirmCreateAnyway alone.
  function callForTheWorkItem(mode: { recoverOnly?: true; confirmCreateAnyway?: true }): void {
    const token = begin("WORK_ITEM", { session: undefined, workItemFailure: undefined });
    onFailedUnseen(undefined);
    load<unknown>("createRemediation", { findingId, ...mode }, (settled) => {
      if (now.current.operation?.token !== token) {
        return;
      }
      if (!isThere.current) {
        // The user has left the finding, so the page shows
        // what was refused.
        if (settled.status === "failed") {
          onFailedUnseen(settled.message);
        }
        return;
      }
      // The finding is read again after every answer. A call that was refused may have
      // written too.
      readAgain({ workItemFailure: settled.status === "failed" ? settled.message : undefined });
    });
  }

  function createWorkItem(turn: number): void {
    const view = viewFor(turn);
    if (view !== undefined && offersCreate(view)) {
      callForTheWorkItem({});
    }
  }

  function checkAgain(turn: number): void {
    const view = viewFor(turn);
    if (view !== undefined && offersCheckAgain(view, timeOfNow())) {
      callForTheWorkItem({ recoverOnly: true });
    }
  }

  function askCreateAnyway(turn: number): void {
    const view = viewFor(turn);
    if (view === undefined || !offersCreateAnyway(view, timeOfNow())) {
      return;
    }
    const token = now.current.turn + 1;
    become({ ...now.current, turn: token, session: { kind: "CREATE_ANYWAY", token } });
  }

  // The create that is confirmed is sent from the question that is open, and from nowhere else.
  // The question closes with it, so the answer is shown by the section, or by the page.
  function confirmCreateAnyway(session: number): void {
    const state = now.current;
    const isTheQuestion = state.session?.kind === "CREATE_ANYWAY" && state.session.token === session;
    if (isTheQuestion && !isBusy(state) && state.view.status === "loaded" && offersCreateAnyway(state.view.data, timeOfNow())) {
      callForTheWorkItem({ confirmCreateAnyway: true });
    }
  }

  // Cancel, and Esc. A check that is under way cannot be called back: it goes on without its modal.
  function closeModal(session: number): void {
    if (now.current.session?.token === session) {
      become({ ...now.current, session: undefined });
    }
  }

  return { drawn, runCheck, openRevalidation, typeRevision, revalidate, createWorkItem, checkAgain, askCreateAnyway, confirmCreateAnyway, closeModal };
}
