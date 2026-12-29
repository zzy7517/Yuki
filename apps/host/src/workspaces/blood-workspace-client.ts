import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

export type WorkspaceBackendMode = "ts" | "blood" | "auto";

export interface BloodWorkspaceBackendConfig {
  readonly backend?: WorkspaceBackendMode | undefined;
  readonly binPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ResolvedBloodWorkspaceBackend {
  readonly kind: "blood";
  readonly binPath: string;
  readonly timeoutMs: number;
}

export type ResolvedWorkspaceBackend =
  | ResolvedBloodWorkspaceBackend
  | { readonly kind: "ts" };

export interface BloodWorkspaceStatus {
  readonly ok: true;
  readonly serverVersion: string;
  readonly activeLocks: number;
  readonly pid: number | null;
}

export interface BloodAtRiskIgnoredFiles {
  readonly count: number;
  readonly samplePaths: readonly string[];
  readonly complete: boolean;
}

export interface BloodWorktreeEntry {
  readonly path: string;
  readonly head: string;
  readonly branch: string | null;
}

export interface BloodCompareRepoInput {
  readonly repoPath: string;
  readonly remoteName?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly base?: string | undefined;
  readonly explicitBase?: boolean | undefined;
  readonly taskBranchPrefix?: string | undefined;
  readonly savedComparison?: string | undefined;
  readonly freshness?: "cached" | "fetched" | "failed" | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodCompareRepoResult {
  readonly branches: readonly string[];
  readonly target: string | null;
  readonly targetOid: string | null;
  readonly branch: string | null;
  readonly state:
    | "error"
    | "missing"
    | "unborn"
    | "unrelated"
    | "crossed"
    | "detached"
    | "same"
    | "merged"
    | "ahead"
    | "equivalent"
    | "diverged";
  readonly counts: {
    readonly staged: number;
    readonly unstaged: number;
    readonly untracked: number;
  };
}

export interface BloodWorkspaceClaim {
  readonly taskId: string;
  readonly directoryId: string;
  readonly path: string;
  readonly finished: boolean;
  readonly running: boolean;
}

export interface BloodLivePreDeleteSnapshot {
  readonly claims: readonly BloodWorkspaceClaim[];
  readonly keepIgnoredFiles: boolean;
  readonly discardChanges: boolean;
}

export interface BloodSafeTakeAwayInput {
  readonly taskId: string;
  readonly directoryId: string;
  readonly worktreePath: string;
  readonly projectPath?: string | undefined;
  readonly expectedDirIdentity?: string | undefined;
  readonly discardChanges?: boolean | undefined;
  readonly keepIgnoredFiles?: boolean | undefined;
  readonly deleteBranch?: boolean | undefined;
  readonly branch?: string | undefined;
  readonly liveClaims?: readonly BloodWorkspaceClaim[] | undefined;
  readonly liveKeepIgnoredFiles?: boolean | undefined;
  readonly liveDiscardChanges?: boolean | undefined;
  readonly liveSnapshots?: readonly BloodLivePreDeleteSnapshot[] | undefined;
  readonly timeoutMs?: number | undefined;
}

export type BloodSafeTakeAwayResult =
  | { readonly outcome: "removed"; readonly branchDeleted: boolean }
  | { readonly outcome: "absent" }
  | { readonly outcome: "skipped_busy" }
  | { readonly outcome: "aborted_reclaimed" }
  | { readonly outcome: "aborted_running" }
  | { readonly outcome: "aborted_identity_changed" }
  | { readonly outcome: "aborted_project_root" }
  | { readonly outcome: "kept_uncommitted" }
  | { readonly outcome: "kept_unreadable" }
  | {
      readonly outcome: "kept_ignored_files";
      readonly count: number;
      readonly samplePaths: readonly string[];
      readonly complete: boolean;
    };

export type BloodWorkspaceRollbackOutcome =
  | "removed"
  | "absent"
  | "aborted_identity_changed";

export interface BloodLayerSlotInput {
  readonly workspace: string;
  readonly path: string;
  readonly directoryId?: string | undefined;
  readonly claimedPath?: string | undefined;
  readonly ghost: boolean;
  readonly retained: boolean;
}

export interface BloodLayerTaskInput {
  readonly taskId: string;
  readonly number: number;
  readonly directoryId: string;
  readonly path?: string | null | undefined;
  readonly finished: boolean;
  readonly running: boolean;
  readonly updatedAt: number;
}

export interface BloodReclaimLayerStepInput {
  readonly machineId: string;
  readonly slots: readonly BloodLayerSlotInput[];
  readonly initialClaims: readonly BloodWorkspaceClaim[];
  readonly liveTasks: readonly BloodLayerTaskInput[];
  readonly mountedPaths: readonly string[];
  readonly ownedDirs: readonly string[];
  readonly handledSlotIndices: readonly number[];
  readonly handledClaimedKeys: readonly string[];
  readonly busyTaskIds: readonly string[];
}

export interface BloodReclaimLayerStepResult {
  readonly skippedRows: readonly {
    readonly key: string;
    readonly path: string;
    readonly reason: "running" | "busy" | "retained" | "not-mounted" | "broken";
  }[];
  readonly candidate: {
    readonly key: string;
    readonly path: string;
    readonly kind: "claimed" | "leftover";
  } | null;
}

export const BLOOD_WORKSPACE_MAX_LINE_BYTES = 4_194_304;
const DEFAULT_RPC_TIMEOUT_MS = 20_000;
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
export function resolveBloodWorkspaceBinary(explicit?: string): string | null {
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

/** Resolve whether Host workspaces/LayerFS should run on `yuki-server workspace-serve` or clean TS fallback. */
export function resolveBloodWorkspaceBackend(
  config?: BloodWorkspaceBackendConfig,
): ResolvedWorkspaceBackend {
  const envBackend = process.env.YUKI_WORKSPACE_BACKEND?.trim();
  let requested: WorkspaceBackendMode = "auto";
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
        "Blood workspace-serve backend is not supported on Windows; use backend: 'ts'",
      );
    }
    return { kind: "ts" };
  }

