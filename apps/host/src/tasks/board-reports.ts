import type { TasksDeps } from "./dependencies";
import {
  rowOf,
  sqlNullableText,
  sqlText,
  sqlNumber,
  messageOf,
} from "@yuki/host-core/store";
import { FINISHED_SQL } from "./status";
import type { TaskChats } from "./chats";
import { type TaskRecord, executorOf } from "./store";
import { jsonObject } from "@yuki/host-core/json-columns";
import {
  type CompletionSelection,
  type CompletionCandidate,
  selectCompletionDelivery,
  deliverCompletion,
} from "./report";
import { taskMessageMeta } from "@yuki/client-contracts";
import { TASK_RESULT_SQL } from "../conversations/message-queries";

const sum = (
  rows: { status: string; run: string; n: number }[],
  keep: (one: { status: string; run: string }) => boolean,
): number =>
  rows
    .filter((one) => keep(one))
    .reduce((subtotal, one) => subtotal + one.n, 0);

/**
 * The line the global Leader is told each turn of where the tasks stand (`ADR-0004`,
 * `standing.ts`): counts of the open tasks of every project, whoever made them and whichever
 * chat they came from, and what the person's inbox says waits on them. Counts only, so no
 * turn carries the tasks themselves: `list_tasks` lists them. An open count is not a count of
 * what needs the person; the inbox's is, and the two are said apart.
 */
