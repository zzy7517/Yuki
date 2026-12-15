import type { MessageView } from "@eta/client-contracts";
import { activeReply } from "./member-status";

/** An execution chat has its own id. Older notes only have a read-only task timeline. */
export type ConversationAccess =
  | { kind: "task"; writable: boolean }
  | { kind: "snapshot"; target: string };

export function conversationCapabilities(input: {
  access?: ConversationAccess | undefined;
  kind: string | undefined;
  captain?: boolean | undefined;
  members: number;
  archived: boolean;
  connected: boolean;
  retry: boolean;
  reset: boolean;
}) {
  const { access, members, captain, archived, connected } = input;
  // Ordinary single-agent conversations also have wire kind "group".
  const group = !access && input.kind === "group";
  const snapshot = access?.kind === "snapshot";
  const compose =
    !access ||
    (access.kind === "task" && access.writable && members > 0 && !archived);
  const writable = compose && !archived && members > 0;
  const rewrite = !access;
  return {
    group,
    panel: !access,
    chooseAgent: !access && !captain && members === 1,
    history: !snapshot,
    compose,
    writable,
    rewrite,
    edit: rewrite && connected && !archived,
    reset: group && !captain && input.reset,
    commands: group && members === 1 && !captain && !archived && input.reset,
    retry:
      !connected || !writable
        ? "none"
        : members === 1 && !captain && input.retry
          ? "turn"
          : rewrite
            ? "rewind"
            : "none",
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
  )
    return;
  if (
    capabilities.retry === "turn" &&
    (reply.id !== latestId ||
      running ||
      (capabilities.task && (!reply.data.taskRunId || reply.data.taskReport)))
  )
    return;
  for (const id of [reply.replyToId, reply.rootMessageId]) {
    const source = id && byId.get(id);
    if (
      !source ||
      source.conversationId !== conversationId ||
      source.author !== "user" ||
      source.kind !== "message" ||
      source.seq >= reply.seq
    )
      continue;
    if (capabilities.retry === "rewind")
      return { kind: "rewind", source } as const;
    if (id === reply.replyToId)
      return { kind: "turn", messageId: reply.id } as const;
  }
}

/** Once reported, a turn's final output is part of its process only. */
export function replyAnswer(
  message: MessageView,
  streaming: string | undefined,
) {
  if (message.status === "failed") return;
  return activeReply(message.status) && message.data.taskReport !== true
    ? streaming
    : message.text || undefined;
}

/** Execution conversations have no entry in the ordinary chat list.
 * Advance their cursor only past replies that have actually finished. */
export function lastUnreadReply(
  messages: readonly MessageView[],
  readSeq: number,
) {
  return messages.findLast(
    (message) =>
      message.author === "agent" &&
      message.seq > readSeq &&
      (message.status === "done" ||
        message.status === "failed" ||
        message.status === "stopped"),
  )?.seq;
}