  const binPath = resolveBloodWorkspaceBinary(config?.binPath);
  if (binPath === null) {
    if (requested === "blood") {
      throw new Error(
        `Blood workspace-serve binary not found (checked binPath, YUKI_TEST_SERVER_BIN, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin})`,
      );
    }
    return { kind: "ts" };
  }

  const timeoutMs =
    typeof config?.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : DEFAULT_RPC_TIMEOUT_MS;

  return {
    kind: "blood",
    binPath,
    timeoutMs,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw new TypeError(`blood workspace-serve: missing string "${key}"`);
  }
  return v;
}

function readNum(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`blood workspace-serve: missing number "${key}"`);
  }
  return v;
}

function readBool(obj: Record<string, unknown>, key: string): boolean {
  const v = obj[key];
  if (typeof v !== "boolean") {
    throw new TypeError(`blood workspace-serve: missing boolean "${key}"`);
  }
  return v;
}

function readStrArray(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`blood workspace-serve: missing string[] "${key}"`);
  }
  return v.filter((item): item is string => typeof item === "string");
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
 * Persistent NDJSON JSON-RPC 2.0 production client over stdio to `yuki-server workspace-serve`.
 * - Zero unhandled EPIPE/stream errors (`stdin`, `stdout`, `stderr`, `child` handlers).
 * - Fail-fast 4 MiB line-cap checks on both outbound and inbound frames.
 * - Single-flight lazy spawn and bounded auto-respawn (strictly disabled after `shutdown()`).
 */
export class BloodWorkspaceClient {
  readonly #cfg: ResolvedBloodWorkspaceBackend;
  readonly #warn: (line: string) => void;
  #child: ChildProcessWithoutNullStreams | null = null;
  #stdoutBuf = "";
  #stderrTail = "";
  #nextId = 1;
  readonly #acquiringLocks = new Set<string>();
  readonly #heldLocks = new Set<string>();
  readonly #pending = new Map<number, PendingRpc>();
  #exitPromise: Promise<void> | null = null;
  #starting: Promise<BloodWorkspaceStatus> | null = null;
  #shuttingDown: Promise<void> | null = null;
  #respawnCount = 0;
  #startedOnce = false;
  #closed = false;

