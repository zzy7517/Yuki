/*
 * Standalone Blood Host launcher (`yuki-server host`).
 *
 * Spawns compiled `yuki-server host` directly with zero Node Host and zero
 * legacy runtime involvement: waits for atomic `--ready-file` publication and
 * HTTP `GET /up` 200 OK, surfaces early exit codes and stderr immediately, and
 * forwards `SIGTERM`/`SIGINT` cleanly with bounded `SIGKILL` fallback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import process from "node:process";
import {
  defaultBloodServerCandidates,
  resolveBloodServerBinary,
} from "./blood-server";

export type HostBackend = "blood";

export interface ResolvedHostBackend {
  readonly backend: "blood";
  readonly binaryPath: string;
  readonly sqliteLib: string | undefined;
}

export interface ResolveHostBackendOptions {
  readonly bloodServerBin?: string | undefined;
  readonly sqliteLib?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface StandaloneBloodHostOptions {
  readonly dataDir: string;
  readonly migrationsDir?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly webDir?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly allowOrigins?: readonly string[] | undefined;
  readonly worktreesDir?: string | undefined;
  readonly authToken?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly relayJoinSecret?: string | undefined;
  readonly devbox?: boolean | undefined;
  readonly checkout?: string | undefined;
  readonly dev?: boolean | undefined;
  readonly acpCmd?: string | undefined;
  readonly acpArgs?: readonly string[] | undefined;
  readonly pluginCmd?: string | undefined;
  readonly pluginArgs?: readonly string[] | undefined;
  readonly readyFile?: string | undefined;
  readonly bloodServerBin?: string | undefined;
  readonly sqliteLib?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly readyTimeoutMs?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly forwardSignals?: boolean | undefined;
  readonly httpTimeoutMs?: number | undefined;
  readonly wsIdleTimeoutMs?: number | undefined;
  readonly wsMaxFrameBytes?: number | undefined;
  readonly wsMaxOutboxBytes?: number | undefined;
}

export interface ExecBloodHostOptions {
  readonly dataDir: string;
  readonly port: number;
  readonly host?: string | undefined;
  readonly webDir?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly allowOrigins?: readonly string[] | undefined;
  readonly worktreesDir?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly relayJoinSecret?: string | undefined;
  readonly devbox?: boolean | undefined;
  readonly checkout?: string | undefined;
  readonly dev?: boolean | undefined;
}

export interface StandaloneBloodHostExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

export interface StandaloneBloodHostHandle {
  readonly pid: number;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly wireUrl: string;
  readonly readyFile: string;
  readonly binaryPath: string;
  readonly exitPromise: Promise<StandaloneBloodHostExit>;
  stderr(): string;
  stop(timeoutMs?: number): Promise<StandaloneBloodHostExit>;
}

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8000;
const READY_POLL_INTERVAL_MS = 25;
const MAX_STDERR_BYTES = 32 * 1024;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function siblingSqliteLib(
  binaryPath: string,
  platform: NodeJS.Platform,
): string | undefined {
  const name = platform === "darwin" ? "libsqlite3.dylib" : "libsqlite3.so.0";
  const candidate = join(dirname(binaryPath), name);
  return isFile(candidate) ? candidate : undefined;
}

/**
 * Resolve the standalone Blood Host runtime backend from `YUKI_HOST_BACKEND`.
 *
 * - Default (unset / `""` / `"blood"`): resolves compiled `yuki-server` and optional
 *   SQLite library; fails closed on win32, missing binary, or missing explicit SQLite path.
 * - Any other value (including retired `"node"`): fails closed with an explicit error.
 */
