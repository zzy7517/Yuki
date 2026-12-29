import type { MessageRecord, ConversationRecord } from "./store";
import type { ConversationState } from "./conversation-state";
import type { ReplyQueue } from "./reply-queue";
import type {
  MessageView,
  ChatAbilities,
  SendResult,
} from "@yuki/client-contracts";
import { IN_FLIGHT } from "./message-queries";
import { describeConversation, directRecipient, isSoloChat } from "./scope";
import { Refusal } from "@yuki/host-core/wire";
import { filesOfRow } from "./briefing";

/** Whether a stopped reply produced no text, thinking, tool calls, or process steps. */
function isEmptyStoppedReply(row: MessageRecord): boolean {
  if (
    row.author !== "agent" ||
    row.kind !== "message" ||
    row.status !== "stopped"
  ) {
    return false;
  }
  if (row.text.trim() !== "" || row.thinking.trim() !== "") {
    return false;
  }
  if (Array.isArray(row.data.activity) && row.data.activity.length > 0) {
    return false;
  }
  if (
    Array.isArray(row.data.process) &&
    row.data.process.some(
      (step: unknown) =>
        typeof step === "object" &&
        step !== null &&
        (!("type" in step) || step.type !== "steer"),
    )
  ) {
    return false;
  }
  return true;
}
export class ConversationHistory {
  readonly #state: ConversationState;
  readonly #replies: ReplyQueue;

  constructor(state: ConversationState, replies: ReplyQueue) {
    this.#state = state;
    this.#replies = replies;
  }

  /* ---------------------------------------------------------------- stop */

  /** Stop one reply, or every reply in flight in a conversation. Returns the rows as they now read. */
  async stop(
    conversationId: string,
    messageId?: string,
  ): Promise<MessageView[]> {
    const conversation = this.#state.deps.conversations.require(conversationId);
    const rows =
      messageId === undefined
        ? this.#state.deps.timeline.active(conversationId)
        : [this.#state.deps.timeline.get(messageId)].filter(
            (row): row is MessageRecord =>
              row !== undefined &&
              row.conversationId === conversationId &&
              IN_FLIGHT.includes(row.status),
          );
    const stopped = await this.#stopRows(rows);
    if (messageId === undefined) {
      const pendingStopped =
        (await this.#state.access.scheduleFor(conversation)?.stopPending?.()) ??
        [];
      for (const row of pendingStopped) {
        if (!stopped.some((one) => one.id === row.id)) {
          stopped.push(row);
        }
      }
    }
    if (stopped.length > 0) {
      this.#state.deps.changed([conversationId]);
    }
    return stopped;
  }

  /* ---------------------------------------------------------------- context */

  /**
   * What can be done in a chat, as the host decides it. A page reads this rather than guessing
   * from how many agents took part.
   */
  abilities(conversation: ConversationRecord): ChatAbilities {
    const project = this.#state.deps.projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    if (policy.scope === "task") {
      return {
        edit: false,
        reset: "none",
        retry: false,
        slash: false,
        switchAgent: false,
        address: false,
      };
    }
    const isSwarmWorker =
      conversation.swarmId !== undefined && conversation.swarmId !== "";
    let switchAgent = false;
    if (!isSwarmWorker && !conversation.archived) {
      switchAgent =
        policy.scope === "free" ||
        (conversation.directAgentId !== undefined &&
          conversation.directAgentId !== "" &&
          (directRecipient(conversation) ?? "") !== "");
    }
    return {
      edit: policy.canUpdateMeta && !conversation.archived,
      reset: policy.canUpdateMeta ? "chat" : "none",
      retry: true,
      slash: true,
      switchAgent,
      address:
        !isSwarmWorker &&
        policy.scope === "project" &&
        (conversation.directAgentId === undefined ||
          conversation.directAgentId === ""),
    };
  }

