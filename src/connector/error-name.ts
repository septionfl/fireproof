// Whoever throws an error chooses its name, so a name can carry a value. A log line names an error
// only by a name from this list. The list covers JavaScript, fetch, the connector, and the storage
// and app layers it reads through. It also covers @forge/kvs 2.1.4, @forge/teamwork-graph 5.5.0 and
// @forge/api 8.6.1.
const KNOWN_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "GraphRefused",
  "ConnectionGone",
  "SyncInProgress",
  "OutOfTime",
  "EveryDocumentRejected",
  "ConnectorStateUnreadable",
  "TaskNotKnown",
  "SiteUrlUnavailable",
  "AppDataIsReadOnly",
  "KeyExistsError",
  "StorageError",
  "StoredValueError",
  "ConcurrencyError",
  "ImmutableRecordError",
  "UnstorableValueError",
  "LimitError",
  "NotFoundError",
  "InputError",
  "InstantArithmeticError",
  "ForgeKvsError",
  "ForgeTeamWorkGraphError",
  "ForgeTeamWorkGraphValidationError",
  "ForgeTeamWorkGraphNetworkError",
  "ForgeTeamWorkGraphAPIError",
  "FUNCTION_FETCH_ERR",
  "REQUEST_EGRESS_ALLOWLIST_ERR",
  "NEEDS_AUTHENTICATION_ERR",
  "PROXY_ERR",
  "API_NOT_READY_ERR",
]);

export function knownNameOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return "UnexpectedError";
  }
  // Read once: a getter can answer a second read with another text.
  const { name } = error;
  return KNOWN_NAMES.has(name) ? name : "UnexpectedError";
}