export function resolveHostBackend(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveHostBackendOptions,
): ResolvedHostBackend {
  const raw = env.YUKI_HOST_BACKEND?.trim().toLowerCase();
  if (raw !== undefined && raw !== "" && raw !== "blood") {
    throw new Error(
      `Invalid YUKI_HOST_BACKEND=${JSON.stringify(env.YUKI_HOST_BACKEND)}; expected "blood"`,
    );
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    throw new Error(
      "Standalone Blood Host (`YUKI_HOST_BACKEND=blood`) is not supported on win32",
    );
  }
  const binaryPath = resolveBloodServerBinary(
    options?.bloodServerBin,
    env,
    platform,
  );
  if (binaryPath === null) {
    throw new Error(
      `Blood standalone host binary not found (checked bloodServerBin, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerCandidates(platform).join(", ")})`,
    );
  }
  const explicitSqlite =
    nonEmpty(options?.sqliteLib) ?? nonEmpty(env.YUKI_SQLITE_LIB);
  if (explicitSqlite !== undefined) {
    const resolvedSqlite = resolvePath(explicitSqlite);
    // dyld can load this system install name without a file on disk.
    const systemSqlite =
      platform === "darwin" && resolvedSqlite === "/usr/lib/libsqlite3.dylib";
    if (!systemSqlite && !isFile(resolvedSqlite)) {
      throw new Error(
        `Blood standalone host SQLite library not found at ${resolvedSqlite} (from sqliteLib / YUKI_SQLITE_LIB)`,
      );
    }
    return {
      backend: "blood",
      binaryPath,
      sqliteLib: resolvedSqlite,
    };
  }
  return {
    backend: "blood",
    binaryPath,
    sqliteLib: siblingSqliteLib(binaryPath, platform),
  };
}

function appendBounded(current: string, chunk: string): string {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_STDERR_BYTES) {
    return combined;
  }
  return combined.slice(combined.length - MAX_STDERR_BYTES);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ReadyPayload {
  readonly port: number;
  readonly pid: number;
}

function tryReadReadyFile(path: string): ReadyPayload | null {
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  // Never follow symlinks or read non-regular files at `--ready-file`.
  if (!st.isFile()) {
    return null;
  }
  let raw = "";
  try {
    raw = readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
  if (raw === "") {
    return null;
  }
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const port = parsed.port;
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65_535
  ) {
    return null;
  }
  const pid = parsed.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  return { port, pid };
}

function connectHostForBind(bindHost: string | undefined): string {
  const trimmed = nonEmpty(bindHost);
  if (trimmed === undefined) {
    return "127.0.0.1";
  }
  const unbracketed = trimmed.replaceAll(/^\[|\]$/gu, "");
  const lower = unbracketed.toLowerCase();
  if (lower === "0.0.0.0" || lower === "127.0.0.1" || lower === "localhost") {
    return "127.0.0.1";
  }
  if (lower === "::" || lower === "::1") {
    return "[::1]";
  }
  return unbracketed.includes(":") ? `[${unbracketed}]` : unbracketed;
}

async function probeHealthUp(
  connectHost: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort();
    },
    Math.max(100, Math.min(timeoutMs, 2000)),
  );
  try {
    const res = await fetch(`http://${connectHost}:${String(port)}/up`, {
      signal: controller.signal,
    });
    return res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function removeFileQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best-effort cleanup of launcher-owned ready file.
  }
}

async function terminateChild(
  child: ChildProcess,
  exitPromise: Promise<StandaloneBloodHostExit>,
  timeoutMs: number,
): Promise<StandaloneBloodHostExit> {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Child already exited between check and kill.
    }
  }
  const timerRef: { id: ReturnType<typeof setTimeout> | null } = { id: null };
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    const id = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs);
    id.unref();
    timerRef.id = id;
  });
  let settled: StandaloneBloodHostExit | "timeout" = "timeout";
  try {
    settled = await Promise.race<StandaloneBloodHostExit | "timeout">([
      exitPromise,
      timeoutPromise,
    ]);
  } finally {
    if (timerRef.id !== null) {
      clearTimeout(timerRef.id);
    }
  }
  if (settled !== "timeout") {
    return settled;
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child exited right before SIGKILL.
    }
  }
  return exitPromise;
}

function validatePositiveInt(
  value: number | undefined,
  name: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

function hasProxyEnv(env: NodeJS.ProcessEnv): boolean {
  return PROXY_ENV_KEYS.some((key) => nonEmpty(env[key]) !== undefined);
}

function isTsxPreloadSpecifier(specifier: string): boolean {
  const normalized = specifier.trim().replaceAll("\\", "/").toLowerCase();
  if (normalized === "tsx" || normalized.startsWith("tsx/")) {
    return true;
  }
  return (
    normalized.includes("/node_modules/tsx/") ||
    normalized.endsWith("/tsx") ||
    normalized.endsWith("/tsx.mjs") ||
    normalized.endsWith("/tsx.cjs") ||
    normalized.endsWith("/tsx.js")
  );
}

/**
 * Extract explicit non-tsx `--import` preload flags from Node `execArgv` so
 * isolated plugin workers inherit host proxy/TLS preloads without pulling in
 * the parent CLI's TypeScript loader.
 */
export function extractForwardedPluginPreloadArgs(
  execArgv: readonly string[] = process.execArgv,
): string[] {
  const forwarded: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i] ?? "";
    if (arg === "--import") {
      const next = nonEmpty(execArgv[i + 1]);
      if (next !== undefined) {
        if (!isTsxPreloadSpecifier(next)) {
          forwarded.push("--import", next);
        }
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--import=")) {
      const spec = nonEmpty(arg.slice("--import=".length));
      if (spec !== undefined && !isTsxPreloadSpecifier(spec)) {
        forwarded.push("--import", spec);
      }
    }
  }
  return forwarded;
}

