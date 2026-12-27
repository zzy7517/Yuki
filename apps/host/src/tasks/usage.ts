/*
 * Task-level usage aggregation: `tasks.usage`, `tasks.<id>.usage`, and `BoardTaskView.usage` /
 * `usageWithSubtasks`.
 *
 * Uses the unified host evaluator (`../usage/aggregate.ts`) so prices reflect catalog refreshes and
 * custom price overrides immediately. Attributes rows directly by `task_run_id` / `task_id` when
 * recorded, falling back to `session_id` + run time window for legacy rows.
 */
import {
  ACTIVE_RUN_STATUSES,
  type TaskModelUsage,
  type TaskRunUsage,
  type TaskUsageBrief,
  type TaskUsageView,
} from "@yuki/client-contracts";
import {
  type Row,
  type Store,
  rowOf,
  sqlText,
  sqlNullableText,
  sqlNumber,
  sqlNullableNumber,
  sqlLiteral,
} from "@yuki/host-core/store";
import {
  evaluateUsageRow,
  parseRawUsageRow,
  RAW_USAGE_COLUMNS,
  UsageAccumulator,
  type RawUsageRow,
} from "../usage/aggregate";
import { PriceCatalog } from "../usage/pricing";

const readRun = rowOf({
  id: sqlText,
  task_id: sqlText,
  agent_id: sqlNullableText,
  executor_id: sqlNullableText,
  status: sqlLiteral(
    ...ACTIVE_RUN_STATUSES,
    "completed",
    "failed",
    "interrupted",
  ),
  session_id: sqlNullableText,
  started_at: sqlNullableNumber,
  finished_at: sqlNullableNumber,
  created_at: sqlNumber,
});
type RunRow = ReturnType<typeof readRun>;

let defaultCatalog: PriceCatalog | undefined;
function fallbackCatalog(): PriceCatalog {
  return (defaultCatalog ??= new PriceCatalog());
}

/** Return `[taskId, ...allDescendantIds]` when `includeSubtasks` is true, else `[taskId]`. */
export function taskTreeIds(
  store: Store,
  taskId: string,
  includeSubtasks: boolean,
): string[] {
  if (!includeSubtasks) {
    return [taskId];
  }
  const rows = store.all(
    `WITH RECURSIVE tree(id) AS (
      SELECT id FROM task WHERE id = ?
      UNION ALL
      SELECT t.id FROM task t JOIN tree ON t.parent_id = tree.id
    )
    SELECT id FROM tree`,
    taskId,
  );
  return rows.map((r) => String(r.id));
}

/** Return `[taskId, parentId, grandparentId, ...]` for pushing updates up the tree. */
export function taskAncestorIds(store: Store, taskId: string): string[] {
  const rows = store.all(
    `WITH RECURSIVE anc(id, parent_id) AS (
      SELECT id, parent_id FROM task WHERE id = ?
      UNION ALL
      SELECT t.id, t.parent_id FROM task t JOIN anc ON t.id = anc.parent_id
    )
    SELECT id FROM anc`,
    taskId,
  );
  return rows.map((r) => String(r.id));
}

function loadRunsAndUsage(
  store: Store,
  taskIds: string[],
): { runs: RunRow[]; usageRows: RawUsageRow[] } {
  if (taskIds.length === 0) {
    return { runs: [], usageRows: [] };
  }
  const placeholders = taskIds.map(() => "?").join(", ");
  const runs = store.readAll(
    readRun,
    `SELECT r.id, r.task_id, r.agent_id, t.assignee_agent AS executor_id,
            r.status, r.session_id, r.started_at, r.finished_at, r.created_at
     FROM task_run r
     JOIN task t ON t.id = r.task_id
     WHERE r.task_id IN (${placeholders}) AND r.session_id IS NOT NULL
     ORDER BY r.created_at ASC, r.id ASC`,
    ...taskIds,
  );

  const sessionIds = [
    ...new Set(
      runs
        .map((r) => r.session_id)
        .filter((s): s is string => typeof s === "string" && s !== ""),
    ),
  ];

  // Match rows directly attributed to these tasks (by task_id), plus legacy rows that only have session_id.
  let rawUsage: Row[];
  if (sessionIds.length > 0) {
    const sPlaceholders = sessionIds.map(() => "?").join(", ");
    rawUsage = store.all(
      `SELECT ${RAW_USAGE_COLUMNS}
       FROM usage
       WHERE task_id IN (${placeholders})
          OR (task_id IS NULL AND session_id IN (${sPlaceholders}))
       ORDER BY at ASC, id ASC`,
      ...taskIds,
      ...sessionIds,
    );
  } else {
    rawUsage = store.all(
      `SELECT ${RAW_USAGE_COLUMNS}
       FROM usage
       WHERE task_id IN (${placeholders})
       ORDER BY at ASC, id ASC`,
      ...taskIds,
    );
  }

  return { runs, usageRows: rawUsage.map(parseRawUsageRow) };
}

/**
 * Attribute usage rows to task runs:
 * 1. Direct attribution by `row.taskRunId` when present and matching a known run.
 * 2. Fallback for legacy rows without `task_run_id`: match by `session_id` and run time window.
 */
