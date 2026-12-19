/*
 * The records of a session as the daemon keeps them, for a host that comes back after the
 * connection went: a ring of the last so many bytes, each record with its `seq` as oar gave
 * it, so that `session.attach { afterSeq }` can send what the host has not seen. When the
 * ring has dropped what the host asks for, the attach is refused as a gap and the host
 * decides (a session opened anew, or an error); the session itself is not touched.
 *
 * Capped by bytes, not by count: a record is a line of text or a whole tool result, and five
 * thousand of the first are worth less than one of the second.
 */
import type { RawEvent } from "@botiverse/oar";
import { MAX_FRAME } from "../protocol";

/**
 * The most a record may take, as JSON, to go over the connection in one frame (`MAX_FRAME`), less
 * what the frame's own words take around it (`session.record`, its session and seq).
 */
const RECORD_MAX = MAX_FRAME - 1024;

/**
 * A record too large for the connection, as the host is given it in its place. The envelope is
 * kept — `seq` stays dense, and a host that comes back attaches past it as past any record — and
 * the body says it was left out. It is a frame of a type of this program's own with no events in
 * it, which no fold reads; its `native` says what the record was (its kind, its bytes).
 */
export function leftOut(record: RawEvent, bytes: number): RawEvent {
  const native: Record<string, unknown> = {
    leftOut: "too-large",
    bytes,
    kind: record.kind,
  };
  if (record.kind === "frame") {
    native.type = record.body.type;
  } else if (record.kind === "response") {
    native.requestId = record.requestId;
    native.body = record.body.kind;
  } else {
    native.id = record.id;
    native.direction = record.direction;
  }
  return {
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
    seq: record.seq,
    receivedAt: record.receivedAt,
    kind: "frame",
    body: {
      type: "yuki/record-left-out",
      native,
      events: [],
      elided: true,
    },
  } as unknown as RawEvent;
}

export class Ring {
  #records: RawEvent[] = [];
  #sizes: number[] = [];
  #bytes = 0;
  /** The seq of the first record kept; the ring is empty when `lastSeq < firstSeq`. */
  firstSeq = 0;
  lastSeq = -1;

  constructor(
    readonly maxBytes: number,
    /** Said of a record too large for the connection as it comes in: the one put in its place follows it in the ring. */
    readonly onLeftOut?: (seq: number, bytes: number, record: RawEvent) => void,
  ) {
    this.maxBytes = Math.max(1, maxBytes);
  }

  get bytes(): number {
    return this.#bytes;
  }

  get length(): number {
    return this.#records.length;
  }

  /** Add a record; true when the oldest ones were dropped for it to fit. */
  push(kept: RawEvent): boolean {
    let record = kept;
    let size = Buffer.byteLength(JSON.stringify(record), "utf8") + 16;
    // One too large for a frame of the connection would stop every record after it: it goes in
    // as the one the host can be told of.
    if (size > RECORD_MAX) {
      this.onLeftOut?.(record.seq, size, record);
      record = leftOut(record, size);
      size = Buffer.byteLength(JSON.stringify(record), "utf8") + 16;
    }
    this.#records.push(record);
    this.#sizes.push(size);
    this.#bytes += size;
    if (this.lastSeq < 0 || record.seq > this.lastSeq) {
      if (this.lastSeq < 0) {
        this.firstSeq = record.seq;
      }
      this.lastSeq = record.seq;
    }
    let dropped = false;
    while (this.#bytes > this.maxBytes && this.#records.length > 1) {
      const gone = this.#records.shift();
      this.#bytes -= this.#sizes.shift() ?? 0;
      if (gone !== undefined) {
        this.firstSeq = gone.seq + 1;
      }
      dropped = true;
    }
    return dropped;
  }

  /** Whether everything after `seq` is still here. */
  has(afterSeq: number): boolean {
    return this.#records.length === 0 || afterSeq + 1 >= this.firstSeq;
  }

  /** The record after `seq`, when the one that follows it is kept; undefined when there is none. */
  next(seq: number): RawEvent | undefined {
    const at = this.#indexOf(seq);
    return at === -1 ? undefined : this.#records[at];
  }

  /** Every record kept, in order. */
  all(): RawEvent[] {
    return [...this.#records];
  }

  /** Where the first record after `seq` is, or -1. */
  #indexOf(seq: number): number {
    // Records are kept in order of seq: a binary search, for a pump that asks record by record.
    let low = 0;
    let high = this.#records.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((this.#records[mid]?.seq ?? 0) <= seq) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low < this.#records.length ? low : -1;
  }

  forget(): void {
    this.#records = [];
    this.#sizes = [];
    this.#bytes = 0;
  }
}