/**
 * Build default `--plugin-arg` entries for the isolated Node plugin worker,
 * preserving host proxy configuration (`--use-env-proxy`) and non-tsx `--import`
 * preloads so built-in plugins (e.g. `yuki.market-watch`) work behind HTTP proxies.
 */
export function defaultPluginWorkerArgs(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
): string[] {
  const workerArgs: string[] = [];
  const enableEnvProxy =
    env.NODE_USE_ENV_PROXY !== "0" &&
    (hasProxyEnv(env) || env.NODE_USE_ENV_PROXY === "1");
  if (enableEnvProxy) {
    workerArgs.push("--use-env-proxy");
  }
  workerArgs.push(
    ...extractForwardedPluginPreloadArgs(execArgv),
    "--experimental-strip-types",
    join(import.meta.dirname, "plugins", "blood-plugin-host.ts"),
    "--worker",
  );
  return workerArgs;
}

function buildHostArgs(
  options: StandaloneBloodHostOptions,
  readyFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = ["host", "--data-dir", resolvePath(options.dataDir)];
  const migrationsDir = nonEmpty(options.migrationsDir);
  if (migrationsDir !== undefined) {
    args.push("--migrations-dir", resolvePath(migrationsDir));
  }
  args.push("--port", String(options.port ?? 0));
  const host = nonEmpty(options.host);
  if (host !== undefined && host !== "127.0.0.1") {
    args.push("--host", host);
  }
  const webDir = nonEmpty(options.webDir);
  if (webDir !== undefined) {
    args.push("--web-dir", resolvePath(webDir));
  }
  const tokenFile = nonEmpty(options.tokenFile);
  if (tokenFile !== undefined) {
    args.push("--token-file", resolvePath(tokenFile));
  }
  for (const origin of options.allowOrigins ?? []) {
    const trimmed = origin.trim();
    if (trimmed !== "") {
      args.push("--allow-origin", trimmed);
    }
  }
  const worktreesDir = nonEmpty(options.worktreesDir);
  if (worktreesDir !== undefined) {
    args.push("--worktrees-dir", resolvePath(worktreesDir));
  }
  if (readyFile !== undefined) {
    args.push("--ready-file", readyFile);
  }
  if (options.authToken !== undefined) {
    args.push("--auth-token", options.authToken);
  }
  const relayUrl = nonEmpty(options.relayUrl);
  if (relayUrl !== undefined) {
    args.push("--relay", relayUrl);
  }
  const relayJoinSecret = nonEmpty(options.relayJoinSecret);
  if (relayJoinSecret !== undefined) {
    args.push("--relay-join-secret", relayJoinSecret);
  }
  if (options.devbox === true) {
    args.push("--devbox");
  }
  const checkout = nonEmpty(options.checkout);
  if (checkout !== undefined) {
    args.push("--checkout", resolvePath(checkout));
  }
  if (options.dev === true) {
    args.push("--dev");
  }
  if (options.acpCmd !== undefined) {
    args.push("--acp-cmd", options.acpCmd);
    for (const arg of options.acpArgs ?? []) {
      args.push("--acp-arg", arg);
    }
  }
  if (options.pluginCmd === undefined) {
    args.push("--plugin-cmd", process.execPath);
    for (const arg of defaultPluginWorkerArgs(env)) {
      args.push("--plugin-arg", arg);
    }
  } else {
    args.push("--plugin-cmd", options.pluginCmd);
    for (const arg of options.pluginArgs ?? []) {
      args.push("--plugin-arg", arg);
    }
  }
  for (const [key, flag] of [
    ["httpTimeoutMs", "--http-timeout-ms"],
    ["wsIdleTimeoutMs", "--ws-idle-timeout-ms"],
    ["wsMaxFrameBytes", "--ws-max-frame-bytes"],
    ["wsMaxOutboxBytes", "--ws-max-outbox-bytes"],
  ] as const) {
    const value = validatePositiveInt(options[key], key);
    if (value !== undefined) {
      args.push(flag, String(value));
    }
  }
  return args;
}

