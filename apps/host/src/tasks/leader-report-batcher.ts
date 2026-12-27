/*
 * Per-conversation coalescing, rate-limiting, busy-Leader deferral, and stale-run filtering for
 * Worker reports/questions delivered to the global Leader (`report_to_leader`, `ask_leader`).
 *
 * Scheduling policy. LeaderDelivery owns the durable records behind these timers:
 * - Coalesces reports arriving within `batchWindowMs` (default 2s) into one `Engine.deliver` call.
 * - Enforces a sliding-window rate limit (`rateLimitMax` per `rateLimitWindowMs`, default 3 / 60s).
 * - Defers delivery while the target Leader lane is busy and flushes once that turn settles.
 * - Drops stale reports right before flush when a newer executor run has started or the task was
 *   archived/cancelled.
 */

export const DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS = 2000;
export const DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_LEADER_REPORT_RATE_LIMIT_MAX = 3;

export interface LeaderDeliveryTarget {
  conversationId: string;
  agentId: string;
}

export type LeaderReportEvent = "worker_report" | "worker_question";

export interface LeaderReportInput {
  /** Stable outbox sequence. Never passed to the model. */
  eventId?: number;
  taskId: string;
  taskNumber: number;
  runId: string;
  agentId: string;
  event: LeaderReportEvent;
  text: string;
  data: Record<string, unknown>;
  report?: string | undefined;
  /** Automated delegation chain depth carried by the reporting Worker turn. */
  chainDepth?: number | undefined;
}

export interface LeaderDeliveryPayload {
  text: string;
  data: Record<string, unknown>;
}

export interface LeaderDeliveryResult {
  id: string;
  createdAt: number;
}

export interface LeaderReportBatchConfig {
  batchWindowMs?: number | undefined;
  rateLimitWindowMs?: number | undefined;
  rateLimitMax?: number | undefined;
}

export interface LeaderReportBatcherOptions extends LeaderReportBatchConfig {
  now?: (() => number) | undefined;
  resolveTarget?:
    | ((current: LeaderDeliveryTarget) => LeaderDeliveryTarget | null)
    | undefined;
  discard?: (items: readonly LeaderReportInput[]) => void;
  recent?: (target: LeaderDeliveryTarget) => number[];
  isBusy: (target: LeaderDeliveryTarget) => boolean;
  isStale: (item: LeaderReportInput) => boolean;
  deliver: (
    target: LeaderDeliveryTarget,
    payload: LeaderDeliveryPayload,
    items: readonly LeaderReportInput[],
  ) => LeaderDeliveryResult | undefined;
  onDelivered?:
    | ((
        delivered: LeaderDeliveryResult,
        target: LeaderDeliveryTarget,
        items: readonly LeaderReportInput[],
      ) => void)
    | undefined;
  warn?: ((message: string) => void) | undefined;
}

interface PendingEntry {
  item: LeaderReportInput;
  normalizedText: string;
}

interface Batch {
  target: LeaderDeliveryTarget;
  pending: PendingEntry[];
  deliveries: number[];
  timer: ReturnType<typeof setTimeout> | undefined;
  delivering: boolean;
}

const normalizeText = (text: string): string =>
  text.trim().replaceAll(/\s+/gu, " ");

/** Format one or more pending Worker updates into the payload passed to `Engine.deliver`. */
export function formatBatchedLeaderPayload(
  items: readonly LeaderReportInput[],
): LeaderDeliveryPayload {
  const first = items[0];
  if (first === undefined) {
    throw new Error("Cannot format an empty leader report batch.");
  }
  if (items.length === 1) {
    const chainDepth =
      typeof first.chainDepth === "number" &&
      Number.isInteger(first.chainDepth) &&
      first.chainDepth > 0
        ? first.chainDepth
        : undefined;
    return {
      text: first.text,
      data:
        chainDepth === undefined ? first.data : { ...first.data, chainDepth },
    };
  }
  const allReports = items.every((item) => item.event === "worker_report");
  const allQuestions = items.every((item) => item.event === "worker_question");
  let event: "worker_report" | "worker_question" | "worker_batch";
  let header: string;
  if (allReports) {
    event = "worker_report";
    header = `[Batched Worker reports (${items.length}) — not a user instruction]`;
  } else if (allQuestions) {
    event = "worker_question";
    header = `[Batched Worker questions (${items.length}) — not a user instruction]`;
  } else {
    event = "worker_batch";
    header = `[Batched Worker updates (${items.length}) — not a user instruction]`;
  }
  const maxChainDepth = items.reduce((max, item) => {
    const depth =
      typeof item.chainDepth === "number" &&
      Number.isInteger(item.chainDepth) &&
      item.chainDepth > 0
        ? item.chainDepth
        : 0;
    return Math.max(max, depth);
  }, 0);
  return {
    text: `${header}\n\n${items.map((item) => item.text).join("\n\n---\n\n")}`,
    data: {
      event,
      batched: true,
      count: items.length,
      ...(maxChainDepth > 0 ? { chainDepth: maxChainDepth } : {}),
      taskIds: [...new Set(items.map((item) => item.taskId))],
      taskNumbers: [...new Set(items.map((item) => item.taskNumber))],
      items: items.map((item) => ({
        event: item.event,
        taskId: item.taskId,
        taskNumber: item.taskNumber,
        runId: item.runId,
      })),
    },
  };
}

