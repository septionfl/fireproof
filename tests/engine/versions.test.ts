import { expect, test } from "vitest";

import { ENGINE_VERSION, EVALUATOR_VERSION, NORMALIZATION_VERSION, REGISTRY_VERSION } from "../../src/engine/versions";

// Stored assessments and evidence are compared with these versions, so a value
// changes only on purpose, together with this test. The values are the plan's.
test("the four versions have the values the plan gives", () => {
  expect({ ENGINE_VERSION, EVALUATOR_VERSION, NORMALIZATION_VERSION, REGISTRY_VERSION }).toEqual({
    ENGINE_VERSION: "0.1.0",
    EVALUATOR_VERSION: "1.0.0",
    NORMALIZATION_VERSION: "1.0.0",
    REGISTRY_VERSION: "1.0.0",
  });
});