function packagedAssetDirs(binaryPath: string): readonly string[] {
  return [
    resolvePath(dirname(binaryPath), "../assets"),
    resolvePath(import.meta.dirname, "../../assets"),
    resolvePath(import.meta.dirname, "../assets"),
  ];
}

function packagedHostDirs(binaryPath: string): readonly string[] {
  return [
    resolvePath(dirname(binaryPath), ".."),
    resolvePath(import.meta.dirname, "../.."),
    resolvePath(import.meta.dirname, ".."),
  ];
}

/**
 * Resolve default packaged asset and adapter environment variables for a
 * relocated `Yuki.app` host without ever overriding caller-provided values.
 */
export function resolvePackagedHostEnv(
  binaryPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const assetsDir of packagedAssetDirs(binaryPath)) {
    if (!isDirectory(assetsDir)) {
      continue;
    }
    const libsDir = join(assetsDir, "artifacts-libs");
    if (
      nonEmpty(env.YUKI_ARTIFACTS_LIBS_DIR) === undefined &&
      defaults.YUKI_ARTIFACTS_LIBS_DIR === undefined &&
      isDirectory(libsDir)
    ) {
      defaults.YUKI_ARTIFACTS_LIBS_DIR = libsDir;
    }
    const templatesDir = join(assetsDir, "artifacts-templates");
    if (
      nonEmpty(env.YUKI_ARTIFACTS_TEMPLATES_DIR) === undefined &&
      defaults.YUKI_ARTIFACTS_TEMPLATES_DIR === undefined &&
      isDirectory(templatesDir)
    ) {
      defaults.YUKI_ARTIFACTS_TEMPLATES_DIR = templatesDir;
    }
    const pricesPath = join(assetsDir, "bundled-prices.json.gz");
    if (
      nonEmpty(env.YUKI_BUNDLED_PRICES_PATH) === undefined &&
      defaults.YUKI_BUNDLED_PRICES_PATH === undefined &&
      isFile(pricesPath)
    ) {
      defaults.YUKI_BUNDLED_PRICES_PATH = pricesPath;
    }
  }
  if (nonEmpty(env.YUKI_DESKTOP_RESOURCES_DIR) === undefined) {
    for (const hostDir of packagedHostDirs(binaryPath)) {
      if (
        isDirectory(join(hostDir, "adapters")) &&
        isDirectory(join(hostDir, "node"))
      ) {
        defaults.YUKI_DESKTOP_RESOURCES_DIR = dirname(hostDir);
        break;
      }
    }
  }
  return defaults;
}

function applyPackagedHostEnv(
  env: NodeJS.ProcessEnv,
  binaryPath: string,
): void {
  const defaults = resolvePackagedHostEnv(binaryPath, env);
  for (const [key, value] of Object.entries(defaults)) {
    env[key] = value;
  }
}

/** Replace the CLI process. Blood owns the listener, signals and exit status. */
export function execBloodHost(
  backend: Extract<ResolvedHostBackend, { backend: "blood" }>,
  options: ExecBloodHostOptions,
): never {
  if (process.execve === undefined) {
    throw new Error("Blood Host requires Node with execve support");
  }
  const env = { ...process.env };
  env.YUKI_PLUGINS_ROOT ??= join(import.meta.dirname, "plugins");
  if (hasProxyEnv(env) && env.NODE_USE_ENV_PROXY === undefined) {
    env.NODE_USE_ENV_PROXY = "1";
  }
  applyPackagedHostEnv(env, backend.binaryPath);
  if (backend.sqliteLib !== undefined) {
    env.YUKI_SQLITE_LIB = backend.sqliteLib;
  }
  const args = buildHostArgs(
    {
      dataDir: options.dataDir,
      port: options.port,
      host: options.host,
      webDir: options.webDir,
      tokenFile: options.tokenFile,
      allowOrigins: options.allowOrigins,
      worktreesDir: options.worktreesDir,
      relayUrl: options.relayUrl,
      relayJoinSecret: options.relayJoinSecret,
      devbox: options.devbox,
      checkout: options.checkout,
      dev: options.dev,
      acpCmd: nonEmpty(env.YUKI_ACP_COMMAND),
      acpArgs: nonEmpty(env.YUKI_ACP_ARGS)?.split(/\s+/u),
    },
    undefined,
    env,
  );
  return process.execve(backend.binaryPath, [backend.binaryPath, ...args], env);
}