  #contextBusy(conversation: ConversationRecord): boolean {
    const { id } = conversation;
    return (
      this.#state.clearing.has(id) ||
      this.#state.deps.timeline.active(id).length > 0 ||
      this.#state.access.scheduleFor(conversation)?.busy?.() === true ||
      this.#state.chatTurns.has(id)
    );
  }

  async whileClearing<T>(
    conversationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const done = Promise.withResolvers<void>();
    this.#state.clearing.set(conversationId, done.promise);
    try {
      return await work();
    } finally {
      if (this.#state.clearing.get(conversationId) === done.promise) {
        this.#state.clearing.delete(conversationId);
        this.#state.notifyLaneSettled(conversationId);
      }
      done.resolve();
    }
  }

  /**
   * Start this chat's context over with a fresh runtime session. Every conversation owns its own
   * context, so clearing never affects other conversations.
   */
  async resetContext(
    conversationId: string,
    _scope?: "project",
  ): Promise<{ cleared: number; conversations: string[] }> {
    const conversation = this.#state.deps.conversations.require(conversationId);
    if (this.#contextBusy(conversation)) {
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before clearing the context",
      );
    }
    const cleared = await this.whileClearing(conversation.id, async () => {
      const retired = await this.#state.deps.sessions.clearConversation(
        conversation.id,
      );
      this.#state.deps.store.transaction(() => {
        const marker = this.#state.deps.timeline.system(
          conversation.id,
          "Context cleared. New session.",
          { event: "context_cleared" },
        );
        // Advance every participant's read mark past the divider so the next fresh session starts
        // clean without replaying rows before the divider (while keeping timeline history intact).
        this.#state.deps.conversations.resetSeen(conversation.id, marker.seq);
      });
      return retired;
    });
    this.#state.deps.changed([conversation.id]);
    return { cleared: cleared.length, conversations: [conversation.id] };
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
    const conversation = this.#state.deps.conversations.require(
      input.conversationId,
    );
    if (this.#contextBusy(conversation)) {
      return { retracted: false };
    }
    const message = this.#state.deps.timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message" ||
      message.data.channel !== undefined
    ) {
      return { retracted: false };
    }
    const tail = this.#state.deps.timeline.after(conversation.id, message.seq);
    if (
      tail.length === 0 ||
      !tail.every(
        (row) => row.replyToId === message.id && isEmptyStoppedReply(row),
      )
    ) {
      return { retracted: false };
    }
    this.#state.deps.store.transaction(() => {
      if (input.keepMessage === true) {
        this.#state.deps.timeline.deleteAfter(conversation.id, message.seq);
        this.#state.deps.conversations.capSeen(conversation.id, message.seq);
        return;
      }
      const prevSeq = this.#state.deps.timeline.previousSeq(
        conversation.id,
        message.seq,
      );
      this.#state.deps.timeline.deleteAfter(conversation.id, prevSeq);
      this.#state.deps.conversations.capSeen(conversation.id, prevSeq);
      this.#state.deps.attachments.unclaim(
        { kind: "conversation", id: conversation.id },
        filesOfRow(message).map((file) => file.id),
      );
    });
    this.#state.deps.changed([conversation.id]);
    return input.keepMessage === true
      ? { retracted: true }
      : { retracted: true, message };
  }

  /** Retry by reply ID. A repeated request for that failure must never
   * start another turn, even when its replacement has already finished. */
  retry(conversationId: string, replyId: string): SendResult {
    const conversation = this.#state.deps.conversations.require(conversationId);
    const scheduler = this.#state.access.scheduleFor(conversation);
    const failed = this.#state.deps.timeline.get(replyId);
    const source =
      failed?.replyToId === undefined ||
      failed.replyToId === null ||
      failed.replyToId === ""
        ? undefined
        : this.#state.deps.timeline.get(failed.replyToId);
    if (
      conversation.kind === "captain" ||
      conversation.archived ||
      !failed ||
      failed.conversationId !== conversationId ||
      failed.status !== "failed" ||
      failed.author !== "agent" ||
      failed.agentId === null ||
      failed.agentId === "" ||
      scheduler?.acceptsInput(failed) === false ||
      failed.data.event === "task_result" ||
      !source ||
      source.conversationId !== conversationId ||
      source.kind !== "message" ||
      source.author !== "user" ||
      source.seq >= failed.seq ||
      !isSoloChat(
        conversation,
        this.#state.deps.projects.get(conversation.projectId),
        this.#state.deps.conversations.participants(conversation.id).length,
      ) ||
      // A task retry belongs to its current executor, even after reassignment.
      !this.#state.deps.conversations.participant(
        conversationId,
        scheduler ? (conversation.stewardId ?? "") : failed.agentId,
      )
    ) {
      throw new Refusal("unknown_message", "This reply cannot be retried.");
    }
    if (
      this.#state.deps.timeline
        .repliesTo(source.id)
        .some((reply) => reply.seq > failed.seq) ||
      scheduler?.retried?.(failed) === true
    ) {
      return this.#state.steers.result(source);
    }
    if (
      this.#state.clearing.has(conversationId) ||
      conversation.lastSeq !== failed.seq ||
      this.#state.deps.timeline.active(conversationId).length > 0 ||
      scheduler?.busy?.() === true
    ) {
      throw new Refusal("busy", "Only the latest failed reply can be retried.");
    }
    this.#state.access.recipients.wakeThere(conversation);
    if (scheduler) {
      scheduler.retry(failed, source);
    } else {
      const agentId = failed.agentId;
      this.#state.deps.agents.require(agentId);
      const reply = this.#state.deps.store.transaction(() => {
        const row = this.#state.deps.timeline.reply(
          conversationId,
          agentId,
          source,
        );
        this.#state.queue.add(source, row);
        return row;
      });
      this.#replies.schedule(conversationId, agentId, reply.id);
    }
    this.#state.deps.changed([conversationId]);
    return this.#state.steers.result(source);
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
    const conversation = this.#state.deps.conversations.require(
      input.conversationId,
    );
    const message = this.#state.deps.timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message"
    ) {
      throw new Refusal(
        "unknown_message",
        `no user message is ${input.messageId}`,
      );
    }

    this.#state.access.recipients.wakeThere(conversation);

    const text = (input.text ?? message.text).trim();
    const carried = filesOfRow(message);
    if (text === "" && carried.length === 0) {
      throw new Refusal("empty", "there is nothing in the message to send");
    }

    const routing = this.#state.access.recipients.rewind(
      conversation,
      message,
      text,
    );
    const planned = routing.targets.map((agentId) => ({
      agentId,
      join: undefined,
    }));

    // Stop what is still running, then wait for its lanes so the rows can be deleted.
    await this.stop(conversation.id);
    await settlesWithin(
      this.#state.chatTurns.drain(conversation.id),
      this.#state.stopGraceMs,
    );
    if (this.#contextBusy(conversation)) {
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before rewinding",
      );
    }

    await this.whileClearing(conversation.id, async () => {
      this.#state.editLocks.clearConversation(conversation.id);
      const next: MessageRecord[] = [];
      this.#state.deps.store.transaction(() => {
        this.#state.deps.timeline.deleteAfter(conversation.id, message.seq);
        if (text !== message.text) {
          this.#state.deps.timeline.setText(message.id, text);
        }
        const current = this.#state.deps.timeline.get(message.id) ?? message;
        this.#state.deps.timeline.setData(message.id, {
          ...current.data,
          woke: planned.map((target) => target.agentId),
          joined: [],
        });
        this.#state.deps.timeline.setMentions(message.id, routing.named);
        for (const target of planned) {
          this.#state.deps.conversations.touch(conversation.id, target.agentId);
          next.push(
            this.#state.deps.timeline.reply(
              conversation.id,
              target.agentId,
              this.#state.deps.timeline.get(message.id) ?? current,
            ),
          );
        }
      });

      await this.#state.deps.sessions.clearConversation(conversation.id);
      // Briefing starts from the beginning of what was kept, in the new sessions.
      this.#state.deps.conversations.resetSeen(conversation.id, 0);
      // Register rewind replies on their lanes before releasing `#clearing` so concurrent sends
      // waiting on `#clearing` always enqueue behind them.
      for (const reply of next) {
        this.#replies.schedule(conversation.id, reply.agentId ?? "", reply.id);
      }
    });

    this.#state.deps.changed([conversation.id]);
    return this.#state.steers.result(
      this.#state.deps.timeline.get(message.id) ?? message,
    );
  }

  /** Aborting a turn can immediately deliver the next held input. Withdraw those first. */
  async #stopRows(rows: MessageRecord[]): Promise<MessageRecord[]> {
    for (const row of rows) {
      if (row.replyToId !== null && row.replyToId !== "") {
        this.#state.editLocks.release(row.replyToId);
      }
    }
    const withdrawals: Promise<boolean>[] = [];
    const queued = new Map<string, MessageRecord[]>();
    for (const row of rows) {
      if (row.status === "queued") {
        queued.set(row.id, this.stopRow(row, withdrawals));
      }
    }
    if (withdrawals.length > 0) {
      // A steer can be rejected while the runtime takes back held inputs. The
      // stop already covers it, even though the session must not be aborted yet.
      for (const row of rows) {
        this.#state.runs.forReply(row)?.markStopping();
      }
      await settlesWithin(Promise.all(withdrawals), this.#state.stopGraceMs);
    }
    return rows.flatMap(
      (row) =>
        queued.get(row.id) ??
        this.stopRow(this.#state.deps.timeline.get(row.id) ?? row),
    );
  }

  /** A reply stops. One waiting for its turn ends now; one running is told to stop and ends when its run does. */
  stopRow(
    row: MessageRecord,
    withdrawals: Promise<boolean>[] = [],
  ): MessageRecord[] {
    if (
      row.author !== "agent" ||
      row.agentId === null ||
      !IN_FLIGHT.includes(row.status)
    ) {
      return [];
    }
    if (row.status === "stopping") {
      return [row];
    }
    const schedule = this.#state.access.scheduleOf(row);
    if (schedule) {
      schedule.stop(row);
    } else if (row.status === "queued") {
      const sessionId = this.#state.deps.conversations.participant(
        row.conversationId,
        row.agentId,
      )?.sessionId;
      if (sessionId !== null && sessionId !== undefined) {
        withdrawals.push(
          this.#state.deps.sessions.withdrawHold(sessionId, row.id),
        );
      }
      this.#state.deps.timeline.transition(row.id, ["queued"], "stopped");
      return [this.#state.deps.timeline.get(row.id) ?? row];
    }
    this.#state.deps.timeline.transition(
      row.id,
      ["working", "waiting_for_input"],
      "stopping",
    );
    this.#state.runs
      .forReply(row)
      ?.stop(this.#state.closing ? "closing" : "interrupt");
    return [this.#state.deps.timeline.get(row.id) ?? row];
  }

  /** Stop an agent's reply in flight and wait until that lane has ended. */
  async halt(conversationId: string, agentId: string): Promise<void> {
    await this.#stopRows(
      this.#state.deps.timeline
        .active(conversationId)
        .filter((row) => row.agentId === agentId),
    );
    await this.#state.chatTurns.tail(conversationId, agentId);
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
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([promise.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}
