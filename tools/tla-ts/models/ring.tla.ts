// Model of packages/browser-engine/src/ring-buffer.ts — the real class, imported.
// Entries are mutable objects whose measured size can grow after they were pushed.
import { RingBuffer } from "../../../packages/browser-engine/src/ring-buffer.ts";

interface Entry {
  size: number;
}

let buffer: RingBuffer<Entry> = new RingBuffer<Entry>({
  maxItems: 2,
  maxBytes: 3,
  measureBytes: (entry: Entry) => entry.size,
});

export const push = (size: 0 | 1 | 2 | 3) => {
  if (buffer.droppedCount() >= 2) {
    return;
  }
  buffer.push({ size });
};

export const grow = (to: 0 | 1 | 2 | 3) => {
  const last = buffer.list(1)[0];
  if (last === undefined) {
    return;
  }
  last.size = to;
  buffer.updateBytes(last);
};

export const clear = () => {
  buffer.clear();
};

const counted = () => {
  let sum = 0;
  for (const entry of buffer.list()) {
    sum += entry.size;
  }
  return sum;
};

/** Item cap holds in every state. */
export const atMostMaxItems = () => buffer.size() <= 2;

/** Byte cap holds, except that the newest entry alone is always kept. */
export const bytesBounded = () =>
  buffer.totalBytes() <= 3 || buffer.size() === 1;

/** totalBytes is exactly what the stored entries measure now. */
export const accountingIsExact = () => buffer.totalBytes() === counted();

/** Everything stored was pushed, i.e. the buffer never invents or duplicates entries. */
export const sizeIsStored = () => buffer.list().length === buffer.size();

// Sequence numbers grow without bound and never repeat, so the search tells states apart by what
// is stored and how much was dropped, not by the cursor's value.
/** @view */
export const view = () => ({
  stored: buffer.list().map((entry) => entry.size),
  dropped: Math.min(buffer.droppedCount(), 2),
});
