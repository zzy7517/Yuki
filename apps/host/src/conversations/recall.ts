/** Withdrawal may finish on one lane before another recipient has answered.
 * Keep a withdrawn lane reserved through ordinary delivery if the recall fails. */
interface Recipient {
  lane: string;
  id: string;
  sessionId: string;
}

export class HeldRecalls {
  readonly #pending = new Map<
    string,
    { id: string; retry: Promise<boolean> }
  >();

  pending(lane: string): boolean {
    return this.#pending.has(lane);
  }

  retry(lane: string, id: string): Promise<boolean> | undefined {
    const pending = this.#pending.get(lane);
    return pending?.id === id ? pending.retry : undefined;
  }

  finish(lane: string, id: string): void {
    if (this.#pending.get(lane)?.id === id) this.#pending.delete(lane);
  }

  async recall(
    recipients: Recipient[],
    withdraw: (sessionId: string, id: string) => Promise<boolean>,
    removeTail: () => boolean,
  ): Promise<boolean> {
    if (!recipients.length || recipients.some(({ lane }) => this.pending(lane)))
      return false;
    const attempts = recipients.map((recipient) => ({
      ...recipient,
      withdrawn: false,
      decision: Promise.withResolvers<boolean>(),
    }));
    for (const { lane, id, decision } of attempts)
      this.#pending.set(lane, { id, retry: decision.promise });

    let recalled = false;
    try {
      for (const attempt of attempts) {
        attempt.withdrawn = await withdraw(attempt.sessionId, attempt.id);
        if (!attempt.withdrawn) return false;
      }
      // New messages can arrive during withdrawal.
      recalled = removeTail();
      return recalled;
    } finally {
      for (const { lane, id, withdrawn, decision } of attempts) {
        const retry = withdrawn && !recalled;
        decision.resolve(retry);
        if (!retry) this.finish(lane, id);
      }
    }
  }
}

/** Default editing lease duration (5 minutes): prevents indefinite queue deadlock if a client leaves. */
export const QUEUED_EDIT_LEASE_MS = 5 * 60 * 1000;

export interface QueuedEditLease {
  readonly editingStartedAt: number;
  readonly expiresAt: number;
}

interface QueuedEditEntry {
  conversationId: string;
  messageId: string;
  editingStartedAt: number;
  expiresAt: number;
  withdrawnReplies: Set<string>;
  deferredReplies: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface ReleasedQueuedEdit {
  conversationId: string;
  messageId: string;
  repliesToReschedule: Set<string>;
}

/**
 * In-memory timed lease registry for queued messages being edited in place.
 *
 * - A lease prevents the scheduler from starting that queued message until saved, unlocked, or
 *   expired.
 * - Renewals push `expiresAt` forward while keeping the original `editingStartedAt`.
 * - Tracks replies withdrawn from native runtime queues (`withdrawnReplies`) or skipped by the
 *   host scheduler (`deferredReplies`) so releasing or expiring the lease reschedules them cleanly.
 */
export class QueuedEditLocks {
  readonly #entries = new Map<string, QueuedEditEntry>();
  readonly #withdrawnByReply = new Set<string>();
  readonly #now: () => number;
  #leaseMs: number;

  constructor(options?: { now?: () => number; leaseMs?: number }) {
    this.#now = options?.now ?? Date.now;
    this.#leaseMs = options?.leaseMs ?? QUEUED_EDIT_LEASE_MS;
  }

  setLeaseMs(ms: number): void {
    this.#leaseMs = Math.max(1, ms);
  }

  leaseMs(): number {
    return this.#leaseMs;
  }

  /** Active lease metadata if the message is currently locked and unexpired. */
  leaseOf(messageId: string): QueuedEditLease | undefined {
    const entry = this.#entries.get(messageId);
    if (entry === undefined) return undefined;
    if (this.#now() >= entry.expiresAt) return undefined;
    return {
      editingStartedAt: entry.editingStartedAt,
      expiresAt: entry.expiresAt,
    };
  }

  isLocked(messageId: string): boolean {
    return this.leaseOf(messageId) !== undefined;
  }

  /** True if the entry exists for this conversation (including renewals). */
  belongsTo(conversationId: string, messageId: string): boolean {
    return this.#entries.get(messageId)?.conversationId === conversationId;
  }

  /** Acquire a new lease or renew an existing one. */
  lock(
    conversationId: string,
    messageId: string,
    onExpire: (released: ReleasedQueuedEdit) => void,
  ): QueuedEditLease {
    const now = this.#now();
    const expiresAt = now + this.#leaseMs;
    const existing = this.#entries.get(messageId);
    if (existing !== undefined) {
      if (existing.timer !== undefined) clearTimeout(existing.timer);
      existing.expiresAt = expiresAt;
      existing.timer = setTimeout(() => {
        const current = this.#entries.get(messageId);
        if (current !== existing) return;
        const released = this.release(messageId);
        if (released) onExpire(released);
      }, this.#leaseMs);
      return {
        editingStartedAt: existing.editingStartedAt,
        expiresAt: existing.expiresAt,
      };
    }
    const entry: QueuedEditEntry = {
      conversationId,
      messageId,
      editingStartedAt: now,
      expiresAt,
      withdrawnReplies: new Set(),
      deferredReplies: new Set(),
      timer: undefined,
    };
    entry.timer = setTimeout(() => {
      const current = this.#entries.get(messageId);
      if (current !== entry) return;
      const released = this.release(messageId);
      if (released) onExpire(released);
    }, this.#leaseMs);
    this.#entries.set(messageId, entry);
    return {
      editingStartedAt: entry.editingStartedAt,
      expiresAt: entry.expiresAt,
    };
  }

  /** Record a reply withdrawn from native runtime queueing so `#scheduleHeld` preserves it as queued. */
  markWithdrawn(messageId: string, replyId: string): void {
    this.#withdrawnByReply.add(replyId);
    this.#entries.get(messageId)?.withdrawnReplies.add(replyId);
  }

  /** Consume the withdrawn marker inside `#scheduleHeld` when `held.done` resolves after withdrawal. */
  takeWithdrawn(replyId: string): boolean {
    return this.#withdrawnByReply.delete(replyId);
  }

  /** Record a queued reply skipped by `#execute` while its message was locked for editing. */
  markDeferred(messageId: string, replyId: string): void {
    this.#entries.get(messageId)?.deferredReplies.add(replyId);
  }

  /** Release a lease and return all reply ids that need to be rescheduled. */
  release(messageId: string): ReleasedQueuedEdit | undefined {
    const entry = this.#entries.get(messageId);
    if (entry === undefined) return undefined;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.#entries.delete(messageId);
    const repliesToReschedule = new Set<string>([
      ...entry.withdrawnReplies,
      ...entry.deferredReplies,
    ]);
    return {
      conversationId: entry.conversationId,
      messageId: entry.messageId,
      repliesToReschedule,
    };
  }

  /** Release every lease held inside `conversationId` (e.g. on stop or rewind). */
  clearConversation(conversationId: string): void {
    for (const [messageId, entry] of [...this.#entries]) {
      if (entry.conversationId !== conversationId) continue;
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      this.#entries.delete(messageId);
    }
  }

  /** Cancel all pending lease timers on host shutdown. */
  dispose(): void {
    for (const entry of this.#entries.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    this.#entries.clear();
    this.#withdrawnByReply.clear();
  }
}
