import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

export type TasksBackendMode = "ts" | "blood" | "auto";

export interface BloodTasksBackendConfig {
  readonly backend?: TasksBackendMode | undefined;
  readonly binPath?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly busyTimeoutMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ResolvedBloodTasksBackend {
  readonly kind: "blood";
  readonly binPath: string;
  readonly dbPath: string | null;
  readonly busyTimeoutMs: number;
  readonly timeoutMs: number;
}

export type ResolvedTasksBackend =
  | ResolvedBloodTasksBackend
  | { readonly kind: "ts" };

export interface BloodTasksStatus {
  readonly ok: true;
  readonly serverVersion: string;
  readonly hasDb: boolean;
  readonly dbPath: string | null;
  readonly activeSwarms: number;
  readonly pid: number | null;
}

export interface BloodTasksGateResult {
  readonly uniqueCount: number;
  readonly gateState: number;
  readonly edges: readonly (readonly [number, number, number])[];
}

export interface BloodTaskQueuedInput {
  readonly isExecutor: boolean;
  readonly derivesStatus: boolean;
  readonly waitsForDeps: boolean;
  readonly depGate: number;
  readonly laneBusy: boolean;
  readonly reviewGuarded: boolean;
  readonly cleanupTaking: boolean;
  readonly machineKnown: boolean;
  readonly isRemote: boolean;
  readonly standing: number;
}

export interface BloodTaskRunSnapshot {
  readonly runId: string;
  readonly taskId: string;
  readonly status: number;
  readonly role: number;
  readonly isDeliveryRun: boolean;
  readonly isInterruptedContinuation: boolean;
}

export interface BloodVerifyPreLaunchInput {
  readonly expectedRunId: string;
  readonly expectedTaskId: string;
  readonly current: BloodTaskRunSnapshot | null;
  readonly check: Omit<BloodTaskQueuedInput, "isExecutor">;
  readonly pendingInputs?: readonly string[] | undefined;
  readonly hasOtherOpenInLane?: boolean | undefined;
}

export interface BloodVerifyPreLaunchResult {
  readonly action:
    | "proceed"
    | "stale"
    | "withdraw_plan"
    | "block_cancelled_dep"
    | "requeue";
  readonly reason?: number | undefined;
  readonly defer: {
    readonly finishAsInterrupted: boolean;
    readonly createQueuedReplacement: boolean;
    readonly queueReason: number;
    readonly blockOnCancelled: boolean;
    readonly preservedInputs: readonly string[];
  };
}

export interface BloodSettlementInput {
  readonly remote: boolean;
  readonly opened: boolean;
  readonly closing: boolean;
  readonly stopped: number;
  readonly endedStatus: number;
  readonly hasEndedError: boolean;
  readonly hasReviewVerifyError: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
  readonly inputStarted: boolean;
  readonly resumedGone: boolean;
  readonly role: number;
  readonly isExecutorLane: boolean;
  readonly runStatus: number;
}

export type BloodSettlementResult =
  | { readonly kind: "invalid" }
  | { readonly kind: "detach" }
  | {
      readonly kind: "finish";
      readonly status: number;
      readonly errorSource: number;
      readonly warnStoppedOutside: boolean;
      readonly clearInputs: boolean;
      readonly clearInputsAsInterrupt: boolean;
      readonly checkResumedContinuation: boolean;
    };

export interface BloodAutoCleanupInput {
  readonly isLeftover: boolean;
  readonly machineOnline: boolean;
  readonly factsState: number;
  readonly hasTask: boolean;
  readonly taskStatus: number;
  readonly archived: boolean;
  readonly hasChildren: boolean;
  readonly running: boolean;
  readonly finishedOn: boolean;
  readonly mergedDays: number | null;
  readonly idleDays: number | null;
  readonly keepIgnored: boolean;
  readonly aheadZero: boolean;
  readonly clean: boolean;
  readonly ignoredAtRisk: boolean;
  readonly quietDays: number | null;
}

export interface BloodManualCleanupInput {
  readonly isLeftover: boolean;
  readonly claimedNow: boolean;
  readonly machineOnline: boolean;
  readonly identityKnown: boolean;
  readonly running: boolean;
  readonly factsState: number;
  readonly clean: boolean;
  readonly keepIgnored: boolean;
  readonly ignoredAtRisk: boolean;
  readonly discardChanges: boolean;
  readonly discardIgnored: boolean;
}

export interface BloodRecheckGhostInput {
  readonly slot: {
    readonly path: string;
    readonly claimedPath?: string | undefined;
    readonly directoryId?: string | undefined;
    readonly ghost: boolean;
    readonly retained: boolean;
  };
  readonly initialClaimed: readonly {
    readonly taskId: string;
    readonly directoryId: string;
    readonly path: string;
    readonly finished: boolean;
    readonly running: boolean;
  }[];
  readonly liveClaimed: readonly {
    readonly taskId: string;
    readonly directoryId: string;
    readonly path: string;
    readonly finished: boolean;
    readonly running: boolean;
  }[];
  readonly hostHasDir: boolean;
}

export type BloodRecheckGhostResult =
  | {
      readonly action: "unmount_claimed";
      readonly taskId: string;
      readonly path: string;
    }
  | { readonly action: "unmount_unclaimed"; readonly path: string }
  | { readonly action: "skip"; readonly reason: string };

export interface BloodSwarmMemberInput {
  readonly name: string;
  readonly role: "coordinator" | "worker";
  readonly conversationId: string;
  readonly agentId: string;
  readonly cwd: string;
  readonly workdir?: string | null | undefined;
  readonly killed?: boolean | undefined;
  readonly done?: boolean | undefined;
  readonly lastReadSeq?: number | undefined;
  readonly wokeAt?: number | undefined;
  readonly nudgedAt?: number | undefined;
  readonly hasIntro?: boolean | undefined;
  readonly introThrough?: number | undefined;
}

export interface BloodSwarmPostInput {
  readonly seq: number;
  readonly agent: string;
  readonly text: string;
  readonly to: readonly string[];
  readonly kind?: string | undefined;
}

export interface BloodSwarmRegisterInput {
  readonly id: string;
  readonly taskId: string;
  readonly title: string;
  readonly projectCwd: string;
  readonly taskCwd: string;
  readonly paused?: boolean | undefined;
  readonly retired?: boolean | undefined;
  readonly doneSeq?: number | null | undefined;
  readonly nextSeq?: number | undefined;
  readonly stopEpoch?: number | undefined;
  readonly members: readonly BloodSwarmMemberInput[];
  readonly posts?: readonly BloodSwarmPostInput[] | undefined;
}

export interface BloodSwarmCommitTxInput {
  readonly swarmId: string;
  readonly expectedStopEpoch: number;
  readonly memberName: string;
  readonly kind: "intro" | "wake" | "revive" | "nudge";
  readonly text: string;
  readonly postSeqs: readonly number[];
  readonly sender?: string | undefined;
  readonly injectFailure?: boolean | undefined;
}

export type BloodSwarmWorkerRoute =
  | {
      readonly kind: "routed";
      readonly swarmId: string;
      readonly memberName: string;
      readonly cwd: string;
    }
  | { readonly kind: "ordinary_chat" }
  | {
      readonly kind: "rejected";
      readonly code: string;
      readonly reason: string;
    };

export type BloodSwarmRollbackResult =
  | "removed"
  | "preserved_identity_mismatch"
  | "preserved_unverifiable";

export const BLOOD_TASKS_MAX_LINE_BYTES = 4_194_304;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SHUTDOWN_TIMEOUT_MS = 2000;
const TERM_GRACE_MS = 1000;
const MAX_STDERR_BYTES = 16_384;
const MAX_UNEXPECTED_RESPAWNS = 3;

const repoRootDir = resolvePath(import.meta.dirname, "..", "..", "..", "..");
const defaultBloodServerBin = join(
  repoRootDir,
  "native",
  "server",
  "dist",
  process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
);

/** Resolve the compiled `yuki-server` binary path if present on disk. */
export function resolveBloodTasksBinary(explicit?: string): string | null {
  const explicitTrimmed = explicit?.trim();
  if (explicitTrimmed !== undefined && explicitTrimmed !== "") {
    return existsSync(explicitTrimmed) ? resolvePath(explicitTrimmed) : null;
  }
  const testBin = process.env.YUKI_TEST_SERVER_BIN?.trim();
  if (testBin !== undefined && testBin !== "") {
    return existsSync(testBin) ? resolvePath(testBin) : null;
  }
  const bloodBin = process.env.YUKI_BLOOD_SERVER_BIN?.trim();
  if (bloodBin !== undefined && bloodBin !== "") {
    return existsSync(bloodBin) ? resolvePath(bloodBin) : null;
  }
  return existsSync(defaultBloodServerBin)
    ? resolvePath(defaultBloodServerBin)
    : null;
}

/** Resolve whether Host tasks/swarms should run on `yuki-server tasks-serve` or clean TS fallback. */
export function resolveBloodTasksBackend(
  config?: BloodTasksBackendConfig,
): ResolvedTasksBackend {
  const envBackend = process.env.YUKI_TASKS_BACKEND?.trim();
  let requested: TasksBackendMode = "auto";
  if (config?.backend !== undefined) {
    requested = config.backend;
  } else if (
    envBackend === "blood" ||
    envBackend === "auto" ||
    envBackend === "ts"
  ) {
    requested = envBackend;
  } else if (config?.binPath !== undefined && config.binPath.trim() !== "") {
    requested = "blood";
  }

  if (requested === "ts") {
    return { kind: "ts" };
  }

  if (process.platform === "win32") {
    if (requested === "blood") {
      throw new Error(
        "Blood tasks-serve backend is not supported on Windows; use backend: 'ts'",
      );
    }
    return { kind: "ts" };
  }

  const binPath = resolveBloodTasksBinary(config?.binPath);
  if (binPath === null) {
    if (requested === "blood") {
      throw new Error(
        `Blood tasks-serve binary not found (checked binPath, YUKI_TEST_SERVER_BIN, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin})`,
      );
    }
    return { kind: "ts" };
  }

  const rawDb = config?.dbPath?.trim();
  const dbPath =
    rawDb !== undefined && rawDb !== "" && rawDb !== ":memory:"
      ? resolvePath(rawDb)
      : null;

  const busyTimeoutMs =
    typeof config?.busyTimeoutMs === "number" &&
    Number.isFinite(config.busyTimeoutMs) &&
    config.busyTimeoutMs > 0
      ? Math.floor(config.busyTimeoutMs)
      : DEFAULT_BUSY_TIMEOUT_MS;

  const timeoutMs =
    typeof config?.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : DEFAULT_RPC_TIMEOUT_MS;

  return {
    kind: "blood",
    binPath,
    dbPath,
    busyTimeoutMs,
    timeoutMs,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw new TypeError(`blood tasks-serve: missing string "${key}"`);
  }
  return v;
}

function readNum(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`blood tasks-serve: missing number "${key}"`);
  }
  return v;
}

