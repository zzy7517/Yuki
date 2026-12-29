/*
 * Opt-in N7 Standalone Blood Host launcher (`YUKI_HOST_BACKEND=blood|node`).
 *
 * Spawns compiled `yuki-server host` directly with zero Node Host and zero
 * legacy runtime involvement: waits for atomic `--ready-file` publication and
 * HTTP `GET /up` 200 OK, surfaces early exit codes and stderr immediately, and
 * forwards `SIGTERM`/`SIGINT` cleanly with bounded `SIGKILL` fallback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import process from "node:process";
import {
  defaultBloodServerBin,
  resolveBloodServerBinary,
} from "./blood-server";

export type HostBackend = "node" | "blood";

export type ResolvedHostBackend =
  | { readonly backend: "node" }
  | {
      readonly backend: "blood";
      readonly binaryPath: string;
      readonly sqliteLib: string | undefined;
    };

export interface ResolveHostBackendOptions {
  readonly bloodServerBin?: string | undefined;
  readonly sqliteLib?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface StandaloneBloodHostOptions {
  readonly dataDir: string;
  readonly migrationsDir?: string | undefined;
  readonly port?: number | undefined;
  readonly authToken?: string | undefined;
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

function defaultMigrationsDir(): string {
  return resolvePath(import.meta.dirname, "migrations");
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
 * Resolve the Host runtime backend from `YUKI_HOST_BACKEND`.
 *
 * - Default (unset / `""` / `"node"`): `"node"` until full client ops parity is reached.
 * - `"blood"`: fail-closed when the platform is unsupported, `yuki-server` is missing,
 *   or an explicitly configured SQLite library path does not exist on disk.
 * - Any other value: fail-closed with an explicit error.
 */
