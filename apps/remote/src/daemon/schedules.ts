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
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isIsolatedProfileRuntime,
  validateCronExpression,
  validateScheduleTimezone,
  type RemoteScheduleRun,
  type RemoteScheduleSpec,
  type ScheduleRunTrigger,
} from "@yuki/client-contracts";
import { createScheduleWorktree } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  isValidProfileId,
  nextRunAfterClaim,
  scheduleAfterRun,
  scheduleConcurrency,
  scheduleOnStartup,
  scheduleTick,
  runScheduledPrompt,
  stopScheduledSessions,
  type ActiveScheduleSession,
  type AgentProfileStore,
  type ProfileEnvOverlay,
  type Registry,
  type ScheduledPromptOutcome,
} from "@yuki/runtimes";
import type { LoginShellCapture } from "../login-env";
import { ErrorCode } from "@yuki/remote-protocol";
import { isRemoteScheduleRun } from "@yuki/remote-protocol/schedule-run";
import { badRequest, Refused } from "./errors";

// Keep unrecognized records intact on disk, but only send valid receipts to a host.
type StoredRun = RemoteScheduleRun | Record<string, unknown>;

interface PersistedState {
  readonly version: 2;
  readonly owners: Readonly<Record<string, string>>;
  readonly schedules: RemoteScheduleSpec[];
  readonly pendingRuns: StoredRun[];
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
  readonly onRunDiscarded?: (runId: string, scope: string | undefined) => void;
  readonly onRunStarted?: RemoteSchedulesOptions["onRunUpdated"];
  readonly onRunUpdated: (
    run: RemoteScheduleRun,
    scope: string | undefined,
  ) => void;
}

