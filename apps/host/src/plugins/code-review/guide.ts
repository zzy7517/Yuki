import type { CodeReviewStep } from "@yuki/client-contracts";
import { isList, isRecord } from "@yuki/json";

/** Each path sent to the reviewer may appear once, across all diff batches. */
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
  }
  return steps;
}