export function taskOverview(
  deps: TasksDeps,
  now: number = deps.now?.() ?? Date.now(),
): string {
  const store = deps.store;
  const open = new Map<string, { status: string; run: string; n: number }[]>();
  for (const row of store.readAll(
    rowOf({
      project_id: sqlNullableText,
      status: sqlText,
      run_status: sqlNullableText,
      n: sqlNumber,
    }),
    `SELECT t.project_id, t.status,
              (SELECT r.status FROM task_run r
                WHERE r.task_id = t.id AND r.agent_id IS NULL
                ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS run_status,
              COUNT(*) AS n
         FROM task t
        WHERE t.archived_at IS NULL AND t.status NOT IN (${FINISHED_SQL})
        GROUP BY t.project_id, t.status, run_status`,
  )) {
    const list = open.get(row.project_id ?? "") ?? [];
    list.push({
      status: row.status,
      run: row.run_status ?? "",
      n: row.n,
    });
    open.set(row.project_id ?? "", list);
  }
  const inbox = new Map<string, Map<string, number>>();
  const addInbox = (
    projectId: string | null,
    kind: string,
    n: number,
  ): void => {
    const kinds = inbox.get(projectId ?? "") ?? new Map<string, number>();
    kinds.set(kind, (kinds.get(kind) ?? 0) + n);
    inbox.set(projectId ?? "", kinds);
  };
  const live =
    "i.archived = 0 AND (i.snooze_until IS NULL OR i.snooze_until <= ?)";
  for (const row of store.readAll(
    rowOf({ project_id: sqlNullableText, kind: sqlText, n: sqlNumber }),
    `SELECT t.project_id, i.kind, COUNT(*) AS n
         FROM inbox_item i JOIN task t ON t.id = i.task_id
        WHERE ${live} AND i.kind IN ('question', 'review', 'blocked', 'failed')
        GROUP BY t.project_id, i.kind`,
    now,
  )) {
    addInbox(row.project_id, row.kind, row.n);
  }
  for (const row of store.readAll(
    rowOf({ project_id: sqlNullableText, kind: sqlText, n: sqlNumber }),
    `SELECT c.project_id, i.kind, COUNT(*) AS n
         FROM inbox_item i JOIN conversation c ON c.id = i.conversation_id
        WHERE ${live} AND i.kind IN ('draft', 'schedule') AND i.task_id IS NULL AND c.deleted_at IS NULL
        GROUP BY c.project_id, i.kind`,
    now,
  )) {
    addInbox(row.project_id, row.kind, row.n);
  }

  /** One project's counts, as a clause. */
  const clause = (projectId: string): string => {
    const rows = open.get(projectId) ?? [];
    const inboxRows = [...(inbox.get(projectId) ?? new Map<string, number>())];
    const total = rows.reduce((subtotal, one) => subtotal + one.n, 0);
    const byStatus = (status: string): number =>
      sum(rows, (one) => one.status === status);
    const running = sum(
      rows,
      (one) => one.run === "running" || one.run === "starting",
    );
    const queued = sum(rows, (one) => one.run === "queued");
    const failed = sum(
      rows,
      (one) => one.run === "failed" || one.run === "interrupted",
    );
    const statusParts = (
      [
        ["in_progress", "in progress"],
        ["in_review", "in review"],
        ["later", "later"],
        ["blocked", "blocked"],
        ["todo", "to do"],
        ["backlog", "backlog"],
      ] as const
    )
      .map(([status, label]) => {
        const n = byStatus(status);
        return n === 0 ? "" : `${label} ${n}`;
      })
      .filter((part) => part !== "");
    const runParts = (
      [
        [running, "runs under way"],
        [queued, "queued"],
        [failed, "last run failed or interrupted"],
      ] as const
    )
      .map(([n, label]) => (n === 0 ? "" : `${label} ${n}`))
      .filter((part) => part !== "");
    // What the person's inbox rows of a kind are called: one, and more than one.
    const inboxSaid = [
      ["question", "question", "questions"],
      ["draft", "draft to confirm", "drafts to confirm"],
      ["schedule", "scheduled report", "scheduled reports"],
      ["review", "awaiting acceptance", "awaiting acceptance"],
      ["blocked", "blocked", "blocked"],
      ["failed", "failed run to decide about", "failed runs to decide about"],
    ]
      .map(([kind, one, many]) => {
        const n = inboxRows.find(([it]) => it === kind)?.[1] ?? 0;
        return n === 0 ? "" : `${n} ${n === 1 ? one : many}`;
      })
      .filter((part) => part !== "");
    if (total === 0 && inboxSaid.length === 0) {
      return "";
    }
    const parts: string[] = [];
    if (total > 0) {
      parts.push(
        statusParts.length > 0
          ? `${total} open: ${statusParts.join(", ")}`
          : `${total} open`,
      );
    }
    if (runParts.length > 0) {
      parts.push(runParts.join(", "));
    }
    if (inboxSaid.length > 0) {
      parts.push(`in the person's inbox: ${inboxSaid.join(", ")}`);
    }
    return parts.join("; ");
  };
  const projects = deps.projects
    .list()
    .filter((one) => one.kind === "project" && !one.archived);
  const lines = projects
    .map((one) => ({ one, said: clause(one.id) }))
    .filter((row) => row.said !== "");
  const elsewhere = [...open.keys()].filter(
    (id) => !projects.some((one) => one.id === id),
  );
  const loose = elsewhere
    .map((id) => sum(open.get(id) ?? [], () => true))
    .reduce((a, b) => a + b, 0);
  const totals = [...open.values()]
    .flat()
    .reduce((subtotal, one) => subtotal + one.n, 0);
  const running = [...open.values()]
    .flat()
    .filter((one) => one.run === "running" || one.run === "starting")
    .reduce((subtotal, one) => subtotal + one.n, 0);
  const inboxTotal = [...inbox.values()].reduce(
    (total, kinds) =>
      [...kinds.values()].reduce((acc, n) => acc + n, 0) + total,
    0,
  );
  // The door's line is said even where nothing is open: it is also what tells the global
  // Leader, in this turn, that it is one.
  const shown = lines.slice(0, 10);
  const bodyParts = shown.map((row) => `"${row.one.name}": ${row.said}`);
  if (lines.length > shown.length) {
    bodyParts.push(
      `and ${lines.length - shown.length} more projects with open tasks`,
    );
  }
  if (loose > 0) {
    bodyParts.push(`${loose} open with no project`);
  }
  const summaryParts: string[] = [];
  if (totals > 0) {
    summaryParts.push(`${totals} open`);
  }
  if (running > 0) {
    summaryParts.push(`${running} running`);
  }
  const inboxSummary =
    inboxTotal > 0
      ? `the person's inbox holds ${inboxTotal} row${inboxTotal === 1 ? "" : "s"} that wait${inboxTotal === 1 ? "s" : ""} on them`
      : "";
  const empty =
    inboxSummary === ""
      ? "nothing is open anywhere"
      : `nothing is open anywhere; ${inboxSummary}`;
  const tail =
    bodyParts.length === 0
      ? empty
      : [
          summaryParts.length > 0 ? `In all: ${summaryParts.join(", ")}` : "",
          inboxSummary,
        ]
          .filter((part) => part !== "")
          .join("; ");
  return `[projects — you are the global Leader in this chat, and see every project's tasks. ${
    bodyParts.length === 0
      ? tail
      : `${bodyParts.join(" | ")}${tail === "" ? "" : `. ${tail}`}`
  }]`;
}

