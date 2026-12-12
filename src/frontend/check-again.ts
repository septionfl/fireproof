import type { Recovery } from "../resolvers/views";

// Check again sends the call that Create sends. For a
// work item whose outcome is open that call looks for the issue first; for a finding with no work
// item it would create one. The view of a finding has a recovery for the two open states and for
// no other. The final cleanup removes this file with the dev panel; recoveryActions has
// the rule for the screens.
export function isCheckAgainOffered(recovery: Recovery | undefined): boolean {
  return recovery !== undefined;
}
