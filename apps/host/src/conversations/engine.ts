/*
 * The engine: who a message wakes, and how a reply runs.
 *
 * The rules are eta's (`apps/eta/src/conversations/engine.ts`, 0xfe-project/eta, MIT; see
 * VENDORED.md), on this host's parts: a reply is a turn of the member's runtime session
 * (`sessions`), told with a briefing of what it has not seen (`briefing.ts`); what the turn said
 * is folded into rows on the way (`sessions/fold.ts`) and kept on the reply's row (`reply.ts`)
 * when it ends.
 *
 * - A lane per (conversation, agent): one reply of an agent in flight at a time in a
 *   conversation, the rest queued behind it in the order they came.
 * - A send joins the reply in flight by default (`steer`, ADR-0001); `queue` starts another behind
 *   it. When there is none to join (it ended under the message, the runtime takes no steer), the
 *   message gets a reply of its own, so the words are not lost.
 *
 * Changed from eta:
 * - Nothing is held back. A message whose every reader is busy is a message of the conversation at
 *   once, with its replies queued behind those in flight. (eta writes it aside as `held` until a
 *   lane is free; the row ends in the same place either way.)
 * - An agent wakes another by naming it: `@Name` at the start of a line of its reply. eta gives
 *   agents a `mention` tool; a runtime reached through oar has its own tools and none of this
 *   host's, so the name in the text is the mention. The same wake budget caps it.
 */
import { mentionedMembers } from "@eta/client-contracts/composer-target";
import { routeMessage } from "@eta/client-contracts/routing";
import type {
  InputImage,
  InputOrigin,
  UserQuestionAnswer,
} from "@botiverse/oar";
import type {
  AttachmentView,
  ChatAnswer,
  ChatAsk,
  InboxResponse,
  InteractionView,
  MessageStatus,
  MessageView,
  SendResult,
} from "@eta/client-contracts";
import { basename } from "node:path";
import type { AgentSnapshot } from "../agents";
import type { Attachments } from "../attachments";
import { AgentFiles } from "../agent-files";
import { Agents } from "../agents";
import type { ProjectRecord, Projects } from "../projects";
import { Sessions, Unavailable, type HeldLanding } from "../sessions";
import { offline } from "../ssh/runtimes";
import { explain } from "../sessions/failure";
import { type RunOutcome } from "../sessions";
import { laneKey, messageOf, newId, type Store } from "../store";
import { Refusal } from "../wire";
import { briefing, type Briefing, filesOfRow } from "./briefing";
import { messageHandoff } from "./handoff";
import { bareCompact, runtimeSlash } from "./slash";

import { ConversationQueue } from "./queue";
import { Running, type Execution, type TaskExecution } from "./execution";
import { replyOf } from "./reply";
import {
  type ConversationRecord,
  Conversations,
  IN_FLIGHT,
  type MessageRecord,
  RESTART_TEXT,
  Timeline,
  WAKE_BUDGET,
} from "./store";

function attachmentOwner(conversation: ConversationRecord) {
  return conversation.taskId
    ? { kind: "task" as const, id: conversation.taskId }
    : { kind: "conversation" as const, id: conversation.id };
}

/** A person typed this. Only a one-seat chat says so (`InputOrigin`). */
const USER_ORIGIN: InputOrigin = { kind: "user" };

/** What an agent's mention may do, given how many its user message has started. */
type BudgetVerdict = "wake" | "wake_last" | "capped";

/**
 * `spent` counts the mention being judged. The fifth still wakes, with a reminder alongside it;
 * after that a mention is only context, until the user speaks again and starts a new budget.
 * (eta's `judgeMention`, MIT.)
 */
export function judgeMention(spent: number): BudgetVerdict {
  if (spent > WAKE_BUDGET) return "capped";
  return spent === WAKE_BUDGET ? "wake_last" : "wake";
}

/**
 * The members a reply names: `@Name` at the start of one of its lines, in any case, the name whole
 * (so `@Al` is not `@Alice`). The agent itself is never woken by its own reply.
 */
export function namedIn(
  text: string,
  members: readonly { id: string; name: string }[],
  self: string,
): string[] {
  // A longer name first, so `@Alice Smith` is not read as `@Alice`.
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("@")) continue;
    const rest = trimmed.slice(1);
    const found = byLength.find(
      (member) =>
        member.id !== self && member.name !== "" && names(rest, member.name),
    );
    if (found !== undefined && !ids.includes(found.id)) ids.push(found.id);
  }
  return ids;
}

/** Whether a text begins with a name, in any case, ending at a word boundary (space, punctuation, the end). */
function names(text: string, name: string): boolean {
  if (!text.toLowerCase().startsWith(name.toLowerCase())) return false;
  const after = text.charAt(name.length);
  return after === "" || !/[\p{L}\p{N}_]/u.test(after);
}

interface SendInput {
  conversationId: string;
  text: string;
  mentions?: readonly string[] | undefined;
  /**
   * How it meets a reply in flight: `steer` (the default, ADR-0001) joins it; `queue` waits and
   * gets a reply of its own.
   */
  mode?: "queue" | "steer" | undefined;
  clientId?: string | undefined;
  blocks?: readonly (readonly [number, number])[] | undefined;
  attachments?: readonly string[] | undefined;
  /**
   * Set when a chat platform wrote this message. Kept on the row so the reply that answers it
   * can be sent back to that person (`channels/`).
   */
  channel?: import("../channels/mark").ChannelMark | undefined;
}

interface EngineDeps {
  taskMessages?: {
    stop(taskId: string, runId: string): void;
    retry(taskId: string, inputs: MessageRecord[]): void;
    record(taskId: string, write: () => MessageRecord): MessageRecord;
    pump(): void;
  };
  store: Store;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  /** The files a message carries: what it claims, and what its readers are told of them. */
  attachments: Attachments;
  warn: (message: string) => void;
  /** What a runtime is called in a sentence (a failed reply names it), as the machine it runs on says of it. */
  label: (runtimeId: string, machineId?: string | null) => string;
  /** The machine an agent runs on, as a failed reply's sentence names it when it is not this one (`sessions/failure.ts`). */
  elsewhere?: ((machineId?: string | null) => string | null) | undefined;
  /** The conversations whose lists or timelines moved. */
  changed: (conversationIds: readonly string[]) => void;
  /** How long a closing host waits for the replies it stopped to end. */
  stopGraceMs?: number;
  now?: () => number;
  /**
   * The machines: this one, and how an SSH one stands. A message for a conversation on an SSH
   * host wakes agents there, so it is refused (`machine_offline`) while the host is not linked,
   * before it is written.
   */
  machines?:
    | { primaryId: string; online(machineId: string): boolean }
    | undefined;
  /** A reply reached `done`: a channel sends it back to the person it answers. */
  onReply?:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  /** A reply started being written: a channel can show that, once. */
  onWorking?:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  /** A reply ended, however it ended: a channel can take a typing signal down. */
  onEnd?: ((reply: MessageRecord) => void) | undefined;
  /** The inbox moved: a direct chat is waiting on a runtime question, or no longer is. */
  onAsks?: (() => void) | undefined;
  /**
   * The user's row is written (`send`), before anything is said back to it: a chat of one is
   * named after the first thing said in it (`conversations/title.ts`). Never waited for.
   */
  onUserMessage?:
    | ((conversationId: string, messageId: string) => void)
    | undefined;
}

/** Whether a stopped reply produced no text, thinking, tool calls, or process steps. */
function isEmptyStoppedReply(row: MessageRecord): boolean {
  if (
    row.author !== "agent" ||
    row.kind !== "message" ||
    row.status !== "stopped"
  )
    return false;
  if (row.text.trim() !== "" || row.thinking.trim() !== "") return false;
  if (Array.isArray(row.data.activity) && row.data.activity.length > 0)
    return false;
  if (
    Array.isArray(row.data.process) &&
    row.data.process.some(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        (step as { type?: unknown }).type !== "steer",
    )
  )
    return false;
  return true;
}

/** Statuses a reply has left for good. */
const ENDED: ReadonlySet<MessageStatus> = new Set([
  "done",
  "failed",
  "stopped",
]);

