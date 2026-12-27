import {
  formatTaskResultText,
  savedBlocks,
  splitReply,
  taskMessageMeta,
} from "@yuki/client-contracts";
import { messageOf } from "@yuki/host-core/store";
import type { TaskRecord } from "./store";

/** What `finish_task` is told. */
export interface Submission {
  summary: string;
  /** Where the task goes: to review (the work is done) or `blocked` (the user must act). */
  status: Extract<TaskRecord["status"], "in_review" | "blocked">;
}

/** Source execution-chat message that a Global Leader `task_result` was derived from. */
export interface CompletionSource {
  messageId: string;
  revision: number;
}

/** One candidate message row from a task's execution conversation. */
export interface CompletionCandidate {
  id: string;
  seq: number;
  revision: number;
  kind: string;
  author: string;
  agentId: string | null;
  status: string;
  text: string;
  thinking: string;
  data: Record<string, unknown>;
  /** `task_run.agent_id` for `data.taskRunId` when known (`null` = executor run, string = reviewer run). */
  runAgentId?: string | null | undefined;
}

/** Selected executor delivery for a Global Leader completion notice. */
export interface CompletionSelection {
  agentId: string | null;
  summary: string;
  source: CompletionSource;
  isReport: boolean;
  /** True when the selected delivery is a newer ordinary reply after an earlier formal `taskReport`. */
  hasEarlierReport: boolean;
}

function trailingAnswerText(candidate: CompletionCandidate): string {
  return splitReply(
    savedBlocks({ thinking: candidate.thinking, data: candidate.data }),
  )
    .answer.flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}

function deliveryTextOf(
  candidate: CompletionCandidate,
  isReport: boolean,
): string {
  const text = candidate.text.trim();
  if (text !== "") {
    return text;
  }
  return isReport ? trailingAnswerText(candidate) : "";
}

/**
 * Pick the newest completed executor delivery from a task's execution conversation.
 *
 * Excludes non-message rows (`task_draft`, `task_card`), incomplete/stopped/failed turns,
 * mid-run progress notes (`comment_task`), questions (`ask_user`), and non-executor messages
 * (`leader`, `reviewer`, `worker`). When the latest turn has no usable reply, falls back to
 * the newest earlier valid executor turn. Falls back to legacy pre-run rows only when no
 * structured executor delivery exists.
 */
export function selectCompletionDelivery(
  candidates: readonly CompletionCandidate[],
): CompletionSelection | undefined {
  const completed = candidates
    .filter(
      (row) =>
        row.kind === "message" &&
        row.author === "agent" &&
        row.status === "done",
    )
    .sort((a, b) => b.seq - a.seq);

  const primary: {
    row: CompletionCandidate;
    isReport: boolean;
    text: string;
  }[] = [];

  for (const row of completed) {
    const meta = taskMessageMeta(row.data);
    if (
      meta.taskRole === "leader" ||
      meta.taskRole === "reviewer" ||
      meta.taskRole === "worker"
    ) {
      continue;
    }
    if (row.runAgentId !== null && row.runAgentId !== undefined) {
      continue;
    }
    if (!meta.taskReport && meta.taskRunId === null) {
      continue;
    }
    const text = deliveryTextOf(row, meta.taskReport);
    if (text === "") {
      continue;
    }
    primary.push({ row, isReport: meta.taskReport, text });
  }

  const chosen = primary[0];
  if (chosen !== undefined) {
    const hasEarlierReport =
      !chosen.isReport &&
      primary.some((entry) => entry.isReport && entry.row.seq < chosen.row.seq);
    return {
      agentId: chosen.row.agentId,
      summary: chosen.text,
      source: { messageId: chosen.row.id, revision: chosen.row.revision },
      isReport: chosen.isReport,
      hasEarlierReport,
    };
  }

  for (const row of completed) {
    const meta = taskMessageMeta(row.data);
    if (
      meta.taskRole === "leader" ||
      meta.taskRole === "reviewer" ||
      meta.taskRole === "worker"
    ) {
      continue;
    }
    if (
      meta.progressForRunId !== null ||
      meta.progressForReplyId !== null ||
      meta.taskQuestion
    ) {
      continue;
    }
    if (
      row.data.delivery !== undefined ||
      row.data.joined !== undefined ||
      row.data.woke !== undefined
    ) {
      continue;
    }
    if (row.text.startsWith("[Worker #")) {
      continue;
    }
    const text = row.text.trim();
    if (text === "") {
      continue;
    }
    return {
      agentId: row.agentId,
      summary: text,
      source: { messageId: row.id, revision: row.revision },
      isReport: false,
      hasEarlierReport: false,
    };
  }

  return undefined;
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
    sourceMessageId?: string | undefined;
    sourceRevision?: number | undefined;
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
): { agentId: string; text: string } | undefined {
  const conversationId = task.originConversationId;
  if (conversationId === null || !deps.isFreeChat(conversationId)) {
    return;
  }
  if (deps.alreadyDelivered(conversationId, task.id)) {
    return;
  }
  try {
    deps.post({
      conversationId,
      agentId: executorId,
      taskId: task.id,
      text: formatTaskResultText(task, summary),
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
  ) {
    return;
  }
  if (deps.agents.get(makerId) === undefined) {
    return;
  }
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
    /** Whether this completion delivery was already posted to `conversationId` for `taskId`. */
    alreadyDelivered: (
      conversationId: string,
      taskId: string,
      text: string,
      source?: CompletionSource,
    ) => boolean;
  },
  task: TaskRecord,
  executorId: string,
  summary: string,
  options?: {
    source?: CompletionSource | undefined;
    hasEarlierReport?: boolean | undefined;
  },
): void {
  const conversationId = task.originConversationId;
  if (conversationId === null) {
    return;
  }
  const trimmed = summary.trim();
  const body =
    trimmed && options?.hasEarlierReport === true
      ? `${trimmed}\n\n(Latest executor reply; an earlier formal report is also on #${task.number} — use get_task #${task.number} if you need it.)`
      : trimmed;
  const text = formatTaskResultText(task, body || undefined);
  if (deps.alreadyDelivered(conversationId, task.id, text, options?.source)) {
    return;
  }
  try {
    deps.post({
      conversationId,
      agentId: executorId,
      taskId: task.id,
      text,
      ...(options?.source === undefined
        ? {}
        : {
            sourceMessageId: options.source.messageId,
            sourceRevision: options.source.revision,
          }),
    });
  } catch (error) {
    deps.warn(
      `[tasks] task ${task.id} could not post its completion: ${messageOf(error)}`,
    );
  }
}
