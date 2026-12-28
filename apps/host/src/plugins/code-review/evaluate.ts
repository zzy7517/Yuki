import type { HostPluginContext } from "../types";
import {
  buildCodeReviewPrompt,
  parseModelReviewOutput,
  staticAnalyzeDiffs,
  type ReviewInput,
} from "./analyzer";
import type { CodeReviewStore } from "./store";

type Evaluation = Pick<
  Parameters<CodeReviewStore["saveReport"]>[0],
  | "reviewerLabel"
  | "reviewerModel"
  | "summary"
  | "findings"
  | "guide"
  | "complete"
  | "standardsUsed"
>;

/** One isolated session, regardless of how many pull requests supply the diffs. */
export async function evaluateReview(
  ctx: HostPluginContext,
  input: ReviewInput,
  complete: boolean,
  agentId?: string,
): Promise<Evaluation> {
  const { snapshot, diffs, docs, focusPath } = input;
  const standardsUsed = docs.map((doc) => doc.path);
  if (diffs.length === 0) {
    return {
      reviewerLabel: "Static analyzer",
      reviewerModel: null,
      summary: "No changed files to review in the current diff.",
      standardsUsed,
      findings: [],
      complete,
    };
  }
  const { prompt, truncated, validFiles } = buildCodeReviewPrompt(input);
  const session = await ctx.reviewSession().runReadOnly({
    signal: ctx.signal,
    taskId: snapshot.taskId,
    ...(snapshot.projectId !== null && snapshot.projectId !== ""
      ? { projectId: snapshot.projectId }
      : {}),
    ...(agentId !== undefined && agentId !== ""
      ? { preferredAgentId: agentId }
      : {}),
    ...(snapshot.executorAgentId !== null && snapshot.executorAgentId !== ""
      ? { excludeAgentId: snapshot.executorAgentId }
      : {}),
    prompt,
    name: `Code review #${String(snapshot.taskNumber)}`,
  });
  ctx.signal.throwIfAborted();
  const parsed =
    session.available && session.text !== undefined && session.text !== ""
      ? parseModelReviewOutput(session.text, validFiles)
      : null;
  const result = parsed ?? staticAnalyzeDiffs(diffs, docs);
  return {
    reviewerLabel: parsed ? session.reviewerLabel : "Static analyzer",
    reviewerModel: parsed ? session.reviewerModel : null,
    summary: result.summary,
    ...(focusPath === undefined && parsed ? { guide: parsed.guide } : {}),
    standardsUsed,
    findings: result.findings,
    // A fallback or a missing PR guide must never prevent a real review on retry.
    complete:
      complete &&
      !truncated &&
      parsed !== null &&
      (!input.sources || parsed.guide.length === validFiles.size),
  };
}
