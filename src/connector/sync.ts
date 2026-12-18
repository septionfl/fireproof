import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { ensureStillConnected, type ConnectionOfARun } from "./connection";
import { findingToGraphContent } from "./map";
import type { GraphPort } from "./ports";
import type { FindingsOfTheSite } from "./read";
import { numbered, rememberAccepted, rememberedOf, rememberedSequences, type NumberedDocument } from "./sequence";

export type SyncDeps = {
  graph: Pick<GraphPort, "setObjects">;
  kv: Pick<KvLike, "get" | "set">;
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

type AnswerOfSetObjects = Awaited<ReturnType<GraphPort["setObjects"]>>;

// @forge/teamwork-graph 5.5.0 types the id of an object of an answer as a record of texts, names
// no key of it, and passes on what the platform answered. So an id names a document of the batch
// when one of its values is the id of that document, whatever the key.
const IdOfAnAnswerSchema = z.record(z.string(), z.unknown());

function namedBy(entityIds: readonly unknown[], ofTheBatch: ReadonlySet<string>): Set<string> {
  return new Set(
    entityIds.flatMap((entityId) => {
      const id = IdOfAnAnswerSchema.safeParse(entityId);
      return id.success ? Object.values(id.data).filter((value): value is string => typeof value === "string" && ofTheBatch.has(value)) : [];
    }),
  );
}

// The documents of a batch that Teamwork Graph accepted, which are the ones whose
// numbers are remembered. An answer that lists what it accepted is taken by that list. One
// without it is taken by what it rejected, and when a rejection names no document of the batch
// the answer does not say which document was accepted: nothing of the batch is remembered then,
// and its documents are numbered at the next sync as if they were never sent.
function acceptedOf(batch: readonly NumberedDocument[], results: AnswerOfSetObjects["results"]): NumberedDocument[] {
  const ofTheBatch = new Set(batch.map((sent) => sent.document.id));
  if (results?.accepted !== undefined) {
    const accepted = namedBy(
      results.accepted.map((one) => one.entityId),
      ofTheBatch,
    );
    return batch.filter((sent) => accepted.has(sent.document.id));
  }
  const rejections = results?.rejected ?? [];
  const rejected = namedBy(
    rejections.map((one) => one.key.entityId),
    ofTheBatch,
  );
  return rejected.size < rejections.length ? [] : batch.filter((sent) => !rejected.has(sent.document.id));
}

// One full sync of a connection, as an upsert. Teamwork Graph gets one document
// for every finding of the site, and the sync deletes none: the document of a finding that is
// gone stays until the admin disconnects. Every document
// is sent at every sync, with the number that the connector remembers for its content or a
// greater one (src/connector/sequence.ts). The clock is read at the start, before the findings.
export async function syncFindings({ graph, kv, findings, now }: SyncDeps, connection: ConnectionOfARun): Promise<SyncCounts> {
  const startedAt = now();
  const { findings: ofTheSite, unreadableProjects, unreadableFindings } = await findings();
  const contents = ofTheSite.map(findingToGraphContent);
  const memory = await rememberedSequences(
    kv,
    connection.connectionId,
    contents.map((content) => content.id),
  );
  const documents = contents.map((content) => numbered(content, rememberedOf(memory, connection.connectionId, content.id), startedAt));

  let accepted = 0;
  let rejected = 0;
  try {
    for (const batch of chunksOf(documents, MAX_PER_REQUEST)) {
      // Before every batch the connection is read again,
      // and has to be the one of the start of the run. A batch whose read came before a DELETED
      // is still sent: at most 100 documents.
      await ensureStillConnected(kv, connection);
      const answer = await graph.setObjects({ connectionId: connection.connectionId, objects: batch.map((sent) => sent.document) });
      if (!answer.success) {
        throw refusalOf("setObjects", answer.originalError);
      }
      // A call that succeeds can still reject some of its objects.
      const rejectedOfBatch = answer.results?.rejected?.length ?? 0;
      rejected += rejectedOfBatch;
      accepted += answer.results?.accepted?.length ?? batch.length - rejectedOfBatch;
      await rememberAccepted(kv, connection, memory, acceptedOf(batch, answer.results));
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
