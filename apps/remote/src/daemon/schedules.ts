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
import type { Registry } from "@yuki/runtimes";
import type { LoginShellCapture } from "../login-env";
import { ErrorCode } from "../protocol";
import { badRequest, Refused } from "./errors";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 64 * 1024;
const GIT_TIMEOUT_MS = 60_000;

interface PersistedState {
  readonly version: 1;
  readonly schedules: RemoteScheduleSpec[];
  readonly pendingRuns: RemoteScheduleRun[];
}

export interface RemoteSchedulesOptions {
  readonly root: string;
  readonly registry: Registry;
  readonly login: LoginShellCapture;
  readonly now?: () => number;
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

async function createWorktreeIfGit(
  cwd: string,
  worktreeRoot: string,
  runId: string,
  env: NodeJS.ProcessEnv,
): Promise<{ cwd: string; cleanupPath: string | null }> {
  const cleanEnv = gitEnv(env);
  try {
    const top = await execFileAsync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      { env: cleanEnv, timeout: GIT_TIMEOUT_MS },
    );
    const repoRoot = top.stdout.trim();
    if (repoRoot === "") return { cwd, cleanupPath: null };
    await mkdir(worktreeRoot, { recursive: true });
    const target = join(worktreeRoot, `sched-${runId.slice(0, 12)}`);
    await execFileAsync(
      "git",
      ["-C", repoRoot, "worktree", "add", "--detach", target, "HEAD"],
      {
        env: cleanEnv,
        timeout: GIT_TIMEOUT_MS,
      },
    );
    return { cwd: target, cleanupPath: target };
  } catch {
    return { cwd, cleanupPath: null };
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

  const schedules = new Map<string, RemoteScheduleSpec>();
  const pendingRuns = new Map<string, RemoteScheduleRun>();
  const runningIds = new Set<string>();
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
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      options.log("schedules.load_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      options.log("schedules.corrupt_state", { file: stateFile });
      return;
    }
    if (!isObject(parsed)) return;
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
    const runtime = options.registry.get(spec.runtimeId);
    if (!runtime) {
      return {
        output: null,
        error: `Runtime '${spec.runtimeId}' is not available on this machine`,
        nativeSessionId: null,
      };
    }

    const sessionOptions: SessionOptions = {
      cwd: effectiveCwd,
      ...(spec.model !== null ? { model: spec.model } : {}),
      ...(spec.thinkingLevel !== null ? { effort: spec.thinkingLevel } : {}),
      ...(Object.keys(options.login.overlay).length > 0
        ? { env: options.login.overlay }
        : {}),
      ...(spec.runtimeId === "claude"
        ? { disallowedTools: ["AskUserQuestion"] }
        : {}),
    };

    let session: Session | null = null;
    let off: (() => void) | null = null;
    try {
      const installation = await runtime.installation?.();
      if (!installation || installation.kind !== "available") {
        return {
          output: null,
          error: `Runtime '${spec.runtimeId}' is not installed on this machine`,
          nativeSessionId: null,
        };
      }
      session = await runtime.session(installation, sessionOptions);
      const rootId = session.id;
      let textBuffer = "";
      let settle!: (result: { error: string | null }) => void;
      const done = new Promise<{ error: string | null }>((resolve) => {
        settle = resolve;
      });
      let settled = false;
      const finish = (error: string | null): void => {
        if (settled) return;
        settled = true;
        settle({ error });
      };

      off = session.events((event: Event) => {
        if (event.sessionId !== rootId || event.agentPath.length > 0) return;
        if (event.kind === "text_delta") {
          if (textBuffer.length < MAX_OUTPUT_CHARS) {
            textBuffer += event.text;
          }
          return;
        }
        if (event.kind === "app_request") {
          void session?.abort().catch(() => undefined);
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

      const outcome = await session.prompt(spec.prompt);
      if (outcome.kind === "rejected") {
        finish(`Runtime rejected prompt (${outcome.code}): ${outcome.reason}`);
      }
      const result = await done;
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
      off?.();
      if (session !== null) {
        await session.dispose().catch(() => undefined);
      }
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
    const runId = randomUUID();
    const startedAt = now();
    const manual = trigger === "manual";

    runningIds.add(scheduleId);

    // Advance nextRunAt immediately on scheduled claim to prevent overlapping ticks.
    if (!manual) {
      const nextAfterClaim =
        spec.maxRuns !== null && spec.runCount + 1 >= spec.maxRuns
          ? null
          : advanceCronRunPast(
              spec.cron,
              spec.timezone,
              computeNextCronRunAt(spec.cron, spec.timezone, scheduledFor) ??
                startedAt,
              startedAt,
            );
      schedules.set(scheduleId, { ...spec, nextRunAt: nextAfterClaim });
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
    await persist();

    let cleanupPath: string | null = null;
    try {
      let cwdExists = false;
      try {
        cwdExists = (await stat(spec.cwd)).isDirectory();
      } catch {
        cwdExists = false;
      }

      if (!cwdExists) {
        const finishedAt = now();
        const latest = schedules.get(scheduleId);
        const nextCount = (latest?.runCount ?? spec.runCount) + 1;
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
          error: `Working directory no longer exists: ${spec.cwd}`,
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
        const prepared = await createWorktreeIfGit(
          spec.cwd,
          worktreeRoot,
          runId,
          { ...process.env, ...options.login.overlay },
        );
        effectiveCwd = prepared.cwd;
        cleanupPath = prepared.cleanupPath;
      }

      const result = await runPrompt(spec, effectiveCwd);
      const finishedAt = now();
      const latest = schedules.get(scheduleId);
      const nextCount = (latest?.runCount ?? spec.runCount) + 1;

      let nextStatus = latest?.status ?? spec.status;
      let nextRunAt = latest?.nextRunAt ?? null;
      if (!manual && nextStatus === "active") {
        if (latest?.maxRuns !== null && latest && nextCount >= latest.maxRuns) {
          nextStatus = "completed";
          nextRunAt = null;
        } else if (latest) {
          nextRunAt = computeNextCronRunAt(
            latest.cron,
            latest.timezone,
            finishedAt,
          );
          if (nextRunAt === null) nextStatus = "completed";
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
        status: result.error === null ? "succeeded" : "failed",
        cwd: effectiveCwd,
        nativeSessionId: result.nativeSessionId,
        output: result.output,
        error: result.error,
        targetGone: false,
        nextRunAt,
        scheduleStatus: nextStatus,
        runCount: nextCount,
      };
      pendingRuns.set(runId, finalRun);
      await persist();
      options.onRunUpdated(finalRun);
      return finalRun;
    } finally {
      runningIds.delete(scheduleId);
      if (cleanupPath !== null && spec.archiveOnFinish) {
        await cleanupWorktree(spec.cwd, cleanupPath, {
          ...process.env,
          ...options.login.overlay,
        });
      }
    }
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
        const existing = schedules.get(spec.id);
        // Preserve remote progress if the remote already ran while the host was offline.
        if (
          existing &&
          existing.updatedAt > spec.updatedAt &&
          existing.runCount > spec.runCount &&
          spec.status === "active"
        ) {
          schedules.set(spec.id, {
            ...spec,
            runCount: existing.runCount,
            status: existing.status,
            nextRunAt: existing.nextRunAt,
            updatedAt: existing.updatedAt,
          });
        } else {
          schedules.set(spec.id, spec);
        }
      }
      for (const id of [...schedules.keys()]) {
        if (!seen.has(id)) schedules.delete(id);
      }
      await persist();
      return { synced: schedules.size };
    },

    async upsert(raw) {
      const spec = parseSpec(raw);
      schedules.set(spec.id, spec);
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
      for (const spec of [...schedules.values()]) {
        if (spec.status !== "active" || spec.nextRunAt === null) continue;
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
      await Promise.allSettled([...inFlightPromises]);
      await saveChain.catch(() => undefined);
    },
  };
}