function readBool(obj: Record<string, unknown>, key: string): boolean {
  const v = obj[key];
  if (typeof v !== "boolean") {
    throw new TypeError(`blood tasks-serve: missing boolean "${key}"`);
  }
  return v;
}

function readStrArray(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`blood tasks-serve: missing string[] "${key}"`);
  }
  return v.filter((item): item is string => typeof item === "string");
}

function readNumArray(obj: Record<string, unknown>, key: string): number[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`blood tasks-serve: missing number[] "${key}"`);
  }
  return v.filter(
    (item): item is number => typeof item === "number" && Number.isFinite(item),
  );
}

async function waitForExitWithin(
  exitPromise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  const completed = async (): Promise<boolean> => {
    await exitPromise;
    return true;
  };
  const timedOut = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    timer.unref();
  });
  const raced = await Promise.race([completed(), timedOut]);
  return raced;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON JSON-RPC 2.0 production client over stdio to `yuki-server tasks-serve`.
 * - Zero unhandled EPIPE/stream errors (`stdin`, `stdout`, `stderr`, `child` handlers).
 * - Fail-fast 4 MiB line-cap checks on both outbound and inbound frames.
 * - Single-flight lazy spawn and bounded auto-respawn (strictly disabled after `shutdown()`).
 */
export class BloodTasksClient {
  readonly #cfg: ResolvedBloodTasksBackend;
  readonly #warn: (line: string) => void;
  #child: ChildProcessWithoutNullStreams | null = null;
  #stdoutBuf = "";
  #stderrTail = "";
  #nextId = 1;
  #nextLockToken = 1;
  readonly #acquiringLocks = new Set<string>();
  readonly #heldLocks = new Map<
    string,
    { readonly clientToken: number; childToken: number }
  >();
  readonly #pending = new Map<number, PendingRpc>();
  #exitPromise: Promise<void> | null = null;
  #starting: Promise<BloodTasksStatus> | null = null;
  #shuttingDown: Promise<void> | null = null;
  #respawnCount = 0;
  #startedOnce = false;
  #closed = false;

