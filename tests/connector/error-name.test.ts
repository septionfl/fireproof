import { expect, test } from "vitest";

import { KeyExistsError } from "../../src/adapters/kv-types";
import { StorageError, StoredValueError } from "../../src/adapters/kvs-repo";
import { ConnectionGone } from "../../src/connector/connection";
import { SyncInProgress } from "../../src/connector/lease";
import { knownNameOf } from "../../src/connector/error-name";
import { OutOfTime } from "../../src/connector/handlers";
import { TaskNotKnown } from "../../src/connector/connection";
import { AppDataIsReadOnly } from "../../src/connector/read";
import { SiteUrlUnavailable } from "../../src/connector/site-url";
import { ConnectorStateUnreadable } from "../../src/connector/stored";
import { EveryDocumentRejected, GraphRefused } from "../../src/connector/sync";

function errorNamed(name: string): Error {
  return Object.assign(new Error("synthetic"), { name });
}

// The name of an error is a text that whoever threw the
// error chose, so a log line has it only when it is a name of the list.
test.each([
  { thrown: new TypeError("synthetic"), name: "TypeError" },
  { thrown: new Error("synthetic"), name: "Error" },
  { thrown: new GraphRefused("setObjects", 403), name: "GraphRefused" },
  { thrown: new ConnectionGone(), name: "ConnectionGone" },
  { thrown: new SyncInProgress(), name: "SyncInProgress" },
  { thrown: new OutOfTime(), name: "OutOfTime" },
  { thrown: new EveryDocumentRejected(), name: "EveryDocumentRejected" },
  { thrown: new ConnectorStateUnreadable("v1:twg:task:synthetic"), name: "ConnectorStateUnreadable" },
  { thrown: new TaskNotKnown(), name: "TaskNotKnown" },
  { thrown: new SiteUrlUnavailable({ reason: "NO_HOST_NAME" }, { reason: "NO_BASE_URL" }), name: "SiteUrlUnavailable" },
  { thrown: new AppDataIsReadOnly("set"), name: "AppDataIsReadOnly" },
  { thrown: new StorageError("v1:p:10000:generation", new Error("synthetic")), name: "StorageError" },
  { thrown: new StoredValueError("v1:p:10000:generation"), name: "StoredValueError" },
  { thrown: new KeyExistsError("v1:twg:scan:synthetic"), name: "KeyExistsError" },
  // The names that @forge/kvs 2.1.4, @forge/teamwork-graph 5.5.0 and @forge/api 8.6.1 give their
  // errors (out/errors.js, out/utils/errors.js, out/api/errors.js).
  { thrown: errorNamed("ForgeKvsError"), name: "ForgeKvsError" },
  { thrown: errorNamed("ForgeTeamWorkGraphAPIError"), name: "ForgeTeamWorkGraphAPIError" },
  { thrown: errorNamed("ForgeTeamWorkGraphNetworkError"), name: "ForgeTeamWorkGraphNetworkError" },
  { thrown: errorNamed("ForgeTeamWorkGraphValidationError"), name: "ForgeTeamWorkGraphValidationError" },
  { thrown: errorNamed("FUNCTION_FETCH_ERR"), name: "FUNCTION_FETCH_ERR" },
  { thrown: errorNamed("NEEDS_AUTHENTICATION_ERR"), name: "NEEDS_AUTHENTICATION_ERR" },
])("an error with the known name $name is named in the log", ({ thrown, name }) => {
  expect(knownNameOf(thrown)).toBe(name);
});

test.each([
  { what: "a name that is an e-mail address", thrown: errorNamed("synthetic.person@example.org") },
  { what: "a name with a text of a finding", thrown: errorNamed("leak-MedicationRequest.requester") },
  { what: "a name that no list has", thrown: errorNamed("SomeOtherError") },
  { what: "an empty name", thrown: errorNamed("") },
  { what: "a text that was thrown", thrown: "leak-synthetic.person@example.org" },
  { what: "an object that is no error", thrown: { name: "TypeError" } },
  { what: "nothing", thrown: undefined },
])("$what is logged as UnexpectedError", ({ thrown }) => {
  expect(knownNameOf(thrown)).toBe("UnexpectedError");
});

// Review of e461949, Nit 1: the name is read once. A name that is read a second time can be
// another text than the one that was looked up.
test("the name of an error is read once", () => {
  let reads = 0;
  const thrown = new Error("synthetic");
  Object.defineProperty(thrown, "name", {
    get: () => {
      reads += 1;
      return reads === 1 ? "TypeError" : "leak-synthetic-connection-id";
    },
  });

  expect(knownNameOf(thrown)).toBe("TypeError");
  expect(reads).toBe(1);
});
