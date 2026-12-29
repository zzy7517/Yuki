/*
 * The records of a session as the daemon keeps them, for a host that comes back after the
 * connection went: a hot in-memory ring backed by an optional segmented disk WAL journal, each
 * record with its `seq` as oar gave it, so that `session.attach { afterSeq }` can send what the
 * host has not seen. When both memory and disk have dropped what the host asks for, the attach is
 * refused as a gap and the host decides (re-sync or error); the session itself is not touched.
 *
 * Capped by bytes, not by count: a record is a line of text or a whole tool result, and five
 * thousand of the first are worth less than one of the second.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { Seat } from "@yuki/runtimes";
import { MAX_FRAME } from "@yuki/remote-protocol";

type RawEvent = ReturnType<
  Awaited<ReturnType<Seat["runtime"]["session"]>>["records"]
>[number];

/**
 * The most a record may take, as JSON, to go over the connection in one frame (`MAX_FRAME`), less
 * what the frame's own words take around it (`session.record`, its session and seq).
 */
const RECORD_MAX = MAX_FRAME - 1024;
const DEFAULT_SEGMENT_BYTES = 4 * 1024 * 1024;

export interface JournalOptions {
  /** Directory dedicated to this session's WAL segments. */
  readonly dir: string;
  /** Maximum retained bytes across all disk segments (0 disables disk persistence). */
  readonly maxBytes: number;
  /** Target max bytes per segment file before rotating. */
  readonly segmentBytes?: number;
}

interface DiskSegment {
  readonly file: string;
  readonly firstSeq: number;
  lastSeq: number;
  bytes: number;
}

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

