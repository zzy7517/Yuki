import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

const DEFAULT_HOSTNAME = "127.0.0.1";
const READY_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5000;
const READY_POLL_MS = 25;
const LOCAL_SQLITE_350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";

export interface BloodRelayServerOptions {
  readonly port: number;
  readonly hostname?: string;
  readonly dbPath?: string;
  readonly joinSecret?: string;
  readonly inviteCooldownMs?: number;
  readonly detachedHostTtlMs?: number;
  readonly attachDeadlineMs?: number;
  readonly serverBin?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface BloodRelayStats {
  readonly hosts: number;
  readonly activeSplices: number;
  readonly pendingAttaches: number;
  readonly draining: boolean;
}

export interface BloodRelayServer {
  readonly port: number;
  readonly hostname: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly pid: number;
  stats(): Promise<BloodRelayStats>;
  hosts(): Promise<number>;
  activeSplices(): Promise<number>;
  output(): string;
  stop(): Promise<void>;
}

interface ReadyPayload {
  readonly ready: boolean;
  readonly hostname: string;
  readonly port: number;
  readonly url: string;
  readonly wsUrl: string;
}

interface ExitResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReadyPayload(text: string): ReadyPayload | undefined {
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed.ready !== true ||
    typeof parsed.hostname !== "string" ||
    typeof parsed.port !== "number" ||
    typeof parsed.url !== "string" ||
    typeof parsed.wsUrl !== "string"
  ) {
    return undefined;
  }
  return {
    ready: parsed.ready,
    hostname: parsed.hostname,
    port: parsed.port,
    url: parsed.url,
    wsUrl: parsed.wsUrl,
  };
}

function parseStatsPayload(value: unknown): BloodRelayStats {
  if (
    !isRecord(value) ||
    typeof value.hosts !== "number" ||
    typeof value.activeSplices !== "number" ||
    typeof value.pendingAttaches !== "number" ||
    typeof value.draining !== "boolean"
  ) {
    throw new TypeError("Invalid /stats payload from yuki-server relay");
  }
  return {
    hosts: value.hosts,
    activeSplices: value.activeSplices,
    pendingAttaches: value.pendingAttaches,
    draining: value.draining,
  };
}

export function resolveBloodServerBin(explicitBin?: string): string {
  if (explicitBin !== undefined && explicitBin !== "") {
    return explicitBin;
  }
  const fromTestEnv = process.env.YUKI_TEST_SERVER_BIN;
  if (fromTestEnv !== undefined && fromTestEnv !== "") {
    return fromTestEnv;
  }
  const fromBloodEnv = process.env.YUKI_BLOOD_SERVER_BIN;
  if (fromBloodEnv !== undefined && fromBloodEnv !== "") {
    return fromBloodEnv;
  }
  const exeName =
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server";
  return resolvePath(
    import.meta.dirname,
    "../../..",
    "native/server/dist",
    exeName,
  );
}

function buildSpawnEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...base };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(LOCAL_SQLITE_350)) {
    env.YUKI_SQLITE_LIB = LOCAL_SQLITE_350;
  }
  return env;
}

function buildRelayArgs(
  options: BloodRelayServerOptions,
  hostname: string,
  tempDir: string,
  readyFile: string,
): string[] {
  const args = [
    "relay",
    "--host",
    hostname,
    "--port",
    String(options.port),
    "--data-dir",
    tempDir,
    "--ready-file",
    readyFile,
  ];
  if (options.dbPath !== undefined && options.dbPath !== "") {
    args.push("--db-path", options.dbPath);
  }
  if (options.joinSecret !== undefined && options.joinSecret !== "") {
    args.push("--join-secret", options.joinSecret);
  }
  if (options.inviteCooldownMs !== undefined) {
    args.push("--invite-cooldown-ms", String(options.inviteCooldownMs));
  }
  if (options.detachedHostTtlMs !== undefined) {
    args.push("--detached-host-ttl-ms", String(options.detachedHostTtlMs));
  }
  if (options.attachDeadlineMs !== undefined) {
    args.push("--attach-deadline-ms", String(options.attachDeadlineMs));
  }
  return args;
}

async function waitForReadyFile(
  readyFile: string,
  getExit: () => ExitResult | undefined,
  getOutput: () => string,
): Promise<ReadyPayload> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      const payload = parseReadyPayload(readFileSync(readyFile, "utf8"));
      if (payload !== undefined) {
        return payload;
      }
    }
    const exitResult = getExit();
    if (exitResult !== undefined) {
      throw new Error(
        `yuki-server relay exited early (code=${String(exitResult.code)}, signal=${String(exitResult.signal)}): ${getOutput()}`,
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, READY_POLL_MS);
    });
  }
  throw new Error(
    `Timed out waiting for yuki-server relay ready file: ${getOutput()}`,
  );
}

async function stopChild(
  child: ChildProcess,
  exited: Promise<ExitResult>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, STOP_TIMEOUT_MS);
  timer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

export async function startBloodRelayServer(
  options: BloodRelayServerOptions,
): Promise<BloodRelayServer> {
  const bin = resolveBloodServerBin(options.serverBin);
  if (!existsSync(bin)) {
    throw new Error(
      `Missing native yuki-server binary at ${bin}. Build it with: node scripts/native.mjs server:build`,
    );
  }
  const hostname = options.hostname ?? DEFAULT_HOSTNAME;
  const tempDir = mkdtempSync(join(tmpdir(), "yuki-blood-relay-"));
  const readyFile = join(tempDir, "relay-ready.json");
  const args = buildRelayArgs(options, hostname, tempDir, readyFile);

  const child = spawn(bin, args, {
    env: buildSpawnEnv(options.env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let combined = "";
  let exitResult: ExitResult | undefined = undefined;
  child.stdout.on("data", (chunk: Buffer) => {
    combined += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    combined += chunk.toString("utf8");
  });
  const exited = new Promise<ExitResult>((resolve) => {
    child.once("exit", (code, signal) => {
      exitResult = { code, signal };
      resolve(exitResult);
    });
  });

  let ready: ReadyPayload | undefined = undefined;
  try {
    ready = await waitForReadyFile(
      readyFile,
      () => exitResult,
      () => combined,
    );
  } catch (error) {
    await stopChild(child, exited);
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }

  let stopped = false;
  const readyUrl = ready.url;
  const fetchStats = async (): Promise<BloodRelayStats> => {
    const res = await fetch(`${readyUrl}/stats`);
    if (!res.ok) {
      throw new Error(
        `GET ${readyUrl}/stats failed with HTTP ${String(res.status)}`,
      );
    }
    const body: unknown = await res.json();
    return parseStatsPayload(body);
  };

  return {
    port: ready.port,
    hostname: ready.hostname,
    url: readyUrl,
    wsUrl: ready.wsUrl,
    pid: child.pid ?? 0,
    stats: fetchStats,
    async hosts(): Promise<number> {
      const current = await fetchStats();
      return current.hosts;
    },
    async activeSplices(): Promise<number> {
      const current = await fetchStats();
      return current.activeSplices;
    },
    output: () => combined,
    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        await stopChild(child, exited);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}
