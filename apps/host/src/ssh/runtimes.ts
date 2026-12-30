/*
 * The runtimes of an SSH machine, as the host has them: thin clients over the remote program
 * (`ssh/remote.ts`, `apps/remote`), built on oar's kernel SPI the way a community runtime is
 * (`createSessionKernel` to hold the stream, `sealSession` to derive the face over it). They run
 * no CLI here: `open()` asks the daemon there to open a session, and every record it streams back
 * (`session.record`) is replayed into a kernel of the host's own, in order, with the id and the
 * time it had there, so the host's stream is the machine's, seq for seq. A control is sent as
 * `session.control`; its answer is read off the two records the daemon's kernel wrote for it, as
 * a local adapter's is. After the verification report's §2.
 *
 * Why mirror everything and not just fold the events: only so do the two streams agree on `seq`,
 * which is what `session.attach {afterSeq}` resumes from when the connection is made again, and
 * only so do controls the machine starts on its own appear here too. The mirrors are the
 * machine's (one `RemoteRuntimes` per machine), and outlive a connection: a new client of the
 * daemon is `joined`, and goes on feeding them.
 *
 * Every stream is read from its first record. One begun again under an id the host held a stream
 * by already is a new stream, not the old one gone on: the CLI on the machine ended (reaped when
 * idle, ended from the page, gone between two turns, lost with the daemon) and the conversation
 * is opened where it left off, which oar's adapters do under the same id, numbering from 0 again.
 * The answer of that start drops what was kept of the old stream here, and reads the new one
 * again from the machine (`RemoteRuntimes.#anew`); a host that started again finds nothing kept
 * and takes the session up as it is (`resume`).
 *
 * The host's tools for a task's session do not cross: what crosses is a bridge (`McpBridge`). The
 * daemon turns its id into a stdio MCP server for the CLI there (this program, `mcp --bridge`),
 * which hands the CLI's JSON-RPC lines to the daemon, which hands them to the host as `mcp.write`;
 * each is posted to the host's own tool server here, and the answer goes back the same way. The
 * tools, and the token that reaches them, never leave this process.
 *
 * What a runtime is on the machine (installed, which models, whether it takes the host's tools)
 * is asked of the machine (`runtime.inventory`): each CLI's own `--version` runs there, not here.
 */
import { promptEvents } from "../sessions/prompt-events";
import { ThinRuntime, type SessionLaunch } from "./thin-runtime";
import { McpBridge } from "./mcp-bridge";
import { createHash, randomUUID } from "node:crypto";
import { sealSession } from "../sessions/session-kernel";
import type { Mirror } from "./session-mirror";
import { SessionReplay } from "./session-replay";
import type {
  AvailableInstallation,
  CompactionOutcome,
  ControlOutcome,
  ControlResult,
  ContextBreakdown,
  Cursor,
  GoalSetOptions,
  InstallationProbeOptions,
  InputOptions,
  McpServer,
  PromptOptions,
  RawEvent,
  RawEventObserver,
  Session,
  SessionOptions,
  SessionResources,
} from "../sessions/runtime-contracts";
import type {
  AgentRuntimeInfo,
  RustSessionActivation,
} from "@yuki/client-contracts";
import {
  ErrorCode,
  type Attached,
  type ControlAnswers,
  type ControlArgs,
  type ControlCommand,
  type ControlOp,
  type Inventory,
  type MembersReply,
  type MethodName,
  type ParamsOf,
  type RemoteSessionStatus,
  type ReplyOf,
  type SessionAlreadyExistsData,
  type Started,
} from "@yuki/remote-protocol";
import { rebuildRemoteError } from "@yuki/remote-protocol/runtime-errors";
import {
  filterLeaderMcpServers,
  isLeaderLaunch,
  rowOf,
  RUNTIME_CACHE_TTL_MS,
  RUNTIME_UNNAMED,
  TimedCache,
  YUKI_MCP_BRIDGE_NAME,
} from "@yuki/runtimes";
import { Refusal } from "@yuki/host-core/wire";
import type { McpIdempotency } from "../mcp/idempotency";
import { type RemoteProgram, RemoteRefusal } from "./remote";