/**
 * Spawn a standalone Blood Host (`yuki-server host`) process and wait until it
 * atomically publishes `--ready-file` and responds `200 OK` on `GET /up`.
 *
 * Zero Node Host and zero legacy runtime modules are instantiated.
 */
export async function launchStandaloneBloodHost(
  options: StandaloneBloodHostOptions,
): Promise<StandaloneBloodHostHandle> {
  const dataDirRaw = nonEmpty(options.dataDir);
  if (dataDirRaw === undefined) {
    throw new Error("dataDir must be a non-empty directory path");
  }
  const dataDir = resolvePath(dataDirRaw);

  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`port must be an integer in 0..65535, got ${String(port)}`);
  }
  if (options.host !== undefined && options.host.trim() === "") {
    throw new Error("host must be non-empty when specified");
  }
  if (options.webDir !== undefined) {
    const wd = nonEmpty(options.webDir);
    if (wd === undefined) {
      throw new Error(
        "webDir must be a non-empty directory path when specified",
      );
    }
    const resolvedWebDir = resolvePath(wd);
    if (!isDirectory(resolvedWebDir)) {
      throw new Error(
        `webDir does not exist or is not a directory: ${resolvedWebDir}`,
      );
    }
  }
  if (options.tokenFile !== undefined && options.tokenFile.trim() === "") {
    throw new Error("tokenFile must be a non-empty file path when specified");
  }
  if (
    options.worktreesDir !== undefined &&
    options.worktreesDir.trim() === ""
  ) {
    throw new Error(
      "worktreesDir must be a non-empty directory path when specified",
    );
  }
  for (const origin of options.allowOrigins ?? []) {
    if (origin.trim() === "" || /[\r\n\0]/u.test(origin)) {
      throw new Error(
        "allowOrigins entries must be non-empty without control characters",
      );
    }
  }
  if (options.checkout !== undefined && options.checkout.trim() === "") {
    throw new Error(
      "checkout must be a non-empty directory path when specified",
    );
  }
  if (options.authToken !== undefined && options.authToken.trim() === "") {
    throw new Error("authToken must be non-empty when specified");
  }
  if (
    options.acpCmd === undefined &&
    options.acpArgs !== undefined &&
    options.acpArgs.length > 0
  ) {
    throw new Error("acpArgs requires acpCmd");
  }
  if (
    options.pluginCmd === undefined &&
    options.pluginArgs !== undefined &&
    options.pluginArgs.length > 0
  ) {
    throw new Error("pluginArgs requires pluginCmd");
  }
  const readyTimeoutMs =
    validatePositiveInt(options.readyTimeoutMs, "readyTimeoutMs") ??
    DEFAULT_READY_TIMEOUT_MS;
  const shutdownTimeoutMs =
    validatePositiveInt(options.shutdownTimeoutMs, "shutdownTimeoutMs") ??
    DEFAULT_SHUTDOWN_TIMEOUT_MS;

  let migrationsDir: string | undefined = undefined;
  if (options.migrationsDir !== undefined) {
    const rawMigrationsDir = nonEmpty(options.migrationsDir);
    if (rawMigrationsDir === undefined) {
      throw new Error(
        "migrationsDir must be a non-empty directory path when specified",
      );
    }
    const resolvedMigrationsDir = resolvePath(rawMigrationsDir);
    if (!isDirectory(resolvedMigrationsDir)) {
      throw new Error(
        `Blood standalone host migrationsDir does not exist: ${resolvedMigrationsDir}`,
      );
    }
    migrationsDir = resolvedMigrationsDir;
  }

  const ownsReadyFile = options.readyFile === undefined;
  const output = nonEmpty(options.readyFile);
  if (!ownsReadyFile && output === undefined) {
    throw new Error("readyFile must be a non-empty file path when specified");
  }
  const readyFile =
    output === undefined
      ? join(dataDir, `.blood-host-ready-${randomUUID()}.json`)
      : resolvePath(output);
  const childEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    YUKI_HOST_BACKEND: "blood",
  };
  childEnv.YUKI_PLUGINS_ROOT ??= join(import.meta.dirname, "plugins");
  if (hasProxyEnv(childEnv) && childEnv.NODE_USE_ENV_PROXY === undefined) {
    childEnv.NODE_USE_ENV_PROXY = "1";
  }
  const args = buildHostArgs(
    { ...options, dataDir, migrationsDir },
    readyFile,
    childEnv,
  );
  // Blood publishes with an exclusive link. Never unlink an earlier owner's output.
  if (lstatSync(readyFile, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(
      `readyFile already exists (file, directory or symlink): ${readyFile}`,
    );
  }
  const resolved = resolveHostBackend(childEnv, {
    bloodServerBin: options.bloodServerBin,
    sqliteLib: options.sqliteLib,
  });

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  applyPackagedHostEnv(childEnv, resolved.binaryPath);
  if (resolved.sqliteLib !== undefined) {
    childEnv.YUKI_SQLITE_LIB = resolved.sqliteLib;
  }

  const child = spawn(resolved.binaryPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
  });

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf = appendBounded(stderrBuf, chunk.toString("utf8"));
  });
  child.stdout.on("data", () => {
    // Drain stdout so the child never blocks on a full pipe buffer.
  });

  const state: {
    exited: StandaloneBloodHostExit | null;
    spawnError: Error | null;
  } = {
    exited: null,
    spawnError: null,
  };

  const exitPromise = new Promise<StandaloneBloodHostExit>((resolve) => {
    let settled = false;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      extra?: string,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (extra !== undefined && extra !== "") {
        stderrBuf = appendBounded(
          stderrBuf,
          stderrBuf === "" ? extra : `\n${extra}`,
        );
      }
      const result: StandaloneBloodHostExit = {
        code,
        signal,
        stderr: stderrBuf.trim(),
      };
      state.exited = result;
      resolve(result);
    };
    child.once("error", (err) => {
      state.spawnError = err;
      finish(null, null, err.message);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });

  const cleanupReady = (): void => {
    if (ownsReadyFile) {
      removeFileQuietly(readyFile);
    }
  };

  const connectHost = connectHostForBind(options.host);
  const deadline = Date.now() + readyTimeoutMs;
  let boundPort: number | null = null;
  try {
    while (Date.now() < deadline) {
      if (state.spawnError !== null) {
        throw new Error(
          `Failed to spawn yuki-server host (${resolved.binaryPath}): ${state.spawnError.message}`,
          { cause: state.spawnError },
        );
      }
      if (state.exited !== null) {
        const detail =
          state.exited.stderr === "" ? "" : `: ${state.exited.stderr}`;
        throw new Error(
          `yuki-server host exited before becoming ready (code=${String(state.exited.code)}, signal=${String(state.exited.signal)})${detail}`,
        );
      }
      const ready = tryReadReadyFile(readyFile);
      if (
        ready !== null &&
        child.pid !== undefined &&
        ready.pid === child.pid
      ) {
        const remaining = Math.max(100, deadline - Date.now());
        if (await probeHealthUp(connectHost, ready.port, remaining)) {
          boundPort = ready.port;
          break;
        }
      }
      await sleepMs(READY_POLL_INTERVAL_MS);
    }
    if (boundPort === null) {
      const tail = stderrBuf.trim();
      const detail = tail === "" ? "" : `; stderr: ${tail}`;
      throw new Error(
        `Timed out after ${String(readyTimeoutMs)}ms waiting for yuki-server host readiness (${readyFile})${detail}`,
      );
    }
  } catch (error) {
    await terminateChild(child, exitPromise, shutdownTimeoutMs);
    cleanupReady();
    throw error;
  }

  const pid = child.pid ?? 0;
  let stopPromise: Promise<StandaloneBloodHostExit> | null = null;
  let detachSignals: (() => void) | null = null;

  const detach = (): void => {
    detachSignals?.();
    detachSignals = null;
  };

  const stop = async (
    timeoutMs: number = shutdownTimeoutMs,
  ): Promise<StandaloneBloodHostExit> => {
    stopPromise ??= terminateChild(child, exitPromise, timeoutMs);
    const exit = await stopPromise;
    return exit;
  };

  if (options.forwardSignals === true) {
    const onSignal = (): void => {
      void stop();
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    detachSignals = (): void => {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    };
  }
  void (async (): Promise<void> => {
    await exitPromise;
    detach();
    cleanupReady();
  })();

  return {
    pid,
    port: boundPort,
    baseUrl: `http://${connectHost}:${String(boundPort)}`,
    wsUrl: `ws://${connectHost}:${String(boundPort)}/ws`,
    wireUrl: `ws://${connectHost}:${String(boundPort)}/wire`,
    readyFile,
    binaryPath: resolved.binaryPath,
    exitPromise,
    stderr: (): string => stderrBuf.trim(),
    stop,
  };
}
