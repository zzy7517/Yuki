import type { Store } from "@yuki/host-core/store";

/** Use the stored mark on attachment, zero for a fresh session, or the restored
 * instance's mark on a project context switch. Update both fields atomically. */
export function bindParticipantSession(
  store: Store,
  {
    conversationId,
    agentId,
    sessionId,
    lastSeq,
  }: {
    conversationId: string;
    agentId: string;
    sessionId: string;
    lastSeq: number | "keep";
  },
): void {
  store.run(
    `UPDATE participant SET session_id = ?, last_seq = COALESCE(?, last_seq)
      WHERE conversation_id = ? AND agent_id = ?`,
    sessionId,
    lastSeq === "keep" ? null : lastSeq,
    conversationId,
    agentId,
  );
}
