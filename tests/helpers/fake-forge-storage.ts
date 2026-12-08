import { z } from "zod";

// The paths, bodies and status codes below are what @forge/kvs 2.1.4 sends through its transport
// (out/storage-api.js) and what the KVS REST reference documents.
const storageRequest = z.object({
  key: z.string(),
  // Get and delete requests carry no value, and zod 4 requires an `unknown` key unless it is optional.
  value: z.unknown().optional(),
  options: z.object({ keyPolicy: z.string().optional() }).optional(),
});

function errorResponse(status: number, code: string): Response {
  return Response.json({ code, message: code }, { status });
}

function respondTo(stored: Map<string, unknown>, path: string, body: string): Response {
  const { key, value, options } = storageRequest.parse(JSON.parse(body));
  switch (path) {
    case "/api/v1/get":
      return stored.has(key) ? Response.json({ key, value: stored.get(key) }) : errorResponse(404, "KEY_NOT_FOUND");
    case "/api/v1/set":
      if (options?.keyPolicy === "FAIL_IF_EXISTS" && stored.has(key)) {
        return errorResponse(409, "KEY_CONFLICT");
      }
      stored.set(key, value);
      return new Response(null, { status: 204 });
    case "/api/v1/delete":
      return stored.delete(key) ? new Response(null, { status: 204 }) : errorResponse(404, "KEY_NOT_FOUND");
    default:
      return errorResponse(500, "UNEXPECTED_PATH");
  }
}

export function fakeForgeStorage() {
  const stored = new Map<string, unknown>();
  let forcedResponse: Response | undefined;
  return {
    stored,
    respondOnceWith(response: Response): void {
      forcedResponse = response;
    },
    // Same parameters as the `__forge_fetch__` global that the Forge runtime injects and
    // @forge/kvs calls on every request (out/index.js); tests install it with vi.stubGlobal.
    fetch: (_target: unknown, path: string, init: { body: string }): Promise<Response> => {
      const forced = forcedResponse;
      forcedResponse = undefined;
      return Promise.resolve(forced ?? respondTo(stored, path, init.body));
    },
  };
}
