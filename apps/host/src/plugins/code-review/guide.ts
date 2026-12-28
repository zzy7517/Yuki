import type { CodeReviewStep } from "@yuki/client-contracts";
import { isList, isRecord } from "@yuki/json";
import { MAX_REVIEW_FILES } from "../diff-reports";

/** The model can order files and describe them, but cannot add paths to the review. */
export function reviewSteps(
  value: unknown,
  files?: ReadonlySet<string>,
): CodeReviewStep[] {
  const steps: CodeReviewStep[] = [];
  const seen = new Set<string>();
  for (const item of isList(value) ? value : []) {
    if (
      !isRecord(item) ||
      typeof item.filePath !== "string" ||
      typeof item.note !== "string"
    ) {
      continue;
    }
    const { filePath } = item;
    const note = item.note.trim().replaceAll(/\s+/gu, " ");
    if (
      !note ||
      !filePath ||
      seen.has(filePath) ||
      (files && !files.has(filePath))
    ) {
      continue;
    }
    seen.add(filePath);
    steps.push({
      filePath,
      note: note.length > 240 ? `${note.slice(0, 239)}…` : note,
    });
    if (steps.length === MAX_REVIEW_FILES) {
      break;
    }
  }
  return steps;
}
