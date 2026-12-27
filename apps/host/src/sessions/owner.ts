/**
 * Resolve host-side owner metadata (agent, task, or ordinary conversation) for a persisted session row.
 * Shared by `SshHosts.sessions` and `MachineResourceService` so both read the same SQL join.
 */
import {
  type Store,
  sqlText,
  sqlNullableText,
  sqlNullableNumber,
  rowOf,
} from "@yuki/host-core/store";

export interface SessionOwnerMeta {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string | null;
  readonly taskId: string | null;
  readonly taskNumber: number | null;
  readonly taskTitle: string | null;
  readonly conversationId: string | null;
  readonly conversationTitle: string | null;
}

export function lookupSessionOwner(
  store: Store,
  sessionId: string | null | undefined,
): SessionOwnerMeta | undefined {
  if (sessionId === null || sessionId === undefined || sessionId === "") {
    return undefined;
  }
  const row = store.readOne(
    rowOf({
      id: sqlText,
      agent_id: sqlText,
      agent_name: sqlNullableText,
      task_id: sqlNullableText,
      task_number: sqlNullableNumber,
      task_title: sqlNullableText,
      conversation_id: sqlNullableText,
      conversation_title: sqlNullableText,
    }),
    `SELECT s.id,
            s.agent_id,
            a.name AS agent_name,
            COALESCE(c.task_id, c.workspace_task_id, s.task_id) AS task_id,
            t.number AS task_number,
            t.title AS task_title,
            COALESCE(
              CASE
                WHEN c.id IS NOT NULL AND c.workspace_task_id IS NULL THEN c.id
                ELSE NULL
              END,
              (
                SELECT p.conversation_id FROM participant p
                  JOIN conversation own ON own.id = p.conversation_id
                 WHERE p.session_id = s.id
                   AND own.scope != 'task'
                   AND own.workspace_task_id IS NULL
                   AND own.deleted_at IS NULL
                 ORDER BY own.main DESC, own.archived, own.created_at LIMIT 1
              )
            ) AS conversation_id,
            COALESCE(
              CASE
                WHEN c.id IS NOT NULL AND c.workspace_task_id IS NULL THEN c.name
                ELSE NULL
              END,
              (
                SELECT own.name FROM participant p
                  JOIN conversation own ON own.id = p.conversation_id
                 WHERE p.session_id = s.id
                   AND own.scope != 'task'
                   AND own.workspace_task_id IS NULL
                   AND own.deleted_at IS NULL
                 ORDER BY own.main DESC, own.archived, own.created_at LIMIT 1
              )
            ) AS conversation_title
       FROM session s
       LEFT JOIN agent a ON a.id = s.agent_id
       LEFT JOIN conversation c ON c.id = s.conversation_id AND c.deleted_at IS NULL
       LEFT JOIN task t ON t.id = COALESCE(c.task_id, c.workspace_task_id, s.task_id)
      WHERE s.id = ?`,
    sessionId,
  );
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    taskId: row.task_id,
    taskNumber: row.task_number === null ? null : Number(row.task_number),
    taskTitle: row.task_title,
    conversationId: row.conversation_id,
    conversationTitle: row.conversation_title,
  };
}