/** Parse structured `ErrorCode.already_exists` error data from `session.start` without unsafe casts. */
function parseAlreadyExists(
  error: unknown,
): SessionAlreadyExistsData | undefined {
  if (
    !(error instanceof RemoteRefusal) ||
    error.remoteCode !== ErrorCode.already_exists ||
    typeof error.data !== "object" ||
    error.data === null
  ) {
    return undefined;
  }
  const data: Record<string, unknown> = Object.fromEntries(
    Object.entries(error.data),
  );
  if (typeof data.sessionId !== "string") {
    return undefined;
  }
  return {
    sessionId: data.sessionId,
    ...(typeof data.restricted === "boolean"
      ? { restricted: data.restricted }
      : {}),
    ...(typeof data.runtimeId === "string"
      ? { runtimeId: data.runtimeId }
      : {}),
    ...(typeof data.cwd === "string" || data.cwd === null
      ? { cwd: data.cwd }
      : {}),
    ...(typeof data.profileId === "string" || data.profileId === null
      ? { profileId: data.profileId }
      : {}),
  };
}

/** The machine is not to be asked: it is not linked right now, or its remote program is not running (`machine_offline`). */
export function offline(machineId: string): Refusal {
  return new Refusal(
    "machine_offline",
    "That SSH host is not linked right now, so nothing can be asked of it: connect it, and try again.",
    { machineId },
  );
}

/** What `Session.answerQuestion` answers with (oar exports the type from no entry point; it is read off the member). */
type AnswerOutcome = Awaited<
  ReturnType<NonNullable<Session["answerQuestion"]>>
>;

/** What comes of taking a session up again (`RemoteRuntimes.resume`). */
export interface Taken {
  readonly additionalDirectories: Attached["additionalDirectories"];
  readonly rustSignature: Attached["rustSignature"];
  readonly profileId?: string | null;
  readonly nativeWorkPrefix?: Attached["nativeWorkPrefix"];
  /** Earliest record seq present in the remote replay window (`attached.fromSeq + 1`). */
  readonly replayFromSeq?: number | undefined;
  readonly session: Session;
  /** The machine's session is over: nothing can run in it again. */
  readonly dead: boolean;
  readonly reason: string | null;
  /** A turn is under way on the machine, after the records replayed: whoever takes the session up folds what it says from here. */
  readonly underWay: boolean;
  /** Unresolved `toApp` interactive requests (user questions / approvals) reported by the daemon. */
  readonly pendingRequests: readonly RawEvent[];
}

/**
 * Whether a turn is under way at the end of what the machine keeps of a session, read off its
 * events from the start: a prompt request begins one, and its end, a refusal of it, or the
 * process going ends it. Synchronous, and nothing is left subscribed.
 */
function turnUnderWay(session: Session, runtime: string): boolean {
  let going = false;
  let begun = "";
  const off = promptEvents(
    session,
    runtime,
    (event) => {
      // A subagent's steps ride on the call they work in: they say nothing of the turn itself.
      if (event.agentPath.length > 0) {
        return;
      }
      switch (event.kind) {
        case "turn_started":
          going = true;
          begun = event.requestId;
          break;
        case "input_queued":
          // A clipped replay may start after the original prompt request.
          if (runtime === "claude") {
            going = true;
          }
          break;
        case "turn_ended":
          going = false;
          break;
        case "control_rejected":
          if (event.requestId === begun) {
            going = false;
          }
          break;
        case "exited":
          going = false;
          break;
        default:
      }
    },
    { sessionId: session.id, afterSeq: -1 },
  );
  off();
  return going;
}

