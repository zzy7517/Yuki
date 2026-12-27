/*
 * Independent schedule runner for the SSH remote daemon.
 *
 * Schedules targeting an SSH machine are synced here from the Yuki host and persisted to
 * `<root>/schedules/state.json`. The daemon's 1s sweep ticks due schedules even while no host is
 * connected (e.g. local laptop asleep or SSH disconnected). Completed and failed runs are kept in
 * `pendingRuns` until the host pulls and acknowledges them, then turned into standalone
 * conversations and Inbox items on the host.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  isIsolatedProfileRuntime,
  type RemoteScheduleRun,
  type RemoteScheduleSpec,
  type ScheduleRunTrigger,
} from "@yuki/client-contracts";
import { createScheduleWorktree } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  scheduleConcurrency,
  scheduleTick,
  runScheduledPrompt,
  stopScheduledSessions,
  type ActiveScheduleSession,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import { ErrorCode } from "@yuki/remote-protocol";
import { Refused } from "./errors";
import { isRecord } from "@yuki/json";
import { ScheduleStore } from "./schedule-store";
import type { RemoteSchedules, RemoteSchedulesOptions } from "./schedule-types";

function isPermanentMissingDirectoryError(error: unknown): boolean {
  return (
    isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

export function createRemoteSchedules(
  options: RemoteSchedulesOptions,
): RemoteSchedules {
  const worktreeRoot = join(options.root, "schedule-worktrees");
  const now = options.now ?? Date.now;
  const statCwd = options.statCwd ?? stat;

  const claims = new Map<string, AbortController>();
  const activeSessions = new Set<ActiveScheduleSession>();
  const inFlightPromises = new Set<Promise<RemoteScheduleRun>>();
  let stopped = false;
  const isStopped = (): boolean => stopped;
  const store = new ScheduleStore(options, now, claims);

  const executeRun = async (
    spec: RemoteScheduleSpec,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
  ): Promise<RemoteScheduleRun> => {
    const scheduleId = spec.id;
    const manual = trigger === "manual";
    const claim = new AbortController();
    claims.set(scheduleId, claim);
    let cleanup: (() => Promise<void>) | null = null;
    try {
      const runningRun = await store.beginRun(spec, trigger, scheduledFor);
      let effectiveCwd = spec.cwd;
      const canStart = (): boolean => {
        const latest = store.get(scheduleId);
        return (
          latest !== undefined &&
          latest.cwd === spec.cwd &&
          (manual || (!claim.signal.aborted && latest.status === "active"))
        );
      };
      const setupFailed = async (
        error: string,
        targetGone = false,
      ): Promise<RemoteScheduleRun> => {
        if (!canStart()) {
          return store.discardRun(runningRun, effectiveCwd);
        }
        const receipt = await store.finishRun(spec, runningRun, {
          cwd: effectiveCwd,
          error,
          targetGone,
          output: null,
          nativeSessionId: null,
        });
        return receipt;
      };

      let directory = false;
      try {
        const entry = await statCwd(spec.cwd);
        directory = entry.isDirectory();
      } catch (error) {
        if (isPermanentMissingDirectoryError(error)) {
          return await setupFailed(
            `Working directory no longer exists: ${spec.cwd}`,
            true,
          );
        }
        // A transient error on a network mount only fails this run.
        const detail = error instanceof Error ? error.message : String(error);
        return await setupFailed(
          `Working directory could not be accessed (${spec.cwd}): ${detail}`,
        );
      }
      if (!directory) {
        return await setupFailed(
          `Working directory is not a directory: ${spec.cwd}`,
          true,
        );
      }
      if (!canStart()) {
        return await store.discardRun(runningRun, effectiveCwd);
      }

      let env: ProfileEnvOverlay | undefined =
        Object.keys(options.login.overlay).length > 0
          ? options.login.overlay
          : undefined;
      try {
        if (spec.isolation === "worktree") {
          const tree = await createScheduleWorktree({
            cwd: spec.cwd,
            worktreeRoot,
            runId: runningRun.id,
            env: { ...process.env, ...options.login.overlay },
            remote: true,
          });
          effectiveCwd = tree.cwd;
          cleanup = tree.cleanup;
          if (!canStart()) {
            return await store.discardRun(runningRun, effectiveCwd);
          }
        }
        if (spec.profile) {
          if (!options.profiles || !isIsolatedProfileRuntime(spec.runtimeId)) {
            throw new Error(
              `Runtime '${spec.runtimeId}' does not support isolated account profiles on this machine`,
            );
          }
          const prepared = await options.profiles.prepare(
            spec.runtimeId,
            spec.profile.id,
            { sharedHostAssets: spec.profile.sharedHostAssets === true },
          );
          if (!canStart()) {
            return await store.discardRun(runningRun, effectiveCwd);
          }
          env = applyProfileEnvOverlay(env, prepared.env);
        }
      } catch (error) {
        return await setupFailed(
          error instanceof Error ? error.message : String(error),
        );
      }

      const result = await runScheduledPrompt({
        ...spec,
        cwd: effectiveCwd,
        ...(env !== undefined ? { env } : {}),
        runtime: options.registry.get(spec.runtimeId),
        activeSessions,
        runTimeoutMs: options.runTimeoutMs,
        stopped: isStopped,
        canStart,
      });
      if (!result) {
        return await store.discardRun(runningRun, effectiveCwd);
      }
      return await store.finishRun(spec, runningRun, {
        ...result,
        cwd: effectiveCwd,
      });
    } finally {
      claims.delete(scheduleId);
      if (cleanup) {
        await cleanup();
      }
    }
  };

  async function runScheduled(
    spec: RemoteScheduleSpec,
    scheduledFor: number,
  ): Promise<void> {
    const run = executeRun(spec, "schedule", scheduledFor);
    inFlightPromises.add(run);
    try {
      await run;
    } catch (error) {
      options.log("schedules.run_failed", {
        scheduleId: spec.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightPromises.delete(run);
    }
  }

  return {
    init: store.init,
    endpoint: store.endpoint,
    guard: store.guard,
    releaseGuards: store.releaseGuards,
    bind: store.bind,
    sync: store.sync,
    upsert: store.upsert,
    remove: store.remove,
    pullRuns: store.pullRuns,

    async runNow(id, scope) {
      const spec = store.forManualRun(id.trim(), scope);
      if (claims.has(spec.id) || store.guarded(spec.id)) {
        throw new Refused(
          ErrorCode.busy,
          `Schedule '${spec.id}' is already running`,
        );
      }
      const run = await executeRun(spec, "manual", now());
      return { run };
    },

    async tick(nowMs) {
      if (isStopped()) {
        return;
      }
      const limit = scheduleConcurrency(options.maxConcurrentRuns);
      for (const candidate of store.ordered()) {
        if (isStopped()) {
          return;
        }
        // Completing a previous candidate yielded to concurrent edits.
        const spec = store.get(candidate.id);
        if (
          !spec ||
          spec.nextRunAt === null ||
          claims.has(spec.id) ||
          store.guarded(spec.id)
        ) {
          continue;
        }
        const decision = scheduleTick(spec, {
          now: nowMs,
          completed: spec.runCount,
          running: claims.size,
          limit,
        });
        if (decision.action === "skip") {
          continue;
        }
        if (decision.action === "full") {
          break;
        }
        if (decision.action === "complete") {
          await store.complete(spec, nowMs);
          continue;
        }
        void runScheduled(spec, decision.scheduledFor);
      }
    },

    hasActiveWork() {
      return claims.size > 0 || store.hasActiveWork();
    },

    hasInFlightRuns() {
      return claims.size > 0;
    },

    async stop() {
      stopped = true;
      await stopScheduledSessions(activeSessions);
      await Promise.allSettled(inFlightPromises);
      await store.drain();
    },
  };
}
