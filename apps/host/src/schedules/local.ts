import { stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ScheduleRunTrigger,
  ScheduleRunView,
} from "@yuki/client-contracts";
import { errorMessage } from "@yuki/remote-protocol";
import { createScheduleWorktree } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  nextRunAfterClaim,
  runScheduledPrompt,
  stopScheduledSessions,
  scheduleConcurrency,
  scheduleOnStartup,
  scheduleTick,
  type ActiveScheduleSession,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import { effectiveDirectoriesOf } from "../projects";
import { Refusal } from "@yuki/host-core/wire";
import {
  bloodPromptRunnerFor,
  executionFor,
  titleFor,
  type LocalScheduleRunOutcome,
  type LocalScheduleRunRequest,
  type ScheduleContext,
  type ScheduleRecord,
  type ScheduleWork,
} from "./context";
import type { FinishedRun, ScheduleResults } from "./results";

type LocalScheduleDeps = Pick<
  ScheduleContext,
  | "db"
  | "store"
  | "projects"
  | "agents"
  | "primaryMachineId"
  | "dataDir"
  | "sessions"
  | "localDaemon"
  | "runtimeOf"
  | "runtimeProfiles"
  | "localRunner"
  | "runTimeoutMs"
  | "maxConcurrentRuns"
  | "now"
  | "timer"
  | "push"
  | "warn"
>;

interface MissingTarget {
  kind: "gone";
  cwd: string | null;
  error: string;
}
function missingDirectory(cwd: string | null): MissingTarget {
  return { kind: "gone", cwd, error: "Working directory no longer exists" };
}

type Workspace =
  | MissingTarget
  | { kind: "failed"; cwd: string; error: string }
  | { kind: "ready"; cwd: string; cleanup?: () => Promise<void> };

type Outcome = Pick<LocalScheduleRunOutcome, "output" | "error">;
const REVOKED: Outcome = {
  output: null,
  error: "Schedule was revoked before run started",
};

