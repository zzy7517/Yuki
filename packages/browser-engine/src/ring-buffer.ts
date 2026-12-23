/**
 * Bounded ring buffer supporting both item-count and approximate byte-size caps,
 * eviction callbacks (for keeping auxiliary lookup maps leak-free), byte
 * recomputation for mutable entries, and monotonic sequence cursors.
 */

export interface SequencedEntry<T> {
  readonly seq: number;
  readonly value: T;
  bytes: number;
}

export interface RingBufferOptions<T> {
  readonly maxItems: number;
  readonly maxBytes?: number;
  readonly measureBytes?: (item: T) => number;
  readonly onEvict?: (item: T) => void;
}

export class RingBuffer<T> {
  readonly #maxItems: number;
  readonly #maxBytes: number | undefined;
  readonly #measureBytes: ((item: T) => number) | undefined;
  readonly #onEvict: ((item: T) => void) | undefined;
  readonly #items: SequencedEntry<T>[] = [];
  #totalBytes = 0;
  #nextSeq = 1;
  #droppedCount = 0;

  public constructor(options: RingBufferOptions<T>) {
    this.#maxItems = Math.max(1, Math.floor(options.maxItems));
    this.#maxBytes =
      options.maxBytes !== undefined
        ? Math.max(1, Math.floor(options.maxBytes))
        : undefined;
    this.#measureBytes = options.measureBytes;
    this.#onEvict = options.onEvict;
  }

  public push(value: T): number {
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const bytes =
      this.#measureBytes !== undefined
        ? Math.max(0, this.#measureBytes(value))
        : 0;
    this.#items.push({ seq, value, bytes });
    this.#totalBytes += bytes;
    this.#evict();
    return seq;
  }

  /**
   * Re-measures a mutated entry already stored in the buffer and enforces byte caps.
   */
  public updateBytes(value: T): void {
    if (this.#measureBytes === undefined) {
      return;
    }
    for (let index = this.#items.length - 1; index >= 0; index -= 1) {
      const entry = this.#items[index];
      if (entry !== undefined && entry.value === value) {
        const nextBytes = Math.max(0, this.#measureBytes(value));
        this.#totalBytes += nextBytes - entry.bytes;
        entry.bytes = nextBytes;
        this.#evict();
        return;
      }
    }
  }

  public currentSeq(): number {
    return this.#nextSeq - 1;
  }

  public size(): number {
    return this.#items.length;
  }

  public totalBytes(): number {
    return this.#totalBytes;
  }

  public droppedCount(): number {
    return this.#droppedCount;
  }

  public clear(): void {
    this.#items.length = 0;
    this.#totalBytes = 0;
    this.#droppedCount = 0;
  }

  public list(limit?: number): T[] {
    if (limit === undefined) {
      return this.#items.map((entry) => entry.value);
    }
    const clamped = Math.max(0, Math.floor(limit));
    if (clamped === 0) {
      return [];
    }
    const start = Math.max(0, this.#items.length - clamped);
    return this.#items.slice(start).map((entry) => entry.value);
  }

  public since(seqExclusive: number): T[] {
    const result: T[] = [];
    for (const entry of this.#items) {
      if (entry.seq > seqExclusive) {
        result.push(entry.value);
      }
    }
    return result;
  }

  public findLast(predicate: (item: T) => boolean): T | undefined {
    for (let index = this.#items.length - 1; index >= 0; index -= 1) {
      const entry = this.#items[index];
      if (entry !== undefined && predicate(entry.value)) {
        return entry.value;
      }
    }
    return undefined;
  }

  #evict(): void {
    while (this.#items.length > this.#maxItems) {
      this.#shiftOne();
    }
    if (this.#maxBytes !== undefined) {
      while (this.#items.length > 1 && this.#totalBytes > this.#maxBytes) {
        this.#shiftOne();
      }
    }
  }

  #shiftOne(): void {
    const removed = this.#items.shift();
    if (removed !== undefined) {
      this.#totalBytes -= removed.bytes;
      this.#droppedCount += 1;
      if (this.#onEvict !== undefined) {
        this.#onEvict(removed.value);
      }
    }
  }
}