/** Every runtime of one SSH machine as a thin client, over whatever client of its daemon is joined now. */
export class RemoteRuntimes {
  readonly #thin = new Map<string, ThinRuntime>();
  readonly #replay = new SessionReplay(
    () => this.#program,
    (id, reason) => {
      this.#ended(id, reason);
    },
  );
  /** The bridges each session of the machine was opened with (`McpBridge`): the host's tools for it, forgotten as it ends. */
  readonly #bridgesOf = new Map<string, readonly string[]>();
  readonly #inventories: TimedCache<string, Inventory>;
  readonly #bridge: McpBridge;
  #program: RemoteProgram | null = null;
  #offs: (() => void)[] = [];
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  /** Told when the machine says a session is over there. */
  readonly #closed = new Set<(sessionId: string, reason: string) => void>();
  /** Told when the remote daemon reports `session.gap` for a session. */
  readonly #gapped = new Set<(sessionId: string) => void>();
  /** One runtime's row, kept a minute. A page reads one without waiting for the rest. */
  readonly #rows: TimedCache<string, AgentRuntimeInfo>;
  readonly #rustActivations = new Map<string, RustSessionActivation>();

  constructor(
    readonly machineId: string,
    options: {
      warn: (message: string) => void;
      now?: () => number;
      idempotency?: McpIdempotency;
    },
  ) {
    this.#warn = options.warn;
    this.#now = options.now ?? Date.now;
    this.#inventories = new TimedCache({
      ttlMs: RUNTIME_CACHE_TTL_MS,
      now: this.#now,
    });
    this.#rows = new TimedCache({
      ttlMs: RUNTIME_CACHE_TTL_MS,
      now: this.#now,
    });
    this.#bridge = new McpBridge(options.warn, fetch, options.idempotency);
  }

  /** The machine's runtimes, by id; none before a client of its daemon was joined. */
  get ids(): readonly string[] {
    return [...this.#thin.keys()];
  }

  get(id: string): ThinRuntime | undefined {
    return this.#thin.get(id);
  }

  /** Whether the currently joined remote daemon advertises the given RPC capability. */
  hasCapability(capability: string): boolean {
    const capabilities = this.#program?.hello?.capabilities;
    return Array.isArray(capabilities) && capabilities.includes(capability);
  }

  /** The client of the machine's daemon that is joined now; null when the machine is not connected. */
  get joined(): RemoteProgram | null {
    return this.#program;
  }

  /** The client, or `machine_offline` as a page shows it: the machine is not connected, or its program is not running. */
  require(): RemoteProgram {
    if (this.#program === null) {
      throw offline(this.machineId);
    }
    return this.#program;
  }

  /** Where the host serves an MCP server of its own, when it is one that stays here (`McpBridge.served`): what a session taken up again is served from. */
  servedOf(
    server: McpServer,
  ): { url: string; headers: Readonly<Record<string, string>> } | undefined {
    return this.#bridge.served(server) ?? undefined;
  }

  /** A mirror the host holds for a session of the machine, when it holds one. */
  mirrorOf(sessionId: string): Mirror | undefined {
    return this.#replay.get(sessionId);
  }

  /** Whether Rust build acceleration took effect when the remote daemon opened `sessionId`. */
  rustActivationOf(sessionId: string): RustSessionActivation | undefined {
    return this.#rustActivations.get(sessionId);
  }

  /** Told when the machine says a session is over there (ended from its page, its process gone, or what it kept of it lost); what it returns stops that. */
  onClosed(handler: (sessionId: string, reason: string) => void): () => void {
    this.#closed.add(handler);
    return () => {
      this.#closed.delete(handler);
    };
  }

  /** Told when the remote daemon notifies `session.gap` for a session. */
  onGap(handler: (sessionId: string) => void): () => void {
    this.#gapped.add(handler);
    return () => {
      this.#gapped.delete(handler);
    };
  }

  /** A new client of the daemon is joined: the runtimes, the mirrors and the bridges speak over it from now on. Before it is attached again, so that the first record replayed is fed too. */
  joinedBy(program: RemoteProgram): void {
    for (const off of this.#offs.splice(0)) {
      off();
    }
    this.#replay.disconnect();
    this.#program = program;
    for (const id of program.hello.runtimes) {
      if (!this.#thin.has(id)) {
        this.#thin.set(id, new ThinRuntime(this, id));
      }
    }
    this.#bridge.out = (method, params): void => {
      program.notify(method, params);
    };
    this.#offs.push(
      program.on("session.record", (params) => {
        if (this.#program === program) {
          this.#replay.record(params);
        }
      }),
      program.on("session.closed", (params) => {
        if (this.#program !== program) {
          return;
        }
        this.#ended(
          String(params.sessionId),
          String(params.reason ?? "closed"),
        );
      }),
      program.on("session.gap", (params) => {
        if (this.#program !== program) {
          return;
        }
        const sessionId = String(params.sessionId);
        const handlers = [...this.#gapped];
        for (const handler of handlers) {
          handler(sessionId);
        }
        void this.#replay.gap(program, sessionId, params.earliestSeq);
      }),
      program.on(
        "mcp.write",
        (params) =>
          void this.#bridge.fromRemote(
            String(params.bridgeId),
            String(params.data ?? ""),
          ),
      ),
      program.on("mcp.close", (params) => {
        this.#bridge.shimGone(String(params.bridgeId));
      }),
      program.onEnd(() => {
        if (this.#program === program) {
          this.#replay.disconnect();
          this.#program = null;
          this.#bridge.out = null;
        }
      }),
    );
  }

  /** The machine's session is over, or cannot be read on from: whoever holds a face over it is told. */
  #ended(sessionId: string, reason: string): void {
    this.#replay.get(sessionId)?.markClosed(reason);
    // Its bridges end with it: nothing is served for a session that can no longer run.
    for (const bridgeId of this.#bridgesOf.get(sessionId) ?? []) {
      this.#bridge.forget(bridgeId);
    }
    this.#bridgesOf.delete(sessionId);
    this.#rustActivations.delete(sessionId);
    const handlers = [...this.#closed];
    for (const handler of handlers) {
      handler(sessionId, reason);
    }
  }

  /** Detach listeners, bridges, and cached runtime metadata when this host is removed. */
  dispose(): void {
    for (const off of this.#offs.splice(0)) {
      off();
    }
    this.#program = null;
    this.#bridge.out = null;
    for (const bridgeIds of this.#bridgesOf.values()) {
      for (const bridgeId of bridgeIds) {
        this.#bridge.forget(bridgeId);
      }
    }
    this.#bridgesOf.clear();
    this.#rustActivations.clear();
    this.#replay.dispose();
    this.#gapped.clear();
    this.#closed.clear();
    this.#inventories.clear();
    this.#rows.clear();
  }

  /** A request answered with its result, its shapes from the protocol's catalog; what oar threw there is rebuilt here as the class it was. */
  async rpc<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    limitMs?: number,
  ): Promise<ReplyOf<M>> {
    try {
      return await this.require().request(method, params, limitMs);
    } catch (error) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.runtime_error
      ) {
        throw rebuildRemoteError(error.message, error.data);
      }
      throw error;
    }
  }

  /**
   * A control of a session there: its answer is its op's own (`ControlAnswers`), and the call is
   * named so that one repeated is answered from the machine's record of the first rather than
   * asked again (`Control`).
   */
  async control<O extends ControlOp>(
    sessionId: string,
    command: ControlCommand<O>,
    limitMs?: number,
  ): Promise<ControlAnswers[O]> {
    const { op, args = {} } = command;
    const replay = {
      clientOperationId: randomUUID(),
      payloadFingerprint: createHash("sha256")
        .update(JSON.stringify({ op, args }))
        .digest("hex"),
    };
    return this.require().control<O>(
      { sessionId, ...command, ...replay },
      limitMs,
    );
  }

  /** What the machine says of a runtime now (its CLI is asked there): kept a minute unless `fresh`. */
  async ask(
    runtimeId: string,
    options?: InstallationProbeOptions,
  ): Promise<Inventory> {
    if (options !== undefined) {
      const inventory = await this.rpc(
        "runtime.inventory",
        { runtimeId, options },
        120_000,
      );
      this.#inventories.set(runtimeId, inventory);
      return inventory;
    }
    return this.#inventories.get(runtimeId, async () => {
      const inventory = await this.rpc(
        "runtime.inventory",
        { runtimeId },
        120_000,
      );
      return inventory;
    });
  }

  inventory(runtimeId: string): Inventory | undefined {
    return this.#inventories.peekLast(runtimeId);
  }

  /** The ids the machine declared, before any of them is asked for its models. */
  listed(): readonly string[] {
    return this.ids;
  }

  /**
   * One runtime as `agents.runtimes` shows it (`runtimes.ts`). It resolves when that
   * runtime has answered on the machine, even while another's model list is still
   * being asked for, and is kept a minute unless `fresh`.
   */
  info(id: string, fresh = false): Promise<AgentRuntimeInfo> {
    if (fresh) {
      this.#inventories.invalidate(id);
    }
    return this.#rows.get(
      id,
      () => {
        const runtime = this.get(id);
        return (
          runtime === undefined
            ? Promise.resolve<AgentRuntimeInfo>({
                id: id as AgentRuntimeInfo["id"],
                label: id,
                status: "missing",
                models: [],
              })
            : rowOf(runtime, this.#warn)
        ).catch((error: unknown) => {
          if (error instanceof RemoteRefusal && error.remoteCode === -1) {
            throw offline(this.machineId);
          }
          throw error;
        });
      },
      fresh,
    );
  }

  /** Every runtime as `agents.runtimes` shows them, each asked on its own and kept a minute. */
  async infos(fresh = false): Promise<AgentRuntimeInfo[]> {
    return Promise.all(
      this.ids.map(async (id) => {
        const runtime = await this.info(id, fresh);
        return runtime;
      }),
    );
  }

  /** What a runtime is called in a sentence: by what its machine declared, when that is a name and not the id repeated. */
  label(id: string): string {
    const name = this.get(id)?.brand.name;
    return name === undefined || name === id ? RUNTIME_UNNAMED : name;
  }

  /**
   * The reasoning-effort levels a model of a runtime there takes, in the runtime's spelling;
   * undefined when they are not known (`runtimes.ts`, `effortsFor`).
   */
  async effortsFor(
    runtimeId: string,
    model: string | null,
  ): Promise<readonly string[] | undefined> {
    if (model === null) {
      return undefined;
    }
    const listed = (await this.info(runtimeId)).models.find(
      (entry) => entry.id === model,
    );
    return listed === undefined || listed.effortsUnknown === true
      ? undefined
      : listed.efforts;
  }

  /**
   * Open a session on the machine and hold its stream here. `hostId` is how the host names
   * the session it opens for (its own record of it): the machine refuses a second live session
   * for the same name.
   */
  async open(
    runtime: ThinRuntime,
    installation: AvailableInstallation,
    given: SessionOptions,
    hostId: string,
    extra?: SessionLaunch,
    retryPreload = true,
  ): Promise<Session> {
    const program = this.require();
    if (
      extra?.profile !== undefined &&
      !this.hasCapability("runtime.profilePrepare")
    ) {
      throw new Refusal(
        "remote_upgrade_required",
        "Reconnect this SSH machine to upgrade the remote daemon before using isolated account profiles.",
        { machineId: this.machineId },
      );
    }
    // The host's tools do not cross: what crosses is a bridge name, which the machine turns into a
    // stdio MCP server for the CLI there.
    const bridges: { name: string; bridgeId: string }[] = [];
    const forwarded: McpServer[] = [];
    const leader = isLeaderLaunch(given);
    const allowedServers = leader
      ? filterLeaderMcpServers(given.mcpServers ?? [])
      : (given.mcpServers ?? []);
    for (const server of allowedServers) {
      const served = this.#bridge.served(server);
      if (served === null) {
        forwarded.push(server);
        continue;
      }
      const bridgeId = randomUUID();
      bridges.push({ name: server.name, bridgeId });
      this.#bridge.register(bridgeId, served);
    }
    const { mcpServers: _dropped, ...rest } = given;
    const options: SessionOptions = {
      ...rest,
      ...(forwarded.length === 0 ? {} : { mcpServers: forwarded }),
    };
    let started: Started;
    try {
      started = await this.rpc(
        "session.start",
        {
          hostId,
          runtimeId: runtime.id,
          placement: runtime.placement,
          installation,
          options,
          runtimeLibrary: extra?.runtimeLibrary === true,
          ...(extra?.rustSignature !== undefined && extra.rustSignature !== ""
            ? { rustSignature: extra.rustSignature }
            : {}),
          mcp: bridges.map(({ name, bridgeId }) => ({ name, bridgeId })),
          ...(extra?.profile === undefined ? {} : { profile: extra.profile }),
          ...(extra?.profile === undefined && extra?.profileId !== undefined
            ? { profileId: extra.profileId }
            : {}),
          ...(extra?.rustAcceleration === undefined
            ? {}
            : { rustAcceleration: extra.rustAcceleration }),
        },
        180_000,
      );
      if (this.#program !== program) {
        throw offline(this.machineId);
      }
    } catch (error) {
      for (const { bridgeId } of bridges) {
        this.#bridge.forget(bridgeId);
      }
      if (this.#program !== program) {
        throw offline(this.machineId);
      }
      // Only the daemon can attest that the failed open was disposed before
      // any prompt. Re-register with fresh bridge IDs so late replies are isolated.
      if (
        retryPreload &&
        leader &&
        runtime.id === "antigravity" &&
        bridges.some(({ name }) => name === YUKI_MCP_BRIDGE_NAME) &&
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.leader_mcp_preload
      ) {
        return this.open(runtime, installation, given, hostId, extra, false);
      }
      // The machine still has the session this record names (a host that stopped before it could
      // write the id down, or one that let an idle session go on there): it is taken up, not begun.
      const already = parseAlreadyExists(error);
      if (already === undefined) {
        throw error;
      }
      if (leader) {
        const expectedCwd = typeof given.cwd === "string" ? given.cwd : null;
        if (
          already.restricted !== true ||
          already.runtimeId !== runtime.id ||
          already.cwd !== expectedCwd
        ) {
          throw new Error(
            "Cannot verify Leader permissions on an existing SSH process. Close that session and retry.",
            { cause: error },
          );
        }
      } else if (already.restricted === true) {
        throw new Error(
          "Existing SSH process is restricted to Leader permissions. Close that session and retry.",
          { cause: error },
        );
      }
      const expectedProfileId = extra?.profile?.id ?? extra?.profileId ?? null;
      if ((already.profileId ?? null) !== expectedProfileId) {
        throw new Error(
          "Existing SSH process belongs to a different account profile. Close that session and retry.",
          { cause: error },
        );
      }
      const named = new Map<
        string,
        { url: string; headers: Readonly<Record<string, string>> }
      >();
      for (const server of allowedServers) {
        const one = this.#bridge.served(server);
        if (one !== null) {
          named.set(server.name, one);
        }
      }
      return (
        await this.resume(
          already.sessionId,
          named.get(YUKI_MCP_BRIDGE_NAME),
          named,
        )
      ).session;
    }
    // The answer is a new stream, numbered from its first record. Under an id the host kept a
    // stream by already it is one begun again (the CLI on the machine ended, and the conversation
    // is opened where it left off: oar's adapters keep the id on a resume), and the records the
    // start made came before this answer into the mirror of the old one, taken for ones already
    // held: the stream is read again from its first record.
    this.#bridgesOf.set(
      started.sessionId,
      bridges.map(({ bridgeId }) => bridgeId),
    );
    if (started.rustAcceleration !== undefined) {
      this.#rustActivations.set(started.sessionId, started.rustAcceleration);
    } else {
      this.#rustActivations.delete(started.sessionId);
    }
    if (this.held(started.sessionId)) {
      return this.#anew(started);
    }
    program.adopt(started.sessionId, started.hostId, false, null);
    const mirror = this.hold(started.sessionId);
    await mirror.until(started.lastSeq);
    if (
      this.#program !== program ||
      this.#replay.get(started.sessionId) !== mirror
    ) {
      throw offline(this.machineId);
    }
    return sealMirror(mirror, started, this);
  }

  /** Whether the host keeps anything of a session of the machine: a mirror of its stream, or where the client read it to. */
  held(sessionId: string): boolean {
    return (
      this.#replay.get(sessionId) !== undefined ||
      this.require().held(sessionId)
    );
  }

  /**
   * The stream a start's answer names, read again from the first record the machine keeps, into
   * a mirror of its own. What the host kept under that id is dropped first: the old mirror, and
   * where the client read the old stream to (`RemoteProgram.forget`), so that a reconnection
   * resumes the new stream from where it stands, not from past its end.
   */
  async #anew(started: Started): Promise<Session> {
    const program = this.require();
    const sessionId = started.sessionId;
    const { mirror, attached } = await this.#replay.resume(
      program,
      sessionId,
      false,
      true,
    );
    if (this.#program !== program || this.#replay.get(sessionId) !== mirror) {
      throw offline(this.machineId);
    }
    return sealMirror(mirror, { ...started, lastSeq: attached.toSeq }, this);
  }

  /**
   * Take up a session the machine still has, as a host that started again does: its records
   * from what the machine keeps, and the face over them. `dead` when the machine's session is
   * over: nothing can run in it again, and the caller opens the conversation again.
   */
  async resume(
    sessionId: string,
    served?:
      | { url: string; headers: Readonly<Record<string, string>> }
      | undefined,
    named?:
      | ReadonlyMap<
          string,
          { url: string; headers: Readonly<Record<string, string>> }
        >
      | undefined,
  ): Promise<Taken> {
    const hasCustomBridges = served !== undefined || (named?.size ?? 0) > 0;
    const { program, mirror, attached } = await this.#replay.resume(
      this.require(),
      sessionId,
      hasCustomBridges,
    );
    if (this.#program !== program || this.#replay.get(sessionId) !== mirror) {
      throw offline(this.machineId);
    }
    // The host's tools the session was opened with are served from here again (a host that started
    // again has new ones), or, with none to serve them, answer nothing.
    const again = served ?? null;
    this.#bridgesOf.set(
      sessionId,
      attached.bridges.map(({ bridgeId }) => bridgeId),
    );
    for (const bridge of attached.bridges) {
      const match =
        named === undefined ? again : (named.get(bridge.name) ?? null);
      if (match === null) {
        this.#bridge.forget(bridge.bridgeId);
      } else {
        this.#bridge.register(bridge.bridgeId, match);
      }
    }
    if (hasCustomBridges && attached.bridges.length > 0) {
      this.#program?.notify?.("mcp.claim", { sessionId });
    }
    const session = sealMirror(
      mirror,
      { ...attached, lastSeq: attached.toSeq },
      this,
    );
    return {
      session,
      nativeWorkPrefix: attached.nativeWorkPrefix,
      replayFromSeq: attached.fromSeq + 1,
      additionalDirectories: attached.additionalDirectories,
      rustSignature: attached.rustSignature,
      ...(attached.profileId === undefined
        ? {}
        : { profileId: attached.profileId }),
      dead: attached.dead,
      reason: attached.reason,
      underWay:
        turnUnderWay(session, attached.runtimeId) ||
        (!attached.dead && attached.running === true),
      pendingRequests: attached.pendingRequests ?? [],
    };
  }

  /** The sessions the machine has, as `daemon.status` says of them. */
  async sessionsOf(): Promise<readonly RemoteSessionStatus[]> {
    const status = await this.rpc("daemon.status", {});
    return status.sessions;
  }

  /** End a session of the machine there, as its own dispose would. */
  async stop(sessionId: string): Promise<void> {
    await this.control(sessionId, { op: "dispose", args: {} }, 30_000);
  }

  /** Hold the stream of a session from now on (records of it may have come first). */
  hold(sessionId: string): Mirror {
    return this.#replay.hold(sessionId);
  }
}

