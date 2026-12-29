import {
  savedBlocks,
  splitReply,
  taskMessageMeta,
  type ChatAbilities,
  type MessageView,
  type RunBlock,
} from "@yuki/client-contracts";
import type { WorkspaceDraft } from "./center-tabs-state";
import { activeReply } from "./member-status";

/** An execution chat has its own id. Older notes only have a read-only task timeline.
 * A temporary task session runs independently in a task's working directory.
 * A Swarm worker chat belongs to a Task Swarm and opens inside its owning task's central tabs. */
export type ConversationAccess =
  | { kind: "task"; writable: boolean }
  | { kind: "snapshot"; target: string }
  | {
      kind: "temp";
      machineId?: string | undefined;
      draft?: WorkspaceDraft | undefined;
    }
  | {
      kind: "swarmWorker";
      taskId: string;
      memberName: string;
      writable: boolean;
    };

export function conversationCapabilities(input: {
  access?: ConversationAccess | undefined;
  kind: string | undefined;
  captain?: boolean | undefined;
  members: number;
  direct?: boolean;
  readOnly?: boolean;
  archived: boolean;
  connected: boolean;
  retry: boolean;
  reset: boolean;
  /**
   * What the host says can be done in this chat (`ConversationInfo.abilities`), on this version's
   * host. Given, it decides: a page does not go by how many agents took part. Absent on an older
   * host, where the old rules stand (marked `legacy`).
   */
  abilities?: ChatAbilities | undefined;
}) {
  const { access, members, captain, archived, connected } = input;
  // Abilities are said of an ordinary chat, temp session, or Swarm worker; an execution chat or read-only note has its own.
  const temp = access?.kind === "temp";
  const swarmWorker = access?.kind === "swarmWorker";
  const given = access && !temp && !swarmWorker ? undefined : input.abilities;
  // Ordinary single-agent conversations also have wire kind "group". (legacy)
  const legacyGroup = (!access || temp) && input.kind === "group";
  const snapshot = access?.kind === "snapshot";
  const compose =
    input.readOnly !== true &&
    (!access ||
      (temp && !archived) ||
      (access.kind === "task" && access.writable && members > 0 && !archived) ||
      (swarmWorker && access.writable && members > 0 && !archived));
  const writable = compose && !archived && members > 0;
  const rewrite =
    input.readOnly !== true &&
    (given
      ? (!access || temp) && given.edit
      : (!access || temp) && input.direct !== true);
  // A legacy ordinary group can reset its context, except in Captain's chat.
  const legacyReset = legacyGroup && captain !== true ? "chat" : "none";
  const resetScope: ChatAbilities["reset"] = access
    ? "none"
    : (given?.reset ?? legacyReset);
  let retry: "turn" | "rewind" | "none" = "none";
  if (connected && writable) {
    if (given) {
      if ((!access || temp || swarmWorker) && given.retry) {
        retry = "turn";
      } else if (!swarmWorker && given.edit) {
        retry = "rewind";
      }
    } else if (members === 1 && captain !== true && input.retry) {
      retry = "turn";
    } else if (rewrite) {
      retry = "rewind";
    }
  }
  return {
    /** Other agents can be addressed in this chat (and so several may answer). */
    group: given
      ? !access && given.address
      : !access && input.direct !== true && legacyGroup,
    panel: !access,
    chooseAgent: given
      ? (!access || temp) && input.readOnly !== true && given.switchAgent
      : // legacy
        (!access || temp) &&
        input.direct !== true &&
        captain !== true &&
        members === 1,
    history: !snapshot,
    compose,
    writable,
    rewrite,
    edit: rewrite && connected && !archived,
    reset:
      !temp &&
      !swarmWorker &&
      input.readOnly !== true &&
      (given
        ? !access && resetScope !== "none" && input.reset
        : input.direct !== true && resetScope === "chat" && input.reset),
    /** What clearing the context reaches: this chat, or every chat its agent shares it with. */
    resetScope,
    commands:
      input.readOnly !== true &&
      (given
        ? (!access || temp || swarmWorker) && !archived && given.slash
        : // legacy
          input.direct !== true &&
          legacyGroup &&
          members === 1 &&
          captain !== true &&
          !archived &&
          input.reset),
    retry,
    task: access?.kind === "task",
  } as const;
}

type Capabilities = ReturnType<typeof conversationCapabilities>;

/** A retry must address a loaded user input in this chat. Legacy rewind
 * changes history, so it is available only where the host allows edits. */
