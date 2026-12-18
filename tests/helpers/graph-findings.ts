import type { FindingForGraph } from "../../src/connector/map";
import { finding } from "./app-records";

export const SITE = "https://example.atlassian.net";

// Findings as the reader gives them to the sync, with ids in order: f_000, f_001 and so on.
export function findingsForGraph(count: number, projectId = "10000"): FindingForGraph[] {
  return Array.from({ length: count }, (_, index) => ({
    projectId,
    siteUrl: SITE,
    assessmentCreatedAt: "2026-12-10T01:00:00.000Z",
    finding: finding(`f_${String(index).padStart(3, "0")}`),
    verdict: "CONFLICT",
    checkRuns: [],
  }));
}

// The id of the document of finding number index of a project.
export function documentId(index: number, projectId = "10000"): string {
  return `${projectId}-f_${String(index).padStart(3, "0")}`;
}
