/*
 * Isolated on-demand JS Plugin Host child process & supervisor (N6 / T13 + N7 S4).
 *
 * Architecture (`docs/blood-server-migration.md` -> 最终运行结构 & Carbon v2 §4.2):
 *   "插件调用 → 独立 JS 插件宿主（按需启动）"
 *   "JS 插件可按需使用独立进程，插件进程退出不能中断其他会话。"
 *
 * Dual-role module (zero static external dependencies, erasable TS syntax so both Vitest
 * and `node --experimental-strip-types` execute it directly):
 *   1. `BloodPluginHost`: lazy supervisor/client communicating via framed NDJSON
 *      JSON-RPC 2.0 over stdin/stdout pipes. Enforces monotonic generation tokens
 *      across disable/uninstall/reinstall (postmortems 144/149/165), 0 residual
 *      subscriptions on uninstall, capability-gated reverse JSON-RPC callbacks
 *      (`host.workspace.read`, `host.reviewSession.runReadOnly`, `host.peer.sendEvent`),
 *      and strict fault/crash isolation (a throwing plugin or SIGKILL of the child
 *      process fails only plugin calls and NEVER interrupts active Blood ACP sessions).
 *   2. `--worker` CLI mode: isolated child process executing real `HostPlugin` modules
 *      (`yuki.generative-ui`, `yuki.code-review`, `yuki.market-watch`, and external
 *      `plugin.json` modules) plus `invoke()` modules behind per-call try/catch
 *      boundaries and fail-closed `-32004 plugin_module_invalid` validation.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const PLUGIN_HOST_MAX_LINE_BYTES = 8_388_608;
export const PLUGIN_HOST_STDERR_CAP_BYTES = 8192;
export const PLUGIN_STALE_GENERATION_CODE = -32_001;
export const PLUGIN_NOT_FOUND_CODE = -32_002;
export const PLUGIN_CAPABILITY_DENIED_CODE = -32_003;
export const PLUGIN_MODULE_INVALID_CODE = -32_004;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const REVERSE_CALL_TIMEOUT_MS = 15_000;
const WORKSPACE_READ_TIMEOUT_MS = 60_000;
const REVIEW_SESSION_TIMEOUT_MS = 120_000;
const REVIEW_SESSION_TIMEOUT_MARGIN_MS = 30_000;

export function buildWorkerSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let hasProxy = false;
  let hasNodeEnvProxy = false;
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value === undefined ||
      key === "YUKI_SUPERVISOR" ||
      key === "YUKI_SUPERVISOR_TOKEN" ||
      key.startsWith("YUKI_SUPERVISOR_")
    ) {
      continue;
    }
    env[key] = value;
    if (key === "NODE_USE_ENV_PROXY") {
      hasNodeEnvProxy = true;
    } else if (
      value.trim() !== "" &&
      (key === "HTTP_PROXY" ||
        key === "HTTPS_PROXY" ||
        key === "http_proxy" ||
        key === "https_proxy")
    ) {
      hasProxy = true;
    }
  }
  if (hasProxy && !hasNodeEnvProxy) {
    env.NODE_USE_ENV_PROXY = "1";
  }
  return env;
}

export type BloodPluginBehavior = "echo" | "throw" | "slow" | "module";

export interface BloodPluginWireOpSummary {
  readonly name: string;
  readonly target: string;
  readonly action: string;
  readonly description: string;
  readonly unordered?: boolean;
}

export interface BloodPluginActionSummary {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string;
  readonly labelKey?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly slots: readonly string[];
  readonly slash?: string;
  readonly slashHint?: string;
  readonly palette?: boolean;
  readonly compact?: boolean;
  readonly scopes?: readonly string[];
}

export interface BloodPluginToolSummary {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface BloodPluginActivationInfo {
  readonly pluginId: string;
  readonly generation: number;
  readonly wireOps: readonly BloodPluginWireOpSummary[];
  readonly actions: readonly BloodPluginActionSummary[];
  readonly tools: readonly BloodPluginToolSummary[];
  readonly toolInstructions?: readonly string[];
  readonly events: readonly string[];
}

export interface BloodPluginSpec {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly behavior: BloodPluginBehavior;
  /** Used when `behavior === "throw"`. */
  readonly errorMessage?: string;
  /** Used when `behavior === "slow"`. */
  readonly delayMs?: number;
  /** Absolute path to an ESM/TS module exporting a `HostPlugin` or `invoke(action, payload)`. */
  readonly modulePath?: string;
  /** Optional host-authoritative manifest metadata (capabilities, allowedWireTargets, etc.). */
  readonly manifest?: Record<string, unknown>;
  /** Isolated host data directory passed into `HostPluginContext.dataDir`. */
  readonly dataDir?: string;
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
      readonly code?: string;
    };

export type BloodPluginRpcCallOutcome =
  | {
      readonly status: "ok";
      readonly result: unknown;
      readonly generation: number;
    }
  | { readonly status: "rejected_stale"; readonly reason: string }
  | {
      readonly status: "faulted";
      readonly pluginId: string;
      readonly error: string;
      readonly crashed: boolean;
      readonly code?: string;
    };

export type BloodPluginHostCallResult =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: number;
      readonly message: string;
      readonly errorCode?: string;
    };

export type BloodPluginHostCallHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<BloodPluginHostCallResult> | BloodPluginHostCallResult;

export interface BloodPluginHostOptions {
  readonly nodePath?: string;
  readonly workerScript?: string;
  readonly cwd?: string;
  readonly callTimeoutMs?: number;
  readonly onWarn?: (line: string) => void;
  readonly onHostCall?: BloodPluginHostCallHandler;
}

type JsonRpcId = number | string;

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: Record<string, unknown>;
}

interface JsonRpcError {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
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
  activationInfo: BloodPluginActivationInfo | null;
  readonly subscriptions: Map<string, BloodPluginSubscription>;
}

interface PendingRpc {
  readonly pluginId: string | null;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: JsonRpcResponse) => void;
  readonly reject: (reason: Error) => void;
}

interface PluginModuleInvalidError extends Error {
  readonly code: "plugin_module_invalid";
}

function createPluginModuleInvalidError(
  message: string,
): PluginModuleInvalidError {
  return Object.assign(new Error(message), {
    name: "PluginModuleInvalidError",
    code: "plugin_module_invalid" as const,
  });
}

function isPluginModuleInvalidError(
  error: unknown,
): error is PluginModuleInvalidError {
  return (
    error instanceof Error &&
    error.name === "PluginModuleInvalidError" &&
    "code" in error &&
    error.code === "plugin_module_invalid"
  );
}

interface HostCallbackError extends Error {
  readonly rpcCode: number;
  readonly errorCode: string;
}

function createHostCallbackError(
  rpcCode: number,
  message: string,
  errorCode: string,
): HostCallbackError {
  return Object.assign(new Error(message), {
    name: "HostCallbackError",
    rpcCode,
    errorCode,
  });
}

function isHostCallbackError(error: unknown): error is HostCallbackError {
  return (
    error instanceof Error &&
    error.name === "HostCallbackError" &&
    "rpcCode" in error &&
    typeof error.rpcCode === "number" &&
    "errorCode" in error &&
    typeof error.errorCode === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  if (
    isRecord(error.problem) &&
    typeof error.problem.code === "string" &&
    error.problem.code !== ""
  ) {
    return error.problem.code;
  }
  if (typeof error.code === "string" && error.code !== "") {
    return error.code;
  }
  if (typeof error.errorCode === "string" && error.errorCode !== "") {
    return error.errorCode;
  }
  return undefined;
}

function unknownArray(value: unknown): readonly unknown[] {
  const out: unknown[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      out.push(item);
    }
  }
  return out;
}

function normalizeToolCallResult(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    return {
      content: [{ type: "text", text: raw }],
      isError: false,
    };
  }
  if (isRecord(raw) && Array.isArray(raw.content)) {
    return {
      content: raw.content,
      isError: raw.isError === true,
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(raw ?? null) }],
    isError: false,
  };
}

function strParam(p: Record<string, unknown>, key: string): string {
  const value = p[key];
  return typeof value === "string" ? value : "";
}

function numParam(p: Record<string, unknown>, key: string): number {
  const value = p[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseWireOpSummaries(raw: unknown): BloodPluginWireOpSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodPluginWireOpSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const target = strParam(item, "target");
    const action = strParam(item, "action");
    if (target === "" || action === "") {
      continue;
    }
    const name = strParam(item, "name") || `${target}.${action}`;
    const description = strParam(item, "description");
    out.push({
      name,
      target,
      action,
      description,
      ...(typeof item.unordered === "boolean"
        ? { unordered: item.unordered }
        : {}),
    });
  }
  return out;
}

