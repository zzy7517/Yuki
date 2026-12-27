import type { SessionRecord } from "./record";

/**
 * The chat a session's spending and changes are said of: its own, or — for an instance of an
 * agent's context in a project, which is no chat's own — the one its turn under way speaks in.
 */
export function spokeIn(record: SessionRecord): string | null {
  return record.spokeIn ?? record.conversationId;
}
