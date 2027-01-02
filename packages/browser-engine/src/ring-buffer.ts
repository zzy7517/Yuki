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

interface RingSlot<T> {
  seq: number;
  value: T;
  bytes: number;
}

export class RingBuffer<T> {
  readonly #maxItems: number;
  readonly #maxBytes: number | undefined;
  readonly #measureBytes: ((item: T) => number) | undefined;
  readonly #onEvict: ((item: T) => void) | undefined;
  #slots: (RingSlot<T> | undefined)[] = [];
  #head = 0;
  #count = 0;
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
    if (this.#count < this.#maxItems) {
      if (this.#count === this.#slots.length) {
        this.#grow();
      }
      const cap = this.#slots.length;
      let tail = this.#head + this.#count;
      if (tail >= cap) {
        tail -= cap;
      }
      this.#slots[tail] = { seq, value, bytes };
      this.#count += 1;
      this.#totalBytes += bytes;
    } else {
      // Buffer is already at maxItems: overwrite the oldest slot in place so
      // eviction callbacks observe the newly inserted entry and updated byte total.
      const slot = this.#slots[this.#head];
      this.#head += 1;
      if (this.#head === this.#slots.length) {
        this.#head = 0;
      }
      if (slot !== undefined) {
        const evicted = slot.value;
        this.#totalBytes += bytes - slot.bytes;
        slot.seq = seq;
        slot.value = value;
        slot.bytes = bytes;
        this.#droppedCount += 1;
        if (this.#onEvict !== undefined) {
          this.#onEvict(evicted);
        }
      } else {
        const prev = this.#head === 0 ? this.#slots.length - 1 : this.#head - 1;
        this.#slots[prev] = { seq, value, bytes };
        this.#totalBytes += bytes;
      }
    }
    this.#evictBytes();
    return seq;
  }

  /**
   * Re-measures a mutated entry already stored in the buffer and enforces byte caps.
   */
  public updateBytes(value: T): void {
    if (this.#measureBytes === undefined || this.#count === 0) {
      return;
    }
    const cap = this.#slots.length;
    let index = this.#head + this.#count - 1;
    if (index >= cap) {
      index -= cap;
    }
    for (let remaining = this.#count; remaining > 0; remaining -= 1) {
      const entry = this.#slots[index];
      if (entry !== undefined && entry.value === value) {
        const nextBytes = Math.max(0, this.#measureBytes(value));
        this.#totalBytes += nextBytes - entry.bytes;
        entry.bytes = nextBytes;
        this.#evictBytes();
        return;
      }
      index = index === 0 ? cap - 1 : index - 1;
    }
  }

  public currentSeq(): number {
    return this.#nextSeq - 1;
  }

  public size(): number {
    return this.#count;
  }

  public totalBytes(): number {
    return this.#totalBytes;
  }

  public droppedCount(): number {
    return this.#droppedCount;
  }

  public clear(): void {
    this.#slots.length = 0;
    this.#head = 0;
    this.#count = 0;
    this.#totalBytes = 0;
    this.#droppedCount = 0;
  }

  public list(limit?: number): T[] {
    if (this.#count === 0) {
      return [];
    }
    let start = 0;
    if (limit !== undefined) {
      const clamped = Math.max(0, Math.floor(limit));
      if (clamped === 0) {
        return [];
      }
      start = Math.max(0, this.#count - clamped);
    }
    return this.#sliceValues(start);
  }

  public since(seqExclusive: number): T[] {
    if (this.#count === 0) {
      return [];
    }
    const first = this.#slots[this.#head];
    if (first === undefined) {
      return [];
    }
    const lastSeq = first.seq + this.#count - 1;
    if (!(seqExclusive < lastSeq)) {
      return [];
    }
    const start =
      seqExclusive < first.seq ? 0 : Math.floor(seqExclusive) + 1 - first.seq;
    return this.#sliceValues(start);
  }

  public findLast(predicate: (item: T) => boolean): T | undefined {
    if (this.#count === 0) {
      return undefined;
    }
    const cap = this.#slots.length;
    let index = this.#head + this.#count - 1;
    if (index >= cap) {
      index -= cap;
    }
    for (let remaining = this.#count; remaining > 0; remaining -= 1) {
      const entry = this.#slots[index];
      if (entry !== undefined && predicate(entry.value)) {
        return entry.value;
      }
      index = index === 0 ? cap - 1 : index - 1;
    }
    return undefined;
  }

  #sliceValues(start: number): T[] {
    const outLength = this.#count - start;
    if (outLength <= 0) {
      return [];
    }
    const result: T[] = [];
    const cap = this.#slots.length;
    let index = this.#head + start;
    if (index >= cap) {
      index -= cap;
    }
    for (let remaining = outLength; remaining > 0; remaining -= 1) {
      const entry = this.#slots[index];
      if (entry !== undefined) {
        result.push(entry.value);
      }
      index += 1;
      if (index === cap) {
        index = 0;
      }
    }
    return result;
  }

  #grow(): void {
    const nextCap = Math.min(
      this.#maxItems,
      Math.max(16, this.#slots.length * 2),
    );
    const nextSlots: (RingSlot<T> | undefined)[] = Array.from({
      length: nextCap,
    });
    const oldCap = this.#slots.length;
    if (oldCap > 0) {
      let index = this.#head;
      for (let i = 0; i < this.#count; i += 1) {
        nextSlots[i] = this.#slots[index];
        index += 1;
        if (index === oldCap) {
          index = 0;
        }
      }
    }
    this.#slots = nextSlots;
    this.#head = 0;
  }

  #evictBytes(): void {
    if (this.#maxBytes !== undefined) {
      while (this.#count > 1 && this.#totalBytes > this.#maxBytes) {
        this.#shiftOne();
      }
    }
  }

  #shiftOne(): void {
    if (this.#count === 0) {
      return;
    }
    const removed = this.#slots[this.#head];
    this.#slots[this.#head] = undefined;
    this.#head += 1;
    if (this.#head === this.#slots.length) {
      this.#head = 0;
    }
    this.#count -= 1;
    if (removed !== undefined) {
      this.#totalBytes -= removed.bytes;
      this.#droppedCount += 1;
      if (this.#onEvict !== undefined) {
        this.#onEvict(removed.value);
      }
    }
  }
}
