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
import {
  defaultBloodServerBin,
  resolveBloodServerBinary as resolveBloodBrokerBinary,
} from "../blood-server";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve as resolvePath } from "node:path";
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
import {
  isBloodAcpAdapterRuntime,
  resolveHostBloodAdapterLaunch,
  resolveRuntimeAdapterMode,
  type RuntimeAdapterRoutingConfig,
} from "../runtime-adapters";
import { defaultBrokerFingerprint, localBrokerPaths } from "./broker-main";

export { resolveBloodServerBinary as resolveBloodBrokerBinary } from "../blood-server";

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
  /**
   * Broker backend selection: `"auto"` (default; Blood on Linux x64 when `yuki-server` is
   * present, clean Node fallback otherwise), `"blood"` (fail-closed), or `"node"` (emergency
   * rollback). Can also be set via `YUKI_BROKER_BACKEND=node|blood|auto`.
   */
  readonly backend?: BrokerBackendMode | undefined;
  /** Explicit path to the compiled `yuki-server` native binary (for Blood broker mode). */
  readonly bloodServerBin?: string | undefined;
  /** Optional ACP CLI command used by Blood Native ACP runtimes (`acp` / `acp.*`). */
  readonly acpCommand?: string | undefined;
  /** Optional ACP CLI arguments forwarded when launching Blood Native ACP runtimes. */
  readonly acpArgs?: readonly string[] | undefined;
  /** Optional Blood ACP / Lody external adapter routing configuration (`runtime-adapters.ts`). */
  readonly runtimeAdapters?: RuntimeAdapterRoutingConfig | undefined;
  /** Optional per-client unacknowledged record window forwarded to `yuki-server broker`. */
  readonly ackWindow?: number | undefined;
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
const hostRootDir = resolvePath(hereDir, "..", "..");
const repoRootDir = resolvePath(hostRootDir, "..", "..");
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

export type BrokerBackendMode = "node" | "blood" | "auto";

export type ResolvedBrokerBackend =
  | { readonly kind: "blood"; readonly bin: string }
  | { readonly kind: "node" };

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/** Blood local broker auto-cutover is verified on Linux x64; other platforms keep clean Node fallback under `auto`. */
export function bloodBrokerAutoSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return platform === "linux" && arch === "x64";
}

/**
 * Resolves the local broker backend using the cutover policy:
 * - Explicit `options.backend` > `YUKI_BROKER_BACKEND` > explicit `options.bloodServerBin` > `"auto"`.
 * - `"node"`: forces Node SessionBroker (emergency rollback switch).
 * - `"blood"`: fail-closed; throws on Windows or when `yuki-server` is missing.
 * - `"auto"`: selects Blood `yuki-server broker` on `linux/x64` when `yuki-server` exists
 *   (and no Node-only `--with-runtimes` CJS fixture is injected); falls back cleanly to Node
 *   on non-Linux-x64 platforms or clean checkouts without `yuki-server`.
 */
export function resolveBrokerBackend(
  options: LocalDaemonOptions = {},
  context?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly arch?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
): ResolvedBrokerBackend {
  const platform = context?.platform ?? process.platform;
  const arch = context?.arch ?? process.arch;
  const env = context?.env ?? process.env;

  const envBackend = nonEmpty(env.YUKI_BROKER_BACKEND);
  let requested: BrokerBackendMode = "auto";
  if (options.backend !== undefined) {
    requested = options.backend;
  } else if (envBackend !== undefined) {
    if (
      envBackend !== "blood" &&
      envBackend !== "auto" &&
      envBackend !== "node"
    ) {
      throw new Error(
        `Invalid YUKI_BROKER_BACKEND=${JSON.stringify(envBackend)}; expected "node", "blood", or "auto"`,
      );
    }
    requested = envBackend;
  } else if (nonEmpty(options.bloodServerBin) !== undefined) {
    requested = "blood";
  }

  if (requested === "node") {
    return { kind: "node" };
  }
  if (platform === "win32") {
    if (requested === "blood") {
      throw new Error(
        "Blood local broker is not supported on Windows; use YUKI_BROKER_BACKEND=node or backend: 'node'",
      );
    }
    return { kind: "node" };
  }
  if (requested === "auto") {
    if (!bloodBrokerAutoSupported(platform, arch)) {
      return { kind: "node" };
    }
    if (options.withRuntimes !== undefined) {
      return { kind: "node" };
    }
  }
  const bin = resolveBloodBrokerBinary(options.bloodServerBin, env, platform);
  if (bin !== null) {
    return { kind: "blood", bin };
  }
  if (requested === "blood") {
    throw new Error(
      `Blood local broker binary not found (checked options.bloodServerBin, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin()})`,
    );
  }
  return { kind: "node" };
}

