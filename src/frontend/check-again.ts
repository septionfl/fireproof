import type { Recovery } from "../resolvers/views";

// The view of a finding has a recovery for the two
// open states and for no other, and Check again is offered for those. The
// view can be out of date, so the call of Check again says recoverOnly and never creates.
// The final cleanup removes this file with the dev panel; recoveryActions has the rule for the screens.
export function isCheckAgainOffered(recovery: Recovery | undefined): boolean {
  return recovery !== undefined;
}