export class Engine {
  readonly #taskMessages: EngineDeps["taskMessages"];
  readonly #store: Store;
  readonly #conversations: Conversations;
  readonly queue: ConversationQueue;
  readonly #timeline: Timeline;
  readonly #agents: Agents;
  readonly #projects: Projects;
  readonly #sessions: Sessions;
  readonly #attachments: Attachments;
  readonly #warn: (message: string) => void;
  readonly #label: (runtimeId: string, machineId?: string | null) => string;
  readonly #elsewhere: (machineId?: string | null) => string | null;
  readonly #changed: (conversationIds: readonly string[]) => void;
  readonly #stopGraceMs: number;
  readonly #machines:
    | { primaryId: string; online(machineId: string): boolean }
    | undefined;
  /** Whether a member's files are on this host, and what its runtime makes of them (`agent-files.ts`). */
  readonly #files: AgentFiles;
  readonly #onReply:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  readonly #onWorking:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  readonly #onEnd: ((reply: MessageRecord) => void) | undefined;
  /** The lanes: what each (conversation, agent) still has to run, in order. */
  readonly #chains = new Map<string, Promise<void>>();
  /** The reply each lane has under way. */
  readonly #running = new Map<string, Running>();
  readonly #onAsks: (() => void) | undefined;
  readonly #onUserMessage:
    | ((conversationId: string, messageId: string) => void)
    | undefined;
  /** A direct chat's runtime question, by the reply that was running when it was asked. */
  readonly #asks = new Map<
    string,
    { view: InteractionView; ask: ChatAsk; createdAt: number }
  >();
  #closing = false;

