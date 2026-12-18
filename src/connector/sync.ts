import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { connectionKey } from "./keys";
import { findingToGraphObject } from "./map";
import type { GraphPort } from "./ports";
import type { FindingsOfTheSite } from "./read";

export type SyncDeps = {
  graph: Pick<GraphPort, "setObjects">;
  kv: Pick<KvLike, "get">;
  findings: () => Promise<FindingsOfTheSite>;
  // The time of now in the canonical form, as the app has it.
  now: () => string;
};

// accepted and rejected: the documents, as Teamwork Graph answered. unreadableProjects and
// unreadableFindings: what the reader left out (src/connector/read.ts).
export type SyncCounts = { accepted: number; rejected: number; unreadableProjects: number; unreadableFindings: number };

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

// The connection of a sync is not stored, as after
// DELETED. Atlassian deletes the documents of a deleted connection, and a document that is sent
// after that would stay.
export class ConnectionGone extends Error {
  constructor() {
    super("the connection of the sync is not stored");
    this.name = "ConnectionGone";
  }
}

// Teamwork Graph took no document of a sync that sent
// some.
export class EveryDocumentRejected extends Error {
  constructor() {
    super("Teamwork Graph rejected every document of the sync");
    this.name = "EveryDocumentRejected";
  }
}

// A sync that began to send and did not end. cause is the error that
// ended it, and counts is what the batches before it counted, so that the log of the failure has
// those numbers too.
export class SyncFailed extends Error {
  readonly counts: SyncCounts;

  constructor(cause: unknown, counts: SyncCounts) {
    super("the sync did not end", { cause });
    this.name = "SyncFailed";
    this.counts = counts;
  }
}

// Teamwork Graph takes at most 100 objects in a call of setObjects (out/utils/validators.js of
// the SDK).
const MAX_PER_REQUEST = 100;

function chunksOf<Item>(items: readonly Item[], size: number): Item[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

// One full sync of a connection, as an upsert. Teamwork Graph gets one document
// for every finding of the site, and the sync deletes none: the document of a finding that is
// gone stays until the admin disconnects. The start of the sync is taken before the findings are
// read: every document of the sync has it as its sequence number, and a sync that begins later
// sends greater numbers, so its documents are the newer ones (review of f1fc994, M1).
export async function syncFindings({ graph, kv, findings, now }: SyncDeps, connectionId: string): Promise<SyncCounts> {
  const startedAt = now();
  const { findings: ofTheSite, unreadableProjects, unreadableFindings } = await findings();
  const documents = ofTheSite.map((ofAFinding) => findingToGraphObject(ofAFinding, startedAt));

  let accepted = 0;
  let rejected = 0;
  try {
    for (const batch of chunksOf(documents, MAX_PER_REQUEST)) {
      // DELETED deletes the record of the connection, and the record
      // is read with a get before every batch. A batch whose read came before the delete is
      // still sent: at most 100 documents.
      if ((await kv.get(connectionKey(connectionId))) === undefined) {
        throw new ConnectionGone();
      }
      const answer = await graph.setObjects({ connectionId, objects: batch });
      if (!answer.success) {
        throw refusalOf("setObjects", answer.originalError);
      }
      // A call that succeeds can still reject some of its objects.
      const rejectedOfBatch = answer.results?.rejected?.length ?? 0;
      rejected += rejectedOfBatch;
      accepted += answer.results?.accepted?.length ?? batch.length - rejectedOfBatch;
    }
    // A sync with some documents rejected has done its work for the
    // others and ends with its numbers. One with every document rejected has not.
    if (rejected > 0 && accepted === 0) {
      throw new EveryDocumentRejected();
    }
  } catch (error) {
    throw new SyncFailed(error, { accepted, rejected, unreadableProjects, unreadableFindings });
  }
  return { accepted, rejected, unreadableProjects, unreadableFindings };
}
