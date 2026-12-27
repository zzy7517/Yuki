/*
 * SQLite persistence for user-configured schedules and their run history.
 */
import type {
  ScheduleCreatorKind,
  ScheduleIsolation,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  ScheduleRunView,
  ScheduleStatus,
} from "@yuki/client-contracts";
import { newId, type Row, type Store, sqlNumber } from "@yuki/host-core/store";
import { Settings } from "../settings";
import { Refusal } from "@yuki/host-core/wire";

export interface ScheduleRecord {
  id: string;
  name: string;
  prompt: string;
  projectId: string;
  directoryId: string;
  machineId: string;
  agentId: string | null;
  runtimeId: string | null;
  model: string | null;
  thinkingLevel: string | null;
  cron: string;
  timezone: string;
  isolation: ScheduleIsolation;
  archiveOnFinish: boolean;
  maxRuns: number | null;
  status: ScheduleStatus;
  nextRunAt: number | null;
  lastRunAt: number | null;
  pausedAt: number | null;
  lastError: string | null;
  remoteSyncedAt: number | null;
  createdByKind: ScheduleCreatorKind;
  createdByAgentId: string | null;
  createdByConversationId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRunRecord extends ScheduleRunView {
  syncedFromRemote: boolean;
}

const SCHEDULE_COLUMNS =
  "id, name, prompt, project_id, directory_id, machine_id, agent_id, runtime_id, model, thinking_level, cron, timezone, isolation, archive_on_finish, max_runs, status, next_run_at, last_run_at, paused_at, last_error, remote_synced_at, created_by_kind, created_by_agent_id, created_by_conversation_id, created_at, updated_at";

const RUN_COLUMNS =
  "id, schedule_id, trigger, scheduled_for, started_at, finished_at, status, conversation_id, agent_id, runtime_id, cwd, output, error, synced_from_remote";

function scheduleOf(row: Row): ScheduleRecord {
  return {
    id: row.id as string,
    name: row.name as string,
    prompt: row.prompt as string,
    projectId: row.project_id as string,
    directoryId: row.directory_id as string,
    machineId: row.machine_id as string,
    agentId: (row.agent_id as string | null) ?? null,
    runtimeId: (row.runtime_id as string | null) ?? null,
    model: (row.model as string | null) ?? null,
    thinkingLevel: (row.thinking_level as string | null) ?? null,
    cron: row.cron as string,
    timezone: row.timezone as string,
    isolation:
      row.isolation === "worktree"
        ? "worktree"
        : ("local" as ScheduleIsolation),
    archiveOnFinish: Number(row.archive_on_finish) !== 0,
    maxRuns: row.max_runs === null ? null : Number(row.max_runs),
    status: row.status as ScheduleStatus,
    nextRunAt: row.next_run_at === null ? null : Number(row.next_run_at),
    lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at),
    pausedAt: row.paused_at === null ? null : Number(row.paused_at),
    lastError: (row.last_error as string | null) ?? null,
    remoteSyncedAt:
      row.remote_synced_at === null ? null : Number(row.remote_synced_at),
    createdByKind:
      row.created_by_kind === "agent"
        ? "agent"
        : ("user" as ScheduleCreatorKind),
    createdByAgentId: (row.created_by_agent_id as string | null) ?? null,
    createdByConversationId:
      (row.created_by_conversation_id as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function runOf(row: Row): ScheduleRunRecord {
  return {
    id: row.id as string,
    scheduleId: row.schedule_id as string,
    trigger:
      row.trigger === "manual" ? "manual" : ("schedule" as ScheduleRunTrigger),
    scheduledFor: Number(row.scheduled_for),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    status: row.status as ScheduleRunStatus,
    conversationId: (row.conversation_id as string | null) ?? null,
    agentId: (row.agent_id as string | null) ?? null,
    runtimeId: (row.runtime_id as string | null) ?? null,
    cwd: (row.cwd as string | null) ?? null,
    output: (row.output as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    syncedFromRemote: Number(row.synced_from_remote) === 1,
  };
}

export interface ScheduleStats {
  runCount: number;
  lastRunStatus: ScheduleRunStatus | null;
}

export class SchedulesStore {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  /** Two different SSH roots can occupy the same machine row after a route edit.
   * Only trust the one to which this host published the schedule. */
  endpoint(machineId: string): string | undefined {
    const key = `schedules.endpoint.${machineId}`;
    const settings = new Settings(this.#store);
    if (!settings.has(key)) {
      return undefined;
    }
    const endpoint = settings.get(key);
    if (typeof endpoint !== "string" || endpoint.trim() === "") {
      throw new Refusal("bad_state", "Invalid stored SSH schedule endpoint", {
        machineId,
      });
    }
    return endpoint;
  }

  pinEndpoint(machineId: string, endpoint: string): void {
    const expected = this.endpoint(machineId);
    if (expected === undefined) {
      new Settings(this.#store).set(
        `schedules.endpoint.${machineId}`,
        endpoint,
      );
    } else if (expected !== endpoint) {
      throw new Refusal(
        "machine_offline",
        "Reconnect the original SSH machine to verify its scheduled work.",
        { machineId },
      );
    }
  }

  forgetUnusedEndpoint(machineId: string): void {
    this.#store.run(
      "DELETE FROM setting WHERE key = ? AND NOT EXISTS (SELECT 1 FROM schedule WHERE machine_id = ?)",
      `schedules.endpoint.${machineId}`,
      machineId,
    );
  }

  list(): ScheduleRecord[] {
    return this.#store
      .all(
        `SELECT ${SCHEDULE_COLUMNS} FROM schedule ORDER BY created_at DESC, rowid DESC`,
      )
      .map(scheduleOf);
  }

  listByMachine(machineId: string): ScheduleRecord[] {
    return this.#store
      .all(
        `SELECT ${SCHEDULE_COLUMNS} FROM schedule WHERE machine_id = ? ORDER BY created_at ASC`,
        machineId,
      )
      .map(scheduleOf);
  }

  listActiveByMachine(machineId: string): ScheduleRecord[] {
    return this.#store
      .all(
        `SELECT ${SCHEDULE_COLUMNS} FROM schedule WHERE machine_id = ? AND status = 'active' ORDER BY created_at ASC`,
        machineId,
      )
      .map(scheduleOf);
  }

  get(id: string): ScheduleRecord | undefined {
    const row = this.#store.get(
      `SELECT ${SCHEDULE_COLUMNS} FROM schedule WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : scheduleOf(row);
  }

  create(
    input: Omit<
      ScheduleRecord,
      "id" | "createdByKind" | "createdByAgentId" | "createdByConversationId"
    > & {
      id?: string;
      createdByKind?: ScheduleCreatorKind;
      createdByAgentId?: string | null;
      createdByConversationId?: string | null;
    },
  ): ScheduleRecord {
    const id = input.id ?? newId();
    const createdByKind: ScheduleCreatorKind =
      input.createdByKind === "agent" ? "agent" : "user";
    const createdByAgentId = input.createdByAgentId ?? null;
    const createdByConversationId = input.createdByConversationId ?? null;
    this.#store.run(
      `INSERT INTO schedule (
        id, name, prompt, project_id, directory_id, machine_id, agent_id, runtime_id,
        model, thinking_level, cron, timezone, isolation, archive_on_finish, max_runs,
        status, next_run_at, last_run_at, paused_at, last_error, remote_synced_at,
        created_by_kind, created_by_agent_id, created_by_conversation_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.prompt,
      input.projectId,
      input.directoryId,
      input.machineId,
      input.agentId,
      input.runtimeId,
      input.model,
      input.thinkingLevel,
      input.cron,
      input.timezone,
      input.isolation,
      input.archiveOnFinish ? 1 : 0,
      input.maxRuns,
      input.status,
      input.nextRunAt,
      input.lastRunAt,
      input.pausedAt,
      input.lastError,
      input.remoteSyncedAt,
      createdByKind,
      createdByAgentId,
      createdByConversationId,
      input.createdAt,
      input.updatedAt,
    );
    return this.get(id)!;
  }

  update(
    id: string,
    patch: Partial<Omit<ScheduleRecord, "id" | "createdAt">>,
  ): ScheduleRecord | undefined {
    const current = this.get(id);
    if (!current) {
      return undefined;
    }
    const next: ScheduleRecord = { ...current, ...patch };
    this.#store.run(
      `UPDATE schedule SET
        name = ?, prompt = ?, project_id = ?, directory_id = ?, machine_id = ?,
        agent_id = ?, runtime_id = ?, model = ?, thinking_level = ?,
        cron = ?, timezone = ?, isolation = ?, archive_on_finish = ?, max_runs = ?,
        status = ?, next_run_at = ?, last_run_at = ?, paused_at = ?, last_error = ?,
        remote_synced_at = ?, updated_at = ?
       WHERE id = ?`,
      next.name,
      next.prompt,
      next.projectId,
      next.directoryId,
      next.machineId,
      next.agentId,
      next.runtimeId,
      next.model,
      next.thinkingLevel,
      next.cron,
      next.timezone,
      next.isolation,
      next.archiveOnFinish ? 1 : 0,
      next.maxRuns,
      next.status,
      next.nextRunAt,
      next.lastRunAt,
      next.pausedAt,
      next.lastError,
      next.remoteSyncedAt,
      next.updatedAt,
      id,
    );
    return this.get(id);
  }

  delete(id: string): boolean {
    const { changes } = this.#store.run(
      "DELETE FROM schedule WHERE id = ?",
      id,
    );
    return changes > 0;
  }

  getRun(runId: string): ScheduleRunRecord | undefined {
    const row = this.#store.get(
      `SELECT ${RUN_COLUMNS} FROM schedule_run WHERE id = ?`,
      runId,
    );
    return row === undefined ? undefined : runOf(row);
  }

  listRuns(scheduleId: string, limit = 50): ScheduleRunRecord[] {
    return this.#store
      .all(
        `SELECT ${RUN_COLUMNS} FROM schedule_run WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        scheduleId,
        limit,
      )
      .map(runOf);
  }

  discardPendingRun(runId: string): void {
    this.#store.run(
      "DELETE FROM schedule_run WHERE id = ? AND status = 'running'",
      runId,
    );
  }

  insertRun(run: ScheduleRunRecord): ScheduleRunRecord {
    this.#store.run(
      `INSERT INTO schedule_run (
        id, schedule_id, trigger, scheduled_for, started_at, finished_at, status,
        conversation_id, agent_id, runtime_id, cwd, output, error, synced_from_remote
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.scheduleId,
      run.trigger,
      run.scheduledFor,
      run.startedAt,
      run.finishedAt,
      run.status,
      run.conversationId,
      run.agentId,
      run.runtimeId,
      run.cwd,
      run.output,
      run.error,
      run.syncedFromRemote ? 1 : 0,
    );
    return this.getRun(run.id)!;
  }

  updateRun(
    runId: string,
    patch: Partial<Omit<ScheduleRunRecord, "id" | "scheduleId">>,
  ): ScheduleRunRecord | undefined {
    const current = this.getRun(runId);
    if (!current) {
      return undefined;
    }
    const next: ScheduleRunRecord = { ...current, ...patch };
    this.#store.run(
      `UPDATE schedule_run SET
        trigger = ?, scheduled_for = ?, started_at = ?, finished_at = ?, status = ?,
        conversation_id = ?, agent_id = ?, runtime_id = ?, cwd = ?, output = ?,
        error = ?, synced_from_remote = ?
       WHERE id = ?`,
      next.trigger,
      next.scheduledFor,
      next.startedAt,
      next.finishedAt,
      next.status,
      next.conversationId,
      next.agentId,
      next.runtimeId,
      next.cwd,
      next.output,
      next.error,
      next.syncedFromRemote ? 1 : 0,
      runId,
    );
    return this.getRun(runId);
  }

  countCompletedRuns(scheduleId: string): number {
    return (
      this.#store.readValue(
        sqlNumber,
        "SELECT COUNT(*) FROM schedule_run WHERE schedule_id = ? AND trigger = 'schedule' AND status != 'running'",
        scheduleId,
      ) ?? 0
    );
  }