  constructor(deps: EngineDeps) {
    this.#taskMessages = deps.taskMessages;
    this.#store = deps.store;
    this.queue = new ConversationQueue(deps.store);
    this.#conversations = new Conversations(deps.store, deps);
    this.#timeline = new Timeline(deps.store, deps);
    this.#agents = deps.agents;
    this.#projects = deps.projects;
    this.#sessions = deps.sessions;
    this.#attachments = deps.attachments;
    this.#warn = deps.warn;
    this.#label = deps.label;
    this.#elsewhere = deps.elsewhere ?? (() => null);
    this.#changed = deps.changed;
    this.#stopGraceMs = deps.stopGraceMs ?? 8_000;
    this.#machines = deps.machines;
    this.#files = new AgentFiles({
      primary: () => deps.machines?.primaryId,
      takesImages: (runtimeId, machineId) =>
        deps.sessions.takesImages(runtimeId, machineId),
    });
    this.#onReply = deps.onReply;
    this.#onWorking = deps.onWorking;
    this.#onEnd = deps.onEnd;
    this.#onAsks = deps.onAsks;
    this.#onUserMessage = deps.onUserMessage;
  }

  get conversations(): Conversations {
    return this.#conversations;
  }

  get timeline(): Timeline {
    return this.#timeline;
  }

  /* ---------------------------------------------------------------- send */

  /**
   * A conversation in a project on an SSH host wakes agents there: while the host is not linked,
   * nothing can be asked of it, and the message is not written (`machine_offline`). Asked before
   * anything is written or changed on the conversation, its two ways of waking agents being a
   * message and a rewind.
   */
  #wakeThere(conversation: ConversationRecord): void {
    const machines = this.#machines;
    if (machines === undefined) return;
    const project = this.#projects.get(conversation.projectId);
    if (project === undefined) return;
    if (project.machineId === machines.primaryId) return;
    if (!machines.online(project.machineId)) throw offline(project.machineId);
  }

  /**
   * The user says something. The row is written and the wakes are queued before this returns; the
   * runs happen after it. A `steer` joins an agent that is already answering instead of starting a
   * second reply, and a retry with the same `clientId` is the same message.
   */
  async send(input: SendInput): Promise<SendResult> {
    const conversation = this.#conversations.require(input.conversationId);
    const files = input.attachments ?? [];
    // Absent and blank are the same complaint: there is nothing to say. Files alone are something
    // to say, though: a screenshot with no words is a message.
    const text = (input.text ?? "").trim();
    if (text === "" && files.length === 0)
      throw new Refusal("empty", "there is nothing in the message to send");
    this.#wakeThere(conversation);
    if (input.clientId !== undefined) {
      if (input.clientId === "" || input.clientId.length > 128)
        throw new Refusal(
          "bad_client_id",
          "clientId must be 1 to 128 characters",
        );
      const earlier = this.#timeline.get(input.clientId);
      if (earlier !== undefined) {
        if (
          earlier.conversationId !== conversation.id ||
          earlier.author !== "user"
        )
          throw new Refusal(
            "client_id_taken",
            `clientId ${input.clientId} is taken`,
          );
        return this.#sent(earlier);
      }
    }
    const blocks = input.blocks ?? [];
    if (
      !blocks.every(
        (pair) =>
          pair.length === 2 && pair.every((n) => Number.isInteger(n) && n >= 0),
      )
    )
      throw new Refusal(
        "bad_blocks",
        "blocks are [start, end) pairs of integers",
      );

    const id = input.clientId ?? newId();
    const { taskId, stewardId } = conversation;
    const scheduler = taskId ? this.#taskMessages : undefined;
    if (
      taskId &&
      (!scheduler || input.mentions?.some((id) => id !== stewardId))
    )
      throw new Refusal(
        "task_executor_only",
        "Only the task executor can answer here.",
      );

    // Inline steering may name the executor. It never invites another member.
    const routing = routeMessage(conversation.kind, {
      members: this.#conversations
        .participants(conversation.id)
        .map((one) => one.agentId),
      mentions: taskId ? [] : (input.mentions ?? []),
      steward: stewardId,
    });
    // Runtime commands run in their own turn. An execution chat must complete
    // its scheduled run and report through MCP instead.
    const command =
      !taskId &&
      files.length === 0 &&
      this.#conversations.directChat(conversation.id)
        ? runtimeSlash(text)
        : undefined;
    const planned = routing.targets.map((agentId) => ({
      agentId,
      join:
        command === undefined && input.mode !== "queue"
          ? this.#joinable(conversation.id, agentId)
          : undefined,
    }));
    const write = () => {
      const carried = this.#attachments.claim(
        attachmentOwner(conversation),
        files,
      );
      return this.#timeline.append({
        id,
        conversationId: conversation.id,
        kind: "message",
        author: "user",
        text,
        mentions: routing.named,
        // A user's message is the root of whatever branch of replies it starts.
        rootMessageId: id,
        data: {
          // The agents it woke, and the ones whose turn it joined: what a briefing says a row was for.
          woke: planned
            .filter((target) => !target.join)
            .map((target) => target.agentId),
          joined: planned
            .filter((target) => target.join)
            .map((target) => target.agentId),
          // The files it carries, as the page draws them and as its readers are told.
          ...(carried.length === 0 ? {} : { attachments: carried }),
          // Where the sender's folded pastes sit in `text`, kept as sent and never read.
          ...(blocks.length === 0 ? {} : { blocks }),
          ...(conversation.taskId && input.clientId ? { clientId: id } : {}),
          ...(conversation.taskId && input.mode === "queue"
            ? { delivery: "queue" }
            : {}),
          // Who on a chat platform wrote it, so the reply can be sent back there.
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        },
      });
    };
    const replies: MessageRecord[] = [];
    // The board records a reference in the same transaction. Its run_queued
    // event reserves the reply once the scheduler has assigned a run ID.
    const direct = !taskId && this.#conversations.directChat(conversation.id);
    const reserve = (
      row: MessageRecord,
      agentId: string,
      queued = input.mode === "queue",
    ) => {
      const reply = this.#timeline.reply(conversation.id, agentId, row);
      if (direct && queued) this.queue.add(row, reply);
      replies.push(reply);
    };
    const message =
      taskId && scheduler
        ? scheduler.record(taskId, () => {
            const row = write();
            if (!planned.some((target) => target.join)) this.queue.add(row);
            return row;
          })
        : this.#store.transaction(() => {
            const row = write();
            for (const target of planned)
              if (!target.join) reserve(row, target.agentId);
            return row;
          });

    const joined: string[] = [];
    for (const { agentId, join: running } of planned) {
      if (!running) continue;
      if (await this.trySteer(running, message, agentId)) {
        joined.push(agentId);
        continue;
      }
    }
    if (joined.length !== planned.filter((target) => target.join).length)
      this.#store.transaction(() => {
        this.#timeline.setData(message.id, {
          ...message.data,
          woke: planned
            .filter((target) => !joined.includes(target.agentId))
            .map((target) => target.agentId),
          joined,
        });
        if (scheduler) this.queue.add(message);
        else
          for (const { agentId, join } of planned)
            if (join && !joined.includes(agentId))
              reserve(message, agentId, true);
      });
    if (scheduler && !joined.length) scheduler.pump();
    const queueText = command ?? message.text;
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const held =
        input.mode === "queue" &&
        (await this.#enqueueReply(conversation, reply, queueText));
      if (held) this.#scheduleHeld(conversation.id, agentId, reply.id);
      else this.#schedule(conversation.id, agentId, reply.id);
    }
    this.#changed([conversation.id]);
    // After the row is written, whichever way the words came (a client's call, or a chat
    // platform's): a chat of one is named after the first thing said in it. Never waited for.
    if (!taskId) this.#onUserMessage?.(conversation.id, message.id);
    return this.#sent(this.#timeline.get(message.id) ?? message);
  }

  /** What a send did, read back from the rows it wrote: a retried send answers the same. */
  #sent(message: MessageRecord): SendResult {
    const replies = this.#timeline.repliesTo(message.id);
    const joined = Array.isArray(message.data.joined)
      ? (message.data.joined as string[])
      : [];
    return {
      message,
      replies,
      joined,
      // A task can be waiting for an earlier run to finish before it
      // reserves its reply. Its executor was already selected at send time.
      nobody:
        replies.length === 0 &&
        joined.length === 0 &&
        !(Array.isArray(message.data.woke) && message.data.woke.length),
    };
  }

  /** A submitted report closes the turn to new input, even while the
   * runtime is finishing its last output. */
  #joinable(conversationId: string, agentId: string): Running | undefined {
    const running = this.#running.get(laneKey(conversationId, agentId));
    if (!running) return;
    const reply = this.#timeline.get(running.replyId);
    if (reply && reply.status !== "stopping" && !reply.data.taskReport)
      return running;
  }

  /** Recover only explicit single-agent queue entries. A group or a reply
   * already handed to a runtime retains the normal interruption semantics. */
  recover() {
    const touched = this.#timeline.failInterrupted(RESTART_TEXT);
    if (touched.length) this.#changed(touched);
    for (const row of this.queue.replies())
      this.#schedule(row.conversation_id, row.agent_id, row.id);
  }

  /** Recheck the same turn after loading files. A report, stop, or new
   * turn during upload sends the input back to the caller for queueing. */
  async trySteer(
    running: Running,
    input: MessageRecord | { text: string },
    agentId: string,
  ) {
    try {
      if (!("conversationId" in input)) return await running.steer(input.text);
      const conversation = this.#conversations.require(input.conversationId);
      const prepared = await this.messageFor(conversation, agentId, input);
      if (
        running !== this.#joinable(conversation.id, agentId) ||
        !(await running.steer(prepared.text, prepared.images))
      )
        return false;
      this.#conversations.setSeen(conversation.id, agentId, prepared.seen);
      return true;
    } catch (error) {
      this.#warn(
        `[conversations] could not steer ${agentId}: ${messageOf(error)}`,
      );
      return false;
    }
  }

  /** Prepare an incoming message for a live turn or its next scheduled run. */
  messageFor(
    conversation: ConversationRecord,
    agentId: string,
    message: MessageRecord,
  ) {
    const agent = this.#agents.require(agentId);
    const participant = this.#conversations.participant(
      conversation.id,
      agentId,
    );
    if (!participant) throw new Error("The agent left this conversation.");
    return this.#briefingFor(conversation, participant, message, agent, true);
  }

  /* ---------------------------------------------------------------- stop */

  /** Stop one reply, or every reply in flight in a conversation. Returns the rows as they now read. */
  stop(conversationId: string, messageId?: string): MessageView[] {
    this.#conversations.require(conversationId);
    const rows =
      messageId === undefined
        ? this.#timeline.active(conversationId)
        : [this.#timeline.get(messageId)].filter(
            (row): row is MessageRecord =>
              row !== undefined &&
              row.conversationId === conversationId &&
              IN_FLIGHT.includes(row.status),
          );
    const stopped = rows.flatMap((row) => this.#stopRow(row));
    if (stopped.length > 0) this.#changed([conversationId]);
    return stopped;
  }

  /**
   * When every reply of an agent, everywhere, has ended and its lane is empty: what a caller that
   * takes the agent away waits for, so no reply is written after it is gone.
   */
  async drained(agentId: string): Promise<void> {
    const suffix = `\u0000${agentId}`;
    for (let guard = 0; guard < 20; guard++) {
      const chains = [...this.#chains]
        .filter(([key]) => key.endsWith(suffix))
        .map(([, chain]) => chain.catch(() => undefined));
      if (chains.length === 0) return;
      await Promise.all(chains);
    }
  }

  /** Stop everything an agent has in flight, everywhere. */
  stopAgent(agentId: string): void {
    const touched = new Set<string>();
    for (const row of this.#timeline.active()) {
      if (row.agentId !== agentId || row.data.taskRunId) continue;
      if (this.#stopRow(row).length > 0) touched.add(row.conversationId);
    }
    if (touched.size > 0) this.#changed([...touched]);
  }

  /* ---------------------------------------------------------------- context */

  /**
   * Start every member's context over. After many compactions a context decays, and the way out
   * is a new session on the runtime. Refused while a reply is in flight: the run holds its
   * session. What the members are told next is only what is said after this.
   */
  async resetContext(conversationId: string): Promise<number> {
    const conversation = this.#conversations.require(conversationId);
    const lane = `${conversation.id}\u0000`;
    if (
      this.#timeline.active(conversation.id).length > 0 ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before clearing the context",
      );
    const cleared = await this.#sessions.clearConversation(conversation.id);
    this.#store.transaction(() => {
      const marker = this.#timeline.system(
        conversation.id,
        "Context cleared. New session.",
        { event: "context_cleared" },
      );
      // Advance every participant's read mark past the divider so the next fresh session starts
      // clean without replaying rows before the divider (while keeping timeline history intact).
      this.#conversations.resetSeen(conversation.id, marker.seq);
    });
    this.#changed([conversation.id]);
    return cleared.length;
  }

  /**
   * Retract a tail user message whose reply was stopped before producing any output (no text,
   * thinking, tool calls, or non-steer steps). Drops the empty stopped reply and (unless
   * `keepMessage` is set) the user message itself, unclaiming its attachments so it can be edited
   * and re-sent from the composer. Returns `{ retracted: false }` if anything produced output or
   * newer rows followed.
   */
  retract(input: {
    conversationId: string;
    messageId: string;
    keepMessage?: boolean | undefined;
  }): { retracted: boolean; message?: MessageView } {
    const conversation = this.#conversations.require(input.conversationId);
    const lane = `${conversation.id}\u0000`;
    if (
      this.#timeline.active(conversation.id).length > 0 ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      return { retracted: false };
    const message = this.#timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message" ||
      message.data.channel !== undefined
    )
      return { retracted: false };
    const tail = this.#timeline.after(conversation.id, message.seq);
    if (
      tail.length === 0 ||
      !tail.every(
        (row) => row.replyToId === message.id && isEmptyStoppedReply(row),
      )
    )
      return { retracted: false };
    this.#store.transaction(() => {
      if (input.keepMessage === true) {
        this.#timeline.deleteAfter(conversation.id, message.seq);
        this.#conversations.capSeen(conversation.id, message.seq);
        return;
      }
      const prevSeq = this.#timeline.previousSeq(conversation.id, message.seq);
      this.#timeline.deleteAfter(conversation.id, prevSeq);
      this.#conversations.capSeen(conversation.id, prevSeq);
      this.#attachments.unclaim(
        { kind: "conversation", id: conversation.id },
        filesOfRow(message).map((file) => file.id),
      );
    });
    this.#changed([conversation.id]);
    return input.keepMessage === true
      ? { retracted: true }
      : { retracted: true, message };
  }

  /** Retry by reply ID. A repeated request for that failure must never
   * start another turn, even when its replacement has already finished. */
  retry(conversationId: string, replyId: string): SendResult {
    const conversation = this.#conversations.require(conversationId);
    const failed = this.#timeline.get(replyId);
    const source = failed?.replyToId && this.#timeline.get(failed.replyToId);
    if (
      conversation.kind === "captain" ||
      conversation.archived ||
      !failed ||
      failed.conversationId !== conversationId ||
      failed.status !== "failed" ||
      failed.author !== "agent" ||
      !failed.agentId ||
      failed.data.taskReport ||
      failed.data.event === "task_result" ||
      !source ||
      source.conversationId !== conversationId ||
      source.kind !== "message" ||
      source.author !== "user" ||
      source.seq >= failed.seq ||
      !this.#conversations.directChat(conversationId) ||
      !this.#conversations.participant(conversationId, failed.agentId)
    )
      throw new Refusal("unknown_message", "This reply cannot be retried.");
    if (
      this.#timeline
        .repliesTo(source.id)
        .some((reply) => reply.seq > failed.seq)
    )
      return this.#sent(source);
    if (
      conversation.lastSeq !== failed.seq ||
      this.#timeline.active(conversationId).length
    )
      throw new Refusal("busy", "Only the latest failed reply can be retried.");
    this.#wakeThere(conversation);
    if (conversation.taskId) {
      if (!this.#taskMessages || typeof failed.data.taskRunId !== "string")
        throw new Refusal("task_unavailable", "The task is unavailable.");
      const ids = failed.data.inputIds;
      const inputs =
        Array.isArray(ids) && ids.length
          ? ids.map((id) => {
              const row = typeof id === "string" && this.#timeline.get(id);
              if (
                !row ||
                row.conversationId !== conversationId ||
                row.kind !== "message"
              )
                throw new Refusal(
                  "unknown_message",
                  "An input of this turn is missing.",
                );
              return row;
            })
          : [source];
      this.#taskMessages.retry(conversation.taskId, inputs);
    } else {
      const agentId = failed.agentId;
      const reply = this.#store.transaction(() => {
        const row = this.#timeline.reply(conversationId, agentId, source);
        this.queue.add(source, row);
        return row;
      });
      this.#schedule(conversationId, agentId, reply.id);
    }
    this.#changed([conversationId]);
    return this.#sent(source);
  }

  /**
   * Edit a user message and re-run from there: stop what is in flight, drop every row after it,
   * clear each member's session, and queue new replies to the (possibly edited) prompt. The kept
   * rows before it are told again via briefing in the fresh sessions.
   */
  async rewind(input: {
    conversationId: string;
    messageId: string;
    text?: string | undefined;
  }): Promise<SendResult> {
    const conversation = this.#conversations.require(input.conversationId);
    const message = this.#timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message"
    )
      throw new Refusal(
        "unknown_message",
        `no user message is ${input.messageId}`,
      );

    this.#wakeThere(conversation);

    const text = (input.text ?? message.text).trim();
    const carried = filesOfRow(message);
    if (text === "" && carried.length === 0)
      throw new Refusal("empty", "there is nothing in the message to send");

    // Stop what is still running, then wait for its lanes so the rows can be deleted.
    this.stop(conversation.id);
    const lane = `${conversation.id}\u0000`;
    await settlesWithin(
      Promise.all(
        [...this.#chains]
          .filter(([key]) => key.startsWith(lane))
          .map(([, chain]) => chain.catch(() => undefined)),
      ),
      this.#stopGraceMs,
    );
    if (
      this.#timeline.active(conversation.id).length > 0 ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before rewinding",
      );

    const replies: MessageRecord[] = [];
    this.#store.transaction(() => {
      this.#timeline.deleteAfter(conversation.id, message.seq);
      if (text !== message.text) this.#timeline.setText(message.id, text);
      const members = this.#conversations
        .participants(conversation.id)
        .map((one) => one.agentId);
      // The old row's mentions named the previous wording. A new wording names who it names.
      const mentions =
        text === message.text
          ? message.mentions
          : mentionedMembers(
              text,
              members.map((id) => ({
                id,
                name: this.#agents.get(id)?.name ?? id,
              })),
            );
      const routing = routeMessage(conversation.kind, {
        members,
        mentions,
        steward: conversation.stewardId,
      });
      const planned = routing.targets.map((agentId) => ({ agentId }));
      const current = this.#timeline.get(message.id) ?? message;
      this.#timeline.setData(message.id, {
        ...current.data,
        woke: planned.map((target) => target.agentId),
        joined: [],
      });
      this.#timeline.setMentions(message.id, routing.named);
      for (const target of planned)
        replies.push(
          this.#timeline.reply(
            conversation.id,
            target.agentId,
            this.#timeline.get(message.id) ?? current,
          ),
        );
    });

    await this.#sessions.clearConversation(conversation.id);
    // Briefing starts from the beginning of what was kept, in the new sessions.
    this.#conversations.resetSeen(conversation.id, 0);

    for (const reply of replies)
      this.#schedule(conversation.id, reply.agentId ?? "", reply.id);
    this.#changed([conversation.id]);
    return this.#sent(this.#timeline.get(message.id) ?? message);
  }

  /** A reply stops. One waiting for its turn ends now; one running is told to stop and ends when its run does. */
  #stopRow(row: MessageRecord): MessageRecord[] {
    if (
      row.author !== "agent" ||
      row.agentId === null ||
      !IN_FLIGHT.includes(row.status)
    )
      return [];
    if (row.status === "stopping") return [row];
    const runId = row.data.taskRunId;
    const { taskId } = this.#conversations.require(row.conversationId);
    // Withdraw scheduled work and mark the run as interrupted. The same
    // running turn below handles cancellation for either kind of chat.
    if (taskId && typeof runId === "string" && this.#taskMessages)
      this.#taskMessages.stop(taskId, runId);
    else if (row.status === "queued") {
      const sessionId =
        row.agentId === null
          ? undefined
          : this.#conversations.participant(row.conversationId, row.agentId)
              ?.sessionId;
      if (sessionId != null)
        void this.#sessions.withdrawHold(sessionId, row.id);
      this.#timeline.transition(row.id, ["queued"], "stopped");
      return [this.#timeline.get(row.id) ?? row];
    }
    this.#timeline.transition(
      row.id,
      ["working", "waiting_for_input"],
      "stopping",
    );
    const running = this.#running.get(laneKey(row.conversationId, row.agentId));
    if (running !== undefined && running.replyId === row.id) running.stop();
    return [this.#timeline.get(row.id) ?? row];
  }

  /* ---------------------------------------------------------------- running */

  /**
   * Hold the user's words in the open session (`Session.queue`) so the runtime delivers them as
   * the next turn, instead of this host prompting again. False when the session is not open or
   * will not hold them: the reply is prompted when the lane is free, as before.
   */
  async #enqueueReply(
    conversation: ConversationRecord,
    reply: MessageRecord,
    text: string,
  ): Promise<boolean> {
    if (reply.agentId === null) return false;
    const participant = this.#conversations.participant(
      conversation.id,
      reply.agentId,
    );
    if (participant?.sessionId == null) return false;
    const agentId = reply.agentId;
    const agent = this.#agents.get(agentId);
    const trigger = this.#timeline.get(reply.replyToId ?? "");
    let images: InputImage[] = [];
    if (agent !== undefined && trigger !== undefined) {
      const handing = await this.#files.handedTo(agent);
      const files = filesOfRow(trigger);
      if (handing.images && files.length > 0) {
        const told = await this.#attachments.tell(
          attachmentOwner(conversation),
          files,
          handing.onThisMachine,
          { machineId: agent.machineId, images: handing.images },
        );
        images = [...told.images];
      }
    }
    if (text.trim() === "" && images.length === 0) return false;
    const direct = this.#conversations.directChat(conversation.id);
    return await this.#sessions.enqueue(
      participant.sessionId,
      text,
      reply.id,
      {
        ...(direct ? { origin: USER_ORIGIN } : {}),
        onStart: ({ runFrom, sessionId }) => {
          const row = this.#timeline.get(reply.id);
          if (row === undefined || row.status !== "queued") return;
          this.#timeline.setData(reply.id, { ...row.data, runFrom });
          this.#timeline.transition(reply.id, ["queued"], "working");
          this.#onWorking?.(
            this.#timeline.get(reply.id) ?? reply,
            conversation,
          );
          this.#running.set(
            laneKey(conversation.id, agentId),
            new Running(this.#sessions, reply.id, sessionId),
          );
          this.#changed([conversation.id]);
        },
        onAsk: (ask) => this.#asked(conversation.id, reply.id, ask),
      },
      images,
    );
  }

  /** Wait for a held input's turn, and write it on the reply. */
  #scheduleHeld(
    conversationId: string,
    agentId: string,
    replyId: string,
  ): void {
    const key = laneKey(conversationId, agentId);
    void this.#serial(conversationId, agentId, async () => {
      try {
        const sessionId = this.#conversations.participant(
          conversationId,
          agentId,
        )?.sessionId;
        if (sessionId == null) return;
        const outcome = await this.#sessions.waitHold(sessionId, replyId);
        const row = this.#timeline.get(replyId);
        if (row === undefined || ENDED.has(row.status) || outcome === undefined)
          return;
        if (this.#closing && this.queue.pending(replyId)) return;
        if (outcome.end.status === "aborted" && outcome.rows.length === 0) {
          this.#timeline.transition(replyId, ["queued", "working"], "stopped");
          return;
        }
        const agent = this.#agents.get(agentId);
        const conversation = this.#conversations.get(conversationId);
        if (agent === undefined || conversation === undefined) return;
        this.#settle(row, outcome, agent, conversation);
      } catch (error) {
        this.#warn(
          `[conversations] a queued turn could not be kept: ${messageOf(error)}`,
        );
      } finally {
        const running = this.#running.get(key);
        if (running?.replyId === replyId) {
          this.#running.delete(key);
          await running.finish();
        }
        this.#changed([conversationId]);
      }
    });
  }

  /**
   * Take back a message the runtime is still holding for a later turn. False once that turn has
   * started, or the message is not the tail.
   */
  async recall(conversationId: string, messageId: string): Promise<boolean> {
    const message = this.#timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user"
    )
      return false;
    const replies = this.#timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) => reply.status !== "queued" || reply.agentId === null,
      )
    )
      return false;
    for (const reply of replies) {
      const sessionId = this.#conversations.participant(
        conversationId,
        reply.agentId ?? "",
      )?.sessionId;
      if (sessionId == null) return false;
      if (!(await this.#sessions.withdrawHold(sessionId, reply.id)))
        return false;
    }
    if (!this.#timeline.dropTail(messageId)) return false;
    this.#changed([conversationId]);
    return true;
  }

  /**
   * Deliver a one-seat chat's queued message now (`withdraw`, then `Session.deliver`).
   * A group has no such delivery. False when the message is not still the tail, or the
   * runtime would not take it back.
   */
  async deliverNow(
    conversationId: string,
    messageId: string,
  ): Promise<HeldLanding> {
    if (!this.#conversations.directChat(conversationId)) return "rejected";
    const message = this.#timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user" ||
      !this.#timeline.coversTail(messageId)
    )
      return "rejected";
    const replies = this.#timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) => reply.status !== "queued" || reply.agentId === null,
      )
    )
      return "rejected";
    let landed: HeldLanding = "rejected";
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const sessionId = this.#conversations.participant(
        conversationId,
        agentId,
      )?.sessionId;
      if (sessionId == null) return "rejected";
      landed = await this.#sessions.sendHeld(sessionId, reply.id);
      if (landed === "rejected") return "rejected";
      if (landed !== "steered") continue;
      const running = this.#running.get(laneKey(conversationId, agentId));
      if (running !== undefined && running.replyId !== reply.id) {
        const current = this.#timeline.get(message.id) ?? message;
        this.#timeline.setData(message.id, {
          ...current.data,
          into: running.replyId,
          joined: [agentId],
          woke: [],
        });
        this.#timeline.deleteAfter(conversationId, message.seq);
      }
    }
    this.#changed([conversationId]);
    return landed;
  }

  /** Queue a reply behind whatever its member's lane is doing. */
  #schedule(conversationId: string, agentId: string, replyId: string): void {
    void this.#serial(conversationId, agentId, () =>
      this.#execute(replyId),
    ).catch((error: unknown) =>
      this.#warn(`[conversations] a reply could not run: ${messageOf(error)}`),
    );
  }

  /** Queue work behind this member's previous turn. A failure belongs to that
   * turn alone and never prevents the next one from starting. */
  #serial<T>(
    conversationId: string,
    agentId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = laneKey(conversationId, agentId);
    const next = (this.#chains.get(key) ?? Promise.resolve()).then(work);
    const drained = next.then(
      () => {},
      () => {},
    );
    this.#chains.set(key, drained);
    void drained.then(() => {
      if (this.#chains.get(key) === drained) this.#chains.delete(key);
    });
    return next;
  }

  /** Take a member out of a conversation: what it has in flight there is stopped first. */
  async part(conversationId: string, agentId: string): Promise<boolean> {
    await this.#halt(conversationId, agentId);
    return this.#conversations.remove(conversationId, agentId);
  }

  /**
   * Name the steward. A chat of several picks one of its members, or none at all: only the seat
   * changes hands, and the members go on as they are. A bot's seat is one agent, so naming
   * someone else stops what the agent in it is saying and puts the new one in that seat; its seat
   * is never cleared, since nobody else would answer.
   */
  async appoint(
    conversationId: string,
    agentId: string | null,
  ): Promise<ConversationRecord> {
    const conversation = this.#conversations.require(conversationId);
    const project = this.#projects.require(conversation.projectId);
    // A seat of one, handed to an agent who is not in it: the bot changes agent, and the session
    // the one leaving held there goes with it.
    const replacing =
      agentId !== null &&
      this.#conversations.directChat(conversationId) &&
      this.#conversations.participant(conversationId, agentId) === undefined;
    let nextProject: ProjectRecord | undefined;
    if (replacing && agentId !== null) {
      const next = agentId;
      if (this.#agents.get(next) === undefined)
        throw new Refusal("unknown_agent", `no agent is ${next}`, {
          id: next,
        });
      // A general (`agent_home`) conversation moves with its seat to the incoming agent's own
      // `agent_home`, so switching agents never leaves someone running in another agent's folder.
      if (project.kind === "agent_home" && next !== project.ownerAgentId)
        nextProject = this.#agents.ensureHome(next);
      for (const member of this.#conversations.participants(conversationId))
        await this.#halt(conversationId, member.agentId);
    }
    this.#conversations.setSteward(conversationId, agentId, {
      agentOf: (id) => this.#agents.get(id),
      project,
      ...(nextProject === undefined ? {} : { nextProject }),
    });
    // The agent who left still holds a session. Drop it. The next wake is given every
    // message (`messageHandoff`): that session has none of them.
    if (replacing) await this.#sessions.clearConversation(conversationId);
    return this.#conversations.require(conversationId);
  }

  /** Stop an agent's reply in flight and wait until that lane has ended. */
  async #halt(conversationId: string, agentId: string): Promise<void> {
    const key = laneKey(conversationId, agentId);
    for (const row of this.#timeline.active(conversationId))
      if (row.agentId === agentId) this.#stopRow(row);
    await (this.#chains.get(key) ?? Promise.resolve());
  }

  async #execute(replyId: string): Promise<void> {
    const reply = this.#timeline.get(replyId);
    // Stopped before its turn, or gone with its conversation: nothing to run.
    if (reply === undefined || reply.status !== "queued") return;
    const { conversationId } = reply;
    const fail = (code: string, text: string): void => {
      this.#timeline.finish(replyId, {
        status: "failed",
        text,
        data: { ...reply.data, code },
      });
    };
    if (this.#closing) {
      if (this.queue.pending(replyId)) return;
      return fail("restart", RESTART_TEXT);
    }

    const conversation = this.#conversations.get(conversationId);
    const agent =
      reply.agentId === null ? undefined : this.#agents.get(reply.agentId);
    const participant =
      conversation === undefined || agent === undefined
        ? undefined
        : this.#conversations.participant(conversationId, agent.id);
    if (
      conversation === undefined ||
      agent === undefined ||
      participant === undefined
    )
      return fail("gone", "The agent is no longer part of this conversation.");
    const project = this.#projects.get(conversation.projectId);
    if (project === undefined)
      return fail("unavailable", "The conversation's project is gone.");
    const trigger = this.#timeline.get(reply.replyToId ?? "");
    if (trigger === undefined)
      return fail("gone", "The message this reply answers is gone.");

    const direct = this.#conversations.directChat(conversation.id);
    const fresh = participant.sessionId === null || participant.lastSeq === 0;
    const command =
      direct && filesOfRow(trigger).length === 0
        ? runtimeSlash(trigger.text)
        : undefined;
    // Messages go over on the new session's first turn. A slash command cannot both carry
    // that transcript and be executed, so the messages win until the session holds them.
    const transferred =
      direct && fresh
        ? await this.#transferFor(conversation, trigger, agent)
        : undefined;
    const told =
      transferred ??
      (command !== undefined
        ? {
            text: command,
            seen:
              participant.sessionId !== null && participant.lastSeq > 0
                ? trigger.seq
                : participant.lastSeq,
            images: [] as readonly InputImage[],
          }
        : await this.#briefingFor(conversation, participant, trigger, agent));
    const verbatim = transferred === undefined && command !== undefined;

    const session = this.#sessions.ensure(agent, conversation.id, project.path);
    if (participant.sessionId === null)
      this.#conversations.setSession(conversation.id, agent.id, session.id);

    // A stop may have arrived while the briefing was being prepared.
    if (!this.#timeline.transition(replyId, ["queued"], "working")) return;
    this.#conversations.setSeen(conversation.id, agent.id, told.seen);
    try {
      await this.#runTurn(
        {
          session,
          agent: this.#snapshot(agent, conversation),
          name: `${agent.name} · ${conversation.name}`,
        },
        {
          prompt: verbatim
            ? told.text
            : `${this.#projectsNote(conversation)}${told.text}`,
          images: told.images,
          go: () => this.#timeline.get(replyId)?.status === "working",
          direct,
          verbatim,
          compact: verbatim && command !== undefined && bareCompact(command),
          additionalDirectories: this.#extraDirectories(conversation),
        },
        { conversation, reply, agent },
      );
    } catch {
      // The failure is already recorded on the reply.
    }
  }

  /** A task can prepare its first brief only after the runtime has confirmed
   * whether it could keep the previous session. Reviews have no chat reply. */
  async prepareTask(input: {
    taskId: string;
    runId: string;
    agent: AgentSnapshot;
    name: string;
    conversationId: string;
    reviewing: boolean;
    onSession: TaskExecution["onSession"];
    source:
      | { cwd: string; existing: string | null }
      | { resume: string | null };
  }): Promise<TaskExecution | { gone: string }> {
    const { taskId, runId, agent, name, source, conversationId } = input;
    const work = {
      runId,
      agent,
      name,
      conversationId,
      reviewing: input.reviewing,
      onSession: input.onSession,
    };
    if ("resume" in source) {
      const session = source.resume
        ? this.#sessions.get(source.resume)
        : undefined;
      if (
        !session ||
        session.conversationId !== conversationId ||
        session.taskId !== taskId ||
        session.agentId !== agent.id
      )
        return { gone: "its session was never opened" };
      const taken = await this.#sessions.resumeTask(session, agent, runId);
      if ("gone" in taken) {
        await this.#sessions.recoverUsage(session.id, runId, agent.machineId);
        return { gone: taken.why };
      }
      return { ...work, session, live: taken.live, resumed: taken.outcome };
    }
    const record = this.#sessions.ensure(
      agent,
      conversationId,
      source.cwd,
      source.existing,
    );
    const live = await this.#sessions.open(record, agent, name, {
      hostQuestions: !input.reviewing,
    });
    work.onSession(live.record.id, live.record.cwd);
    return { ...work, live, session: live.record };
  }

  finishTaskExecution(work: TaskExecution): void {
    this.#sessions.runOver(work.session.id);
  }

  detachRemote(): void {
    this.#sessions.detachRemote();
  }

  /** Worktree and dependency gates have been satisfied. Use the same per-member
   * queue and turn as a chat, with the task's session and MCP tools. */
  async taskTurn(
    work: TaskExecution,
    prompt: string,
    images: readonly InputImage[],
    go: () => boolean,
  ) {
    const { conversationId: id, runId, agent } = work;
    const request = { prompt, images, go };
    if (work.reviewing) return this.#runTurn(work, request);
    return this.#serial(id, agent.id, async () => {
      const conversation = this.#conversations.require(id);
      const trigger = this.#timeline.lastTaskRequest(id)!;
      const reply =
        this.#timeline.active(id).find((row) => row.data.taskRunId === runId) ??
        this.#timeline.reply(id, agent.id, trigger);
      this.#timeline.setData(reply.id, {
        ...reply.data,
        taskRunId: runId,
        ...(work.inputIds?.length ? { inputIds: work.inputIds } : {}),
      });
      this.#timeline.transition(reply.id, ["queued"], "working");
      this.#conversations.setSession(id, agent.id, work.session.id);
      this.#conversations.setSeen(id, agent.id, trigger.seq);
      return this.#runTurn(work, request, { conversation, reply, agent });
    });
  }

  /** One lifecycle for an ordinary reply, an executor turn and a resumed turn. */
  async #runTurn(
    work: Execution | TaskExecution,
    input: {
      prompt: string;
      images: readonly InputImage[];
      go: () => boolean;
      direct?: boolean;
      verbatim?: boolean;
      compact?: boolean;
      additionalDirectories?: string[];
    },
    target?: {
      conversation: ConversationRecord;
      reply: MessageRecord;
      agent: AgentSnapshot;
    },
  ): Promise<RunOutcome & { failureText?: string }> {
    const { session, agent, name } = work;
    const task = "runId" in work ? work : undefined;
    const replyId = target?.reply.id ?? task?.runId;
    if (!replyId) throw new Error("Missing turn identity");
    const running = new Running(this.#sessions, replyId, session.id);
    work.active = running;
    const key = target && laneKey(target.conversation.id, agent.id);
    if (target && key) {
      this.#running.set(key, running);
      this.#changed([target.conversation.id]);
      if (!task)
        this.#onWorking?.(
          this.#timeline.get(running.replyId) ?? target.reply,
          target.conversation,
        );
    }
    try {
      const hooks = {
        go: input.go,
        onStart: ({
          sessionId,
          runFrom,
        }: {
          sessionId: string;
          runFrom: number;
        }) => {
          running.sessionId = sessionId;
          if (task) {
            task.onInputStarted?.();
            task.onInputStarted = undefined;
            // A runtime can disappear between turns. Follow a reopened or
            // replacement session for cancellation, SSH recovery and usage.
            const opened = this.#sessions.live(sessionId);
            if (opened) {
              task.live = opened;
              if (task.session.id !== sessionId) {
                task.session = opened.record;
                task.onSession(sessionId, opened.record.cwd);
              }
            }
          }
          if (!target) return;
          const row = this.#timeline.get(running.replyId);
          if (!row) return;
          this.#conversations.setSession(
            row.conversationId,
            agent.id,
            sessionId,
          );
          this.#timeline.setData(row.id, { ...row.data, runFrom });
          this.#changed([row.conversationId]);
        },
        images: input.images,
        hostQuestions: task ? !task.reviewing : !!input.direct,
        ...(target
          ? {
              onAsk: (ask: ChatAsk | null) =>
                this.#asked(target.conversation.id, running.replyId, ask),
            }
          : {}),
        ...(task
          ? { taskRunId: task.runId }
          : {
              verbatim: !!input.verbatim,
              ...(input.direct ? { origin: USER_ORIGIN } : {}),
              additionalDirectories: input.additionalDirectories ?? [],
            }),
      };
      let outcome: RunOutcome;
      if (task && task.resumed !== undefined) {
        const resumed = task.resumed;
        if (resumed && !input.go()) running.stop();
        task.resumed = undefined;
        outcome = resumed
          ? await resumed
          : { end: { status: "completed" }, rows: [] };
        // The remote stream starts at the last persisted event. Rebuild the
        // entire reply, including steps written before the host restarted.
        const from = target?.reply.data.runFrom;
        if (typeof from === "number")
          outcome = {
            ...outcome,
            rows: this.#sessions.turnRows(session.id, from),
          };
      } else {
        const result = await (input.compact
          ? this.#sessions.compact(session, agent, input.prompt, name, hooks)
          : this.#sessions.run(session, agent, input.prompt, name, hooks));
        work.session = result.record;
        outcome = result;
      }
      if (task?.live.detached && outcome.end.status === "aborted")
        return outcome;
      const failure =
        outcome.end.status === "failed"
          ? this.#failure(outcome.end, agent)
          : undefined;
      if (target)
        this.#settle(
          target.reply,
          outcome,
          target.agent,
          target.conversation,
          failure,
        );
      return failure ? { ...outcome, failureText: failure.text } : outcome;
    } catch (error) {
      if (target) this.#failed(target.reply, error);
      throw error;
    } finally {
      work.active = undefined;
      if (key && this.#running.get(key) === running) this.#running.delete(key);
      await running.finish();
      if (target) this.#changed([target.conversation.id]);
    }
  }

  /** Native questions waiting in a direct or task chat, alongside durable task questions. */
  pendingAsks(): InteractionView[] {
    return [...this.#asks.values()].map((one) => one.view);
  }

  /**
   * Answer one of those, when `id` is one. Undefined when the id is a task's question instead.
   * The runtime is told with `Session.answerQuestion`, and the turn goes on.
   */
  async answerListed(
    id: string,
    response: InboxResponse,
  ): Promise<{ interaction: InteractionView; answered: boolean } | undefined> {
    const held = [...this.#asks.entries()].find(
      ([, one]) => one.view.id === id,
    );
    if (held === undefined) return undefined;
    const [messageId, one] = held;
    const row = this.#timeline.get(messageId);
    const answered = await this.#answer(
      row?.conversationId ?? one.view.conversationId ?? "",
      messageId,
      inboxAnswer(one.ask, response),
    );
    return {
      interaction: {
        ...one.view,
        status: answered
          ? response.kind === "none"
            ? "canceled"
            : "answered"
          : one.view.status,
        answer: answered ? response : null,
        revision: one.view.revision + 1,
        updatedAt: Date.now(),
      },
      answered,
    };
  }

  /** Answer the question on a reply. False when that question is no longer waiting. */
  async answerAsk(input: {
    conversationId: string;
    messageId: string;
    requestId: string;
    answer: ChatAnswer;
  }): Promise<{ answered: boolean }> {
    const held = this.#asks.get(input.messageId);
    const row = this.#timeline.get(input.messageId);
    if (
      held === undefined ||
      held.ask.requestId !== input.requestId ||
      row?.conversationId !== input.conversationId
    )
      return { answered: false };
    return {
      answered: await this.#answer(
        input.conversationId,
        input.messageId,
        runtimeAnswer(held.ask, input.answer),
      ),
    };
  }

  /** The runtime asked something during this reply, or took the question back. */
  #asked(conversationId: string, replyId: string, ask: ChatAsk | null): void {
    if (ask === null) {
      this.#clearWaiting(replyId);
      return;
    }
    const row = this.#timeline.get(replyId);
    if (row === undefined || ENDED.has(row.status)) return;
    const previous = this.#asks.get(replyId);
    const createdAt =
      previous?.ask.requestId === ask.requestId
        ? previous.createdAt
        : Date.now();
    const revision = (previous?.view.revision ?? 0) + 1;
    const sessionId =
      row.agentId === null
        ? ""
        : (this.#running.get(laneKey(conversationId, row.agentId))?.sessionId ??
          "");
    this.#timeline.setData(replyId, { ...row.data, ask });
    if (row.status === "working")
      this.#timeline.transition(replyId, ["working"], "waiting_for_input");
    this.#asks.set(replyId, {
      ask,
      createdAt,
      view: askView(
        replyId,
        conversationId,
        row.agentId,
        sessionId,
        ask,
        createdAt,
        revision,
      ),
    });
    this.#changed([conversationId]);
    this.#onAsks?.();
  }

  /** Give the runtime the person's answer. False when nothing is waiting on it any more. */
  async #answer(
    conversationId: string,
    messageId: string,
    answer: UserQuestionAnswer,
  ): Promise<boolean> {
    const row = this.#timeline.get(messageId);
    const held = this.#asks.get(messageId);
    if (
      row === undefined ||
      held === undefined ||
      row.conversationId !== conversationId ||
      row.status !== "waiting_for_input"
    )
      return false;
    const sessionId =
      row.agentId === null
        ? undefined
        : this.#running.get(laneKey(row.conversationId, row.agentId))
            ?.sessionId;
    const outcome =
      sessionId === undefined
        ? null
        : await this.#sessions.answerQuestion(
            sessionId,
            held.ask.requestId,
            answer,
          );
    if (outcome === null)
      throw new Refusal("unavailable", "the session cannot take an answer now");
    if (outcome.kind === "rejected") {
      if (
        outcome.code === "already_resolved" ||
        outcome.code === "unknown_request"
      ) {
        this.#clearWaiting(messageId);
        return false;
      }
      throw new Refusal(outcome.code, outcome.reason);
    }
    this.#clearWaiting(messageId);
    return true;
  }

  /** The question is over: the reply goes back to working, and the inbox drops it. */
  #clearWaiting(messageId: string): void {
    const row = this.#timeline.get(messageId);
    const had = this.#asks.delete(messageId);
    if (row !== undefined && row.data.ask !== undefined) {
      const data = { ...row.data };
      delete data.ask;
      this.#timeline.setData(messageId, data);
    }
    if (row?.status === "waiting_for_input")
      this.#timeline.transition(messageId, ["waiting_for_input"], "working");
    if (row !== undefined && (had || row.data.ask !== undefined))
      this.#changed([row.conversationId]);
    if (had) this.#onAsks?.();
  }

  /** The turn ended with a question still up: the inbox drops it. The row's own write drops `ask`. */
  #dropAsk(messageId: string): void {
    if (!this.#asks.delete(messageId)) return;
    this.#onAsks?.();
  }

  /**
   * What a member is told before its briefing when the group works in several projects: which they
   * are, where each is, and that its own session starts in the first. One project says nothing: its
   * session already starts there, and its briefing names no projects.
   */
  /** Projects after the first, as directories the runtime may also open. */
  #extraDirectories(conversation: ConversationRecord): string[] {
    return conversation.projectIds.slice(1).flatMap((id) => {
      const project = this.#projects.get(id);
      return project === undefined ? [] : [project.path];
    });
  }

  #projectsNote(conversation: ConversationRecord): string {
    const projects = conversation.projectIds
      .map((id) => this.#projects.get(id))
      .filter((project) => project !== undefined);
    if (projects.length < 2) return "";
    const lines = projects.map(
      (project) =>
        `- ${project.name === "" ? basename(project.path) : project.name} — ${project.path}`,
    );
    return `[projects in this conversation: ${projects.length}. Your session starts in the first; the others are reached by their paths.]\n${lines.join("\n")}\n\n`;
  }

  #failure(end: Parameters<typeof explain>[0], agent: AgentSnapshot) {
    const said = explain(
      end,
      this.#label(agent.runtime, agent.machineId),
      this.#elsewhere(agent.machineId),
    );
    this.#warn(
      `[conversations] ${agent.name} on ${agent.runtime} failed: ${said.detail}`,
    );
    return said;
  }

  /** The turn ended: the reply's row gets its words, and what it keeps of the run. */
  #settle(
    reply: MessageRecord,
    outcome: RunOutcome,
    agent: AgentSnapshot,
    conversation: ConversationRecord,
    failure?: ReturnType<typeof explain>,
  ): void {
    const current = this.#timeline.get(reply.id);
    this.#dropAsk(reply.id);
    // Ended by something else on the way (the host closing): what the run says then is nobody's.
    if (current === undefined || ENDED.has(current.status)) return;
    const base = { ...current.data };
    delete base.ask;
    // What the run did with tools, and the order of its steps, stay on the row, so the page draws
    // it after the run as it did during it.
    const kept = replyOf(outcome.rows);
    const reported = current.data.taskReport === true;
    // The executor may add a closing sentence after finish_task. Keep it
    // in the process along with the calls, never as another chat answer.
    if (reported && kept.text && kept.text !== current.text)
      kept.process.push({ type: "text", text: kept.text });
    const activity = {
      ...(kept.activity.length === 0 ? {} : { activity: kept.activity }),
      ...(kept.process.length === 0 ? {} : { process: kept.process }),
    };
    if (reported) {
      this.#timeline.finish(reply.id, {
        status: "done",
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
    } else if (this.#closing && outcome.end.status === "aborted") {
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: kept.text || RESTART_TEXT,
        thinking: kept.thinking,
        data: { ...base, ...activity, code: "restart" },
      });
    } else if (outcome.end.status === "failed") {
      // The row says why in a sentence a person reads; what the runtime said itself goes to
      // the log and the row's data (`sessions/failure.ts`).
      const said = failure ?? this.#failure(outcome.end, agent);
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: said.text,
        thinking: kept.thinking,
        data: {
          ...base,
          ...activity,
          code: "run_failed",
          error: said.detail,
        },
      });
    } else {
      this.#timeline.finish(reply.id, {
        status: outcome.end.status === "aborted" ? "stopped" : "done",
        text: kept.text,
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
      if (!conversation.taskId && outcome.end.status === "completed") {
        const finished = this.#timeline.get(reply.id) ?? reply;
        this.#wake(finished, agent, conversation);
        this.#onReply?.(finished, conversation);
      }
    }
    this.#ended(reply.id);
  }

  /** The run could not be made at all: the runtime is not there, or would not open the conversation. */
  #failed(reply: MessageRecord, error: unknown): void {
    const current = this.#timeline.get(reply.id);
    this.#dropAsk(reply.id);
    if (current === undefined || ENDED.has(current.status)) return;
    const base = { ...current.data };
    delete base.ask;
    const said = messageOf(error);
    if (current.data.taskReport === true)
      this.#timeline.finish(reply.id, { status: "done" });
    else if (error instanceof Unavailable)
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: said,
        data: { ...base, code: "unavailable" },
      });
    else {
      this.#warn(`[conversations] a reply could not start: ${said}`);
      // The same rule as a run that failed (`sessions/failure.ts`): a sentence on the row, the
      // host's own words in the log and the row's data.
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: "The reply could not be started. Retry, and if it repeats, look at the host's log.",
        data: { ...base, code: "run_failed", error: said },
      });
    }
    this.#ended(reply.id);
  }

  /** The row has reached an end. A channel takes down whatever it showed while the reply was written. */
  #ended(id: string): void {
    const finished = this.#timeline.get(id);
    if (finished !== undefined && ENDED.has(finished.status))
      this.#onEnd?.(finished);
  }

  /** A reply that names other members wakes them, under the wake budget of the message it descends from. */
  #wake(
    reply: MessageRecord,
    self: AgentSnapshot,
    conversation: ConversationRecord,
  ): void {
    if (reply.status !== "done" || reply.rootMessageId === null) return;
    const members = this.#conversations
      .participants(conversation.id)
      .flatMap((member) => {
        const agent = this.#agents.get(member.agentId);
        return agent === undefined ? [] : [{ id: agent.id, name: agent.name }];
      });
    const named = namedIn(reply.text, members, self.id);
    if (named.length === 0) return;
    const root = reply.rootMessageId;
    let verdict: BudgetVerdict = "capped";
    const woken: MessageRecord[] = [];
    this.#store.transaction(() => {
      verdict = judgeMention(
        this.#timeline.countWakes(conversation.id, root) + 1,
      );
      if (verdict === "capped") return;
      // Who it woke, for the next briefing ("to Alice; Alice replied").
      this.#timeline.setMentions(reply.id, named);
      this.#timeline.setData(reply.id, { ...reply.data, woke: named });
      for (const id of named)
        woken.push(
          this.#timeline.append({
            conversationId: conversation.id,
            kind: "message",
            author: "agent",
            agentId: id,
            status: "queued",
            rootMessageId: root,
            replyToId: reply.id,
            data: { wokeBy: "mention" },
          }),
        );
      if (verdict === "wake_last")
        this.#timeline.system(
          conversation.id,
          `This thread has used its ${WAKE_BUDGET} wake-ups; later mentions stay in the conversation but wake nobody until the user writes again.`,
          { event: "wake_budget", budget: WAKE_BUDGET },
        );
    });
    for (const row of woken)
      this.#schedule(conversation.id, row.agentId ?? "", row.id);
  }

  /* ---------------------------------------------------------------- what an agent is told */

  async #filesFor(
    conversation: ConversationRecord,
    shown: readonly MessageRecord[],
    me: AgentSnapshot,
  ) {
    const handed = new Map<
      string,
      { lines: readonly string[]; images: readonly InputImage[] }
    >();
    let handing;
    for (const row of shown) {
      const files = filesOfRow(row);
      if (files.length === 0) continue;
      handing ??= await this.#files.handedTo(me);
      handed.set(
        row.id,
        await this.#attachments.tell(
          attachmentOwner(conversation),
          files,
          handing.onThisMachine,
          { machineId: me.machineId, images: handing.images },
        ),
      );
    }
    return handed;
  }

  /**
   * Every message, for a direct chat whose session is new and the conversation is not. Undefined
   * when there is nothing before the message that woke it.
   */
  async #transferFor(
    conversation: ConversationRecord,
    trigger: MessageRecord,
    me: AgentSnapshot,
  ): Promise<(Briefing & { images: readonly InputImage[] }) | undefined> {
    // The reserved reply and later queued messages are not prior history.
    const history = this.#timeline
      .after(conversation.id, 0)
      .filter((row) => row.seq < trigger.seq);
    if (!history.length) return undefined;
    const shown = [...history, trigger];
    const handed = await this.#filesFor(conversation, shown, me);
    const transferred = messageHandoff({
      meName: me.name,
      rows: shown,
      trigger,
      nameOf: (message) => this.#nameOf(message),
      filesOf: (message) => handed.get(message.id)?.lines ?? [],
    });
    if (transferred === undefined) return undefined;
    return {
      ...transferred,
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  /**
   * What the agent is told for this wake, and how far that brings it: the rows it has not seen,
   * and then the row that woke it.
   */
  async #briefingFor(
    conversation: ConversationRecord,
    participant: {
      agentId: string;
      lastSeq: number;
      sessionId: string | null;
    },
    trigger: MessageRecord,
    me: AgentSnapshot,
    joining = false,
  ): Promise<Briefing & { images: readonly InputImage[] }> {
    // The task scheduler delivers each pending message explicitly. Replaying
    // unseen rows here would leak queued messages into an earlier steer.
    const rows = conversation.taskId
      ? [trigger]
      : this.#timeline.after(conversation.id, participant.lastSeq);
    const shown = rows.some((row) => row.id === trigger.id)
      ? rows
      : [...rows, trigger];
    const handed = await this.#filesFor(conversation, shown, me);
    return {
      ...briefing({
        conversation: conversation.name,
        me: me.id,
        lastSeq: participant.lastSeq,
        rows,
        trigger,
        nameOf: (message) => this.#nameOf(message),
        agentName: (agentId) =>
          this.#agents.get(agentId)?.name ?? "another agent",
        // Its own machine's paths, or the ones pushed onto another (`Attachments.tell`).
        filesOf: (message) => handed.get(message.id)?.lines ?? [],
        // A member holding no session is about to open one; one whose mark is back at the start
        // had its side rebuilt (`retireAgent`, `#replace`, a clearing, a rewind). Either way the
        // session that answers has none of the conversation in it, so it is told all of it again.
        // A steer (`joining`) lands in a live turn and never carries the fresh-session preamble.
        freshSession:
          !joining &&
          (participant.sessionId === null || participant.lastSeq === 0),
      }),
      // The images of the message that woke it: they go with this turn's first prompt.
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  #nameOf(message: MessageView): string {
    if (message.author === "user") return "the user";
    if (message.author === "system") return "system";
    return this.#agents.get(message.agentId ?? "")?.name ?? "another agent";
  }

  /** The agent as its session is opened for it: its standing instructions with who it is here in front. */
  #snapshot(
    agent: AgentSnapshot,
    conversation: ConversationRecord,
  ): AgentSnapshot {
    const others = this.#conversations
      .participants(conversation.id)
      .filter((member) => member.agentId !== agent.id);
    const header = [
      `In this conversation you are ${agent.name}. The user, and the other members, address you by that name.`,
    ];
    if (others.length > 0) {
      const first = this.#agents.get(others[0]?.agentId ?? "")?.name ?? "Name";
      header.push(
        `To bring a member in, start a line of your reply with @ and their name (as in "@${first}: ..."): they are woken, read your reply, and answer here.`,
      );
    }
    const instructions = agent.instructions.trim();
    return {
      ...agent,
      instructions: [header.join("\n"), instructions]
        .filter((part) => part !== "")
        .join("\n\n"),
    };
  }

  /* ---------------------------------------------------------------- closing */

  /**
   * The host is going away. Every reply in flight is stopped and, if it ends within the grace,
   * keeps what it said; the rest end as interrupted by a restart. Then the runtime processes go.
   */
  async shutdown(): Promise<void> {
    this.#closing = true;
    const touched = new Set<string>();
    for (const row of this.#timeline.active()) {
      // Queued inputs belong to their lane. Task runs stop through the scheduler.
      if (row.status === "queued" || row.data.taskRunId) continue;
      if (this.#stopRow(row).length > 0) touched.add(row.conversationId);
    }
    const drained = Promise.all([...this.#chains.values()]);
    await settlesWithin(drained, this.#stopGraceMs);
    for (const id of this.#timeline.failInterrupted(RESTART_TEXT))
      touched.add(id);
    if (touched.size > 0) this.#changed([...touched]);
    await this.#sessions.closeAll();
  }
}

/**
 * Whether the promise settles within `ms`: how long a shutdown waits for what is under way
 * (here, and for the runs of tasks in `tasks/runner.ts`) before it goes on.
 */
export async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([promise.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The person's answer, limited to the questions the runtime actually asked. */
function runtimeAnswer(ask: ChatAsk, answer: ChatAnswer): UserQuestionAnswer {
  if (answer.kind === "declined")
    return answer.reason === undefined
      ? { kind: "declined" }
      : { kind: "declined", reason: answer.reason };
  const ids = new Set(ask.questions.map((question) => question.id));
  const answers: Record<
    string,
    { selected?: readonly string[]; text?: string }
  > = {};
  for (const [id, given] of Object.entries(answer.answers)) {
    if (!ids.has(id)) continue;
    answers[id] = {
      ...(given.selected === undefined ? {} : { selected: given.selected }),
      ...(given.text === undefined ? {} : { text: given.text }),
    };
  }
  return { kind: "answered", answers };
}

/** What the inbox's card sends, as the one answer `Session.answerQuestion` takes. */
function inboxAnswer(
  ask: ChatAsk,
  response: InboxResponse,
): UserQuestionAnswer {
  if (response.kind === "none") return { kind: "declined" };
  const target =
    ask.questions.find((question) => (question.options?.length ?? 0) > 0) ??
    ask.questions[0];
  if (target === undefined) return { kind: "declined" };
  if (response.kind === "freeform")
    return {
      kind: "answered",
      answers: { [target.id]: { text: response.text } },
    };
  const comment = response.comment?.trim() ?? "";
  return {
    kind: "answered",
    answers: {
      [target.id]: {
        selected: response.selections,
        ...(comment === "" ? {} : { text: comment }),
      },
    },
  };
}

/** The question as the inbox already draws one (`InteractionView`). */
function askView(
  messageId: string,
  conversationId: string,
  agentId: string | null,
  sessionId: string,
  ask: ChatAsk,
  createdAt: number,
  revision: number,
): InteractionView {
  const only = ask.questions.length === 1 ? ask.questions[0] : undefined;
  return {
    id: `ask:${messageId}`,
    sessionId,
    questionId: ask.requestId,
    agentId,
    conversationId,
    replyId: messageId,
    prompt: ask.questions
      .map((question) =>
        question.header === undefined
          ? question.question
          : `${question.header}\n${question.question}`,
      )
      .join("\n\n"),
    ...(only?.header === undefined ? {} : { context: only.header }),
    options: only?.options?.map((option) => option.label) ?? [],
    multi: only?.multiSelect === true,
    status: "pending",
    answer: null,
    revision,
    createdAt,
    updatedAt: Date.now(),
  };
}
