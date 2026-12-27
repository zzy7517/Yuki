import { createSessionKernel, type SessionKernel } from "@botiverse/oar/kernel";
import type { RawEvent, ControlResult } from "@botiverse/oar";

/** The daemon no longer has the records after `afterSeq`: the host must open the conversation again, not resume. */
export class GapError extends Error {
  constructor(
    readonly sessionId: string,
    readonly afterSeq: number,
    readonly earliestSeq: number | null,
  ) {
    super(
      `records after seq ${afterSeq} of session ${sessionId} are gone on the machine${earliestSeq === null ? "" : ` (earliest kept: ${earliestSeq})`}`,
    );
    this.name = "GapError";
  }
}

/** One session's stream as the host holds it: the machine's records, in a kernel of the host's own. */
export class Mirror {
  readonly kernel: SessionKernel;
  #lastSeq = -1;
  #waiters: (() => void)[] = [];
  #closed: { reason: string } | null = null;
  /**
   * While set, the first record this takes is the one numbered so: the stream is being read again
   * from the machine's start of it, and what comes of the session meanwhile was sent before that
   * began, and comes again in it.
   */
  #first: number | null;
  #seqOffset: number;
  #shifted: boolean;
  #kernelCount = 0;
  /** Records came with a seq past what was expected: never applied, and the session is not to be read on. */
  gap: GapError | null = null;

  constructor(
    readonly sessionId: string,
    /** The seq of the first record this is to take, for a stream read again from its start. */
    first: number | null = null,
  ) {
    this.#seqOffset = first ?? 0;
    this.#shifted = this.#seqOffset !== 0;
    // The kernel numbers locally from zero. Restore the daemon's numbering before
    // retention and observer delivery so persisted cursors still refer to the same events.
    const base = createSessionKernel(sessionId, (record) =>
      this.#seqOffset === 0
        ? record
        : { ...record, seq: record.seq + this.#seqOffset },
    );
    const baseRawEvents = base.rawEvents;
    // OAR 0.159+ seeks cursor replays by array index (`afterSeq + 1`), assuming
    // 0-based dense `seq`. `Mirror` restores daemon seqs starting at `first` (and
    // after `resync`), where `log[i].seq` can exceed `i`. When shifted, replay from
    // index 0 and filter by the restored `record.seq > cursor.afterSeq`.
    const rawEvents: SessionKernel["rawEvents"] = (observer, cursor) => {
      if (cursor === undefined || !this.#shifted) {
        return baseRawEvents(observer, cursor);
      }
      if (cursor.sessionId !== sessionId) {
        throw new Error(
          `cursor belongs to session ${cursor.sessionId}, not ${sessionId}`,
        );
      }
      let afterSeq = cursor.afterSeq;
      return baseRawEvents(
        (record) => {
          if (record.seq <= afterSeq) {
            return;
          }
          afterSeq = record.seq;
          observer(record);
        },
        { sessionId: cursor.sessionId, afterSeq: -1 },
      );
    };
    this.kernel = Object.assign(base, { rawEvents });
    this.#first = first;
  }

  /** Re-align this mirror to accept records starting at `earliestSeq` after a `session.gap`. */
  resync(earliestSeq: number): void {
    this.#seqOffset = earliestSeq - this.#kernelCount;
    if (this.#seqOffset !== 0) {
      this.#shifted = true;
    }
    this.#first = earliestSeq;
    this.gap = null;
    this.#wake();
  }

  /** The last record applied (-1 before the first). */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  get closed(): { reason: string } | null {
    return this.#closed;
  }

  /**
   * Replay one of the machine's records into the kernel: false for one already there, or one
   * before the first this takes; a throw for a hole.
   */
  apply(record: RawEvent): boolean {
    if (this.gap) {
      throw this.gap;
    }
    if (this.#first !== null) {
      if (record.seq !== this.#first) {
        return false;
      }
      this.#lastSeq = this.#first - 1;
      this.#first = null;
    }
    if (record.seq <= this.#lastSeq) {
      return false;
    }
    if (record.seq !== this.#lastSeq + 1) {
      this.gap = new GapError(this.sessionId, this.#lastSeq, record.seq);
      this.#wake();
      throw this.gap;
    }
    const at = {
      receivedAt: record.receivedAt,
      sessionId: record.sessionId,
      agentPath: record.agentPath,
      ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
      ...(record.kind === "request" ? { id: record.id } : {}),
    };
    if (record.kind === "frame") {
      this.kernel.frame(record.body, at);
    } else if (record.kind === "request") {
      this.kernel.request(record.direction, record.body, at);
    } else {
      this.kernel.respond(record.requestId, record.body, at);
    }
    this.#kernelCount += 1;
    this.#lastSeq = record.seq;
    this.#wake();
    return true;
  }

  /** The machine's stream ended for this session (it was disposed, or its process went). */
  markClosed(reason: string): void {
    this.#closed = { reason };
    this.#wake();
  }

  /** The request and response records of a control the machine's kernel recorded under `requestId`. */
  pair(requestId: string): ControlResult | null {
    const records = this.kernel.records();
    const request = records.find(
      (record: RawEvent): record is Extract<RawEvent, { kind: "request" }> =>
        record.kind === "request" && record.id === requestId,
    );
    const response = records.find(
      (record: RawEvent): record is Extract<RawEvent, { kind: "response" }> =>
        record.kind === "response" && record.requestId === requestId,
    );
    return request === undefined || response === undefined
      ? null
      : { request, response };
  }

  /** Resolves once the pair is there: the daemon answers a control after the records it is read off, so it is, as a rule. */
  async pairWhen(
    requestId: string,
    ms = 30_000,
  ): Promise<ControlResult | null> {
    return this.#wait(() => this.pair(requestId), ms);
  }

  /** Resolves once every record up to `seq` is applied (at once when they already are). */
  async until(seq: number, ms = 30_000, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.#wait(
      () => true,
      ms,
      () => this.#lastSeq >= seq || this.#closed !== null || this.gap !== null,
      signal,
    );
    signal?.throwIfAborted();
    if (this.gap) {
      throw this.gap;
    }
    if (this.#lastSeq < seq) {
      throw new Error(
        this.#closed?.reason ??
          `timed out replaying session ${this.sessionId} through record ${seq}`,
      );
    }
  }

  async #wait<T>(
    read: () => T,
    ms: number,
    done: () => boolean = () => read() !== null,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (done()) {
      return read();
    }
    return new Promise<T | null>((resolve) => {
      const finish = (result: T | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.#waiters = this.#waiters.filter((entry) => entry !== check);
        resolve(result);
      };
      const cancel = (): void => {
        finish(null);
      };
      const timer = setTimeout(cancel, ms);
      signal?.addEventListener("abort", cancel, { once: true });
      const check = (): void => {
        if (!done()) {
          this.#waiters.push(check);
          return;
        }
        finish(read());
      };
      this.#waiters.push(check);
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }
}
