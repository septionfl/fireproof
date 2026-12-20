import { expect, test } from "vitest";

import { utf8Bytes } from "../../src/app/payload-bytes";

test("utf8Bytes counts bytes, not characters", () => {
  expect(utf8Bytes("é")).toBe(2);
  expect(utf8Bytes("order")).toBe(5);
});