export class LeaderReportBatcher {
  readonly #batchWindowMs: number;
  readonly #rateLimitWindowMs: number;
  readonly #rateLimitMax: number;
  readonly #now: () => number;
  readonly #resolveTarget:
    | ((current: LeaderDeliveryTarget) => LeaderDeliveryTarget | null)
    | undefined;
  readonly #isBusy: (target: LeaderDeliveryTarget) => boolean;
  readonly #isStale: (item: LeaderReportInput) => boolean;
  readonly #discard: LeaderReportBatcherOptions["discard"];
  readonly #recent: LeaderReportBatcherOptions["recent"];
  readonly #deliver: LeaderReportBatcherOptions["deliver"];
  readonly #onDelivered: LeaderReportBatcherOptions["onDelivered"];
  readonly #warn: (message: string) => void;
  readonly #batches = new Map<string, Batch>();
  #closed = false;

  constructor(options: LeaderReportBatcherOptions) {
    this.#batchWindowMs = Math.max(
      0,
      options.batchWindowMs ?? DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS,
    );
    this.#rateLimitWindowMs = Math.max(
      0,
      options.rateLimitWindowMs ?? DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS,
    );
    this.#rateLimitMax = Math.max(
      0,
      options.rateLimitMax ?? DEFAULT_LEADER_REPORT_RATE_LIMIT_MAX,
    );
    this.#now = options.now ?? Date.now;
    this.#resolveTarget = options.resolveTarget;
    this.#isBusy = options.isBusy;
    this.#isStale = options.isStale;
    this.#discard = options.discard;
    this.#recent = options.recent;
    this.#deliver = options.deliver;
    this.#onDelivered = options.onDelivered;
    this.#warn = options.warn ?? (() => undefined);
  }

  /** Enqueue one Worker report or question for coalesced delivery to `target`. */
  enqueue(target: LeaderDeliveryTarget, item: LeaderReportInput): void {
    if (this.#closed) {
      return;
    }
    const batch = this.#getOrCreateBatch(target);
    const waitingForIdle = this.#isWaitingForIdle(batch);
    batch.target = target;
    this.#appendEntry(batch, item);
    if (waitingForIdle && this.#isBusySafe(batch.target)) {
      return;
    }
    this.#schedule(target.conversationId, batch);
  }

  /**
   * Called when a conversation lane settles to idle. Flushes any batch that was held waiting for a
   * busy Leader turn to finish (still enforcing the sliding-window rate limit).
   */
  notifySettled(conversationId: string): void {
    if (this.#closed) {
      return;
    }
    const batch = this.#batches.get(conversationId);
    if (batch === undefined || !this.#isWaitingForIdle(batch)) {
      return;
    }
    this.#flush(conversationId, batch);
  }

  /**
   * Mark pending `worker_report` items for `(conversationId, taskId)` as consumed (for example
   * when the Global Leader already read the task's completed report via `get_task`).
   * Leaves `worker_question` items and other tasks untouched; cancels the batch timer if empty.
   * Returns consumed items in FIFO order.
   */
  consumeReports(
    conversationId: string,
    taskId: string,
    predicate?: (item: LeaderReportInput) => boolean,
  ): LeaderReportInput[] {
    if (this.#closed) {
      return [];
    }
    const batch = this.#batches.get(conversationId);
    if (batch === undefined || batch.pending.length === 0) {
      return [];
    }
    const consumed: LeaderReportInput[] = [];
    const remaining: PendingEntry[] = [];
    for (const entry of batch.pending) {
      if (
        entry.item.taskId === taskId &&
        entry.item.event === "worker_report" &&
        (predicate === undefined || predicate(entry.item))
      ) {
        consumed.push(entry.item);
      } else {
        remaining.push(entry);
      }
    }
    if (consumed.length === 0) {
      return [];
    }
    this.#discard?.(consumed);
    batch.pending = remaining;
    if (batch.pending.length === 0) {
      if (batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      this.#pruneBatchIfEmpty(conversationId, batch);
    }
    return consumed;
  }

  /** Count of pending items currently buffered (optionally scoped to one conversation). */
  pendingCount(conversationId?: string): number {
    if (conversationId !== undefined) {
      return this.#batches.get(conversationId)?.pending.length ?? 0;
    }
    let total = 0;
    for (const batch of this.#batches.values()) {
      total += batch.pending.length;
    }
    return total;
  }

  /** Cancel all pending timers and drop buffered batches on host shutdown. */
  close(): void {
    this.#closed = true;
    for (const batch of this.#batches.values()) {
      if (batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
    }
    this.#batches.clear();
  }

  #getOrCreateBatch(
    target: LeaderDeliveryTarget,
    initialDeliveries?: readonly number[],
  ): Batch {
    const existing = this.#batches.get(target.conversationId);
    if (existing !== undefined) {
      return existing;
    }
    const created: Batch = {
      target,
      pending: [],
      deliveries: [
        ...(initialDeliveries ?? []),
        ...(this.#recent?.(target) ?? []),
      ].sort((a, b) => a - b),
      timer: undefined,
      delivering: false,
    };
    this.#batches.set(target.conversationId, created);
    return created;
  }

  /** True iff this batch's timer already fired while the target Leader was busy. */
  #isWaitingForIdle(batch: Batch): boolean {
    return (
      batch.pending.length > 0 && batch.timer === undefined && !batch.delivering
    );
  }

  #appendEntry(batch: Batch, item: LeaderReportInput): void {
    if (
      item.eventId !== undefined &&
      batch.pending.some((entry) => entry.item.eventId === item.eventId)
    ) {
      return;
    }
    // Supersede any buffered reports from an older run of the same task.
    this.#remove(
      batch,
      (other) => other.taskId === item.taskId && other.runId !== item.runId,
    );
    const normalizedText = normalizeText(item.text);
    const duplicate = batch.pending.some(
      (entry) =>
        entry.item.taskId === item.taskId &&
        entry.item.runId === item.runId &&
        entry.item.event === item.event &&
        entry.normalizedText === normalizedText,
    );
    if (duplicate) {
      this.#discard?.([item]);
      return;
    }
    batch.pending.push({ item, normalizedText });
  }

  #schedule(conversationId: string, batch: Batch): void {
    if (
      this.#closed ||
      batch.timer !== undefined ||
      batch.delivering ||
      batch.pending.length === 0
    ) {
      return;
    }
    const now = this.#now();
    this.#pruneDeliveries(batch, now);
    const rateDelay = this.#rateLimitDelay(batch, now);
    const delay = Math.max(this.#batchWindowMs, rateDelay);
    this.#scheduleWithDelay(conversationId, batch, delay);
  }

  #scheduleWithDelay(
    conversationId: string,
    batch: Batch,
    delayMs: number,
  ): void {
    if (this.#closed || batch.timer !== undefined || batch.delivering) {
      return;
    }
    const timer = setTimeout(
      () => {
        batch.timer = undefined;
        this.#flush(conversationId, batch);
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    batch.timer = timer;
  }

  #flush(conversationId: string, batch: Batch): void {
    if (this.#closed || batch.delivering || batch.pending.length === 0) {
      return;
    }

    try {
      this.#tryFlush(conversationId, batch);
    } catch (error) {
      this.#warn(
        `[tasks] failed to deliver batched leader reports: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (batch.pending.length > 0) {
        this.#scheduleWithDelay(conversationId, batch, 1_000);
      }
    }
  }

  #remove(batch: Batch, matches: (item: LeaderReportInput) => boolean): void {
    const removed = batch.pending.filter((entry) => matches(entry.item));
    if (removed.length === 0) {
      return;
    }
    this.#discard?.(removed.map((entry) => entry.item));
    const entries = new Set(removed);
    batch.pending = batch.pending.filter((entry) => !entries.has(entry));
  }

  #tryFlush(conversationId: string, batch: Batch): void {
    this.#remove(batch, this.#isStale);
    if (batch.pending.length === 0) {
      this.#pruneBatchIfEmpty(conversationId, batch);
      return;
    }

    const resolved = this.#resolveTarget
      ? this.#resolveTarget(batch.target)
      : batch.target;
    if (resolved === null) {
      this.#remove(batch, () => true);
      this.#pruneBatchIfEmpty(conversationId, batch);
      return;
    }
    if (resolved.conversationId !== conversationId) {
      this.#migrateBatch(conversationId, batch, resolved);
      return;
    }
    batch.target = resolved;

    // A busy Leader is never interrupted: leave items pending with no timer until `notifySettled`.
    if (this.#isBusy(resolved)) {
      return;
    }

    const now = this.#now();
    this.#pruneDeliveries(batch, now);
    const rateDelay = this.#rateLimitDelay(batch, now);
    if (rateDelay > 0) {
      this.#scheduleWithDelay(conversationId, batch, rateDelay);
      return;
    }

    const pending = batch.pending;
    const items = pending.map((entry) => entry.item);
    batch.pending = [];
    batch.delivering = true;
    let delivered: LeaderDeliveryResult | undefined;
    try {
      delivered = this.#deliver(
        resolved,
        formatBatchedLeaderPayload(items),
        items,
      );
      if (!delivered) {
        throw new Error("Leader unavailable");
      }
      batch.deliveries.push(now);
    } finally {
      batch.delivering = false;
      if (!delivered && !this.#closed) {
        batch.pending.unshift(...pending);
      }
    }
    // Once committed, publication failures must never cause another delivery.
    this.#schedule(conversationId, batch);
    this.#pruneBatchIfEmpty(conversationId, batch);
    this.#onDelivered?.(delivered, resolved, items);
  }

  #migrateBatch(
    fromConversationId: string,
    fromBatch: Batch,
    toTarget: LeaderDeliveryTarget,
  ): void {
    const moved = fromBatch.pending;
    const inheritedDeliveries = fromBatch.deliveries;
    const toBatch = this.#getOrCreateBatch(toTarget, inheritedDeliveries);
    const waitingForIdle = this.#isWaitingForIdle(toBatch);
    toBatch.target = toTarget;
    for (const entry of moved) {
      this.#appendEntry(toBatch, entry.item);
    }
    // Keep the source intact if reading the new lane's durable window fails.
    fromBatch.pending = [];
    fromBatch.deliveries = [];
    this.#pruneBatchIfEmpty(fromConversationId, fromBatch);
    if (toBatch.pending.length === 0) {
      return;
    }
    if (waitingForIdle && this.#isBusySafe(toBatch.target)) {
      return;
    }
    this.#schedule(toTarget.conversationId, toBatch);
  }

  #pruneDeliveries(batch: Batch, now: number): void {
    if (this.#rateLimitWindowMs <= 0) {
      batch.deliveries.length = 0;
      return;
    }
    const cutoff = now - this.#rateLimitWindowMs;
    while (
      batch.deliveries.length > 0 &&
      (batch.deliveries[0] ?? 0) <= cutoff
    ) {
      batch.deliveries.shift();
    }
  }

  #rateLimitDelay(batch: Batch, now: number): number {
    if (this.#rateLimitMax <= 0 || this.#rateLimitWindowMs <= 0) {
      return 0;
    }
    if (batch.deliveries.length < this.#rateLimitMax) {
      return 0;
    }
    const oldest = batch.deliveries[0] ?? now;
    return Math.max(0, oldest + this.#rateLimitWindowMs - now);
  }

  #isBusySafe(target: LeaderDeliveryTarget): boolean {
    try {
      return this.#isBusy(target);
    } catch (error) {
      this.#warn(
        `[tasks] failed to inspect leader busy state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  #pruneBatchIfEmpty(conversationId: string, batch: Batch): void {
    if (
      batch.pending.length === 0 &&
      batch.timer === undefined &&
      !batch.delivering
    ) {
      this.#pruneDeliveries(batch, this.#now());
      if (batch.deliveries.length === 0) {
        this.#batches.delete(conversationId);
      }
    }
  }
}
