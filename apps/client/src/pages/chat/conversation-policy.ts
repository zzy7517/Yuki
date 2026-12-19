import type { ChatAbilities, MessageView } from "@eta/client-contracts";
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
}): {
  readonly group: boolean;
  readonly panel: boolean;
  readonly chooseAgent: boolean;
  readonly history: boolean;
  readonly compose: boolean;
  readonly writable: boolean;
  readonly rewrite: boolean;
  readonly edit: boolean;
  readonly reset: boolean;
  readonly resetScope: "chat" | "none" | "project";
  readonly commands: boolean;
  readonly retry: "none" | "rewind" | "turn";
  readonly task: boolean;
} {
  const { access, members, captain, archived, connected } = input;
  // Abilities are said of an ordinary chat; an execution chat or a read-only note has its own.
  const given = access ? undefined : input.abilities;
  // Ordinary single-agent conversations also have wire kind "group". (legacy)
  const legacyGroup = !access && input.kind === "group";
  const snapshot = access?.kind === "snapshot";
  const compose =
    !input.readOnly &&
    (!access ||
      (access.kind === "task" && access.writable && members > 0 && !archived));
  const writable = compose && !archived && members > 0;
  const rewrite =
    !input.readOnly &&
    (given ? !access && given.edit : !access && !input.direct);
  const resetScope: ChatAbilities["reset"] = given
    ? !access
      ? given.reset
      : "none"
    : // legacy: clearing the context belongs to an ordinary chat that is not Captain's.
      legacyGroup && !captain
      ? "chat"
      : "none";
  return {
    /** Other agents can be addressed in this chat (and so several may answer). */
    group: given ? !access && given.address : !input.direct && legacyGroup,
    panel: !access,
    chooseAgent: given
      ? !access && !input.readOnly && given.switchAgent
      : // legacy
        !access && !input.direct && !captain && members === 1,
    history: !snapshot,
    compose,
    writable,
    rewrite,
    edit: rewrite && connected && !archived,
    reset:
      !input.readOnly &&
      (given
        ? !access && resetScope !== "none" && input.reset
        : !input.direct && resetScope === "chat" && input.reset),
    /** What clearing the context reaches: this chat, or every chat its agent shares it with. */
    resetScope,
    commands:
      !input.readOnly &&
      (given
        ? !access && !archived && given.slash
        : // legacy
          !input.direct &&
          legacyGroup &&
          members === 1 &&
          !captain &&
          !archived &&
          input.reset),
    retry:
      !connected || !writable
        ? "none"
        : given
          ? !access && given.retry
            ? "turn"
            : given.edit
              ? "rewind"
              : "none"
          : // legacy
            members === 1 && !captain && input.retry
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
):
  | {
      readonly kind: "rewind";
      readonly source: MessageView;
      readonly messageId?: undefined;
    }
  | {
      readonly kind: "turn";
      readonly messageId: string;
      readonly source?: undefined;
    }
  | undefined {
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
  if (
    capabilities.retry === "turn" &&
    (reply.id !== latestId ||
      running ||
      (capabilities.task && (!reply.data.taskRunId || reply.data.taskReport)))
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

/** Once reported, a turn's final output is part of its process only. */
export function replyAnswer(
  message: MessageView,
  streaming: string | undefined,
): string | undefined {
  if (message.status === "failed") {
    return;
  }
  return activeReply(message.status) && message.data.taskReport !== true
    ? streaming
    : message.text || undefined;
}

/** Execution conversations have no entry in the ordinary chat list.
 * Advance their cursor only past replies that have actually finished. */
export function lastUnreadReply(
  messages: readonly MessageView[],
  readSeq: number,
): number | undefined {
  return messages.findLast(
    (message) =>
      message.author === "agent" &&
      message.seq > readSeq &&
      (message.status === "done" ||
        message.status === "failed" ||
        message.status === "stopped"),
  )?.seq;
}
