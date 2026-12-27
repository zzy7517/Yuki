import type {
  RemoteScheduleRun,
  ScheduleRunView,
  ScheduleUpdateInput,
  ScheduleView,
} from "@yuki/client-contracts";
import { watchScheduleWork } from "../work-in-flight";
import { Refusal } from "../wire";
import { type AgentSchedulePolicy, checkAgentPolicy } from "./agent-policy";
import type {
  HostScheduleCreateInput,
  HostSchedulesDeps,
  ScheduleContext,
  SchedulePlans,
} from "./context";
import {
  changedBinding,
  executorChange,
  nextTrigger,
  parseIsolation,
  parseMaxRuns,
  resolveExecutor,
  scheduleDirectory,
  scheduleTarget,
  scheduleText,
  verifyTarget,
} from "./definition";
import { LocalSchedules } from "./local";
import { RemoteSchedules } from "./remote";
import { ScheduleResults } from "./results";
import { SchedulesStore, type ScheduleRecord } from "./store";
import { registerScheduleActions } from "./wire";

export type {
  HostScheduleCreateInput,
  HostSchedulesDeps,
  LocalScheduleRunner,
  LocalScheduleRunRequest,
  LocalScheduleRunOutcome,
} from "./context";

/** Owns plan edits, then publishes the committed state to the UI and the affected machines. */
export class HostSchedules implements SchedulePlans {
  readonly store: SchedulesStore;
  readonly #deps: Pick<
    ScheduleContext,
    | "projects"
    | "agents"
    | "bindings"
    | "primaryMachineId"
    | "now"
    | "push"
    | "wire"
  >;
  readonly #local: LocalSchedules;
  readonly #remote: RemoteSchedules;
  readonly #unwatch: () => void;
  readonly #results: ScheduleResults;

