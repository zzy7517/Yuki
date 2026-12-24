import { context } from "nsh";
import { getLru, setLru } from "../../services/bounded-lru";
import type { Layout } from "../../components";

/**
 * Bounded per-conversation view memory (scroll anchor + explicit process fold state)
 * and bounded keep-alive slot pool for zero-flash conversation switching.
 */

export interface ChatScrollMemory {
  atEnd: boolean;
  anchorId?: string | undefined;
  offset?: number | undefined;
}

export interface ChatViewMemoryEntry {
  scroll?: ChatScrollMemory | undefined;
  /** Explicit user process-fold overrides keyed by messageId -> segmentOrdinal -> open. */
  processFolds: Map<string, Record<number, boolean>>;
}

/** Max conversations remembered in memory during a session. */
export const MAX_VIEW_MEMORY_CHATS = 64;
/** Max messages per conversation whose explicit process fold overrides are kept. */
export const MAX_PROCESS_FOLD_MESSAGES = 100;

/** Bounded DOM keep-alive slot limits per layout. */
export const DESKTOP_CHAT_KEEP_ALIVE_LIMIT = 4;
export const TABLET_CHAT_KEEP_ALIVE_LIMIT = 3;
export const PHONE_CHAT_KEEP_ALIVE_LIMIT = 1;

export function keepAliveLimitFor(layout: Layout): number {
  if (layout === "phone") return PHONE_CHAT_KEEP_ALIVE_LIMIT;
  if (layout === "tablet") return TABLET_CHAT_KEEP_ALIVE_LIMIT;
  return DESKTOP_CHAT_KEEP_ALIVE_LIMIT;
}

/**
 * Reactive context indicating whether the enclosing conversation slot is currently active
 * (visible on screen). Defaults to `() => true` for standalone conversations and tests.
 */
export const ChatActive = context<() => boolean>(() => true);

/** Whether the current conversation slot is active (visible, not frozen offscreen). */
export function useChatActive(): boolean {
  return ChatActive()();
}

/** Build a host-scoped memory key so switching hosts never leaks scroll or fold state. */
export function chatViewScope(
  origin: string | undefined,
  conversationId: string,
): string {
  return `${origin ?? ""}\0${conversationId}`;
}

const memory = new Map<string, ChatViewMemoryEntry>();

function ensureEntry(scope: string): ChatViewMemoryEntry {
  const existing = getLru(memory, scope);
  if (existing) return existing;
  const created: ChatViewMemoryEntry = { processFolds: new Map() };
  setLru(memory, scope, created, MAX_VIEW_MEMORY_CHATS);
  return created;
}

export function getChatScrollMemory(
  scope: string,
): ChatScrollMemory | undefined {
  return getLru(memory, scope)?.scroll;
}

export function setChatScrollMemory(
  scope: string,
  scroll: ChatScrollMemory,
): void {
  const entry = ensureEntry(scope);
  entry.scroll = scroll.atEnd
    ? { atEnd: true }
    : {
        atEnd: false,
        anchorId: scroll.anchorId,
        offset: scroll.offset ?? 0,
      };
}

export function clearChatScrollMemory(scope: string): void {
  const entry = memory.get(scope);
  if (!entry) return;
  entry.scroll = undefined;
  if (entry.processFolds.size === 0) memory.delete(scope);
}

export function getProcessFolds(
  scope: string,
  messageId: string,
): Record<number, boolean> | undefined {
  const entry = getLru(memory, scope);
  if (!entry) return undefined;
  const folds = getLru(entry.processFolds, messageId);
  return folds ? { ...folds } : undefined;
}

export function setProcessFold(
  scope: string,
  messageId: string,
  ordinal: number,
  open: boolean,
): void {
  const entry = ensureEntry(scope);
  const existing = getLru(entry.processFolds, messageId);
  const next: Record<number, boolean> = existing
    ? { ...existing, [ordinal]: open }
    : { [ordinal]: open };
  setLru(entry.processFolds, messageId, next, MAX_PROCESS_FOLD_MESSAGES);
}

