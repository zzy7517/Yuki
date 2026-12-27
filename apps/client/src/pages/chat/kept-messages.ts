import type { MessageView } from "@yuki/client-contracts";

const hasOwn = Object.prototype.hasOwnProperty;

/** Exact zero-allocation recursive structural equality for plain JSON-like `MessageView.data`. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(b)) {
    return false;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!hasOwn.call(recA, key)) {
      continue;
    }
    countA++;
    if (!hasOwn.call(recB, key)) {
      return false;
    }
    if (!deepEqual(recA[key], recB[key])) {
      return false;
    }
  }
  let countB = 0;
  for (const key in recB) {
    if (hasOwn.call(recB, key)) {
      countB++;
    }
  }
  return countA === countB;
}

/**
 * Exact, zero-allocation equality check for `MessageView` rows without `JSON.stringify`.
 * Rejects changed rows in O(1) on scalar/length mismatches while guaranteeing no nested
 * mutation in `data` can silently freeze stale UI.
 */
export function sameMessage(a: MessageView, b: MessageView): boolean {
  if (a === b) {
    return true;
  }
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
  ) {
    return false;
  }
  if (a.text !== b.text || a.thinking !== b.thinking) {
    return false;
  }
  for (let i = 0; i < a.mentions.length; i++) {
    if (a.mentions[i] !== b.mentions[i]) {
      return false;
    }
  }
  return deepEqual(a.data, b.data);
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
  return (messages: MessageView[]): MessageView[] => {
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