/** Clean up orphaned session journal directories left behind by a previous crashed daemon. */
export function sweepJournals(
  journalRoot: string,
  keepDirs: ReadonlySet<string> = new Set(),
): void {
  if (!existsSync(journalRoot)) {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(journalRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (keepDirs.has(name)) {
      continue;
    }
    try {
      rmSync(join(journalRoot, name), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export class Ring {
  #records: RawEvent[] = [];
  #sizes: number[] = [];
  #bytes = 0;
  #memoryFirstSeq = 0;
  readonly #journal: {
    readonly dir: string;
    readonly maxBytes: number;
    readonly segmentBytes: number;
  } | null;
  #journalReady = false;
  #segments: DiskSegment[] = [];
  #diskBytes = 0;
  #cachedSegment: { file: string; records: RawEvent[] } | null = null;
  /** The seq of the first record kept (across memory and disk); empty when `lastSeq < firstSeq`. */
  firstSeq = 0;
  lastSeq = -1;

  constructor(
    readonly maxBytes: number,
    /** Said of a record too large for the connection as it comes in: the one put in its place follows it in the ring. */
    readonly onLeftOut?: (seq: number, bytes: number, record: RawEvent) => void,
    journal?: JournalOptions,
  ) {
    this.maxBytes = Math.max(1, maxBytes);
    this.#journal =
      journal !== undefined && journal.maxBytes > 0
        ? {
            dir: journal.dir,
            maxBytes: Math.max(1, journal.maxBytes),
            segmentBytes: Math.max(
              1024,
              Math.min(
                journal.segmentBytes ?? DEFAULT_SEGMENT_BYTES,
                journal.maxBytes,
              ),
            ),
          }
        : null;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get diskBytes(): number {
    return this.#diskBytes;
  }

  get length(): number {
    return this.#records.length;
  }

  /** Add a record; true when the oldest retained records were dropped for it to fit. */
  push(kept: RawEvent): boolean {
    let record = kept;
    let json = JSON.stringify(record);
    let size = Buffer.byteLength(json, "utf8") + 16;
    // One too large for a frame of the connection would stop every record after it: it goes in
    // as the one the host can be told of.
    if (size > RECORD_MAX) {
      this.onLeftOut?.(record.seq, size, record);
      record = leftOut(record, size);
      json = JSON.stringify(record);
      size = Buffer.byteLength(json, "utf8") + 16;
    }
    this.#records.push(record);
    this.#sizes.push(size);
    this.#bytes += size;
    if (this.lastSeq < 0 || record.seq > this.lastSeq) {
      if (this.lastSeq < 0) {
        this.firstSeq = record.seq;
        this.#memoryFirstSeq = record.seq;
      }
      this.lastSeq = record.seq;
    }
    let droppedFromMemory = false;
    while (this.#bytes > this.maxBytes && this.#records.length > 1) {
      const gone = this.#records.shift();
      this.#bytes -= this.#sizes.shift() ?? 0;
      if (gone !== undefined) {
        this.#memoryFirstSeq = gone.seq + 1;
      }
      droppedFromMemory = true;
    }
    if (this.#journal === null) {
      if (droppedFromMemory) {
        this.firstSeq = this.#memoryFirstSeq;
      }
      return droppedFromMemory;
    }
    const droppedFromDisk = this.#appendDisk(record, `${json}\n`);
    this.#recomputeFirstSeq();
    return droppedFromDisk;
  }

  /** Whether everything after `seq` is still here (in memory or on disk). */
  has(afterSeq: number): boolean {
    return this.lastSeq < 0 || afterSeq + 1 >= this.firstSeq;
  }

  /** The record after `seq`, when the one that follows it is kept; undefined when there is none. */
  next(seq: number): RawEvent | undefined {
    if (this.lastSeq < 0 || seq >= this.lastSeq) {
      return undefined;
    }
    if (this.#records.length > 0 && seq + 1 >= this.#memoryFirstSeq) {
      const at = this.#indexOf(this.#records, seq);
      return at === -1 ? undefined : this.#records[at];
    }
    if (this.#journal === null || seq + 1 < this.firstSeq) {
      return undefined;
    }
    const segment = this.#segments.find(
      (one) => one.lastSeq > seq && one.firstSeq <= this.lastSeq,
    );
    if (segment === undefined) {
      const at = this.#indexOf(this.#records, seq);
      return at === -1 ? undefined : this.#records[at];
    }
    const records = this.#loadSegment(segment.file);
    const at = this.#indexOf(records, seq);
    if (at !== -1) {
      return records[at];
    }
    // Fall back to memory if the record lives in the hot ring.
    const memAt = this.#indexOf(this.#records, seq);
    return memAt === -1 ? undefined : this.#records[memAt];
  }

  /** Every record kept, in order (disk segments preceding the hot ring, then hot ring). */
  all(): RawEvent[] {
    if (this.#segments.length === 0) {
      return [...this.#records];
    }
    const out: RawEvent[] = [];
    for (const segment of this.#segments) {
      if (segment.firstSeq >= this.#memoryFirstSeq) {
        break;
      }
      for (const record of this.#loadSegment(segment.file)) {
        if (record.seq < this.#memoryFirstSeq) {
          out.push(record);
        }
      }
    }
    out.push(...this.#records);
    return out;
  }

  /** Where the first record after `seq` is, or -1. */
  #indexOf(records: readonly RawEvent[], seq: number): number {
    // Records are kept in order of seq: a binary search, for a pump that asks record by record.
    let low = 0;
    let high = records.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((records[mid]?.seq ?? 0) <= seq) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low < records.length ? low : -1;
  }

  #appendDisk(record: RawEvent, line: string): boolean {
    const journal = this.#journal;
    if (journal === null) {
      return false;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    try {
      if (!this.#journalReady) {
        rmSync(journal.dir, { recursive: true, force: true });
        mkdirSync(journal.dir, { recursive: true, mode: 0o700 });
        this.#journalReady = true;
      }
      let current = this.#segments.at(-1);
      if (
        current === undefined ||
        (current.bytes > 0 && current.bytes + lineBytes > journal.segmentBytes)
      ) {
        current = {
          file: join(
            journal.dir,
            `seg-${String(record.seq).padStart(12, "0")}.jsonl`,
          ),
          firstSeq: record.seq,
          lastSeq: record.seq,
          bytes: 0,
        };
        this.#segments.push(current);
      }
      appendFileSync(current.file, line, { mode: 0o600 });
      current.lastSeq = record.seq;
      current.bytes += lineBytes;
      this.#diskBytes += lineBytes;
      if (this.#cachedSegment?.file === current.file) {
        this.#cachedSegment.records.push(record);
      }
    } catch {
      // Disk write error: fall back gracefully to in-memory retention boundary.
      this.firstSeq = this.#memoryFirstSeq;
      return false;
    }
    let dropped = false;
    while (this.#diskBytes > journal.maxBytes && this.#segments.length > 1) {
      const oldest = this.#segments.shift();
      if (oldest === undefined) {
        break;
      }
      this.#diskBytes -= oldest.bytes;
      if (this.#cachedSegment?.file === oldest.file) {
        this.#cachedSegment = null;
      }
      try {
        unlinkSync(oldest.file);
      } catch {
        // Already removed.
      }
      dropped = true;
    }
    return dropped;
  }

  #recomputeFirstSeq(): void {
    const oldestDisk = this.#segments[0]?.firstSeq;
    if (oldestDisk === undefined) {
      this.firstSeq = this.#memoryFirstSeq;
    } else {
      this.firstSeq = Math.min(oldestDisk, this.#memoryFirstSeq);
    }
  }

  #loadSegment(file: string): RawEvent[] {
    if (this.#cachedSegment?.file === file) {
      return this.#cachedSegment.records;
    }
    const records: RawEvent[] = [];
    try {
      const text = readFileSync(file, "utf8");
      for (const line of text.split("\n")) {
        if (line === "") {
          continue;
        }
        records.push(JSON.parse(line) as RawEvent);
      }
    } catch {
      return [];
    }
    this.#cachedSegment = { file, records };
    return records;
  }

  forget(): void {
    this.#records = [];
    this.#sizes = [];
    this.#bytes = 0;
    this.#segments = [];
    this.#diskBytes = 0;
    this.#cachedSegment = null;
    if (this.#journal !== null) {
      try {
        rmSync(this.#journal.dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
      this.#journalReady = false;
    }
  }
}
