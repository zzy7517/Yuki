/*
 * Isolated on-demand JS Plugin Host child process & supervisor (N6 / T13).
 *
 * Architecture (`docs/blood-server-migration.md` -> 最终运行结构):
 *   "插件调用 → 独立 JS 插件宿主（按需启动）"
 *   "JS 插件可按需使用独立进程，插件进程退出不能中断其他会话。"
 *
 * Dual-role module (zero external dependencies, erasable TS syntax so both Vitest
 * and `node --experimental-strip-types` execute it directly):
 *   1. `BloodPluginHost`: lazy supervisor/client communicating via framed NDJSON
 *      JSON-RPC 2.0 over stdin/stdout pipes. Enforces monotonic generation tokens
 *      across disable/uninstall/reinstall (postmortems 144/149), 0 residual
 *      subscriptions on uninstall, and strict fault/crash isolation (a throwing
 *      plugin or SIGKILL of the child process fails only plugin calls and NEVER
 *      interrupts active Blood ACP sessions or other Host operations).
 *   2. `--worker` CLI mode: isolated child process executing plugin registrations,
 *      subscriptions, and invocations behind per-call try/catch boundaries.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const PLUGIN_HOST_MAX_LINE_BYTES = 1_048_576;
export const PLUGIN_HOST_STDERR_CAP_BYTES = 8192;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;

export type BloodPluginBehavior = "echo" | "throw" | "slow" | "module";

export interface BloodPluginSpec {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly behavior: BloodPluginBehavior;
  /** Used when `behavior === "throw"`. */
  readonly errorMessage?: string;
  /** Used when `behavior === "slow"`. */
  readonly delayMs?: number;
  /** Absolute path to an ESM module exporting `invoke(action, payload)` when `behavior === "module"`. */
  readonly modulePath?: string;
}

export interface BloodPluginToken {
  readonly pluginId: string;
  readonly generation: number;
}

export interface BloodPluginSubscription {
  readonly subId: string;
  readonly kind: string;
  readonly target: string;
}

export type BloodPluginInvokeOutcome =
  | {
      readonly status: "ok";
      readonly output: string;
      readonly generation: number;
    }
  | { readonly status: "rejected_stale"; readonly reason: string }
  | {
      readonly status: "faulted";
      readonly pluginId: string;
      readonly error: string;
      readonly crashed: boolean;
    };

export interface BloodPluginHostOptions {
  readonly nodePath?: string;
  readonly workerScript?: string;
  readonly cwd?: string;
  readonly callTimeoutMs?: number;
  readonly onWarn?: (line: string) => void;
}

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result: Record<string, unknown>;
}

interface JsonRpcError {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: Record<string, unknown>;
  };
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

interface SupervisorPluginRecord {
  readonly spec: BloodPluginSpec;
  enabled: boolean;
  generation: number;
  faultCount: number;
  lastError: string | null;
  readonly subscriptions: Map<string, BloodPluginSubscription>;
}