function parseActionSummaries(raw: unknown): BloodPluginActionSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodPluginActionSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = strParam(item, "id");
    const pluginId = strParam(item, "pluginId");
    const label = strParam(item, "label");
    if (id === "" || label === "") {
      continue;
    }
    const slots = isStringArray(item.slots) ? [...item.slots] : [];
    out.push({
      id,
      pluginId,
      label,
      ...(typeof item.labelKey === "string" ? { labelKey: item.labelKey } : {}),
      ...(typeof item.description === "string"
        ? { description: item.description }
        : {}),
      ...(typeof item.icon === "string" ? { icon: item.icon } : {}),
      slots,
      ...(typeof item.slash === "string" ? { slash: item.slash } : {}),
      ...(typeof item.slashHint === "string"
        ? { slashHint: item.slashHint }
        : {}),
      ...(typeof item.palette === "boolean" ? { palette: item.palette } : {}),
      ...(typeof item.compact === "boolean" ? { compact: item.compact } : {}),
      ...(isStringArray(item.scopes) ? { scopes: [...item.scopes] } : {}),
    });
  }
  return out;
}

function parseToolSummaries(raw: unknown): BloodPluginToolSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodPluginToolSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const name = strParam(item, "name");
    if (name === "") {
      continue;
    }
    out.push({
      name,
      description: strParam(item, "description"),
      ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
    });
  }
  return out;
}

