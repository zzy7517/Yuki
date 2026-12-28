import type { MessageStatus } from "@yuki/client-contracts";

export const IN_FLIGHT: readonly MessageStatus[] = [
  "queued",
  "working",
  "waiting_for_input",
  "stopping",
];

/** Statuses a reply has left for good. */
export const ENDED: ReadonlySet<MessageStatus> = new Set([
  "done",
  "failed",
  "stopped",
]);

export const IN_FLIGHT_SQL = `(${IN_FLIGHT.map((status) => `'${status}'`).join(", ")})`;
/** Only settled agent replies past the read cursor count in chat and task lists. */
export const UNREAD_REPLY_SQL = `author = 'agent' AND status IN (${[...ENDED].map((status) => `'${status}'`).join(", ")})`;

// Keep message.data predicates here. A worker report and its delivery to the
// originating chat are different rows and use different identifiers.
export const TASK_REPORT_SQL = "json_extract(m.data, '$.taskReport') = 1";
export const TASK_ID_SQL = "json_extract(data, '$.taskId')";
export const TASK_RESULT_SQL = `json_extract(data, '$.event') = 'task_result' AND ${TASK_ID_SQL} = ?`;

export const RUN_ID_SQL = "json_extract(data, '$.taskRunId')";
export const LAST_RUN_REPLY_SQL = `FROM message
  WHERE conversation_id = ? AND author = 'agent' AND ${RUN_ID_SQL} = ?
  ORDER BY seq DESC LIMIT 1`;

export const HAS_JOINED_REPLIES_SQL =
  "json_extract(data, '$.joinedReplies') IS NOT NULL";
/** Progress and steers folded into a task reply are part of that one reply. */
export const UNREAD_TASK_REPLY_SQL = `${UNREAD_REPLY_SQL}
  AND (root_message_id IS NOT id OR (
    json_extract(data, '$.progressForReplyId') IS NULL AND NOT ${HAS_JOINED_REPLIES_SQL}
  ))`;
export const CONTEXT_CLEARED_SQL =
  "json_extract(data, '$.event') = 'context_cleared'";
export const MENTION_WAKE_SQL = "json_extract(data, '$.wokeBy') = 'mention'";
