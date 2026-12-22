/*
 * Local SessionBroker client (`LocalDaemon`): hosts primary-machine agent sessions
 * in a detached local daemon process (reusing `@yuki/remote/daemon` with `build: "host"`),
 * connected directly over Unix domain socket / Windows named pipe without SSH or `relay`.
 *
 * Lifecycle:
 * - On host startup, `tryConnectExisting()` immediately attaches to an already-running broker
 *   left by a previous host so running local tasks, chats, and background subagents rejoin.
 * - If no broker is running yet, the broker is spawned lazily on the first local session open
 *   (`ensureConnected()`), keeping host startup instant and tests that never run local agents
 *   completely free of background processes.
 * - On host stop (`detach()`), only the client socket closes; the broker and all local agent
 *   sessions continue running untouched until finished or reaped after `unattendedMs`/`idleMs`.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SqliteMcpIdempotency } from "../mcp/idempotency";
import type { Store } from "../store";
import {
  RemoteProgram,
  type RemoteSession,
  type SocketRemoteOptions,
} from "../ssh/remote";
import { RemoteRuntimes } from "../ssh/runtimes";
import { localBrokerPaths } from "./broker-main";

export interface LocalDaemonOptions {
  /** Override broker root directory (default `<dataDir>/local-daemon`). */
  readonly root?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly unattendedMs?: number | undefined;
  readonly retainBytes?: number | undefined;
  readonly journalBytes?: number | undefined;
  readonly mcpHoldMs?: number | undefined;
  /** Optional CJS runtime module forwarded to `--with-runtimes` (for integration tests). */
  readonly withRuntimes?: string | undefined;
  /** Socket/hello timeouts (shortened in tests). */
  readonly remote?: SocketRemoteOptions | undefined;
}

export interface LocalDaemonDeps {
  readonly dataDir: string;
  readonly primaryId: string;
  readonly store: Store;
  readonly warn: (message: string) => void;
  readonly now?: (() => number) | undefined;
  readonly options?: LocalDaemonOptions | undefined;
}

const hereDir = dirname(fileURLToPath(import.meta.url));
const hostRootDir = resolve(hereDir, "..", "..");
const brokerEntry = join(hereDir, "broker-main.ts");
const tsxLoader = (() => {
  try {
    return pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  } catch {
    return "tsx";
  }
})();

function dialSocket(socketPath: string, timeoutMs = 2_000): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`timed out connecting to ${socketPath}`));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

export class LocalDaemon {
  readonly machineId: string;
  readonly root: string;
  readonly socketPath: string;
  readonly runtimes: RemoteRuntimes;
  readonly #options: LocalDaemonOptions;
  readonly #warn: (message: string) => void;
  readonly #sessions = new Map<string, RemoteSession>();
  readonly #listeners = new Set<() => void>();
  #program: RemoteProgram | null = null;
  #connecting: Promise<RemoteProgram> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #closing = false;

  constructor(deps: LocalDaemonDeps) {
    this.machineId = deps.primaryId;
    this.#options = deps.options ?? {};
    this.#warn = deps.warn;
    this.root = this.#options.root ?? join(deps.dataDir, "local-daemon");
    this.socketPath = localBrokerPaths(this.root).socket;
    const idempotency = new SqliteMcpIdempotency(deps.store, deps.now);
    idempotency.sweep();
    this.runtimes = new RemoteRuntimes(deps.primaryId, {
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      idempotency,
    });
  }

  /** Whether a client connection to the local broker is currently open. */
  get connected(): boolean {
    return this.#program !== null;
  }

  /** Current connected program, or null if not yet connected (lazy startup). */
  get program(): RemoteProgram | null {
    return this.#program;
  }