function defaultBloodBrokerFingerprint(bin: string): string {
  const override = nonEmpty(process.env.YUKI_BROKER_FINGERPRINT);
  if (override !== undefined) {
    return override.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 32);
  }
  const hash = createHash("sha256");
  hash.update("blood-broker\0");
  try {
    if (statSync(bin).isFile()) {
      hash.update(readFileSync(bin));
    } else {
      hash.update(bin);
    }
  } catch {
    hash.update(bin);
  }
  return `blood-${hash.digest("hex").slice(0, 12)}`;
}

function sanitizeFingerprint(raw: string): string {
  const clean = raw.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
  return clean.length > 0 ? clean : "default";
}

async function dialSocket(
  socketPath: string,
  timeoutMs = 2000,
): Promise<Socket> {
  const connected = await new Promise<Socket>((resolve, reject) => {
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
      resolve(socket);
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
  return connected;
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
  readonly #backend: ResolvedBrokerBackend;
  readonly #warn: (message: string) => void;
  readonly #now: (() => number) | undefined;
  readonly #idempotency: SqliteMcpIdempotency;
  readonly #sessions = new Map<string, RemoteSession>();
  readonly #knownCurrentSessionIds = new Set<string>();
  readonly #legacy = new Map<string, LegacyGeneration>();
  readonly #listeners = new Set<() => void>();
  #program: RemoteProgram | null = null;
  #dialing: Promise<RemoteProgram> | null = null;
  #connecting: Promise<RemoteProgram> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #dataDir: string;
  #needsReattach = false;
  #closing = false;

  constructor(deps: LocalDaemonDeps) {
    this.machineId = deps.primaryId;
    this.#dataDir = deps.dataDir;
    this.#options = deps.options ?? {};
    this.#backend = resolveBrokerBackend(this.#options);
    this.#warn = deps.warn;
    this.#now = deps.now;
    this.baseRoot = resolvePath(
      this.#options.root ?? join(deps.dataDir, "local-daemon"),
    );
    this.fingerprint = sanitizeFingerprint(
      this.#options.fingerprint ??
        (this.#backend.kind === "blood"
          ? defaultBloodBrokerFingerprint(this.#backend.bin)
          : defaultBrokerFingerprint()),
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

  get bloodServerBin(): string | undefined {
    return this.#backend.kind === "blood" ? this.#backend.bin : undefined;
  }

  get backendKind(): "blood" | "node" {
    return this.#backend.kind;
  }

  /** Whether this Blood-backed local daemon can host `runtime` natively via ACP or on-demand OAR. */
  supportsBloodRuntime(runtime: string): boolean {
    if (this.#backend.kind !== "blood") {
      return false;
    }
    const adapters = this.#options.runtimeAdapters;
    if (runtime === "acp" || runtime.startsWith("acp.")) {
      const cmd =
        nonEmpty(this.#options.acpCommand) ??
        nonEmpty(process.env.YUKI_ACP_COMMAND) ??
        nonEmpty(adapters?.overrides?.[runtime]?.command) ??
        nonEmpty(adapters?.customAcpCommands?.[runtime]?.command);
      return cmd !== undefined;
    }
    if (
      isBloodAcpAdapterRuntime(runtime) &&
      (adapters?.overrides?.[runtime] !== undefined ||
        resolveRuntimeAdapterMode(adapters, adapters?.env) === "acp")
    ) {
      return true;
    }
    return this.#options.withRuntimes !== undefined && runtime !== "";
  }

  /**
   * Cheap synchronous ownership predicate for session recovery & fast-path checks:
   * true iff this daemon runs the Blood backend and owns `agent`'s machine.
   * Never probes PATH or spawns subprocesses, so reattach survives temporarily absent CLIs.
   */
  ownsBloodSession(agent: { readonly machineId: string | null }): boolean {
    return (
      this.backendKind === "blood" &&
      (agent.machineId === null || agent.machineId === this.machineId)
    );
  }

  /**
   * Async production Blood `session.engineV1` launch resolver:
   * - Routes Lody vendor adapters (`codex` -> `acp-extension-codex`, `claude` -> `acp-extension-claude`),
   *   Tier-1 native ACP CLIs (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`),
   *   and `acp.<slug>` directly through Blood ACP Client (`runtime-adapters.ts`, zero OAR) when
   *   installed or configured.
   * - Preserves `CODEX_HOME`/`CLAUDE_CONFIG_DIR`/`GROK_HOME` account isolation & fail-closed Leader
   *   restriction enforcement; in `"acp"` mode missing adapters throw `AdapterDependencyError`
   *   with `fallbackToOar: false`.
   * - Leaves unmigrated Tier-2/3 runtimes or uninstalled `"auto"` adapters on `bloodLaunchFor`.
   */
  async resolveBloodLaunch(
    record: {
      readonly id: string;
      readonly runtime: string;
      readonly model: string | null;
    },
    agent: {
      readonly machineId: string | null;
      readonly thinkingLevel?: string | null | undefined;
      readonly model: string | null;
    },
    context?: {
      readonly profileHome?: string | undefined;
      readonly restricted?: boolean | undefined;
      readonly leaderEnforcement?: "unverified" | "verified" | undefined;
    },
  ): Promise<{
    readonly driverProtocol: "acp" | "oar";
    readonly acpCommand?: string;
    readonly acpArgs?: readonly string[];
    readonly hasProfileEnv?: boolean;
    readonly envPairs?: readonly string[];
    readonly restricted?: boolean;
    readonly leaderEnforcement?: "unverified" | "verified";
    readonly timeoutMs?: number;
    readonly oarCommand?: string;
    readonly oarArgs?: readonly string[];
    readonly model?: string;
    readonly effort?: string;
  } | null> {
    if (!this.ownsBloodSession(agent)) {
      return null;
    }
    const model = record.model ?? agent.model ?? undefined;
    const effort = nonEmpty(agent.thinkingLevel ?? undefined);
    const baseAdapters = this.#options.runtimeAdapters;
    const explicitAcpCmd = nonEmpty(this.#options.acpCommand);
    const isCustomAcpRuntime =
      record.runtime === "acp" || record.runtime.startsWith("acp.");
    const usesLegacyAcpCommand =
      isCustomAcpRuntime &&
      explicitAcpCmd !== undefined &&
      baseAdapters?.overrides?.[record.runtime] === undefined &&
      baseAdapters?.customAcpCommands?.[record.runtime] === undefined;
    const customAcpCommands = usesLegacyAcpCommand
      ? {
          ...baseAdapters?.customAcpCommands,
          [record.runtime]: {
            command: explicitAcpCmd,
            ...(this.#options.acpArgs === undefined
              ? {}
              : { args: this.#options.acpArgs }),
          },
        }
      : baseAdapters?.customAcpCommands;
    const mergedConfig: RuntimeAdapterRoutingConfig | undefined =
      baseAdapters === undefined && customAcpCommands === undefined
        ? undefined
        : {
            ...baseAdapters,
            // Legacy `LocalDaemonOptions.acpCommand` may point at a bare ACP script
            // without a `--version` flag; keep version probing enabled whenever
            // `runtimeAdapters` is explicitly configured (or `probeVersion` is set).
            ...(usesLegacyAcpCommand && baseAdapters === undefined
              ? { probeVersion: false }
              : {}),
            ...(customAcpCommands === undefined ? {} : { customAcpCommands }),
          };
    const adapterLaunch = await resolveHostBloodAdapterLaunch(record.runtime, {
      config: mergedConfig,
      model,
      profileHome: context?.profileHome,
      restricted: context?.restricted,
      leaderEnforcement: context?.leaderEnforcement,
    });
    if (adapterLaunch !== null) {
      return effort === undefined
        ? adapterLaunch
        : { ...adapterLaunch, effort };
    }
    return this.bloodLaunchFor(record, agent);
  }

  /**
   * Resolves production Blood `session.engineV1` launch options for a primary-machine session:
   * - `acp` / `acp.*` runtimes launch Blood Native ACP (`acp_client.blood`, zero Node.js spawned).
   * - Standard OAR runtimes launch the lazily-spawned on-demand `oar-adapter.ts` subprocess.
   * Returns `null` when running on the Node broker or when the agent belongs to an SSH machine.
   */
  bloodLaunchFor(
    record: {
      readonly id: string;
      readonly runtime: string;
      readonly model: string | null;
    },
    agent: {
      readonly machineId: string | null;
      readonly thinkingLevel?: string | null | undefined;
      readonly model: string | null;
    },
  ): {
    readonly driverProtocol: "acp" | "oar";
    readonly acpCommand?: string;
    readonly acpArgs?: readonly string[];
    readonly oarCommand?: string;
    readonly oarArgs?: readonly string[];
    readonly model?: string;
    readonly effort?: string;
  } | null {
    if (this.backendKind !== "blood") {
      return null;
    }
    if (agent.machineId !== null && agent.machineId !== this.machineId) {
      return null;
    }
    const model = record.model ?? agent.model ?? undefined;
    const effort = nonEmpty(agent.thinkingLevel ?? undefined);
    const overrides = {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    };
    if (record.runtime === "acp" || record.runtime.startsWith("acp.")) {
      const acpCommand =
        nonEmpty(this.#options.acpCommand) ??
        nonEmpty(process.env.YUKI_ACP_COMMAND);
      if (acpCommand === undefined) {
        return null;
      }
      const envArgsRaw = nonEmpty(process.env.YUKI_ACP_ARGS);
      const acpArgs =
        this.#options.acpArgs ??
        (envArgsRaw === undefined ? [] : envArgsRaw.split(/\s+/u));
      return {
        driverProtocol: "acp",
        acpCommand,
        acpArgs,
        ...overrides,
      };
    }
    const oarAdapterPath = join(
      repoRootDir,
      "apps",
      "remote",
      "src",
      "daemon",
      "oar-adapter.ts",
    );
    const oarArgs = [
      "--import",
      tsxLoader,
      oarAdapterPath,
      "--root",
      this.#dataDir, // Same agent-profiles directory as RuntimeProfiles.prepareLocal.
      ...(this.#options.withRuntimes === undefined
        ? []
        : ["--with-runtimes", this.#options.withRuntimes]),
      ...(this.#options.loginShell === true ? [] : ["--no-login-shell"]),
    ];
    return {
      driverProtocol: "oar",
      oarCommand: process.execPath,
      oarArgs,
      ...overrides,
    };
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
        continue;
      }
      const sessions = new Map<string, RemoteSession>();
      let program: RemoteProgram;
      try {
        if (candidate.socketPath === this.socketPath) {
          program = await this.#openCurrent();
        } else {
          const socket = await dialSocket(candidate.socketPath, 1500);
          program = await RemoteProgram.openSocket(
            socket,
            this.#options.remote,
            sessions,
          );
        }
      } catch {
        // Failure to connect does not establish that a broker can be discarded.
        continue;
      }
      if (this.#cancelled()) {
        program.close();
        return false;
      }
      const actualFp = sanitizeFingerprint(
        program.hello.sha256 || candidate.fingerprint,
      );
      if (
        candidate.fingerprint === this.fingerprint ||
        (!candidate.isLegacySingleRoot && actualFp === this.fingerprint)
      ) {
        if (candidate.socketPath !== this.socketPath) {
          program = this.#adoptCurrent(program);
        }
        await this.#rememberCurrentSessions(program);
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
      if (this.#cancelled()) {
        program.close();
        return false;
      }
      if (!hasRemainingWork(status)) {
        try {
          await program.request("daemon.stop", { ifIdle: true }, 5000);
          if (
            !this.#cancelled() &&
            !candidate.isLegacySingleRoot &&
            !this.#hasLegacyRoot(candidate.root)
          ) {
            this.#removeStaleDir(candidate.root);
          }
        } catch {
          // A busy rejection or dropped connection is not permission to remove the broker.
        } finally {
          program.close();
        }
        continue;
      }
      const key = candidate.isLegacySingleRoot
        ? `legacy-${actualFp}`
        : candidate.fingerprint;
      if (this.#legacy.has(key) || this.#hasLegacyRoot(candidate.root)) {
        program.close();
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
        this.#dropLegacy(key, slot, false);
      });
      this.#legacy.set(key, slot);
    }
    if (this.#closing) {
      return false;
    }
    const joined = this.connected;
    this.#writeGenerationsFile();
    if (joined) {
      this.#notify();
    }
    return joined;
  }

  /** Ensure the current generation's SessionBroker is running and connected, spawning it detached if needed. */
  async ensureConnected(): Promise<RemoteProgram> {
    this.#requireOpen();
    if (this.#program !== null) {
      return this.#program;
    }
    if (this.#connecting !== null) {
      return this.#connecting;
    }
    this.#connecting = this.#connectOrSpawn().finally(() => {
      this.#connecting = null;
      if (!this.#closing && !this.connected) {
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

  async #rememberCurrentSessions(program: RemoteProgram): Promise<void> {
    try {
      const status = await this.runtimes.sessionsOf();
      if (this.#ownsCurrent(program)) {
        for (const one of status) {
          this.#knownCurrentSessionIds.add(one.sessionId);
        }
      }
    } catch {
      // Non-fatal: mirrors still resolve on resume.
    }
  }

  #cancelled(): boolean {
    return this.#closing;
  }

  #requireOpen(): void {
    if (this.#closing) {
      throw new Error("local session broker connection cancelled during stop");
    }
  }

  #ownsCurrent(program: RemoteProgram): boolean {
    return !this.#closing && this.#program === program;
  }

  async #dialAndAdopt(): Promise<RemoteProgram> {
    return this.#adoptCurrent(await this.#dialCurrent());
  }

  async #openCurrent(): Promise<RemoteProgram> {
    this.#requireOpen();
    if (this.#program !== null) {
      return this.#program;
    }
    // Startup discovery and the first session may need the same socket concurrently.
    this.#dialing ??= this.#dialAndAdopt();
    const attempt = this.#dialing;
    try {
      const program = await attempt;
      this.#requireOpen();
      return program;
    } finally {
      if (this.#dialing === attempt) {
        this.#dialing = null;
      }
    }
  }

  async #connectOrSpawn(): Promise<RemoteProgram> {
    try {
      return await this.#openCurrent();
    } catch {
      // Current generation broker not listening yet; spawn a detached one.
      this.#requireOpen();
    }
    await this.#spawnBroker();
    const deadline = Date.now() + 20_000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      this.#requireOpen();
      try {
        return await this.#openCurrent();
      } catch (error) {
        this.#requireOpen();
        lastError = error;
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    }
    throw new Error(
      `local session broker did not become ready on ${this.socketPath}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  async #spawnBroker(): Promise<void> {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const backend = this.#backend;
    if (backend.kind === "blood") {
      const bloodArgs: string[] = [
        "broker",
        "--root",
        this.root,
        "--fingerprint",
        this.fingerprint,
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
        ...(this.#options.ackWindow === undefined
          ? []
          : ["--ack-window", String(this.#options.ackWindow)]),
        ...(this.#options.mcpHoldMs === undefined
          ? []
          : ["--mcp-hold-ms", String(this.#options.mcpHoldMs)]),
      ];
      const child = spawn(backend.bin, bloodArgs, {
        cwd: hostRootDir,
        detached: true,
        stdio: "ignore",
        env: { ...process.env },
      });
      await once(child, "spawn");
      child.unref();
      return;
    }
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
    await once(child, "spawn");
    child.unref();
  }

  #adoptCurrent(program: RemoteProgram): RemoteProgram {
    if (this.#closing) {
      program.close();
      this.#requireOpen();
    }
    if (this.#program !== null) {
      if (this.#program !== program) {
        program.close();
      }
      return this.#program;
    }
    this.#program = program;
    this.runtimes.joinedBy(program);
    program.onEnd((end) => {
      if (this.#program !== program) {
        return;
      }
      this.#program = null;
      if (!this.#closing) {
        this.#notify();
        this.#warn(
          `[local-daemon] disconnected (${end.why}); scheduling reconnect`,
        );
        this.#needsReattach = true;
        this.#scheduleReconnect();
      }
    });
    this.#writeGenerationsFile();
    this.#notify();
    this.#requireOpen();
    return program;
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
          if (!this.#ownsCurrent(program)) {
            return;
          }
          await program.reattach();
          if (this.#ownsCurrent(program)) {
            this.#needsReattach = false;
          }
        })
        .catch((error: unknown) => {
          if (this.#closing) {
            return;
          }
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
      if (this.#cancelled() || this.#legacy.get(key) !== slot) {
        return;
      }
      if (hasRemainingWork(status)) {
        return;
      }
      // Atomic idle-checked stop: refuses with `busy` if any work started concurrently.
      await slot.program.request("daemon.stop", { ifIdle: true }, 5000);
      this.#dropLegacy(key, slot, true);
      if (
        !this.#cancelled() &&
        !slot.isLegacySingleRoot &&
        !this.#hasLegacyRoot(slot.root)
      ) {
        // Fast native brokers may deliver `daemon.stopping` in the same read chunk as the
        // stop reply, firing `onEnd` before this microtask runs; clean up now that stop succeeded.
        this.#removeStaleDir(slot.root);
      }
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

  #dropLegacy(key: string, slot: LegacyGeneration, cleanupDir: boolean): void {
    if (this.#closing || this.#legacy.get(key) !== slot) {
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
      const resolvedRoot = resolvePath(rootDir);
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
    if (this.#closing || this.#hasLegacyRoot(dir)) {
      return;
    }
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
    const listeners = [...this.#listeners];
    for (const listener of listeners) {
      listener();
    }
  }
}