  constructor(
    cfg: ResolvedBloodWorkspaceBackend,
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

  async start(): Promise<BloodWorkspaceStatus> {
    if (this.#closed) {
      throw new Error("BloodWorkspaceClient is already shut down");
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

  async #spawnAndVerify(): Promise<BloodWorkspaceStatus> {
    const child = spawn(this.#cfg.binPath, ["workspace-serve"], {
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
          const reason = `yuki-server workspace-serve exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`;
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
        throw new Error("BloodWorkspaceClient shut down during startup");
      }
      const st = this.#parseStatus(raw);
      // Re-hydrate every active cleanup lock on the fresh child BEFORE resolving `#starting`
      // so crash/respawn never drops held locks or permits duplicate acquisition.
      for (const taskId of this.#heldLocks) {
        const lockRaw = await this.#requestRaw(
          "workspace.lockTryAcquire",
          { taskId },
          this.#cfg.timeoutMs,
        );
        if (!isObjectRecord(lockRaw) || !readBool(lockRaw, "acquired")) {
          throw new Error(
            `blood workspace-serve failed to re-hydrate cleanup lock for ${taskId} after respawn`,
          );
        }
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

  async status(): Promise<BloodWorkspaceStatus> {
    const raw = await this.#request("status", {});
    return this.#parseStatus(raw);
  }

  #parseStatus(raw: unknown): BloodWorkspaceStatus {
    if (!isObjectRecord(raw)) {
      throw new Error("blood workspace-serve: invalid status response");
    }
    return {
      ok: true,
      serverVersion: readStr(raw, "serverVersion"),
      activeLocks: readNum(raw, "activeLocks"),
      pid: this.pid,
    };
  }

  async lockTryAcquire(taskId: string): Promise<boolean> {
    if (this.#closed) {
      throw new Error(
        "BloodWorkspaceClient is shut down (workspace.lockTryAcquire)",
      );
    }
    if (this.#heldLocks.has(taskId) || this.#acquiringLocks.has(taskId)) {
      return false;
    }
    this.#acquiringLocks.add(taskId);
    try {
      const raw = await this.#request("workspace.lockTryAcquire", { taskId });
      if (!isObjectRecord(raw)) {
        throw new Error(
          "blood workspace-serve: invalid workspace.lockTryAcquire response",
        );
      }
      const acquired = readBool(raw, "acquired");
      if (acquired) {
        this.#heldLocks.add(taskId);
      }
      return acquired;
    } finally {
      this.#acquiringLocks.delete(taskId);
    }
  }

  async lockRelease(taskId: string): Promise<boolean> {
    if (this.#closed) {
      throw new Error(
        "BloodWorkspaceClient is shut down (workspace.lockRelease)",
      );
    }
    if (!this.#heldLocks.has(taskId)) {
      return false;
    }
    const raw = await this.#request("workspace.lockRelease", { taskId });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.lockRelease response",
      );
    }
    const released = readBool(raw, "released");
    if (released) {
      this.#heldLocks.delete(taskId);
    }
    return released;
  }

