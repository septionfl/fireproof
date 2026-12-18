import type { GraphPort } from "../../src/connector/ports";

type Operation = keyof GraphPort;
type Requests = { [Name in Operation]: Parameters<GraphPort[Name]>[0][] };
type SentObject = Parameters<GraphPort["setObjects"]>[0]["objects"][number];

export type FakeGraph = {
  port: GraphPort;
  // Every request of each operation, in call order.
  requests: Requests;
  // The ids of the documents that a connection holds now, in order.
  documentIdsOf(connectionId: string): string[];
  // The document of a connection with this id that Teamwork Graph holds.
  documentOf(connectionId: string, id: string): unknown;
  // From now on setObjects rejects a document with one of these ids.
  rejectDocuments(ids: readonly string[]): void;
  // From now on the operation answers as the SDK does when Teamwork Graph refuses the request
  // with this HTTP status.
  failEvery(operation: Operation, status?: number): void;
  succeedAgain(operation: Operation): void;
};

const MAX_PER_REQUEST = 100;

// Teamwork Graph as @forge/teamwork-graph 5.5.0 gives it: an operation checks its request before
// it sends it and throws when the request is not valid (out/utils/validators.js), and answers a
// refusal of the platform with an error text and never with a throw (out/utils/error-handling.js).
// Every operation yields one tick first, so two syncs at the same time interleave.
//
// An object with a greater updateSequenceNumber replaces the one that is held, as
// the reference of the Document object says. One with the same number or a smaller one is
// accepted and changes nothing; that reading is the original, and what Teamwork Graph does
// with such an object is not proven on a tenant.
export function fakeGraph(): FakeGraph {
  const documents = new Map<string, Map<string, SentObject>>();
  const requests: Requests = { setObjects: [], scheduleOrUpdateTask: [], updateTaskStatus: [] };
  const rejected = new Set<string>();
  const failing = new Map<Operation, number>();
  const tick = (): Promise<void> => Promise.resolve();
  // What the SDK gives as originalError for an answer of the platform: an error with the HTTP status.
  const refusalOf = (operation: Operation): unknown => Object.assign(new Error("synthetic refusal"), { status: failing.get(operation) });
  const documentsOf = (connectionId: string): Map<string, SentObject> => {
    const held = documents.get(connectionId) ?? new Map<string, SentObject>();
    documents.set(connectionId, held);
    return held;
  };
  const assertAtMostAHundred = (items: readonly unknown[]): void => {
    if (items.length > MAX_PER_REQUEST) {
      throw new Error(`a request holds ${String(items.length)} items, and Teamwork Graph takes at most ${String(MAX_PER_REQUEST)}`);
    }
  };
  return {
    requests,
    documentIdsOf: (connectionId) => [...documentsOf(connectionId).keys()].sort(),
    documentOf: (connectionId, id) => structuredClone(documentsOf(connectionId).get(id)),
    rejectDocuments(ids) {
      ids.forEach((id) => rejected.add(id));
    },
    failEvery(operation, status = 403) {
      failing.set(operation, status);
    },
    succeedAgain(operation) {
      failing.delete(operation);
    },
    port: {
      async setObjects(request) {
        assertAtMostAHundred(request.objects);
        requests.setObjects.push(structuredClone(request));
        await tick();
        if (failing.has("setObjects")) {
          return { success: false, error: "Failed to set objects: synthetic refusal", originalError: refusalOf("setObjects") };
        }
        const accepted = request.objects.filter((object) => !rejected.has(object.id));
        const held = documentsOf(request.connectionId);
        accepted
          .filter((object) => object.updateSequenceNumber > (held.get(object.id)?.updateSequenceNumber ?? Number.NEGATIVE_INFINITY))
          .forEach((object) => held.set(object.id, structuredClone(object)));
        return {
          success: true,
          results: {
            accepted: accepted.map((object) => ({ entityType: "atlassian:document", entityId: { id: object.id } })),
            rejected: request.objects
              .filter((object) => rejected.has(object.id))
              .map((object) => ({ key: { entityType: "atlassian:document", entityId: { id: object.id } }, errors: [{ key: "url", message: "synthetic rejection" }] })),
          },
        };
      },
      async scheduleOrUpdateTask(request) {
        requests.scheduleOrUpdateTask.push(structuredClone(request));
        await tick();
        if (failing.has("scheduleOrUpdateTask")) {
          return { status: "", message: "", taskId: "", error: "Failed to schedule task: synthetic refusal", originalError: refusalOf("scheduleOrUpdateTask") };
        }
        return { status: "ACCEPTED", message: "Task scheduled successfully", taskId: request.task.taskId };
      },
      async updateTaskStatus(request) {
        requests.updateTaskStatus.push(structuredClone(request));
        await tick();
        if (failing.has("updateTaskStatus")) {
          return { status: "", message: "", error: "Failed to update task status: synthetic refusal", originalError: refusalOf("updateTaskStatus") };
        }
        return { status: "ACCEPTED", message: "Task status updated successfully" };
      },
    },
  };
}