/** Claims cover preparation and execution. Scheduled runs also track cleanup for waitForIdle. */
export class LocalSchedules {
  readonly #deps: LocalScheduleDeps;
  readonly #results: ScheduleResults;
  readonly #limit: number;
  readonly #claims = new Map<
    string,
    { controller: AbortController; work: ScheduleWork }
  >();
  readonly #activeSessions = new Set<ActiveScheduleSession>();
  readonly #scheduledRuns = new Set<Promise<ScheduleRunView>>();
  readonly #activeRuns = new Set<Promise<ScheduleRunView>>();
  readonly #pendingCleanups = new Set<Promise<void>>();
  #stopPromise: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(deps: LocalScheduleDeps, results: ScheduleResults) {
    this.#deps = deps;
    this.#results = results;
    this.#limit = scheduleConcurrency(deps.maxConcurrentRuns);
  }

  recover(): void {
    if (this.#stopped) {
      return;
    }
    const { store, primaryMachineId, now, push, timer, warn } = this.#deps;
    const at = now();
    this.#results.interruptLocal(at);
    for (const schedule of store.listActiveByMachine(primaryMachineId)) {
      const next = scheduleOnStartup(
        schedule,
        this.#completedCount(schedule),
        at,
      );
      if (next) {
        store.update(schedule.id, { ...next, updatedAt: at });
      }
    }
    push();
    if (timer === false || this.#timer !== undefined) {
      return;
    }
    this.#timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        warn(`[schedules] tick failed: ${errorMessage(error)}`);
      }
    }, 1000);
    this.#timer.unref();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#stopPromise ??= stopScheduledSessions(this.#activeSessions);
  }

  /** Stop active local runs and wait for Blood session disposal and worktree cleanup. */
  async drain(): Promise<void> {
    this.stop();
    await this.#stopPromise;
    await Promise.allSettled([
      ...this.#scheduledRuns,
      ...this.#activeRuns,
      ...this.#pendingCleanups,
    ]);
  }

  work(): ScheduleWork[] {
    return Array.from(this.#claims.values(), (claim) => claim.work);
  }

  running(): { id: string; name: string }[] {
    return Array.from(this.#claims.keys(), (id) => {
      const schedule = this.#deps.store.get(id);
      return { id, name: schedule ? titleFor(schedule) : id };
    });
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([
      ...this.#scheduledRuns,
      ...this.#activeRuns,
      ...this.#pendingCleanups,
    ]);
  }

  revoke(id: string): void {
    this.#claims.get(id)?.controller.abort();
  }

  async runNow(schedule: ScheduleRecord): Promise<ScheduleRunView> {
    if (this.#claims.has(schedule.id)) {
      throw new Refusal("busy", "Schedule is already running");
    }
    const run = this.#run(schedule, "manual", this.#deps.now());
    this.#activeRuns.add(run);
    try {
      return await run;
    } finally {
      this.#activeRuns.delete(run);
    }
  }

  #completedCount(schedule: ScheduleRecord): number {
    return schedule.maxRuns === null
      ? 0
      : this.#deps.store.countCompletedRuns(schedule.id);
  }

  tick(now = this.#deps.now()): void {
    if (this.#stopped) {
      return;
    }
    const { store, primaryMachineId } = this.#deps;
    const active = store
      .listActiveByMachine(primaryMachineId)
      .toSorted(
        (a, b) =>
          (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) ||
          a.createdAt - b.createdAt,
      );
    for (const schedule of active) {
      if (this.#claims.has(schedule.id)) {
        continue;
      }
      const completed = this.#completedCount(schedule);
      const decision = scheduleTick(schedule, {
        completed,
        now,
        running: this.#claims.size,
        limit: this.#limit,
      });
      if (decision.action === "full") {
        break;
      }
      if (decision.action === "skip") {
        continue;
      }
      if (decision.action === "complete") {
        store.update(schedule.id, {
          status: "completed",
          nextRunAt: null,
          updatedAt: now,
        });
        this.#deps.push();
        continue;
      }
      const next = nextRunAfterClaim(
        schedule,
        completed,
        decision.scheduledFor,
        now,
      );
      store.update(schedule.id, { nextRunAt: next, updatedAt: now });
      const run = this.#run(schedule, "schedule", decision.scheduledFor, next);
      void this.#trackScheduledRun(schedule.id, run);
    }
  }

  async #trackScheduledRun(
    id: string,
    run: Promise<ScheduleRunView>,
  ): Promise<void> {
    this.#scheduledRuns.add(run);
    try {
      await run;
    } catch (error) {
      this.#deps.warn(
        `[schedules] run failed for ${id}: ${errorMessage(error)}`,
      );
    } finally {
      this.#scheduledRuns.delete(run);
    }
  }

  #claim(
    schedule: ScheduleRecord,
    trigger: ScheduleRunTrigger,
    profileId: string | null,
  ): {
    readonly canStart: () => boolean;
    readonly revokeSignal?: AbortSignal | undefined;
  } {
    // Reserve before yielding. A pause followed by resume still revokes this automatic run.
    const claim = new AbortController();
    this.#claims.set(schedule.id, {
      controller: claim,
      work: {
        projectId: schedule.projectId,
        agentId: schedule.agentId,
        profileId,
      },
    });
    return {
      canStart: () => {
        const latest = this.#deps.store.get(schedule.id);
        return (
          latest !== undefined &&
          latest.machineId === schedule.machineId &&
          latest.projectId === schedule.projectId &&
          latest.directoryId === schedule.directoryId &&
          (trigger === "manual" ||
            (!claim.signal.aborted && latest.status === "active"))
        );
      },
      ...(trigger === "schedule" ? { revokeSignal: claim.signal } : {}),
    };
  }

  async #run(
    schedule: ScheduleRecord,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
    nextAfterClaim?: number | null,
  ): Promise<ScheduleRunView> {
    const snapshotAgent =
      schedule.agentId === null || schedule.agentId === ""
        ? undefined
        : this.#deps.agents.get(schedule.agentId);
    const { runtimeId: selectedRuntime, profileId } = executionFor(
      schedule,
      this.#deps.agents,
    );
    const { canStart, revokeSignal } = this.#claim(
      schedule,
      trigger,
      profileId,
    );
    let workspace: Workspace | null = null;
    let deferredRelease: Promise<void> | undefined = undefined;
    try {
      if (trigger === "schedule") {
        this.#deps.push();
      }
      const id = crypto.randomUUID();
      const startedAt = this.#deps.now();
      const target = this.#target(schedule);
      workspace =
        target.kind === "gone"
          ? target
          : await this.#prepare(target.cwd, schedule.isolation, id);

      const runtimeId =
        workspace.kind === "gone" ? schedule.runtimeId : selectedRuntime;
      const run: ScheduleRunView = {
        id,
        scheduleId: schedule.id,
        trigger,
        scheduledFor,
        startedAt,
        agentId: schedule.agentId,
        runtimeId,
        cwd: workspace.cwd,
        status: "running",
        conversationId: null,
        finishedAt: null,
        output: null,
        error: null,
      };
      const finish = ({ output, error }: Outcome): FinishedRun => ({
        ...run,
        finishedAt: this.#deps.now(),
        output,
        error,
        status: error === null ? "succeeded" : "failed",
      });
      if (workspace.kind === "gone") {
        const failed = finish({ output: null, error: workspace.error });
        return canStart() ? this.#results.targetGone(schedule, failed) : failed;
      }
      if (!canStart()) {
        return finish(REVOKED);
      }
      this.#deps.store.insertRun({ ...run, syncedFromRemote: false });
      this.#deps.push();

      let outcome: Outcome | null = null;
      if (workspace.kind === "failed") {
        outcome = { output: null, error: workspace.error };
      } else if (runtimeId === null) {
        outcome = {
          output: null,
          error: "No runtime configured for this schedule",
        };
      } else {
        const result = await this.#prompt(
          {
            runId: id,
            schedule,
            cwd: workspace.cwd,
            runtimeId,
            model: schedule.model,
            thinkingLevel: schedule.thinkingLevel,
          },
          snapshotAgent,
          profileId,
          canStart,
          revokeSignal,
        );
        outcome = result.outcome;
        deferredRelease = result.deferredRelease;
      }
      if (!outcome) {
        this.#deps.store.discardPendingRun(id);
        this.#deps.push();
        return finish(REVOKED);
      }
      return this.#results.finishLocal(
        schedule,
        finish(outcome),
        nextAfterClaim,
      );
    } finally {
      this.#claims.delete(schedule.id);
      const cleanup =
        workspace?.kind === "ready" ? workspace.cleanup : undefined;
      if (deferredRelease !== undefined) {
        this.#trackPendingCleanup(deferredRelease, cleanup);
      } else if (cleanup !== undefined) {
        await cleanup();
      }
    }
  }

  #trackPendingCleanup(
    releaseDone: Promise<void>,
    cleanup?: () => Promise<void>,
  ): void {
    const run = async (): Promise<void> => {
      try {
        await releaseDone;
      } catch {
        // Disposal errors are already swallowed by the Blood session consumer.
      } finally {
        try {
          await cleanup?.();
        } finally {
          this.#pendingCleanups.delete(pending);
        }
      }
    };
    const pending = run();
    this.#pendingCleanups.add(pending);
  }

  #target(
    schedule: ScheduleRecord,
  ): MissingTarget | { kind: "directory"; cwd: string } {
    const { projects } = this.#deps;
    const project = projects.get(schedule.projectId);
    const directory = effectiveDirectoriesOf(project).find(
      (entry) => entry.id === schedule.directoryId,
    );
    if (
      !project ||
      projects.isDeleted(schedule.projectId) ||
      project.archived
    ) {
      return {
        kind: "gone",
        cwd: directory?.path ?? null,
        error: "Project no longer exists or is archived",
      };
    }
    return directory
      ? { kind: "directory", cwd: directory.path }
      : missingDirectory(null);
  }

  async #prepare(
    cwd: string,
    isolation: ScheduleRecord["isolation"],
    runId: string,
  ): Promise<Workspace> {
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        return missingDirectory(cwd);
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return missingDirectory(cwd);
      }
      return {
        kind: "failed",
        cwd,
        error: `Cannot access working directory '${cwd}': ${errorMessage(error)}`,
      };
    }
    if (isolation !== "worktree") {
      return { kind: "ready", cwd };
    }
    try {
      const tree = await createScheduleWorktree({
        cwd,
        worktreeRoot: join(this.#deps.dataDir, "schedule-worktrees"),
        runId,
        env: process.env,
      });
      return { kind: "ready", ...tree };
    } catch (error) {
      return { kind: "failed", cwd, error: errorMessage(error) };
    }
  }

  async #prompt(
    request: LocalScheduleRunRequest,
    snapshotAgent: ReturnType<LocalScheduleDeps["agents"]["get"]>,
    profileId: string | null,
    canStart: () => boolean,
    revokeSignal?: AbortSignal,
  ): Promise<{
    readonly outcome: Outcome | null;
    readonly deferredRelease?: Promise<void> | undefined;
  }> {
    if (this.#deps.localRunner) {
      return { outcome: await this.#deps.localRunner(request) };
    }
    const { schedule, runtimeId } = request;
    const runBlood = bloodPromptRunnerFor(this.#deps, runtimeId, request.model);
    if (runBlood !== null) {
      let deferredRelease: Promise<void> | undefined = undefined;
      const outcome = await runBlood({
        request,
        snapshotAgent,
        profileId,
        activeSessions: this.#activeSessions,
        stopped: () => this.#stopped,
        canStart,
        revokeSignal,
        onDeferredRelease: (released) => {
          deferredRelease = released;
        },
      });
      return { outcome, deferredRelease };
    }
    let env: ProfileEnvOverlay | undefined = undefined;
    if (profileId !== null) {
      const profiles = this.#deps.runtimeProfiles;
      try {
        if (!profiles) {
          throw new Error(
            "Isolated account profiles are unavailable on this host.",
          );
        }
        const profile = profiles.requireFor(
          profileId,
          this.#deps.primaryMachineId,
          runtimeId,
        );
        const prepared = await profiles.prepareLocal(profile);
        env = applyProfileEnvOverlay(undefined, prepared.env);
      } catch (error) {
        return {
          outcome: canStart()
            ? { output: null, error: errorMessage(error) }
            : null,
        };
      }
    }
    if (!canStart()) {
      return { outcome: null };
    }
    return {
      outcome: await runScheduledPrompt({
        ...request,
        prompt: schedule.prompt,
        env,
        runtime: this.#deps.runtimeOf(runtimeId),
        runTimeoutMs: this.#deps.runTimeoutMs,
        activeSessions: this.#activeSessions,
        stopped: () => this.#stopped,
        canStart,
      }),
    };
  }
}
