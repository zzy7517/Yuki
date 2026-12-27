/*
 * Local SessionBroker client (`LocalDaemon`): hosts primary-machine agent sessions
 * in a detached local daemon process (reusing `@yuki/remote/daemon` with `build: "host"`),
 * connected directly over Unix domain socket / Windows named pipe without SSH or `relay`.
 *
 * Dual-generation upgrade lifecycle:
 * - Each host build has a deterministic `fingerprint` and its own isolated broker root
 *   `<baseRoot>/gen-<fingerprint>/`, indexed in `<baseRoot>/generations.json`.
 * - On host startup, `tryConnectExisting()` probes all recorded/discovered broker roots
 *   (plus the legacy Phase-2 root `<baseRoot>`):
 *     * A broker matching `this.fingerprint` becomes the active (current) generation.
 *     * Any older-generation broker that still has live sessions or unread output is attached
 *       as a draining legacy generation (`#legacy`), keeping old sessions running to completion.
 *     * Any older-generation broker that is already idle and read is stopped gracefully via
 *       `daemon.stop({ ifIdle: true })` and its empty directory is cleaned up.
 * - Brand-new sessions ALWAYS open on the current generation (`ensureConnected()` -> `runtimes`).
 * - Existing sessions still running on a draining legacy broker are routed there by
 *   `runtimesForSession(nativeId)`. Once every session on a legacy broker finishes and is read,
 *   the legacy broker is stopped via `daemon.stop({ ifIdle: true })` and removed automatically.
 * - On host stop (`detach()`), only the client sockets close; all broker generations and active
 *   local agent sessions keep running untouched.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SqliteMcpIdempotency } from "../mcp/idempotency";
import type { Store } from "@yuki/host-core/store";
import {
  RemoteProgram,
  type RemoteSession,
  type SocketRemoteOptions,
} from "../ssh/remote";
import { RemoteRuntimes } from "../ssh/runtimes";
import { defaultBrokerFingerprint, localBrokerPaths } from "./broker-main";

export interface LocalDaemonOptions {
  /** Override base directory holding broker generations (default `<dataDir>/local-daemon`). */
  readonly root?: string | undefined;
  /** Override build/generation fingerprint (default derived from broker/runtime build). */
  readonly fingerprint?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly unattendedMs?: number | undefined;
  readonly retainBytes?: number | undefined;
  readonly journalBytes?: number | undefined;
  readonly mcpHoldMs?: number | undefined;
  /** Whether the local broker captures the user's login shell PATH/env (defaults to true on packaged non-Windows apps). */
  readonly loginShell?: boolean | undefined;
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

interface GenerationRecord {
  readonly fingerprint: string;
  readonly root: string;
  readonly socket: string;
  readonly pid: number;
  readonly startedAt: number;
}

interface GenerationsFile {
  readonly current: string;
  readonly generations: Record<string, GenerationRecord>;
}

interface LegacyGeneration {
  readonly fingerprint: string;
  readonly root: string;
  readonly socketPath: string;
  readonly isLegacySingleRoot: boolean;
  readonly program: RemoteProgram;
  readonly runtimes: RemoteRuntimes;
  readonly sessions: Map<string, RemoteSession>;
  readonly knownSessionIds: Set<string>;
  readonly offClosed: () => void;
  drainTimer: ReturnType<typeof setInterval> | undefined;
  draining: boolean;
}

const hereDir = dirname(fileURLToPath(import.meta.url));
const hostRootDir = resolve(hereDir, "..", "..");
const brokerEntry = join(hereDir, "broker-main.ts");
const tsxLoader = ((): string => {
  try {
    return pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  } catch {
    return "tsx";
  }
})();

const GENERATIONS_FILE = "generations.json";
const DRAIN_POLL_MS = 500;

function sanitizeFingerprint(raw: string): string {
  const clean = raw.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
  return clean.length > 0 ? clean : "default";
}

