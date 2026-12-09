import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { isRootLevel } from "../src/engine/constraint";
import { diffSnapshots } from "../src/engine/diff";
import { normalizeSnapshot, SpecValidationError } from "../src/engine/snapshot";
import type { Card, Change, ElementDef, SpecSnapshot } from "../src/engine/types";

export type Candidate = { profileCanonical: string; elementId: string; types: string[]; from: Card; to: Card };

type SpecPair = { source: SpecSnapshot; target: SpecSnapshot };

// FHIR names a primitive type with a small first letter (string, dateTime) and a complex type with
// a capital (Reference, Dosage).
function isPrimitiveType(type: string): boolean {
  return /^[a-z]/.test(type);
}

// Review of Task 10, finding 1: an element without a type (one that has a contentReference, for
// example) is no candidate, and every() alone would let an empty list through.
function isOneKindOfType(types: readonly string[]): boolean {
  return types.length > 0 && (types.every(isPrimitiveType) || types.every((type) => !isPrimitiveType(type)));
}

// Review of Task 10, finding 2: the registry compares types sorted (plan Task 7, rule 4 of
// resolveConstraint), so the filter does too.
function haveSameMembers(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((member, index) => member === sortedRight[index]);
}

function isOptionalMadeRequired(change: Extract<Change, { type: "CARDINALITY_CHANGED" }>): boolean {
  return change.direction === "TIGHTENED" && change.from.min === 0 && change.to.min >= 1;
}

function isUnconditionalAndUnsliced(element: ElementDef): boolean {
  return !element.sliced && element.condition.length === 0;
}

// Plan Task 10, "Filter kandidat": the registry does not hold a candidate yet, so these are the
// conditions of the registry, applied to the two versions of the element.
function candidatesOf({ source, target }: SpecPair): Candidate[] {
  return diffSnapshots(source, target).flatMap((change) => {
    const sourceElement = source.elements.find((element) => element.id === change.elementId);
    const targetElement = target.elements.find((element) => element.id === change.elementId);
    if (change.type !== "CARDINALITY_CHANGED" || sourceElement === undefined || targetElement === undefined) {
      return [];
    }
    const isCandidate =
      isOptionalMadeRequired(change) &&
      isRootLevel(change.elementId) &&
      !change.elementId.endsWith("[x]") &&
      isUnconditionalAndUnsliced(sourceElement) &&
      isUnconditionalAndUnsliced(targetElement) &&
      haveSameMembers(sourceElement.types, targetElement.types) &&
      isOneKindOfType(targetElement.types);
    return isCandidate
      ? [{ profileCanonical: target.canonical, elementId: change.elementId, types: [...targetElement.types], from: change.from, to: change.to }]
      : [];
  });
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

export function findTighteningCandidates(pairs: SpecPair[]): Candidate[] {
  return pairs
    .flatMap(candidatesOf)
    .sort((left, right) => compareText(left.profileCanonical, right.profileCanonical) || compareText(left.elementId, right.elementId));
}

// D-01: a claim gets its JSON form from base.max of the element ("1" is SINGLE, anything else is
// ARRAY), and normalizeSnapshot leaves base out, so the CLI reads it from the file.
// Review of Task 10, finding 3: each element is read on its own, so an element without a readable
// base.max is the only one that is printed as unknown.
const ElementListSchema = z.object({ snapshot: z.object({ element: z.array(z.unknown()) }) });
const ElementBaseMaxSchema = z.object({ id: z.string(), base: z.object({ max: z.string() }) });

type PackageDefinition = { snapshot: SpecSnapshot; baseMaxByElementId: Map<string, string> };

export function baseMaxByElementId(rawDefinition: unknown): Map<string, string> {
  const definition = ElementListSchema.safeParse(rawDefinition);
  const elements = definition.success ? definition.data.snapshot.element : [];
  return new Map(
    elements.flatMap((rawElement) => {
      const element = ElementBaseMaxSchema.safeParse(rawElement);
      return element.success ? [[element.data.id, element.data.base.max]] : [];
    }),
  );
}

// Plan Task 10, Step 3: a file that normalizeSnapshot refuses is left out with one line of warning.
function definitionsByCanonical(packageFolder: string): Map<string, PackageDefinition> {
  const definitions = new Map<string, PackageDefinition>();
  const fileNames = readdirSync(packageFolder).filter((name) => name.startsWith("StructureDefinition-") && name.endsWith(".json"));
  for (const fileName of fileNames.sort()) {
    const rawDefinition: unknown = JSON.parse(readFileSync(path.join(packageFolder, fileName), "utf8"));
    try {
      const snapshot = normalizeSnapshot(rawDefinition);
      definitions.set(snapshot.canonical, { snapshot, baseMaxByElementId: baseMaxByElementId(rawDefinition) });
    } catch (error) {
      if (!(error instanceof SpecValidationError)) {
        throw error;
      }
      process.stderr.write(`warning: ${path.join(packageFolder, fileName)} left out (${error.code})\n`);
    }
  }
  return definitions;
}

function cardinalityText(card: Card): string {
  return `${String(card.min)}..${String(card.max)}`;
}

function printCandidates(sourceFolder: string, targetFolder: string): void {
  const sources = definitionsByCanonical(sourceFolder);
  const targets = definitionsByCanonical(targetFolder);
  const pairs: SpecPair[] = [];
  for (const [canonical, source] of sources) {
    const target = targets.get(canonical);
    if (target !== undefined) {
      pairs.push({ source: source.snapshot, target: target.snapshot });
    }
  }
  for (const candidate of findTighteningCandidates(pairs)) {
    const baseMax = targets.get(candidate.profileCanonical)?.baseMaxByElementId.get(candidate.elementId) ?? "unknown";
    const cardinalities = `${cardinalityText(candidate.from)} → ${cardinalityText(candidate.to)}`;
    process.stdout.write(
      `${candidate.profileCanonical} | ${candidate.elementId} | ${candidate.types.join(",")} | ${cardinalities} | base.max ${baseMax}\n`,
    );
  }
}

if (process.argv.at(1)?.endsWith("find-tightening.ts") === true) {
  const sourceFolder = process.argv.at(2);
  const targetFolder = process.argv.at(3);
  if (sourceFolder === undefined || targetFolder === undefined) {
    process.stderr.write("usage: npx tsx scripts/find-tightening.ts <source package folder> <target package folder>\n");
    process.exitCode = 2;
  } else {
    printCandidates(sourceFolder, targetFolder);
  }
}
