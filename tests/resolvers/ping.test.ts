import { expect, test } from "vitest";

import { pingHandler } from "../../src/resolvers/handlers";

// Ping takes no request and no storage, so it has
// nothing of a project or of an account to give, and nothing to write.
test("ping answers with a fixed value", () => {
  expect(pingHandler()).toEqual({ ok: true, data: { pong: true } });
});