function dialSocket(socketPath: string, timeoutMs = 2000): Promise<Socket> {
  return new Promise<Socket>((resolveSocket, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(new Error(`timed out connecting to ${socketPath}`));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveSocket(socket);
    });
    socket.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

function hasRemainingWork(
  sessions: readonly { live: boolean; unread?: boolean | undefined }[],
): boolean {
  return sessions.some((one) => one.live || one.unread === true);
}

export class LocalDaemon {
  readonly machineId: string;
  /** Base directory containing `generations.json` and `gen-<fingerprint>/` roots. */
  readonly baseRoot: string;
  /** Generation fingerprint of this host build. */
  readonly fingerprint: string;
  /** Root directory of the current generation's broker (`<baseRoot>/gen-<fingerprint>`). */
  readonly root: string;
  /** Socket / named-pipe path of the current generation's broker. */
  readonly socketPath: string;
  /** Current generation's `RemoteRuntimes` (all newly opened sessions route here). */
  readonly runtimes: RemoteRuntimes;
  readonly #options: LocalDaemonOptions;
  readonly #warn: (message: string) => void;
  readonly #now: (() => number) | undefined;
  readonly #idempotency: SqliteMcpIdempotency;
  readonly #sessions = new Map<string, RemoteSession>();
  readonly #knownCurrentSessionIds = new Set<string>();
  readonly #legacy = new Map<string, LegacyGeneration>();
  readonly #listeners = new Set<() => void>();
  #program: RemoteProgram | null = null;
  #connecting: Promise<RemoteProgram> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #needsReattach = false;
  #closing = false;

  constructor(deps: LocalDaemonDeps) {
    this.machineId = deps.primaryId;
    this.#options = deps.options ?? {};
    this.#warn = deps.warn;
    this.#now = deps.now;
    this.baseRoot = resolve(
      this.#options.root ?? join(deps.dataDir, "local-daemon"),
    );
    this.fingerprint = sanitizeFingerprint(
      this.#options.fingerprint ?? defaultBrokerFingerprint(),
    );
    this.root = join(this.baseRoot, `gen-${this.fingerprint}`);
    this.socketPath = localBrokerPaths(this.root).socket;
    this.#idempotency = new SqliteMcpIdempotency(deps.store, deps.now);
    this.#idempotency.sweep();
    this.runtimes = new RemoteRuntimes(deps.primaryId, {
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      idempotency: this.#idempotency,
    });
  }

  /** Whether the current generation OR any draining legacy broker is connected. */
  get connected(): boolean {
    return this.#program !== null || this.#legacy.size > 0;
  }

  /** Whether the current generation's broker specifically is connected. */
  get currentConnected(): boolean {
    return this.#program !== null;
  }

  /** Current generation's connected program, or null if not yet spawned/connected. */
  get program(): RemoteProgram | null {
    return this.#program;
  }

  /** Active draining legacy generations currently held until their sessions finish. */
  legacyGenerations(): readonly {
    fingerprint: string;
    pid: number;
    root: string;
  }[] {
    return [...this.#legacy.values()].map((slot) => ({
      fingerprint: slot.fingerprint,
      pid: slot.program.hello.pid,
      root: slot.root,
    }));
  }

  /** Whether `remote` belongs to an older draining broker generation. */
  isDrainingRuntimes(remote: RemoteRuntimes | null | undefined): boolean {
    if (remote === null || remote === undefined) {
      return false;
    }
    for (const slot of this.#legacy.values()) {
      if (slot.runtimes === remote) {
        return true;
      }
    }
    return false;
  }

  /** All connected `RemoteRuntimes` across current and draining legacy generations. */
  allRuntimes(): readonly RemoteRuntimes[] {
    const out: RemoteRuntimes[] = [];
    if (this.#program !== null) {
      out.push(this.runtimes);
    }
    for (const slot of this.#legacy.values()) {
      out.push(slot.runtimes);
    }
    return out;
  }

  /** All connected `RemoteProgram` clients across current and draining legacy generations. */
  allPrograms(): readonly RemoteProgram[] {
    const out: RemoteProgram[] = [];
    if (this.#program !== null) {
      out.push(this.#program);
    }
    for (const slot of this.#legacy.values()) {
      out.push(slot.program);
    }
    return out;
  }

  /**
   * Resolve which broker generation holds `nativeId` (for `resumeTask` / `resumeChat`).
   * Checks live mirrors and discovered session IDs across current and draining legacy brokers.
   */
  runtimesForSession(nativeId: string | null | undefined): RemoteRuntimes {
    if (nativeId !== undefined && nativeId !== null && nativeId !== "") {
      if (
        this.#program !== null &&
        (this.runtimes.mirrorOf(nativeId) !== undefined ||
          this.#knownCurrentSessionIds.has(nativeId))
      ) {
        return this.runtimes;
      }
      for (const slot of this.#legacy.values()) {
        if (
          slot.runtimes.mirrorOf(nativeId) !== undefined ||
          slot.knownSessionIds.has(nativeId)
        ) {
          return slot.runtimes;
        }
      }
      // If current isn't connected yet and a single legacy generation is connected, try it.
      if (this.#program === null && this.#legacy.size === 1) {
        return [...this.#legacy.values()][0]!.runtimes;
      }
    }
    return this.runtimes;
  }

  /** Standing for recovery/rejoin: `"online"` if any broker (current or legacy) is connected. */
  standing(): "online" | "trying" | "down" {
    if (this.#program !== null || this.#legacy.size > 0) {
      return "online";
    }
    if (this.#connecting !== null) {
      return "trying";
    }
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
   * Attempt to attach to any already-running local broker(s) left by a previous host instance
   * without spawning a new one:
   * - Matching `this.fingerprint` -> bound as current generation.
   * - Older generation with live or unread sessions -> bound as draining legacy generation.
   * - Older generation with no live/unread sessions -> stopped gracefully and cleaned up.
   * Returns true if at least one existing broker (current or legacy) was joined.
   */
  async tryConnectExisting(): Promise<boolean> {
    let joined = this.#program !== null || this.#legacy.size > 0;
    const candidates = this.#discoverCandidates();
    for (const candidate of candidates) {
      if (this.#closing) {
        break;
      }
      if (
        candidate.fingerprint === this.fingerprint &&
        this.#program !== null
      ) {
        continue;
      }
      if (
        candidate.fingerprint !== this.fingerprint &&
        (this.#legacy.has(candidate.fingerprint) ||
          this.#hasLegacyRoot(candidate.root))
      ) {
        continue;
      }
      if (process.platform !== "win32" && !existsSync(candidate.socketPath)) {
        if (
          !candidate.isLegacySingleRoot &&
          candidate.fingerprint !== this.fingerprint
        ) {
          this.#removeStaleDir(candidate.root);
        }
        continue;
      }
      const sessions =
        candidate.fingerprint === this.fingerprint
          ? this.#sessions
          : new Map<string, RemoteSession>();
      let program: RemoteProgram;
      try {
        const socket = await dialSocket(candidate.socketPath, 1500);
        program = await RemoteProgram.openSocket(
          socket,
          this.#options.remote,
          sessions,
        );
      } catch {
        if (
          !candidate.isLegacySingleRoot &&
          candidate.fingerprint !== this.fingerprint
        ) {
          this.#removeStaleDir(candidate.root);
        }
        continue;
      }
      const actualFp = sanitizeFingerprint(
        program.hello.sha256 || candidate.fingerprint,
      );
      if (
        candidate.fingerprint === this.fingerprint ||
        (!candidate.isLegacySingleRoot && actualFp === this.fingerprint)
      ) {
        if (this.#program !== null) {
          program.close();
          joined = true;
          continue;
        }
        this.#bindCurrent(program);
        try {
          const status = await this.runtimes.sessionsOf();
          for (const one of status) {
            this.#knownCurrentSessionIds.add(one.sessionId);
          }
        } catch {
          // Non-fatal: mirrors still resolve on resume.
        }
        joined = true;
        continue;
      }
      // Older generation broker: inspect whether it still holds any active or unread work.
      const legacyRuntimes = new RemoteRuntimes(this.machineId, {
        warn: this.#warn,
        ...(this.#now === undefined ? {} : { now: this.#now }),
        idempotency: this.#idempotency,
      });
      legacyRuntimes.joinedBy(program);
      let status: readonly {
        sessionId: string;
        live: boolean;
        unread?: boolean | undefined;
      }[];
      try {
        status = await legacyRuntimes.sessionsOf();
      } catch {
        program.close();
        continue;
      }
      if (!hasRemainingWork(status)) {
        // Already idle & read: gracefully retire this older generation immediately.
        await program
          .request("daemon.stop", { ifIdle: true }, 5000)
          .catch(() => undefined);
        program.close();
        if (!candidate.isLegacySingleRoot) {
          this.#removeStaleDir(candidate.root);
        }
        continue;
      }
      const key = candidate.isLegacySingleRoot
        ? `legacy-${actualFp}`
        : candidate.fingerprint;
      if (this.#legacy.has(key) || this.#hasLegacyRoot(candidate.root)) {
        program.close();
        joined = true;
        continue;
      }
      const knownSessionIds = new Set(status.map((one) => one.sessionId));
      const slot: LegacyGeneration = {
        fingerprint: key,
        root: candidate.root,
        socketPath: candidate.socketPath,
        isLegacySingleRoot: candidate.isLegacySingleRoot,
        program,
        runtimes: legacyRuntimes,
        sessions,
        knownSessionIds,
        offClosed: legacyRuntimes.onClosed(() => {
          void this.#tryDrainLegacy(key);
        }),
        drainTimer: undefined,
        draining: false,
      };
      slot.drainTimer = setInterval(() => {
        void this.#tryDrainLegacy(key);
      }, DRAIN_POLL_MS);
      slot.drainTimer.unref?.();
      program.onEnd(() => {
        this.#dropLegacy(key, true);
      });
      this.#legacy.set(key, slot);
      joined = true;
    }
    this.#writeGenerationsFile();
    if (joined) {
      this.#notify();
    }
    return joined;
  }

  /** Ensure the current generation's SessionBroker is running and connected, spawning it detached if needed. */
  async ensureConnected(): Promise<RemoteProgram> {
    if (this.#program !== null) {
      return this.#program;
    }
    if (this.#connecting !== null) {
      return this.#connecting;
    }
    this.#connecting = this.#connectOrSpawn().finally(() => {
      this.#connecting = null;
      if (this.#program === null && this.#legacy.size === 0) {
        this.#notify();
      }
    });
    return this.#connecting;
  }

  /** Close only the host's client sockets (current + legacy), leaving all brokers and sessions alive. */
  detach(): void {
    this.#closing = true;
    this.#needsReattach = false;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    const program = this.#program;
    this.#program = null;
    program?.close();
    for (const [key, slot] of [...this.#legacy]) {
      this.#clearLegacySlot(key, slot, false);
      slot.program.close();
    }
  }

  /** Explicitly stop all broker generations (current + legacy; used by tests and explicit teardown). */
  async stopBroker(force = true): Promise<void> {
    this.#closing = true;
    this.#needsReattach = false;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    try {
      // Stop current generation.
      const current =
        this.#program ?? (await this.#dialCurrent().catch(() => null));
      if (current !== null) {
        await current
          .request("daemon.stop", { force }, 10_000)
          .catch(() => undefined);
        current.close();
      }
      // Stop all attached legacy generations.
      await Promise.all(
        [...this.#legacy.entries()].map(async ([key, slot]) => {
          this.#clearLegacySlot(key, slot, false);
          await slot.program
            .request("daemon.stop", { force }, 10_000)
            .catch(() => undefined);
          slot.program.close();
        }),
      );
      // Also stop any unattached discovered brokers under baseRoot so tests leave zero processes.
      for (const candidate of this.#discoverCandidates()) {
        if (process.platform !== "win32" && !existsSync(candidate.socketPath)) {
          continue;
        }
        try {
          const socket = await dialSocket(candidate.socketPath, 500);
          const program = await RemoteProgram.openSocket(
            socket,
            this.#options.remote,
          );
          await program
            .request("daemon.stop", { force }, 5000)
            .catch(() => undefined);
          program.close();
        } catch {
          // Already gone.
        }
      }
    } finally {
      this.#program = null;
    }
  }

  /** Prompt an immediate drain check on a legacy generation (e.g. after a session is released). */
  triggerDrain(remote?: RemoteRuntimes | null): void {
    for (const [key, slot] of this.#legacy) {
      if (remote !== undefined && remote !== null && slot.runtimes !== remote) {
        continue;
      }
      void this.#tryDrainLegacy(key);
    }
  }

  async #dialCurrent(): Promise<RemoteProgram> {
    const socket = await dialSocket(this.socketPath, 1000);
    return RemoteProgram.openSocket(
      socket,
      this.#options.remote,
      this.#sessions,
    );
  }

  async #connectOrSpawn(): Promise<RemoteProgram> {
    try {
      const program = await this.#dialCurrent();
      this.#bindCurrent(program);
      this.#writeGenerationsFile();
      return program;
    } catch {
      // Current generation broker not listening yet; spawn a detached one.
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
        const program = await this.#dialCurrent();
        this.#bindCurrent(program);
        this.#writeGenerationsFile();
        return program;
      } catch (error) {
        lastError = error;
        await new Promise((resolveDelay) => {
          setTimeout(resolveDelay, 100);
        });
      }
    }
    throw new Error(
      `local session broker did not become ready on ${this.socketPath}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  #spawnBroker(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const useLoginShell =
      this.#options.loginShell === true ||
      (this.#options.loginShell !== false &&
        process.platform !== "win32" &&
        process.env.YUKI_PACKAGED === "1");
    const args: string[] = [
      ...(brokerEntry.endsWith(".ts") ? ["--import", tsxLoader] : []),
      brokerEntry,
      "--root",
      this.root,
      "--fingerprint",
      this.fingerprint,
      ...(useLoginShell ? ["--login-shell"] : []),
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

  #bindCurrent(program: RemoteProgram): void {
    this.#program = program;
    this.runtimes.joinedBy(program);
    program.onEnd((end) => {
      if (this.#program !== program) {
        return;
      }
      this.#program = null;
      this.#notify();
      if (!this.#closing) {
        this.#warn(
          `[local-daemon] disconnected (${end.why}); scheduling reconnect`,
        );
        this.#needsReattach = true;
        this.#scheduleReconnect();
      }
    });
    this.#notify();
  }

  #scheduleReconnect(delayMs = 500): void {
    if (this.#closing || this.#reconnectTimer !== undefined) {
      return;
    }
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closing) {
        return;
      }
      if (this.#program !== null && !this.#needsReattach) {
        return;
      }
      void this.ensureConnected()
        .then(async (program) => {
          await program.reattach();
          if (this.#program === program) {
            this.#needsReattach = false;
          }
        })
        .catch((error: unknown) => {
          this.#warn(
            `[local-daemon] reconnect failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.#scheduleReconnect(Math.min(delayMs * 2, 10_000));
        });
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #hasLegacyRoot(root: string): boolean {
    for (const slot of this.#legacy.values()) {
      if (slot.root === root) {
        return true;
      }
    }
    return false;
  }

  async #tryDrainLegacy(key: string): Promise<void> {
    if (this.#closing) {
      return;
    }
    const slot = this.#legacy.get(key);
    if (slot === undefined || slot.draining) {
      return;
    }
    slot.draining = true;
    try {
      const status = await slot.runtimes.sessionsOf();
      if (this.#closing || this.#legacy.get(key) !== slot) {
        return;
      }
      if (hasRemainingWork(status)) {
        return;
      }
      // Atomic idle-checked stop: refuses with `busy` if any work started concurrently.
      await slot.program.request("daemon.stop", { ifIdle: true }, 5000);
      this.#dropLegacy(key, true);
      slot.program.close();
    } catch {
      // Either still busy (`ErrorCode.busy`) or already disconnected; retry next poll/close.
    } finally {
      slot.draining = false;
    }
  }

  #clearLegacySlot(
    key: string,
    slot: LegacyGeneration,
    cleanupDir: boolean,
  ): void {
    if (this.#legacy.get(key) !== slot) {
      return;
    }
    this.#legacy.delete(key);
    slot.offClosed();
    if (slot.drainTimer !== undefined) {
      clearInterval(slot.drainTimer);
      slot.drainTimer = undefined;
    }
    if (cleanupDir && !slot.isLegacySingleRoot) {
      this.#removeStaleDir(slot.root);
    }
  }

  #dropLegacy(key: string, cleanupDir: boolean): void {
    const slot = this.#legacy.get(key);
    if (slot === undefined) {
      return;
    }
    this.#clearLegacySlot(key, slot, cleanupDir);
    this.#writeGenerationsFile();
    this.#notify();
  }

  #discoverCandidates(): {
    fingerprint: string;
    root: string;
    socketPath: string;
    isLegacySingleRoot: boolean;
  }[] {
    const byRoot = new Map<
      string,
      {
        fingerprint: string;
        root: string;
        socketPath: string;
        isLegacySingleRoot: boolean;
      }
    >();
    const add = (
      fingerprint: string,
      rootDir: string,
      socketPath?: string,
      isLegacySingleRoot = false,
    ): void => {
      const resolvedRoot = resolve(rootDir);
      if (byRoot.has(resolvedRoot)) {
        return;
      }
      byRoot.set(resolvedRoot, {
        fingerprint,
        root: resolvedRoot,
        socketPath: socketPath ?? localBrokerPaths(resolvedRoot).socket,
        isLegacySingleRoot,
      });
    };
    // 1. Always check current generation first.
    add(this.fingerprint, this.root, this.socketPath, false);
    // 2. Read recorded generations from `generations.json`.
    const file = this.#readGenerationsFile();
    if (file !== null) {
      for (const rec of Object.values(file.generations)) {
        if (
          typeof rec.root === "string" &&
          typeof rec.fingerprint === "string"
        ) {
          add(rec.fingerprint, rec.root, rec.socket, false);
        }
      }
    }
    // 3. Scan `<baseRoot>/gen-*` directories (handles crash before index flush).
    if (existsSync(this.baseRoot)) {
      try {
        for (const name of readdirSync(this.baseRoot)) {
          if (!name.startsWith("gen-")) {
            continue;
          }
          const fp = name.slice("gen-".length);
          if (!fp) {
            continue;
          }
          add(fp, join(this.baseRoot, name), undefined, false);
        }
      } catch {
        // Ignore transient directory scan errors.
      }
    }
    // 4. Backward compatibility: Phase-2 single-socket broker directly under `<baseRoot>`.
    const legacySingleSocket = localBrokerPaths(this.baseRoot).socket;
    if (process.platform === "win32" || existsSync(legacySingleSocket)) {
      add("legacy", this.baseRoot, legacySingleSocket, true);
    }
    return [...byRoot.values()];
  }

  #readGenerationsFile(): GenerationsFile | null {
    const filePath = join(this.baseRoot, GENERATIONS_FILE);
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<GenerationsFile>;
      if (
        typeof parsed.current !== "string" ||
        typeof parsed.generations !== "object" ||
        parsed.generations === null
      ) {
        return null;
      }
      return parsed as GenerationsFile;
    } catch {
      return null;
    }
  }

  #writeGenerationsFile(): void {
    const generations: Record<string, GenerationRecord> = {};
    if (this.#program !== null) {
      generations[this.fingerprint] = {
        fingerprint: this.fingerprint,
        root: this.root,
        socket: this.socketPath,
        pid: this.#program.hello.pid,
        startedAt: Date.now(),
      };
    }
    for (const slot of this.#legacy.values()) {
      if (slot.isLegacySingleRoot) {
        continue;
      }
      generations[slot.fingerprint] = {
        fingerprint: slot.fingerprint,
        root: slot.root,
        socket: slot.socketPath,
        pid: slot.program.hello.pid,
        startedAt: Date.now(),
      };
    }
    if (Object.keys(generations).length === 0 && !existsSync(this.baseRoot)) {
      return;
    }
    try {
      mkdirSync(this.baseRoot, { recursive: true, mode: 0o700 });
      const filePath = join(this.baseRoot, GENERATIONS_FILE);
      const part = `${filePath}.${process.pid}.part`;
      const payload: GenerationsFile = {
        current: this.fingerprint,
        generations,
      };
      writeFileSync(part, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(part, filePath);
    } catch {
      // Best-effort metadata index; directory scan always provides fallback discovery.
    }
  }

  #removeStaleDir(dir: string, attemptsLeft = 10): void {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Broker may still be releasing handles or unlinking its socket during exit.
    }
    if (attemptsLeft > 0 && existsSync(dir)) {
      const timer = setTimeout(() => {
        this.#removeStaleDir(dir, attemptsLeft - 1);
      }, 50);
      timer.unref?.();
    }
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
