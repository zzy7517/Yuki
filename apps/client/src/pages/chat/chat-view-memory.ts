import { getLru, setLru } from "../../services/bounded-lru";

/**
 * Bounded per-conversation view memory (scroll anchor + explicit process fold state)
 * keyed by host origin and conversation id.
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
  if (existing) {
    return existing;
  }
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
  if (!entry) {
    return;
  }
  entry.scroll = undefined;
  if (entry.processFolds.size === 0) {
    memory.delete(scope);
  }
}

export function getProcessFolds(
  scope: string,
  messageId: string,
): Record<number, boolean> | undefined {
  const entry = getLru(memory, scope);
  if (!entry) {
    return undefined;
  }
  const folds = getLru(entry.processFolds, messageId);
  return folds ? { ...folds } : undefined;
}

export function setProcessFold(
  scope: string,
  messageId: string,
  ordinals: readonly number[],
  open: boolean,
): Record<number, boolean> {
  const entry = ensureEntry(scope);
  const existing = getLru(entry.processFolds, messageId);
  const next = { ...existing };
  for (const ordinal of ordinals) {
    next[ordinal] = open;
  }
  setLru(entry.processFolds, messageId, next, MAX_PROCESS_FOLD_MESSAGES);
  return next;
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
