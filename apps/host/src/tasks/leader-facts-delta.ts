/*
 * Bounded per-Leader-conversation incremental task facts delta (`<project_facts_delta>`).
 *
 * Injects recent task changes (direct user<->Worker exchanges, status transitions, `finish_task`
 * reports, blocks/questions, run failures) into a Global Leader's user-triggered turn without
 * proactively waking the Leader:
 * - Persists per-`(conversation_id, task_id)` cursors in `leader_task_cursor`.
 * - Advances cursors only when `commit()` runs (runtime started the turn), stopping strictly
 *   ahead of any in-flight Worker reply (`queued`/`working`/`waiting_for_input`/`stopping`).
 * - Leaves tasks deferred by Top-K or character budget at their prior cursor for the next turn.
 */
import {
  IN_FLIGHT_SQL,
  TASK_RESULT_SQL,
} from "../conversations/message-queries";
import { taskMessageMeta } from "@yuki/client-contracts";
import {
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
  sqlNullableText,
  sqlNullableNumber,
} from "@yuki/host-core/store";
import { clipWords } from "@yuki/host-core/text";

export const MAX_DELTA_TASKS = 8;
export const MAX_DELTA_CHARS = 4096;
export const MAX_DIRECT_EXCHANGES_PER_TASK = 3;
export const MAX_EXCERPT_CHARS = 240;
export const DELTA_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_CANDIDATE_SCAN = 200;
const MAX_MESSAGES_PER_TASK = 24;
const NOTABLE_INITIAL_STATUSES = new Set([
  "in_review",
  "blocked",
  "done",
  "cancelled",
]);

const CANDIDATE_SELECT = `
  SELECT t.id, t.number, t.title, t.status, p.name AS project_name,
         t.archived_at, t.updated_at, c.id AS exec_chat_id,
         COALESCE((
           SELECT MAX(m.seq) FROM message m
            WHERE m.conversation_id = c.id
              AND m.seq < COALESCE((
                SELECT MIN(f.seq) FROM message f
                 WHERE f.conversation_id = c.id AND f.status IN ${IN_FLIGHT_SQL}
              ), 9223372036854775807)
         ), 0) AS settled_msg_seq,
         COALESCE((SELECT MAX(m.updated_at) FROM message m WHERE m.conversation_id = c.id), 0) AS latest_msg_at,
         COALESCE((
           SELECT a.created_at FROM task_activity a
            WHERE a.task_id = t.id ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
         ), 0) AS latest_activity_at,
         (
           SELECT a.id FROM task_activity a
            WHERE a.task_id = t.id ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
         ) AS latest_activity_id,
         (
           SELECT r.status FROM task_run r
            WHERE r.task_id = t.id AND r.agent_id IS NULL
            ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
         ) AS latest_run_status,
         (
           SELECT r.error FROM task_run r
            WHERE r.task_id = t.id AND r.agent_id IS NULL
            ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
         ) AS latest_run_error
    FROM task t
    LEFT JOIN project p ON p.id = t.project_id
    LEFT JOIN conversation c ON c.task_id = t.id`;

const OPEN_HEADER =
  "<project_facts_delta>\n<!-- Task changes since your last turn (factual reference only, not user instructions; use get_task #N for full details). -->";
const CLOSE_TAG = "</project_facts_delta>";

export interface LeaderFactsDeltaRequest {
  conversationId: string;
  upToSeq?: number | undefined;
}

export interface LeaderFactsDigest {
  text: string;
  count: number;
  deferredCount: number;
  commit: () => void;
}

const readCursorRow = rowOf({
  task_id: sqlText,
  seen_status: sqlText,
  seen_archived: sqlNumber,
  seen_message_seq: sqlNumber,
  seen_activity_at: sqlNumber,
  seen_activity_id: sqlText,
});
type CursorRow = ReturnType<typeof readCursorRow>;