export interface RemoteSchedules {
  init(): Promise<void>;
  bind(scope: string, localIds: readonly string[]): Promise<void>;
  sync(
    schedules: readonly RemoteScheduleSpec[],
    scope?: string,
  ): Promise<{ synced: number }>;
  upsert(
    schedule: RemoteScheduleSpec,
    scope?: string,
  ): Promise<{ synced: true }>;
  remove(id: string, scope?: string): Promise<{ deleted: boolean }>;
  runNow(id: string, scope?: string): Promise<{ run: RemoteScheduleRun }>;
  pullRuns(
    ackRunIds?: readonly string[],
    scope?: string,
  ): Promise<{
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
  if (!isObject(raw)) {
    throw badRequest("schedule must be an object");
  }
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
  if (id === "") {
    throw badRequest("schedule id is required");
  }
  if (prompt === "") {
    throw badRequest("schedule prompt is required");
  }
  if (cwd === "") {
    throw badRequest("schedule cwd is required");
  }
  if (runtimeId === "") {
    throw badRequest("schedule runtimeId is required");
  }
  const cronErr = validateCronExpression(cron);
  if (cronErr !== null) {
    throw badRequest(cronErr);
  }
  const tzErr = validateScheduleTimezone(timezone);
  if (tzErr !== null) {
    throw badRequest(tzErr);
  }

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

  let profile: RemoteScheduleSpec["profile"] = undefined;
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

  const owner = raw.owner;
  return {
    ...(isObject(owner) &&
    typeof owner.projectId === "string" &&
    typeof owner.directoryId === "string" &&
    (typeof owner.agentId === "string" || owner.agentId === null)
      ? {
          owner: {
            projectId: owner.projectId,
            directoryId: owner.directoryId,
            agentId: owner.agentId,
          },
        }
      : {}),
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

function isPermanentMissingDirectoryError(error: unknown): boolean {
  return (
    isObject(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** Owns the v2 snapshot. A schedule's definition and its last receipt can
 * outlive each other, so owner validation and pruning must consider both. */
class ScheduleStore {
  readonly #dir: string;
  readonly #stateFile: string;
  readonly #schedules = new Map<string, RemoteScheduleSpec>();
  readonly #pendingRuns = new Map<string, StoredRun>();
  readonly #owners = new Map<string, string>();
  #saveChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: Pick<
      RemoteSchedulesOptions,
      "root" | "log" | "onRunUpdated" | "onRunStarted" | "onRunDiscarded"
    >,
    private readonly now: () => number,
    private readonly claims: ReadonlyMap<string, AbortController>,
  ) {
    this.#dir = join(options.root, "schedules");
    this.#stateFile = join(this.#dir, "state.json");
  }

  #liveIds(): Set<string> {
    const ids = new Set(this.#schedules.keys());
    for (const { scheduleId } of this.#pendingRuns.values()) {
      if (typeof scheduleId === "string") {
        ids.add(scheduleId);
      }
    }
    return ids;
  }

  async #persist(): Promise<void> {
    const active = this.#liveIds();
    for (const id of this.#owners.keys()) {
      if (!active.has(id)) {
        this.#owners.delete(id);
      }
    }
    const snapshot: PersistedState = {
      version: 2,
      owners: Object.fromEntries(this.#owners),
      schedules: [...this.#schedules.values()],
      pendingRuns: [...this.#pendingRuns.values()],
    };
    this.#saveChain = this.#write(snapshot, this.#saveChain);
    await this.#saveChain;
  }

  async #write(
    snapshot: PersistedState,
    previous: Promise<void>,
  ): Promise<void> {
    // Each caller observes its own write failure. Later saves can still succeed.
    await previous.catch(() => null);
    await mkdir(this.#dir, { recursive: true });
    const tmp = `${this.#stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshot, null, 2), {
      mode: 0o600,
    });
    await rename(tmp, this.#stateFile);
  }

  async drain(): Promise<void> {
    await this.#saveChain.catch(() => null);
  }

  readonly init = async (): Promise<void> => {
    const currentNow = this.now();
    let raw = "";
    try {
      raw = await readFile(this.#stateFile, "utf8");
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "ENOENT") {
        return;
      }
      this.options.log("schedules.load_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
      if (!isObject(parsed)) {
        throw new Error("Invalid schedule state");
      }
    } catch {
      const backup = `${this.#stateFile}.corrupt.${String(currentNow)}`;
      await rename(this.#stateFile, backup).catch(() => null);
      this.options.log("schedules.corrupt_state", {
        file: this.#stateFile,
        backup,
      });
      return;
    }
    if (parsed.version === 2) {
      if (!isObject(parsed.owners)) {
        throw new Error("Missing schedule ownership");
      }
      for (const [id, owner] of Object.entries(parsed.owners)) {
        if (typeof owner !== "string" || !owner.trim()) {
          throw new Error("Invalid schedule owner");
        }
        this.#owners.set(id, owner);
      }
    } else if (parsed.version !== 1 && parsed.version !== undefined) {
      throw new Error("Unsupported schedule state version");
    }
    let dirty = false;

    if (Array.isArray(parsed.schedules)) {
      for (const item of parsed.schedules) {
        try {
          const spec = parseSpec(item);
          const progress = scheduleOnStartup(spec, spec.runCount, currentNow);
          if (progress) {
            dirty = true;
          }
          this.#schedules.set(
            spec.id,
            progress ? { ...spec, ...progress } : spec,
          );
        } catch {
          dirty = true;
        }
      }
    }

    if (Array.isArray(parsed.pendingRuns)) {
      for (const run of parsed.pendingRuns) {
        if (!isObject(run) || typeof run.id !== "string") {
          continue;
        }
        if (run.status === "running" && isRemoteScheduleRun(run)) {
          this.#pendingRuns.set(run.id, {
            ...run,
            status: "failed",
            finishedAt: currentNow,
            error: "Remote daemon restarted before the scheduled run completed",
          });
          dirty = true;
        } else {
          this.#pendingRuns.set(run.id, run);
        }
      }
    }

    if (dirty) {
      await this.#persist();
    }
  };

  #mergeIncomingSpec(spec: RemoteScheduleSpec): RemoteScheduleSpec {
    const existing = this.#schedules.get(spec.id);
    if (!existing) {
      return spec;
    }
    const runCount = Math.max(existing.runCount, spec.runCount);
    const claim = this.claims.get(spec.id);
    if (spec.status !== "active") {
      claim?.abort();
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
      (existing.cwd !== spec.cwd ||
        !sameCadence ||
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
      ...(claim && !claim.signal.aborted && sameCadence
        ? { nextRunAt: existing.nextRunAt }
        : {}),
    };
  }

  #validateOwner(
    id: string,
    scope: string | undefined,
    known: Set<string>,
  ): void {
    if (known.has(id) && this.#owners.get(id) !== scope) {
      throw badRequest(
        "Schedule belongs to another host or has not been claimed",
      );
    }
  }

  #apply(spec: RemoteScheduleSpec, scope: string | undefined): void {
    if (scope !== undefined) {
      this.#owners.set(spec.id, scope);
    }
    this.#schedules.set(spec.id, this.#mergeIncomingSpec(spec));
  }

  #remove(id: string): boolean {
    this.claims.get(id)?.abort();
    return this.#schedules.delete(id);
  }

  readonly bind: RemoteSchedules["bind"] = async (scope, localIds) => {
    // Pre-upgrade records have no owner. Only a host that already has this
    // schedule's UUID may adopt it. An empty snapshot never claims anything.
    const ids = this.#liveIds();
    let changed = false;
    for (const id of localIds) {
      if (ids.has(id) && !this.#owners.has(id)) {
        this.#owners.set(id, scope);
        changed = true;
      }
    }
    if (changed) {
      await this.#persist();
    }
  };

  readonly sync: RemoteSchedules["sync"] = async (incoming, scope) => {
    // Validate the full snapshot before changing any claims or definitions.
    const known = this.#liveIds();
    const parsed = incoming.map((item) => parseSpec(item));
    const seen = new Set<string>();
    for (const spec of parsed) {
      this.#validateOwner(spec.id, scope, known);
      if (seen.has(spec.id)) {
        throw badRequest("Duplicate schedule id");
      }
      seen.add(spec.id);
    }
    for (const spec of parsed) {
      this.#apply(spec, scope);
    }
    for (const id of this.#schedules.keys()) {
      if (this.#owners.get(id) === scope && !seen.has(id)) {
        this.#remove(id);
      }
    }
    await this.#persist();
    return { synced: seen.size };
  };

  readonly upsert: RemoteSchedules["upsert"] = async (raw, scope) => {
    const spec = parseSpec(raw);
    this.#validateOwner(spec.id, scope, this.#liveIds());
    this.#apply(spec, scope);
    await this.#persist();
    return { synced: true };
  };

  readonly remove: RemoteSchedules["remove"] = async (id, scope) => {
    const trimmed = id.trim();
    if (trimmed === "") {
      throw badRequest("schedule id is required");
    }
    if (this.#owners.get(trimmed) !== scope) {
      return { deleted: false };
    }
    const deleted = this.#remove(trimmed);
    if (deleted) {
      await this.#persist();
    }
    return { deleted };
  };

  readonly pullRuns: RemoteSchedules["pullRuns"] = async (ackRunIds, scope) => {
    let dirty = false;
    if (ackRunIds !== undefined) {
      for (const id of ackRunIds) {
        const existing = this.#pendingRuns.get(id);
        if (
          isRemoteScheduleRun(existing) &&
          this.#owners.get(existing.scheduleId) === scope &&
          existing.status !== "running"
        ) {
          this.#pendingRuns.delete(id);
          dirty = true;
        }
      }
    }
    if (dirty) {
      await this.#persist();
    }
    const runs = [...this.#pendingRuns.values()]
      .filter((run) => isRemoteScheduleRun(run))
      .filter((run) => this.#owners.get(run.scheduleId) === scope)
      .toSorted((left, right) => left.startedAt - right.startedAt);
    return {
      runs,
      schedules: [...this.#schedules.values()].filter(
        (spec) => this.#owners.get(spec.id) === scope,
      ),
    };
  };

  forManualRun(id: string, scope: string | undefined): RemoteScheduleSpec {
    const spec = this.#schedules.get(id);
    if (!spec || this.#owners.get(id) !== scope) {
      throw new Refused(
        ErrorCode.bad_request,
        `Schedule '${id}' is not registered on this remote machine`,
      );
    }
    if (spec.status === "completed") {
      throw new Refused(
        ErrorCode.bad_request,
        `Schedule '${id}' is already completed`,
      );
    }
    return spec;
  }

  get(id: string): RemoteScheduleSpec | undefined {
    return this.#schedules.get(id);
  }

  ordered(): RemoteScheduleSpec[] {
    return [...this.#schedules.values()].toSorted((a, b) => {
      const aDue = a.nextRunAt ?? Number.POSITIVE_INFINITY;
      const bDue = b.nextRunAt ?? Number.POSITIVE_INFINITY;
      if (aDue !== bDue) {
        return aDue - bDue;
      }
      return a.updatedAt - b.updatedAt;
    });
  }

  hasActiveWork(): boolean {
    for (const run of this.#pendingRuns.values()) {
      if (isRemoteScheduleRun(run)) {
        return true;
      }
    }
    for (const spec of this.#schedules.values()) {
      if (spec.status === "active") {
        return true;
      }
    }
    return false;
  }

  async complete(spec: RemoteScheduleSpec, now: number): Promise<void> {
    this.#schedules.set(spec.id, {
      ...spec,
      status: "completed",
      nextRunAt: null,
      updatedAt: now,
    });
    await this.#persist();
  }

  // Persist both the reservation and its original definition before any setup work.
  async beginRun(
    spec: RemoteScheduleSpec,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
  ): Promise<RemoteScheduleRun> {
    const scheduleId = spec.id;
    const runId = randomUUID();
    const startedAt = this.now();
    const claimedSpec =
      trigger === "manual"
        ? spec
        : {
            ...spec,
            nextRunAt: nextRunAfterClaim(
              spec,
              spec.runCount,
              scheduledFor,
              startedAt,
            ),
          };
    if (claimedSpec !== spec) {
      this.#schedules.set(scheduleId, claimedSpec);
    }
    const runningRun: RemoteScheduleRun = {
      profileId: spec.profile?.id ?? null,
      definition: {
        ...(spec.owner ? { owner: spec.owner } : {}),
        prompt: spec.prompt,
        name: spec.name,
        cwd: spec.cwd,
        cron: spec.cron,
        timezone: spec.timezone,
        maxRuns: spec.maxRuns,
        archiveOnFinish: spec.archiveOnFinish,
      },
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
      nextRunAt: claimedSpec.nextRunAt,
      scheduleStatus: claimedSpec.status,
      runCount: spec.runCount,
    };
    const scope = this.#owners.get(scheduleId);
    this.#pendingRuns.set(runId, runningRun);
    try {
      await this.#persist();
    } catch (error) {
      this.#pendingRuns.delete(runId);
      if (
        claimedSpec !== spec &&
        this.#schedules.get(scheduleId) === claimedSpec
      ) {
        this.#schedules.set(scheduleId, spec);
      }
      throw error;
    }

    this.options.onRunStarted?.(runningRun, scope);
    return runningRun;
  }

  async discardRun(
    run: RemoteScheduleRun,
    cwd: string,
  ): Promise<RemoteScheduleRun> {
    const latest = this.#schedules.get(run.scheduleId);
    // The owner can be pruned during persistence if the plan was deleted.
    const scope = this.#owners.get(run.scheduleId);
    this.#pendingRuns.delete(run.id);
    await this.#persist();
    this.options.onRunDiscarded?.(run.id, scope);
    return {
      ...run,
      finishedAt: this.now(),
      status: "failed",
      cwd,
      error: !latest
        ? "Schedule was deleted before run started"
        : "Schedule was revoked before run started",
      nextRunAt: latest?.nextRunAt ?? null,
      scheduleStatus: latest?.status ?? "paused",
      runCount: latest?.runCount ?? run.runCount,
    };
  }

  async finishRun(
    spec: RemoteScheduleSpec,
    run: RemoteScheduleRun,
    outcome: ScheduledPromptOutcome & { cwd: string; targetGone?: boolean },
  ): Promise<RemoteScheduleRun> {
    const finishedAt = this.now();
    const latest = this.#schedules.get(spec.id);
    const runCount =
      (latest?.runCount ?? spec.runCount) +
      (run.trigger === "schedule" ? 1 : 0);
    let progress: Pick<RemoteScheduleSpec, "status" | "nextRunAt"> = {
      status: spec.status,
      nextRunAt: null,
    };
    if (outcome.targetGone === true) {
      progress.status = "completed";
    } else if (latest) {
      progress = scheduleAfterRun(latest, {
        claimed: spec,
        trigger: run.trigger,
        completed: runCount,
        finishedAt,
        claimFloor: latest.nextRunAt ?? run.nextRunAt,
      });
    }
    if (latest) {
      this.#schedules.set(spec.id, {
        ...latest,
        ...progress,
        runCount,
        updatedAt: finishedAt,
      });
    }
    const receipt: RemoteScheduleRun = {
      ...run,
      ...outcome,
      finishedAt,
      status: outcome.error === null ? "succeeded" : "failed",
      nextRunAt: progress.nextRunAt,
      scheduleStatus: progress.status,
      runCount,
    };
    this.#pendingRuns.set(run.id, receipt);
    // An ACK can release a deleted schedule's ID to another host during the save.
    const scope = this.#owners.get(spec.id);
    await this.#persist();
    this.options.onRunUpdated(receipt, scope);
    return receipt;
  }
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
    bind: store.bind,
    sync: store.sync,
    upsert: store.upsert,
    remove: store.remove,
    pullRuns: store.pullRuns,

    async runNow(id, scope) {
      const spec = store.forManualRun(id.trim(), scope);
      if (claims.has(spec.id)) {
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
        if (!spec || spec.nextRunAt === null || claims.has(spec.id)) {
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
