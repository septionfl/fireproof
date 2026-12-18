import { z } from "zod";

import { forEachKey, sentKey, sentPrefix } from "./keys";
import { findingToGraphObject } from "./map";
import type { GraphPort, PrefixKv } from "./ports";
import type { FindingsOfTheSite } from "./read";

export type SyncDeps = {
  graph: Pick<GraphPort, "setObjects" | "deleteObjectsByExternalId">;
  kv: PrefixKv;
  findings: () => Promise<FindingsOfTheSite>;
};

export type SyncCounts = { accepted: number; rejected: number; deleted: number; unreadableProjects: number };

export type GraphOperation = keyof GraphPort;

// Teamwork Graph did not do what a call asked for. The text of its answer can quote the request,
// so the error holds the name of the call and the HTTP status, and nothing else of the answer.
export class GraphRefused extends Error {
  readonly operation: GraphOperation;
  readonly status: number | undefined;

  constructor(operation: GraphOperation, status: number | undefined) {
    super(`Teamwork Graph refused ${operation}`);
    this.name = "GraphRefused";
    this.operation = operation;
    this.status = status;
  }
}

// @forge/teamwork-graph 5.5.0 gives the error that it caught as originalError; for an answer of
// the platform that is a ForgeTeamWorkGraphAPIError, which has the HTTP status.
const WithStatusSchema = z.object({ status: z.number().int() });

export function refusalOf(operation: GraphOperation, originalError: unknown): GraphRefused {
  const withStatus = WithStatusSchema.safeParse(originalError);
  return new GraphRefused(operation, withStatus.success ? withStatus.data.status : undefined);
}

// Teamwork Graph takes at most 100 objects in a call of setObjects, and at most 100 ids in a call
// of deleteObjectsByExternalId (out/utils/validators.js of the SDK).
const MAX_PER_REQUEST = 100;
const DOCUMENT = "atlassian:document";

function chunksOf<Item>(items: readonly Item[], size: number): Item[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

// One full sync of a connection. Teamwork Graph gets one document for every finding of the
// site, and loses the document of every finding that is gone (syncFidelity mirror). The documents
// depend only on what is stored, so two syncs at the same time send the same ones.
export async function syncFindings({ graph, kv, findings }: SyncDeps, connectionId: string): Promise<SyncCounts> {
  const { findings: ofTheSite, unreadableProjects } = await findings();
  const documents = ofTheSite.map(findingToGraphObject);
  const prefix = sentPrefix(connectionId);
  const sentBefore = new Set((await kv.keysWithPrefix(prefix)).map((key) => key.slice(prefix.length)));

  let accepted = 0;
  let rejected = 0;
  for (const batch of chunksOf(documents, MAX_PER_REQUEST)) {
    // The key is written before the document is sent: a document that is in Teamwork Graph always
    // has its key, and a key without a document costs one delete of nothing. A key that is there
    // is not written again, so a sync of data that did not change writes nothing.
    await forEachKey(
      batch.filter((document) => !sentBefore.has(document.id)).map((document) => sentKey(connectionId, document.id)),
      (key) => kv.set(key, true),
    );
    const answer = await graph.setObjects({ connectionId, objects: batch });
    if (!answer.success) {
      throw refusalOf("setObjects", answer.originalError);
    }
    // A call that succeeds can still reject some of its objects.
    const rejectedOfBatch = answer.results?.rejected?.length ?? 0;
    rejected += rejectedOfBatch;
    accepted += answer.results?.accepted?.length ?? batch.length - rejectedOfBatch;
  }

  const current = new Set(documents.map((document) => document.id));
  const gone = [...sentBefore].filter((id) => !current.has(id));
  for (const batch of chunksOf(gone, MAX_PER_REQUEST)) {
    const answer = await graph.deleteObjectsByExternalId({ objectType: DOCUMENT, externalIds: batch, connectionId });
    if (!answer.success) {
      throw refusalOf("deleteObjectsByExternalId", answer.originalError);
    }
    // Addition on concurrency: the key goes only after Teamwork Graph has deleted the document.
    await forEachKey(
      batch.map((id) => sentKey(connectionId, id)),
      (key) => kv.delete(key),
    );
  }
  return { accepted, rejected, deleted: gone.length, unreadableProjects };
}