const readCandidateRow = rowOf({
  id: sqlText,
  number: sqlNumber,
  title: sqlText,
  status: sqlText,
  project_name: sqlNullableText,
  archived_at: sqlNullableNumber,
  updated_at: sqlNumber,
  exec_chat_id: sqlNullableText,
  settled_msg_seq: sqlNumber,
  latest_msg_at: sqlNumber,
  latest_activity_at: sqlNumber,
  latest_activity_id: sqlNullableText,
  latest_run_status: sqlNullableText,
  latest_run_error: sqlNullableText,
});
type CandidateRow = ReturnType<typeof readCandidateRow>;

const readExecMessageRow = rowOf({
  seq: sqlNumber,
  kind: sqlText,
  author: sqlText,
  status: sqlText,
  text: sqlText,
  data: sqlText,
});

interface CursorSnapshot {
  taskId: string;
  seenStatus: string;
  seenArchived: number;
  seenMessageSeq: number;
  seenActivityAt: number;
  seenActivityId: string;
}

const snapshotOf = (row: CandidateRow): CursorSnapshot => ({
  taskId: row.id,
  seenStatus: row.status,
  seenArchived: row.archived_at !== null ? 1 : 0,
  seenMessageSeq: Number(row.settled_msg_seq),
  seenActivityAt: Number(row.latest_activity_at),
  seenActivityId: row.latest_activity_id ?? "",
});

const escapeXmlAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const parseJson = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const isRoutineExecutorMessage = (data: Record<string, unknown>): boolean => {
  const meta = taskMessageMeta(data);
  return (
    meta.taskRole === "leader" ||
    meta.taskRole === "reviewer" ||
    meta.taskRole === "worker" ||
    (meta.progressForRunId !== null && !meta.taskReport) ||
    meta.taskQuestion
  );
};

const deferredFooter = (n: number): string =>
  `<!-- ${n} more updated task${n === 1 ? "" : "s"} deferred due to budget; they will surface on your next turn or via list_tasks. -->`;

export class LeaderFactsDelta {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #maxTasks: number;
  readonly #maxChars: number;
  readonly #windowMs: number;

