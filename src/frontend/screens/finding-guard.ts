import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { verdictGroup } from "../../engine/group";
import type { FindingView } from "../../resolvers/views";
import { load, type Loaded } from "../api";
import { isTooLargeToRevalidate, recoveryActions } from "../labels";
import type { Write, Writes } from "../writes";

// The single guard for a finding screen's operations. When each part kept its own call's state, a
// late callback or a remounted part could send the earlier artifact or a call that no longer
// applied. Here that state lives in one place, which lasts as long as the screen. That includes the
// time when a failed reading shows its message in place of the finding.
//
// What holds, whatever the order of clicks and answers:
//   I1  a revalidation sends the text of the modal that is open, and that modal alone sends it;
//   I2  the screen has at most one write under way, from when its call is sent until the reading
//       after it was answered;
//   I3  no call is sent by a callback whose condition the newest view no longer meets.
// tests/frontend/finding-guard.property.test.ts checks the three on generated orders.
//
// The three hold for one app session. The screen remounts every time the user returns to a finding,
// and a write continues when its screen is removed. So App, above the screens, keeps the write
// under way, and a callback from a removed screen begins nothing (stateForACallback).
//
// App keeps the app's one write (Writes, src/frontend/writes.ts). A finding screen waits for the
// sample, an import and a reset as it would for its own write. The finding is read again after
// every answer to a write, whatever the answer says. A refused call, or one whose answer was lost,
// may still have written.

// The open modal. It is either a revalidation or the "Create anyway" question. A revalidation keeps
// its field's initial text, the artifact of the view it opened on, and what the resolver refused of
// it.
export type Session = { kind: "REVALIDATION"; token: number; startText: string; startHash: string; failure: string | undefined } | { kind: "CREATE_ANYWAY"; token: number };

export type GuardState = {
  view: Loaded<FindingView>;
  // The number of the modal or call that began last on this screen. A modal holds it as its token.
  // A page button belongs to the turn in which its document was drawn.
  turn: number;
  session: Session | undefined;
  // The app's write under way, as this screen draws it.
  operation: Write | undefined;
  // The finding is read again after a write, and that reading is not answered yet.
  isReadingAgain: boolean;
  // What the resolver refused of "Run check", and of the last call for the work item.
  checkFailure: string | undefined;
  workItemFailure: string | undefined;
};

