import type { MessageView } from "@yuki/client-contracts";

const hasOwn = Object.prototype.hasOwnProperty;

/** Compare a single element of a data array (e.g. `activity`, `process`, `attachments`, `blocks`) in O(1). */
function sameElementSummary(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  )
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length && i < 4; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!hasOwn.call(recA, key)) continue;
    countA++;
    if (!hasOwn.call(recB, key)) return false;
    const va = recA[key];
    const vb = recB[key];
    if (Object.is(va, vb)) continue;
    if (typeof va === "string" && typeof vb === "string") {
      if (va.length !== vb.length) return false;
      // Short metadata strings (id, status, type, name) compare exact; long outputs compare length + ends.
      if (va.length <= 128) {
        if (va !== vb) return false;
      } else if (
        va.charCodeAt(0) !== vb.charCodeAt(0) ||
        va.charCodeAt(va.length - 1) !== vb.charCodeAt(vb.length - 1)
      ) {
        return false;
      }
      continue;
    }
    if (Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      continue;
    }
    if (
      typeof va === "object" &&
      va !== null &&
      typeof vb === "object" &&
      vb !== null &&
      !Array.isArray(va) &&
      !Array.isArray(vb)
    ) {
      continue;
    }
    return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (hasOwn.call(recB, key)) countB++;
  }
  return countA === countB;
}

/** O(1) bounded shallow comparison for `MessageView.data` entries without `JSON.stringify`. */
function sameDataValue(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  )
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    if (a.length === 0) return true;
    // Small arrays of primitives (e.g. `woke`, `joined`) compare directly.
    if (a.length <= 8 && typeof a[0] !== "object") {
      for (let i = 0; i < a.length; i++) {
        if (!Object.is(a[i], b[i])) return false;
      }
      return true;
    }
    return (
      sameElementSummary(a[0], b[0]) &&
      (a.length === 1 || sameElementSummary(a[a.length - 1], b[b.length - 1]))
    );
  }
  if (Array.isArray(b)) return false;
  if (depth >= 2) return sameElementSummary(a, b);
  return sameDataRecord(
    a as Record<string, unknown>,
    b as Record<string, unknown>,
    depth + 1,
  );
}

function sameDataRecord(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  depth = 0,
): boolean {
  if (a === b) return true;
  let countA = 0;
  for (const key in a) {
    if (!hasOwn.call(a, key)) continue;
    countA++;
    if (!hasOwn.call(b, key)) return false;
    if (!sameDataValue(a[key], b[key], depth)) return false;
  }
  let countB = 0;
  for (const key in b) {
    if (hasOwn.call(b, key)) countB++;
  }
  return countA === countB;
}

/**
 * O(1) lightweight equality check for `MessageView` rows without full `JSON.stringify`.
 * Unchanged settled rows reuse their previous object reference so Web `<List>` preserves
 * measured heights and scroll position.
 */
export function sameMessage(a: MessageView, b: MessageView): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.conversationId !== b.conversationId ||
    a.seq !== b.seq ||
    a.kind !== b.kind ||
    a.author !== b.author ||
    a.agentId !== b.agentId ||
    a.status !== b.status ||
    a.revision !== b.revision ||
    a.rootMessageId !== b.rootMessageId ||
    a.replyToId !== b.replyToId ||
    a.createdAt !== b.createdAt ||
    a.updatedAt !== b.updatedAt ||
    a.text.length !== b.text.length ||
    a.thinking.length !== b.thinking.length ||
    a.mentions.length !== b.mentions.length
  )
    return false;
  if (a.text !== b.text || a.thinking !== b.thinking) return false;
  for (let i = 0; i < a.mentions.length; i++) {
    if (a.mentions[i] !== b.mentions[i]) return false;
  }
  return sameDataRecord(a.data, b.data);
}

/**
 * Keeps each message the object it was while nothing in it changes.
 *
 * The host sends a changed timeline whole, so every update parses every
 * message anew. On the web, nsh's `<List>` tells kept rows from replaced ones
 * by object identity alone (its native hosts match rows by `keyExtractor`):
 * given all new objects it replaces every row, forgets their measured
 * heights and lays the list out again from `estimatedItemSize`, moving the
 * scroll position with it. The page jumped each time a reply started or
 * ended. Handing the list the same objects again leaves only the rows that
 * did change to be replaced.
 */
export function keptMessages() {
  let kept = new Map<string, MessageView>();
  return (messages: MessageView[]) => {
    const next = new Map<string, MessageView>();
    const result = messages.map((message) => {
      const before = kept.get(message.id);
      const same =
        before !== undefined && sameMessage(before, message) ? before : message;
      next.set(message.id, same);
      return same;
    });
    kept = next;
    return result;
  };
}
