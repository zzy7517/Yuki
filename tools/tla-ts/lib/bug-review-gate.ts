/** Pure Bug Review gate decisions shared with the bounded concurrency model. */
export function workspaceBusy(
  executing: boolean,
  guarded: boolean,
  taking: boolean,
): boolean {
  return executing || guarded || taking;
}

export function reviewPhase(
  round: number,
  limit: number,
  verdict: string | null,
  failed: boolean,
): "passed" | "escalated" | "waiting_fix" {
  if (failed || verdict === null || verdict === "") {
    return "escalated";
  }
  if (verdict === "clean") {
    return "passed";
  }
  return round < limit ? "waiting_fix" : "escalated";
}

export const BUG_REVIEW_TOOL = "submit_bug_review";