  constructor(
    cfg: ResolvedBloodTasksBackend,
    warn: (line: string) => void = (): void => {},
  ) {
    this.#cfg = cfg;
    this.#warn = warn;
  }

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get running(): boolean {
    return (
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      this.#child.stdin.writable &&
      !this.#child.stdin.destroyed &&
      !this.#child.stdout.destroyed &&
      !this.#closed
    );
  }

  get closed(): boolean {
    return this.#closed;
  }

  async start(): Promise<BloodTasksStatus> {
    if (this.#closed) {
      throw new Error("BloodTasksClient is already shut down");
    }
    if (this.running) {
      return this.status();
    }
    if (this.#starting !== null) {
      return this.#starting;
    }
    const task = this.#spawnAndVerify();
    this.#starting = task;
    try {
      const st = await task;
      this.#startedOnce = true;
      return st;
    } finally {
      if (this.#starting === task) {
        this.#starting = null;
      }
    }
  }

  async #spawnAndVerify(): Promise<BloodTasksStatus> {
    const args = [
      "tasks-serve",
      "--busy-timeout-ms",
      String(this.#cfg.busyTimeoutMs),
    ];
    if (this.#cfg.dbPath !== null) {
      args.push("--db", this.#cfg.dbPath);
    }
    const child = spawn(this.#cfg.binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    this.#child = child;
    this.#stdoutBuf = "";
    this.#stderrTail = "";

    this.#exitPromise = new Promise<void>((resolve) => {
      child.once("exit", (code, signal) => {
        if (this.#child === child) {
          this.#child = null;
          const detail = this.#stderrTail.trim();
          const reason = `yuki-server tasks-serve exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`;
          this.#rejectAllPending(new Error(reason));
        }
        resolve();
      });
      child.once("error", (err) => {
        if (this.#child === child) {
          this.#child = null;
          this.#rejectAllPending(err);
        }
        resolve();
      });
    });

    child.stdin.on("error", (err) => {
      this.#detachBrokenChild(child, err);
    });
    child.stdout.on("error", (err) => {
      this.#detachBrokenChild(child, err);
    });
    child.stderr.on("error", () => {
      // Ignore transient stderr pipe errors during child shutdown.
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.#child !== child) {
        return;
      }
      this.#onStdout(child, chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.#child !== child) {
        return;
      }
      this.#stderrTail += chunk;
      if (this.#stderrTail.length > MAX_STDERR_BYTES) {
        this.#stderrTail = this.#stderrTail.slice(-MAX_STDERR_BYTES);
      }
    });

    try {
      const raw = await this.#requestRaw("status", {}, this.#cfg.timeoutMs);
      if (this.#closed) {
        throw new Error("BloodTasksClient shut down during startup");
      }
      const st = this.#parseStatus(raw);
      // Re-hydrate every active cleanup lock on the fresh child BEFORE resolving `#starting`
      // so queued RPCs (e.g. `lockIsTaking`, `lockTryAcquire`, `recheckLayerfsGhost`) never
      // observe an empty lock table after an unexpected child crash/respawn.
      for (const [taskId, held] of this.#heldLocks) {
        const lockRaw = await this.#requestRaw(
          "tasks.lockTryAcquire",
          { taskId },
          this.#cfg.timeoutMs,
        );
        if (
          !isObjectRecord(lockRaw) ||
          !readBool(lockRaw, "acquired") ||
          typeof lockRaw.token !== "number"
        ) {
          throw new Error(
            `blood tasks-serve failed to re-hydrate cleanup lock for ${taskId} after respawn`,
          );
        }
        held.childToken = lockRaw.token;
      }
      return st;
    } catch (error) {
      if (this.#child === child) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        this.#child = null;
      }
      throw error;
    }
  }

  async status(): Promise<BloodTasksStatus> {
    const raw = await this.#request("status", {});
    return this.#parseStatus(raw);
  }

  #parseStatus(raw: unknown): BloodTasksStatus {
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid status response");
    }
    return {
      ok: true,
      serverVersion: readStr(raw, "serverVersion"),
      hasDb: readBool(raw, "hasDb"),
      dbPath: typeof raw.dbPath === "string" ? raw.dbPath : null,
      activeSwarms: readNum(raw, "activeSwarms"),
      pid: this.pid,
    };
  }

  async gate(
    edges: readonly (readonly [number, number, number, number])[],
  ): Promise<BloodTasksGateResult> {
    const raw = await this.#request("tasks.gate", { edges });
    if (!isObjectRecord(raw) || !Array.isArray(raw.edges)) {
      throw new Error("blood tasks-serve: invalid tasks.gate response");
    }
    const parsedEdges: [number, number, number][] = [];
    for (const row of raw.edges) {
      if (
        Array.isArray(row) &&
        row.length === 3 &&
        typeof row[0] === "number" &&
        typeof row[1] === "number" &&
        typeof row[2] === "number"
      ) {
        parsedEdges.push([row[0], row[1], row[2]]);
      }
    }
    return {
      uniqueCount: readNum(raw, "uniqueCount"),
      gateState: readNum(raw, "gateState"),
      edges: parsedEdges,
    };
  }

  async propagate(input: {
    readonly parents: readonly (number | null)[];
    readonly statuses: readonly number[];
    readonly runsWithChildren: readonly number[];
  }): Promise<{
    readonly moves: readonly {
      readonly index: number;
      readonly status: number;
      readonly reason: number;
    }[];
  }> {
    const raw = await this.#request("tasks.propagate", input);
    if (!isObjectRecord(raw) || !Array.isArray(raw.moves)) {
      throw new Error("blood tasks-serve: invalid tasks.propagate response");
    }
    const moves: { index: number; status: number; reason: number }[] = [];
    for (const item of raw.moves) {
      if (isObjectRecord(item)) {
        moves.push({
          index: readNum(item, "index"),
          status: readNum(item, "status"),
          reason: readNum(item, "reason"),
        });
      }
    }
    return { moves };
  }

  async checkEdge(input: {
    readonly parents: readonly (number | null)[];
    readonly runsWithChildren: readonly number[];
    readonly edges: readonly (readonly [number, number])[];
    readonly subject: number;
    readonly target: number;
  }): Promise<{ readonly code: number; readonly cycle: readonly number[] }> {
    const raw = await this.#request("tasks.checkEdge", input);
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid tasks.checkEdge response");
    }
    return {
      code: readNum(raw, "code"),
      cycle: readNumArray(raw, "cycle"),
    };
  }

  async checkParent(input: {
    readonly parents: readonly (number | null)[];
    readonly runsWithChildren: readonly number[];
    readonly edges: readonly (readonly [number, number])[];
    readonly subject: number;
    readonly target: number;
  }): Promise<{ readonly code: number; readonly cycle: readonly number[] }> {
    const raw = await this.#request("tasks.checkParent", input);
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid tasks.checkParent response");
    }
    return {
      code: readNum(raw, "code"),
      cycle: readNumArray(raw, "cycle"),
    };
  }

  async queuedDecision(input: BloodTaskQueuedInput): Promise<number> {
    const raw = await this.#request("tasks.queuedDecision", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.queuedDecision response",
      );
    }
    return readNum(raw, "decision");
  }

  async verifyPreLaunch(
    input: BloodVerifyPreLaunchInput,
  ): Promise<BloodVerifyPreLaunchResult> {
    const raw = await this.#request("tasks.verifyPreLaunch", { ...input });
    if (!isObjectRecord(raw) || !isObjectRecord(raw.defer)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.verifyPreLaunch response",
      );
    }
    const action = readStr(raw, "action");
    if (
      action !== "proceed" &&
      action !== "stale" &&
      action !== "withdraw_plan" &&
      action !== "block_cancelled_dep" &&
      action !== "requeue"
    ) {
      throw new Error(`blood tasks-serve: unexpected action "${action}"`);
    }
    return {
      action,
      ...(typeof raw.reason === "number" ? { reason: raw.reason } : {}),
      defer: {
        finishAsInterrupted: readBool(raw.defer, "finishAsInterrupted"),
        createQueuedReplacement: readBool(raw.defer, "createQueuedReplacement"),
        queueReason: readNum(raw.defer, "queueReason"),
        blockOnCancelled: readBool(raw.defer, "blockOnCancelled"),
        preservedInputs: readStrArray(raw.defer, "preservedInputs"),
      },
    };
  }

  async settlementDecision(
    input: BloodSettlementInput,
  ): Promise<BloodSettlementResult> {
    const raw = await this.#request("tasks.settlementDecision", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.settlementDecision response",
      );
    }
    const kind = readStr(raw, "kind");
    if (kind === "invalid") {
      return { kind: "invalid" };
    }
    if (kind === "detach") {
      return { kind: "detach" };
    }
    if (kind === "finish") {
      return {
        kind: "finish",
        status: readNum(raw, "status"),
        errorSource: readNum(raw, "errorSource"),
        warnStoppedOutside: readBool(raw, "warnStoppedOutside"),
        clearInputs: readBool(raw, "clearInputs"),
        clearInputsAsInterrupt: readBool(raw, "clearInputsAsInterrupt"),
        checkResumedContinuation: readBool(raw, "checkResumedContinuation"),
      };
    }
    throw new Error(`blood tasks-serve: unexpected settlement kind "${kind}"`);
  }

  async autoCleanupVerdict(input: BloodAutoCleanupInput): Promise<number> {
    const raw = await this.#request("tasks.autoCleanupVerdict", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.autoCleanupVerdict response",
      );
    }
    return readNum(raw, "code");
  }

  async manualCleanupVerdict(input: BloodManualCleanupInput): Promise<number> {
    const raw = await this.#request("tasks.manualCleanupVerdict", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.manualCleanupVerdict response",
      );
    }
    return readNum(raw, "code");
  }

  async effectiveKeepIgnored(
    settingKeepIgnored: boolean,
    discardIgnoredFiles: boolean,
  ): Promise<boolean> {
    const raw = await this.#request("tasks.effectiveKeepIgnored", {
      settingKeepIgnored,
      discardIgnoredFiles,
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.effectiveKeepIgnored response",
      );
    }
    return readBool(raw, "keepIgnoredFiles");
  }

  async lockTryAcquire(
    taskId: string,
  ): Promise<{ readonly acquired: boolean; readonly token: number | null }> {
    if (this.#closed) {
      throw new Error("BloodTasksClient is shut down (tasks.lockTryAcquire)");
    }
    // Fail-closed synchronous fence: an active or in-flight lock held by this client can
    // NEVER be duplicated even across concurrent microtasks or child crash/respawn.
    if (this.#heldLocks.has(taskId) || this.#acquiringLocks.has(taskId)) {
      return { acquired: false, token: null };
    }
    this.#acquiringLocks.add(taskId);
    try {
      const raw = await this.#request("tasks.lockTryAcquire", { taskId });
      if (!isObjectRecord(raw)) {
        throw new Error(
          "blood tasks-serve: invalid tasks.lockTryAcquire response",
        );
      }
      const acquired = readBool(raw, "acquired");
      const childToken = typeof raw.token === "number" ? raw.token : null;
      if (!acquired || childToken === null) {
        return { acquired: false, token: null };
      }
      const clientToken = this.#nextLockToken;
      this.#nextLockToken += 1;
      this.#heldLocks.set(taskId, { clientToken, childToken });
      return { acquired: true, token: clientToken };
    } finally {
      this.#acquiringLocks.delete(taskId);
    }
  }

  async lockRelease(taskId: string, token: number): Promise<boolean> {
    if (this.#closed) {
      throw new Error("BloodTasksClient is shut down (tasks.lockRelease)");
    }
    const held = this.#heldLocks.get(taskId);
    // Monotonic client-generation token fence: stale tokens from earlier holders or dead
    // child processes are rejected without touching the current holder's live lock.
    if (held === undefined || held.clientToken !== token) {
      return false;
    }
    await this.#ensureRunningFor("tasks.lockRelease");
    const current = this.#heldLocks.get(taskId);
    if (current === undefined || current.clientToken !== token) {
      return false;
    }
    const raw = await this.#requestRaw(
      "tasks.lockRelease",
      { taskId, token: current.childToken },
      this.#cfg.timeoutMs,
    );
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid tasks.lockRelease response");
    }
    const released = readBool(raw, "released");
    if (released) {
      this.#heldLocks.delete(taskId);
    }
    return released;
  }

  async lockIsTaking(taskId: string): Promise<boolean> {
    const raw = await this.#request("tasks.lockIsTaking", { taskId });
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid tasks.lockIsTaking response");
    }
    return readBool(raw, "taking");
  }

  async recheckLayerfsGhost(
    input: BloodRecheckGhostInput,
  ): Promise<BloodRecheckGhostResult> {
    const raw = await this.#request("tasks.recheckLayerfsGhost", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid tasks.recheckLayerfsGhost response",
      );
    }
    const action = readStr(raw, "action");
    if (action === "unmount_claimed") {
      return {
        action,
        taskId: readStr(raw, "taskId"),
        path: readStr(raw, "path"),
      };
    }
    if (action === "unmount_unclaimed") {
      return { action, path: readStr(raw, "path") };
    }
    if (action === "skip") {
      return { action, reason: readStr(raw, "reason") };
    }
    throw new Error(`blood tasks-serve: unexpected ghost action "${action}"`);
  }

  async swarmRegister(input: BloodSwarmRegisterInput): Promise<{
    readonly ok: true;
    readonly currentSwarmId: string | null;
  }> {
    const raw = await this.#request("swarm.register", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid swarm.register response");
    }
    return {
      ok: true,
      currentSwarmId:
        typeof raw.currentSwarmId === "string" ? raw.currentSwarmId : null,
    };
  }

  async swarmAppendPost(input: {
    readonly swarmId: string;
    readonly agent: string;
    readonly text: string;
    readonly to: readonly string[];
    readonly kind?: string | undefined;
  }): Promise<{ readonly seq: number; readonly paused: boolean }> {
    const raw = await this.#request("swarm.appendPost", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid swarm.appendPost response");
    }
    return {
      seq: readNum(raw, "seq"),
      paused: readBool(raw, "paused"),
    };
  }

  async swarmStopAll(swarmId: string): Promise<{
    readonly boardTail: number;
    readonly stopEpoch: number;
    readonly paused: boolean;
    readonly activeWorkerConvIds: readonly string[];
  }> {
    const raw = await this.#request("swarm.stopAll", { swarmId });
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid swarm.stopAll response");
    }
    return {
      boardTail: readNum(raw, "boardTail"),
      stopEpoch: readNum(raw, "stopEpoch"),
      paused: readBool(raw, "paused"),
      activeWorkerConvIds: readStrArray(raw, "activeWorkerConvIds"),
    };
  }

  async swarmPendingFor(
    swarmId: string,
    memberName: string,
  ): Promise<number[]> {
    const raw = await this.#request("swarm.pendingFor", {
      swarmId,
      memberName,
    });
    if (!isObjectRecord(raw)) {
      throw new Error("blood tasks-serve: invalid swarm.pendingFor response");
    }
    return readNumArray(raw, "seqs");
  }

  async swarmCommitDeliveryTx(
    input: BloodSwarmCommitTxInput,
  ): Promise<{ readonly committed: boolean }> {
    const raw = await this.#request("swarm.commitDeliveryTx", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.commitDeliveryTx response",
      );
    }
    return { committed: readBool(raw, "committed") };
  }

  async swarmRestoreDeliveries(swarmId: string): Promise<{
    readonly members: readonly {
      readonly name: string;
      readonly lastReadSeq: number;
      readonly wokeAt: number;
      readonly nudgedAt: number;
    }[];
  }> {
    const raw = await this.#request("swarm.restoreDeliveries", { swarmId });
    if (!isObjectRecord(raw) || !Array.isArray(raw.members)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.restoreDeliveries response",
      );
    }
    const members: {
      name: string;
      lastReadSeq: number;
      wokeAt: number;
      nudgedAt: number;
    }[] = [];
    for (const item of raw.members) {
      if (isObjectRecord(item)) {
        members.push({
          name: readStr(item, "name"),
          lastReadSeq: readNum(item, "lastReadSeq"),
          wokeAt: readNum(item, "wokeAt"),
          nudgedAt: readNum(item, "nudgedAt"),
        });
      }
    }
    return { members };
  }

  async swarmResolveWorkerRoute(
    conversationId: string,
    convHasSwarmId: boolean,
  ): Promise<BloodSwarmWorkerRoute> {
    const raw = await this.#request("swarm.resolveWorkerRoute", {
      conversationId,
      convHasSwarmId,
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.resolveWorkerRoute response",
      );
    }
    const kind = readStr(raw, "kind");
    if (kind === "routed") {
      return {
        kind,
        swarmId: readStr(raw, "swarmId"),
        memberName: readStr(raw, "memberName"),
        cwd: readStr(raw, "cwd"),
      };
    }
    if (kind === "ordinary_chat") {
      return { kind };
    }
    if (kind === "rejected") {
      return {
        kind,
        code: readStr(raw, "code"),
        reason: readStr(raw, "reason"),
      };
    }
    throw new Error(`blood tasks-serve: unexpected route kind "${kind}"`);
  }

  async swarmVerifyPanelOp(input: {
    readonly swarmId: string;
    readonly taskId: string;
    readonly expectedStopEpoch: number;
    readonly expectedNextSeq: number;
  }): Promise<{
    readonly allowed: boolean;
    readonly code?: string | undefined;
    readonly reason?: string | undefined;
  }> {
    const raw = await this.#request("swarm.verifyPanelOp", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.verifyPanelOp response",
      );
    }
    return {
      allowed: readBool(raw, "allowed"),
      ...(typeof raw.code === "string" ? { code: raw.code } : {}),
      ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    };
  }

  async swarmReadDirIdentity(
    path: string,
  ): Promise<{ readonly dev: number; readonly ino: number } | null> {
    const raw = await this.#request("swarm.readDirIdentity", { path });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.readDirIdentity response",
      );
    }
    if (raw.identity === null || raw.identity === undefined) {
      return null;
    }
    if (!isObjectRecord(raw.identity)) {
      throw new Error(
        "blood tasks-serve: malformed swarm.readDirIdentity identity",
      );
    }
    return {
      dev: readNum(raw.identity, "dev"),
      ino: readNum(raw.identity, "ino"),
    };
  }

  async swarmSafeRollbackDir(
    path: string,
    identity: { readonly dev: number; readonly ino: number },
  ): Promise<BloodSwarmRollbackResult> {
    const raw = await this.#request("swarm.safeRollbackDir", {
      path,
      dev: identity.dev,
      ino: identity.ino,
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood tasks-serve: invalid swarm.safeRollbackDir response",
      );
    }
    const res = readStr(raw, "result");
    if (
      res !== "removed" &&
      res !== "preserved_identity_mismatch" &&
      res !== "preserved_unverifiable"
    ) {
      throw new Error(`blood tasks-serve: unexpected rollback result "${res}"`);
    }
    return res;
  }

  async shutdown(): Promise<void> {
    if (this.#shuttingDown !== null) {
      await this.#shuttingDown;
      return;
    }
    this.#closed = true;
    const child = this.#child;
    if (child === null) {
      this.#rejectAllPending(new Error("BloodTasksClient shut down"));
      return;
    }
    const isAlive = (): boolean =>
      child.exitCode === null && child.signalCode === null;
    const task = (async (): Promise<void> => {
      try {
        if (isAlive()) {
          await this.#requestRaw("shutdown", {}, SHUTDOWN_TIMEOUT_MS);
        }
      } catch {
        // Best effort: fall through to closing stdin / signal termination.
      }
      try {
        child.stdin.end();
      } catch {
        // Already closed.
      }
      const exitPromise = this.#exitPromise ?? Promise.resolve();
      const exitedCleanly = await waitForExitWithin(
        exitPromise,
        SHUTDOWN_TIMEOUT_MS,
      );
      if (!exitedCleanly && isAlive()) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        const exitedAfterTerm = await waitForExitWithin(
          exitPromise,
          TERM_GRACE_MS,
        );
        if (!exitedAfterTerm && isAlive()) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          await exitPromise;
        }
      }
      this.#rejectAllPending(new Error("BloodTasksClient shut down"));
      if (this.#child === child) {
        this.#child = null;
      }
    })();
    this.#shuttingDown = task;
    await task;
  }

  async #ensureRunningFor(method: string): Promise<void> {
    if (this.#closed) {
      throw new Error(`BloodTasksClient is shut down (${method})`);
    }
    if (!this.running) {
      if (this.#starting !== null) {
        await this.#starting;
      } else {
        if (this.#startedOnce) {
          if (this.#respawnCount >= MAX_UNEXPECTED_RESPAWNS) {
            throw new Error(
              `yuki-server tasks-serve exceeded unexpected respawn limit (${MAX_UNEXPECTED_RESPAWNS})`,
            );
          }
          this.#respawnCount += 1;
          this.#warn(
            `[tasks:blood] respawning yuki-server tasks-serve after unexpected exit (attempt ${this.#respawnCount}/${MAX_UNEXPECTED_RESPAWNS})`,
          );
        }
        await this.start();
      }
    }
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#cfg.timeoutMs,
  ): Promise<unknown> {
    await this.#ensureRunningFor(method);
    const result = await this.#requestRaw(method, params, timeoutMs);
    return result;
  }

  async #requestRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.#child;
    if (
      child === null ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      throw new Error(`yuki-server tasks-serve is not running (${method})`);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > BLOOD_TASKS_MAX_LINE_BYTES) {
      throw new Error(
        `yuki-server tasks-serve request exceeds ${BLOOD_TASKS_MAX_LINE_BYTES} byte line cap (${lineBytes} bytes, ${method})`,
      );
    }
    const payload = `${line}\n`;

    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(
            `yuki-server tasks-serve timed out after ${timeoutMs}ms (${method})`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, { resolve, reject, timer });

      try {
        child.stdin.write(payload, "utf8", (err) => {
          if (err !== null && err !== undefined) {
            this.#detachBrokenChild(child, err);
          }
        });
      } catch (error) {
        this.#detachBrokenChild(
          child,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    return response;
  }

  #onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    this.#stdoutBuf += chunk;
    for (;;) {
      const nl = this.#stdoutBuf.indexOf("\n");
      if (nl === -1) {
        if (
          Buffer.byteLength(this.#stdoutBuf, "utf8") >
          BLOOD_TASKS_MAX_LINE_BYTES
        ) {
          this.#stdoutBuf = "";
          const err = new Error(
            `yuki-server tasks-serve stdout exceeded ${BLOOD_TASKS_MAX_LINE_BYTES} byte line cap`,
          );
          this.#rejectAllPending(err);
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
        return;
      }
      const rawLine = this.#stdoutBuf.slice(0, nl);
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (Buffer.byteLength(rawLine, "utf8") > BLOOD_TASKS_MAX_LINE_BYTES) {
        const err = new Error(
          `yuki-server tasks-serve stdout line exceeded ${BLOOD_TASKS_MAX_LINE_BYTES} byte line cap`,
        );
        this.#rejectAllPending(err);
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        return;
      }
      const line = rawLine.trim();
      if (line === "") {
        continue;
      }
      let parsed: unknown = undefined;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        this.#warn(
          `[tasks:blood] malformed JSON from tasks-serve: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!isObjectRecord(parsed) || typeof parsed.id !== "number") {
        continue;
      }
      const entry = this.#pending.get(parsed.id);
      if (entry === undefined) {
        continue;
      }
      this.#pending.delete(parsed.id);
      clearTimeout(entry.timer);

      if (isObjectRecord(parsed.error)) {
        const msg =
          typeof parsed.error.message === "string"
            ? parsed.error.message
            : "unknown tasks-serve RPC error";
        const code =
          typeof parsed.error.code === "number" ? parsed.error.code : -32_000;
        entry.reject(new Error(`blood tasks-serve(${code}): ${msg}`));
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  #detachBrokenChild(
    child: ChildProcessWithoutNullStreams,
    error: Error,
  ): void {
    if (this.#child !== child) {
      return;
    }
    this.#child = null;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    this.#rejectAllPending(error);
  }

  #rejectAllPending(error: Error): void {
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