function parseActivationInfo(
  pluginId: string,
  generation: number,
  result: Record<string, unknown>,
): BloodPluginActivationInfo {
  const toolInstructions = isStringArray(result.toolInstructions)
    ? [...result.toolInstructions]
    : [];
  return {
    pluginId,
    generation,
    wireOps: parseWireOpSummaries(result.wireOps),
    actions: parseActionSummaries(result.actions),
    tools: parseToolSummaries(result.tools),
    ...(toolInstructions.length > 0 ? { toolInstructions } : {}),
    events: isStringArray(result.events) ? [...result.events] : [],
  };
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
  readonly #onHostCall: BloodPluginHostCallHandler | undefined;

  /** Monotonic generation high-water ledger persisted across uninstall/reinstall (PM 144/149). */
  readonly #generationLedger = new Map<string, number>();
  readonly #plugins = new Map<string, SupervisorPluginRecord>();
  readonly #pending = new Map<JsonRpcId, PendingRpc>();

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
    this.#onHostCall = options.onHostCall;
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
      activationInfo: null,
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

  /** Activation metadata (wireOps, actions, tools, events) reported by the worker. */
  activationInfo(pluginId: string): BloodPluginActivationInfo | null {
    const rec = this.#plugins.get(pluginId);
    if (!rec || !rec.enabled) {
      return null;
    }
    return rec.activationInfo;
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
    rec.activationInfo = null;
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
      const info = await this.#syncSinglePluginToWorker(rec, nextGen);
      if (this.#isStopped()) {
        throw new Error("BloodPluginHost is stopped");
      }
      if (!this.#isCurrent(rec, nextGen)) {
        throw new Error(
          "plugin_disabled: generation revoked during activation",
        );
      }
      rec.activationInfo = info;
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
        const code =
          typeof resp.error.data?.code === "string"
            ? resp.error.data.code
            : undefined;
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
          ...(code === undefined ? {} : { code }),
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

  /** Invoke a dynamic `wireOp` registered by a real `HostPlugin` in the isolated worker. */
  async invokeWireOp(
    token: BloodPluginToken,
    target: string,
    action: string,
    args: Record<string, unknown> = {},
    connId?: number,
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
    const outcome = await this.#callPluginMethod(
      token,
      "plugin.invokeWireOp",
      {
        pluginId: token.pluginId,
        generation: token.generation,
        target,
        action,
        args,
        ...(connId === undefined ? {} : { connId }),
      },
      timeoutMs,
    );
    return outcome;
  }

  /** Invoke a declarative UI action registered by a real `HostPlugin` in the isolated worker. */
  async invokeAction(
    token: BloodPluginToken,
    actionId: string,
    context: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
    const outcome = await this.#callPluginMethod(
      token,
      "plugin.invokeAction",
      {
        pluginId: token.pluginId,
        generation: token.generation,
        actionId,
        context,
      },
      timeoutMs,
    );
    return outcome;
  }

  /** Execute a host-intercepted slash command registered by a real `HostPlugin` in the worker. */
  async runSlash(
    token: BloodPluginToken,
    command: string,
    context: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
    const outcome = await this.#callPluginMethod(
      token,
      "plugin.runSlash",
      {
        pluginId: token.pluginId,
        generation: token.generation,
        command,
        context,
      },
      timeoutMs,
    );
    return outcome;
  }

  /** Dispatch a read-only domain event to a subscribed `HostPlugin` in the isolated worker. */
  async dispatchEvent(
    token: BloodPluginToken,
    event: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
    const outcome = await this.#callPluginMethod(
      token,
      "plugin.dispatchEvent",
      {
        pluginId: token.pluginId,
        generation: token.generation,
        event,
      },
      timeoutMs,
    );
    return outcome;
  }

  /** Invoke an MCP session tool registered by a `HostPlugin` in the isolated worker. */
  async callTool(
    token: BloodPluginToken,
    toolName: string,
    args: Record<string, unknown> = {},
    context: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
    const outcome = await this.#callPluginMethod(
      token,
      "plugin.callTool",
      {
        pluginId: token.pluginId,
        generation: token.generation,
        toolName,
        arguments: args,
        context,
      },
      timeoutMs,
    );
    return outcome;
  }

  /** Notify the worker that a client connection dropped so `peer.onDrop` listeners run cleanly. */
  async dropConn(connId: number): Promise<void> {
    if (this.#child === null) {
      return;
    }
    try {
      await this.#sendRpc("plugin.dropConn", { connId }, null, 2000);
    } catch {
      // Worker may already have exited.
    }
  }

  async #callPluginMethod(
    token: BloodPluginToken,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<BloodPluginRpcCallOutcome> {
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
        method,
        params,
        token.pluginId,
        timeoutMs,
      );
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: `plugin_disabled: generation revoked during ${method}`,
        };
      }
      if ("error" in resp) {
        const code =
          typeof resp.error.data?.code === "string"
            ? resp.error.data.code
            : undefined;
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
          ...(code === undefined ? {} : { code }),
        };
      }
      return {
        status: "ok",
        result: resp.result.result,
        generation: token.generation,
      };
    } catch (error) {
      if (!this.verifyToken(token)) {
        return {
          status: "rejected_stale",
          reason: `plugin_disabled: generation revoked during ${method}`,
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
    rec.activationInfo = null;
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
    rec.activationInfo = null;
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
      env: buildWorkerSpawnEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;

    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    const abortOversized = (): void => {
      pendingChunks.length = 0;
      pendingBytes = 0;
      this.#onWarn("plugin host stdout exceeded frame cap; terminating worker");
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#child !== child) {
        return;
      }
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(10, start);
        if (nl === -1) {
          const tail = start === 0 ? chunk : chunk.subarray(start);
          pendingBytes += tail.length;
          // Allow 1 extra byte if the tail ends in '\r' awaiting '\n' in the next chunk.
          const effectiveBytes =
            tail.at(-1) === 13 ? pendingBytes - 1 : pendingBytes;
          if (effectiveBytes > PLUGIN_HOST_MAX_LINE_BYTES) {
            abortOversized();
            return;
          }
          pendingChunks.push(tail);
          return;
        }
        const segLen = nl - start;
        const totalBytes = pendingBytes + segLen;
        let line = "";
        if (pendingChunks.length === 0) {
          const end = segLen > 0 && chunk[nl - 1] === 13 ? nl - 1 : nl;
          if (end - start > PLUGIN_HOST_MAX_LINE_BYTES) {
            abortOversized();
            return;
          }
          line = chunk.toString("utf8", start, end);
        } else {
          if (segLen > 0) {
            pendingChunks.push(chunk.subarray(start, nl));
          }
          const full = Buffer.concat(pendingChunks, totalBytes);
          pendingChunks.length = 0;
          pendingBytes = 0;
          const end = full.at(-1) === 13 ? full.length - 1 : full.length;
          if (end > PLUGIN_HOST_MAX_LINE_BYTES) {
            abortOversized();
            return;
          }
          line = full.toString("utf8", 0, end);
        }
        this.#handleWorkerLine(child, line);
        if (this.#child !== child) {
          return;
        }
        start = nl + 1;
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

  #handleWorkerLine(child: ChildProcessWithoutNullStreams, line: string): void {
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
    if (!isRecord(parsed)) {
      return;
    }
    const id = parsed.id;
    const validId = typeof id === "number" || typeof id === "string";

    // Reverse JSON-RPC request or fire-and-forget notification from isolated worker -> Host supervisor.
    if (typeof parsed.method === "string") {
      const method = parsed.method;
      const params = isRecord(parsed.params) ? parsed.params : {};
      void this.#handleReverseRequest(
        child,
        validId ? id : null,
        method,
        params,
      );
      return;
    }

    if (!validId) {
      return;
    }

    const pending = this.#pending.get(id);
    if (!pending) {
      return;
    }
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
      pending.resolve({
        jsonrpc: "2.0",
        id,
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
      id,
      result: isRecord(parsed.result) ? parsed.result : {},
    });
  }

  async #handleReverseRequest(
    child: ChildProcessWithoutNullStreams,
    id: JsonRpcId | null,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const reply = (frame: JsonRpcResponse): void => {
      if (
        id === null ||
        this.#child !== child ||
        !this.#isWorkerWritable(child)
      ) {
        return;
      }
      child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
    };
    const replyId: JsonRpcId = id ?? 0;

    const pluginId = strParam(params, "pluginId");
    const generation = numParam(params, "generation");
    if (pluginId === "" || !this.verifyToken({ pluginId, generation })) {
      reply({
        jsonrpc: "2.0",
        id: replyId,
        error: {
          code: PLUGIN_STALE_GENERATION_CODE,
          message: "plugin_disabled: stale generation token on host callback",
          data: { code: "stale_generation", pluginId, generation },
        },
      });
      return;
    }

    const rec = this.#plugins.get(pluginId);
    const manifestCaps = isStringArray(rec?.spec.manifest?.capabilities)
      ? new Set(rec.spec.manifest.capabilities)
      : new Set<string>();
    const requiredCap = requiredCapabilityForHostMethod(method);
    if (requiredCap === null) {
      reply({
        jsonrpc: "2.0",
        id: replyId,
        error: {
          code: -32_601,
          message: `unknown host callback method: ${method}`,
          data: { code: "method_not_found", method },
        },
      });
      return;
    }
    if (!manifestCaps.has(requiredCap)) {
      reply({
        jsonrpc: "2.0",
        id: replyId,
        error: {
          code: PLUGIN_CAPABILITY_DENIED_CODE,
          message: `capability_denied: plugin ${pluginId} lacks ${requiredCap}`,
          data: {
            code: "capability_denied",
            pluginId,
            capability: requiredCap,
          },
        },
      });
      return;
    }
    if (method === "host.peer.sendEvent") {
      const target = strParam(params, "target");
      const allowed = isStringArray(rec?.spec.manifest?.allowedWireTargets)
        ? rec.spec.manifest.allowedWireTargets.filter((a) => a.trim() !== "")
        : [];
      if (
        target === "" ||
        !allowed.some((a) => target === a || target.startsWith(`${a}.`))
      ) {
        reply({
          jsonrpc: "2.0",
          id: replyId,
          error: {
            code: PLUGIN_CAPABILITY_DENIED_CODE,
            message: `capability_denied: plugin ${pluginId} cannot emit events for target ${target}`,
            data: { code: "capability_denied", pluginId, target },
          },
        });
        return;
      }
    }

    if (!this.#onHostCall) {
      reply({
        jsonrpc: "2.0",
        id: replyId,
        error: {
          code: PLUGIN_CAPABILITY_DENIED_CODE,
          message: `capability_denied: host callback handler not attached for ${method}`,
          data: { code: "capability_denied", pluginId, method },
        },
      });
      return;
    }

    try {
      const outcome = await Promise.resolve(this.#onHostCall(method, params));
      if (!this.verifyToken({ pluginId, generation })) {
        reply({
          jsonrpc: "2.0",
          id: replyId,
          error: {
            code: PLUGIN_STALE_GENERATION_CODE,
            message: "plugin_disabled: stale generation token on host callback",
            data: { code: "stale_generation", pluginId, generation },
          },
        });
        return;
      }
      if (outcome.ok) {
        reply({ jsonrpc: "2.0", id: replyId, result: outcome.result });
      } else {
        reply({
          jsonrpc: "2.0",
          id: replyId,
          error: {
            code: outcome.code,
            message: outcome.message,
            ...(outcome.errorCode === undefined
              ? {}
              : { data: { code: outcome.errorCode, pluginId } }),
          },
        });
      }
    } catch (error) {
      if (!this.verifyToken({ pluginId, generation })) {
        reply({
          jsonrpc: "2.0",
          id: replyId,
          error: {
            code: PLUGIN_STALE_GENERATION_CODE,
            message: "plugin_disabled: stale generation token on host callback",
            data: { code: "stale_generation", pluginId, generation },
          },
        });
        return;
      }
      reply({
        jsonrpc: "2.0",
        id: replyId,
        error: {
          code: -32_000,
          message: errorText(error),
          data: { code: errorCodeOf(error) ?? "host_callback_error", pluginId },
        },
      });
    }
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
        const info = await this.#syncSinglePluginToWorker(rec, rec.generation);
        if (this.#isCurrent(rec, rec.generation)) {
          rec.activationInfo = info;
        }
      }
    }
  }

  async #syncSinglePluginToWorker(
    rec: SupervisorPluginRecord,
    generation: number,
  ): Promise<BloodPluginActivationInfo | null> {
    if (!this.#isCurrent(rec, generation)) {
      return null;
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
        ...(rec.spec.manifest !== undefined
          ? { manifest: rec.spec.manifest }
          : {}),
        ...(rec.spec.dataDir !== undefined
          ? { dataDir: rec.spec.dataDir }
          : {}),
      },
      rec.spec.pluginId,
    );
    if (!this.#isCurrent(rec, generation)) {
      return null;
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
    const info = parseActivationInfo(
      rec.spec.pluginId,
      generation,
      actResp.result,
    );
    for (const sub of rec.subscriptions.values()) {
      if (!this.#isCurrent(rec, generation)) {
        return info;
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
    return info;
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

function requiredCapabilityForHostMethod(method: string): string | null {
  if (method === "host.workspace.read") {
    return "workspace:read";
  }
  if (method === "host.reviewSession.runReadOnly") {
    return "review:session";
  }
  if (method === "host.peer.sendEvent") {
    return "wire:ops";
  }
  return null;
}

// ============================================================================
// Isolated Child Process Worker (`--worker` mode)
// ============================================================================

/** Zero-dependency `Args` implementation matching `@yuki/host-core/args`. */
interface WorkerArgs {
  string(key: string): string;
  optionalString(key: string): string | undefined;
  legacyString(key: string): string | undefined;
  nullableString(key: string): string | null | undefined;
  optionalBoolean(key: string): boolean | undefined;
  integer(key: string): number;
  optionalInteger(key: string): number | undefined;
  nullableInteger(key: string): number | null | undefined;
  raw(key: string): unknown;
  strings(key: string): string[];
}

function createWorkerArgs(
  target: string,
  action: string,
  raw: unknown,
): WorkerArgs {
  const call = `${target}.${action}`;
  const rawValues = raw ?? {};
  if (!isRecord(rawValues)) {
    throw new Error(`${call} takes an object`);
  }
  const values: Record<string, unknown> = rawValues;

  const readString = (key: string): string | undefined => {
    const value = values[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new TypeError(`${call}: ${key} must be a string`);
    }
    return value;
  };

  const readInteger = (key: string): number | undefined => {
    const value = values[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new TypeError(`${call}: ${key} must be an integer`);
    }
    return value;
  };

  return {
    string(key: string): string {
      const value = readString(key);
      if (value === undefined || value.trim() === "") {
        throw new Error(`${call} needs ${key}`);
      }
      return value;
    },
    optionalString(key: string): string | undefined {
      return readString(key);
    },
    legacyString(key: string): string | undefined {
      return readString(key);
    },
    nullableString(key: string): string | null | undefined {
      return values[key] === null ? null : readString(key);
    },
    optionalBoolean(key: string): boolean | undefined {
      const value = values[key];
      if (value === undefined) {
        return undefined;
      }
      if (typeof value !== "boolean") {
        throw new TypeError(`${call}: ${key} must be true or false`);
      }
      return value;
    },
    integer(key: string): number {
      const value = readInteger(key);
      if (value === undefined) {
        throw new TypeError(`${call} needs ${key}`);
      }
      return value;
    },
    optionalInteger(key: string): number | undefined {
      return readInteger(key);
    },
    nullableInteger(key: string): number | null | undefined {
      return values[key] === null ? null : readInteger(key);
    },
    raw(key: string): unknown {
      return values[key];
    },
    strings(key: string): string[] {
      const value = values[key];
      if (value === undefined) {
        return [];
      }
      if (!isStringArray(value)) {
        throw new TypeError(`${call}: ${key} must be a list of strings`);
      }
      return value;
    },
  };
}

interface WorkerHostPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly capabilities: readonly string[];
  readonly toggleable?: boolean;
  readonly managedBy?: string;
}

interface WorkerHostPluginInstance {
  readonly manifest: WorkerHostPluginManifest;
  activate(ctx: Record<string, unknown>): unknown;
  deactivate?(): unknown;
}

type LoadedPluginModule =
  | { readonly kind: "host_plugin"; readonly plugin: WorkerHostPluginInstance }
  | {
      readonly kind: "invoke";
      readonly invoke: (action: string, payload: string) => unknown;
    };

interface WorkerWireOpEntry {
  readonly summary: BloodPluginWireOpSummary;
  readonly handler: (args: WorkerArgs, peer: unknown) => unknown;
}

interface WorkerActionEntry {
  readonly summary: BloodPluginActionSummary;
  readonly run: (context: Record<string, unknown>) => unknown;
}

interface WorkerToolEntry {
  readonly summary: BloodPluginToolSummary;
  readonly handler: (
    input: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => unknown;
}

interface WorkerActiveHostPlugin {
  readonly plugin: WorkerHostPluginInstance;
  readonly controller: AbortController;
  readonly disposers: Set<() => void>;
  readonly wireOps: Map<string, WorkerWireOpEntry>;
  readonly actions: Map<string, WorkerActionEntry>;
  readonly slashToAction: Map<string, string>;
  readonly tools: Map<string, WorkerToolEntry>;
  readonly toolProviders: Map<
    string,
    (context: Record<string, unknown>) => readonly unknown[]
  >;
  readonly toolInstructions: string[];
  readonly promptNoteProviders: Set<
    (scope: Record<string, unknown>, query: string) => unknown
  >;
  readonly eventListeners: Set<(event: Record<string, unknown>) => void>;
  readonly peerDropListeners: Map<number, Set<() => void>>;
}

interface WorkerPluginState {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly behavior: BloodPluginBehavior;
  readonly errorMessage: string;
  readonly delayMs: number;
  readonly modulePath: string | null;
  readonly manifest: Record<string, unknown> | null;
  readonly dataDir: string;
  enabled: boolean;
  generation: number;
  loadedModule: LoadedPluginModule | null;
  activeHostPlugin: WorkerActiveHostPlugin | null;
  readonly subscriptions: Map<string, BloodPluginSubscription>;
}

let tsxRegistered = false;

async function ensureTsxLoaderForTs(modulePath: string): Promise<void> {
  if (
    tsxRegistered ||
    (!modulePath.endsWith(".ts") && !modulePath.endsWith(".mts"))
  ) {
    return;
  }
  const candidates = [
    join(import.meta.dirname, "../../node_modules/tsx/dist/esm/api/index.mjs"),
    join(
      import.meta.dirname,
      "../../../node_modules/tsx/dist/esm/api/index.mjs",
    ),
    join(
      import.meta.dirname,
      "../../../../node_modules/tsx/dist/esm/api/index.mjs",
    ),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    try {
      const api: unknown = await import(pathToFileURL(candidate).href);
      if (isRecord(api) && typeof api.register === "function") {
        Reflect.apply(api.register, api, []);
        tsxRegistered = true;
        return;
      }
    } catch {
      // Try next candidate or let dynamic import surface the error.
    }
  }
}

function isHostPluginObject(value: unknown): value is WorkerHostPluginInstance {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.activate !== "function") {
    return false;
  }
  const manifest = value.manifest;
  if (!isRecord(manifest)) {
    return false;
  }
  return (
    typeof manifest.id === "string" &&
    manifest.id !== "" &&
    typeof manifest.name === "string" &&
    typeof manifest.version === "string" &&
    isStringArray(manifest.capabilities)
  );
}

function tryInstantiateHostPlugin(
  ctor: unknown,
): WorkerHostPluginInstance | null {
  if (typeof ctor !== "function") {
    return null;
  }
  try {
    const inst: unknown = Reflect.construct(ctor, []);
    return isHostPluginObject(inst) ? inst : null;
  } catch {
    return null;
  }
}

async function loadPluginModule(
  modulePath: string,
  expectedPluginId: string,
): Promise<LoadedPluginModule> {
  if (modulePath.trim() === "") {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: missing modulePath for ${expectedPluginId}`,
    );
  }
  let stat: ReturnType<typeof statSync> | null = null;
  try {
    stat = statSync(modulePath);
  } catch (error) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: cannot stat ${modulePath}: ${errorText(error)}`,
    );
  }
  if (!stat.isFile()) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: modulePath is not a regular file: ${modulePath}`,
    );
  }

  await ensureTsxLoaderForTs(modulePath);

  let mod: unknown = null;
  try {
    mod = await import(pathToFileURL(modulePath).href);
  } catch (error) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: failed to import ${modulePath}: ${errorText(error)}`,
    );
  }
  if (!isRecord(mod)) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: module namespace is not an object: ${modulePath}`,
    );
  }

  // 1. Check default export (HostPlugin object or constructor).
  if (isHostPluginObject(mod.default)) {
    if (mod.default.manifest.id !== expectedPluginId) {
      throw createPluginModuleInvalidError(
        `plugin_module_invalid: manifest id "${mod.default.manifest.id}" does not match "${expectedPluginId}"`,
      );
    }
    return { kind: "host_plugin", plugin: mod.default };
  }
  const fromDefaultCtor = tryInstantiateHostPlugin(mod.default);
  if (fromDefaultCtor !== null) {
    if (fromDefaultCtor.manifest.id !== expectedPluginId) {
      throw createPluginModuleInvalidError(
        `plugin_module_invalid: manifest id "${fromDefaultCtor.manifest.id}" does not match "${expectedPluginId}"`,
      );
    }
    return { kind: "host_plugin", plugin: fromDefaultCtor };
  }

  // 2. Check named HostPlugin object exports (e.g. `marketWatchPlugin`).
  let fallbackPlugin: WorkerHostPluginInstance | null = null;
  for (const value of Object.values(mod)) {
    if (isHostPluginObject(value)) {
      if (value.manifest.id === expectedPluginId) {
        return { kind: "host_plugin", plugin: value };
      }
      fallbackPlugin ??= value;
    }
  }

  // 3. Check named HostPlugin class exports (e.g. `GenerativeUiPlugin`, `CodeReviewPlugin`).
  for (const [exportName, value] of Object.entries(mod)) {
    if (typeof value !== "function" || !exportName.endsWith("Plugin")) {
      continue;
    }
    const inst = tryInstantiateHostPlugin(value);
    if (inst !== null) {
      if (inst.manifest.id === expectedPluginId) {
        return { kind: "host_plugin", plugin: inst };
      }
      fallbackPlugin ??= inst;
    }
  }

  if (fallbackPlugin !== null) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: manifest id "${fallbackPlugin.manifest.id}" does not match "${expectedPluginId}"`,
    );
  }

  // 4. Fallback to simple `export function invoke(action, payload)` module contract.
  if (typeof mod.invoke === "function") {
    const fn = mod.invoke;
    return {
      kind: "invoke",
      invoke: (action: string, payload: string): unknown =>
        Reflect.apply(fn, mod, [action, payload]),
    };
  }

  throw createPluginModuleInvalidError(
    `plugin_module_invalid: module exports neither HostPlugin nor invoke(): ${modulePath}`,
  );
}