export type FindingGuard = {
  // The state as the newest document has it.
  drawn: GuardState;
  // A page click gives its document's turn, and a modal callback gives that modal's token. One that
  // is not current begins nothing.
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

// I2: a write is under way from its call until the reading after it is answered.
export function isBusy(state: GuardState): boolean {
  return state.operation !== undefined || state.isReadingAgain;
}

// Nothing is under way and no modal is open: a button of the page can begin something.
export function isIdle(state: GuardState): boolean {
  return !isBusy(state) && state.session === undefined;
}

// What a view offers. The screen draws its buttons from these, and the guard asks them again when a
// click arrives (I3). So what is drawn and what is accepted cannot differ.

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

// For a finding that needs action, a user who can create issues, and no work item.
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

// The browser's clock, by which an open outcome's buttons are drawn.
function timeOfNow(): string {
  return new Date().toISOString();
}

export function useFindingGuard(findingId: string, operations: Writes): FindingGuard {
  // now is the current state, which a callback reads; drawn is the newest document's state. The two
  // are set together, so no document has a state other than the one a callback finds. A screen
  // mounted while its predecessor's write is under way begins with that write, and waits for it as
  // its predecessor did.
  const [drawn, setDrawn] = useState<GuardState>(() => ({ ...AT_FIRST, operation: operations.underWay }));
  const now = useRef(drawn);
  // The number of the reading that began last. Only its answer is taken.
  const latestReading = useRef(0);
  // The open revalidation's field text. It is read when Revalidate is pressed, and is not passed
  // back to the field as its value.
  const revisionText = useRef("");
  // Whether the screen is mounted. A layout effect sets it: its cleanup runs when the screen is
  // removed, and a plain effect's cleanup runs some time after that.
  const isThere = useRef(false);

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

  // The write ends and the reading after it begins in one change, so no document falls between the
  // two.
  const settle = useCallback((): void => {
    become({ ...now.current, operation: undefined, isReadingAgain: true });
    read();
  }, [become, read]);

  useLayoutEffect(() => {
    isThere.current = true;
    // A removed screen's write ends on this one. So does another app screen's write.
    operations.whenAnswered = settle;
    return () => {
      isThere.current = false;
      operations.whenAnswered = undefined;
    };
  }, [operations, settle]);

  useEffect(() => {
    read();
  }, [read]);

  // Every callback asks for the state here. A removed screen's callback gets none, so it begins
  // nothing: no call, no modal, and no field text.
  function stateForACallback(): GuardState | undefined {
    return isThere.current ? now.current : undefined;
  }

  // The view for a page click: its document is current, nothing is under way, and no modal is open.
  function viewFor(turn: number): FindingView | undefined {
    const state = stateForACallback();
    return state !== undefined && turn === state.turn && isIdle(state) && state.view.status === "loaded" ? state.view.data : undefined;
  }

  function begin(kind: Write["kind"], changes: Partial<GuardState>): void {
    const operation = operations.begin(kind);
    become({ ...now.current, ...changes, turn: now.current.turn + 1, operation });
  }

  // The answer has arrived. The screen that sent the call draws what the answer changes, while the
  // write still counts as under way. Then the write ends for the app, and the finding screen that
  // is mounted now reads the finding again (settle). That is this screen, or one mounted after it
  // that has waited. This happens whatever the answer says.
  function end(shownBySender: Partial<GuardState>): void {
    if (isThere.current) {
      become({ ...now.current, ...shownBySender });
    }
    operations.end();
  }

  function runCheck(turn: number): void {
    const view = viewFor(turn);
    if (view === undefined || !offersCheck(view)) {
      return;
    }
    begin("CHECK", { checkFailure: undefined });
    load<unknown>("runCheck", { findingId }, (settled) => {
      if (settled.status === "loaded") {
        end({});
      } else if (isThere.current) {
        end({ checkFailure: settled.message });
      } else {
        // The user has left the screen that sent the check, so App shows what was refused.
        end({});
        operations.failedUnseen(settled.message);
      }
    });
  }

  // The modal starts with the current view's artifact, and what it sends unchanged is what its
  // field shows.
  function openRevalidation(turn: number): void {
    const view = viewFor(turn);
    if (view === undefined || !offersRevalidation(view)) {
      return;
    }
    const token = now.current.turn + 1;
    const startText = JSON.stringify(view.artifact.resource, null, 2);
    revisionText.current = startText;
    become({ ...now.current, turn: token, session: { kind: "REVALIDATION", token, startText, startHash: view.artifact.hash, failure: undefined } });
  }

  function typeRevision(session: number, text: string): void {
    const state = stateForACallback();
    if (state !== undefined && revalidationOf(state, session) !== undefined) {
      revisionText.current = text;
    }
  }

  function revalidate(session: number): void {
    const state = stateForACallback();
    const modal = state === undefined ? undefined : revalidationOf(state, session);
    if (state === undefined || modal === undefined || isBusy(state) || state.view.status !== "loaded" || !offersRevalidation(state.view.data)) {
      return;
    }
    const revisionJson = revisionText.current;
    // A revision above the limit is not sent.
    if (isTooLargeToRevalidate(findingId, revisionJson, modal.startHash)) {
      become({ ...state, session: { ...modal, failure: "Too large. The limit is 100 KB." } });
      return;
    }
    begin("REVALIDATION", { session: { ...modal, failure: undefined }, checkFailure: undefined });
    // The resolver refuses the revision when another writer has replaced the artifact that the
    // modal opened on. The finding is then read again, as after every answer.
    load<unknown>("runCheck", { findingId, revisionJson, expectedArtifactHash: modal.startHash }, (settled) => {
      if (settled.status === "loaded") {
        // The modal closes, and then the check is over and the reading begins.
        end({ session: undefined });
        return;
      }
      // Esc closes the modal while the check is under way. What the resolver then refuses is shown
      // by App, as when the user has left the finding.
      const modalOfTheCheck = isThere.current ? revalidationOf(now.current, session) : undefined;
      if (modalOfTheCheck === undefined) {
        end({});
        operations.failedUnseen(settled.message);
      } else {
        end({ session: { ...modalOfTheCheck, failure: settled.message } });
      }
    });
  }

  // "Check again" sends recoverOnly, and "Create anyway" confirmCreateAnyway alone.
  function callForTheWorkItem(mode: { recoverOnly?: true; confirmCreateAnyway?: true }): void {
    begin("WORK_ITEM", { session: undefined, workItemFailure: undefined });
    load<unknown>("createRemediation", { findingId, ...mode }, (settled) => {
      const failure = settled.status === "failed" ? settled.message : undefined;
      // The finding is read again after every answer. A call that was refused may have written too.
      if (isThere.current) {
        end({ workItemFailure: failure });
        return;
      }
      end({});
      // The user has left the screen that sent the call, so App shows what was refused.
      if (failure !== undefined) {
        operations.failedUnseen(failure);
      }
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

  // The confirmed create is sent from the open question, and from nowhere else. The question closes
  // with it, so the section or App shows the answer.
  function confirmCreateAnyway(session: number): void {
    const state = stateForACallback();
    if (state === undefined) {
      return;
    }
    const isTheQuestion = state.session?.kind === "CREATE_ANYWAY" && state.session.token === session;
    if (isTheQuestion && !isBusy(state) && state.view.status === "loaded" && offersCreateAnyway(state.view.data, timeOfNow())) {
      callForTheWorkItem({ confirmCreateAnyway: true });
    }
  }

  // Cancel, and Esc. A check under way cannot be recalled; it continues without its modal.
  function closeModal(session: number): void {
    const state = stateForACallback();
    if (state?.session?.token === session) {
      become({ ...state, session: undefined });
    }
  }

  return { drawn, runCheck, openRevalidation, typeRevision, revalidate, createWorkItem, checkAgain, askCreateAnyway, confirmCreateAnyway, closeModal };
}