export function forgetChatViewMemory(scope: string): void {
  memory.delete(scope);
}

export function clearChatViewMemory(): void {
  memory.clear();
}

export function chatViewMemorySize(): number {
  return memory.size;
}

/**
 * Pure bounded LRU pool that maintains:
 * - `slots`: mounted conversation ids in STABLE DOM order (re-selecting an already-mounted
 *   slot never reorders `slots`, avoiding DOM node re-insertion that resets native `scrollTop`).
 * - `recency`: oldest-to-newest access order used strictly for capacity eviction.
 */
export interface KeepAlivePoolState {
  readonly slots: readonly string[];
  readonly recency: readonly string[];
}

export const EMPTY_KEEP_ALIVE_POOL: KeepAlivePoolState = {
  slots: [],
  recency: [],
};

function touchRecency(recency: readonly string[], id: string): string[] {
  const next = recency.filter((item) => item !== id);
  next.push(id);
  return next;
}

/**
 * Activate `id` inside a bounded keep-alive pool of size `limit`.
 * Returns the exact same `slots` array reference when `id` is already mounted and within capacity.
 */
export function activateKeepAliveSlot(
  state: KeepAlivePoolState,
  id: string,
  limit: number,
): KeepAlivePoolState {
  const cap = Math.max(1, Math.floor(limit));
  if (!id) return resizeKeepAlivePool(state, cap);

  const alreadyMounted = state.slots.includes(id);
  const recency = touchRecency(state.recency, id);

  if (alreadyMounted && state.slots.length <= cap) {
    return { slots: state.slots, recency };
  }

  let nextSlots = alreadyMounted ? [...state.slots] : [...state.slots, id];
  const nextRecency = [...recency];

  while (nextSlots.length > cap) {
    const evictIndex = nextRecency.findIndex((candidate) => candidate !== id);
    if (evictIndex < 0) break;
    const [evicted] = nextRecency.splice(evictIndex, 1);
    nextSlots = nextSlots.filter((slotId) => slotId !== evicted);
  }

  return { slots: nextSlots, recency: nextRecency };
}

/** Evict a specific conversation id (e.g. archived, deleted, unavailable, or abandoned draft). */
export function evictKeepAliveSlot(
  state: KeepAlivePoolState,
  id: string,
): KeepAlivePoolState {
  if (!id || !state.slots.includes(id)) return state;
  return {
    slots: state.slots.filter((slotId) => slotId !== id),
    recency: state.recency.filter((slotId) => slotId !== id),
  };
}

/** Keep only slots matching `predicate` (e.g. drop removed chats on host update). */
export function pruneKeepAliveSlots(
  state: KeepAlivePoolState,
  keep: (id: string) => boolean,
): KeepAlivePoolState {
  if (state.slots.every(keep)) return state;
  return {
    slots: state.slots.filter(keep),
    recency: state.recency.filter(keep),
  };
}

/** Shrink the pool when layout changes (e.g. desktop -> phone), keeping `pinnedId` if present. */
export function resizeKeepAlivePool(
  state: KeepAlivePoolState,
  limit: number,
  pinnedId?: string,
): KeepAlivePoolState {
  const cap = Math.max(1, Math.floor(limit));
  if (state.slots.length <= cap) return state;
  const nextRecency = [...state.recency];
  let nextSlots = [...state.slots];
  while (nextSlots.length > cap) {
    const evictIndex = nextRecency.findIndex(
      (candidate) => candidate !== pinnedId,
    );
    const removeAt = evictIndex >= 0 ? evictIndex : 0;
    const [evicted] = nextRecency.splice(removeAt, 1);
    nextSlots = nextSlots.filter((slotId) => slotId !== evicted);
  }
  return { slots: nextSlots, recency: nextRecency };
}