function sendWorkerFrame(frame: JsonRpcResponse | JsonRpcRequest): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendWorkerNotification(
  method: string,
  params: Record<string, unknown>,
): void {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
  );
}

function sendWorkerOk(id: JsonRpcId, result: Record<string, unknown>): void {
  sendWorkerFrame({ jsonrpc: "2.0", id, result });
}

function sendWorkerErr(
  id: JsonRpcId,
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

async function closeActiveHostPlugin(
  active: WorkerActiveHostPlugin | null,
): Promise<void> {
  if (active === null) {
    return;
  }
  active.controller.abort();
  for (const disposer of [...active.disposers].toReversed()) {
    try {
      disposer();
    } catch {
      // Best-effort cleanup on deactivate/disable.
    }
  }
  active.disposers.clear();
  active.wireOps.clear();
  active.actions.clear();
  active.slashToAction.clear();
  active.tools.clear();
  active.toolProviders.clear();
  active.toolInstructions.length = 0;
  active.promptNoteProviders.clear();
  active.eventListeners.clear();
  active.peerDropListeners.clear();
  try {
    await active.plugin.deactivate?.();
  } catch {
    // Isolate deactivate errors during teardown.
  }
}

async function invokeModulePlugin(
  pl: WorkerPluginState,
  action: string,
  payload: string,
): Promise<string> {
  if (pl.modulePath === null) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: missing modulePath for ${pl.pluginId}`,
    );
  }
  const loaded =
    pl.loadedModule ?? (await loadPluginModule(pl.modulePath, pl.pluginId));
  pl.loadedModule = loaded;
  if (loaded.kind === "invoke") {
    const rawResult: unknown = await Promise.resolve(
      loaded.invoke(action, payload),
    );
    return typeof rawResult === "string" ? rawResult : String(rawResult);
  }
  const actEntry = pl.activeHostPlugin?.actions.get(action);
  if (!actEntry) {
    throw createPluginModuleInvalidError(
      `plugin_module_invalid: HostPlugin ${pl.pluginId} does not support raw invoke("${action}")`,
    );
  }
  let contextObj: Record<string, unknown> = {};
  if (payload !== "") {
    try {
      const parsedPayload: unknown = JSON.parse(payload);
      contextObj = isRecord(parsedPayload) ? parsedPayload : { args: payload };
    } catch {
      contextObj = { args: payload };
    }
  }
  const res = await Promise.resolve(actEntry.run(contextObj));
  return JSON.stringify(res);
}

function isWorkerLifecycleMethod(method: string): boolean {
  return (
    method === "plugin.register" ||
    method === "plugin.activate" ||
    method === "plugin.subscribe" ||
    method === "plugin.disable" ||
    method === "plugin.uninstall" ||
    method === "host.shutdown"
  );
}

function resolveFreshToolHandler(
  provider:
    | ((context: Record<string, unknown>) => readonly unknown[])
    | undefined,
  toolName: string,
  sessionCtx: Record<string, unknown>,
  fallback: (
    input: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => unknown,
): (
  input: Record<string, unknown>,
  context: Record<string, unknown>,
) => unknown {
  if (provider === undefined) {
    return fallback;
  }
  const freshTools = provider(sessionCtx);
  if (!Array.isArray(freshTools)) {
    return fallback;
  }
  for (const candidate of freshTools) {
    if (
      isRecord(candidate) &&
      strParam(candidate, "name") === toolName &&
      typeof candidate.handler === "function"
    ) {
      const fn = candidate.handler;
      return (
        input: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ): unknown => Reflect.apply(fn, candidate, [input, ctx]);
    }
  }
  return fallback;
}

async function collectPluginPromptNotes(
  pluginId: string,
  active: WorkerActiveHostPlugin | null,
  scope: Record<string, unknown>,
  query: string,
): Promise<string[]> {
  const notes: string[] = [];
  if (!active) {
    return notes;
  }
  for (const provider of active.promptNoteProviders) {
    if (active.controller.signal.aborted) {
      break;
    }
    try {
      const rawNote = await Promise.resolve(provider(scope, query));
      if (typeof rawNote === "string" && rawNote.trim() !== "") {
        notes.push(rawNote.trim());
      }
    } catch (error) {
      process.stderr.write(
        `[plugin:${pluginId}] prompt note provider failed: ${errorText(error)}\n`,
      );
    }
  }
  return notes;
}

function runIsolatedPluginWorker(): void {
  const plugins = new Map<string, WorkerPluginState>();
  const generationLedger = new Map<string, number>();
  const reversePending = new Map<
    string,
    {
      readonly timer: ReturnType<typeof setTimeout>;
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  let nextReverseId = 1;

  async function callHostReverse(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = REVERSE_CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted === true) {
      throw createHostCallbackError(
        PLUGIN_STALE_GENERATION_CODE,
        "plugin_disabled: activation aborted",
        "stale_generation",
      );
    }
    const id = `cb-${String(nextReverseId++)}`;
    const result = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        const cleanup = (): void => {
          reversePending.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          cleanup();
          reject(
            createHostCallbackError(
              PLUGIN_STALE_GENERATION_CODE,
              "plugin_disabled: activation aborted",
              "stale_generation",
            ),
          );
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            createHostCallbackError(
              -32_000,
              `host callback timeout (${method})`,
              "host_callback_timeout",
            ),
          );
        }, timeoutMs);
        reversePending.set(id, {
          timer,
          resolve: (value) => {
            cleanup();
            resolve(value);
          },
          reject: (err) => {
            cleanup();
            reject(err);
          },
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        sendWorkerFrame({ jsonrpc: "2.0", id, method, params });
      },
    );
    return result;
  }

  function createWorkspaceProxy(
    pluginId: string,
    generation: number,
    signal: AbortSignal,
  ): Record<string, unknown> {
    const hostRead = async (
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const response = await callHostReverse(
        "host.workspace.read",
        { pluginId, generation, method, params },
        signal,
        WORKSPACE_READ_TIMEOUT_MS,
      );
      return response;
    };

    return {
      resolveTaskId(
        input: Record<string, unknown>,
      ): string | undefined | Promise<string | undefined> {
        const tid = strParam(input, "taskId").trim();
        if (tid !== "") {
          return tid;
        }
        const cid = strParam(input, "conversationId").trim();
        if (cid === "") {
          return undefined;
        }
        return hostRead("resolveTaskId", { conversationId: cid }).then(
          (res) => {
            const resolved = strParam(res, "taskId").trim();
            return resolved !== "" ? resolved : undefined;
          },
        );
      },
      async listTasks(): Promise<readonly unknown[]> {
        const res = await hostRead("listTasks", {});
        return unknownArray(res.tasks);
      },
      async getTask(taskId: string): Promise<unknown> {
        if (typeof taskId !== "string" || taskId.trim() === "") {
          return undefined;
        }
        try {
          const res = await hostRead("getTask", { taskId: taskId.trim() });
          if (isRecord(res.task)) {
            return res.task;
          }
          if (res.task === null) {
            return undefined;
          }
          return isRecord(res.snapshot) ? res.snapshot : undefined;
        } catch (error) {
          if (
            isHostCallbackError(error) &&
            error.errorCode === "unknown_task"
          ) {
            return undefined;
          }
          throw error;
        }
      },
      async listWorkspaces(): Promise<readonly unknown[]> {
        const res = await hostRead("listWorkspaces", {});
        return unknownArray(res.workspaces);
      },
      async readPullRequestDiff(
        taskId: string,
        url: string,
        directoryId?: string,
      ): Promise<unknown> {
        const res = await hostRead("readPullRequestDiff", {
          taskId,
          url,
          ...(directoryId === undefined ? {} : { directoryId }),
        });
        return res.diff ?? res;
      },
      async readSnapshot(
        input: Record<string, unknown>,
      ): Promise<Record<string, unknown>> {
        const res = await hostRead("readSnapshot", input);
        const snap = isRecord(res.snapshot) ? res.snapshot : res;
        const taskId = strParam(snap, "taskId") || strParam(input, "taskId");
        const directoryId =
          strParam(snap, "directoryId") || strParam(input, "directoryId");
        let committedSnapshot: string | undefined = undefined;
        if (typeof snap.committedSnapshot === "string") {
          committedSnapshot = snap.committedSnapshot;
        } else if (typeof input.committed === "string") {
          committedSnapshot = input.committed;
        }
        return {
          ...snap,
          async readDiff(path: string, from?: string | null): Promise<unknown> {
            const diffRes = await hostRead("readDiff", {
              taskId,
              directoryId,
              path,
              ...(from === undefined ? {} : { from }),
              ...(committedSnapshot === undefined
                ? {}
                : { committed: committedSnapshot }),
            });
            return diffRes.diff ?? diffRes;
          },
          async readDiffs(changes: readonly unknown[]): Promise<unknown> {
            const diffsRes = await hostRead("readDiffs", {
              taskId,
              directoryId,
              changes,
              ...(committedSnapshot === undefined
                ? {}
                : { committed: committedSnapshot }),
            });
            return Array.isArray(diffsRes.diffs) ? diffsRes.diffs : [];
          },
          async readProjectDocs(): Promise<unknown> {
            const docsRes = await hostRead("readProjectDocs", {
              taskId,
              directoryId,
            });
            return Array.isArray(docsRes.docs) ? docsRes.docs : [];
          },
        };
      },
    };
  }

  function createReviewSessionProxy(
    pluginId: string,
    generation: number,
    signal: AbortSignal,
  ): Record<string, unknown> {
    return {
      async runReadOnly(input: Record<string, unknown>): Promise<unknown> {
        const payload: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(input)) {
          if (k !== "signal") {
            payload[k] = v;
          }
        }
        const requestedTimeout =
          typeof payload.timeoutMs === "number" &&
          Number.isFinite(payload.timeoutMs) &&
          payload.timeoutMs > 0
            ? Math.trunc(payload.timeoutMs)
            : REVIEW_SESSION_TIMEOUT_MS;
        const reverseTimeoutMs = Math.max(
          REVIEW_SESSION_TIMEOUT_MS + REVIEW_SESSION_TIMEOUT_MARGIN_MS,
          requestedTimeout + REVIEW_SESSION_TIMEOUT_MARGIN_MS,
        );
        try {
          const res = await callHostReverse(
            "host.reviewSession.runReadOnly",
            { pluginId, generation, input: payload },
            signal,
            reverseTimeoutMs,
          );
          return isRecord(res.review) ? res.review : res;
        } catch (error) {
          if (
            signal.aborted ||
            (isHostCallbackError(error) &&
              (error.errorCode === "stale_generation" ||
                error.errorCode === "capability_denied"))
          ) {
            throw error;
          }
          // Match legacy `services.ts`: return unavailable review so callers fall back to static analysis.
          return {
            available: false,
            reviewerLabel: "Static analyzer",
            reviewerModel: null,
            reason: errorText(error),
          };
        }
      },
    };
  }

  async function activateHostPlugin(
    pl: WorkerPluginState,
    plugin: WorkerHostPluginInstance,
    generation: number,
  ): Promise<WorkerActiveHostPlugin> {
    const controller = new AbortController();
    const disposers = new Set<() => void>();
    const wireOps = new Map<string, WorkerWireOpEntry>();
    const actions = new Map<string, WorkerActionEntry>();
    const slashToAction = new Map<string, string>();
    const tools = new Map<string, WorkerToolEntry>();
    const toolProviders = new Map<
      string,
      (context: Record<string, unknown>) => readonly unknown[]
    >();
    const toolInstructions: string[] = [];
    const promptNoteProviders = new Set<
      (scope: Record<string, unknown>, query: string) => unknown
    >();
    const eventListeners = new Set<(event: Record<string, unknown>) => void>();
    const peerDropListeners = new Map<number, Set<() => void>>();

    const pluginCaps = new Set<string>(plugin.manifest.capabilities);
    const hostManifestCaps = isStringArray(pl.manifest?.capabilities)
      ? new Set<string>(pl.manifest.capabilities)
      : null;
    const effectiveCaps = new Set<string>();
    for (const cap of pluginCaps) {
      if (hostManifestCaps === null || hostManifestCaps.has(cap)) {
        effectiveCaps.add(cap);
      }
    }

    const requireActive = (): void => {
      if (controller.signal.aborted) {
        throw createHostCallbackError(
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: activation is inactive",
          "stale_generation",
        );
      }
    };

    const requireCapability = (cap: string): void => {
      requireActive();
      if (!effectiveCaps.has(cap)) {
        throw createHostCallbackError(
          PLUGIN_CAPABILITY_DENIED_CODE,
          `capability_denied: plugin ${pl.pluginId} lacks ${cap}`,
          "capability_denied",
        );
      }
    };

    const track = (release: () => void): (() => void) => {
      const once = (): void => {
        if (disposers.delete(once)) {
          release();
        }
      };
      disposers.add(once);
      if (controller.signal.aborted) {
        once();
      }
      return once;
    };

    const workspaceProxy = createWorkspaceProxy(
      pl.pluginId,
      generation,
      controller.signal,
    );
    const reviewSessionProxy = createReviewSessionProxy(
      pl.pluginId,
      generation,
      controller.signal,
    );

    const ctx: Record<string, unknown> = {
      dataDir: pl.dataDir,
      signal: controller.signal,
      hasCapability: (cap: string): boolean => effectiveCaps.has(cap),
      track,
      registerSessionTools: (
        provider: (context: Record<string, unknown>) => readonly unknown[],
        options?: Record<string, unknown>,
      ): (() => void) => {
        requireCapability("mcp:tools");
        const addedNames: string[] = [];
        const instruction =
          isRecord(options) &&
          typeof options.instructions === "string" &&
          options.instructions.trim() !== ""
            ? options.instructions.trim()
            : undefined;
        try {
          const supplied = provider({
            agentId: "introspect",
            conversationId: null,
          });
          if (Array.isArray(supplied)) {
            for (const item of supplied) {
              if (!isRecord(item)) {
                continue;
              }
              const name = strParam(item, "name");
              const rawHandler = item.handler;
              if (name === "" || tools.has(name)) {
                continue;
              }
              const inputSchema: Record<string, unknown> = isRecord(
                item.inputSchema,
              )
                ? item.inputSchema
                : { type: "object", properties: {} };
              const summary: BloodPluginToolSummary = {
                name,
                description: strParam(item, "description"),
                inputSchema,
              };
              const handler = (
                input: Record<string, unknown>,
                callContext: Record<string, unknown>,
              ): unknown => {
                if (typeof rawHandler !== "function") {
                  throw new TypeError(`Plugin tool "${name}" has no handler.`);
                }
                return Reflect.apply(rawHandler, item, [input, callContext]);
              };
              tools.set(name, { summary, handler });
              toolProviders.set(name, provider);
              addedNames.push(name);
            }
          }
          if (
            addedNames.length > 0 &&
            instruction !== undefined &&
            !toolInstructions.includes(instruction)
          ) {
            toolInstructions.push(instruction);
          }
        } catch {
          // Introspection must not break plugin activation.
        }
        return track(() => {
          for (const name of addedNames) {
            tools.delete(name);
            toolProviders.delete(name);
          }
          if (instruction !== undefined) {
            const idx = toolInstructions.indexOf(instruction);
            if (idx !== -1) {
              toolInstructions.splice(idx, 1);
            }
          }
        });
      },
      registerPromptNote: (
        provider?: (scope: Record<string, unknown>, query: string) => unknown,
      ): (() => void) => {
        requireCapability("prompt:note");
        if (typeof provider !== "function") {
          return track(() => {});
        }
        promptNoteProviders.add(provider);
        return track(() => {
          promptNoteProviders.delete(provider);
        });
      },
      registerWireOp: (
        target: string,
        action: string,
        handler: (args: WorkerArgs, peer: unknown) => unknown,
        meta?: Record<string, unknown>,
      ): (() => void) => {
        requireCapability("wire:ops");
        const key = `${target}.${action}`;
        const summary: BloodPluginWireOpSummary = {
          name: key,
          target,
          action,
          description:
            isRecord(meta) && typeof meta.description === "string"
              ? meta.description
              : "",
          ...(isRecord(meta) && typeof meta.unordered === "boolean"
            ? { unordered: meta.unordered }
            : {}),
        };
        wireOps.set(key, { summary, handler });
        return track(() => {
          wireOps.delete(key);
        });
      },
      registerAction: (reg: Record<string, unknown>): (() => void) => {
        requireCapability("ui:actions");
        const id = strParam(reg, "id");
        const label = strParam(reg, "label");
        const run = reg.run;
        if (id === "" || label === "" || typeof run !== "function") {
          throw new Error("registerAction requires id, label, and run()");
        }
        const rawSlash = strParam(reg, "slash")
          .trim()
          .replace(/^\/+/u, "")
          .toLowerCase();
        const summary: BloodPluginActionSummary = {
          id,
          pluginId: pl.pluginId,
          label,
          ...(typeof reg.labelKey === "string"
            ? { labelKey: reg.labelKey }
            : {}),
          ...(typeof reg.description === "string"
            ? { description: reg.description }
            : {}),
          ...(typeof reg.icon === "string" ? { icon: reg.icon } : {}),
          slots: isStringArray(reg.slots) ? [...reg.slots] : [],
          ...(rawSlash === "" ? {} : { slash: rawSlash }),
          ...(typeof reg.slashHint === "string"
            ? { slashHint: reg.slashHint }
            : {}),
          ...(typeof reg.palette === "boolean" ? { palette: reg.palette } : {}),
          ...(typeof reg.compact === "boolean" ? { compact: reg.compact } : {}),
          ...(isStringArray(reg.scopes) ? { scopes: [...reg.scopes] } : {}),
        };
        actions.set(id, {
          summary,
          run: (context: Record<string, unknown>): unknown =>
            Reflect.apply(run, reg, [context]),
        });
        if (rawSlash !== "") {
          slashToAction.set(rawSlash, id);
        }
        return track(() => {
          actions.delete(id);
          if (rawSlash !== "" && slashToAction.get(rawSlash) === id) {
            slashToAction.delete(rawSlash);
          }
        });
      },
      onDomainEvent: (
        listener: (event: Record<string, unknown>) => void,
      ): (() => void) => {
        requireCapability("events:read");
        eventListeners.add(listener);
        return track(() => {
          eventListeners.delete(listener);
        });
      },
      readWorkspace: (): Record<string, unknown> => {
        requireCapability("workspace:read");
        return workspaceProxy;
      },
      reviewSession: (): Record<string, unknown> => {
        requireCapability("review:session");
        return reviewSessionProxy;
      },
      warn: (line: string): void => {
        process.stderr.write(`[plugin:${pl.pluginId}] ${line}\n`);
      },
    };

    const active: WorkerActiveHostPlugin = {
      plugin,
      controller,
      disposers,
      wireOps,
      actions,
      slashToAction,
      tools,
      toolProviders,
      toolInstructions,
      promptNoteProviders,
      eventListeners,
      peerDropListeners,
    };

    try {
      await Promise.resolve(plugin.activate(ctx));
      return active;
    } catch (error) {
      await closeActiveHostPlugin(active);
      throw error;
    }
  }

  function makePeerForConn(
    pl: WorkerPluginState,
    active: WorkerActiveHostPlugin,
    generation: number,
    target: string,
    connId: number | undefined,
  ): Record<string, unknown> | undefined {
    if (connId === undefined) {
      return undefined;
    }
    return {
      id: connId,
      emit(name: string, data: unknown): void {
        if (active.controller.signal.aborted) {
          return;
        }
        sendWorkerNotification("host.peer.sendEvent", {
          pluginId: pl.pluginId,
          generation,
          connId,
          target,
          name,
          data,
        });
      },
      onDrop(listener: () => void): () => void {
        if (active.controller.signal.aborted) {
          return () => {};
        }
        let set = active.peerDropListeners.get(connId);
        if (!set) {
          set = new Set();
          active.peerDropListeners.set(connId, set);
        }
        set.add(listener);
        return () => {
          set.delete(listener);
          if (set.size === 0) {
            active.peerDropListeners.delete(connId);
          }
        };
      },
    };
  }

  async function handleRequest(req: JsonRpcRequest): Promise<void> {
    const p = req.params;
    const pluginId = strParam(p, "pluginId");

    if (req.method === "host.shutdown") {
      for (const pl of plugins.values()) {
        const active = pl.activeHostPlugin;
        pl.activeHostPlugin = null;
        await closeActiveHostPlugin(active);
      }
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

    if (req.method === "plugin.dropConn") {
      const connId = numParam(p, "connId");
      let dropped = 0;
      for (const pl of plugins.values()) {
        const active = pl.activeHostPlugin;
        if (!active) {
          continue;
        }
        const listeners = active.peerDropListeners.get(connId);
        if (!listeners) {
          continue;
        }
        active.peerDropListeners.delete(connId);
        for (const fn of listeners) {
          dropped += 1;
          try {
            fn();
          } catch {
            // isolate drop listener faults
          }
        }
      }
      sendWorkerOk(req.id, { ok: true, connId, dropped });
      return;
    }

    if (req.method === "plugin.register") {
      if (pluginId === "") {
        sendWorkerErr(req.id, -32_602, "pluginId must be non-empty");
        return;
      }
      const rawBehavior = strParam(p, "behavior");
      let behavior: BloodPluginBehavior = "module";
      if (rawBehavior === "" || rawBehavior === "module") {
        behavior = "module";
      } else if (
        rawBehavior === "echo" ||
        rawBehavior === "throw" ||
        rawBehavior === "slow"
      ) {
        behavior = rawBehavior;
      } else {
        sendWorkerErr(
          req.id,
          -32_602,
          `invalid plugin behavior: ${rawBehavior}`,
          { code: "invalid_behavior", pluginId },
        );
        return;
      }
      const priorGen = generationLedger.get(pluginId) ?? 0;
      const existing = plugins.get(pluginId);
      const modulePath =
        typeof p.modulePath === "string" && p.modulePath.trim() !== ""
          ? p.modulePath.trim()
          : null;
      const manifest = isRecord(p.manifest) ? p.manifest : null;
      const dataDir =
        typeof p.dataDir === "string" && p.dataDir.trim() !== ""
          ? p.dataDir.trim()
          : process.cwd();
      plugins.set(pluginId, {
        pluginId,
        name: strParam(p, "name") || pluginId,
        version: strParam(p, "version") || "1.0.0",
        behavior,
        errorMessage: strParam(p, "errorMessage") || "plugin threw error",
        delayMs: numParam(p, "delayMs") || 250,
        modulePath,
        manifest,
        dataDir,
        enabled: existing?.enabled ?? false,
        generation: existing?.generation ?? priorGen,
        loadedModule: null,
        activeHostPlugin: existing?.activeHostPlugin ?? null,
        subscriptions:
          existing?.subscriptions ?? new Map<string, BloodPluginSubscription>(),
      });
      sendWorkerOk(req.id, { ok: true, pluginId });
      return;
    }

    if (req.method === "plugin.activate") {
      const pl = plugins.get(pluginId);
      if (!pl) {
        sendWorkerErr(
          req.id,
          PLUGIN_NOT_FOUND_CODE,
          `plugin_not_found: ${pluginId}`,
        );
        return;
      }
      const requestedGen = numParam(p, "generation");
      const floor = Math.max(
        pl.generation,
        generationLedger.get(pluginId) ?? 0,
      );
      if (requestedGen > 0 && requestedGen <= floor) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: requestedGen },
        );
        return;
      }
      const nextGen = requestedGen > 0 ? requestedGen : floor + 1;

      // Close any previous activation before starting the new generation.
      const prevActive = pl.activeHostPlugin;
      pl.activeHostPlugin = null;
      await closeActiveHostPlugin(prevActive);
      pl.subscriptions.clear();

      if (pl.behavior === "module") {
        if (pl.modulePath === null) {
          pl.enabled = false;
          sendWorkerErr(
            req.id,
            PLUGIN_MODULE_INVALID_CODE,
            `plugin_module_invalid: missing modulePath for ${pluginId}`,
            { code: "plugin_module_invalid", pluginId },
          );
          return;
        }
        try {
          const loaded = await loadPluginModule(pl.modulePath, pluginId);
          pl.loadedModule = loaded;
          let active: WorkerActiveHostPlugin | null = null;
          if (loaded.kind === "host_plugin") {
            active = await activateHostPlugin(pl, loaded.plugin, nextGen);
          }
          generationLedger.set(pluginId, nextGen);
          pl.generation = nextGen;
          pl.enabled = true;
          pl.activeHostPlugin = active;
          const wireOps = active
            ? [...active.wireOps.values()].map((entry) => entry.summary)
            : [];
          const actions = active
            ? [...active.actions.values()].map((entry) => entry.summary)
            : [];
          const tools = active
            ? [...active.tools.values()].map((entry) => entry.summary)
            : [];
          const toolInstructions = active ? [...active.toolInstructions] : [];
          const events =
            active && active.eventListeners.size > 0 ? ["domain:event"] : [];
          sendWorkerOk(req.id, {
            ok: true,
            pluginId,
            generation: nextGen,
            wireOps,
            actions,
            tools,
            toolInstructions,
            events,
          });
          return;
        } catch (error) {
          pl.enabled = false;
          pl.activeHostPlugin = null;
          if (isPluginModuleInvalidError(error)) {
            sendWorkerErr(req.id, PLUGIN_MODULE_INVALID_CODE, error.message, {
              code: "plugin_module_invalid",
              pluginId,
            });
            return;
          }
          if (isHostCallbackError(error)) {
            sendWorkerErr(req.id, error.rpcCode, error.message, {
              code: error.errorCode,
              pluginId,
            });
            return;
          }
          sendWorkerErr(
            req.id,
            -32_000,
            `plugin_activate_failed: ${errorText(error)}`,
            {
              code: errorCodeOf(error) ?? "plugin_fault",
              pluginId,
            },
          );
          return;
        }
      }

      generationLedger.set(pluginId, nextGen);
      pl.generation = nextGen;
      pl.enabled = true;
      sendWorkerOk(req.id, {
        ok: true,
        pluginId,
        generation: nextGen,
        wireOps: [],
        actions: [],
        tools: [],
        events: [],
      });
      return;
    }

    if (req.method === "plugin.subscribe") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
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
        const active = pl.activeHostPlugin;
        pl.activeHostPlugin = null;
        await closeActiveHostPlugin(active);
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
        const active = pl.activeHostPlugin;
        pl.activeHostPlugin = null;
        await closeActiveHostPlugin(active);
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
          PLUGIN_STALE_GENERATION_CODE,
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
        } else if (pl.behavior === "echo") {
          // Explicit test-only echo fixture; NEVER reachable as a fallback for `behavior === "module"`.
          output = `ok:${pluginId}:${action}:${payload}`;
        } else {
          output = await invokeModulePlugin(pl, action, payload);
        }
        // Re-check generation after async execution.
        const current = plugins.get(pluginId);
        if (!current || !current.enabled || current.generation !== gen) {
          sendWorkerErr(
            req.id,
            PLUGIN_STALE_GENERATION_CODE,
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
        if (isPluginModuleInvalidError(error)) {
          sendWorkerErr(req.id, PLUGIN_MODULE_INVALID_CODE, error.message, {
            code: "plugin_module_invalid",
            pluginId,
            generation: gen,
          });
          return;
        }
        if (isHostCallbackError(error)) {
          sendWorkerErr(req.id, error.rpcCode, error.message, {
            code: error.errorCode,
            pluginId,
            generation: gen,
          });
          return;
        }
        sendWorkerErr(req.id, -32_000, `plugin_fault: ${errorText(error)}`, {
          code: errorCodeOf(error) ?? "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    if (req.method === "plugin.invokeWireOp") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      if (!active) {
        sendWorkerErr(
          req.id,
          PLUGIN_MODULE_INVALID_CODE,
          `plugin_module_invalid: ${pluginId} is not an active HostPlugin`,
          { code: "plugin_module_invalid", pluginId, generation: gen },
        );
        return;
      }
      const target = strParam(p, "target");
      const action = strParam(p, "action");
      const key = `${target}.${action}`;
      const entry = active.wireOps.get(key);
      if (!entry) {
        sendWorkerErr(req.id, -32_601, `unknown plugin wireOp: ${key}`, {
          code: "unknown_op",
          pluginId,
          target,
          action,
        });
        return;
      }
      const connId =
        typeof p.connId === "number" && Number.isFinite(p.connId)
          ? p.connId
          : undefined;
      try {
        const args = createWorkerArgs(target, action, p.args);
        const peer = makePeerForConn(pl, active, gen, target, connId);
        const result = await Promise.resolve(entry.handler(args, peer));
        const current = plugins.get(pluginId);
        if (
          !current ||
          !current.enabled ||
          current.generation !== gen ||
          active.controller.signal.aborted
        ) {
          sendWorkerErr(
            req.id,
            PLUGIN_STALE_GENERATION_CODE,
            "plugin_disabled: generation revoked during invokeWireOp",
            { code: "stale_generation", pluginId, generation: gen },
          );
          return;
        }
        sendWorkerOk(req.id, {
          ok: true,
          generation: gen,
          result: result ?? null,
        });
      } catch (error) {
        if (isHostCallbackError(error)) {
          sendWorkerErr(req.id, error.rpcCode, error.message, {
            code: error.errorCode,
            pluginId,
            generation: gen,
          });
          return;
        }
        sendWorkerErr(req.id, -32_000, errorText(error), {
          code: errorCodeOf(error) ?? "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    if (req.method === "plugin.invokeAction") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      const actionId = strParam(p, "actionId");
      const entry = active?.actions.get(actionId);
      if (!active || !entry) {
        sendWorkerErr(
          req.id,
          -32_601,
          `Plugin action "${actionId}" is not available.`,
          { code: "plugin_action_unavailable", pluginId, actionId },
        );
        return;
      }
      const context = isRecord(p.context) ? p.context : {};
      try {
        const result = await Promise.resolve(entry.run(context));
        const current = plugins.get(pluginId);
        if (
          !current ||
          !current.enabled ||
          current.generation !== gen ||
          active.controller.signal.aborted
        ) {
          sendWorkerErr(
            req.id,
            PLUGIN_STALE_GENERATION_CODE,
            "plugin_disabled: generation revoked during invokeAction",
            { code: "stale_generation", pluginId, generation: gen },
          );
          return;
        }
        const enriched = isRecord(result)
          ? {
              ...result,
              pluginId:
                typeof result.pluginId === "string"
                  ? result.pluginId
                  : pluginId,
              actionId:
                typeof result.actionId === "string"
                  ? result.actionId
                  : actionId,
            }
          : result;
        sendWorkerOk(req.id, {
          ok: true,
          generation: gen,
          result: enriched ?? null,
        });
      } catch (error) {
        if (isHostCallbackError(error)) {
          sendWorkerErr(req.id, error.rpcCode, error.message, {
            code: error.errorCode,
            pluginId,
            generation: gen,
          });
          return;
        }
        sendWorkerErr(req.id, -32_000, errorText(error), {
          code: errorCodeOf(error) ?? "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    if (req.method === "plugin.runSlash") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      const command = strParam(p, "command").trim();
      const match = /^\/?([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/u.exec(command);
      if (!match) {
        sendWorkerErr(req.id, -32_602, "Enter a valid plugin slash command.", {
          code: "invalid_slash",
          pluginId,
        });
        return;
      }
      const rawSlashName = match[1];
      if (rawSlashName === undefined || rawSlashName === "") {
        sendWorkerErr(req.id, -32_602, "Enter a valid plugin slash command.", {
          code: "invalid_slash",
          pluginId,
        });
        return;
      }
      const slashName = rawSlashName.toLowerCase();
      const rest = match[2]?.trim() ?? "";
      const actionId = active?.slashToAction.get(slashName);
      const entry =
        actionId === undefined ? undefined : active?.actions.get(actionId);
      if (
        !active ||
        actionId === undefined ||
        actionId === "" ||
        entry === undefined
      ) {
        sendWorkerErr(
          req.id,
          -32_601,
          `Plugin command "/${slashName}" is not enabled.`,
          { code: "unknown_plugin_slash", pluginId, command: slashName },
        );
        return;
      }
      const baseContext = isRecord(p.context) ? p.context : {};
      const context: Record<string, unknown> = {
        ...baseContext,
        ...(rest === "" ? {} : { args: rest }),
      };
      try {
        const result = await Promise.resolve(entry.run(context));
        const current = plugins.get(pluginId);
        if (
          !current ||
          !current.enabled ||
          current.generation !== gen ||
          active.controller.signal.aborted
        ) {
          sendWorkerErr(
            req.id,
            PLUGIN_STALE_GENERATION_CODE,
            "plugin_disabled: generation revoked during runSlash",
            { code: "stale_generation", pluginId, generation: gen },
          );
          return;
        }
        const enriched = isRecord(result)
          ? {
              ...result,
              pluginId:
                typeof result.pluginId === "string"
                  ? result.pluginId
                  : pluginId,
              actionId:
                typeof result.actionId === "string"
                  ? result.actionId
                  : actionId,
            }
          : result;
        sendWorkerOk(req.id, {
          ok: true,
          generation: gen,
          result: enriched ?? null,
        });
      } catch (error) {
        if (isHostCallbackError(error)) {
          sendWorkerErr(req.id, error.rpcCode, error.message, {
            code: error.errorCode,
            pluginId,
            generation: gen,
          });
          return;
        }
        sendWorkerErr(req.id, -32_000, errorText(error), {
          code: errorCodeOf(error) ?? "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    if (req.method === "plugin.callTool") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      const toolName = strParam(p, "toolName") || strParam(p, "name");
      const entry = active?.tools.get(toolName);
      if (!active || !entry) {
        sendWorkerErr(req.id, -32_601, `unknown plugin tool: ${toolName}`, {
          code: "unknown_tool",
          pluginId,
          toolName,
        });
        return;
      }
      let argsObj: Record<string, unknown> = {};
      if (isRecord(p.arguments)) {
        argsObj = p.arguments;
      } else if (isRecord(p.args)) {
        argsObj = p.args;
      }
      const callContext = isRecord(p.context) ? p.context : {};
      const sessionCtx: Record<string, unknown> = {
        ...callContext,
        agentId:
          typeof callContext.agentId === "string" && callContext.agentId !== ""
            ? callContext.agentId
            : "session",
        conversationId:
          typeof callContext.conversationId === "string" &&
          callContext.conversationId !== ""
            ? callContext.conversationId
            : null,
      };
      try {
        const handlerToRun = resolveFreshToolHandler(
          active.toolProviders.get(toolName),
          toolName,
          sessionCtx,
          entry.handler,
        );
        const raw = await Promise.resolve(handlerToRun(argsObj, sessionCtx));
        const current = plugins.get(pluginId);
        if (
          !current ||
          !current.enabled ||
          current.generation !== gen ||
          active.controller.signal.aborted
        ) {
          sendWorkerErr(
            req.id,
            PLUGIN_STALE_GENERATION_CODE,
            "plugin_disabled: generation revoked during callTool",
            { code: "stale_generation", pluginId, generation: gen },
          );
          return;
        }
        const normalized = normalizeToolCallResult(raw);
        sendWorkerOk(req.id, {
          ok: true,
          generation: gen,
          result: normalized,
        });
      } catch (error) {
        if (isHostCallbackError(error)) {
          sendWorkerErr(req.id, error.rpcCode, error.message, {
            code: error.errorCode,
            pluginId,
            generation: gen,
          });
          return;
        }
        sendWorkerErr(req.id, -32_000, errorText(error), {
          code: errorCodeOf(error) ?? "plugin_fault",
          pluginId,
          generation: gen,
        });
      }
      return;
    }

    if (req.method === "plugin.getPromptNotes") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      const scope = isRecord(p.scope) ? p.scope : {};
      const query = strParam(p, "query");
      const notes = await collectPluginPromptNotes(
        pluginId,
        active,
        scope,
        query,
      );
      sendWorkerOk(req.id, {
        ok: true,
        generation: gen,
        result: { notes },
      });
      return;
    }

    if (req.method === "plugin.dispatchEvent") {
      const pl = plugins.get(pluginId);
      const gen = numParam(p, "generation");
      if (!pl || !pl.enabled || pl.generation !== gen) {
        sendWorkerErr(
          req.id,
          PLUGIN_STALE_GENERATION_CODE,
          "plugin_disabled: stale generation token",
          { code: "stale_generation", pluginId, generation: gen },
        );
        return;
      }
      const active = pl.activeHostPlugin;
      const event = isRecord(p.event) ? p.event : {};
      let delivered = 0;
      if (active) {
        for (const listener of active.eventListeners) {
          if (active.controller.signal.aborted) {
            break;
          }
          delivered += 1;
          try {
            listener(event);
          } catch (error) {
            process.stderr.write(
              `[plugin:${pluginId}] domain event listener failed: ${errorText(error)}\n`,
            );
          }
        }
      }
      sendWorkerOk(req.id, {
        ok: true,
        generation: gen,
        result: { delivered },
      });
      return;
    }

    sendWorkerErr(req.id, -32_601, `method not found: ${req.method}`);
  }

  const lifecycleChains = new Map<string, Promise<void>>();

  const enqueueSerialized = (key: string, work: () => Promise<void>): void => {
    const prev = lifecycleChains.get(key) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      await prev;
      try {
        await work();
      } catch {
        // Individual request handler errors are already reported on JSON-RPC.
      }
    };
    const settled = run();
    lifecycleChains.set(key, settled);
    void (async (): Promise<void> => {
      await settled;
      if (lifecycleChains.get(key) === settled) {
        lifecycleChains.delete(key);
      }
    })();
  };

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
    if (!isRecord(parsed)) {
      return;
    }
    const id = parsed.id;
    const validId = typeof id === "number" || typeof id === "string";
    if (!validId) {
      return;
    }

    // Response to an outbound worker->host reverse JSON-RPC call.
    if (typeof parsed.method !== "string") {
      if (typeof id !== "string") {
        return;
      }
      const pending = reversePending.get(id);
      if (!pending) {
        return;
      }
      if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
        const rpcCode =
          typeof parsed.error.code === "number" ? parsed.error.code : -32_000;
        const errCode =
          isRecord(parsed.error.data) &&
          typeof parsed.error.data.code === "string"
            ? parsed.error.data.code
            : "host_rpc_error";
        pending.reject(
          createHostCallbackError(rpcCode, parsed.error.message, errCode),
        );
        return;
      }
      pending.resolve(isRecord(parsed.result) ? parsed.result : {});
      return;
    }

    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method: parsed.method,
      params: isRecord(parsed.params) ? parsed.params : {},
    };
    if (isWorkerLifecycleMethod(req.method)) {
      const key =
        req.method === "host.shutdown"
          ? "__shutdown__"
          : strParam(req.params, "pluginId") || "__global__";
      if (req.method === "host.shutdown") {
        const allPending = [...lifecycleChains.values()];
        enqueueSerialized(key, async () => {
          await Promise.allSettled(allPending);
          await handleRequest(req);
        });
      } else {
        enqueueSerialized(key, async () => {
          await handleRequest(req);
        });
      }
      return;
    }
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
