/*
 * Independent schedule runner for the SSH remote daemon.
 *
 * Schedules targeting an SSH machine are synced here from the Yuki host and persisted to
 * `<root>/schedules/state.json`. The daemon's 1s sweep ticks due schedules even while no host is
 * connected (e.g. local laptop asleep or SSH disconnected). Completed and failed runs are kept in
 * `pendingRuns` until the host pulls and acknowledges them, then turned into standalone
 * conversations and Inbox items on the host.
 */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Event, Session, SessionOptions } from "@botiverse/oar";
import {
  advanceCronRunPast,
  computeNextCronRunAt,
  validateCronExpression,
  validateScheduleTimezone,
  type RemoteScheduleRun,
  type RemoteScheduleSpec,
  type ScheduleRunTrigger,
} from "@yuki/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  isValidProfileId,
  ProfileRemovedError,
  ProfileStorageError,
  type AgentProfileStore,
  type Registry,
} from "@yuki/runtimes";
import { isIsolatedProfileRuntime } from "@yuki/client-contracts";
import type { LoginShellCapture } from "../login-env";
import { ErrorCode } from "../protocol";
import { badRequest, Refused } from "./errors";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 64 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_CONCURRENT_RUNS = 2;

interface ActiveScheduleSession {
  readonly cancel: (reason: string) => void;
  readonly abort: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

/** The model's own name out of an agent's `runtime:modelId`. */
function modelIdOf(model: string | null): string | null {
  if (model === null) return null;
  const cut = model.indexOf(":");
  const stripped = (cut <= 0 ? model : model.slice(cut + 1)).trim();
  return stripped === "" ? null : stripped;
}

function formatTimeout(timeoutMs: number): string {
  return timeoutMs >= 1_000
    ? `${String(Math.round(timeoutMs / 1_000))}s`
    : `${String(timeoutMs)}ms`;
}

interface PersistedState {
  readonly version: 1;
  readonly schedules: RemoteScheduleSpec[];
  readonly pendingRuns: RemoteScheduleRun[];
}

export interface RemoteSchedulesOptions {
  readonly root: string;
  readonly registry: Registry;
  readonly profiles?: AgentProfileStore;
  readonly login: LoginShellCapture;
  readonly now?: () => number;
  readonly runTimeoutMs?: number;
  readonly maxConcurrentRuns?: number;
  readonly statCwd?: (path: string) => Promise<{ isDirectory(): boolean }>;
  readonly log: (event: string, data?: Record<string, unknown>) => void;
  readonly onRunUpdated: (run: RemoteScheduleRun) => void;
}

export interface RemoteSchedules {
  init(): Promise<void>;
  sync(schedules: readonly RemoteScheduleSpec[]): Promise<{ synced: number }>;
  upsert(schedule: RemoteScheduleSpec): Promise<{ synced: true }>;
  remove(id: string): Promise<{ deleted: boolean }>;
  runNow(id: string): Promise<{ run: RemoteScheduleRun }>;
  pullRuns(ackRunIds?: readonly string[]): Promise<{
    runs: RemoteScheduleRun[];
    schedules: RemoteScheduleSpec[];
  }>;
  tick(nowMs: number): Promise<void>;
  hasActiveWork(): boolean;
  hasInFlightRuns(): boolean;
  stop(): Promise<void>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSpec(raw: unknown): RemoteScheduleSpec {
  if (!isObject(raw)) throw badRequest("schedule must be an object");
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  const runtimeId =
    typeof raw.runtimeId === "string" ? raw.runtimeId.trim() : "";
  const cron = typeof raw.cron === "string" ? raw.cron.trim() : "";
  const timezone =
    typeof raw.timezone === "string" && raw.timezone.trim() !== ""
      ? raw.timezone.trim()
      : "UTC";
  if (id === "") throw badRequest("schedule id is required");
  if (prompt === "") throw badRequest("schedule prompt is required");
  if (cwd === "") throw badRequest("schedule cwd is required");
  if (runtimeId === "") throw badRequest("schedule runtimeId is required");
  const cronErr = validateCronExpression(cron);
  if (cronErr !== null) throw badRequest(cronErr);
  const tzErr = validateScheduleTimezone(timezone);
  if (tzErr !== null) throw badRequest(tzErr);

  const isolation = raw.isolation === "worktree" ? "worktree" : "local";
  const status =
    raw.status === "paused" || raw.status === "completed"
      ? raw.status
      : "active";
  const maxRuns =
    typeof raw.maxRuns === "number" &&
    Number.isInteger(raw.maxRuns) &&
    raw.maxRuns > 0
      ? raw.maxRuns
      : null;
  const runCount =
    typeof raw.runCount === "number" &&
    Number.isInteger(raw.runCount) &&
    raw.runCount >= 0
      ? raw.runCount
      : 0;
  const nextRunAt =
    typeof raw.nextRunAt === "number" && Number.isFinite(raw.nextRunAt)
      ? raw.nextRunAt
      : null;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : Date.now();

  let profile: RemoteScheduleSpec["profile"];
  if (raw.profile !== undefined && raw.profile !== null) {
    if (!isObject(raw.profile) || !isValidProfileId(raw.profile.id)) {
      throw badRequest("Invalid schedule profile reference");
    }
    profile = {
      id: raw.profile.id,
      ...(typeof raw.profile.sharedHostAssets === "boolean"
        ? { sharedHostAssets: raw.profile.sharedHostAssets }
        : {}),
    };
  }

  return {
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    prompt,
    cwd,
    runtimeId,
    model:
      typeof raw.model === "string" && raw.model.trim() !== ""
        ? raw.model.trim()
        : null,
    thinkingLevel:
      typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim() !== ""
        ? raw.thinkingLevel.trim()
        : null,
    ...(profile === undefined ? {} : { profile }),
    cron,
    timezone,
    isolation,
    archiveOnFinish: raw.archiveOnFinish !== false,
    maxRuns,
    status,
    nextRunAt,
    runCount,
    updatedAt,
  };
}

function describeExecError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr =
      "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    if (stderr !== "") return stderr;
  }
  return error instanceof Error ? error.message : String(error);
}

