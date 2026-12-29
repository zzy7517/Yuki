import type { SessionState } from "./session-state";
import {
  SessionLauncher,
  type ProjectSessionSettings,
  declaredImages,
  refusalsOf,
  supportsStdioMcp,
} from "./launch";
import type { RustSessionActivation } from "@yuki/client-contracts";
import { Settings } from "../settings";
import type { SessionRecord } from "./store";
import type { RefusedSessionOptions, Runtime } from "./runtime-contracts";
import type { RemoteRuntimes } from "../ssh/runtimes";
import type { AgentSnapshot } from "../agents";
import { Unavailable } from "./live";

export class SessionRuntimes {
  readonly #state: SessionState;

  readonly launcher: SessionLauncher;

  readonly rustActivations = new Map<string, RustSessionActivation>();

  /**
   * Whether a runtime takes images, once it has been asked: `installation` runs a binary, and a
   * briefing asks on every wake. A failure is not kept — the machine may be reachable next time.
   */
  readonly #imageCap = new Map<string, boolean>();

  constructor(state: SessionState) {
    this.#state = state;
    this.launcher = new SessionLauncher({
      settings: new Settings(state.store),
      primaryId: state.options.primary.id,
      isLeader: (record): boolean => this.#state.isLeader(record),
      bugReview: (record): boolean => this.#state.tools.bugReview(record),
      followsSession: (record): boolean =>
        this.#state.titles?.followsSession(record) ?? false,
      warn: state.options.warn,
    });
  }

  /** Actual Rust acceleration status observed for `sessionId` when it last opened. */
  rustActivationOf(sessionId: string): RustSessionActivation | undefined {
    return (
      this.#state.live.get(sessionId)?.rustActivation ??
      this.rustActivations.get(sessionId)
    );
  }

  async resolveProjectSettings(
    record: SessionRecord,
  ): Promise<ProjectSessionSettings> {
    if (
      record.purpose === "naming" ||
      this.#state.options.projectSettings === undefined
    ) {
      return { rust: { desired: false, signature: "off" } };
    }
    const result = await this.#state.options.projectSettings(record);
    return result;
  }