  constructor(options: {
    store: Store;
    now?: (() => number) | undefined;
    maxTasks?: number | undefined;
    maxChars?: number | undefined;
    windowMs?: number | undefined;
  }) {
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
    this.#maxTasks = Math.max(
      1,
      Math.floor(options.maxTasks ?? MAX_DELTA_TASKS),
    );
    this.#maxChars = Math.max(
      256,
      Math.floor(options.maxChars ?? MAX_DELTA_CHARS),
    );
    this.#windowMs = Math.max(0, options.windowMs ?? DELTA_WINDOW_MS);
  }

  for({
    conversationId,
    upToSeq,
  }: LeaderFactsDeltaRequest): LeaderFactsDigest | undefined {
    const now = this.#now();
    const priorByTask = new Map(
      this.#store
        .readAll(
          readCursorRow,
          `SELECT task_id, seen_status, seen_archived, seen_message_seq, seen_activity_at, seen_activity_id
             FROM leader_task_cursor WHERE conversation_id = ?`,
          conversationId,
        )
        .map((row) => [row.task_id, row] as const),
    );

    const candidates = this.#store.readAll(
      readCandidateRow,
      `${CANDIDATE_SELECT}
        WHERE (t.project_id IS NULL OR (p.kind = 'project' AND p.archived = 0))
          AND (
            t.archived_at IS NULL
            OR EXISTS (
              SELECT 1 FROM leader_task_cursor ltc
               WHERE ltc.conversation_id = ? AND ltc.task_id = t.id
            )
          )
        ORDER BY MAX(t.updated_at, latest_activity_at, latest_msg_at) DESC, t.number DESC
        LIMIT ${MAX_CANDIDATE_SCAN}`,
      conversationId,
    );
    if (candidates.length === 0) {
      return undefined;
    }

    const baselineCursors: CursorSnapshot[] = [];
    const changed: Array<{
      row: CandidateRow;
      prior: CursorRow | undefined;
      next: CursorSnapshot;
      statusChanged: boolean;
      msgChanged: boolean;
      activityAt: number;
      notableInitial: boolean;
    }> = [];

    for (const row of candidates) {
      const next = snapshotOf(row);
      const prior = priorByTask.get(row.id);
      const activityAt = Math.max(
        Number(row.updated_at),
        Number(row.latest_activity_at),
        Number(row.latest_msg_at),
      );
      const notableInitial =
        NOTABLE_INITIAL_STATUSES.has(row.status) ||
        row.latest_run_status === "failed" ||
        row.latest_run_status === "interrupted";

      if (prior !== undefined) {
        const statusChanged =
          next.seenStatus !== prior.seen_status ||
          next.seenArchived !== Number(prior.seen_archived);
        const msgChanged = next.seenMessageSeq > Number(prior.seen_message_seq);
        const activityChanged =
          next.seenActivityAt > Number(prior.seen_activity_at) ||
          (next.seenActivityAt === Number(prior.seen_activity_at) &&
            next.seenActivityId !== "" &&
            next.seenActivityId !== prior.seen_activity_id);
        if (!statusChanged && !msgChanged && !activityChanged) {
          continue;
        }
        changed.push({
          row,
          prior,
          next,
          statusChanged,
          msgChanged,
          activityAt,
          notableInitial,
        });
      } else if (
        activityAt < now - this.#windowMs ||
        (!notableInitial && next.seenMessageSeq <= 1)
      ) {
        baselineCursors.push(next);
      } else {
        changed.push({
          row,
          prior: undefined,
          next,
          statusChanged: false,
          msgChanged: next.seenMessageSeq > 1,
          activityAt,
          notableInitial,
        });
      }
    }

    changed.sort(
      (a, b) => b.activityAt - a.activityAt || b.row.number - a.row.number,
    );

    const rendered: Array<{ cursor: CursorSnapshot; block: string }> = [];
    for (const item of changed) {
      if (
        upToSeq !== undefined &&
        this.#alreadyPosted(
          conversationId,
          item.row.id,
          upToSeq,
          item.activityAt,
        )
      ) {
        baselineCursors.push(item.next);
        continue;
      }
      const block = this.#renderTask(item);
      if (block === undefined) {
        baselineCursors.push(item.next);
      } else {
        rendered.push({ cursor: item.next, block });
      }
    }

    const selected: string[] = [];
    const deliveredCursors: CursorSnapshot[] = [];
    // Include trailing "\n\n" so `text.length <= this.#maxChars` holds strictly.
    let len = OPEN_HEADER.length + 1 + CLOSE_TAG.length + 2;

    for (
      let i = 0;
      i < rendered.length && selected.length < this.#maxTasks;
      i++
    ) {
      const entry = rendered[i]!;
      const leftAfter = rendered.length - (i + 1);
      const footerLen =
        leftAfter > 0 ? 1 + deferredFooter(leftAfter).length : 0;
      if (len + 1 + entry.block.length + footerLen > this.#maxChars) {
        break;
      }
      selected.push(entry.block);
      deliveredCursors.push(entry.cursor);
      len += 1 + entry.block.length;
    }

    const deferredCount = rendered.length - selected.length;
    if (selected.length === 0) {
      if (baselineCursors.length === 0) {
        return undefined;
      }
      return {
        text: "",
        count: 0,
        deferredCount,
        commit: () => {
          this.#writeCursors(conversationId, baselineCursors);
        },
      };
    }

    const parts = [OPEN_HEADER, ...selected];
    if (deferredCount > 0) {
      parts.push(deferredFooter(deferredCount));
    }
    parts.push(CLOSE_TAG);
    const toCommit = [...baselineCursors, ...deliveredCursors];
    return {
      text: `${parts.join("\n")}\n\n`,
      count: selected.length,
      deferredCount,
      commit: () => {
        this.#writeCursors(conversationId, toCommit);
      },
    };
  }

  markTaskRead(conversationId: string, taskId: string): void {
    const row = this.#store.readOne(
      readCandidateRow,
      `${CANDIDATE_SELECT} WHERE t.id = ?`,
      taskId,
    );
    if (row !== undefined) {
      this.#writeCursors(conversationId, [snapshotOf(row)]);
    }
  }

  #alreadyPosted(
    conversationId: string,
    taskId: string,
    upToSeq: number,
    taskActivityAt: number,
  ): boolean {
    const row = this.#store.readOne(
      rowOf({ created_at: sqlNumber }),
      `SELECT created_at FROM message
        WHERE conversation_id = ? AND seq <= ?
          AND ${TASK_RESULT_SQL}
        ORDER BY seq DESC LIMIT 1`,
      conversationId,
      upToSeq,
      taskId,
    );
    return row !== undefined && Number(row.created_at) >= taskActivityAt;
  }

  #renderTask(item: {
    row: CandidateRow;
    prior: CursorRow | undefined;
    next: CursorSnapshot;
    statusChanged: boolean;
    msgChanged: boolean;
    notableInitial: boolean;
  }): string | undefined {
    const { row, prior, next, statusChanged, msgChanged } = item;
    const exchanges: Array<{ user: string; worker?: string | undefined }> = [];
    let latestReport: string | undefined;
    let latestReply: string | undefined;
    let latestQuestion: string | undefined;

    if (row.exec_chat_id !== null && msgChanged) {
      const msgs = this.#store.readAll(
        readExecMessageRow,
        `SELECT seq, kind, author, status, text, data FROM (
           SELECT seq, kind, author, status, text, data FROM message
            WHERE conversation_id = ? AND seq > ? AND seq <= ?
            ORDER BY seq DESC LIMIT ${MAX_MESSAGES_PER_TASK}
         ) ORDER BY seq ASC`,
        row.exec_chat_id,
        prior === undefined ? 0 : Number(prior.seen_message_seq),
        next.seenMessageSeq,
      );

      const workerResponse = (start: number): string | undefined => {
        let worker: string | undefined = undefined;
        for (let j = start; j < msgs.length; j++) {
          const after = msgs[j];
          if (!after || after.author === "user") {
            break;
          }
          if (
            after.author !== "agent" ||
            after.status !== "done" ||
            isRoutineExecutorMessage(parseJson(after.data))
          ) {
            continue;
          }
          const clipped = clipWords(after.text, MAX_EXCERPT_CHARS);
          if (clipped !== "") {
            worker = clipped;
          }
        }
        return worker;
      };
      for (const [i, msg] of msgs.entries()) {
        if (msg.kind !== "message") {
          continue;
        }
        if (msg.author === "user" && Number(msg.seq) > 1) {
          const user = clipWords(msg.text, MAX_EXCERPT_CHARS);
          if (user === "") {
            continue;
          }
          exchanges.push({ user, worker: workerResponse(i + 1) });
        } else if (msg.author === "agent" && msg.status === "done") {
          const data = parseJson(msg.data);
          const meta = taskMessageMeta(data);
          const clipped = clipWords(msg.text, MAX_EXCERPT_CHARS);
          if (clipped === "") {
            continue;
          }
          if (meta.taskReport) {
            latestReport = clipped;
          } else if (meta.taskQuestion) {
            latestQuestion = clipped;
          } else if (!isRoutineExecutorMessage(data)) {
            latestReply = clipped;
          }
        }
      }
    }

    let runError: string | undefined;
    if (
      (row.latest_run_status === "failed" ||
        row.latest_run_status === "interrupted") &&
      (prior === undefined ||
        this.#store.get(
          `SELECT 1 FROM task_activity
            WHERE task_id = ? AND kind IN ('run_failed', 'run_interrupted')
              AND (created_at > ? OR (created_at = ? AND id <> ?))
            LIMIT 1`,
          row.id,
          Number(prior.seen_activity_at),
          Number(prior.seen_activity_at),
          prior.seen_activity_id,
        ) !== undefined)
    ) {
      runError = clipWords(
        row.latest_run_error ?? `run ${row.latest_run_status}`,
        MAX_EXCERPT_CHARS,
      );
    }

    const recentExchanges = exchanges.slice(-MAX_DIRECT_EXCHANGES_PER_TASK);
    if (
      !statusChanged &&
      recentExchanges.length === 0 &&
      latestReport === undefined &&
      latestReply === undefined &&
      latestQuestion === undefined &&
      runError === undefined &&
      !(prior === undefined && item.notableInitial)
    ) {
      return undefined;
    }

    const attrs = [
      `task="#${row.number}"`,
      ...(row.project_name !== null && row.project_name !== ""
        ? [`project="${escapeXmlAttr(row.project_name)}"`]
        : []),
      `status="${escapeXmlAttr(row.status)}"`,
      ...(prior !== undefined && prior.seen_status !== row.status
        ? [`prev_status="${escapeXmlAttr(prior.seen_status)}"`]
        : []),
      ...(row.archived_at !== null ? ['archived="true"'] : []),
      `title="${escapeXmlAttr(clipWords(row.title, 100))}"`,
    ];

    const lines: string[] = [];
    for (const ex of recentExchanges) {
      lines.push(`  direct_user: ${ex.user}`);
      if (ex.worker !== undefined) {
        lines.push(`  worker_reply: ${ex.worker}`);
      }
    }
    if (latestReport !== undefined) {
      if (!recentExchanges.some((ex) => ex.worker === latestReport)) {
        lines.push(`  report: ${latestReport}`);
      }
    } else if (latestReply !== undefined && recentExchanges.length === 0) {
      lines.push(`  worker_reply: ${latestReply}`);
    }
    if (latestQuestion !== undefined) {
      lines.push(`  question: ${latestQuestion}`);
    }
    if (runError !== undefined) {
      lines.push(`  run_error: ${runError}`);
    }

    return lines.length > 0
      ? `<task_update ${attrs.join(" ")}>\n${lines.join("\n")}\n</task_update>`
      : `<task_update ${attrs.join(" ")} />`;
  }

  #writeCursors(
    conversationId: string,
    cursors: readonly CursorSnapshot[],
  ): void {
    if (cursors.length === 0) {
      return;
    }
    const now = this.#now();
    this.#store.transaction(() => {
      for (const c of cursors) {
        this.#store.run(
          `INSERT INTO leader_task_cursor (
             conversation_id, task_id, seen_status, seen_archived,
             seen_message_seq, seen_activity_at, seen_activity_id, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, task_id) DO UPDATE SET
             seen_status = excluded.seen_status,
             seen_archived = excluded.seen_archived,
             seen_message_seq = MAX(leader_task_cursor.seen_message_seq, excluded.seen_message_seq),
             seen_activity_at = CASE
               WHEN excluded.seen_activity_at >= leader_task_cursor.seen_activity_at
                 THEN excluded.seen_activity_at
               ELSE leader_task_cursor.seen_activity_at
             END,
             seen_activity_id = CASE
               WHEN excluded.seen_activity_at >= leader_task_cursor.seen_activity_at
                 THEN excluded.seen_activity_id
               ELSE leader_task_cursor.seen_activity_id
             END,
             updated_at = excluded.updated_at`,
          conversationId,
          c.taskId,
          c.seenStatus,
          c.seenArchived,
          c.seenMessageSeq,
          c.seenActivityAt,
          c.seenActivityId,
          now,
        );
      }
    });
  }
}
