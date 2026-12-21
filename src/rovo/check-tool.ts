import { utf8Bytes } from "../app/payload-bytes";
import { describeResources, parseMedicationRequests } from "../app/resource-intake";
import { CheckInputError, runTargetedCheck } from "../engine/check";
import { resolveConstraint } from "../engine/constraint";
import { describeConstraint } from "../engine/explain";
import { relate } from "../engine/relate";
import { SpecValidationError, assertJsonComplexity, normalizeSnapshot } from "../engine/snapshot";
import type { ElementConstraint } from "../engine/types";
import { ruleText } from "../frontend/labels";
import { MEDICATION_REQUEST_REQUESTER, usCoreMedicationRequestPair } from "../sample/us-core-pair";
import { COULD_NOT_COMPLETE_TEXT, fieldOf, logToolFailure } from "./tool-io";

// The tool checks pasted resources against the requester rule of both US Core versions. It reads
// no Jira data and stores nothing, so it reaches neither Jira nor the storage, and it works in a
// client outside Atlassian too.

type Outcome =
  | "passes"
  | "fails"
  | "cannot decide: the intent is missing or not a FHIR code"
  | "cannot decide: the requester has a shape ContextGuard can't evaluate"
  | "cannot decide";

export type CheckToolResult =
  | {
      ok: true;
      data: {
        rule: { claim: "MedicationRequest.requester"; usCore311: string; usCore610: string };
        results: {
          resource: number;
          intent: string;
          requester: "present" | "missing";
          usCore311: Outcome;
          usCore610: Outcome;
          summary: string;
        }[];
        skipped: number;
        scope: string;
      };
    }
  | { ok: false; message: string };

const NO_INPUT = "Give one or more MedicationRequest resources as JSON text in resourceJson.";
const TOO_LARGE = "Too large. The limit is 400 KB.";
const INPUT_FAILED = "The input failed validation.";
const MAX_INPUT_BYTES = 400_000;
const SCOPE = "Checks one rule only: MedicationRequest.requester, with us-core-21 in US Core 6.1.0. It doesn't establish US Core or FHIR conformance. Nothing is stored.";
// The intent is shown only when it is a code of the FHIR binding, so a pasted value is never repeated.
const NOT_A_CODE = "missing or not a FHIR code";

// The bundled definitions resolve to an element rule. If they ever did not, the registry and the
// files would disagree, which is no fault of the input.
class RequesterRuleMissingError extends Error {
  constructor() {
    super("The bundled US Core definitions have no rule for MedicationRequest.requester.");
    this.name = "RequesterRuleMissingError";
  }
}

type RequesterRules = { usCore311: ElementConstraint; usCore610: ElementConstraint };

function requesterRuleOf(structureDefinition: unknown): ElementConstraint {
  const constraint = resolveConstraint(normalizeSnapshot(structureDefinition), MEDICATION_REQUEST_REQUESTER);
  if (constraint.kind !== "ELEMENT") {
    throw new RequesterRuleMissingError();
  }
  return constraint;
}

// The definitions are normalized on the first call only, and every later call shares the rules.
let requesterRules: RequesterRules | undefined;

function rulesOfBothVersions(): RequesterRules {
  if (requesterRules === undefined) {
    const { source, target } = usCoreMedicationRequestPair();
    requesterRules = { usCore311: requesterRuleOf(source.structureDefinition), usCore610: requesterRuleOf(target.structureDefinition) };
  }
  return requesterRules;
}

function outcomeOf(resource: unknown, rule: ElementConstraint): Outcome {
  switch (relate(runTargetedCheck(resource, rule), rule)) {
    case "ENTAILS":
      return "passes";
    case "DISJOINT":
      return "fails";
    case "UNDETERMINED_INTENT":
      return "cannot decide: the intent is missing or not a FHIR code";
    case "INVALID_SHAPE":
      return "cannot decide: the requester has a shape ContextGuard can't evaluate";
    case "OVERLAPS":
      return "cannot decide";
  }
}

function summaryOf(usCore311: Outcome, usCore610: Outcome): string {
  if (usCore311 === "passes" && usCore610 === "passes") {
    return "Passes in US Core 3.1.1 and in 6.1.0.";
  }
  if (usCore311 === "fails" && usCore610 === "passes") {
    return "Fails in US Core 3.1.1, passes in 6.1.0.";
  }
  if (usCore311 === "passes" && usCore610 === "fails") {
    return "Passes in US Core 3.1.1, fails in 6.1.0.";
  }
  if (usCore311 === "fails" && usCore610 === "fails") {
    return "Fails in US Core 3.1.1 and in 6.1.0.";
  }
  return "ContextGuard can't decide for at least one version. See the result of each version.";
}

// A refusal of the input is answered with its own text, and holds nothing of the input.
class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

function checkOf(payload: unknown): CheckToolResult {
  const resourceJson = fieldOf(payload, "resourceJson");
  if (typeof resourceJson !== "string" || resourceJson === "") {
    throw new ToolInputError(NO_INPUT);
  }
  if (utf8Bytes(resourceJson) > MAX_INPUT_BYTES) {
    throw new ToolInputError(TOO_LARGE);
  }
  const intake = parseMedicationRequests(resourceJson);
  if (!intake.ok) {
    throw new ToolInputError(intake.message);
  }
  for (const resource of intake.resources) {
    assertJsonComplexity(resource);
  }
  const rules = rulesOfBothVersions();
  const lines = describeResources(intake.resources);
  const results = intake.resources.map((resource, index) => {
    const usCore311 = outcomeOf(resource, rules.usCore311);
    const usCore610 = outcomeOf(resource, rules.usCore610);
    const line = lines[index];
    return {
      resource: index + 1,
      intent: line.intent ?? NOT_A_CODE,
      requester: line.hasRequester ? ("present" as const) : ("missing" as const),
      usCore311,
      usCore610,
      summary: summaryOf(usCore311, usCore610),
    };
  });
  return {
    ok: true,
    data: {
      rule: {
        claim: "MedicationRequest.requester",
        usCore311: ruleText(rules.usCore311, describeConstraint(rules.usCore311)),
        usCore610: ruleText(rules.usCore610, describeConstraint(rules.usCore610)),
      },
      results,
      skipped: intake.skipped,
      scope: SCOPE,
    },
  };
}

// The tool's function. Rovo gets an answer for every input, and nothing is thrown to it.
export function checkMedicationRequestTool(payload: unknown): CheckToolResult {
  try {
    return checkOf(payload);
  } catch (error: unknown) {
    if (error instanceof ToolInputError) {
      return { ok: false, message: error.message };
    }
    // The parser takes only what the server takes, so these are a safeguard, and their messages
    // are not shown.
    if (error instanceof SpecValidationError || error instanceof CheckInputError) {
      return { ok: false, message: INPUT_FAILED };
    }
    logToolFailure("rovoCheckMedicationRequest", { error: error instanceof Error ? error.name : typeof error, key: undefined });
    return { ok: false, message: COULD_NOT_COMPLETE_TEXT };
  }
}