  async lockIsTaking(taskId: string): Promise<boolean> {
    const raw = await this.#request("workspace.lockIsTaking", { taskId });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.lockIsTaking response",
      );
    }
    return readBool(raw, "taking");
  }

  async dirIdentity(path: string): Promise<string | null> {
    const raw = await this.#request("workspace.dirIdentity", { path });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.dirIdentity response",
      );
    }
    return typeof raw.identity === "string" ? raw.identity : null;
  }

  async atRiskIgnoredFiles(
    worktreePath: string,
    checkoutPath?: string,
    timeoutMs?: number,
  ): Promise<BloodAtRiskIgnoredFiles> {
    const raw = await this.#request("workspace.atRiskIgnoredFiles", {
      worktreePath,
      ...(checkoutPath !== undefined ? { checkoutPath } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.atRiskIgnoredFiles response",
      );
    }
    return {
      count: readNum(raw, "count"),
      samplePaths: readStrArray(raw, "samplePaths"),
      complete: readBool(raw, "complete"),
    };
  }

  async discoverWorktrees(
    repoPath: string,
    timeoutMs?: number,
  ): Promise<BloodWorktreeEntry[]> {
    const raw = await this.#request("workspace.discoverWorktrees", {
      repoPath,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (!isObjectRecord(raw) || !Array.isArray(raw.worktrees)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.discoverWorktrees response",
      );
    }
    const out: BloodWorktreeEntry[] = [];
    for (const item of raw.worktrees) {
      if (isObjectRecord(item)) {
        out.push({
          path: readStr(item, "path"),
          head: readStr(item, "head"),
          branch: typeof item.branch === "string" ? item.branch : null,
        });
      }
    }
    return out;
  }

  async compareRepo(
    input: BloodCompareRepoInput,
  ): Promise<BloodCompareRepoResult> {
    const raw = await this.#request("workspace.compareRepo", { ...input });
    if (!isObjectRecord(raw) || !isObjectRecord(raw.counts)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.compareRepo response",
      );
    }
    const state = readStr(raw, "state");
    if (
      state !== "error" &&
      state !== "missing" &&
      state !== "unborn" &&
      state !== "unrelated" &&
      state !== "crossed" &&
      state !== "detached" &&
      state !== "same" &&
      state !== "merged" &&
      state !== "ahead" &&
      state !== "equivalent" &&
      state !== "diverged"
    ) {
      throw new Error(
        `blood workspace-serve: unexpected compare state "${state}"`,
      );
    }
    return {
      branches: readStrArray(raw, "branches"),
      target: typeof raw.target === "string" ? raw.target : null,
      targetOid: typeof raw.targetOid === "string" ? raw.targetOid : null,
      branch: typeof raw.branch === "string" ? raw.branch : null,
      state,
      counts: {
        staged: readNum(raw.counts, "staged"),
        unstaged: readNum(raw.counts, "unstaged"),
        untracked: readNum(raw.counts, "untracked"),
      },
    };
  }

  async safeTakeAway(
    input: BloodSafeTakeAwayInput,
  ): Promise<BloodSafeTakeAwayResult> {
    const raw = await this.#request("workspace.safeTakeAway", { ...input });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.safeTakeAway response",
      );
    }
    const outcome = readStr(raw, "outcome");
    if (outcome === "removed") {
      return { outcome, branchDeleted: readBool(raw, "branchDeleted") };
    }
    if (outcome === "kept_ignored_files") {
      return {
        outcome,
        count: readNum(raw, "count"),
        samplePaths: readStrArray(raw, "samplePaths"),
        complete: readBool(raw, "complete"),
      };
    }
    if (
      outcome === "absent" ||
      outcome === "skipped_busy" ||
      outcome === "aborted_reclaimed" ||
      outcome === "aborted_running" ||
      outcome === "aborted_identity_changed" ||
      outcome === "aborted_project_root" ||
      outcome === "kept_uncommitted" ||
      outcome === "kept_unreadable"
    ) {
      return { outcome };
    }
    throw new Error(
      `blood workspace-serve: unexpected safeTakeAway outcome "${outcome}"`,
    );
  }

  async safeRollbackDir(
    path: string,
    expectedIdentity: string,
  ): Promise<BloodWorkspaceRollbackOutcome> {
    const raw = await this.#request("workspace.safeRollbackDir", {
      path,
      expectedIdentity,
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.safeRollbackDir response",
      );
    }
    const outcome = readStr(raw, "outcome");
    if (
      outcome !== "removed" &&
      outcome !== "absent" &&
      outcome !== "aborted_identity_changed"
    ) {
      throw new Error(
        `blood workspace-serve: unexpected rollback outcome "${outcome}"`,
      );
    }
    return outcome;
  }

  async reclaimLayerStep(
    input: BloodReclaimLayerStepInput,
  ): Promise<BloodReclaimLayerStepResult> {
    const raw = await this.#request("workspace.reclaimLayerStep", { ...input });
    if (!isObjectRecord(raw) || !Array.isArray(raw.skippedRows)) {
      throw new Error(
        "blood workspace-serve: invalid workspace.reclaimLayerStep response",
      );
    }
    const skippedRows: {
      key: string;
      path: string;
      reason: "running" | "busy" | "retained" | "not-mounted" | "broken";
    }[] = [];
    for (const item of raw.skippedRows) {
      if (!isObjectRecord(item)) {
        continue;
      }
      const reason = readStr(item, "reason");
      if (
        reason === "running" ||
        reason === "busy" ||
        reason === "retained" ||
        reason === "not-mounted" ||
        reason === "broken"
      ) {
        skippedRows.push({
          key: readStr(item, "key"),
          path: readStr(item, "path"),
          reason,
        });
      }
    }
    let candidate: BloodReclaimLayerStepResult["candidate"] = null;
    if (isObjectRecord(raw.candidate)) {
      const kind = readStr(raw.candidate, "kind");
      if (kind === "claimed" || kind === "leftover") {
        candidate = {
          key: readStr(raw.candidate, "key"),
          path: readStr(raw.candidate, "path"),
          kind,
        };
      }
    }
    return { skippedRows, candidate };
  }

  async shutdown(): Promise<void> {
    if (this.#shuttingDown !== null) {
      await this.#shuttingDown;
      return;
    }
    this.#closed = true;
    const child = this.#child;
    if (child === null) {
      this.#rejectAllPending(new Error("BloodWorkspaceClient shut down"));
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
      this.#rejectAllPending(new Error("BloodWorkspaceClient shut down"));
      if (this.#child === child) {
        this.#child = null;
      }
    })();
    this.#shuttingDown = task;
    await task;
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#cfg.timeoutMs,
  ): Promise<unknown> {
    if (this.#closed) {
      throw new Error(`BloodWorkspaceClient is shut down (${method})`);
    }
    if (!this.running) {
      if (this.#starting !== null) {
        await this.#starting;
      } else {
        if (this.#startedOnce) {
          if (this.#respawnCount >= MAX_UNEXPECTED_RESPAWNS) {
            throw new Error(
              `yuki-server workspace-serve exceeded unexpected respawn limit (${MAX_UNEXPECTED_RESPAWNS})`,
            );
          }
          this.#respawnCount += 1;
          this.#warn(
            `[workspaces:blood] respawning yuki-server workspace-serve after unexpected exit (attempt ${this.#respawnCount}/${MAX_UNEXPECTED_RESPAWNS})`,
          );
        }
        await this.start();
      }
    }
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
      throw new Error(`yuki-server workspace-serve is not running (${method})`);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > BLOOD_WORKSPACE_MAX_LINE_BYTES) {
      throw new Error(
        `yuki-server workspace-serve request exceeds ${BLOOD_WORKSPACE_MAX_LINE_BYTES} byte line cap (${lineBytes} bytes, ${method})`,
      );
    }
    const payload = `${line}\n`;

    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(
            `yuki-server workspace-serve timed out after ${timeoutMs}ms (${method})`,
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
          BLOOD_WORKSPACE_MAX_LINE_BYTES
        ) {
          this.#stdoutBuf = "";
          const err = new Error(
            `yuki-server workspace-serve stdout exceeded ${BLOOD_WORKSPACE_MAX_LINE_BYTES} byte line cap`,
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
      if (Buffer.byteLength(rawLine, "utf8") > BLOOD_WORKSPACE_MAX_LINE_BYTES) {
        const err = new Error(
          `yuki-server workspace-serve stdout line exceeded ${BLOOD_WORKSPACE_MAX_LINE_BYTES} byte line cap`,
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
          `[workspaces:blood] malformed JSON from workspace-serve: ${error instanceof Error ? error.message : String(error)}`,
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
            : "unknown workspace-serve RPC error";
        const code =
          typeof parsed.error.code === "number" ? parsed.error.code : -32_000;
        entry.reject(new Error(`blood workspace-serve(${code}): ${msg}`));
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

export type MappedBloodWorktreeTake =
  | { readonly result: "removed"; readonly branch: "deleted" | "kept" | "none" }
  | { readonly result: "absent" }
  | { readonly result: "kept"; readonly why: "uncommitted" | "ignored-files" };

/**
 * Maps a Blood `workspace.safeTakeAway` verdict into Host's `WorkspaceTakeResult`.
 * Any indeterminate (`kept_unreadable`) or safety-abort outcome fails closed by throwing,
 * ensuring `WorkspaceCleanup` preserves the workspace and never clears task metadata.
 */
export function mapBloodTakeOutcome(
  res: BloodSafeTakeAwayResult,
  deleteBranchRequested: boolean,
): MappedBloodWorktreeTake {
  if (res.outcome === "removed") {
    let branch: "deleted" | "kept" | "none" = "none";
    if (res.branchDeleted) {
      branch = "deleted";
    } else if (deleteBranchRequested) {
      branch = "kept";
    }
    return { result: "removed", branch };
  }
  if (res.outcome === "absent") {
    return { result: "absent" };
  }
  if (res.outcome === "kept_uncommitted") {
    return { result: "kept", why: "uncommitted" };
  }
  if (res.outcome === "kept_ignored_files") {
    return { result: "kept", why: "ignored-files" };
  }
  if (res.outcome === "kept_unreadable") {
    throw new Error(
      "blood workspace-serve failed closed: worktree unreadable or EIO during pre-delete verification",
    );
  }
  if (res.outcome === "skipped_busy") {
    throw new Error(
      "blood workspace-serve refused removal: task cleanup lock already held",
    );
  }
  if (res.outcome === "aborted_reclaimed") {
    throw new Error(
      "blood workspace-serve aborted removal: worktree path reclaimed by another task",
    );
  }
  if (res.outcome === "aborted_running") {
    throw new Error(
      "blood workspace-serve aborted removal: task is currently running",
    );
  }
  if (res.outcome === "aborted_identity_changed") {
    throw new Error(
      "blood workspace-serve aborted removal: directory dev:ino identity changed",
    );
  }
  throw new Error(
    "blood workspace-serve aborted removal: refusing to remove project root checkout",
  );
}
