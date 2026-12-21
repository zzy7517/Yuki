import { messageOf } from "../store";
import type { TaskRecord } from "./store";

/** What `finish_task` is told. */
export interface Submission {
  summary: string;
  /** Where the task goes: to review (the work is done) or `blocked` (the user must act). */
  status: Extract<TaskRecord["status"], "in_review" | "blocked">;
}

export interface ReportDelivery {
  agents: { get(id: string): { name: string } | undefined };
  /** Only a free chat still receives a copy on `finish_task` and can opt into follow-up. */
  isFreeChat: (conversationId: string) => boolean;
  /** Whether a `task_result` for this task was already delivered to `conversationId`. */
  alreadyDelivered: (conversationId: string, taskId: string) => boolean;
  post: (input: {
    conversationId: string;
    agentId: string;
    taskId: string;
    text: string;
  }) => void;
  warn: (message: string) => void;
  /** Whether a finished task wakes its maker (`tasks.reactToResults`); asked at each `finish_task`. */
  reactToResults: () => boolean;
}

/** Post to the source chat once and return a private review request, if enabled.
 * The scheduler owns when that review can run. */
export function deliverReport(
  deps: ReportDelivery,
  task: TaskRecord,
  executorId: string,
  { summary, status }: Submission,
  canReview: boolean,
) {
  const conversationId = task.originConversationId;
  if (conversationId === null || !deps.isFreeChat(conversationId)) return;
  if (deps.alreadyDelivered(conversationId, task.id)) return;
  try {
    deps.post({
      conversationId,
      agentId: executorId,
      taskId: task.id,
      text: `#${task.number} ${task.title}\n\n${summary}`,
    });
  } catch (error) {
    // A conversation that is gone is not the run's to mourn; the summary is on the task.
    deps.warn(
      `[tasks] task ${task.id} could not post its result: ${messageOf(error)}`,
    );
  }
  const makerId = task.createdBy.agentId;
  if (
    !canReview ||
    deps.reactToResults() !== true ||
    makerId === null ||
    makerId === executorId
  )
    return;
  if (deps.agents.get(makerId) === undefined) return;
  const executor = deps.agents.get(executorId)?.name;
  return {
    agentId: makerId,
    text: [
      `This is not a comment from the user. ${executor ?? "The executor"} finished its work on task #${task.number}, "${task.title}", and you made the task, so the result comes to you first. The user is often away: follow it up yourself.`,
      `## Result (status: ${status === "blocked" ? "blocked: the user must act" : "in review"})\n\n${summary}`,
      `## What to do\n\n- Read the work (get_task shows the task and its timeline) and check it against what the task asked.\n- If it is good, say so in the thread; mark the task done if you may.\n- If it is not, comment on the task what is missing: that carries the executor on.\n- Tell the user only what needs their decision.`,
    ].join("\n\n"),
  };
}

/**
 * Post a Global Leader task's completion summary once the task is marked `done`.
 * Worker replies and follow-ups during execution/review stay on the task timeline
 * rather than posting a copy to the Global Leader chat on every `finish_task`.
 */
export function deliverCompletion(
  deps: Pick<ReportDelivery, "post" | "warn"> & {
    /** Whether this exact completion text was already posted to `conversationId` for `taskId`. */
    alreadyDelivered: (
      conversationId: string,
      taskId: string,
      text: string,
    ) => boolean;
  },
  task: TaskRecord,
  executorId: string,
  summary: string,
): void {
  const conversationId = task.originConversationId;
  if (conversationId === null) return;
  const body = summary.trim();
  const text = body
    ? `#${task.number} ${task.title}\n\n${body}`
    : `#${task.number} ${task.title}`;
  if (deps.alreadyDelivered(conversationId, task.id, text)) return;
  try {
    deps.post({
      conversationId,
      agentId: executorId,
      taskId: task.id,
      text,
    });
  } catch (error) {
    deps.warn(
      `[tasks] task ${task.id} could not post its completion: ${messageOf(error)}`,
    );
  }
}
