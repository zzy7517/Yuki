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
import type { Runtime, SessionOptions } from "@botiverse/oar";
import {
  applyProfileEnvOverlay,
  runScheduledPrompt,
  type ActiveScheduleSession,
  type ScheduledPromptOutcome,
} from "@yuki/runtimes";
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
import {
  SCHEDULE_BIND_METHOD,
  SCHEDULE_RUN_UPDATED,
  type ReplyOf,
  type ScheduleRunUpdated,
} from "@yuki/remote-protocol";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import type { Wire } from "../pipe/wire-service";
import { effectiveDirectoriesOf, type Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";
import type { RuntimeProfiles } from "../runtime-profiles";
import type { SshHosts } from "../ssh/hosts";
import type { RemoteProgram } from "../ssh/remote";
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
const DEFAULT_MAX_CONCURRENT_RUNS = 2;
const MAX_DETAIL_CHARS = 240;

export interface HostScheduleCreateInput extends ScheduleCreateInput {
  readonly initialStatus?: "active" | "paused" | undefined;
  readonly createdByKind?: ScheduleCreatorKind | undefined;
  readonly createdByAgentId?: string | null | undefined;
  readonly createdByConversationId?: string | null | undefined;
}

export interface LocalScheduleRunRequest {
  readonly schedule: ScheduleRecord;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
}

export type LocalScheduleRunOutcome = ScheduledPromptOutcome;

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
  readonly #localClaims = new Map<string, AbortController>();
  readonly #activeSessions = new Set<ActiveScheduleSession>();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #watchedMachines = new Set<string>();
  readonly #watchOffs: (() => void)[] = [];
  readonly #bindings = new WeakMap<RemoteProgram, Promise<void>>();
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
            if (this.#localClaims.has(id))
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
          if (!(await this.#syncSingleRemote(current, program)))
            throw new Refusal(
              "bad_state",
              "Could not verify the remote schedule before running it.",
            );
          const reply = await program.request(
            "schedules.runNow",
            { id },
            10 * 60_000,
          );
          const scoped =
            program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
          const owner = reply.run.definition?.owner;
          if (
            reply.run.scheduleId !== id ||
            (!scoped && owner && !this.#localOwner(current.machineId, owner))
          )
            throw new Refusal(
              "bad_state",
              "Unexpected remote schedule receipt.",
            );
          const ingested = this.ingestRemoteRun(current.machineId, reply.run);
          if (scoped || ingested !== null) {
            void program
              .request("schedules.pullRuns", { ackRunIds: [reply.run.id] })
              .catch(() => undefined);
          }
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

    // Do not commit an executor resolved against a different machine or binding.
    if (
      executorChanged &&
      (latest.machineId !== current.machineId ||
        latest.projectId !== current.projectId ||
        latest.directoryId !== current.directoryId ||
        latest.agentId !== current.agentId ||
        latest.runtimeId !== current.runtimeId ||
        latest.model !== current.model ||
        latest.thinkingLevel !== current.thinkingLevel)
    )
      throw new Refusal(
        "version_conflict",
        "Schedule executor or target changed during update",
      );

    const prompt =
      input.prompt !== undefined ? input.prompt.trim() : latest.prompt;
    if (prompt === "")
      throw new Refusal("bad_args", "Schedule prompt is required");

    const cron = input.cron !== undefined ? input.cron.trim() : latest.cron;
    const timezone =
      input.timezone !== undefined ? input.timezone.trim() : latest.timezone;
    const cronErr = validateCronExpression(cron);
    if (cronErr !== null) throw new Refusal("bad_args", cronErr);
    const tzErr = validateScheduleTimezone(timezone);
    if (tzErr !== null) throw new Refusal("bad_args", tzErr);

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

  #pause(
    id: string,
    now: number,
    lastError?: string,
  ): ScheduleRecord | undefined {
    this.#localClaims.get(id)?.abort();
    return this.store.update(id, {
      status: "paused",
      nextRunAt: null,
      pausedAt: now,
      remoteSyncedAt: null,
      updatedAt: now,
      ...(lastError ? { lastError } : {}),
    });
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
    const updated = this.#pause(id, nowMs)!;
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
      const completed =
        schedule.maxRuns === null
          ? 0
          : this.store.countCompletedRuns(schedule.id);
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
    for (const id of this.#localClaims.keys()) {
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
        this.#pause(record.id, nowMs);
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
        this.#pause(record.id, nowMs);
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
      const updated = this.#pause(
        record.id,
        nowMs,
        "Assigned agent was deleted",
      );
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
      if (this.#localClaims.has(schedule.id)) continue;
      const completed =
        schedule.maxRuns === null
          ? 0
          : this.store.countCompletedRuns(schedule.id);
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
      if (this.#localClaims.size >= this.#maxConcurrentRuns) break;
      const scheduledFor = schedule.nextRunAt;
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
      const promise = this.#executeLocalRun(
        schedule,
        "schedule",
        scheduledFor,
        {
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

  #scope(machineId: string): string {
    // Machines.seed persists a UUID per host database. Keep SSH aliases distinct.
    return `${this.#deps.primaryMachineId}:${machineId}`;
  }

  #localOwner(machineId: string, owner: RemoteScheduleSpec["owner"]): boolean {
    if (!owner || typeof owner.projectId !== "string") return false;
    const project = this.#deps.projects.get(owner.projectId);
    return (
      !!project &&
      effectiveDirectoriesOf(project).some(
        (dir) => dir.machineId === machineId && dir.id === owner.directoryId,
      )
    );
  }

  /** Legacy daemons have no conditional writes. A matching id alone cannot
   * authorize replacing an existing definition of unknown or foreign origin. */
  #legacyConflicts(
    machineId: string,
    snapshot: ReplyOf<"schedules.pullRuns">,
  ): Set<string> {
    const blocked = new Set<string>();
    const plans = new Map(snapshot.schedules.map((spec) => [spec.id, spec]));
    for (const spec of snapshot.schedules) {
      if (!this.#localOwner(machineId, spec.owner)) blocked.add(spec.id);
    }
    for (const run of snapshot.runs) {
      const owner = run.definition?.owner ?? plans.get(run.scheduleId)?.owner;
      if (!this.#localOwner(machineId, owner)) blocked.add(run.scheduleId);
    }
    return blocked;
  }

  async #checkRemoteWrite(
    program: RemoteProgram,
    machineId: string,
    id: string,
    blocked?: ReadonlySet<string>,
  ): Promise<void> {
    if (program.hello.capabilities.includes(SCHEDULE_BIND_METHOD))
      return this.#bindRemote(program, machineId, id);
    if (!program.hello.capabilities.includes("schedules.pullRuns"))
      throw new Error("Remote daemon cannot verify schedule ownership");
    const conflicts =
      blocked ??
      this.#legacyConflicts(
        machineId,
        await program.request("schedules.pullRuns", {}),
      );
    if (conflicts.has(id))
      throw new Error("Cannot verify legacy schedule ownership");
  }

  async #bindRemote(
    program: RemoteProgram,
    machineId: string,
    deletedId?: string,
  ): Promise<void> {
    if (!program.hello.capabilities.includes(SCHEDULE_BIND_METHOD)) return;
    const binding = this.#bindings.get(program);
    if (binding) return binding;
    const localIds = this.store
      .listByMachine(machineId)
      .map((record) => record.id);
    if (deletedId !== undefined && !localIds.includes(deletedId))
      localIds.push(deletedId);
    const request = program
      .request(SCHEDULE_BIND_METHOD, {
        scope: this.#scope(machineId),
        localIds,
      })
      .then((reply) => {
        if (reply.bound !== true)
          throw new Error("Remote schedule binding failed");
      })
      .catch((error: unknown) => {
        this.#bindings.delete(program);
        throw error;
      });
    this.#bindings.set(program, request);
    return request;
  }

  async #doSyncMachine(machineId: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.sync"))
      return;

    try {
      const scoped = program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
      await this.#bindRemote(program, machineId);
      // 1. Pull any runs completed while host was offline and ingest them idempotently.
      const pulled = await program.request("schedules.pullRuns", {});
      const blocked = scoped
        ? undefined
        : this.#legacyConflicts(machineId, pulled);
      const ackIds: string[] = [];
      for (const remoteRun of pulled.runs) {
        if (
          remoteRun.status === "running" ||
          blocked?.has(remoteRun.scheduleId)
        )
          continue;
        const ingested = this.ingestRemoteRun(machineId, remoteRun);
        // Only the bound daemon can identify receipts for a schedule deleted offline.
        if (scoped || ingested !== null) ackIds.push(remoteRun.id);
      }
      if (ackIds.length > 0) {
        await program.request("schedules.pullRuns", { ackRunIds: ackIds });
      }

      // 2. Push authoritative schedule definitions for this machine.
      const records = this.store.listByMachine(machineId);
      if (!scoped) {
        // Legacy daemons expose all hosts in one snapshot. Never replace it.
        for (const record of records)
          await this.#syncSingleRemote(record, program, blocked);
        return;
      }
      const specs: RemoteScheduleSpec[] = [];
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
        }
      }
      await program.request("schedules.sync", { schedules: specs });
      const syncedAt = this.#now();
      for (const spec of specs) this.#ackRemoteSpec(machineId, spec, syncedAt);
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
    const definition = remoteRun.definition;
    const owner = definition?.owner;
    const agentId = owner ? owner.agentId : schedule.agentId;
    const agent = agentId ? this.#deps.agents.get(agentId) : undefined;
    const executed = {
      ...schedule,
      projectId: owner?.projectId ?? schedule.projectId,
      directoryId: owner?.directoryId ?? schedule.directoryId,
      agentId:
        agent?.machineId === machineId && agent.systemRole === null
          ? agent.id
          : null,
      prompt:
        definition?.prompt ??
        (schedule.updatedAt > remoteRun.startedAt
          ? "Original prompt unavailable from this remote version."
          : schedule.prompt),
      name: definition?.name ?? schedule.name,
      archiveOnFinish: definition?.archiveOnFinish ?? schedule.archiveOnFinish,
    };
    const directory = effectiveDirectoriesOf(
      this.#deps.projects.get(executed.projectId),
    ).find((entry) => entry.id === executed.directoryId);
    // Only attribute a receipt to a known checkout on the reporting machine.
    const validTarget =
      directory?.machineId === machineId &&
      (!definition || directory.path === definition.cwd) &&
      !this.#deps.projects.isDeleted(executed.projectId);
    const sameTarget =
      validTarget &&
      schedule.projectId === executed.projectId &&
      schedule.directoryId === executed.directoryId;
    const conversationResult = validTarget
      ? this.#materializeConversation(executed, {
          prompt: executed.prompt,
          output: remoteRun.output,
          error: remoteRun.error,
          status: remoteRun.status === "succeeded" ? "succeeded" : "failed",
          startedAt: remoteRun.startedAt,
          finishedAt,
        })
      : null;

    const record: ScheduleRunRecord = {
      id: remoteRun.id,
      scheduleId: schedule.id,
      trigger: remoteRun.trigger,
      scheduledFor: remoteRun.scheduledFor,
      startedAt: remoteRun.startedAt,
      finishedAt,
      status: remoteRun.status,
      conversationId: conversationResult?.conversationId ?? null,
      agentId: executed.agentId,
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

    // History belongs to the run. Only a current receipt can advance the live plan.
    const newerRun =
      schedule.lastRunAt !== null && schedule.lastRunAt > finishedAt;
    const samePlan = definition
      ? definition.cron === schedule.cron &&
        definition.timezone === schedule.timezone &&
        definition.maxRuns === schedule.maxRuns
      : schedule.updatedAt <= remoteRun.startedAt;
    let status = schedule.status;
    let nextRunAt = schedule.nextRunAt;
    const currentReceipt = sameTarget && samePlan && !newerRun;
    if (status === "active") {
      const scheduled = remoteRun.trigger === "schedule";
      const reachedLimit =
        scheduled &&
        schedule.maxRuns !== null &&
        this.store.countCompletedRuns(schedule.id) >= schedule.maxRuns;
      if (reachedLimit || (currentReceipt && remoteRun.targetGone)) {
        status = "completed";
        nextRunAt = null;
      } else if (scheduled && currentReceipt && remoteRun.nextRunAt !== null) {
        nextRunAt = Math.max(nextRunAt ?? 0, remoteRun.nextRunAt);
      } else if (
        scheduled &&
        sameTarget &&
        !newerRun &&
        nextRunAt !== null &&
        nextRunAt <= finishedAt
      ) {
        // A legacy daemon may have stopped at an obsolete limit. Recompute from the
        // host definition, never clearing or moving a newer trigger backwards.
        nextRunAt = computeNextCronRunAt(
          schedule.cron,
          schedule.timezone,
          finishedAt,
        );
        if (nextRunAt === null) status = "completed";
      }
    }
    this.store.update(schedule.id, {
      status,
      nextRunAt,
      ...(!newerRun
        ? { lastRunAt: finishedAt, lastError: remoteRun.error }
        : {}),
      updatedAt: Math.max(schedule.updatedAt, finishedAt),
    });

    this.#deps.inbox.schedule(
      {
        runId: record.id,
        conversationId: conversationResult?.conversationId ?? null,
        messageId: conversationResult?.replyMessageId ?? null,
        title: titleFor(executed),
        detail:
          remoteRun.status === "succeeded"
            ? summarize(remoteRun.output, "Scheduled run finished")
            : summarize(remoteRun.error, "Scheduled run failed"),
        status: remoteRun.status === "succeeded" ? "succeeded" : "failed",
        actorAgentId: executed.agentId,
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
      nextAfterClaim?: number | null;
    },
  ): Promise<ScheduleRunView> {
    // Claim before yielding. Pausing revokes this attempt even if the user
    // resumes the schedule before the runtime finishes preparing.
    const claim = new AbortController();
    this.#localClaims.set(schedule.id, claim);
    if (trigger === "schedule") this.#push();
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

    const canStart = (): boolean => {
      const latest = this.store.get(schedule.id);
      return (
        latest !== undefined &&
        latest.machineId === schedule.machineId &&
        latest.projectId === schedule.projectId &&
        latest.directoryId === schedule.directoryId &&
        (manual || (!claim.signal.aborted && latest.status === "active"))
      );
    };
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
        if (!canStart()) {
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
      if (!canStart()) {
        return ephemeralRun({
          finishedAt: this.#now(),
          status: "failed",
          runtimeId,
          cwd: effectiveCwd,
          error: "Schedule was revoked before run started",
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
        const request = {
          schedule,
          cwd: effectiveCwd,
          runtimeId,
          model: schedule.model,
          thinkingLevel: schedule.thinkingLevel,
        };
        let result: LocalScheduleRunOutcome | null;
        if (this.#deps.localRunner) {
          result = await this.#deps.localRunner(request);
        } else {
          let profileEnv: SessionOptions["env"];
          let profileError: string | null = null;
          const agent = schedule.agentId
            ? this.#deps.agents.get(schedule.agentId)
            : undefined;
          if (agent?.profileId) {
            if (!this.#deps.runtimeProfiles) {
              profileError =
                "Isolated account profiles are unavailable on this host.";
            } else {
              try {
                const profile = this.#deps.runtimeProfiles.requireFor(
                  agent.profileId,
                  this.#deps.primaryMachineId,
                  runtimeId,
                );
                const prepared =
                  await this.#deps.runtimeProfiles.prepareLocal(profile);
                profileEnv = applyProfileEnvOverlay(undefined, prepared.env);
              } catch (error) {
                profileError =
                  error instanceof Error ? error.message : String(error);
              }
            }
          }
          if (!canStart()) {
            result = null;
          } else if (profileError !== null) {
            result = {
              output: null,
              error: profileError,
              nativeSessionId: null,
            };
          } else {
            result = await runScheduledPrompt({
              ...request,
              prompt: schedule.prompt,
              ...(profileEnv !== undefined ? { env: profileEnv } : {}),
              runtime: this.#deps.runtimeOf(runtimeId),
              runTimeoutMs: this.#deps.runTimeoutMs,
              activeSessions: this.#activeSessions,
              stopped: () => this.#stopped,
              canStart,
            });
          }
        }
        if (!result) {
          this.store.discardPendingRun(runId);
          this.#push();
          return ephemeralRun({
            finishedAt: this.#now(),
            status: "failed",
            runtimeId,
            cwd: effectiveCwd,
            error: "Schedule was revoked before run started",
          });
        }
        outcome = result;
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
      this.#localClaims.delete(schedule.id);
      if (cleanupPath !== null) {
        await cleanupLocalWorktree(repoHintCwd, cleanupPath);
      }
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
      owner: {
        projectId: schedule.projectId,
        directoryId: schedule.directoryId,
        agentId: schedule.agentId,
      },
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

  #ackRemoteSpec(
    machineId: string,
    spec: RemoteScheduleSpec,
    syncedAt: number,
  ): void {
    const latest = this.store.get(spec.id);
    if (
      latest?.machineId === machineId &&
      latest.updatedAt === spec.updatedAt
    ) {
      this.store.update(spec.id, { remoteSyncedAt: syncedAt });
    }
  }

  async #syncSingleRemote(
    requested: ScheduleRecord,
    program = this.#deps.ssh.program(requested.machineId),
    blocked?: ReadonlySet<string>,
  ): Promise<boolean> {
    // Deleting the previous machine's copy may have yielded to a move or delete.
    const schedule = this.store.get(requested.id);
    if (!schedule || schedule.machineId !== requested.machineId) return false;
    if (!program || !program.hello.capabilities.includes("schedules.upsert"))
      return false;
    try {
      await this.#checkRemoteWrite(
        program,
        schedule.machineId,
        requested.id,
        blocked,
      );
    } catch (error) {
      this.#deps.warn(
        `[schedules] binding failed for ${schedule.id}: ${String(error)}`,
      );
      return false;
    }
    const current = this.store.get(requested.id);
    if (current?.machineId !== requested.machineId) return false;
    const spec = this.#toRemoteSpec(current);
    if (!spec) return false;
    if (
      spec.profile &&
      !program.hello.capabilities.includes("runtime.profilePrepare")
    ) {
      this.#deps.warn(
        `[schedules] skipping remote sync for ${schedule.id}: remote daemon lacks isolated account profile support`,
      );
      return false;
    }
    try {
      await program.request("schedules.upsert", { schedule: spec });
      this.#ackRemoteSpec(schedule.machineId, spec, this.#now());
      this.#push();
      return true;
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote upsert failed for ${schedule.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async #deleteSingleRemote(machineId: string, id: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.delete"))
      return;
    try {
      await this.#checkRemoteWrite(program, machineId, id);
      if (this.store.get(id)?.machineId === machineId) return;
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
        if (method !== SCHEDULE_RUN_UPDATED) return;
        const run = params.run as ScheduleRunUpdated["run"] | undefined;
        if (!run || typeof run.id !== "string") return;
        if (run.status === "running") return;
        const program = this.#deps.ssh.program(machineId);
        const scoped =
          program?.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
        if (
          (scoped || params.scope !== undefined) &&
          params.scope !== this.#scope(machineId)
        )
          return;
        if (!scoped && !this.#localOwner(machineId, run.definition?.owner))
          return;
        const ingested = this.ingestRemoteRun(machineId, run);
        if (ingested === null && !scoped) return;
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
