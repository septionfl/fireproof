// The name of an error is a text that whoever threw the
// error chose, and nothing keeps a value out of it. A log line names an error only by a name of
// this list: the names of JavaScript and of fetch, of the connector, of the storage and the app
// that the connector reads through, and of the Forge packages (@forge/kvs 2.1.4,
// @forge/teamwork-graph 5.5.0, @forge/api 8.6.1).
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

// What a log line calls an error: its name when that is known, and UnexpectedError for every
// other error and for a value that is no error.
export function knownNameOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return "UnexpectedError";
  }
  // The name is read once. An error can answer a second
  // read with another text than the one that was looked up.
  const { name } = error;
  return KNOWN_NAMES.has(name) ? name : "UnexpectedError";
}
