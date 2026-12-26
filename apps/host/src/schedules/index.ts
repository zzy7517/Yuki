/*
 * Host schedule service: user-configured recurring independent sessions that land in the Inbox.
 *
 * - Never creates tasks on the task board: each run opens an independent standalone conversation
 *   (`ownContext: true`, `taskId: undefined`) and surfaces an unread `"schedule"` row in Inbox.
 * - Schedules whose project lives on the primary (local) machine tick and execute locally on the
 *   host using the shared 5-field IANA-timezone cron engine.
 * - Schedules whose project lives on an SSH machine sync to that machine's `apps/remote` daemon
 *   so the remote daemon triggers independently even while the local host sleeps or SSH drops.
 *   When SSH connects (or live while connected), runs are ingested idempotently into standalone
 *   conversations and the Inbox.
 */
import { execFile } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Event, Runtime, Session, SessionOptions } from "@botiverse/oar";
import {
  advanceCronRunPast,
  computeNextCronRunAt,
  isAgentRuntime,
  isThinkingLevel,
  validateCronExpression,
  validateScheduleTimezone,
  type RemoteScheduleRun,
  type RemoteScheduleSpec,
  type ScheduleCreateInput,
  type ScheduleCreatorKind,
  type ScheduleIsolation,
  type ScheduleRunTrigger,
  type ScheduleRunView,
  type ScheduleUpdateInput,
  type ScheduleView,
} from "@yuki/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import type { Wire } from "../pipe/wire-service";
import { effectiveDirectoriesOf, type Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";
import type { RuntimeProfiles } from "../runtime-profiles";
import { applyProfileEnvOverlay } from "@yuki/runtimes";
import type { SshHosts } from "../ssh/hosts";
import { newId, type Store } from "../store";
import type { TaskInbox } from "../tasks/inbox";
import { op, publish, Refusal } from "../wire";
import {
  SchedulesStore,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from "./store";

const execFileAsync = promisify(execFile);

const TICK_INTERVAL_MS = 1_000;
const GIT_TIMEOUT_MS = 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_CONCURRENT_RUNS = 2;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_DETAIL_CHARS = 240;

export interface HostScheduleCreateInput extends ScheduleCreateInput {
  readonly initialStatus?: "active" | "paused" | undefined;
  readonly createdByKind?: ScheduleCreatorKind | undefined;
  readonly createdByAgentId?: string | null | undefined;
  readonly createdByConversationId?: string | null | undefined;
}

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

export interface LocalScheduleRunRequest {
  readonly schedule: ScheduleRecord;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
}

export interface LocalScheduleRunOutcome {
  readonly output: string | null;
  readonly error: string | null;
  readonly nativeSessionId: string | null;
}

export type LocalScheduleRunner = (
  request: LocalScheduleRunRequest,
) => Promise<LocalScheduleRunOutcome>;

export interface HostSchedulesDeps {
  readonly store: Store;
  readonly wire: Wire;
  readonly projects: Projects;
  readonly agents: Agents;
  readonly bindings: RuntimeBindings;
  readonly engine: Engine;
  readonly inbox: TaskInbox;
  readonly ssh: SshHosts;
  readonly primaryMachineId: string;
  readonly dataDir: string;
  readonly runtimeProfiles?: RuntimeProfiles | undefined;
  readonly runtimeOf: (runtimeId: string) => Runtime | undefined;
  readonly localRunner?: LocalScheduleRunner | undefined;
  readonly runTimeoutMs?: number | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly timer?: boolean | undefined;
  readonly warn: (message: string) => void;
}

function summarize(text: string | null, fallback: string): string {
  const cleaned = (text ?? "").replace(/\s+/g, " ").trim();
  if (cleaned === "") return fallback;
  return cleaned.length > MAX_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_DETAIL_CHARS - 1)}…`
    : cleaned;
}

function titleFor(schedule: ScheduleRecord): string {
  const trimmed = schedule.name.trim();
  if (trimmed !== "") return trimmed;
  const line = schedule.prompt.split(/\r?\n/)[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || "Scheduled run";
}

function parseIsolation(raw: unknown): ScheduleIsolation {
  if (raw === undefined || raw === null || raw === "local") return "local";
  if (raw === "worktree") return "worktree";
  throw new Refusal("bad_args", "isolation must be 'local' or 'worktree'");
}

function parseMaxRuns(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new Refusal("bad_args", "maxRuns must be a positive integer");
  }
  return raw;
}

async function createLocalWorktree(
  cwd: string,
  worktreeRoot: string,
  runId: string,
): Promise<{ cwd: string; cleanupPath: string }> {
  const cleanEnv = gitEnv(process.env);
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
      `Worktree isolation requested, but '${cwd}' is not a valid git repository (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (repoRoot === "") {
    throw new Error(
      `Worktree isolation requested, but '${cwd}' has no git worktree root`,
    );
  }
  await mkdir(worktreeRoot, { recursive: true });
  const target = join(worktreeRoot, `sched-${runId.slice(0, 12)}`);
  try {
    await execFileAsync(
      "git",
      ["-C", repoRoot, "worktree", "add", "--detach", target, "HEAD"],
      { env: cleanEnv, timeout: GIT_TIMEOUT_MS },
    );
  } catch (error) {
    throw new Error(
      `Failed to create isolated git worktree at '${target}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { cwd: target, cleanupPath: target };
}

async function cleanupLocalWorktree(
  repoHintCwd: string,
  worktreePath: string,
): Promise<void> {
  const cleanEnv = gitEnv(process.env);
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

export class HostSchedules {
  readonly store: SchedulesStore;
  readonly #deps: HostSchedulesDeps;
  readonly #now: () => number;
  readonly #maxConcurrentRuns: number;
  readonly #runningLocalIds = new Set<string>();
  readonly #activeSessions = new Set<ActiveScheduleSession>();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #watchedMachines = new Set<string>();
  readonly #watchOffs: (() => void)[] = [];
  readonly #syncInFlight = new Map<string, Promise<void>>();
  #tickTimer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(deps: HostSchedulesDeps) {
    this.#deps = deps;
    this.store = new SchedulesStore(deps.store);
    this.#now = deps.now ?? Date.now;
    const rawCap = deps.maxConcurrentRuns;
    this.#maxConcurrentRuns =
      rawCap !== undefined && Number.isFinite(rawCap) && rawCap >= 1
        ? Math.floor(rawCap)
        : DEFAULT_MAX_CONCURRENT_RUNS;
  }

  register(): () => void {
    const { wire } = this.#deps;
    const offs: (() => void)[] = [
      publish(
        wire,
        "schedules",
        { list: () => this.listViews() },
        { eager: true },
      ),
      op(
        wire,
        "schedules",
        "create",
        async (args) => {
          const name = args.optionalString("name");
          const directoryId = args.optionalString("directoryId");
          const timezone = args.optionalString("timezone");
          const archiveOnFinish = args.optionalBoolean("archiveOnFinish");
          const schedule = await this.createSchedule({
            ...(name === undefined ? {} : { name }),
            prompt: args.string("prompt"),
            projectId: args.string("projectId"),
            ...(directoryId === undefined ? {} : { directoryId }),
            agentId: args.nullableString("agentId") ?? null,
            runtimeId: args.nullableString("runtimeId") ?? null,
            model: args.nullableString("model") ?? null,
            thinkingLevel: args.nullableString("thinkingLevel") ?? null,
            cron: args.string("cron"),
            ...(timezone === undefined ? {} : { timezone }),
            isolation: parseIsolation(args.raw("isolation")),
            ...(archiveOnFinish === undefined ? {} : { archiveOnFinish }),
            maxRuns: parseMaxRuns(args.raw("maxRuns")),
            createdByKind: "user",
          });
          return { schedule };
        },
        { unordered: true },
      ),
      op(
        wire,
        "schedules",
        "update",
        async (args) => {
          const patch: ScheduleUpdateInput = { id: args.string("id") };
          if (args.raw("name") !== undefined) {
            patch.name = args.optionalString("name") ?? "";
          }
          if (args.raw("prompt") !== undefined) {
            patch.prompt = args.string("prompt");
          }
          if (args.raw("projectId") !== undefined) {
            const nextProjectId = args.optionalString("projectId");
            if (nextProjectId !== undefined) patch.projectId = nextProjectId;
          }
          if (args.raw("directoryId") !== undefined) {
            const nextDirId = args.optionalString("directoryId");
            if (nextDirId !== undefined) patch.directoryId = nextDirId;
          }
          if (args.raw("agentId") !== undefined) {
            patch.agentId = args.nullableString("agentId") ?? null;
          }
          if (args.raw("runtimeId") !== undefined) {
            patch.runtimeId = args.nullableString("runtimeId") ?? null;
          }
          if (args.raw("model") !== undefined) {
            patch.model = args.nullableString("model") ?? null;
          }
          if (args.raw("thinkingLevel") !== undefined) {
            patch.thinkingLevel = args.nullableString("thinkingLevel") ?? null;
          }
          if (args.raw("cron") !== undefined) {
            patch.cron = args.string("cron");
          }
          if (args.raw("timezone") !== undefined) {
            patch.timezone = args.string("timezone");
          }
          if (args.raw("isolation") !== undefined) {
            patch.isolation = parseIsolation(args.raw("isolation"));
          }
          if (args.raw("archiveOnFinish") !== undefined) {
            const nextArchive = args.optionalBoolean("archiveOnFinish");
            if (nextArchive !== undefined) patch.archiveOnFinish = nextArchive;
          }
          if (args.raw("maxRuns") !== undefined) {
            patch.maxRuns = parseMaxRuns(args.raw("maxRuns"));
          }
          const schedule = await this.updateSchedule(patch);
          return { schedule };
        },
        { unordered: true },
      ),
      op(
        wire,
        "schedules",
        "pause",
        async (args) => ({
          schedule: await this.pauseSchedule(args.string("id")),
        }),
        { unordered: true },
      ),
      op(
        wire,
        "schedules",
        "resume",
        async (args) => ({
          schedule: await this.resumeSchedule(args.string("id")),
        }),
        { unordered: true },
      ),
      op(
        wire,
        "schedules",
        "delete",
        async (args) => ({
          deleted: await this.deleteSchedule(args.string("id")),
        }),
        { unordered: true },
      ),
      op(
        wire,
        "schedules",
        "runNow",
        async (args) => {
          const id = args.string("id");
          const current = this.store.get(id);
          if (!current || this.#deps.projects.isDeleted(current.projectId))
            throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
          if (current.status === "completed")
            throw new Refusal("bad_state", "Schedule is already completed");
          if (current.machineId === this.#deps.primaryMachineId) {
            if (this.#runningLocalIds.has(id))
              throw new Refusal("busy", "Schedule is already running");
            const run = await this.#executeLocalRun(
              current,
              "manual",
              this.#now(),
            );
            return {
              schedule: this.#viewOf(this.store.get(id) ?? current),
              run,
            };
          }
          const program = this.#deps.ssh.program(current.machineId);
          if (!program)
            throw new Refusal(
              "machine_offline",
              "Remote SSH machine is offline; connect it to trigger a manual run.",
            );
          if (!program.hello.capabilities.includes("schedules.runNow"))
            throw new Refusal(
              "remote_upgrade_required",
              "Remote daemon needs reconnect/upgrade before running schedules.",
            );
          await this.#syncSingleRemote(current);
          const reply = await program.request(
            "schedules.runNow",
            { id },
            10 * 60_000,
          );
          const ingested = this.ingestRemoteRun(current.machineId, reply.run);
          void program
            .request("schedules.pullRuns", { ackRunIds: [reply.run.id] })
            .catch(() => undefined);
          return {
            schedule: this.#viewOf(this.store.get(id) ?? current),
            run: ingested,
          };
        },
        { unordered: true },
      ),
      op(wire, "schedules", "runs", (args) => {
        const rawLimit = args.raw("limit");
        const limit =
          typeof rawLimit === "number" && Number.isFinite(rawLimit)
            ? rawLimit
            : 50;
        return { runs: this.listRuns(args.string("id"), limit) };
      }),
    ];

    const offSsh = this.#deps.ssh.onChange((machineId) => {
      this.#ensureMachineWatcher(machineId);
      if (this.#deps.ssh.program(machineId) !== null) {
        void this.syncMachine(machineId);
      }
    });
    offs.push(offSsh);
    for (const host of this.#deps.ssh.list()) {
      this.#ensureMachineWatcher(host.machineId);
    }

    return () => {
      this.stop();
      for (const off of offs) off();
    };
  }

  getView(id: string): ScheduleView | undefined {
    const current = this.store.get(id);
    if (!current || this.#deps.projects.isDeleted(current.projectId)) {
      return undefined;
    }
    return this.#viewOf(current);
  }

  async createSchedule(input: HostScheduleCreateInput): Promise<ScheduleView> {
    const prompt = input.prompt.trim();
    if (prompt === "")
      throw new Refusal("bad_args", "Schedule prompt is required");
    const cron = input.cron.trim();
    const cronError = validateCronExpression(cron);
    if (cronError !== null) throw new Refusal("bad_args", cronError);
    const timezone = (input.timezone ?? "UTC").trim();
    const tzError = validateScheduleTimezone(timezone);
    if (tzError !== null) throw new Refusal("bad_args", tzError);

    const project = this.#deps.projects.require(input.projectId);
    if (project.archived)
      throw new Refusal("bad_args", "Choose an active project");
    const projectDirs = effectiveDirectoriesOf(project);
    const directory =
      input.directoryId !== undefined
        ? projectDirs.find((entry) => entry.id === input.directoryId)
        : project.mode === "git"
          ? projectDirs[0]
          : this.#deps.projects.requirePrimary(project);
    if (!directory)
      throw new Refusal(
        "bad_args",
        project.mode === "git"
          ? "Git project has no bound checkout directory yet"
          : "Directory does not belong to the selected project",
      );
    const targetMachineId = directory.machineId;

    const resolved = await this.#resolveExecutor(targetMachineId, {
      agentId: input.agentId ?? null,
      runtimeId: input.runtimeId ?? null,
      model: input.model ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
    });

    const isolation = parseIsolation(input.isolation);
    const archiveOnFinish = input.archiveOnFinish ?? true;
    const maxRuns = parseMaxRuns(input.maxRuns);
    const nowMs = this.#now();
    const initialStatus =
      input.initialStatus === "paused" ? "paused" : "active";
    const nextRunAt = computeNextCronRunAt(cron, timezone, nowMs);
    if (nextRunAt === null) {
      throw new Refusal(
        "bad_args",
        `Cron expression '${cron}' never matches in timezone '${timezone}'`,
      );
    }

    const record = this.store.create({
      name: (input.name ?? "").trim(),
      prompt,
      projectId: project.id,
      directoryId: directory.id,
      machineId: targetMachineId,
      agentId: resolved.agentId,
      runtimeId: resolved.runtimeId,
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel,
      cron,
      timezone,
      isolation,
      archiveOnFinish,
      maxRuns,
      status: initialStatus,
      nextRunAt: initialStatus === "active" ? nextRunAt : null,
      lastRunAt: null,
      pausedAt: initialStatus === "paused" ? nowMs : null,
      lastError: null,
      remoteSyncedAt: null,
      createdByKind: input.createdByKind === "agent" ? "agent" : "user",
      createdByAgentId: input.createdByAgentId ?? null,
      createdByConversationId: input.createdByConversationId ?? null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    this.#push();
    if (record.machineId !== this.#deps.primaryMachineId) {
      await this.#syncSingleRemote(record);
    }
    return this.#viewOf(this.store.get(record.id) ?? record);
  }

  async updateSchedule(input: ScheduleUpdateInput): Promise<ScheduleView> {
    const id = input.id;
    const current = this.store.get(id);
    if (!current || this.#deps.projects.isDeleted(current.projectId))
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);

    let projectId = current.projectId;
    let directoryId = current.directoryId;
    let machineId = current.machineId;

    if (input.projectId !== undefined || input.directoryId !== undefined) {
      const nextProjectId = input.projectId ?? current.projectId;
      const project = this.#deps.projects.require(nextProjectId);
      if (project.archived)
        throw new Refusal("bad_args", "Choose an active project");
      const projectDirs = effectiveDirectoriesOf(project);
      const directory =
        input.directoryId !== undefined
          ? projectDirs.find((entry) => entry.id === input.directoryId)
          : nextProjectId === current.projectId
            ? (projectDirs.find((entry) => entry.id === current.directoryId) ??
              (project.mode === "git"
                ? projectDirs[0]
                : this.#deps.projects.requirePrimary(project)))
            : project.mode === "git"
              ? projectDirs[0]
              : this.#deps.projects.requirePrimary(project);
      if (!directory)
        throw new Refusal(
          "bad_args",
          project.mode === "git"
            ? "Git project has no bound checkout directory yet"
            : "Directory does not belong to the selected project",
        );
      projectId = project.id;
      directoryId = directory.id;
      machineId = directory.machineId;
    }

    const prompt =
      input.prompt !== undefined ? input.prompt.trim() : current.prompt;
    if (prompt === "")
      throw new Refusal("bad_args", "Schedule prompt is required");

    const cron = input.cron !== undefined ? input.cron.trim() : current.cron;
    const timezone =
      input.timezone !== undefined ? input.timezone.trim() : current.timezone;
    const cronErr = validateCronExpression(cron);
    if (cronErr !== null) throw new Refusal("bad_args", cronErr);
    const tzErr = validateScheduleTimezone(timezone);
    if (tzErr !== null) throw new Refusal("bad_args", tzErr);

    const executorChanged =
      input.agentId !== undefined ||
      input.runtimeId !== undefined ||
      input.model !== undefined ||
      input.thinkingLevel !== undefined ||
      machineId !== current.machineId;
    let agentId = current.agentId;
    let runtimeId = current.runtimeId;
    let model = current.model;
    let thinkingLevel = current.thinkingLevel;
    if (executorChanged) {
      this.#deps.projects.require(projectId);
      const requestedAgentId =
        input.agentId !== undefined ? (input.agentId ?? null) : current.agentId;
      const requestedRuntimeId =
        input.runtimeId !== undefined
          ? (input.runtimeId ?? null)
          : input.agentId !== undefined && requestedAgentId === null
            ? null
            : current.runtimeId;
      const resolved = await this.#resolveExecutor(machineId, {
        agentId: requestedAgentId,
        runtimeId: requestedRuntimeId,
        model:
          input.model !== undefined ? (input.model ?? null) : current.model,
        thinkingLevel:
          input.thinkingLevel !== undefined
            ? (input.thinkingLevel ?? null)
            : current.thinkingLevel,
      });
      agentId = resolved.agentId;
      runtimeId = resolved.runtimeId;
      model = resolved.model;
      thinkingLevel = resolved.thinkingLevel;
    }

    const latest = this.store.get(id);
    if (!latest || this.#deps.projects.isDeleted(latest.projectId))
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);

    const isolation =
      input.isolation !== undefined
        ? parseIsolation(input.isolation)
        : latest.isolation;
    const archiveOnFinish =
      input.archiveOnFinish !== undefined
        ? input.archiveOnFinish
        : latest.archiveOnFinish;
    const maxRuns =
      input.maxRuns !== undefined
        ? parseMaxRuns(input.maxRuns)
        : latest.maxRuns;
    const name = input.name !== undefined ? input.name.trim() : latest.name;

    const updateNowMs = this.#now();
    const cadenceChanged = cron !== latest.cron || timezone !== latest.timezone;
    const maxRunsChanged = maxRuns !== latest.maxRuns;
    let status = latest.status;
    let nextRunAt = latest.nextRunAt;
    if (maxRunsChanged) {
      const completed = this.store.countCompletedRuns(id);
      if (status === "active" && maxRuns !== null && completed >= maxRuns) {
        status = "completed";
        nextRunAt = null;
      } else if (
        status === "completed" &&
        (maxRuns === null || completed < maxRuns)
      ) {
        status = "active";
        nextRunAt = null;
      }
    }
    if (status === "active" && (cadenceChanged || nextRunAt === null)) {
      nextRunAt = computeNextCronRunAt(cron, timezone, updateNowMs);
      if (nextRunAt === null) {
        throw new Refusal(
          "bad_args",
          `Cron expression '${cron}' never matches in timezone '${timezone}'`,
        );
      }
    }

    const updated = this.store.update(id, {
      name,
      prompt,
      projectId,
      directoryId,
      machineId,
      agentId,
      runtimeId,
      model,
      thinkingLevel,
      cron,
      timezone,
      isolation,
      archiveOnFinish,
      maxRuns,
      status,
      ...(status === "active" ? { pausedAt: null } : {}),
      nextRunAt,
      remoteSyncedAt: null,
      updatedAt: updateNowMs,
    });
    if (!updated)
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    this.#push();

    if (
      latest.machineId !== this.#deps.primaryMachineId &&
      latest.machineId !== updated.machineId
    ) {
      await this.#deleteSingleRemote(latest.machineId, id);
    }
    if (updated.machineId !== this.#deps.primaryMachineId) {
      await this.#syncSingleRemote(updated);
    }
    return this.#viewOf(this.store.get(id) ?? updated);
  }

  async pauseSchedule(id: string): Promise<ScheduleView> {
    const current = this.store.get(id);
    if (!current || this.#deps.projects.isDeleted(current.projectId))
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    if (current.status === "completed")
      throw new Refusal("bad_state", "Schedule is already completed");
    if (current.status === "paused") {
      return this.#viewOf(current);
    }
    const nowMs = this.#now();
    const updated = this.store.update(id, {
      status: "paused",
      nextRunAt: null,
      pausedAt: nowMs,
      remoteSyncedAt: null,
      updatedAt: nowMs,
    })!;
    this.#push();
    if (updated.machineId !== this.#deps.primaryMachineId) {
      await this.#syncSingleRemote(updated);
    }
    return this.#viewOf(this.store.get(id) ?? updated);
  }

  async resumeSchedule(id: string): Promise<ScheduleView> {
    const current = this.store.get(id);
    if (!current || this.#deps.projects.isDeleted(current.projectId))
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    if (current.status === "completed")
      throw new Refusal("bad_state", "Schedule is already completed");
    const project = this.#deps.projects.get(current.projectId);
    if (!project || project.archived)
      throw new Refusal(
        "bad_state",
        "Restore the project before resuming this schedule",
      );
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
    const nowMs = this.#now();
    const nextRunAt = computeNextCronRunAt(
      current.cron,
      current.timezone,
      nowMs,
    );
    if (nextRunAt === null) {
      throw new Refusal(
        "bad_args",
        `Cron expression '${current.cron}' never matches in timezone '${current.timezone}'`,
      );
    }
    const updated = this.store.update(id, {
      status: "active",
      pausedAt: null,
      nextRunAt,
      remoteSyncedAt: null,
      updatedAt: nowMs,
    })!;
    this.#push();
    if (updated.machineId !== this.#deps.primaryMachineId) {
      await this.#syncSingleRemote(updated);
    }
    return this.#viewOf(this.store.get(id) ?? updated);
  }

  async deleteSchedule(id: string): Promise<boolean> {
    const current = this.store.get(id);
    if (!current) return false;
    const deleted = this.store.delete(id);
    this.#push();
    if (deleted && current.machineId !== this.#deps.primaryMachineId) {
      await this.#deleteSingleRemote(current.machineId, id);
    }
    return deleted;
  }

  listRuns(id: string, limit = 50): ScheduleRunView[] {
    const current = this.store.get(id);
    if (!current || this.#deps.projects.isDeleted(current.projectId))
      throw new Refusal("unknown_schedule", `Schedule '${id}' not found`);
    const clamped = Math.max(
      1,
      Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)),
    );
    return this.store.listRuns(id, clamped);
  }

  recover(): void {
    const nowMs = this.#now();
    // 1. Mark any interrupted local runs failed and notify Inbox.
    const interrupted = this.store.markInterruptedLocalRunsFailed(
      this.#deps.primaryMachineId,
      nowMs,
      "The host restarted before this scheduled run finished.",
    );
    for (const run of interrupted) {
      const schedule = this.store.get(run.scheduleId);
      if (schedule) {
        this.#deps.inbox.schedule(
          {
            runId: run.id,
            conversationId: run.conversationId,
            title: titleFor(schedule),
            detail: run.error ?? "Scheduled run interrupted by restart",
            status: "failed",
            actorAgentId: run.agentId,
            at: nowMs,
          },
          nowMs,
        );
      }
    }

    // 2. Fast-forward stale local nextRunAt past now (no catch-up flood).
    for (const schedule of this.store.listActiveByMachine(
      this.#deps.primaryMachineId,
    )) {
      const completed = this.store.countCompletedRuns(schedule.id);
      if (schedule.maxRuns !== null && completed >= schedule.maxRuns) {
        this.store.update(schedule.id, {
          status: "completed",
          nextRunAt: null,
          updatedAt: nowMs,
        });
        continue;
      }
      if (schedule.nextRunAt === null || schedule.nextRunAt <= nowMs) {
        const next = computeNextCronRunAt(
          schedule.cron,
          schedule.timezone,
          nowMs,
        );
        this.store.update(schedule.id, {
          nextRunAt: next,
          status: next === null ? "completed" : "active",
          updatedAt: nowMs,
        });
      }
    }

    this.#push();

    // 3. Start 1s local tick loop.
    if (this.#deps.timer !== false && this.#tickTimer === undefined) {
      this.#tickTimer = setInterval(() => {
        void this.tick().catch((error) => {
          this.#deps.warn(
            `[schedules] tick failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, TICK_INTERVAL_MS);
      this.#tickTimer.unref?.();
    }

    // 4. Sync any SSH machines already connected.
    for (const host of this.#deps.ssh.list()) {
      this.#ensureMachineWatcher(host.machineId);
      if (this.#deps.ssh.program(host.machineId) !== null) {
        void this.syncMachine(host.machineId);
      }
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#tickTimer !== undefined) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
    for (const off of this.#watchOffs.splice(0)) off();
    this.#watchedMachines.clear();
    for (const entry of [...this.#activeSessions]) {
      this.#activeSessions.delete(entry);
      entry.cancel("Scheduled session aborted on shutdown");
      void entry.abort().finally(() => {
        void entry.dispose();
      });
    }
  }

  runningLocal(): { id: string; name: string }[] {
    const out: { id: string; name: string }[] = [];
    for (const id of this.#runningLocalIds) {
      const record = this.store.get(id);
      out.push({
        id,
        name: record ? titleFor(record) : id,
      });
    }
    return out;
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.#inFlight]);
  }

  listViews(): ScheduleView[] {
    const stats = this.store.statsBySchedule();
    return this.store
      .list()
      .filter((record) => !this.#deps.projects.isDeleted(record.projectId))
      .map((record) => this.#viewOf(record, stats.get(record.id)));
  }

  /** Pause active schedules and update remote daemons when a project is archived. */
  onProjectArchived(projectId: string): void {
    const nowMs = this.#now();
    const remoteMachines = new Set<string>();
    let changed = false;
    for (const record of this.store.list()) {
      if (record.projectId !== projectId) continue;
      if (record.machineId !== this.#deps.primaryMachineId) {
        remoteMachines.add(record.machineId);
      }
      if (record.status === "active") {
        this.store.update(record.id, {
          status: "paused",
          nextRunAt: null,
          pausedAt: nowMs,
          remoteSyncedAt: null,
          updatedAt: nowMs,
        });
        changed = true;
      }
    }
    if (changed) this.#push();
    for (const machineId of remoteMachines) {
      void this.syncMachine(machineId);
    }
  }

  /** Pause active schedules, hide them from views, and remove them from SSH daemons on project soft-delete. */
  onProjectDeleted(projectIds: readonly string[]): void {
    if (projectIds.length === 0) return;
    const deletedSet = new Set(projectIds);
    const nowMs = this.#now();
    const remoteDeletes: { machineId: string; id: string }[] = [];
    let changed = false;
    for (const record of this.store.list()) {
      if (!deletedSet.has(record.projectId)) continue;
      changed = true;
      if (record.status === "active") {
        this.store.update(record.id, {
          status: "paused",
          nextRunAt: null,
          pausedAt: nowMs,
          remoteSyncedAt: null,
          updatedAt: nowMs,
        });
      }
      if (record.machineId !== this.#deps.primaryMachineId) {
        remoteDeletes.push({ machineId: record.machineId, id: record.id });
      }
    }
    if (changed) this.#push();
    for (const item of remoteDeletes) {
      void this.#deleteSingleRemote(item.machineId, item.id);
    }
  }

  /** Pause active schedules pinned to an agent that was soft-deleted and sync SSH daemons. */
  onAgentDeleted(agentId: string): void {
    const nowMs = this.#now();
    const remoteUpdates: ScheduleRecord[] = [];
    let changed = false;
    for (const record of this.store.list()) {
      if (record.agentId !== agentId || record.status !== "active") continue;
      const updated = this.store.update(record.id, {
        status: "paused",
        nextRunAt: null,
        pausedAt: nowMs,
        lastError: "Assigned agent was deleted",
        remoteSyncedAt: null,
        updatedAt: nowMs,
      });
      changed = true;
      if (updated && updated.machineId !== this.#deps.primaryMachineId) {
        remoteUpdates.push(updated);
      }
    }
    if (changed) this.#push();
    for (const updated of remoteUpdates) {
      void this.#syncSingleRemote(updated);
    }
  }

  async tick(nowMs = this.#now()): Promise<void> {
    if (this.#stopped) return;
    const active = this.store
      .listActiveByMachine(this.#deps.primaryMachineId)
      .sort((a, b) => {
        const aDue = a.nextRunAt ?? Number.POSITIVE_INFINITY;
        const bDue = b.nextRunAt ?? Number.POSITIVE_INFINITY;
        if (aDue !== bDue) return aDue - bDue;
        return a.createdAt - b.createdAt;
      });
    for (const schedule of active) {
      if (this.#runningLocalIds.has(schedule.id)) continue;
      const completed = this.store.countCompletedRuns(schedule.id);
      if (schedule.maxRuns !== null && completed >= schedule.maxRuns) {
        this.store.update(schedule.id, {
          status: "completed",
          nextRunAt: null,
          updatedAt: nowMs,
        });
        this.#push();
        continue;
      }
      if (schedule.nextRunAt === null || schedule.nextRunAt > nowMs) continue;
      // Enforce bounded concurrency so simultaneous schedules (e.g. 09:00 daily)
      // never stampede host resources; remaining due schedules are picked up on
      // subsequent 1s ticks as soon as a slot frees.
      if (this.#runningLocalIds.size >= this.#maxConcurrentRuns) break;
      const scheduledFor = schedule.nextRunAt;
      // Claim synchronously before spawning so concurrent ticks never double-fire.
      this.#runningLocalIds.add(schedule.id);
      const isFinal =
        schedule.maxRuns !== null && completed + 1 >= schedule.maxRuns;
      const nextAfterClaim = isFinal
        ? null
        : advanceCronRunPast(
            schedule.cron,
            schedule.timezone,
            computeNextCronRunAt(
              schedule.cron,
              schedule.timezone,
              scheduledFor,
            ) ?? nowMs,
            nowMs,
          );
      this.store.update(schedule.id, {
        nextRunAt: nextAfterClaim,
        updatedAt: nowMs,
      });
      this.#push();

      const promise = this.#executeLocalRun(
        schedule,
        "schedule",
        scheduledFor,
        {
          alreadyReserved: true,
          nextAfterClaim,
        },
      )
        .then(() => undefined)
        .catch((error) => {
          this.#deps.warn(
            `[schedules] run failed for ${schedule.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.#inFlight.delete(promise);
        });
      this.#inFlight.add(promise);
    }
  }

  async syncMachine(machineId: string): Promise<void> {
    if (machineId === this.#deps.primaryMachineId) return;
    const inflight = this.#syncInFlight.get(machineId);
    if (inflight) {
      await inflight;
      return;
    }
    const work = this.#doSyncMachine(machineId).finally(() => {
      if (this.#syncInFlight.get(machineId) === work) {
        this.#syncInFlight.delete(machineId);
      }
    });
    this.#syncInFlight.set(machineId, work);
    await work;
  }

  async #doSyncMachine(machineId: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.sync"))
      return;

    try {
      // 1. Pull any runs completed while host was offline and ingest them idempotently.
      const pulled = await program.request("schedules.pullRuns", {});
      const ackIds: string[] = [];
      for (const remoteRun of pulled.runs) {
        if (remoteRun.status === "running") continue;
        this.ingestRemoteRun(machineId, remoteRun);
        ackIds.push(remoteRun.id);
      }
      if (ackIds.length > 0) {
        await program.request("schedules.pullRuns", { ackRunIds: ackIds });
      }

      // 2. Push authoritative schedule definitions for this machine.
      const records = this.store.listByMachine(machineId);
      const specs: RemoteScheduleSpec[] = [];
      const syncedIds: string[] = [];
      const supportsProfiles = program.hello.capabilities.includes(
        "runtime.profilePrepare",
      );
      for (const record of records) {
        const spec = this.#toRemoteSpec(record);
        if (spec !== null) {
          if (spec.profile && !supportsProfiles) {
            this.#deps.warn(
              `[schedules] skipping remote sync for ${record.id}: remote daemon lacks isolated account profile support`,
            );
            continue;
          }
          specs.push(spec);
          syncedIds.push(record.id);
        }
      }
      await program.request("schedules.sync", { schedules: specs });
      const syncedAt = this.#now();
      for (const id of syncedIds) {
        this.store.update(id, { remoteSyncedAt: syncedAt });
      }
      this.#push();
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote sync failed for ${machineId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  ingestRemoteRun(
    machineId: string,
    remoteRun: RemoteScheduleRun,
  ): ScheduleRunView | null {
    const schedule = this.store.get(remoteRun.scheduleId);
    if (!schedule || schedule.machineId !== machineId) return null;

    // Idempotent deduplication: never create a duplicate conversation or inbox row.
    const existing = this.store.getRun(remoteRun.id);
    if (existing && existing.status !== "running") return existing;

    const finishedAt = remoteRun.finishedAt ?? this.#now();
    const conversationResult = this.#materializeConversation(schedule, {
      prompt: schedule.prompt,
      output: remoteRun.output,
      error: remoteRun.error,
      status: remoteRun.status === "succeeded" ? "succeeded" : "failed",
      startedAt: remoteRun.startedAt,
      finishedAt,
    });

    const record: ScheduleRunRecord = {
      id: remoteRun.id,
      scheduleId: schedule.id,
      trigger: remoteRun.trigger,
      scheduledFor: remoteRun.scheduledFor,
      startedAt: remoteRun.startedAt,
      finishedAt,
      status: remoteRun.status,
      conversationId: conversationResult?.conversationId ?? null,
      agentId: schedule.agentId,
      runtimeId: remoteRun.runtimeId,
      cwd: remoteRun.cwd,
      output: remoteRun.output,
      error: remoteRun.error,
      syncedFromRemote: true,
    };

    if (existing) {
      this.store.updateRun(record.id, record);
    } else {
      this.store.insertRun(record);
    }

    const completedCount = this.store.countCompletedRuns(schedule.id);
    let nextStatus = schedule.status;
    let nextRunAt = remoteRun.nextRunAt;
    if (remoteRun.targetGone || remoteRun.scheduleStatus === "completed") {
      nextStatus = "completed";
      nextRunAt = null;
    } else if (
      remoteRun.trigger === "schedule" &&
      schedule.maxRuns !== null &&
      completedCount >= schedule.maxRuns
    ) {
      nextStatus = "completed";
      nextRunAt = null;
    } else if (schedule.status === "paused") {
      nextRunAt = null;
    }

    this.store.update(schedule.id, {
      status: nextStatus,
      nextRunAt,
      lastRunAt: finishedAt,
      lastError: remoteRun.error,
      remoteSyncedAt: this.#now(),
      updatedAt: finishedAt,
    });

    this.#deps.inbox.schedule(
      {
        runId: record.id,
        conversationId: conversationResult?.conversationId ?? null,
        messageId: conversationResult?.replyMessageId ?? null,
        title: titleFor(schedule),
        detail:
          remoteRun.status === "succeeded"
            ? summarize(remoteRun.output, "Scheduled run finished")
            : summarize(remoteRun.error, "Scheduled run failed"),
        status: remoteRun.status === "succeeded" ? "succeeded" : "failed",
        actorAgentId: schedule.agentId,
        at: finishedAt,
      },
      finishedAt,
    );

    this.#push();
    return this.store.getRun(record.id) ?? record;
  }

  async #executeLocalRun(
    schedule: ScheduleRecord,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
    options?: {
      alreadyReserved?: boolean;
      nextAfterClaim?: number | null;
    },
  ): Promise<ScheduleRunView> {
    if (!options?.alreadyReserved) {
      this.#runningLocalIds.add(schedule.id);
    }
    const runId = newId();
    const startedAt = this.#now();
    const manual = trigger === "manual";
    let cleanupPath: string | null = null;
    let repoHintCwd = "";
    const ephemeralRun = (fields: {
      finishedAt: number;
      status: "succeeded" | "failed";
      runtimeId: string | null;
      cwd: string | null;
      conversationId?: string | null;
      output?: string | null;
      error: string | null;
    }): ScheduleRunView => ({
      id: runId,
      scheduleId: schedule.id,
      trigger,
      scheduledFor,
      startedAt,
      finishedAt: fields.finishedAt,
      status: fields.status,
      conversationId: fields.conversationId ?? null,
      agentId: schedule.agentId,
      runtimeId: fields.runtimeId,
      cwd: fields.cwd,
      output: fields.output ?? null,
      error: fields.error,
    });

    try {
      const projectDeleted = this.#deps.projects.isDeleted(schedule.projectId);
      const project = this.#deps.projects.get(schedule.projectId);
      const directory = effectiveDirectoriesOf(project).find(
        (entry) => entry.id === schedule.directoryId,
      );
      let directoryGone = false;
      let setupError: string | null = null;
      if (project && !projectDeleted && !project.archived && directory) {
        try {
          const info = await stat(directory.path);
          if (!info.isDirectory()) directoryGone = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT" || code === "ENOTDIR") {
            directoryGone = true;
          } else {
            setupError = `Cannot access working directory '${directory.path}': ${error instanceof Error ? error.message : String(error)}`;
          }
        }
      }

      if (
        !project ||
        projectDeleted ||
        project.archived ||
        !directory ||
        directoryGone
      ) {
        const finishedAt = this.#now();
        const reason =
          !project || projectDeleted || project.archived
            ? "Project no longer exists or is archived"
            : "Working directory no longer exists";
        if (!this.store.get(schedule.id)) {
          return ephemeralRun({
            finishedAt,
            status: "failed",
            runtimeId: schedule.runtimeId,
            cwd: directory?.path ?? null,
            error: reason,
          });
        }
        const failedRun = this.store.insertRun({
          id: runId,
          scheduleId: schedule.id,
          trigger,
          scheduledFor,
          startedAt,
          finishedAt,
          status: "failed",
          conversationId: null,
          agentId: schedule.agentId,
          runtimeId: schedule.runtimeId,
          cwd: directory?.path ?? null,
          output: null,
          error: reason,
          syncedFromRemote: false,
        });
        this.store.update(schedule.id, {
          status: "completed",
          nextRunAt: null,
          lastRunAt: finishedAt,
          lastError: reason,
          updatedAt: finishedAt,
        });
        this.#deps.inbox.schedule(
          {
            runId,
            conversationId: null,
            title: titleFor(schedule),
            detail: reason,
            status: "failed",
            actorAgentId: schedule.agentId,
            at: finishedAt,
          },
          finishedAt,
        );
        this.#push();
        return failedRun;
      }

      repoHintCwd = directory.path;
      let effectiveCwd = directory.path;
      if (setupError === null && schedule.isolation === "worktree") {
        try {
          const prepared = await createLocalWorktree(
            directory.path,
            join(this.#deps.dataDir, "schedule-worktrees"),
            runId,
          );
          effectiveCwd = prepared.cwd;
          cleanupPath = prepared.cleanupPath;
        } catch (error) {
          setupError = error instanceof Error ? error.message : String(error);
        }
      }

      const runtimeId = this.#resolveRuntimeId(schedule);
      // Pre-spawn revocation fence: re-read authoritative state after async directory/worktree
      // setup so a schedule deleted or paused while setting up never spawns a stale LLM session.
      const freshBeforeSpawn = this.store.get(schedule.id);
      if (!freshBeforeSpawn) {
        return ephemeralRun({
          finishedAt: this.#now(),
          status: "failed",
          runtimeId,
          cwd: effectiveCwd,
          error: "Schedule was deleted before run started",
        });
      }
      if (!manual && freshBeforeSpawn.status !== "active") {
        return ephemeralRun({
          finishedAt: this.#now(),
          status: "failed",
          runtimeId,
          cwd: effectiveCwd,
          error: "Schedule was paused before run started",
        });
      }
      this.store.insertRun({
        id: runId,
        scheduleId: schedule.id,
        trigger,
        scheduledFor,
        startedAt,
        finishedAt: null,
        status: "running",
        conversationId: null,
        agentId: schedule.agentId,
        runtimeId,
        cwd: effectiveCwd,
        output: null,
        error: null,
        syncedFromRemote: false,
      });
      this.#push();

      let outcome: LocalScheduleRunOutcome;
      if (setupError !== null) {
        outcome = {
          output: null,
          error: setupError,
          nativeSessionId: null,
        };
      } else if (runtimeId === null) {
        outcome = {
          output: null,
          error: "No runtime configured for this schedule",
          nativeSessionId: null,
        };
      } else {
        const runner =
          this.#deps.localRunner ?? ((req) => this.#runLocalOarPrompt(req));
        outcome = await runner({
          schedule,
          cwd: effectiveCwd,
          runtimeId,
          model: schedule.model,
          thinkingLevel: schedule.thinkingLevel,
        });
      }

      const finishedAt = this.#now();
      const status = outcome.error === null ? "succeeded" : "failed";
      const latest = this.store.get(schedule.id);
      if (!latest) {
        return ephemeralRun({
          finishedAt,
          status,
          runtimeId,
          cwd: effectiveCwd,
          output: outcome.output,
          error: outcome.error,
        });
      }
      const materialized = this.#materializeConversation(schedule, {
        prompt: schedule.prompt,
        output: outcome.output,
        error: outcome.error,
        status,
        startedAt,
        finishedAt,
      });

      const updatedRun =
        this.store.updateRun(runId, {
          finishedAt,
          status,
          conversationId: materialized?.conversationId ?? null,
          output: outcome.output,
          error: outcome.error,
        }) ??
        ephemeralRun({
          finishedAt,
          status,
          conversationId: materialized?.conversationId ?? null,
          runtimeId,
          cwd: effectiveCwd,
          output: outcome.output,
          error: outcome.error,
        });

      const completed = this.store.countCompletedRuns(schedule.id);
      let nextStatus = latest.status;
      let nextRunAt = latest.nextRunAt;
      if (!manual && latest.status === "active") {
        if (latest.maxRuns !== null && completed >= latest.maxRuns) {
          nextStatus = "completed";
          nextRunAt = null;
        } else {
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
              latest.cron === schedule.cron &&
              latest.timezone === schedule.timezone;
            const claimFloor = sameCadence
              ? (options?.nextAfterClaim ?? latest.nextRunAt)
              : latest.nextRunAt;
            nextRunAt =
              claimFloor !== null ? Math.max(claimFloor, computed) : computed;
          }
        }
      }
      this.store.update(schedule.id, {
        status: nextStatus,
        nextRunAt,
        lastRunAt: finishedAt,
        lastError: outcome.error,
        updatedAt: finishedAt,
      });

      this.#deps.inbox.schedule(
        {
          runId,
          conversationId: materialized?.conversationId ?? null,
          messageId: materialized?.replyMessageId ?? null,
          title: titleFor(schedule),
          detail:
            status === "succeeded"
              ? summarize(outcome.output, "Scheduled run finished")
              : summarize(outcome.error, "Scheduled run failed"),
          status,
          actorAgentId: schedule.agentId,
          at: finishedAt,
        },
        finishedAt,
      );

      this.#push();
      return updatedRun;
    } finally {
      this.#runningLocalIds.delete(schedule.id);
      if (cleanupPath !== null) {
        await cleanupLocalWorktree(repoHintCwd, cleanupPath);
      }
    }
  }

  async #runLocalOarPrompt(
    request: LocalScheduleRunRequest,
  ): Promise<LocalScheduleRunOutcome> {
    if (this.#stopped) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId: null,
      };
    }
    const runtime = this.#deps.runtimeOf(request.runtimeId);
    if (!runtime) {
      return {
        output: null,
        error: `Runtime '${request.runtimeId}' is not available`,
        nativeSessionId: null,
      };
    }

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
          error: `Runtime '${request.runtimeId}' is not installed`,
          nativeSessionId: null,
        };
      }
      if (this.#stopped) {
        return {
          output: null,
          error: "Scheduled session aborted on shutdown",
          nativeSessionId: null,
        };
      }
      let profileEnv: SessionOptions["env"];
      const agent = request.schedule.agentId
        ? this.#deps.agents.get(request.schedule.agentId)
        : undefined;
      if (agent?.profileId) {
        if (!this.#deps.runtimeProfiles) {
          return {
            output: null,
            error: "Isolated account profiles are unavailable on this host.",
            nativeSessionId: null,
          };
        }
        try {
          const profile = this.#deps.runtimeProfiles.requireFor(
            agent.profileId,
            this.#deps.primaryMachineId,
            request.runtimeId,
          );
          const prepared =
            await this.#deps.runtimeProfiles.prepareLocal(profile);
          profileEnv = prepared.env;
        } catch (error) {
          return {
            output: null,
            error: error instanceof Error ? error.message : String(error),
            nativeSessionId: null,
          };
        }
      }
      const model = modelIdOf(request.model);
      const sessionOptions: SessionOptions = {
        cwd: request.cwd,
        ...(model !== null ? { model } : {}),
        ...(request.thinkingLevel !== null
          ? { effort: request.thinkingLevel }
          : {}),
        ...(profileEnv !== undefined
          ? { env: applyProfileEnvOverlay(undefined, profileEnv) }
          : {}),
        ...(request.runtimeId === "claude"
          ? { disallowedTools: ["AskUserQuestion"] }
          : {}),
      };
      session = await runtime.session(installation, sessionOptions);
      const rootId = session.id;
      if (this.#stopped) {
        await abortSession();
        return {
          output: null,
          error: "Scheduled session aborted on shutdown",
          nativeSessionId: rootId,
        };
      }
      let textBuffer = "";
      let settle: ((error: string | null) => void) | undefined;
      const done = new Promise<string | null>((resolve) => {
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
        settle?.(error);
      };

      activeEntry = {
        cancel: (reason) => finish(reason),
        abort: abortSession,
        dispose: disposeSession,
      };
      this.#activeSessions.add(activeEntry);

      const timeoutMs = this.#deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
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
          if (textBuffer.length < MAX_OUTPUT_CHARS) textBuffer += event.text;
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
        .prompt(request.schedule.prompt)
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
      const error = await done;
      void promptPromise;
      const trimmed = textBuffer.trim();
      return {
        output: trimmed === "" ? null : trimmed.slice(0, MAX_OUTPUT_CHARS),
        error,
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
        this.#activeSessions.delete(activeEntry);
      }
      if (abortPromise !== null) {
        await abortPromise;
      }
      await disposeSession();
    }
  }

  /** Creates a standalone independent conversation (never on the task board) for a schedule run. */
  #materializeConversation(
    schedule: ScheduleRecord,
    run: {
      prompt: string;
      output: string | null;
      error: string | null;
      status: "succeeded" | "failed";
      startedAt: number;
      finishedAt: number;
    },
  ): { conversationId: string; replyMessageId: string } | null {
    const project = this.#deps.projects.get(schedule.projectId);
    if (!project) return null;
    const dirs = effectiveDirectoriesOf(project);
    const directory =
      dirs.find((entry) => entry.id === schedule.directoryId) ?? dirs[0];
    if (!directory) return null;

    const agent =
      schedule.agentId !== null
        ? this.#deps.agents.get(schedule.agentId)
        : undefined;
    const agentIds = agent ? [agent.id] : [];

    const conversation = this.#deps.engine.conversations.create(
      {
        name: titleFor(schedule),
        directoryIds: [directory.id],
        agentIds,
        stewardId: agent?.id ?? null,
        ownContext: true,
      },
      {
        project,
        directories: [directory],
        agentOf: (id: string) => this.#deps.agents.get(id),
      },
    );

    const promptRow = this.#deps.engine.timeline.append({
      conversationId: conversation.id,
      kind: "message",
      author: "user",
      text: run.prompt,
      status: "done",
      createdAt: run.startedAt,
      data: { scheduleId: schedule.id },
    });

    const replyRow = this.#deps.engine.timeline.append({
      conversationId: conversation.id,
      kind: "message",
      author: agent ? "agent" : "system",
      agentId: agent?.id ?? null,
      text:
        run.status === "succeeded"
          ? (run.output ?? "")
          : (run.error ?? "Scheduled run failed"),
      status: run.status === "succeeded" ? "done" : "failed",
      rootMessageId: promptRow.id,
      replyToId: promptRow.id,
      createdAt: run.finishedAt,
      data: {
        scheduleId: schedule.id,
        ...(run.error !== null ? { error: run.error } : {}),
      },
    });

    if (schedule.archiveOnFinish) {
      this.#deps.engine.conversations.update(conversation.id, {
        archived: true,
      });
    }

    this.#deps.engine.publishConversation(conversation.id);
    this.#deps.wire.pushNow("conversations");
    this.#deps.wire.pushNow(`conversations.${conversation.id}`);
    if (schedule.archiveOnFinish) {
      this.#deps.wire.pushNow("archivedConversations");
    }
    return {
      conversationId: conversation.id,
      replyMessageId: replyRow.id,
    };
  }

  async #resolveExecutor(
    machineId: string,
    input: {
      agentId: string | null;
      runtimeId: string | null;
      model: string | null;
      thinkingLevel: string | null;
    },
  ): Promise<{
    agentId: string | null;
    runtimeId: string;
    model: string | null;
    thinkingLevel: string | null;
  }> {
    if (input.agentId !== null && input.agentId.trim() !== "") {
      const agent = this.#deps.agents.require(input.agentId.trim());
      if (agent.systemRole !== null) {
        throw new Refusal(
          "bad_args",
          "Choose a regular agent for this schedule",
        );
      }
      if ((agent.machineId ?? this.#deps.primaryMachineId) !== machineId) {
        throw new Refusal(
          "agent_other_machine",
          "Choose an agent on the project's machine",
        );
      }
      const model =
        input.model !== null && input.model.trim() !== ""
          ? input.model.trim()
          : (agent.model ?? null);
      const thinkingLevel =
        input.thinkingLevel !== null && input.thinkingLevel.trim() !== ""
          ? input.thinkingLevel.trim()
          : (agent.thinkingLevel ?? null);
      return {
        agentId: agent.id,
        runtimeId: agent.runtime,
        model,
        thinkingLevel,
      };
    }

    if (input.runtimeId !== null && input.runtimeId.trim() !== "") {
      const runtime = input.runtimeId.trim();
      if (!isAgentRuntime(runtime)) {
        throw new Refusal("bad_args", `Unknown runtime '${runtime}'`);
      }
      const thinkingLevel =
        input.thinkingLevel !== null && input.thinkingLevel.trim() !== ""
          ? input.thinkingLevel.trim()
          : null;
      if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel)) {
        throw new Refusal(
          "bad_args",
          `Invalid thinking level '${thinkingLevel}'`,
        );
      }
      const rawModel = input.model?.trim() || null;
      const scopedModel =
        rawModel === null
          ? null
          : rawModel.includes(":")
            ? rawModel
            : `${runtime}:${rawModel}`;
      const resolvedAgent = await this.#deps.bindings.resolve({
        runtime,
        machineId,
        ...(scopedModel !== null ? { model: scopedModel } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      });
      return {
        agentId: resolvedAgent.id,
        runtimeId: runtime,
        model: scopedModel ?? resolvedAgent.model ?? null,
        thinkingLevel: thinkingLevel ?? resolvedAgent.thinkingLevel ?? null,
      };
    }

    // Fallback to the first available agent on the same machine.
    const fallback = this.#deps.agents
      .list()
      .find(
        (entry) =>
          entry.systemRole === null &&
          (entry.machineId ?? this.#deps.primaryMachineId) === machineId,
      );
    if (!fallback) {
      throw new Refusal(
        "bad_args",
        "Choose an agent or runtime on the project's machine",
      );
    }
    return {
      agentId: fallback.id,
      runtimeId: fallback.runtime,
      model: input.model?.trim() || fallback.model || null,
      thinkingLevel:
        input.thinkingLevel?.trim() || fallback.thinkingLevel || null,
    };
  }

  #resolveRuntimeId(schedule: ScheduleRecord): string | null {
    if (schedule.runtimeId) return schedule.runtimeId;
    if (schedule.agentId) {
      return this.#deps.agents.get(schedule.agentId)?.runtime ?? null;
    }
    return null;
  }

  #toRemoteSpec(schedule: ScheduleRecord): RemoteScheduleSpec | null {
    if (this.#deps.projects.isDeleted(schedule.projectId)) return null;
    const project = this.#deps.projects.get(schedule.projectId);
    if (!project || project.archived) return null;
    const directory = effectiveDirectoriesOf(project).find(
      (entry) => entry.id === schedule.directoryId,
    );
    const runtimeId = this.#resolveRuntimeId(schedule);
    if (!directory || !runtimeId) return null;
    const agent = schedule.agentId
      ? this.#deps.agents.get(schedule.agentId)
      : undefined;
    let profileRef: RemoteScheduleSpec["profile"];
    if (agent?.profileId) {
      if (!this.#deps.runtimeProfiles) return null;
      const profile = this.#deps.runtimeProfiles.get(agent.profileId);
      if (
        !profile ||
        profile.machineId !== schedule.machineId ||
        profile.runtime !== runtimeId
      ) {
        return null;
      }
      profileRef = {
        id: profile.id,
        sharedHostAssets: profile.sharedHostAssets,
      };
    }
    return {
      id: schedule.id,
      name: schedule.name,
      prompt: schedule.prompt,
      cwd: directory.path,
      runtimeId,
      model: schedule.model,
      thinkingLevel: schedule.thinkingLevel,
      ...(profileRef === undefined ? {} : { profile: profileRef }),
      cron: schedule.cron,
      timezone: schedule.timezone,
      isolation: schedule.isolation,
      archiveOnFinish: schedule.archiveOnFinish,
      maxRuns: schedule.maxRuns,
      status: schedule.status,
      nextRunAt: schedule.nextRunAt,
      runCount: this.store.countCompletedRuns(schedule.id),
      updatedAt: schedule.updatedAt,
    };
  }

  async #syncSingleRemote(schedule: ScheduleRecord): Promise<void> {
    const program = this.#deps.ssh.program(schedule.machineId);
    if (!program || !program.hello.capabilities.includes("schedules.upsert"))
      return;
    const spec = this.#toRemoteSpec(schedule);
    if (!spec) return;
    if (
      spec.profile &&
      !program.hello.capabilities.includes("runtime.profilePrepare")
    ) {
      this.#deps.warn(
        `[schedules] skipping remote sync for ${schedule.id}: remote daemon lacks isolated account profile support`,
      );
      return;
    }
    try {
      await program.request("schedules.upsert", { schedule: spec });
      this.store.update(schedule.id, { remoteSyncedAt: this.#now() });
      this.#push();
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote upsert failed for ${schedule.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async #deleteSingleRemote(machineId: string, id: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.delete"))
      return;
    try {
      await program.request("schedules.delete", { id });
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote delete failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #ensureMachineWatcher(machineId: string): void {
    if (
      machineId === this.#deps.primaryMachineId ||
      this.#watchedMachines.has(machineId)
    ) {
      return;
    }
    try {
      const off = this.#deps.ssh.watch(machineId, (method, params) => {
        if (method !== "schedules.runUpdated") return;
        const run = params.run as RemoteScheduleRun | undefined;
        if (!run || typeof run.id !== "string") return;
        if (run.status === "running") return;
        this.ingestRemoteRun(machineId, run);
        const program = this.#deps.ssh.program(machineId);
        if (program?.hello.capabilities.includes("schedules.pullRuns")) {
          void program
            .request("schedules.pullRuns", { ackRunIds: [run.id] })
            .catch(() => undefined);
        }
      });
      this.#watchedMachines.add(machineId);
      this.#watchOffs.push(off);
    } catch {
      // Host may have been removed concurrently.
    }
  }

  #viewOf(
    record: ScheduleRecord,
    stats?: { runCount: number; lastRunStatus: ScheduleView["lastRunStatus"] },
  ): ScheduleView {
    const project = this.#deps.projects.get(record.projectId);
    const directory = effectiveDirectoriesOf(project).find(
      (entry) => entry.id === record.directoryId,
    );
    const runCount =
      stats?.runCount ?? this.store.countCompletedRuns(record.id);
    const lastRunStatus =
      stats?.lastRunStatus ??
      this.store.listRuns(record.id, 1)[0]?.status ??
      null;
    return {
      ...record,
      cwd: directory?.path ?? "",
      runCount,
      lastRunStatus,
    };
  }

  #push(): void {
    this.#deps.wire.pushNow("schedules");
  }
}