interface PendingRpc {
  readonly pluginId: string | null;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: JsonRpcResponse) => void;
  readonly reject: (reason: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function strParam(p: Record<string, unknown>, key: string): string {
  const value = p[key];
  return typeof value === "string" ? value : "";
}

function numParam(p: Record<string, unknown>, key: string): number {
  const value = p[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function invokePluginModule(
  modulePath: string,
  action: string,
  payload: string,
): Promise<string> {
  const mod: unknown = await import(pathToFileURL(modulePath).href);
  if (!isRecord(mod) || typeof mod.invoke !== "function") {
    throw new TypeError(`plugin module lacks invoke(): ${modulePath}`);
  }
  const fn: unknown = mod.invoke;
  if (typeof fn !== "function") {
    throw new TypeError(`plugin module lacks invoke(): ${modulePath}`);
  }
  const result: unknown = await Promise.resolve(
    Reflect.apply(fn, mod, [action, payload]),
  );
  return typeof result === "string" ? result : String(result);
}

/**
 * Isolated on-demand JS Plugin Host supervisor.
 * Never spawns a child process until a plugin is activated or invoked.
 */
export class BloodPluginHost {
  readonly #nodePath: string;
  readonly #workerScript: string;
  readonly #cwd: string | undefined;
  readonly #callTimeoutMs: number;
  readonly #onWarn: (line: string) => void;

  /** Monotonic generation high-water ledger persisted across uninstall/reinstall (PM 144/149). */
  readonly #generationLedger = new Map<string, number>();
  readonly #plugins = new Map<string, SupervisorPluginRecord>();
  readonly #pending = new Map<number, PendingRpc>();

  #child: ChildProcessWithoutNullStreams | null = null;
  #exitPromise: Promise<void> | null = null;
  #syncing: Promise<void> | null = null;
  #stoppingWorker: Promise<void> | null = null;
  #stopping: Promise<void> | null = null;
  #activatingCount = 0;
  #stderrRetained = "";
  #nextId = 1;
  #crashCount = 0;
  #lastExitSummary: string | null = null;
  #stopped = false;

  constructor(options: BloodPluginHostOptions = {}) {
    this.#nodePath = options.nodePath ?? process.execPath;
    this.#workerScript = options.workerScript ?? import.meta.filename;
    this.#cwd = options.cwd;
    this.#callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#onWarn = options.onWarn ?? ((): void => {});
  }

  /** Live worker PID, or `null` when not yet started (on-demand) or after exit. */
  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get crashCount(): number {
    return this.#crashCount;
  }

  get lastExitSummary(): string | null {
    return this.#lastExitSummary;
  }

  get stderrRetained(): string {
    return this.#stderrRetained;
  }

  /** Register a plugin definition without spawning the worker yet. */
  register(spec: BloodPluginSpec): void {
    if (this.#stopped) {
      throw new Error("BloodPluginHost is stopped");
    }
    if (spec.pluginId === "" || spec.name === "") {
      throw new Error("pluginId and name must be non-empty");
    }
    if (this.#plugins.has(spec.pluginId)) {
      throw new Error(`plugin already registered: ${spec.pluginId}`);
    }
    const priorGen = this.#generationLedger.get(spec.pluginId) ?? 0;
    this.#plugins.set(spec.pluginId, {
      spec: { ...spec },
      enabled: false,
      generation: priorGen,
      faultCount: 0,
      lastError: null,
      subscriptions: new Map(),
    });
  }

  /** Verify whether a generation token still matches an active plugin instance. */
  verifyToken(token: BloodPluginToken): boolean {
    const rec = this.#plugins.get(token.pluginId);
    return (
      rec !== undefined && rec.enabled && rec.generation === token.generation
    );
  }

  /** Whether `pluginId` is currently registered in this host. */
  isRegistered(pluginId: string): boolean {
    return this.#plugins.has(pluginId);
  }

  /** Whether `pluginId` is currently enabled in this host. */
  isEnabled(pluginId: string): boolean {
    return this.#plugins.get(pluginId)?.enabled === true;
  }

  /** Count of currently enabled plugins managed by this host. */
  activeCount(): number {
    let count = 0;
    for (const rec of this.#plugins.values()) {
      if (rec.enabled) {
        count += 1;
      }
    }
    return count;
  }

  /** Monotonic generation high-water mark for `pluginId` (0 if never activated). */
  generationOf(pluginId: string): number {
    return this.#generationLedger.get(pluginId) ?? 0;
  }

  /** Active generation token for `pluginId`, or `null` when not enabled. */
  currentToken(pluginId: string): BloodPluginToken | null {
    const rec = this.#plugins.get(pluginId);
    if (!rec || !rec.enabled) {
      return null;
    }
    return { pluginId, generation: rec.generation };
  }

  /** Active subscription count for `pluginId` (guaranteed 0 after disable or uninstall). */
  subscriptionCount(pluginId: string): number {
    return this.#plugins.get(pluginId)?.subscriptions.size ?? 0;
  }

  faultCount(pluginId: string): number {
    return this.#plugins.get(pluginId)?.faultCount ?? 0;
  }

  #isStopped(): boolean {
    return this.#stopped;
  }

  /**
   * Activate a registered plugin, advancing its monotonic generation token (PM 144/149)
   * and lazily starting the isolated JS worker on demand.
   */
  async activate(pluginId: string): Promise<BloodPluginToken> {
    if (this.#isStopped()) {
      throw new Error("BloodPluginHost is stopped");
    }
    const rec = this.#plugins.get(pluginId);
    if (!rec) {
      throw new Error(`plugin_not_found: ${pluginId}`);
    }
    const prior = Math.max(
      rec.generation,
      this.#generationLedger.get(pluginId) ?? 0,
    );
    const nextGen = prior + 1;
    this.#generationLedger.set(pluginId, nextGen);
    rec.subscriptions.clear();
    rec.generation = nextGen;
    rec.enabled = false;

    this.#activatingCount += 1;
    try {
      if (this.#stoppingWorker !== null) {
        await this.#stoppingWorker;
      }
      if (this.#isStopped()) {
        throw new Error("BloodPluginHost is stopped");
      }
      if (!this.#isCurrent(rec, nextGen)) {
        throw new Error("plugin_disabled: activation superseded or disabled");
      }
      await this.#ensureWorkerAndSyncAllActive();
      await this.#syncSinglePluginToWorker(rec, nextGen);
      if (this.#isStopped()) {
        throw new Error("BloodPluginHost is stopped");
      }
      if (!this.#isCurrent(rec, nextGen)) {
        throw new Error(
          "plugin_disabled: generation revoked during activation",
        );
      }
      rec.enabled = true;
      rec.lastError = null;
      return { pluginId, generation: nextGen };
    } finally {
      this.#activatingCount -= 1;
    }
  }

  /** Register a subscription bound to an active generation token. Rejects stale tokens. */
  async subscribe(
    token: BloodPluginToken,
    sub: BloodPluginSubscription,
  ): Promise<void> {
    if (sub.subId === "" || sub.kind === "") {
      throw new Error("subId and kind must be non-empty");
    }
    if (!this.verifyToken(token)) {
      throw new Error("plugin_disabled: stale activation token");
    }
    const rec = this.#plugins.get(token.pluginId);
    if (!rec) {
      throw new Error("plugin_disabled: stale activation token");
    }
    if (this.#stoppingWorker !== null) {
      await this.#stoppingWorker;
    }
    if (!this.verifyToken(token)) {
      throw new Error("plugin_disabled: generation revoked during subscribe");
    }
    await this.#ensureWorkerAndSyncAllActive();
    if (!this.verifyToken(token)) {
      throw new Error("plugin_disabled: generation revoked during subscribe");
    }
    const resp = await this.#sendRpc(
      "plugin.subscribe",
      { ...sub, pluginId: token.pluginId, generation: token.generation },
      token.pluginId,
    );
    if ("error" in resp) {
      throw new Error(resp.error.message);
    }
    if (!this.verifyToken(token)) {
      throw new Error("plugin_disabled: generation revoked during subscribe");
    }
    rec.subscriptions.set(sub.subId, { ...sub });
  }

  /**
   * Invoke a plugin action inside the isolated JS child process.
   * - Stale/uninstalled/reinstalled generation tokens are rejected cleanly (`rejected_stale`).
   * - Plugin exceptions OR child process crashes (including SIGKILL) return `faulted`
   *   and NEVER crash the Host or interrupt concurrent Blood ACP sessions.
   */
  async invoke(
    token: BloodPluginToken,
    action: string,
    payload: string,
    timeoutMs?: number,
  ): Promise<BloodPluginInvokeOutcome> {
    if (!this.verifyToken(token)) {
      return {
        status: "rejected_stale",
        reason: "plugin_disabled: stale activation token",
      };
    }
    const rec = this.#plugins.get(token.pluginId);
    if (!rec) {
      return {
        status: "rejected_stale",
        reason: "plugin_disabled: plugin not installed",
      };
    }

    try {
      if (this.#stoppingWorker !== null) {
        await this.#stoppingWorker;
      }
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: "plugin_disabled: stale activation token",
        };
      }
      await this.#ensureWorkerAndSyncAllActive();
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: "plugin_disabled: generation revoked during worker startup",
        };
      }
      const resp = await this.#sendRpc(
        "plugin.invoke",
        {
          pluginId: token.pluginId,
          generation: token.generation,
          action,
          payload,
        },
        token.pluginId,
        timeoutMs,
      );
      // Re-verify generation after async RPC so a disabled/reinstalled plugin cannot commit output.
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: "plugin_disabled: generation revoked during invoke",
        };
      }
      if ("error" in resp) {
        const code = resp.error.data?.code;
        if (code === "stale_generation") {
          return {
            status: "rejected_stale",
            reason: resp.error.message,
          };
        }
        rec.faultCount += 1;
        rec.lastError = resp.error.message;
        return {
          status: "faulted",
          pluginId: token.pluginId,
          error: resp.error.message,
          crashed: false,
        };
      }
      const output =
        typeof resp.result.output === "string" ? resp.result.output : "";
      return {
        status: "ok",
        output,
        generation: token.generation,
      };
    } catch (error) {
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: "plugin_disabled: generation revoked during invoke",
        };
      }
      const message = errorText(error);
      rec.faultCount += 1;
      rec.lastError = message;
      return {
        status: "faulted",
        pluginId: token.pluginId,
        error: message,
        crashed: true,
      };
    }
  }

  /** Disable a plugin and tear down all of its subscriptions (0 residual). */
  async disable(pluginId: string): Promise<number> {
    const rec = this.#plugins.get(pluginId);
    if (!rec) {
      return 0;
    }
    const removed = rec.subscriptions.size;
    rec.subscriptions.clear();
    rec.enabled = false;
    // Invalidate pending activation as well. The ledger retains the high-water mark.
    rec.generation = 0;
    if (this.#child !== null) {
      try {
        await this.#sendRpc("plugin.disable", { pluginId }, pluginId, 2000);
      } catch {
        // Worker may already have exited; local authoritative state is already cleared.
      }
    }
    return removed;
  }

  /**
   * Uninstall a plugin completely, tearing down all subscriptions (0 residual) while
   * preserving `#generationLedger` so reinstalling the same pluginId NEVER resurrects
   * an older generation token (PM 144/149).
   */
  async uninstall(pluginId: string): Promise<number> {
    const rec = this.#plugins.get(pluginId);
    if (!rec) {
      return 0;
    }
    const removed = rec.subscriptions.size;
    rec.subscriptions.clear();
    rec.enabled = false;
    this.#plugins.delete(pluginId);
    if (this.#child !== null) {
      try {
        await this.#sendRpc("plugin.uninstall", { pluginId }, pluginId, 2000);
      } catch {
        // Worker may have crashed or already exited.
      }
    }
    return removed;
  }

  /**
   * Shut down and fully reap the idle worker process when 0 plugins remain enabled,
   * while keeping this host reusable for future on-demand activations.
   */
  async stopWorkerIfIdle(): Promise<void> {
    if (
      this.activeCount() > 0 ||
      this.#activatingCount > 0 ||
      this.#child === null
    ) {
      return;
    }
    if (this.#stoppingWorker !== null) {
      await this.#stoppingWorker;
      return;
    }
    const task = this.#shutdownWorkerProcess(
      "plugin host idle shutdown",
      false,
    );
    this.#stoppingWorker = task;
    try {
      await task;
    } finally {
      if (this.#stoppingWorker === task) {
        this.#stoppingWorker = null;
      }
    }
  }

  /** Cleanly shut down the isolated worker process (if running), reap it, and fail any pending RPCs. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#plugins.clear();
    if (this.#stopping !== null) {
      await this.#stopping;
      return;
    }
    const task = (async (): Promise<void> => {
      if (this.#stoppingWorker !== null) {
        await this.#stoppingWorker;
      }
      await this.#shutdownWorkerProcess("plugin host stopped", true);
    })();
    this.#stopping = task;
    await task;
  }

  async #shutdownWorkerProcess(
    reason: string,
    permanent: boolean,
  ): Promise<void> {
    const child = this.#child;
    if (!child) {
      this.#rejectAllPending(new Error(reason));
      return;
    }
    const exitPromise = this.#exitPromise ?? Promise.resolve();
    const isAlive = (): boolean =>
      child.exitCode === null && child.signalCode === null;
    try {
      if (isAlive()) {
        await this.#sendRpc("host.shutdown", {}, null, 1000);
      }
    } catch {
      // Fall through to EOF / termination below.
    }
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    const waitWithin = async (ms: number): Promise<boolean> => {
      const done = async (): Promise<boolean> => {
        await exitPromise;
        return true;
      };
      const timed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          resolve(false);
        }, ms);
        timer.unref();
      });
      const raced = await Promise.race([done(), timed]);
      return raced;
    };
    const exitedCleanly = await waitWithin(1000);
    if (!exitedCleanly && isAlive()) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exitedAfterTerm = await waitWithin(500);
      if (!exitedAfterTerm && isAlive()) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await exitPromise;
      }
    }
    if (this.#child === child) {
      this.#child = null;
      this.#syncing = null;
    }
    if (permanent) {
      this.#rejectAllPending(new Error(reason));
    }
  }

  #isCurrent(rec: SupervisorPluginRecord, generation: number): boolean {
    return (
      this.#plugins.get(rec.spec.pluginId) === rec &&
      rec.generation === generation
    );
  }

  async #ensureWorkerAndSyncAllActive(): Promise<void> {
    const spawned = this.#ensureWorkerProcess();
    if (spawned) {
      await this.#runSharedSync();
      return;
    }
    if (this.#syncing !== null) {
      await this.#syncing;
    }
  }

  async #runSharedSync(): Promise<void> {
    const pending = this.#syncAllActiveToWorker();
    this.#syncing = pending;
    try {
      await pending;
    } finally {
      if (this.#syncing === pending) {
        this.#syncing = null;
      }
    }
  }

  #isWorkerWritable(child: ChildProcessWithoutNullStreams): boolean {
    return (
      child.exitCode === null &&
      child.signalCode === null &&
      child.stdin.writable &&
      !child.stdin.destroyed
    );
  }

  #ensureWorkerProcess(): boolean {
    if (this.#child !== null) {
      if (this.#isWorkerWritable(this.#child)) {
        return false;
      }
      this.#handleWorkerExit(this.#child, "stdin_broken");
    }
    const args: string[] = [];
    if (this.#workerScript.endsWith(".ts")) {
      args.push("--experimental-strip-types");
    }
    args.push(this.#workerScript, "--worker");
    const child = spawn(this.#nodePath, args, {
      cwd: this.#cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;

    let stdoutRemainder = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.#child !== child) {
        return;
      }
      stdoutRemainder += chunk;
      let nl = stdoutRemainder.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutRemainder.slice(0, nl).replace(/\r$/u, "");
        stdoutRemainder = stdoutRemainder.slice(nl + 1);
        if (Buffer.byteLength(line, "utf8") > PLUGIN_HOST_MAX_LINE_BYTES) {
          this.#onWarn(
            "plugin host stdout exceeded frame cap; terminating worker",
          );
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          return;
        }
        this.#handleWorkerLine(line);
        nl = stdoutRemainder.indexOf("\n");
      }
      if (
        Buffer.byteLength(stdoutRemainder, "utf8") > PLUGIN_HOST_MAX_LINE_BYTES
      ) {
        this.#onWarn(
          "plugin host stdout exceeded frame cap; terminating worker",
        );
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.#child !== child) {
        return;
      }
      if (this.#stderrRetained.length < PLUGIN_HOST_STDERR_CAP_BYTES) {
        const room = PLUGIN_HOST_STDERR_CAP_BYTES - this.#stderrRetained.length;
        this.#stderrRetained += chunk.slice(0, room);
      }
    });

    child.stdin.on("error", (err) => {
      this.#handleWorkerExit(child, `stdin_error:${err.message}`);
    });
    child.stdout.on("error", (err) => {
      this.#handleWorkerExit(child, `stdout_error:${err.message}`);
    });
    child.stderr.on("error", () => {
      // Handled cleanly via child exit / pending RPC rejection.
    });

    this.#exitPromise = new Promise<void>((resolve) => {
      let resolved = false;
      const done = (detail: string): void => {
        if (resolved) {
          return;
        }
        resolved = true;
        this.#handleWorkerExit(child, detail);
        resolve();
      };
      child.once("error", (err) => {
        done(`spawn_error:${err.message}`);
      });
      child.once("exit", (code, signal) => {
        const detail =
          signal !== null
            ? `signal=${signal}`
            : `code=${code === null ? "unknown" : String(code)}`;
        done(detail);
      });
    });

    return true;
  }

  #handleWorkerLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.#onWarn("plugin host emitted invalid JSON line");
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "number") {
      return;
    }
    const pending = this.#pending.get(parsed.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(parsed.id);
    clearTimeout(pending.timer);
    if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
      pending.resolve({
        jsonrpc: "2.0",
        id: parsed.id,
        error: {
          code:
            typeof parsed.error.code === "number" ? parsed.error.code : -32_000,
          message: parsed.error.message,
          ...(isRecord(parsed.error.data) ? { data: parsed.error.data } : {}),
        },
      });
      return;
    }
    pending.resolve({
      jsonrpc: "2.0",
      id: parsed.id,
      result: isRecord(parsed.result) ? parsed.result : {},
    });
  }

  #handleWorkerExit(
    child: ChildProcessWithoutNullStreams,
    detail: string,
  ): void {
    if (this.#child !== child) {
      return;
    }
    this.#child = null;
    this.#syncing = null;
    this.#lastExitSummary = detail;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    if (!this.#stopped && this.#stoppingWorker === null) {
      this.#crashCount += 1;
      this.#onWarn(`isolated plugin host exited unexpectedly (${detail})`);
    }
    this.#rejectAllPending(new Error(`plugin host process exited (${detail})`));
  }

  #rejectAllPending(error: Error): void {
    for (const [id, pending] of this.#pending.entries()) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  async #syncAllActiveToWorker(): Promise<void> {
    for (const rec of this.#plugins.values()) {
      if (rec.enabled) {
        await this.#syncSinglePluginToWorker(rec, rec.generation);
      }
    }
  }

  async #syncSinglePluginToWorker(
    rec: SupervisorPluginRecord,
    generation: number,
  ): Promise<void> {
    if (!this.#isCurrent(rec, generation)) {
      return;
    }
    const regResp = await this.#sendRpc(
      "plugin.register",
      {
        pluginId: rec.spec.pluginId,
        name: rec.spec.name,
        version: rec.spec.version,
        behavior: rec.spec.behavior,
        ...(rec.spec.errorMessage !== undefined
          ? { errorMessage: rec.spec.errorMessage }
          : {}),
        ...(rec.spec.delayMs !== undefined
          ? { delayMs: rec.spec.delayMs }
          : {}),
        ...(rec.spec.modulePath !== undefined
          ? { modulePath: rec.spec.modulePath }
          : {}),
      },
      rec.spec.pluginId,
    );
    if (!this.#isCurrent(rec, generation)) {
      return;
    }
    if ("error" in regResp) {
      throw new Error(regResp.error.message);
    }
    const actResp = await this.#sendRpc(
      "plugin.activate",
      {
        pluginId: rec.spec.pluginId,
        generation,
      },
      rec.spec.pluginId,
    );
    if ("error" in actResp) {
      throw new Error(actResp.error.message);
    }
    for (const sub of rec.subscriptions.values()) {
      if (!this.#isCurrent(rec, generation)) {
        return;
      }
      const subResp = await this.#sendRpc(
        "plugin.subscribe",
        {
          pluginId: rec.spec.pluginId,
          generation,
          subId: sub.subId,
          kind: sub.kind,
          target: sub.target,
        },
        rec.spec.pluginId,
      );
      if ("error" in subResp) {
        throw new Error(subResp.error.message);
      }
    }
  }

  async #sendRpc(
    method: string,
    params: Record<string, unknown>,
    pluginId: string | null,
    timeoutMs = this.#callTimeoutMs,
  ): Promise<JsonRpcResponse> {
    const child = this.#child;
    if (!child || !child.stdin.writable) {
      throw new Error("plugin host process is not running");
    }
    const id = this.#nextId++;
    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };
    const wire = `${JSON.stringify(req)}\n`;
    if (Buffer.byteLength(wire, "utf8") > PLUGIN_HOST_MAX_LINE_BYTES) {
      throw new Error("plugin rpc frame exceeds size limit");
    }
    const response = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(new Error(`plugin rpc timeout (${method})`));
        }
      }, timeoutMs);
      this.#pending.set(id, { pluginId, timer, resolve, reject });
      child.stdin.write(wire, "utf8", (err) => {
        if (err) {
          this.#handleWorkerExit(child, `stdin_write_error:${err.message}`);
          if (this.#pending.delete(id)) {
            clearTimeout(timer);
            reject(new Error(`plugin rpc write failed: ${err.message}`));
          }
        }
      });
    });
    return response;
  }
}

// ============================================================================
// Isolated Child Process Worker (`--worker` mode)
// ============================================================================

interface WorkerPluginState {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly behavior: BloodPluginBehavior;
  readonly errorMessage: string;
  readonly delayMs: number;
  readonly modulePath: string | null;
  enabled: boolean;
  generation: number;
  readonly subscriptions: Map<string, BloodPluginSubscription>;
}

function sendWorkerFrame(frame: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendWorkerOk(id: number, result: Record<string, unknown>): void {
  sendWorkerFrame({ jsonrpc: "2.0", id, result });
}

function sendWorkerErr(
  id: number,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): void {
  sendWorkerFrame({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data ? { data } : {}) },
  });
}

function runIsolatedPluginWorker(): void {
  const plugins = new Map<string, WorkerPluginState>();
  const generationLedger = new Map<string, number>();

  async function handleRequest(req: JsonRpcRequest): Promise<void> {
    const p = req.params;
    const pluginId = strParam(p, "pluginId");

    if (req.method === "host.shutdown") {
      sendWorkerOk(req.id, { ok: true, pid: process.pid });
      process.exit(0);
    }

    if (req.method === "plugin.status") {
      let totalSubs = 0;
      for (const pl of plugins.values()) {
        totalSubs += pl.subscriptions.size;
      }
      sendWorkerOk(req.id, {
        ok: true,
        pid: process.pid,
        plugins: plugins.size,
        subscriptions: totalSubs,
      });
      return;
    }

    if (req.method === "plugin.register") {
      if (pluginId === "") {
        sendWorkerErr(req.id, -32_602, "pluginId must be non-empty");
        return;
      }
      const rawBehavior = strParam(p, "behavior");
      const behavior: BloodPluginBehavior =
        rawBehavior === "throw" ||
        rawBehavior === "slow" ||
        rawBehavior === "module"
          ? rawBehavior
          : "echo";
      const priorGen = generationLedger.get(pluginId) ?? 0;
      const existing = plugins.get(pluginId);
      plugins.set(pluginId, {
        pluginId,
        name: strParam(p, "name") || pluginId,
        version: strParam(p, "version") || "1.0.0",
        behavior,
        errorMessage: strParam(p, "errorMessage") || "plugin threw error",
        delayMs: numParam(p, "delayMs") || 250,
        modulePath:
          typeof p.modulePath === "string" && p.modulePath !== ""
            ? p.modulePath
            : null,
        enabled: existing?.enabled ?? false,
        generation: existing?.generation ?? priorGen,
        subscriptions:
          existing?.subscriptions ?? new Map<string, BloodPluginSubscription>(),
      });
      sendWorkerOk(req.id, { ok: true, pluginId });
      return;
    }

    if (req.method === "plugin.activate") {
      const pl = plugins.get(pluginId);
      if (!pl) {
        sendWorkerErr(req.id, -32_002, `plugin_not_found: ${pluginId}`);
        return;
      }
      const requestedGen = numParam(p, "generation");
      const floor = Math.max(
        pl.generation,
        generationLedger.get(pluginId) ?? 0,
      );
      if (requestedGen > 0 && requestedGen < floor) {
        sendWorkerErr(
          req.id,
          -32_001,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: requestedGen },
        );
        return;
      }
      const nextGen = requestedGen > 0 ? requestedGen : floor + 1;
      generationLedger.set(pluginId, nextGen);
      pl.generation = nextGen;
      pl.enabled = true;
      pl.subscriptions.clear();
      sendWorkerOk(req.id, { ok: true, pluginId, generation: nextGen });
      return;
    }

    if (req.method === "plugin.subscribe") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          -32_001,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const subId = strParam(p, "subId");
      const kind = strParam(p, "kind");
      const target = strParam(p, "target");
      if (subId === "" || kind === "") {
        sendWorkerErr(req.id, -32_602, "subId and kind must be non-empty");
        return;
      }
      pl.subscriptions.set(subId, { subId, kind, target });
      sendWorkerOk(req.id, {
        ok: true,
        pluginId,
        subscriptions: pl.subscriptions.size,
      });
      return;
    }

    if (req.method === "plugin.disable") {
      const pl = plugins.get(pluginId);
      const removed = pl ? pl.subscriptions.size : 0;
      if (pl) {
        pl.subscriptions.clear();
        pl.enabled = false;
      }
      sendWorkerOk(req.id, { ok: true, pluginId, removed });
      return;
    }

    if (req.method === "plugin.uninstall") {
      const pl = plugins.get(pluginId);
      const removed = pl ? pl.subscriptions.size : 0;
      if (pl) {
        pl.subscriptions.clear();
        pl.enabled = false;
        plugins.delete(pluginId);
      }
      // Keep generationLedger[pluginId] intact (PM 144/149).
      sendWorkerOk(req.id, { ok: true, pluginId, removed, residual: 0 });
      return;
    }

    if (req.method === "plugin.invoke") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          -32_001,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const action = strParam(p, "action");
      const payload = strParam(p, "payload");
      try {
        let output = "";
        if (pl.behavior === "throw") {
          throw new Error(pl.errorMessage);
        } else if (pl.behavior === "slow") {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, pl.delayMs);
          });
          output = `slow:${pluginId}:${action}:${payload}`;
        } else if (pl.behavior === "module" && pl.modulePath !== null) {
          output = await invokePluginModule(pl.modulePath, action, payload);
        } else {
          output = `ok:${pluginId}:${action}:${payload}`;
        }
        // Re-check generation after async execution.
        const current = plugins.get(pluginId);
        if (!current || !current.enabled || current.generation !== gen) {
          sendWorkerErr(
            req.id,
            -32_001,
            "plugin_disabled: generation revoked during invoke",
            { code: "stale_generation", pluginId, generation: gen },
          );
          return;
        }
        sendWorkerOk(req.id, {
          ok: true,
          output,
          generation: gen,
          subscriptions: current.subscriptions.size,
        });
      } catch (error) {
        sendWorkerErr(req.id, -32_000, `plugin_fault: ${errorText(error)}`, {
          code: "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    sendWorkerErr(req.id, -32_601, `method not found: ${req.method}`);
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.id !== "number" ||
      typeof parsed.method !== "string"
    ) {
      return;
    }
    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: parsed.id,
      method: parsed.method,
      params: isRecord(parsed.params) ? parsed.params : {},
    };
    void handleRequest(req);
  });
}

function samePath(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

const isWorkerEntry =
  process.argv.includes("--worker") &&
  process.argv[1] !== undefined &&
  samePath(import.meta.filename, process.argv[1]);

if (isWorkerEntry) {
  runIsolatedPluginWorker();
}