function usageForRuns(
  runs: RunRow[],
  usageRows: RawUsageRow[],
): Map<string, RawUsageRow[]> {
  const byRunId = new Map<string, RunRow>();
  const bySession = new Map<string, RunRow[]>();
  const byTask = new Map<string, RunRow[]>();
  const result = new Map<string, RawUsageRow[]>();

  for (const r of runs) {
    byRunId.set(r.id, r);
    result.set(r.id, []);
    if (r.session_id !== null) {
      const list = bySession.get(r.session_id) ?? [];
      list.push(r);
      bySession.set(r.session_id, list);
    }
    const tList = byTask.get(r.task_id) ?? [];
    tList.push(r);
    byTask.set(r.task_id, tList);
  }

  const pickByWindow = (
    candidates: RunRow[],
    at: number,
  ): RunRow | undefined => {
    if (candidates.length === 0) {
      return undefined;
    }
    if (candidates.length === 1) {
      return candidates[0];
    }
    for (const r of candidates) {
      const start = r.started_at ?? r.created_at;
      const end = r.finished_at ?? Number.POSITIVE_INFINITY;
      if (at >= start && at <= end) {
        return r;
      }
    }
    // Nothing in a window: latest run that had already started, or first run for an early row.
    let matched = candidates[0]!;
    for (const r of candidates) {
      if ((r.started_at ?? r.created_at) <= at) {
        matched = r;
      }
    }
    return matched;
  };

  for (const row of usageRows) {
    // 1. Direct `task_run_id` attribution (exact, no guessing): a row tagged with a run id never
    // falls through to legacy session/task guessing even if that run is outside this task tree.
    if (row.taskRunId !== null) {
      result.get(row.taskRunId)?.push(row);
      continue;
    }
    // 2. Legacy fallback: session_id time window, or task_id time window if session_id was cleared.
    const candidates =
      (row.sessionId !== null ? bySession.get(row.sessionId) : undefined) ??
      (row.taskId !== null ? byTask.get(row.taskId) : undefined);
    if (candidates === undefined || candidates.length === 0) {
      continue;
    }
    const matched = pickByWindow(candidates, row.at);
    if (matched !== undefined) {
      result.get(matched.id)!.push(row);
    }
  }
  return result;
}

export function computeTaskUsage(
  store: Store,
  taskId: string,
  includeSubtasks = false,
  pricing: PriceCatalog = fallbackCatalog(),
): TaskUsageView {
  const taskIds = taskTreeIds(store, taskId, includeSubtasks);
  const { runs, usageRows } = loadRunsAndUsage(store, taskIds);
  const byRun = usageForRuns(runs, usageRows);

  const totalsAcc = new UsageAccumulator();
  let runsWithoutData = 0;

  const modelMap = new Map<
    string,
    {
      provider: string;
      model: string;
      acc: UsageAccumulator;
      runIds: Set<string>;
    }
  >();

  const runViews: TaskRunUsage[] = [];

  for (const run of runs) {
    const rows = byRun.get(run.id) ?? [];
    const runAcc = new UsageAccumulator();
    const runModels = new Map<
      string,
      { provider: string; model: string; acc: UsageAccumulator }
    >();

    for (const row of rows) {
      const evaluated = evaluateUsageRow(row, pricing);
      runAcc.add(row, evaluated);
      totalsAcc.add(row, evaluated);

      const mk = `${row.provider}\u0000${row.model}`;
      let rm = runModels.get(mk);
      if (rm === undefined) {
        rm = {
          provider: row.provider,
          model: row.model,
          acc: new UsageAccumulator(),
        };
        runModels.set(mk, rm);
      }
      rm.acc.add(row, evaluated);

      let gm = modelMap.get(mk);
      if (gm === undefined) {
        gm = {
          provider: row.provider,
          model: row.model,
          acc: new UsageAccumulator(),
          runIds: new Set<string>(),
        };
        modelMap.set(mk, gm);
      }
      gm.acc.add(row, evaluated);
      gm.runIds.add(run.id);
    }

    const runTokens = runAcc.toTaskTokenTotals();
    if (runTokens === null) {
      runsWithoutData += 1;
    }

    const mentioned = run.agent_id !== null;
    runViews.push({
      runId: run.id,
      taskId: run.task_id,
      agentId: mentioned ? run.agent_id : run.executor_id,
      mentioned,
      status: run.status,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      tokens: runTokens,
      models: [...runModels.values()]
        .map((m) => ({
          provider: m.provider,
          model: m.model,
          tokens: m.acc.toTaskTokenTotals(),
        }))
        .sort((a, b) => (b.tokens?.total ?? 0) - (a.tokens?.total ?? 0)),
    });
  }

  const models: TaskModelUsage[] = [...modelMap.values()]
    .map((m) => ({
      provider: m.provider,
      model: m.model,
      tokens: m.acc.toTaskTokenTotals(),
      runs: m.runIds.size,
      runsWithoutData: 0,
    }))
    .sort((a, b) => (b.tokens?.total ?? 0) - (a.tokens?.total ?? 0));

  return {
    taskId,
    includesSubtasks: includeSubtasks,
    taskIds,
    totals: {
      tokens: totalsAcc.toTaskTokenTotals(),
      runs: runs.length,
      runsWithoutData,
    },
    models,
    runs: runViews,
  };
}

export function computeTaskUsageBrief(
  store: Store,
  taskId: string,
  includeSubtasks = false,
  pricing: PriceCatalog = fallbackCatalog(),
): TaskUsageBrief | null {
  const view = computeTaskUsage(store, taskId, includeSubtasks, pricing);
  if (view.totals.runs === 0) {
    return null;
  }
  const activeRun = store.get(
    `SELECT session_id FROM task_run
     WHERE task_id IN (${view.taskIds.map(() => "?").join(", ")})
       AND status IN ('starting', 'running')
       AND session_id IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    ...view.taskIds,
  );
  return {
    tokens: view.totals.tokens,
    model: view.models[0]?.model ?? null,
    models: view.models.length,
    runs: view.totals.runs,
    runsWithoutData: view.totals.runsWithoutData,
    liveSessionId:
      typeof activeRun?.session_id === "string" ? activeRun.session_id : null,
  };
}