export function retryAction(
  reply: MessageView,
  context: {
    conversationId: string;
    byId: ReadonlyMap<string, MessageView>;
    latestId: string | undefined;
    running: boolean;
    capabilities: Capabilities;
  },
) {
  const { conversationId, byId, latestId, running, capabilities } = context;
  if (
    capabilities.retry === "none" ||
    reply.status !== "failed" ||
    reply.kind !== "message" ||
    reply.author !== "agent" ||
    reply.data.event === "task_result" ||
    reply.conversationId !== conversationId
  ) {
    return;
  }
  const replyMeta = taskMessageMeta(reply.data);
  if (
    capabilities.retry === "turn" &&
    (reply.id !== latestId ||
      running ||
      (capabilities.task &&
        (replyMeta.taskRunId === null || replyMeta.taskReport)))
  ) {
    return;
  }
  for (const id of [reply.replyToId, reply.rootMessageId]) {
    const source = id && byId.get(id);
    if (
      !source ||
      source.conversationId !== conversationId ||
      source.author !== "user" ||
      source.kind !== "message" ||
      source.seq >= reply.seq
    ) {
      continue;
    }
    if (capabilities.retry === "rewind") {
      return { kind: "rewind", source } as const;
    }
    if (id === reply.replyToId) {
      return { kind: "turn", messageId: reply.id } as const;
    }
  }
}

export interface ReplyContent {
  steps: RunBlock[];
  answer?: string;
  /** A submitted task report that must stand apart from ordinary narration. */
  reportStep?: RunBlock;
}

/** The same public text boundaries apply to the live stream and stored rows.
 * Only a task report uses the row's text for something other than the final answer. */
export function replyContent(
  message: MessageView,
  live: readonly RunBlock[] = [],
): ReplyContent {
  const active = activeReply(message.status);
  let blocks = active ? live : savedBlocks(message);
  if (
    !active &&
    message.data.nativeChild === true &&
    Array.isArray(message.data.activity)
  ) {
    const runningIds = new Set(
      message.data.activity
        .filter(
          (entry): entry is { id: string; status: string } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { id?: unknown }).id === "string" &&
            (entry as { status?: unknown }).status === "running",
        )
        .map((entry) => entry.id),
    );
    if (runningIds.size > 0) {
      blocks = blocks.map((block) =>
        block.type === "tool" && runningIds.has(block.id)
          ? { ...block, status: "running" as const }
          : block,
      );
    }
  }
  const { steps, answer } = splitReply(blocks);
  const joined = answer
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n");
  const tail = joined.trim() ? joined : "";
  const text = message.text;
  if (message.status === "failed") {
    return { steps };
  }
  if (taskMessageMeta(message.data).taskReport) {
    const finish = steps.findLastIndex(
      (step) =>
        step.type === "tool" &&
        step.status !== "failed" &&
        step.name.split("__").at(-1) === "finish_task",
    );
    const summary = text.trim();
    const before = steps[finish - 1];
    // The executor may have said the report immediately before submitting it.
    // Only coalesce that adjacent copy, never a note across a steer or other call.
    if (before?.type === "text" && before.text.trim() === summary) {
      if (tail && tail.trim() !== summary) {
        return { steps, answer: tail, reportStep: before };
      }
      steps.splice(finish - 1, 1);
    }
    if (!tail) {
      return { steps, answer: text };
    }
    // Keep a distinct report at submission, even when the final words are just
    // a short sign-off. Older transcripts may not have a finish_task call.
    if (
      summary &&
      summary !== tail.trim() &&
      !answer.some(
        (part) => part.type === "text" && part.text.trim() === summary,
      )
    ) {
      const reportStep: RunBlock = { type: "text", id: "task-report", text };
      steps.splice(finish < 0 ? steps.length : finish + 1, 0, reportStep);
      return { steps, answer: tail, reportStep };
    }
    return { steps, answer: tail };
  }
  if (active || !text) {
    return { steps, answer: tail };
  }
  // Some older rows also kept the answer in process. Preserve any other
  // trailing notes, including those left when a tool is missing from activity.
  if (tail && tail.trim() !== text.trim()) {
    const last = answer.at(-1);
    steps.push(
      ...(last?.type === "text" && last.text.trim() === text.trim()
        ? answer.slice(0, -1)
        : answer),
    );
  }
  return { steps, answer: text };
}

/** Execution conversations have no entry in the ordinary chat list.
 * Advance their cursor only past replies that have actually finished. */
export function lastUnreadReply(
  messages: readonly MessageView[],
  readSeq: number,
): number | undefined {
  let last: number | undefined = undefined;
  for (const message of messages) {
    if (message.seq <= readSeq || message.author !== "agent") {
      continue;
    }
    // The final answer reuses this row, even when later progress notes have arrived.
    if (activeReply(message.status)) {
      break;
    }
    last = message.seq;
  }
  return last;
}