  /** Standing for recovery/rejoin: `"online"` if connected, `"down"` if no broker is alive on startup. */
  standing(): "online" | "trying" | "down" {
    if (this.#program !== null) return "online";
    if (this.#connecting !== null) return "trying";
    return "down";
  }

  /** Subscribe to broker connection transitions. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Attempt to attach to an already-running local broker (from a previous host instance)
   * without spawning a new one. Returns true if an existing broker was joined.
   */
  async tryConnectExisting(): Promise<boolean> {
    if (this.#program !== null) return true;
    if (process.platform !== "win32" && !existsSync(this.socketPath)) {
      return false;
    }
    try {
      const socket = await dialSocket(this.socketPath, 1_500);
      const program = await RemoteProgram.openSocket(
        socket,
        this.#options.remote,
        this.#sessions,
      );
      this.#bind(program);
      return true;
    } catch {
      return false;
    }
  }

  /** Ensure the local SessionBroker is running and connected, spawning it detached if needed. */
  async ensureConnected(): Promise<RemoteProgram> {
    if (this.#program !== null) return this.#program;
    if (this.#connecting !== null) return await this.#connecting;
    this.#connecting = this.#connectOrSpawn().finally(() => {
      this.#connecting = null;
    });
    return await this.#connecting;
  }

  /** Close only the host's client connection, leaving the broker and all local sessions alive. */
  detach(): void {
    this.#closing = true;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    const program = this.#program;
    this.#program = null;
    program?.close();
  }

  /** Explicitly stop the detached broker process (used by tests and explicit teardown). */
  async stopBroker(force = true): Promise<void> {
    this.#closing = true;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    try {
      const program =
        this.#program ??
        ((await this.tryConnectExisting()) ? this.#program : null);
      if (program !== null) {
        await program
          .request("daemon.stop", { force }, 10_000)
          .catch(() => undefined);
        program.close();
      }
    } finally {
      this.#program = null;
    }
  }

  async #connectOrSpawn(): Promise<RemoteProgram> {
    try {
      const socket = await dialSocket(this.socketPath, 1_000);
      const program = await RemoteProgram.openSocket(
        socket,
        this.#options.remote,
        this.#sessions,
      );
      this.#bind(program);
      return program;
    } catch {
      // No broker listening yet; spawn a detached one.
    }
    this.#spawnBroker();
    const deadline = Date.now() + 20_000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (this.#closing) {
        throw new Error(
          "local session broker connection cancelled during stop",
        );
      }
      try {
        const socket = await dialSocket(this.socketPath, 1_000);
        const program = await RemoteProgram.openSocket(
          socket,
          this.#options.remote,
          this.#sessions,
        );
        this.#bind(program);
        return program;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error(
      `local session broker did not become ready on ${this.socketPath}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  #spawnBroker(): void {
    const args: string[] = [
      ...(brokerEntry.endsWith(".ts") ? ["--import", tsxLoader] : []),
      brokerEntry,
      "--root",
      this.root,
      ...(this.#options.idleMs === undefined
        ? []
        : ["--idle-ms", String(this.#options.idleMs)]),
      ...(this.#options.unattendedMs === undefined
        ? []
        : ["--unattended-ms", String(this.#options.unattendedMs)]),
      ...(this.#options.retainBytes === undefined
        ? []
        : ["--retain-bytes", String(this.#options.retainBytes)]),
      ...(this.#options.journalBytes === undefined
        ? []
        : ["--journal-bytes", String(this.#options.journalBytes)]),
      ...(this.#options.mcpHoldMs === undefined
        ? []
        : ["--mcp-hold-ms", String(this.#options.mcpHoldMs)]),
      ...(this.#options.withRuntimes === undefined
        ? []
        : ["--with-runtimes", this.#options.withRuntimes]),
    ];
    const child = spawn(process.execPath, args, {
      cwd: hostRootDir,
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref();
  }

  #bind(program: RemoteProgram): void {
    this.#program = program;
    this.runtimes.joinedBy(program);
    program.onEnd((end) => {
      if (this.#program !== program) return;
      this.#program = null;
      this.#notify();
      if (!this.#closing) {
        this.#warn(
          `[local-daemon] disconnected (${end.why}); scheduling reconnect`,
        );
        this.#scheduleReconnect();
      }
    });
    this.#notify();
  }

  #scheduleReconnect(delayMs = 500): void {
    if (this.#closing || this.#reconnectTimer !== undefined) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closing || this.#program !== null) return;
      void this.ensureConnected()
        .then((program) => program.reattach())
        .catch((error: unknown) => {
          this.#warn(
            `[local-daemon] reconnect failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.#scheduleReconnect(Math.min(delayMs * 2, 10_000));
        });
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