export function resolveHostBackend(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveHostBackendOptions,
): ResolvedHostBackend {
  const raw = env.YUKI_HOST_BACKEND?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "node") {
    return { backend: "node" };
  }
  if (raw !== "blood") {
    throw new Error(
      `Invalid YUKI_HOST_BACKEND=${JSON.stringify(env.YUKI_HOST_BACKEND)}; expected "node" or "blood"`,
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
      `Blood standalone host binary not found (checked bloodServerBin, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin(platform)})`,
    );
  }
  const explicitSqlite =
    nonEmpty(options?.sqliteLib) ?? nonEmpty(env.YUKI_SQLITE_LIB);
  if (explicitSqlite !== undefined) {
    const resolvedSqlite = resolvePath(explicitSqlite);
    if (!isFile(resolvedSqlite)) {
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

async function probeHealthUp(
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
    const res = await fetch(`http://127.0.0.1:${String(port)}/up`, {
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

function buildHostArgs(
  options: StandaloneBloodHostOptions,
  dataDir: string,
  migrationsDir: string,
  port: number,
  readyFile: string,
): string[] {
  const args = [
    "host",
    "--data-dir",
    dataDir,
    "--migrations-dir",
    migrationsDir,
    "--port",
    String(port),
    "--ready-file",
    readyFile,
  ];
  if (options.authToken !== undefined) {
    args.push("--auth-token", options.authToken);
  }
  if (options.acpCmd !== undefined) {
    args.push("--acp-cmd", options.acpCmd);
    for (const arg of options.acpArgs ?? []) {
      args.push("--acp-arg", arg);
    }
  }
  if (options.pluginCmd !== undefined) {
    args.push("--plugin-cmd", options.pluginCmd);
    for (const arg of options.pluginArgs ?? []) {
      args.push("--plugin-arg", arg);
    }
  }
  const httpTimeoutMs = validatePositiveInt(
    options.httpTimeoutMs,
    "httpTimeoutMs",
  );
  if (httpTimeoutMs !== undefined) {
    args.push("--http-timeout-ms", String(httpTimeoutMs));
  }
  const wsIdleTimeoutMs = validatePositiveInt(
    options.wsIdleTimeoutMs,
    "wsIdleTimeoutMs",
  );
  if (wsIdleTimeoutMs !== undefined) {
    args.push("--ws-idle-timeout-ms", String(wsIdleTimeoutMs));
  }
  const wsMaxFrameBytes = validatePositiveInt(
    options.wsMaxFrameBytes,
    "wsMaxFrameBytes",
  );
  if (wsMaxFrameBytes !== undefined) {
    args.push("--ws-max-frame-bytes", String(wsMaxFrameBytes));
  }
  const wsMaxOutboxBytes = validatePositiveInt(
    options.wsMaxOutboxBytes,
    "wsMaxOutboxBytes",
  );
  if (wsMaxOutboxBytes !== undefined) {
    args.push("--ws-max-outbox-bytes", String(wsMaxOutboxBytes));
  }
  return args;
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

  const migrationsDir = resolvePath(
    nonEmpty(options.migrationsDir) ?? defaultMigrationsDir(),
  );
  if (!isDirectory(migrationsDir)) {
    throw new Error(
      `Blood standalone host migrationsDir does not exist: ${migrationsDir}`,
    );
  }

  const baseEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    YUKI_HOST_BACKEND: "blood",
  };
  const resolved = resolveHostBackend(baseEnv, {
    bloodServerBin: options.bloodServerBin,
    sqliteLib: options.sqliteLib,
  });
  if (resolved.backend !== "blood") {
    throw new Error("Failed to resolve standalone Blood Host backend");
  }

  const ownsReadyFile = options.readyFile === undefined;
  let readyFile = "";
  if (options.readyFile === undefined) {
    readyFile = join(dataDir, `.blood-host-ready-${randomUUID()}.json`);
  } else {
    const trimmedReadyFile = nonEmpty(options.readyFile);
    if (trimmedReadyFile === undefined) {
      throw new Error("readyFile must be a non-empty file path when specified");
    }
    readyFile = resolvePath(trimmedReadyFile);
    let existingReady: ReturnType<typeof lstatSync> | null = null;
    try {
      existingReady = lstatSync(readyFile);
    } catch {
      existingReady = null;
    }
    if (
      existingReady !== null &&
      (existingReady.isDirectory() || existingReady.isSymbolicLink())
    ) {
      throw new Error(
        `readyFile must not be an existing directory or symlink: ${readyFile}`,
      );
    }
  }

  const dataDirExisted = existsSync(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (!dataDirExisted) {
    chmodSync(dataDir, 0o700);
  }
  removeFileQuietly(readyFile);

  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (resolved.sqliteLib !== undefined) {
    childEnv.YUKI_SQLITE_LIB = resolved.sqliteLib;
  }

  const args = buildHostArgs(options, dataDir, migrationsDir, port, readyFile);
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
    child.once("exit", (code, signal) => {
      finish(code, signal);
    });
  });

  const cleanupReady = (): void => {
    if (ownsReadyFile) {
      removeFileQuietly(readyFile);
    }
  };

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
        if (await probeHealthUp(ready.port, remaining)) {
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
    stopPromise ??= (async (): Promise<StandaloneBloodHostExit> => {
      detach();
      try {
        return await terminateChild(child, exitPromise, timeoutMs);
      } finally {
        cleanupReady();
      }
    })();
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
    try {
      await exitPromise;
    } finally {
      detach();
      cleanupReady();
    }
  })();

  return {
    pid,
    port: boundPort,
    baseUrl: `http://127.0.0.1:${String(boundPort)}`,
    wsUrl: `ws://127.0.0.1:${String(boundPort)}/ws`,
    wireUrl: `ws://127.0.0.1:${String(boundPort)}/wire`,
    readyFile,
    binaryPath: resolved.binaryPath,
    exitPromise,
    stderr: (): string => stderrBuf.trim(),
    stop,
  };
}