  statsBySchedule(): Map<string, ScheduleStats> {
    const out = new Map<string, ScheduleStats>();
    for (const row of this.#store.all(
      `SELECT schedule_id,
              SUM(CASE WHEN trigger = 'schedule' AND status != 'running' THEN 1 ELSE 0 END) AS completed_count
         FROM schedule_run
        GROUP BY schedule_id`,
    )) {
      out.set(row.schedule_id as string, {
        runCount: Number(row.completed_count ?? 0),
        lastRunStatus: null,
      });
    }
    for (const row of this.#store.all(
      `SELECT schedule_id, status
         FROM (
           SELECT schedule_id,
                  status,
                  ROW_NUMBER() OVER (
                    PARTITION BY schedule_id
                    ORDER BY started_at DESC, rowid DESC
                  ) AS rn
             FROM schedule_run
         )
        WHERE rn = 1`,
    )) {
      const id = row.schedule_id as string;
      const existing = out.get(id) ?? { runCount: 0, lastRunStatus: null };
      existing.lastRunStatus = row.status as ScheduleRunStatus;
      out.set(id, existing);
    }
    return out;
  }

  markInterruptedLocalRunsFailed(
    localMachineId: string,
    nowMs: number,
    message: string,
  ): ScheduleRunRecord[] {
    const running = this.#store
      .all(
        `SELECT ${RUN_COLUMNS}
           FROM schedule_run
          WHERE status = 'running'
            AND synced_from_remote = 0
            AND schedule_id IN (SELECT id FROM schedule WHERE machine_id = ?)`,
        localMachineId,
      )
      .map(runOf);
    if (running.length === 0) {
      return [];
    }
    this.#store.transaction(() => {
      for (const run of running) {
        this.#store.run(
          "UPDATE schedule_run SET status = 'failed', finished_at = ?, error = ? WHERE id = ?",
          nowMs,
          message,
          run.id,
        );
      }
    });
    return running.map((run) => ({
      ...run,
      status: "failed",
      finishedAt: nowMs,
      error: message,
    }));
  }
}
