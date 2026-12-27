import type {
  AttachmentView,
  MemberView,
  MessageArtifactCitation,
  MessageView,
} from "@yuki/client-contracts";
import type { PasteRange } from "@yuki/client-contracts/composer-draft";
import { heldFor, routeMessage } from "@yuki/client-contracts/routing";
import { activeReply } from "./member-status";

export interface Outgoing {
  /** The `clientId` it is sent with, which the host makes the row's id. */
  id: string;
  text: string;
  expectedAgentId?: string;
  mentions?: string[];
  attachments: AttachmentView[];
  artifactRefs?: MessageArtifactCitation[];
  blocks?: PasteRange[];
  failure?: string;
  /** When it was sent, for its row in the transcript. */
  at?: number;
  /**
   * Where it shows until the host answers: the agents it will wait for (every agent it goes to was
   * answering as it was sent: the queue above the composer), or none (the end of the transcript).
   * Told once, as it is sent, so it does not move while it goes; a message saved from an earlier
   * run of the app has none yet and is told again when its chat opens (see `placeOutgoing`).
   */
  waitsFor?: string[];
  /**
   * How it meets a turn in flight. `steer` joins it; `queue` waits for that reply to end.
   * Omitted is steer (ADR-0001).
   */
  mode?: "steer" | "queue";
}

/** A sent message the host took, until its row reaches this window. */
export interface Landed {
  message: Outgoing;
  /** The agents the host held it for (it waits in the queue), or none (it is in the transcript). */
  held: string[];
}

// Keep a pending message in its original lane on reopen, but recalculate
// placement after a restart when the recipients may no longer be busy.
const sentThisRun = new Set<string>();

export function restoreOutgoing(message: Outgoing): Outgoing {
  if (sentThisRun.has(message.id)) {
    return message;
  }
  const { waitsFor: _waitsFor, ...rest } = message;
  return rest;
}

export function removeOutgoing(
  messages: readonly Outgoing[],
  id: string,
): Outgoing[] {
  sentThisRun.delete(id);
  return messages.filter((message) => message.id !== id);
}

/** Steer joins a live turn (ADR-0001). Queue waits only when all its recipients are busy. */
export function placeOutgoing(
  message: Outgoing,
  chat: {
    kind: string;
    members: readonly MemberView[];
    /** Everyone the message may name, where that is more than who took part. */
    addressable?: readonly string[] | undefined;
    steward: string | null | undefined;
  },
): Outgoing {
  const { members, addressable, kind, steward } = chat;
  let waitsFor: string[] = [];
  if (message.mode === "queue") {
    const routing = routeMessage(kind, {
      members: addressable ?? members.map((member) => member.agentId),
      mentions: message.mentions ?? [],
      steward: steward ?? null,
    });
    waitsFor = heldFor(routing.targets, (agentId) =>
      activeReply(
        members.find((member) => member.agentId === agentId)?.status ?? "idle",
      ),
    );
  }
  sentThisRun.add(message.id);
  return { ...message, at: message.at ?? Date.now(), waitsFor };
}

/** A message on its way, as the reader sees it: where it is and how it is doing. */
export interface Delivery {
  message: Outgoing;
  /** In the queue above the composer, waiting for these agents; else in the transcript. */
  waitsFor: string[];
  /** Why it was not sent; it waits for the reader to retry, edit or discard it. */
  failure?: string;
  /** The host has it: it is a row of the conversation, on its way to this window. */
  landed: boolean;
}

/**
 * Every message of the outbox and every landed one whose row has not come, in the order they were
 * sent. A message whose place is not told yet (read back from an earlier run) is not shown until
 * it is.
 */
export function deliveries(input: {
  outgoing: readonly Outgoing[];
  landed: Record<string, Landed>;
  /** Ids of rows the host has shown: in the transcript or held. */
  shown: ReadonlySet<string>;
}): Delivery[] {
  const out = new Map<string, Delivery>();
  // The host's answer takes precedence over the local guess.
  for (const { message, held } of Object.values(input.landed)) {
    const { id } = message;
    if (!input.shown.has(id)) {
      out.set(id, { message, waitsFor: held, landed: true });
    }
  }
  for (const message of input.outgoing) {
    const { id, waitsFor, failure } = message;
    if (waitsFor && !input.shown.has(id) && !out.has(id)) {
      out.set(id, { message, waitsFor, failure, landed: false });
    }
  }
  return [...out.values()].toSorted(
    (a, b) => (a.message.at ?? 0) - (b.message.at ?? 0),
  );
}

/** The row a message on its way takes at the end of the transcript, under the id the host gives it. */
export function outgoingRow(
  conversationId: string,
  message: Outgoing,
): MessageView {
  const at = message.at ?? 0;
  return {
    id: message.id,
    conversationId,
    seq: Number.MAX_SAFE_INTEGER,
    kind: "message",
    author: "user",
    agentId: null,
    text: message.text,
    thinking: "",
    status: "done",
    revision: 0,
    mentions: message.mentions ?? [],
    rootMessageId: message.id,
    replyToId: null,
    data: {
      ...(message.attachments.length
        ? { attachments: message.attachments }
        : {}),
      ...(message.blocks?.length !== undefined &&
      Boolean(message.blocks?.length)
        ? { blocks: message.blocks }
        : {}),
    },
    createdAt: at,
    updatedAt: at,
  };
}