function isPermanentMissingDirectoryError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as NodeJS.ErrnoException).code
      : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function createScheduleWorktree(
  cwd: string,
  worktreeRoot: string,
  runId: string,
  env: NodeJS.ProcessEnv,
): Promise<{ cwd: string; cleanupPath: string }> {
  const cleanEnv = gitEnv(env);
  let repoRoot: string;
  try {
    const top = await execFileAsync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      { env: cleanEnv, timeout: GIT_TIMEOUT_MS },
    );
    repoRoot = top.stdout.trim();
  } catch (error) {
    throw new Error(
      `Cannot run worktree-isolated schedule in ${cwd}: ${describeExecError(error)}`,
    );
  }
  if (repoRoot === "") {
    throw new Error(
      `Cannot run worktree-isolated schedule in ${cwd}: directory is not inside a Git worktree`,
    );
  }
  await mkdir(worktreeRoot, { recursive: true });
  const target = join(worktreeRoot, `sched-${runId.slice(0, 12)}`);
  try {
    await execFileAsync(
      "git",
      ["-C", repoRoot, "worktree", "add", "--detach", target, "HEAD"],
      {
        env: cleanEnv,
        timeout: GIT_TIMEOUT_MS,
      },
    );
    return { cwd: target, cleanupPath: target };
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `Failed to create isolated Git worktree from ${repoRoot}: ${describeExecError(error)}`,
    );
  }
}

