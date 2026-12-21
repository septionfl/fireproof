import { describeResources, parseMedicationRequests } from "../app/resource-intake";
import { isTooLargeToImportResources, resourceLineText } from "./labels";

// The parser answers every text. Should it throw all the same, the error would escape the field's
// onChange or the button's onClick and break the modal. The modal shows this text instead, and
// Import and check stays off.
const UNREADABLE = "ContextGuard couldn't read this text. Check that it's FHIR JSON.";

function readySentence(count: number, skipped: number): string {
  const ready = `Ready to import ${String(count)} MedicationRequest ${count === 1 ? "resource" : "resources"}.`;
  return skipped === 0 ? ready : `${ready} ${String(skipped)} other ${skipped === 1 ? "resource" : "resources"} will be skipped.`;
}

// The preview as two strings: its lines, the sentence first, or the parser's problem. A change of the
// text that leaves both as they were then draws nothing again.
export function previewOf(resourcesText: string): { lines: string; problem: string } {
  if (resourcesText.trim().length === 0) {
    return { lines: "", problem: "" };
  }
  try {
    const intake = parseMedicationRequests(resourcesText);
    if (!intake.ok) {
      return { lines: "", problem: intake.message };
    }
    const resourceLines = describeResources(intake.resources).map(resourceLineText);
    return { lines: [readySentence(intake.resources.length, intake.skipped), ...resourceLines].join("\n"), problem: "" };
  } catch {
    return { lines: "", problem: UNREADABLE };
  }
}

export type Readiness = { kind: "READY" } | { kind: "REFUSED" } | { kind: "TOO_LARGE" } | { kind: "UNREADABLE"; message: string };

// What a click of Import and check may do with the text. The host can hand over a click of the
// disabled button, so text that the preview refused is not sent.
export function readinessOf(resourcesText: string, against: "SOURCE" | "TARGET"): Readiness {
  try {
    if (!parseMedicationRequests(resourcesText).ok) {
      return { kind: "REFUSED" };
    }
    return isTooLargeToImportResources(resourcesText, against) ? { kind: "TOO_LARGE" } : { kind: "READY" };
  } catch {
    return { kind: "UNREADABLE", message: UNREADABLE };
  }
}