  /**
   * Whether a turn on this runtime may carry images, before or after opening a session:
   * - If `sessionId` names a live session, its handshake (`Session.capabilities.images`) is
   *   authoritative.
   * - Otherwise reads the runtime's static declaration (`true`, `false`, or `undefined` when
   *   image support is only known after opening a session).
   * - Returns `false` when the runtime is missing or cannot be probed.
   */
  async imageSupport(
    runtimeId: string,
    machineId?: string | null,
    sessionId?: string | null,
  ): Promise<boolean | undefined> {
    if (sessionId !== undefined && sessionId !== null) {
      const live = this.#state.live.get(sessionId);
      if (live !== undefined) {
        return live.takesImages;
      }
    }
    const machine = this.machineNamed(machineId);
    if (
      machine === null &&
      this.#state.options.localDaemon?.backendKind === "blood"
    ) {
      // The Blood session.control input is text-only, even for image-capable CLIs.
      return false;
    }
    const key = `${machine ?? "here"}:${runtimeId}`;
    const cached = this.#imageCap.get(key);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const runtime = this.runtimeOf(runtimeId, machine);
      if (runtime === undefined) {
        return false;
      }
      const installation = await this.launcher.installed(
        runtime,
        { runtime: runtimeId },
        machine,
      );
      const images = declaredImages(runtime, installation);
      if (images !== undefined) {
        this.#imageCap.set(key, images);
      }
      return images;
    } catch {
      return false;
    }
  }

  /**
   * Whether a turn on this runtime may carry images. Uses the live session's negotiated
   * capability when `sessionId` is open, otherwise the runtime's declaration (falling back to
   * false when unknown before open or unreadable).
   */
  async takesImages(
    runtimeId: string,
    machineId?: string | null,
    sessionId?: string | null,
  ): Promise<boolean> {
    return (await this.imageSupport(runtimeId, machineId, sessionId)) === true;
  }

  /** Fail closed before dispatching a local Worker that must be able to ask questions. */
  async supportsLocalWorker(runtimeId: string): Promise<boolean> {
    const runtime = this.runtimeOf(runtimeId, null);
    if (!runtime) {
      return false;
    }
    try {
      const installed = await this.launcher.installed(runtime, {
        runtime: runtimeId,
      });
      const refused = refusalsOf(runtime, installed);
      return (
        refused.mcpServers === undefined &&
        (refused.mcpServerCredentials === undefined ||
          supportsStdioMcp(runtime, installed))
      );
    } catch {
      return false;
    }
  }

  /**
   * What a runtime refuses when a session is opened on it, as its installed self says: whether,
   * for one, it takes the host's tools (`mcpServers`). Nothing when there is no such runtime. On
   * another machine than this one, it is asked there. A runtime that cannot be asked (it is not
   * installed, or asking for its installation got no answer) is not taken to refuse nothing: what
   * went wrong is thrown (`Unavailable`), for whoever would start a run on it to say
   * (`tasks/runner.ts`).
   */
  async refusedOf(
    runtimeId: string,
    machineId?: string | null,
  ): Promise<RefusedSessionOptions> {
    // This machine's is asked as this machine's, whatever name it was given.
    const machine = this.machineNamed(machineId);
    if (
      machine === null &&
      this.#state.options.localDaemon?.supportsBloodRuntime(runtimeId) === true
    ) {
      return {};
    }
    let runtime = this.runtimeOf(runtimeId, machine);
    if (
      runtime === undefined &&
      machine === null &&
      this.#state.options.localDaemon !== undefined
    ) {
      await this.#state.options.localDaemon.ensureConnected();
      runtime = this.#state.options.localDaemon.runtimes.get(runtimeId);
    }
    if (runtime === undefined) {
      return {};
    }
    const installation = await this.launcher.installed(
      runtime,
      { runtime: runtimeId },
      machine,
    );
    const refused = refusalsOf(runtime, installation);
    // On a daemon-hosted machine (SSH or local SessionBroker) HTTP MCP servers cross as
    // credential-free stdio shims, and remote/local library credentialed servers are bridged
    // over private local sockets (`mcp/local-bridge.ts`, `remote/daemon/daemon.ts`).
    if (
      refused.mcpServers !== undefined ||
      refused.mcpServerCredentials === undefined ||
      !supportsStdioMcp(runtime, installation)
    ) {
      return refused;
    }
    const cleared = { ...refused };
    delete cleared.mcpServerCredentials;
    return cleared;
  }

  /** Return the daemon `RemoteRuntimes` backing `machineId` (SSH or local SessionBroker), or null in direct mode. */
  daemonFor(
    machineId: string | null | undefined,
    nativeId?: string | null,
  ): RemoteRuntimes | null {
    const sshId = this.machineNamed(machineId);
    if (sshId !== null) {
      return this.#state.options.remote(sshId);
    }
    if (this.#state.options.localDaemon === undefined) {
      return null;
    }
    if (nativeId !== undefined && nativeId !== null && nativeId !== "") {
      return this.#state.options.localDaemon.runtimesForSession(nativeId);
    }
    return this.#state.options.localDaemon.runtimes;
  }

  /** Resolve a runtime for spawning a manual subagent on `machineId`, ensuring the local broker is up when used. */
  async runtimeForSubagent(
    machineId: string | null | undefined,
    runtimeId: string,
  ): Promise<Runtime | undefined> {
    const sshId = this.machineNamed(machineId);
    if (sshId !== null) {
      return this.#state.options.remote(sshId).get(runtimeId);
    }
    if (this.#state.options.localDaemon !== undefined) {
      await this.#state.options.localDaemon.ensureConnected();
      return this.#state.options.localDaemon.runtimes.get(runtimeId);
    }
    return this.#state.options.runtimes.seats.get(runtimeId)?.runtime;
  }

  /**
   * A machine as named by a caller, when it is not this one: null for this one's, by id or unnamed.
   * An agent's machine is asked the same way (`machineNamed(agent.machineId)`): an agent pinned
   * to none, and one on the machine this host runs on, have their sessions here.
   */
  machineNamed(machineId: string | null | undefined): string | null {
    return machineId !== null &&
      machineId !== undefined &&
      machineId !== this.#state.options.primary.id
      ? machineId
      : null;
  }

  /**
   * The runtime a session opens on: this machine's, or the thin client of an SSH machine's (which
   * is not there while the machine is not linked, and is said so as a page shows a refusal).
   */
  runtimeOf(runtimeId: string, machineId: string | null): Runtime | undefined {
    if (machineId === null) {
      return this.#state.options.runtimes.seats.get(runtimeId)?.runtime;
    }
    const remote = this.#state.options.remote(machineId);
    remote.require();
    return remote.get(runtimeId);
  }

  /** Whether sessions on `machineId` are hosted by an out-of-process daemon that survives host restarts. */
  isDaemonHosted(machineId: string | null | undefined): boolean {
    return this.daemonFor(machineId) !== null;
  }

  /** Whether the local SessionBroker is currently connected (used by startup recovery). */
  isLocalBrokerOnline(): boolean {
    return this.#state.options.localDaemon?.connected === true;
  }

  /** Read against the installed version, on the session's own machine. */
  async nativeActions(
    record: SessionRecord,
    agent: AgentSnapshot,
  ): Promise<{ fork: boolean; structuredOutput: boolean }> {
    const machine = this.machineNamed(agent.machineId);
    const runtime = this.runtimeOf(record.runtime, machine);
    if (!runtime) {
      throw new Unavailable("The runtime is not available");
    }
    const installation = await this.launcher.installed(
      runtime,
      record,
      machine,
    );
    const refused = refusalsOf(runtime, installation);
    return {
      fork: record.nativeId !== null && refused.fork === undefined,
      structuredOutput: refused.outputSchema === undefined,
    };
  }
}