async function cleanupWorktree(
  repoHintCwd: string,
  worktreePath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const cleanEnv = gitEnv(env);
  try {
    await execFileAsync(
      "git",
      ["-C", repoHintCwd, "worktree", "remove", "--force", worktreePath],
      { env: cleanEnv, timeout: GIT_TIMEOUT_MS },
    );
  } catch {
    await rm(worktreePath, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

export function createRemoteSchedules(
  options: RemoteSchedulesOptions,
): RemoteSchedules {
  const dir = join(options.root, "schedules");
  const stateFile = join(dir, "state.json");
  const worktreeRoot = join(options.root, "schedule-worktrees");
  const now = options.now ?? Date.now;
  const statCwd = options.statCwd ?? stat;

  const schedules = new Map<string, RemoteScheduleSpec>();
  const pendingRuns = new Map<string, RemoteScheduleRun>();
  const runningIds = new Set<string>();
  const activeSessions = new Set<ActiveScheduleSession>();
  const inFlightPromises = new Set<Promise<void>>();
  let stopped = false;
  let saveChain: Promise<void> = Promise.resolve();

  const persist = async (): Promise<void> => {
    const snapshot: PersistedState = {
      version: 1,
      schedules: [...schedules.values()],
      pendingRuns: [...pendingRuns.values()],
    };
    const next = saveChain
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dir, { recursive: true });
        const tmp = `${stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        await writeFile(tmp, JSON.stringify(snapshot, null, 2), {
          mode: 0o600,
        });
        await rename(tmp, stateFile);
      });
    saveChain = next;
    await next;
  };

  const recoverOnStartup = async (): Promise<void> => {
    const currentNow = now();
    let raw: string;
    try {
      raw = await readFile(stateFile, "utf8");
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "ENOENT") return;
      options.log("schedules.load_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const backup = `${stateFile}.corrupt.${String(currentNow)}`;
      await rename(stateFile, backup).catch(() => undefined);
      options.log("schedules.corrupt_state", { file: stateFile, backup });
      return;
    }
    if (!isObject(parsed)) {
      const backup = `${stateFile}.corrupt.${String(currentNow)}`;
      await rename(stateFile, backup).catch(() => undefined);
      options.log("schedules.corrupt_state", { file: stateFile, backup });
      return;
    }
    let dirty = false;

    if (Array.isArray(parsed.schedules)) {
      for (const item of parsed.schedules) {
        try {
          const spec = parseSpec(item);
          let updated = spec;
          if (spec.status === "active") {
            if (spec.maxRuns !== null && spec.runCount >= spec.maxRuns) {
              updated = { ...spec, status: "completed", nextRunAt: null };
              dirty = true;
            } else if (
              spec.nextRunAt === null ||
              spec.nextRunAt <= currentNow
            ) {
              const next = computeNextCronRunAt(
                spec.cron,
                spec.timezone,
                currentNow,
              );
              updated = {
                ...spec,
                nextRunAt: next,
                status: next === null ? "completed" : "active",
              };
              dirty = true;
            }
          }
          schedules.set(updated.id, updated);
        } catch {
          dirty = true;
        }
      }
    }

    if (Array.isArray(parsed.pendingRuns)) {
      for (const item of parsed.pendingRuns) {
        if (!isObject(item) || typeof item.id !== "string") continue;
        const run = item as unknown as RemoteScheduleRun;
        if (run.status === "running") {
          pendingRuns.set(run.id, {
            ...run,
            status: "failed",
            finishedAt: currentNow,
            error: "Remote daemon restarted before the scheduled run completed",
          });
          dirty = true;
        } else {
          pendingRuns.set(run.id, run);
        }
      }
    }

    if (dirty) await persist();
  };

  const runPrompt = async (
    spec: RemoteScheduleSpec,
    effectiveCwd: string,
  ): Promise<{
    output: string | null;
    error: string | null;
    nativeSessionId: string | null;
  }> => {
    if (stopped) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId: null,
      };
    }
    const runtime = options.registry.get(spec.runtimeId);
    if (!runtime) {
      return {
        output: null,
        error: `Runtime '${spec.runtimeId}' is not available on this machine`,
        nativeSessionId: null,
      };
    }

    let env: SessionOptions["env"] =
      Object.keys(options.login.overlay).length > 0
        ? options.login.overlay
        : undefined;
    if (spec.profile !== undefined && spec.profile !== null) {
      if (!options.profiles || !isIsolatedProfileRuntime(spec.runtimeId)) {
        return {
          output: null,
          error: `Runtime '${spec.runtimeId}' does not support isolated account profiles on this machine`,
          nativeSessionId: null,
        };
      }
      try {
        const prepared = await options.profiles.prepare(
          spec.runtimeId,
          spec.profile.id,
          {
            sharedHostAssets: spec.profile.sharedHostAssets === true,
          },
        );
        env = applyProfileEnvOverlay(env, prepared.env);
      } catch (error) {
        const message =
          error instanceof ProfileStorageError ||
          error instanceof ProfileRemovedError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        return {
          output: null,
          error: message,
          nativeSessionId: null,
        };
      }
    }

    const model = modelIdOf(spec.model);
    const sessionOptions: SessionOptions = {
      cwd: effectiveCwd,
      ...(model !== null ? { model } : {}),
      ...(spec.thinkingLevel !== null ? { effort: spec.thinkingLevel } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(spec.runtimeId === "claude"
        ? { disallowedTools: ["AskUserQuestion"] }
        : {}),
    };

    let session: Session | null = null;
    let off: (() => void) | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let activeEntry: ActiveScheduleSession | null = null;
    let abortPromise: Promise<void> | null = null;
    const abortSession = (): Promise<void> => {
      if (abortPromise !== null) return abortPromise;
      const pending =
        session === null
          ? Promise.resolve()
          : session.abort().then(
              () => undefined,
              () => undefined,
            );
      abortPromise = pending;
      return pending;
    };
    let disposePromise: Promise<void> | null = null;
    const disposeSession = (): Promise<void> => {
      if (disposePromise !== null) return disposePromise;
      const pending =
        session === null
          ? Promise.resolve()
          : session.dispose().then(
              () => undefined,
              () => undefined,
            );
      disposePromise = pending;
      return pending;
    };

    try {
      const installation = await runtime.installation?.();
      if (!installation || installation.kind !== "available") {
        return {
          output: null,
          error: `Runtime '${spec.runtimeId}' is not installed on this machine`,
          nativeSessionId: null,
        };
      }
      if (stopped) {
        return {
          output: null,
          error: "Scheduled session aborted on shutdown",
          nativeSessionId: null,
        };
      }
      session = await runtime.session(installation, sessionOptions);
      const rootId = session.id;
      if (stopped) {
        await abortSession();
        return {
          output: null,
          error: "Scheduled session aborted on shutdown",
          nativeSessionId: rootId,
        };
      }
      let textBuffer = "";
      let settle: ((result: { error: string | null }) => void) | undefined;
      const done = new Promise<{ error: string | null }>((resolve) => {
        settle = resolve;
      });
      let settled = false;
      const finish = (error: string | null): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        settle?.({ error });
      };

      activeEntry = {
        cancel: (reason) => finish(reason),
        abort: abortSession,
        dispose: disposeSession,
      };
      activeSessions.add(activeEntry);

      const timeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timeoutTimer = setTimeout(() => {
          void abortSession();
          finish(
            `Scheduled session timed out after ${formatTimeout(timeoutMs)}`,
          );
        }, timeoutMs);
        timeoutTimer.unref?.();
      }

      off = session.events((event: Event) => {
        if (event.sessionId !== rootId || event.agentPath.length > 0) return;
        if (event.kind === "text_delta") {
          if (textBuffer.length < MAX_OUTPUT_CHARS) {
            textBuffer += event.text;
          }
          return;
        }
        if (event.kind === "app_request") {
          void abortSession();
          finish("Scheduled session requested interactive input");
          return;
        }
        if (event.kind === "turn_ended") {
          if (event.outcome.kind === "completed") finish(null);
          else if (event.outcome.kind === "aborted")
            finish("Scheduled session was aborted");
          else
            finish(
              event.outcome.reason ||
                `Scheduled session failed (${event.outcome.failure})`,
            );
          return;
        }
        if (event.kind === "exited") {
          finish(
            event.reason
              ? `Session exited: ${event.reason}`
              : "Session exited unexpectedly",
          );
        }
      });

      const promptPromise = session
        .prompt(spec.prompt)
        .then((outcome) => {
          if (outcome.kind === "rejected") {
            finish(
              `Runtime rejected prompt (${outcome.code}): ${outcome.reason}`,
            );
          }
        })
        .catch((error: unknown) => {
          finish(error instanceof Error ? error.message : String(error));
        });
      const result = await done;
      void promptPromise;
      const trimmed = textBuffer.trim();
      return {
        output: trimmed === "" ? null : trimmed.slice(0, MAX_OUTPUT_CHARS),
        error: result.error,
        nativeSessionId: rootId,
      };
    } catch (error) {
      return {
        output: null,
        error: error instanceof Error ? error.message : String(error),
        nativeSessionId: session?.id ?? null,
      };
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      off?.();
      if (activeEntry !== null) {
        activeSessions.delete(activeEntry);
      }
      if (abortPromise !== null) {
        await abortPromise;
      }
      await disposeSession();
    }
  };

  const executeRun = async (
    scheduleId: string,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
  ): Promise<RemoteScheduleRun> => {
    const spec = schedules.get(scheduleId);
    if (!spec) {
      throw new Refused(
        ErrorCode.bad_request,
        `Unknown schedule ${scheduleId}`,
      );
    }
    const manual = trigger === "manual";
    if (!manual && spec.status !== "active") {
      throw new Refused(
        ErrorCode.bad_request,
        `Schedule ${scheduleId} is not active (${spec.status})`,
      );
    }
    const runId = randomUUID();
    const startedAt = now();
    let cleanupPath: string | null = null;

    runningIds.add(scheduleId);
    try {
      // Advance nextRunAt immediately on scheduled claim to prevent overlapping ticks.
      let nextAfterClaim: number | null = spec.nextRunAt;
      let claimedSpec: RemoteScheduleSpec | null = null;
      if (!manual) {
        nextAfterClaim =
          spec.maxRuns !== null && spec.runCount + 1 >= spec.maxRuns
            ? null
            : advanceCronRunPast(
                spec.cron,
                spec.timezone,
                computeNextCronRunAt(spec.cron, spec.timezone, scheduledFor) ??
                  startedAt,
                startedAt,
              );
        claimedSpec = { ...spec, nextRunAt: nextAfterClaim };
        schedules.set(scheduleId, claimedSpec);
      }

      const runningRun: RemoteScheduleRun = {
        id: runId,
        scheduleId,
        trigger,
        scheduledFor,
        startedAt,
        finishedAt: null,
        status: "running",
        runtimeId: spec.runtimeId,
        cwd: spec.cwd,
        nativeSessionId: null,
        output: null,
        error: null,
        targetGone: false,
        nextRunAt: schedules.get(scheduleId)?.nextRunAt ?? null,
        scheduleStatus: schedules.get(scheduleId)?.status ?? spec.status,
        runCount: spec.runCount,
      };
      pendingRuns.set(runId, runningRun);
      try {
        await persist();
      } catch (error) {
        pendingRuns.delete(runId);
        if (claimedSpec !== null && schedules.get(scheduleId) === claimedSpec) {
          schedules.set(scheduleId, spec);
        }
        throw error;
      }
      const finalizeOutcome = async (outcome: {
        effectiveCwd: string;
        output: string | null;
        error: string | null;
        nativeSessionId: string | null;
      }): Promise<RemoteScheduleRun> => {
        const finishedAt = now();
        const latest = schedules.get(scheduleId);
        const nextCount = manual
          ? (latest?.runCount ?? spec.runCount)
          : (latest?.runCount ?? spec.runCount) + 1;

        let nextStatus = latest?.status ?? spec.status;
        let nextRunAt = latest?.nextRunAt ?? null;
        if (!manual && nextStatus === "active") {
          if (
            latest?.maxRuns !== null &&
            latest &&
            nextCount >= latest.maxRuns
          ) {
            nextStatus = "completed";
            nextRunAt = null;
          } else if (latest) {
            const computed = computeNextCronRunAt(
              latest.cron,
              latest.timezone,
              finishedAt,
            );
            if (computed === null) {
              nextRunAt = null;
              nextStatus = "completed";
            } else {
              const sameCadence =
                latest.cron === spec.cron && latest.timezone === spec.timezone;
              const claimFloor = sameCadence
                ? (latest.nextRunAt ?? nextAfterClaim)
                : latest.nextRunAt;
              nextRunAt =
                claimFloor !== null ? Math.max(claimFloor, computed) : computed;
            }
          }
        }
        if (latest) {
          schedules.set(scheduleId, {
            ...latest,
            status: nextStatus,
            nextRunAt,
            runCount: nextCount,
            updatedAt: finishedAt,
          });
        }

        const finalRun: RemoteScheduleRun = {
          ...runningRun,
          finishedAt,
          status: outcome.error === null ? "succeeded" : "failed",
          cwd: outcome.effectiveCwd,
          nativeSessionId: outcome.nativeSessionId,
          output: outcome.output,
          error: outcome.error,
          targetGone: false,
          nextRunAt,
          scheduleStatus: nextStatus,
          runCount: nextCount,
        };
        pendingRuns.set(runId, finalRun);
        await persist();
        options.onRunUpdated(finalRun);
        return finalRun;
      };

      let targetGoneReason: string | null = null;
      try {
        const entry = await statCwd(spec.cwd);
        if (!entry.isDirectory()) {
          targetGoneReason = `Working directory is not a directory: ${spec.cwd}`;
        }
      } catch (error) {
        if (isPermanentMissingDirectoryError(error)) {
          targetGoneReason = `Working directory no longer exists: ${spec.cwd}`;
        } else {
          // Transient filesystem error (e.g. EIO, ESTALE, EACCES on network/FUSE mount):
          // fail only this run without permanently retiring the periodic schedule.
          const detail = error instanceof Error ? error.message : String(error);
          return await finalizeOutcome({
            effectiveCwd: spec.cwd,
            output: null,
            error: `Working directory could not be accessed (${spec.cwd}): ${detail}`,
            nativeSessionId: null,
          });
        }
      }

      if (targetGoneReason !== null) {
        const finishedAt = now();
        const latest = schedules.get(scheduleId);
        const nextCount = manual
          ? (latest?.runCount ?? spec.runCount)
          : (latest?.runCount ?? spec.runCount) + 1;
        if (latest) {
          schedules.set(scheduleId, {
            ...latest,
            status: "completed",
            nextRunAt: null,
            runCount: nextCount,
            updatedAt: finishedAt,
          });
        }
        const failedRun: RemoteScheduleRun = {
          ...runningRun,
          finishedAt,
          status: "failed",
          error: targetGoneReason,
          targetGone: true,
          nextRunAt: null,
          scheduleStatus: "completed",
          runCount: nextCount,
        };
        pendingRuns.set(runId, failedRun);
        await persist();
        options.onRunUpdated(failedRun);
        return failedRun;
      }

      let effectiveCwd = spec.cwd;
      if (spec.isolation === "worktree") {
        try {
          const prepared = await createScheduleWorktree(
            spec.cwd,
            worktreeRoot,
            runId,
            { ...process.env, ...options.login.overlay },
          );
          effectiveCwd = prepared.cwd;
          cleanupPath = prepared.cleanupPath;
        } catch (error) {
          // Never fall back to modifying the user's main checkout when worktree isolation was requested.
          return await finalizeOutcome({
            effectiveCwd: spec.cwd,
            output: null,
            error: error instanceof Error ? error.message : String(error),
            nativeSessionId: null,
          });
        }
      }

      // Pre-spawn revocation fence: re-read authoritative schedule state after async
      // stat/worktree setup so a schedule deleted or paused mid-setup never spawns a session.
      const latestBeforeSpawn = schedules.get(scheduleId);
      if (
        !latestBeforeSpawn ||
        (!manual && latestBeforeSpawn.status !== "active")
      ) {
        pendingRuns.delete(runId);
        await persist();
        return {
          ...runningRun,
          finishedAt: now(),
          status: "failed",
          cwd: effectiveCwd,
          error: !latestBeforeSpawn
            ? "Schedule was deleted before run started"
            : "Schedule was paused before run started",
          nextRunAt: latestBeforeSpawn?.nextRunAt ?? null,
          scheduleStatus: latestBeforeSpawn?.status ?? "paused",
          runCount: latestBeforeSpawn?.runCount ?? spec.runCount,
        };
      }

      const result = await runPrompt(spec, effectiveCwd);
      return await finalizeOutcome({
        effectiveCwd,
        output: result.output,
        error: result.error,
        nativeSessionId: result.nativeSessionId,
      });
    } finally {
      runningIds.delete(scheduleId);
      if (cleanupPath !== null) {
        await cleanupWorktree(spec.cwd, cleanupPath, {
          ...process.env,
          ...options.login.overlay,
        });
      }
    }
  };

  const mergeIncomingSpec = (
    existing: RemoteScheduleSpec | undefined,
    spec: RemoteScheduleSpec,
  ): RemoteScheduleSpec => {
    if (!existing) return spec;
    const runCount = Math.max(existing.runCount, spec.runCount);
    if (spec.status !== "active") {
      return { ...spec, runCount };
    }
    const sameCadence =
      existing.cron === spec.cron && existing.timezone === spec.timezone;
    // Never reactivate past maxRuns when the remote has already executed up to the limit.
    if (spec.maxRuns !== null && runCount >= spec.maxRuns) {
      return {
        ...spec,
        runCount,
        status: "completed",
        nextRunAt: null,
        updatedAt: Math.max(existing.updatedAt, spec.updatedAt),
      };
    }
    const reopened =
      existing.status === "completed" &&
      (!sameCadence ||
        (existing.maxRuns !== null &&
          (spec.maxRuns === null || spec.maxRuns > existing.maxRuns)));
    // Preserve remote progress if the remote already ran ahead while the host was offline/stale.
    if (
      existing.updatedAt > spec.updatedAt &&
      existing.runCount > spec.runCount &&
      !reopened
    ) {
      return {
        ...spec,
        runCount,
        status: existing.status,
        nextRunAt:
          existing.status === "active" && !sameCadence
            ? spec.nextRunAt
            : existing.nextRunAt,
        updatedAt: existing.updatedAt,
      };
    }
    return {
      ...spec,
      runCount,
      ...(runningIds.has(spec.id) && sameCadence
        ? { nextRunAt: existing.nextRunAt }
        : {}),
    };
  };

  return {
    async init() {
      await recoverOnStartup();
    },

    async sync(incoming) {
      const seen = new Set<string>();
      for (const raw of incoming) {
        const spec = parseSpec(raw);
        seen.add(spec.id);
        schedules.set(spec.id, mergeIncomingSpec(schedules.get(spec.id), spec));
      }
      for (const id of [...schedules.keys()]) {
        if (!seen.has(id)) schedules.delete(id);
      }
      await persist();
      return { synced: schedules.size };
    },

    async upsert(raw) {
      const spec = parseSpec(raw);
      schedules.set(spec.id, mergeIncomingSpec(schedules.get(spec.id), spec));
      await persist();
      return { synced: true };
    },

    async remove(id) {
      const trimmed = id.trim();
      if (trimmed === "") throw badRequest("schedule id is required");
      const deleted = schedules.delete(trimmed);
      if (deleted) await persist();
      return { deleted };
    },

    async runNow(id) {
      const trimmed = id.trim();
      const spec = schedules.get(trimmed);
      if (!spec)
        throw new Refused(
          ErrorCode.bad_request,
          `Schedule '${trimmed}' is not registered on this remote machine`,
        );
      if (spec.status === "completed")
        throw new Refused(
          ErrorCode.bad_request,
          `Schedule '${trimmed}' is already completed`,
        );
      if (runningIds.has(trimmed))
        throw new Refused(
          ErrorCode.busy,
          `Schedule '${trimmed}' is already running`,
        );
      const run = await executeRun(trimmed, "manual", now());
      return { run };
    },

    async pullRuns(ackRunIds) {
      let dirty = false;
      if (Array.isArray(ackRunIds)) {
        for (const id of ackRunIds) {
          const existing = pendingRuns.get(id);
          if (existing && existing.status !== "running") {
            pendingRuns.delete(id);
            dirty = true;
          }
        }
      }
      if (dirty) await persist();
      const runs = [...pendingRuns.values()].sort(
        (left, right) => left.startedAt - right.startedAt,
      );
      return {
        runs,
        schedules: [...schedules.values()],
      };
    },

    async tick(nowMs) {
      if (stopped) return;
      const maxConcurrent =
        options.maxConcurrentRuns !== undefined &&
        Number.isFinite(options.maxConcurrentRuns) &&
        options.maxConcurrentRuns >= 1
          ? Math.floor(options.maxConcurrentRuns)
          : DEFAULT_MAX_CONCURRENT_RUNS;
      const ordered = [...schedules.values()].sort((a, b) => {
        const aDue = a.nextRunAt ?? Number.POSITIVE_INFINITY;
        const bDue = b.nextRunAt ?? Number.POSITIVE_INFINITY;
        if (aDue !== bDue) return aDue - bDue;
        return a.updatedAt - b.updatedAt;
      });
      for (const candidate of ordered) {
        if (stopped) return;
        const spec = schedules.get(candidate.id);
        if (!spec || spec.status !== "active" || spec.nextRunAt === null)
          continue;
        if (runningIds.has(spec.id)) continue;
        if (spec.maxRuns !== null && spec.runCount >= spec.maxRuns) {
          schedules.set(spec.id, {
            ...spec,
            status: "completed",
            nextRunAt: null,
            updatedAt: nowMs,
          });
          await persist();
          continue;
        }
        if (spec.nextRunAt > nowMs) continue;
        // Enforce bounded concurrency so simultaneous due schedules do not stampede the remote host.
        if (runningIds.size >= maxConcurrent) break;
        const scheduledFor = spec.nextRunAt;
        const promise = executeRun(spec.id, "schedule", scheduledFor)
          .then(() => undefined)
          .catch((error) => {
            options.log("schedules.run_failed", {
              scheduleId: spec.id,
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => {
            inFlightPromises.delete(promise);
          });
        inFlightPromises.add(promise);
      }
    },

    hasActiveWork() {
      if (runningIds.size > 0 || pendingRuns.size > 0) return true;
      for (const spec of schedules.values()) {
        if (spec.status === "active") return true;
      }
      return false;
    },

    hasInFlightRuns() {
      return runningIds.size > 0;
    },

    async stop() {
      stopped = true;
      await Promise.allSettled(
        [...activeSessions].map(async (entry) => {
          entry.cancel("Scheduled session aborted on shutdown");
          await entry.abort();
          await entry.dispose();
        }),
      );
      activeSessions.clear();
      await Promise.allSettled([...inFlightPromises]);
      await saveChain.catch(() => undefined);
    },
  };
}
