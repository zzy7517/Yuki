import type { TaskRuntime } from "./task-runtime";
import type { TaskToolServer } from "../sessions";
import { serveMcpTools } from "@botiverse/oar/mcp";
import { TOOLS_SERVER } from "./tools";
import { reviewTool } from "./bug-review";
import { LeaderRoundBudget } from "./leader-round-budget";
import { leaderRole } from "./standing";

export function serveReview(
  runtime: TaskRuntime,
  agentId: string,
  conversationId: string | null,
): Promise<TaskToolServer> | undefined {
  const reviewId =
    conversationId !== null && conversationId !== ""
      ? runtime.records.reviews.owner(conversationId)
      : undefined;
  if (
    reviewId !== undefined &&
    reviewId !== "" &&
    conversationId !== null &&
    conversationId !== ""
  ) {
    return serveMcpTools({
      name: TOOLS_SERVER,
      tools: [
        reviewTool((result) => {
          runtime.execution.runner.submitBugReview(
            reviewId,
            conversationId,
            agentId,
            result,
          );
        }),
      ],
    });
  }

  return undefined;
}

export function leaderBudget(
  runtime: TaskRuntime,
  agentId: string,
  taskId: string | undefined,
  conversationIdOf: () => string | null,
): LeaderRoundBudget | undefined {
  const isGlobalLeader = (): boolean =>
    leaderRole(
      {
        agentId,
        project: undefined,
        conversationId: conversationIdOf(),
      },
      runtime.deps.globalLeader?.() ?? null,
    ) === "global";
  return (taskId === undefined || taskId === "") &&
    isGlobalLeader() &&
    runtime.deps.turnOf !== undefined
    ? new LeaderRoundBudget({
        turnId: () => {
          const currentId = conversationIdOf();
          return currentId === null
            ? undefined
            : runtime.deps.turnOf?.(agentId, currentId);
        },
        waveSeq: () => {
          const currentId = conversationIdOf();
          return currentId === null
            ? undefined
            : runtime.deps.engine.lookupWaveSeq(currentId, agentId);
        },
        isActive: isGlobalLeader,
      })
    : undefined;
}
