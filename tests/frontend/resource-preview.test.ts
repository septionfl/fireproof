import { expect, test, vi } from "vitest";

import { previewOf, readinessOf } from "../../src/frontend/resource-preview";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";

// The parser answers every text. These tests make it throw all the same, as a bug in it would, to
// show that the modal then keeps a message and a disabled button instead of an error.
vi.mock("../../src/app/resource-intake", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  parseMedicationRequests: () => {
    throw new RangeError("Maximum call stack size exceeded");
  },
}));

const UNREADABLE = "ContextGuard couldn't read this text. Check that it's FHIR JSON.";

test("a preview whose parser throws shows that the text could not be read, and no lines", () => {
  expect(previewOf(JSON.stringify(axid))).toEqual({ lines: "", problem: UNREADABLE });
});

test("an empty text needs no parser and shows nothing", () => {
  expect(previewOf("  \n")).toEqual({ lines: "", problem: "" });
});

test("a click whose parser throws finds the text unreadable, so nothing is sent", () => {
  expect(readinessOf(JSON.stringify(axid), "TARGET")).toEqual({ kind: "UNREADABLE", message: UNREADABLE });
});
