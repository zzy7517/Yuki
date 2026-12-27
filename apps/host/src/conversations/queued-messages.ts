import type { ConversationState } from "./conversation-state";
import type { ReplyQueue } from "./reply-queue";
import type { QueuedEditLease, ReleasedQueuedEdit } from "./recall";
import type { MessageRecord } from "./store";
import { laneKey } from "@yuki/host-core/store";
import type { HeldLanding } from "../sessions";
import { isSoloChat } from "./scope";

export class QueuedMessages {
  readonly #state: ConversationState;
  readonly #replies: ReplyQueue;

  constructor(state: ConversationState, replies: ReplyQueue) {
    this.#state = state;
    this.#replies = replies;
  }

  /** Active editing lease for a queued message, if any (exposed to `Views` for `timeline.held`). */
  editLockOf(messageId: string): QueuedEditLease | undefined {
    return this.#state.editLocks.leaseOf(messageId);
  }

  /** Override the queued-edit lease duration (used by tests to verify expiry without waiting 5m). */
  setQueuedEditLeaseMs(ms: number): void {
    this.#state.editLocks.setLeaseMs(ms);
  }

  /**
   * Reschedule any queued replies that were withdrawn from native holds or skipped while a queued
   * message held an active editing lease.
   */
  #rescheduleReleasedEdit(released: ReleasedQueuedEdit): void {
    if (this.#state.closing) {
      return;
    }
    for (const replyId of released.repliesToReschedule) {
      const reply = this.#state.deps.timeline.get(replyId);
      if (
        reply === undefined ||
        reply.status !== "queued" ||
        reply.agentId === null
      ) {
        continue;
      }
      this.#replies.schedule(released.conversationId, reply.agentId, reply.id);
    }
    this.#state.deps.changed([released.conversationId]);
  }

  /** Return the still-queued, not-yet-starting replies of a user message, or undefined if not editable. */
  #editableQueuedReplies(
    conversationId: string,
    messageId: string,
  ): { message: MessageRecord; replies: MessageRecord[] } | undefined {
    const message = this.#state.deps.timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user"
    ) {
      return undefined;
    }
    const replies = this.#state.deps.timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) =>
          reply.status !== "queued" ||
          reply.agentId === null ||
          this.#state.startingReplies.has(reply.id),
      )
    ) {
      return undefined;
    }
    return { message, replies };
  }

  /**
   * Acquire or renew a timed editing lease on a queued message so the scheduler skips it while
   * the user edits in place. Withdraws any native runtime hold first so the runtime cannot start
   * the turn mid-edit. Returns `{ locked: false }` once the message has already started or gone.
   */
  async lockQueuedEdit(
    conversationId: string,
    messageId: string,
  ): Promise<{ locked: boolean; expiresAt?: number }> {
    const editable = this.#editableQueuedReplies(conversationId, messageId);
    if (editable === undefined) {
      return { locked: false };
    }

    // Fast path: renewing an active lease does not re-withdraw from runtimes.
    if (
      this.#state.editLocks.belongsTo(conversationId, messageId) &&
      this.#state.editLocks.isLocked(messageId)
    ) {
      const renewed = this.#state.editLocks.lock(
        conversationId,
        messageId,
        (released) => {
          this.#rescheduleReleasedEdit(released);
        },
      );
      this.#state.deps.changed([conversationId]);
      return { locked: true, expiresAt: renewed.expiresAt };
    }

    if (this.#state.lockingEdits.has(messageId)) {
      return { locked: false };
    }
    this.#state.lockingEdits.add(messageId);
    const withdrawn: MessageRecord[] = [];
    const reschedule = (): void => {
      for (const prev of withdrawn) {
        if (prev.agentId !== null && prev.agentId !== "") {
          this.#replies.schedule(conversationId, prev.agentId, prev.id);
        }
      }
    };
    try {
      for (const reply of editable.replies) {
        if (!this.#state.nativeHeldReplies.has(reply.id)) {
          continue;
        }
        const sessionId = this.#state.deps.conversations.participant(
          conversationId,
          reply.agentId ?? "",
        )?.sessionId;
        if (sessionId === undefined || sessionId === null || sessionId === "") {
          return { locked: false };
        }
        // Mark withdrawing before awaiting so `#scheduleHeld` preserves `queued` status when `held.done` settles.
        this.#state.editLocks.beginWithdrawal(reply.id);
        const ok = await this.#state.deps.sessions.withdrawHold(
          sessionId,
          reply.id,
        );
        if (!ok) {
          this.#state.editLocks.consumeWithdrawal(reply.id);
          // Re-schedule any earlier recipients we already withdrew so their turns are not lost.
          reschedule();
          return { locked: false };
        }
        this.#state.nativeHeldReplies.delete(reply.id);
        withdrawn.push(reply);
      }

      // Re-verify after awaiting withdrawal that every reply is still queued and not starting.
      if (
        this.#editableQueuedReplies(conversationId, messageId) === undefined
      ) {
        for (const prev of withdrawn) {
          if (
            prev.agentId !== null &&
            prev.agentId !== "" &&
            this.#state.deps.timeline.get(prev.id)?.status === "queued"
          ) {
            this.#replies.schedule(conversationId, prev.agentId, prev.id);
          }
        }
        return { locked: false };
      }

      const lease = this.#state.editLocks.lock(
        conversationId,
        messageId,
        (released) => {
          this.#rescheduleReleasedEdit(released);
        },
        withdrawn.map((reply) => reply.id),
      );
      this.#state.deps.changed([conversationId]);
      return { locked: true, expiresAt: lease.expiresAt };
    } finally {
      this.#state.lockingEdits.delete(messageId);
    }
  }

  /** Cancel an in-place edit and immediately release the lease, resuming any deferred replies. */
  unlockQueuedEdit(conversationId: string, messageId: string): boolean {
    if (!this.#state.editLocks.belongsTo(conversationId, messageId)) {
      return false;
    }
    const released = this.#state.editLocks.release(messageId);
    if (!released) {
      return false;
    }
    this.#rescheduleReleasedEdit(released);
    return true;
  }

  /**
   * Save edited text (and paste blocks) on a still-queued message in place, then release its
   * editing lease and reschedule deferred/withdrawn replies with the updated wording.
   * Returns `{ saved: false }` if the message already started running or disappeared.
   */
  saveQueuedEdit(
    conversationId: string,
    messageId: string,
    input: { text: string; blocks?: [number, number][] },
  ): { saved: boolean; message?: MessageRecord } {
    const editable = this.#editableQueuedReplies(conversationId, messageId);
    if (editable === undefined) {
      const released = this.#state.editLocks.release(messageId);
      if (released) {
        this.#rescheduleReleasedEdit(released);
      }
      return { saved: false };
    }
    const { message } = editable;
    const hasAttachments =
      Array.isArray(message.data.attachments) &&
      message.data.attachments.length > 0;
    if (input.text.trim() === "" && !hasAttachments) {
      return { saved: false };
    }
    this.#state.deps.store.transaction(() => {
      this.#state.deps.timeline.setText(messageId, input.text);
      const current = this.#state.deps.timeline.get(messageId) ?? message;
      const nextData = { ...current.data };
      if (input.blocks && input.blocks.length > 0) {
        nextData.blocks = input.blocks;
      } else {
        delete nextData.blocks;
      }
      this.#state.deps.timeline.setData(messageId, nextData);
    });
    const released = this.#state.editLocks.release(messageId);
    if (released) {
      this.#rescheduleReleasedEdit(released);
    } else {
      this.#state.deps.changed([conversationId]);
    }
    const updated = this.#state.deps.timeline.get(messageId);
    return updated ? { saved: true, message: updated } : { saved: false };
  }

  /**
   * Take back a message the runtime is still holding for a later turn. False once that turn has
   * started, or the message is not the tail.
   */
  async recall(conversationId: string, messageId: string): Promise<boolean> {
    const message = this.#state.deps.timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user"
    ) {
      return false;
    }
    if (!this.#state.deps.timeline.coversTail(messageId)) {
      return false;
    }
    const replies = this.#state.deps.timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) =>
          reply.status !== "queued" ||
          reply.agentId === null ||
          reply.agentId === "",
      )
    ) {
      return false;
    }
    // If this tail message was already withdrawn by an active editing lease, drop it directly.
    if (
      this.#state.editLocks.belongsTo(conversationId, messageId) &&
      replies.every((reply) => !this.#state.nativeHeldReplies.has(reply.id))
    ) {
      this.#state.editLocks.release(messageId);
      const dropped = this.#state.deps.timeline.dropTail(messageId);
      if (dropped) {
        this.#state.deps.changed([conversationId]);
      }
      return dropped;
    }
    const withdrawals = [];
    for (const reply of replies) {
      if (
        reply.status !== "queued" ||
        reply.agentId === null ||
        reply.agentId === ""
      ) {
        return false;
      }
      const lane = laneKey(conversationId, reply.agentId);
      const sessionId = this.#state.deps.conversations.participant(
        conversationId,
        reply.agentId,
      )?.sessionId;
      if (sessionId === undefined || sessionId === null || sessionId === "") {
        return false;
      }
      withdrawals.push({ lane, sessionId, id: reply.id });
    }
    const recalled = await this.#state.recalls.recall(
      withdrawals,
      this.#state.deps.sessions.withdrawHold.bind(this.#state.deps.sessions),
      () => this.#state.deps.timeline.dropTail(messageId),
    );
    if (recalled) {
      this.#state.editLocks.release(messageId);
      this.#state.deps.changed([conversationId]);
    }
    return recalled;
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
    const target = this.#state.deps.conversations.get(conversationId);
    if (
      target === undefined ||
      !isSoloChat(
        target,
        this.#state.deps.projects.get(target.projectId),
        this.#state.deps.conversations.participants(target.id).length,
      )
    ) {
      return "rejected";
    }
    const message = this.#state.deps.timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user" ||
      !this.#state.deps.timeline.coversTail(messageId)
    ) {
      return "rejected";
    }
    const replies = this.#state.deps.timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) => reply.status !== "queued" || reply.agentId === null,
      )
    ) {
      return "rejected";
    }
    let landed: HeldLanding = "rejected";
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const sessionId = this.#state.deps.conversations.participant(
        conversationId,
        agentId,
      )?.sessionId;
      if (sessionId === null || sessionId === undefined) {
        return "rejected";
      }
      landed = await this.#state.deps.sessions.sendHeld(sessionId, reply.id);
      if (landed === "rejected") {
        return "rejected";
      }
      if (landed !== "steered") {
        continue;
      }
      const running = this.#state.runs.current(conversationId, agentId);
      if (running !== undefined && running.replyId !== reply.id) {
        const current = this.#state.deps.timeline.get(message.id) ?? message;
        this.#state.deps.timeline.setData(message.id, {
          ...current.data,
          into: running.replyId,
          joined: [agentId],
          woke: [],
        });
        this.#state.deps.timeline.deleteRow(conversationId, reply.id);
      }
    }
    this.#state.deps.changed([conversationId]);
    return landed;
  }
}