  constructor(deps: HostSchedulesDeps) {
    this.store = new SchedulesStore(deps.store);
    const context: ScheduleContext = {
      ...deps,
      store: this.store,
      now: deps.now ?? Date.now,
      push: () => {
        deps.wire.pushNow("schedules");
      },
    };
    this.#deps = context;
    this.#results = new ScheduleResults(context);
    this.#local = new LocalSchedules(context, this.#results);
    this.#remote = new RemoteSchedules(context, this.#results);
    this.#unwatch = watchScheduleWork(deps.store, () => [
      ...this.#local.work(),
      ...this.#remote.running(),
    ]);
  }

  register(): () => void {
    const off = registerScheduleActions(this.#deps.wire, this);
    try {
      this.#remote.register();
    } catch (error) {
      this.stop();
      off();
      throw error;
    }
    return () => {
      this.stop();
      off();
    };
  }

  recover(): void {
    this.#local.recover();
    this.#remote.recover();
  }

  stop(): void {
    this.#unwatch();
    this.#remote.stop();
    this.#local.stop();
  }

  runningLocal(): { id: string; name: string }[] {
    return this.#local.running();
  }

  tick(nowMs?: number): void {
    this.#local.tick(nowMs);
  }

  async waitForIdle(): Promise<void> {
    await this.#local.waitForIdle();
  }

  async syncMachine(machineId: string): Promise<void> {
    await this.#remote.syncMachine(machineId);
  }

  ingestRemoteRun(
    machineId: string,
    run: RemoteScheduleRun,
  ): ScheduleRunView | null {
    return this.#results.ingestRemoteRun(machineId, run);
  }

  async runNow(
    id: string,
  ): Promise<{ schedule: ScheduleView; run: ScheduleRunView | null }> {
    const current = this.#runnable(id);
    const run =
      current.machineId === this.#deps.primaryMachineId
        ? await this.#local.runNow(current)
        : await this.#remote.runNow(current);
    return { schedule: this.#viewOf(this.store.get(id) ?? current), run };
  }

  #visible(id: string): ScheduleRecord | undefined {
    const plan = this.store.get(id);
    return plan && !this.#deps.projects.isDeleted(plan.projectId)
      ? plan
      : undefined;
  }

  #require(id: string): ScheduleRecord {
    const plan = this.#visible(id);
    if (!plan) {
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    }
    return plan;
  }

  #runnable(id: string): ScheduleRecord {
    const current = this.#require(id);
    if (current.status === "completed") {
      throw new Refusal("bad_state", "Schedule is already completed");
    }
    return current;
  }

  getView(id: string): ScheduleView | undefined {
    const current = this.#visible(id);
    return current ? this.#viewOf(current) : undefined;
  }

  listViews(): ScheduleView[] {
    const stats = this.store.statsBySchedule();
    return this.store
      .list()
      .filter((record) => !this.#deps.projects.isDeleted(record.projectId))
      .map((record) =>
        this.#viewOf(
          record,
          stats.get(record.id) ?? { runCount: 0, lastRunStatus: null },
        ),
      );
  }

  listRuns(id: string, limit = 50): ScheduleRunView[] {
    this.#require(id);
    const requested = Number.isFinite(limit) ? Math.floor(limit) : 50;
    const clamped = Math.max(1, Math.min(200, requested));
    return this.store.listRuns(id, clamped);
  }

  #viewOf(
    record: ScheduleRecord,
    stats?: { runCount: number; lastRunStatus: ScheduleView["lastRunStatus"] },
  ): ScheduleView {
    const directory = scheduleDirectory(this.#deps.projects, record);
    const runCount =
      stats?.runCount ?? this.store.countCompletedRuns(record.id);
    const lastRunStatus = stats
      ? stats.lastRunStatus
      : (this.store.listRuns(record.id, 1)[0]?.status ?? null);
    return {
      ...record,
      cwd: directory?.path ?? "",
      runCount,
      lastRunStatus,
    };
  }

  async createSchedule(
    input: HostScheduleCreateInput,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView> {
    const text = scheduleText(
      input.prompt,
      input.cron,
      input.timezone ?? "UTC",
    );
    const target = scheduleTarget(
      this.#deps.projects,
      input.projectId,
      input.directoryId,
    );
    const executor = await resolveExecutor(this.#deps, target.machineId, {
      agentId: input.agentId ?? null,
      runtimeId: input.runtimeId ?? null,
      model: input.model ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
    });
    verifyTarget(this.#deps, target, executor);
    const now = this.#deps.now();
    const paused = input.initialStatus === "paused";
    const nextRunAt = nextTrigger(text, now);
    const candidate = {
      ...text,
      ...target,
      ...executor,
      name: input.name?.trim() ?? "",
      isolation: parseIsolation(input.isolation),
      archiveOnFinish: input.archiveOnFinish ?? true,
      maxRuns: parseMaxRuns(input.maxRuns),
      status: paused ? "paused" : "active",
      nextRunAt: paused ? null : nextRunAt,
      lastRunAt: null,
      pausedAt: paused ? now : null,
      lastError: null,
      remoteSyncedAt: null,
      createdByKind: input.createdByKind === "agent" ? "agent" : "user",
      createdByAgentId: input.createdByAgentId ?? null,
      createdByConversationId: input.createdByConversationId ?? null,
      createdAt: now,
      updatedAt: now,
    } satisfies Parameters<SchedulesStore["create"]>[0];
    if (policy) {
      checkAgentPolicy(policy, this.store, this.#deps.projects, candidate);
    }
    const created = this.store.create(candidate);
    return this.#viewOf(await this.#publish(created));
  }

  async updateSchedule(
    input: ScheduleUpdateInput,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView> {
    const { id } = input;
    const current = this.#require(id);
    const target =
      input.projectId !== undefined || input.directoryId !== undefined
        ? scheduleTarget(
            this.#deps.projects,
            input.projectId ?? current.projectId,
            input.directoryId,
            current,
          )
        : {
            projectId: current.projectId,
            directoryId: current.directoryId,
            machineId: current.machineId,
          };
    const change = executorChange(current, input, target);
    const executor = change
      ? await resolveExecutor(this.#deps, target.machineId, change)
      : undefined;
    const latest = this.#require(id);
    if (executor) {
      if (changedBinding(current, latest)) {
        throw new Refusal(
          "version_conflict",
          "Schedule executor or target changed during update",
        );
      }
      verifyTarget(this.#deps, target, executor);
    }

    // Rebase omitted fields on the plan as it stands after resolving the executor.
    const text = scheduleText(
      input.prompt ?? latest.prompt,
      input.cron ?? latest.cron,
      input.timezone ?? latest.timezone,
    );
    const maxRuns =
      input.maxRuns === undefined
        ? latest.maxRuns
        : parseMaxRuns(input.maxRuns);
    const now = this.#deps.now();
    let { status, nextRunAt } = latest;
    if (maxRuns !== latest.maxRuns && status !== "paused") {
      const limitReached =
        maxRuns !== null && this.store.countCompletedRuns(id) >= maxRuns;
      if (limitReached || status === "completed") {
        status = limitReached ? "completed" : "active";
        nextRunAt = null;
      }
    }
    if (
      status === "active" &&
      (text.cron !== latest.cron ||
        text.timezone !== latest.timezone ||
        nextRunAt === null)
    ) {
      nextRunAt = nextTrigger(text, now);
    }

    const patch = {
      ...text,
      ...target,
      ...executor,
      name: input.name?.trim() ?? latest.name,
      isolation:
        input.isolation === undefined
          ? latest.isolation
          : parseIsolation(input.isolation),
      archiveOnFinish: input.archiveOnFinish ?? latest.archiveOnFinish,
      maxRuns,
      status,
      nextRunAt,
      ...(status === "active" ? { pausedAt: null } : {}),
      updatedAt: now,
    };
    if (policy) {
      checkAgentPolicy(policy, this.store, this.#deps.projects, patch, latest);
    }
    const updated = this.#update(id, patch);
    return this.#viewOf(await this.#publish(updated, latest.machineId));
  }

  #update(
    id: string,
    patch: Parameters<SchedulesStore["update"]>[1],
  ): ScheduleRecord {
    const updated = this.store.update(id, { ...patch, remoteSyncedAt: null });
    if (!updated) {
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    }
    return updated;
  }

  async #publish(
    record: ScheduleRecord,
    previousMachine = record.machineId,
  ): Promise<ScheduleRecord> {
    this.#deps.push();
    const { primaryMachineId } = this.#deps;
    if (
      previousMachine !== record.machineId &&
      previousMachine !== primaryMachineId
    ) {
      await this.#remote.remove(previousMachine, record.id);
    }
    if (record.machineId !== primaryMachineId) {
      await this.#remote.upsert(record);
    }
    return this.store.get(record.id) ?? record;
  }

  #pause(id: string, now: number, lastError?: string): ScheduleRecord {
    this.#local.revoke(id);
    return this.#update(id, {
      status: "paused",
      nextRunAt: null,
      pausedAt: now,
      updatedAt: now,
      ...(lastError === undefined ? {} : { lastError }),
    });
  }

  async pauseSchedule(id: string): Promise<ScheduleView> {
    const current = this.#runnable(id);
    if (current.status === "paused") {
      return this.#viewOf(current);
    }
    const paused = this.#pause(id, this.#deps.now());
    return this.#viewOf(await this.#publish(paused));
  }

  async resumeSchedule(
    id: string,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView> {
    const current = this.#runnable(id);
    const project = this.#deps.projects.get(current.projectId);
    if (!project || project.archived) {
      throw new Refusal(
        "bad_state",
        "Restore the project before resuming this schedule",
      );
    }
    if (
      current.agentId !== null &&
      this.#deps.agents.get(current.agentId) === undefined
    ) {
      throw new Refusal(
        "bad_state",
        "Choose an active agent before resuming this schedule",
      );
    }
    if (current.status === "active") {
      return this.#viewOf(current);
    }

    if (policy) {
      checkAgentPolicy(
        policy,
        this.store,
        this.#deps.projects,
        { ...current, status: "active" },
        current,
      );
    }
    const now = this.#deps.now();
    const resumed = this.#update(id, {
      status: "active",
      pausedAt: null,
      nextRunAt: nextTrigger(current, now),
      updatedAt: now,
    });
    return this.#viewOf(await this.#publish(resumed));
  }

  async deleteSchedule(id: string): Promise<boolean> {
    const current = this.store.get(id);
    if (!current) {
      return false;
    }
    const deleted = this.store.delete(id);
    this.#deps.push();
    if (deleted && current.machineId !== this.#deps.primaryMachineId) {
      await this.#remote.remove(current.machineId, id);
    }
    return deleted;
  }

  async onProjectArchived(projectId: string): Promise<void> {
    await this.#pauseForProjects([projectId]);
  }

  async onProjectDeleted(projectIds: readonly string[]): Promise<void> {
    await this.#pauseForProjects(projectIds);
  }

  // A project can be deleted after an offline archive. Even a paused local
  // schedule can still be active on the daemon.
  async #pauseForProjects(projectIds: readonly string[]): Promise<void> {
    if (projectIds.length === 0) {
      return;
    }
    const projects = new Set(projectIds);
    const remoteMachines = new Set<string>();
    const nowMs = this.#deps.now();
    let affected = false;
    for (const record of this.store.list()) {
      if (!projects.has(record.projectId)) {
        continue;
      }
      affected = true;
      if (record.status === "active") {
        this.#pause(record.id, nowMs);
      }
      if (record.machineId !== this.#deps.primaryMachineId) {
        remoteMachines.add(record.machineId);
      }
    }
    if (affected) {
      this.#deps.push();
    }
    const pending: Promise<void>[] = [];
    for (const id of remoteMachines) {
      pending.push(this.syncMachine(id));
    }
    await Promise.all(pending);
  }

  /** Pause active schedules pinned to an agent that was soft-deleted and sync SSH daemons. */
  onAgentDeleted(agentId: string): void {
    const nowMs = this.#deps.now();
    const remoteUpdates: ScheduleRecord[] = [];
    let changed = false;
    for (const record of this.store.list()) {
      if (record.agentId !== agentId || record.status !== "active") {
        continue;
      }
      const updated = this.#pause(
        record.id,
        nowMs,
        "Assigned agent was deleted",
      );
      changed = true;
      if (updated.machineId !== this.#deps.primaryMachineId) {
        remoteUpdates.push(updated);
      }
    }
    if (changed) {
      this.#deps.push();
    }
    for (const updated of remoteUpdates) {
      void this.#remote.upsert(updated);
    }
  }
}
