import { expect, test } from "vitest";
import { z } from "zod";

// Zod stays at 4.6.6 or newer because only from that version does a size bound reject an oversized
// collection before its elements are parsed (GHSA-mrhx-c7xc-m3w5). The bundle schema of the import
// relies on that for arrays in untrusted input.
test("a bounded array rejects an oversized input before parsing any element", () => {
  let parsedElements = 0;
  const countedElement = z.custom<string>(() => {
    parsedElements += 1;
    return true;
  });

  const outcome = z.array(countedElement).max(2).safeParse(["a", "b", "c"]);

  expect(outcome.error?.issues.map((issue) => issue.code)).toEqual(["too_big"]);
  expect(parsedElements).toBe(0);
});
