// The views of the resolvers name this label, and the frontend takes its types from the views, so
// this module imports nothing. remediation.ts reaches node:crypto through InputError.
export function remediationLabel(correlationKey: string): string {
  return `cg-${correlationKey}`;
}