/** Post one completion notice to the Global Leader chat when a task it originated is marked `done`. */
export function onTaskCompleted(
  deps: TasksDeps,
  chats: TaskChats,
  task: TaskRecord,
): void {
  const originId = task.originConversationId;
  if (originId === null || deps.globalLeader?.()?.conversationId !== originId) {
    return;
  }
  const chatId = chats.id(task.id);
  const parseData = (
    raw: string,
    messageId: string,
  ): Record<string, unknown> | undefined => {
    try {
      return jsonObject(raw) ?? {};
    } catch (error) {
      deps.warn(
        `[tasks] task ${task.id} message ${messageId} has unreadable data: ${messageOf(error)}`,
      );
      return undefined;
    }
  };
  const selected =
    chatId !== undefined && chatId !== ""
      ? ((): CompletionSelection | undefined => {
          const runAgentById = new Map<string, string | null>(
            deps.store
              .readAll(
                rowOf({ id: sqlText, agent_id: sqlNullableText }),
                "SELECT id, agent_id FROM task_run WHERE task_id = ?",
                task.id,
              )
              .map((run) => [run.id, run.agent_id]),
          );
          const rows = deps.store.readAll(
            rowOf({
              id: sqlText,
              seq: sqlNumber,
              revision: sqlNumber,
              kind: sqlText,
              author: sqlText,
              agent_id: sqlNullableText,
              status: sqlText,
              text: sqlText,
              thinking: sqlText,
              data: sqlText,
            }),
            `SELECT id, seq, revision, kind, author, agent_id, status, text, thinking, data
               FROM message
              WHERE conversation_id = ?
                AND kind = 'message'
                AND author = 'agent'
                AND status = 'done'
              ORDER BY seq DESC`,
            chatId,
          );
          const candidates: CompletionCandidate[] = [];
          for (const row of rows) {
            const data = parseData(row.data, row.id);
            if (data === undefined) {
              continue;
            }
            const runId = taskMessageMeta(data).taskRunId;
            candidates.push({
              id: row.id,
              seq: row.seq,
              revision: row.revision,
              kind: row.kind,
              author: row.author,
              agentId: row.agent_id,
              status: row.status,
              text: row.text,
              thinking: row.thinking,
              data,
              runAgentId: runId === null ? undefined : runAgentById.get(runId),
            });
          }
          return selectCompletionDelivery(candidates);
        })()
      : undefined;
  const agentId =
    selected?.agentId ?? executorOf(task) ?? task.createdBy.agentId;
  if (agentId === null || agentId === "") {
    return;
  }
  const summary = selected?.summary ?? "";
  deliverCompletion(
    {
      post: deps.post,
      warn: deps.warn,
      alreadyDelivered: (conversationId, taskId, text, source) => {
        const lastPosted = deps.store.readOne(
          rowOf({ id: sqlText, text: sqlText, data: sqlText }),
          `SELECT id, text, data FROM message
              WHERE conversation_id = ?
                AND ${TASK_RESULT_SQL}
              ORDER BY seq DESC LIMIT 1`,
          conversationId,
          taskId,
        );
        if (!lastPosted) {
          return false;
        }
        if (source !== undefined) {
          const postedData = parseData(lastPosted.data, lastPosted.id);
          const postedId =
            postedData && typeof postedData.sourceMessageId === "string"
              ? postedData.sourceMessageId
              : undefined;
          const postedRev =
            postedData && typeof postedData.sourceRevision === "number"
              ? postedData.sourceRevision
              : undefined;
          if (postedId !== undefined) {
            return (
              postedId === source.messageId &&
              (postedRev === undefined || postedRev === source.revision)
            );
          }
        }
        return lastPosted.text === text;
      },
    },
    task,
    agentId,
    summary,
    selected === undefined
      ? undefined
      : {
          source: selected.source,
          hasEarlierReport: selected.hasEarlierReport,
        },
  );
}
