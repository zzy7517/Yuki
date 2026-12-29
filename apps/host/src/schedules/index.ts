import type {
  RemoteScheduleRun,
  ScheduleRunView,
  ScheduleUpdateInput,
  ScheduleView,
} from "@yuki/client-contracts";
import { type ScheduleAccount, watchScheduleWork } from "../work-in-flight";
import type { Store } from "@yuki/host-core/store";
import type { ScheduleChange } from "./change";
import {
  executionFor,
  type HostScheduleCreateInput,
  type HostSchedulesDeps,
  type ScheduleContext,
  type SchedulePlans,
} from "./context";
import { Refusal } from "@yuki/host-core/wire";
import { type AgentSchedulePolicy, checkAgentPolicy } from "./agent-policy";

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
    | "localDaemon"
    | "primaryMachineId"
    | "now"
    | "push"
    | "wire"
  >;
  readonly #db: Store;
  readonly #local: LocalSchedules;
  readonly #remote: RemoteSchedules;
  #verified:
    | {
        readonly plans: ReadonlySet<string>;
        readonly operation: ScheduleChange["operation"];
      }
    | undefined;
  readonly #unwatch: () => void;
  readonly #results: ScheduleResults;

  constructor(deps: HostSchedulesDeps) {
    this.#db = deps.store;
    this.store = new SchedulesStore(deps.store);
    const context: ScheduleContext = {
      ...deps,
      db: deps.store,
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
    this.#unwatch = watchScheduleWork(deps.store, {
      read: () => [...this.#local.work(), ...this.#remote.running()],
      protectProfile: this.#protectProfile.bind(this),
      covers: (id, action) =>
        this.#verified?.operation === action && this.#verified.plans.has(id),
    });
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

  /** Stop schedules and wait for active local runs, Blood disposal, and worktree cleanup. */
  async drain(): Promise<void> {
    this.#unwatch();
    this.#remote.stop();
    await this.#local.drain();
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
    const targetChanged =
      latest.machineId !== patch.machineId ||
      latest.projectId !== patch.projectId ||
      latest.directoryId !== patch.directoryId;
    const transfer =
      targetChanged ||
      (executor !== undefined &&
        (latest.runtimeId !== executor.runtimeId ||
          latest.agentId !== executor.agentId));
    const write = (): ScheduleRecord => {
      if (executor || transfer) {
        verifyTarget(this.#deps, target, executor ?? latest);
      }
      if (policy) {
        checkAgentPolicy(
          policy,
          this.store,
          this.#deps.projects,
          patch,
          latest,
        );
      }
      const updated = this.#update(id, patch);
      if (updated.machineId !== latest.machineId) {
        this.store.forgetUnusedEndpoint(latest.machineId);
      }
      return updated;
    };
    // A transfer withdraws the old definition before the new target can run it.
    const updated =
      latest.machineId !== this.#deps.primaryMachineId &&
      (transfer || (latest.status === "active" && status === "completed"))
        ? await this.#protectPlan(id, "delete", write)
        : write();
    if (targetChanged) {
      this.#local.revoke(id);
    }
    return this.#viewOf(await this.#publish(updated));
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

  async #publish(record: ScheduleRecord): Promise<ScheduleRecord> {
    this.#deps.push();
    const { primaryMachineId } = this.#deps;
    if (record.machineId !== primaryMachineId) {
      await this.#remote.upsert(record);
    }
    return this.store.get(record.id) ?? record;
  }

  #pause(id: string, now: number, lastError?: string): ScheduleRecord {
    this.#db.afterCommit(() => {
      this.#local.revoke(id);
    });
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
      return this.#protectPlan(id, "pause", () => this.#viewOf(current));
    }
    const paused = await this.#protectPlan(id, "pause", () =>
      this.#pause(id, this.#deps.now()),
    );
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
    const deleted = await this.#protectPlan(id, "delete", () => {
      this.#db.afterCommit(() => {
        this.#local.revoke(id);
      });
      const removed = this.store.delete(id);
      if (current.machineId !== this.#deps.primaryMachineId) {
        this.store.forgetUnusedEndpoint(current.machineId);
      }
      return removed;
    });
    this.#deps.push();
    return deleted;
  }

  async #protectPlan<T>(
    id: string,
    operation: ScheduleChange["operation"],
    commit: () => T,
  ): Promise<T> {
    const changed = await this.#remote.protect(
      { operation, records: () => [this.#require(id)] },
      () => this.#db.transaction(commit),
    );
    return changed;
  }

  #withVerified<T>(
    records: readonly ScheduleRecord[],
    operation: ScheduleChange["operation"],
    commit: () => T,
  ): T {
    const previous = this.#verified;
    this.#verified = {
      plans: new Set(records.map((plan) => plan.id)),
      operation,
    };
    try {
      return commit();
    } finally {
      this.#verified = previous;
    }
  }

  /** A merged owner change cannot expose a deleted agent/project with live plans.
   * Re-select following every remote check, without awaiting inside SQLite. */
  async #changeOwner<T>(
    change: ScheduleChange,
    commit: () => T,
    reason?: string,
  ): Promise<T> {
    const changed = await this.#remote.protect(change, () =>
      this.#db.transaction(() => {
        const records = change.records();
        const result = this.#withVerified(records, change.operation, commit);
        const now = this.#deps.now();
        for (const record of records) {
          if (record.status === "active") {
            this.#pause(record.id, now, reason);
          }
        }
        if (records.length > 0) {
          this.#db.afterCommit(() => {
            this.#deps.push();
          });
        }
        return result;
      }),
    );
    return changed;
  }

  async changeProjects<T>(
    projectIds: readonly string[],
    operation: "archive" | "delete",
    commit: () => T,
  ): Promise<T> {
    const projects = new Set(projectIds.map((id) => id.trim()));
    const changed = await this.#changeOwner(
      {
        operation,
        busyCode: "project_in_use",
        records: () =>
          this.store.list().filter((plan) => projects.has(plan.projectId)),
      },
      commit,
    );
    return changed;
  }

  async deleteAgent<T>(agentId: string, commit: () => T): Promise<T> {
    const changed = await this.#changeOwner(
      {
        operation: "delete",
        busyCode: "agent_in_use",
        records: () =>
          this.store.list().filter((plan) => plan.agentId === agentId),
      },
      commit,
      "Assigned agent was deleted",
    );
    return changed;
  }

  async #protectProfile<T>(
    profile: ScheduleAccount,
    commit: () => T,
  ): Promise<T> {
    const plans = (): ScheduleRecord[] =>
      this.store.listByMachine(profile.machineId);
    // The agent may have changed both runtime and account since publication.
    // Only the daemon knows the binding used by its definition or active run.
    const possible = plans().some(
      (plan) =>
        plan.agentId !== null ||
        plan.runtimeId === null ||
        plan.runtimeId === profile.runtime,
    );
    const changed = await this.#changeOwner(
      {
        operation: "delete",
        busyCode: "profile_in_use",
        ...(possible ? { profile } : {}),
        records: () =>
          plans().filter(
            (plan) =>
              executionFor(plan, this.#deps.agents).profileId === profile.id,
          ),
      },
      commit,
      "Assigned account was deleted",
    );
    return changed;
  }
}
