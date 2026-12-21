/*
 * Host-level guardrails for Worker-to-Worker `message_worker` traffic: stops duplicate spam,
 * rapid sender bursts, and two-way ping-pong loops deterministically across projects and hosts.
 */

/** Rolling window for per-sender burst limits. */
export const WORKER_MESSAGE_BURST_WINDOW_MS = 60_000;
/** Rolling window for duplicate and pair ping-pong loop limits. */
export const WORKER_MESSAGE_PAIR_WINDOW_MS = 5 * 60_000;
/** Maximum messages one Worker may send to the same target within the burst window. */
export const WORKER_MESSAGE_MAX_PER_TARGET = 3;
/** Maximum messages one Worker may send across all targets within the burst window. */
export const WORKER_MESSAGE_MAX_PER_SENDER = 6;
/** Maximum total messages exchanged between any pair of Workers within the pair window (2 round trips). */
export const WORKER_MESSAGE_MAX_PAIR_EXCHANGES = 4;

interface SentMessage {
  id: number;
  from: string;
  to: string;
  pair: string;
  normalizedBody: string;
  at: number;
}

const normalizeBody = (body: string): string =>
  body.trim().replace(/\s+/g, " ");

const pairKey = (a: string, b: string): string =>
  a < b ? `${a}\0${b}` : `${b}\0${a}`;

/**
 * Tracks recent Worker-to-Worker messages across the host and deterministically refuses
 * duplicates, rapid bursts, and ping-pong loops.
 */
export class WorkerMessageGuard {
  readonly #now: () => number;
  readonly #records: SentMessage[] = [];
  #nextId = 1;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /**
   * Check limits and reserve a send slot synchronously before posting.
   * Returns a rollback callback if posting subsequently fails.
   */
  claim(
    sourceTaskId: string,
    targetTaskId: string,
    body: string,
    targetNumber: number,
  ): () => void {
    const at = this.#now();
    this.#prune(at);

    const normalizedBody = normalizeBody(body);
    const pair = pairKey(sourceTaskId, targetTaskId);
    const burstCutoff = at - WORKER_MESSAGE_BURST_WINDOW_MS;
    const pairCutoff = at - WORKER_MESSAGE_PAIR_WINDOW_MS;

    let senderTotal = 0;
    let senderToTarget = 0;
    let pairCount = 0;
    let lastSameDirection: SentMessage | undefined;

    for (const entry of this.#records) {
      if (entry.at >= burstCutoff && entry.from === sourceTaskId) {
        senderTotal += 1;
        if (entry.to === targetTaskId) senderToTarget += 1;
      }
      if (entry.at >= pairCutoff && entry.pair === pair) {
        pairCount += 1;
        if (entry.from === sourceTaskId && entry.to === targetTaskId)
          lastSameDirection = entry;
      }
    }

    if (
      lastSameDirection !== undefined &&
      lastSameDirection.normalizedBody === normalizedBody
    )
      throw new Error(
        `Duplicate message to #${targetNumber} was already sent recently; wait for a reply instead of resending.`,
      );

    if (senderToTarget >= WORKER_MESSAGE_MAX_PER_TARGET)
      throw new Error(
        `Rate limit reached: too many messages sent to #${targetNumber} in a short time. Wait before sending another.`,
      );

    if (senderTotal >= WORKER_MESSAGE_MAX_PER_SENDER)
      throw new Error(
        "Rate limit reached: too many Worker messages sent in a short time. Wait before sending another.",
      );

    if (pairCount >= WORKER_MESSAGE_MAX_PAIR_EXCHANGES)
      throw new Error(
        `Ping-pong limit reached between this task and #${targetNumber}. Pause messaging to avoid a loop; use get_task or ask_user if coordination is still needed.`,
      );

    const id = this.#nextId++;
    this.#records.push({
      id,
      from: sourceTaskId,
      to: targetTaskId,
      pair,
      normalizedBody,
      at,
    });

    return () => {
      const index = this.#records.findIndex((entry) => entry.id === id);
      if (index !== -1) this.#records.splice(index, 1);
    };
  }

  #prune(now: number): void {
    const cutoff =
      now -
      Math.max(WORKER_MESSAGE_BURST_WINDOW_MS, WORKER_MESSAGE_PAIR_WINDOW_MS);
    while (this.#records.length > 0 && this.#records[0]!.at < cutoff)
      this.#records.shift();
  }
}