/** A control that writes a request and a response on the stream: the host reads its pair off its mirror by the request's id. */
type RecordPairOp =
  | "prompt"
  | "steer"
  | "queue"
  | "withdraw"
  | "stopTask"
  | "abort"
  | "dispose";

/**
 * What the machine answered a control, as the face answers with it: oar's outcome, whose two
 * records stay on the machine (the host reads them from its mirror). The daemon sends the
 * outcome's words alone (`apps/remote/src/daemon/session-rpc.ts`, `outcomeOf`).
 */
const asOutcome = <T>(answer: unknown): T => answer as T;

function isRemoteErrorEntry(
  value: unknown,
): value is { readonly error: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "string"
  );
}

/** Unwrap one field from `session.members`, throwing the daemon's error instead of leaking `{ error }`. */
function unwrapMemberResult<T>(
  value: T | { readonly error: string } | null | undefined,
): T | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (isRemoteErrorEntry(value)) {
    throw new Error(value.error);
  }
  return value;
}

/** The face over a mirror; `sealSession` derives the rest (the folds, `events()`, `deliver`). */
function sealMirror(
  mirror: Mirror,
  started: Started,
  runtimes: RemoteRuntimes,
): Session {
  const control = async (
    command: ControlCommand<RecordPairOp>,
  ): Promise<ControlResult> => {
    const { op } = command;
    const answer = await runtimes.control(mirror.sessionId, command);
    if (answer.requestId === undefined) {
      throw new Error(
        `the machine answered ${op} without naming its request record`,
      );
    }
    const pair = await mirror.pairWhen(answer.requestId);
    if (pair === null) {
      throw new Error(
        `the machine answered ${op}, but its records did not come`,
      );
    }
    return pair;
  };
  const members = async (): Promise<MembersReply> =>
    runtimes.rpc("session.members", { sessionId: mirror.sessionId });
  const { members: has } = started;
  // Compaction, goal operations and answers use the daemon reply directly.
  return sealSession({
    id: mirror.sessionId,
    runtimeId: started.runtimeId,
    capabilities: started.capabilities,
    prompt: async (input: string, options?: PromptOptions) =>
      control({ op: "prompt", args: { input, options } }),
    ...(has.steer
      ? {
          steer: async (input: string, options?: InputOptions) =>
            control({ op: "steer", args: { input, options } }),
        }
      : {}),
    queue: async (input: string, options?: InputOptions) =>
      control({ op: "queue", args: { input, options } }),
    ...(has.withdraw
      ? {
          withdraw: async (inputId: string) =>
            control({ op: "withdraw", args: { value: inputId } }),
        }
      : {}),
    ...(has.stopTask
      ? {
          stopTask: async (taskId: string) =>
            control({ op: "stopTask", args: { value: taskId } }),
        }
      : {}),
    ...(has.compact && has.compactControl === true
      ? {
          compact: async (): Promise<CompactionOutcome> =>
            asOutcome<CompactionOutcome>(
              await runtimes.control(mirror.sessionId, {
                op: "compact",
                args: {},
              }),
            ),
        }
      : {}),
    ...(has.goal === true && has.goalControl === true
      ? {
          goal: {
            set: async (options: GoalSetOptions) =>
              asOutcome<ControlOutcome>(
                await runtimes.control(mirror.sessionId, {
                  op: "goalSet",
                  args: { options },
                }),
              ),
            read: async () =>
              asOutcome<ControlOutcome>(
                await runtimes.control(mirror.sessionId, {
                  op: "goalRead",
                  args: {},
                }),
              ),
            clear: async () =>
              asOutcome<ControlOutcome>(
                await runtimes.control(mirror.sessionId, {
                  op: "goalClear",
                  args: {},
                }),
              ),
          },
        }
      : {}),
    ...(has.answerQuestion
      ? {
          answerQuestion: async (
            requestId: string,
            answer: ControlArgs["answerQuestion"]["answer"],
          ): Promise<AnswerOutcome> =>
            runtimes.control(mirror.sessionId, {
              op: "answerQuestion",
              args: { requestId, answer },
            }),
        }
      : {}),
    abort: async () => {
      const result = await control({ op: "abort", args: {} });
      return result;
    },
    rawEvents: (observer: RawEventObserver, cursor?: Cursor) =>
      mirror.kernel.rawEvents(observer, cursor),
    records: () => mirror.kernel.records(),
    graph: () => mirror.kernel.graph(),
    ...(has.resources
      ? {
          resources: async (): Promise<SessionResources | null> =>
            unwrapMemberResult((await members()).resources),
        }
      : {}),
    ...(has.contextBreakdown
      ? {
          contextBreakdown: async (): Promise<ContextBreakdown | null> => {
            if (runtimes.hasCapability("session.contextBreakdown")) {
              const reply = await runtimes.rpc(
                "session.contextBreakdown",
                { sessionId: mirror.sessionId },
                30_000,
              );
              return reply.breakdown;
            }
            return unwrapMemberResult((await members()).contextBreakdown);
          },
        }
      : {}),
    ...(has.nativeSessionFile
      ? {
          nativeSessionFile: async (): Promise<string | null> =>
            unwrapMemberResult((await members()).nativeSessionFile),
        }
      : {}),
    dispose: async () => {
      await control({ op: "dispose", args: {} });
    },
  });
}
