import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  RemoteScheduleRun,
  RemoteScheduleSpec,
  ScheduleRunTrigger,
} from "@yuki/client-contracts";
import { ErrorCode, type ParamsOf, type ReplyOf } from "@yuki/remote-protocol";
import { isRemoteScheduleRun } from "@yuki/remote-protocol/schedule-run";
import {
  nextRunAfterClaim,
  scheduleAfterRun,
  scheduleOnStartup,
  type ScheduledPromptOutcome,
} from "@yuki/runtimes";
import { badRequest, Refused } from "./errors";
import { isRecord } from "@yuki/json";
import { parseSpec } from "./schedule-spec";
import type { RemoteSchedules, RemoteSchedulesOptions } from "./schedule-types";

// Keep unrecognized records intact on disk, but only send valid receipts to a host.
type StoredRun = RemoteScheduleRun | Record<string, unknown>;
type Change = Extract<ParamsOf<"schedules.guard">, { phase: "prepare" }>;
type ChangeReply = ReplyOf<"schedules.guard">;

interface HeldChange {
  readonly token: string;
  readonly ids: ReadonlySet<string>;
  readonly client: number;
  readonly operation: Change["operation"];
  saving?: Promise<void>;
}

/** Stable for the lifetime of this remote root, including daemon restarts and downgrades. */
async function scheduleEndpoint(dir: string): Promise<string> {
  const path = join(dir, "endpoint");
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  try {
    await writeFile(path, id, { flag: "wx", mode: 0o600 });
    return id;
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") {
      throw error;
    }
  }
  const stored = await readFile(path, "utf8");
  if (!/^[a-f\d-]{36}$/u.test(stored)) {
    throw new Error("The remote schedule endpoint cannot be verified");
  }
  return stored;
}

interface PersistedState {
  readonly version: 2;
  readonly owners: Readonly<Record<string, string>>;
  readonly schedules: RemoteScheduleSpec[];
  readonly pendingRuns: StoredRun[];
}

/** Owns the v2 snapshot. A schedule's definition and its last receipt can
 * outlive each other, so owner validation and pruning must consider both. */
export class ScheduleStore {
  readonly #dir: string;
  readonly #stateFile: string;
  readonly #schedules = new Map<string, RemoteScheduleSpec>();
  readonly #pendingRuns = new Map<string, StoredRun>();
  readonly #owners = new Map<string, string>();
  readonly #held = new Map<string, HeldChange>();
  #endpoint: Promise<string> | undefined;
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

  readonly endpoint = (): Promise<string> => {
    this.#endpoint ??= scheduleEndpoint(this.#dir).catch((error: unknown) => {
      this.#endpoint = undefined;
      throw error;
    });
    return this.#endpoint;
  };

  guarded(id: string): boolean {
    for (const held of this.#held.values()) {
      if (held.ids.has(id)) {
        return true;
      }
    }
    return false;
  }

  #allowWrite(scope: string | undefined, id?: string): void {
    if (
      (scope !== undefined && this.#held.has(scope)) ||
      (id !== undefined && this.guarded(id))
    ) {
      throw badRequest("A protected schedule change is pending");
    }
  }

  /** Withdraw a lost transport's reservations. A partially applied change is
   * reconciled from the host's committed snapshot on the next connection. */
  readonly releaseGuards = (client: number): void => {
    for (const [scope, held] of this.#held) {
      if (held.client === client) {
        this.#held.delete(scope);
      }
    }
  };

  #prepare(scope: string, client: number, change: Change): ChangeReply {
    const { token, operation, profileId } = change;
    if (this.#held.has(scope)) {
      return { token, status: "busy" };
    }
    const ids = new Set(change.ids);
    // The agent may have switched accounts while the old definition was
    // still live. Use the daemon's actual binding and original run receipt.
    if (profileId !== undefined) {
      for (const spec of this.#schedules.values()) {
        if (spec.profile?.id === profileId) {
          ids.add(spec.id);
        }
      }
    }
    const known = this.#liveIds();
    for (const id of ids) {
      if (known.has(id) && this.#owners.get(id) !== scope) {
        return { token, status: "unknown" };
      }
      if (this.guarded(id) || (operation === "delete" && this.claims.has(id))) {
        return { token, status: "busy" };
      }
    }
    for (const run of this.#pendingRuns.values()) {
      const linked =
        typeof run.scheduleId === "string" && ids.has(run.scheduleId);
      if (!linked && (profileId === undefined || run.profileId !== profileId)) {
        continue;
      }
      if (
        !isRemoteScheduleRun(run) ||
        this.#owners.get(run.scheduleId) !== scope
      ) {
        return { token, status: "unknown" };
      }
      if (operation === "delete" && run.status === "running") {
        return { token, status: "busy" };
      }
    }
    this.#held.set(scope, { token, operation, ids, client });
    return { token, status: "ready" };
  }

  async #applyChange(held: HeldChange): Promise<void> {
    for (const id of held.ids) {
      const current = this.#schedules.get(id);
      if (!current) {
        continue;
      }
      if (held.operation === "pause") {
        this.claims.get(id)?.abort();
        this.#schedules.set(id, {
          ...current,
          status: "paused",
          nextRunAt: null,
        });
      } else {
        this.#remove(id);
      }
    }
    await this.#persist();
  }

  readonly guard: RemoteSchedules["guard"] = async (scope, client, change) => {
    if (change.phase === "prepare") {
      return this.#prepare(scope, client, change);
    }
    const { token } = change;
    const held = this.#held.get(scope);
    if (held?.client !== client || held.token !== token) {
      return { token, status: "unknown" };
    }
    if (change.phase === "release") {
      this.#held.delete(scope);
      return { token, status: "released" };
    }
    held.saving ??= this.#applyChange(held);
    await held.saving;
    return { token, status: "applied" };
  };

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
      if (!isRecord(parsed)) {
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
      if (!isRecord(parsed.owners)) {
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
        if (!isRecord(run) || typeof run.id !== "string") {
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
    this.#allowWrite(scope);
    // Validate the full snapshot before changing any claims or definitions.
    const known = this.#liveIds();
    const parsed = incoming.map((item) => parseSpec(item));
    const seen = new Set<string>();
    for (const spec of parsed) {
      this.#allowWrite(scope, spec.id);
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
    this.#allowWrite(scope, spec.id);
    this.#validateOwner(spec.id, scope, this.#liveIds());
    this.#apply(spec, scope);
    await this.#persist();
    return { synced: true };
  };

  readonly remove: RemoteSchedules["remove"] = async (id, scope) => {
    const trimmed = id.trim();
    this.#allowWrite(scope, trimmed);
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
