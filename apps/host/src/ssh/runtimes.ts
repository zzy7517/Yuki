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
import {
  DEFAULT_BRIDGE_FETCH_TIMEOUT_MS,
  forwardJsonRpcOverHttp,
  jsonRpcErrorLines,
  jsonRpcIdsOf,
} from "@yuki/mcp-bridge/jsonrpc";
import { createHash, randomUUID } from "node:crypto";
import {
  createSessionKernel,
  sealSession,
  type SessionKernel,
} from "@botiverse/oar/kernel";
import {
  ModelConfirmationError,
  ResumeCwdError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
  type AuthStatus,
  type AuthStatusOptions,
  type AvailableInstallation,
  type CompactionOutcome,
  type CommandEntry,
  type ControlOutcome,
  type ControlResult,
  type ContextBreakdown,
  type Cursor,
  type GoalSetOptions,
  type InventoryReader,
  type InventoryResult,
  type SkillEntry,
  type ToolEntry,
  type McpServerEntry,
  type InstallationProbeOptions,
  type InstallationSnapshot,
  type InventoryOptions,
  type InputOptions,
  type ListModelsOptions,
  type ListModelsResult,
  type McpServer,
  type McpToolsListChanged,
  type ManualCompaction,
  type ModelLister,
  type PlacementRequest,
  type PromptOptions,
  type RawEvent,
  type RawEventObserver,
  type ResumedSessionOptions,
  type Runtime,
  type RuntimeBrand,
  type RuntimePlatform,
  type Session,
  type SessionCapabilityDeclaration,
  type SessionOptions,
  type SessionResources,
} from "@botiverse/oar";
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
  type RemoteProfileRef,
  type RemoteSessionStatus,
  type ReplyOf,
  type SessionAlreadyExistsData,
  type Started,
} from "@yuki/remote-protocol";
import {
  filterLeaderMcpServers,
  isLeaderLaunch,
  rowOf,
  RUNTIME_CACHE_TTL_MS,
  RUNTIME_UNNAMED,
  TimedCache,
  YUKI_MCP_BRIDGE_NAME,
} from "@yuki/runtimes";
import { Refusal } from "../wire";
import type { McpIdempotency } from "../mcp/idempotency";
import { RemoteProgram, RemoteRefusal } from "./remote";

/** The daemon no longer has the records after `afterSeq`: the host must open the conversation again, not resume. */
class GapError extends Error {
  constructor(
    readonly sessionId: string,
    readonly afterSeq: number,
    readonly earliestSeq: number | null,
  ) {
    super(
      `records after seq ${afterSeq} of session ${sessionId} are gone on the machine${earliestSeq === null ? "" : ` (earliest kept: ${earliestSeq})`}`,
    );
    this.name = "GapError";
  }
}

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

/** What oar threw on the machine, rebuilt here as the class it was: the words are oar's own, and the data carries what the class knows. */
function rebuildRemoteError(error: RemoteRefusal): Error {
  const data = (error.data ?? {}) as Record<string, unknown>;
  switch (data.kind) {
    case "unsupported_option": {
      if (data.resumeCwd !== undefined) {
        const details = data.resumeCwd as ConstructorParameters<
          typeof ResumeCwdError
        >[1];
        return new ResumeCwdError(error.message, details);
      }
      return new UnsupportedOptionError(data.option as never, error.message);
    }
    case "session_not_found":
      return new SessionNotFoundError(String(data.sessionId), error.message, {
        method: "oar/open",
        native: {},
      });
    case "session_unavailable":
      return new SessionUnavailableError(
        String(data.sessionId),
        error.message,
        {
          reason: data.reason as "archived" | "in_use",
          method: "oar/open",
          native: {},
        },
      );
    case "runtime_failure": {
      const status = data.status;
      return new RuntimeFailureError(
        data.failure as never,
        error.message,
        typeof status === "number" ? { status } : {},
      );
    }
    case "model_confirmation":
      return new ModelConfirmationError(error.message, {
        requested: String(data.requested),
        reported: (data.reported as string | null) ?? null,
      });
    default: {
      const rebuilt = new Error(error.message);
      rebuilt.name = String(data.name ?? "Error");
      return rebuilt;
    }
  }
}

/** One session's stream as the host holds it: the machine's records, in a kernel of the host's own. */
export class Mirror {
  readonly kernel: SessionKernel;
  #lastSeq = -1;
  #waiters: (() => void)[] = [];
  #closed: { reason: string } | null = null;
  /**
   * While set, the first record this takes is the one numbered so: the stream is being read again
   * from the machine's start of it, and what comes of the session meanwhile was sent before that
   * began, and comes again in it.
   */
  #first: number | null;
  #seqOffset: number;
  #shifted: boolean;
  #kernelCount = 0;
  /** Records came with a seq past what was expected: never applied, and the session is not to be read on. */
  gap: GapError | null = null;

  constructor(
    readonly sessionId: string,
    /** The seq of the first record this is to take, for a stream read again from its start. */
    first: number | null = null,
  ) {
    this.#seqOffset = first ?? 0;
    this.#shifted = this.#seqOffset !== 0;
    // The kernel numbers locally from zero. Restore the daemon's numbering before
    // retention and observer delivery so persisted cursors still refer to the same events.
    const base = createSessionKernel(sessionId, (record) =>
      this.#seqOffset === 0
        ? record
        : { ...record, seq: record.seq + this.#seqOffset },
    );
    const baseRawEvents = base.rawEvents;
    // OAR 0.159+ seeks cursor replays by array index (`afterSeq + 1`), assuming
    // 0-based dense `seq`. `Mirror` restores daemon seqs starting at `first` (and
    // after `resync`), where `log[i].seq` can exceed `i`. When shifted, replay from
    // index 0 and filter by the restored `record.seq > cursor.afterSeq`.
    const rawEvents: SessionKernel["rawEvents"] = (observer, cursor) => {
      if (cursor === undefined || !this.#shifted) {
        return baseRawEvents(observer, cursor);
      }
      if (cursor.sessionId !== sessionId) {
        throw new Error(
          `cursor belongs to session ${cursor.sessionId}, not ${sessionId}`,
        );
      }
      let afterSeq = cursor.afterSeq;
      return baseRawEvents(
        (record) => {
          if (record.seq <= afterSeq) return;
          afterSeq = record.seq;
          observer(record);
        },
        { sessionId: cursor.sessionId, afterSeq: -1 },
      );
    };
    this.kernel = Object.assign(base, { rawEvents });
    this.#first = first;
  }

  /** Re-align this mirror to accept records starting at `earliestSeq` after a `session.gap`. */
  resync(earliestSeq: number): void {
    this.#seqOffset = earliestSeq - this.#kernelCount;
    if (this.#seqOffset !== 0) this.#shifted = true;
    this.#first = earliestSeq;
    this.gap = null;
    this.#wake();
  }

  /** The last record applied (-1 before the first). */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  get closed(): { reason: string } | null {
    return this.#closed;
  }

  /**
   * Replay one of the machine's records into the kernel: false for one already there, or one
   * before the first this takes; a throw for a hole.
   */
  apply(record: RawEvent): boolean {
    if (this.gap) throw this.gap;
    if (this.#first !== null) {
      if (record.seq !== this.#first) return false;
      this.#lastSeq = this.#first - 1;
      this.#first = null;
    }
    if (record.seq <= this.#lastSeq) return false;
    if (record.seq !== this.#lastSeq + 1) {
      this.gap = new GapError(this.sessionId, this.#lastSeq, record.seq);
      this.#wake();
      throw this.gap;
    }
    const at = {
      receivedAt: record.receivedAt,
      sessionId: record.sessionId,
      agentPath: record.agentPath,
      ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
      ...(record.kind === "request" ? { id: record.id } : {}),
    };
    if (record.kind === "frame") this.kernel.frame(record.body, at);
    else if (record.kind === "request")
      this.kernel.request(record.direction, record.body, at);
    else this.kernel.respond(record.requestId, record.body, at);
    this.#kernelCount += 1;
    this.#lastSeq = record.seq;
    this.#wake();
    return true;
  }

  /** The machine's stream ended for this session (it was disposed, or its process went). */
  markClosed(reason: string): void {
    this.#closed = { reason };
    this.#wake();
  }

  /** The request and response records of a control the machine's kernel recorded under `requestId`. */
  pair(requestId: string): ControlResult | null {
    const records = this.kernel.records();
    const request = records.find(
      (record: RawEvent): record is Extract<RawEvent, { kind: "request" }> =>
        record.kind === "request" && record.id === requestId,
    );
    const response = records.find(
      (record: RawEvent): record is Extract<RawEvent, { kind: "response" }> =>
        record.kind === "response" && record.requestId === requestId,
    );
    return request === undefined || response === undefined
      ? null
      : { request, response };
  }

  /** Resolves once the pair is there: the daemon answers a control after the records it is read off, so it is, as a rule. */
  async pairWhen(
    requestId: string,
    ms = 30_000,
  ): Promise<ControlResult | null> {
    return await this.#wait(() => this.pair(requestId), ms);
  }

  /** Resolves once every record up to `seq` is applied (at once when they already are). */
  async until(seq: number, ms = 30_000): Promise<void> {
    await this.#wait(
      () => true,
      ms,
      () => this.#lastSeq >= seq || this.#closed !== null || this.gap !== null,
    );
    if (this.gap) throw this.gap;
    if (this.#lastSeq < seq)
      throw new Error(
        this.#closed?.reason ??
          `timed out replaying session ${this.sessionId} through record ${seq}`,
      );
  }

  async #wait<T>(
    read: () => T,
    ms: number,
    done: () => boolean = () => read() !== null,
  ): Promise<T | null> {
    if (done()) return read();
    return await new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((entry) => entry !== check);
        // Not a throw: the caller decides what a stream that stopped short means.
        resolve(null);
      }, ms);
      const check = (): void => {
        if (!done()) {
          this.#waiters.push(check);
          return;
        }
        clearTimeout(timer);
        resolve(read());
      };
      this.#waiters.push(check);
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter();
  }
}

/** What `Session.answerQuestion` answers with (oar exports the type from no entry point; it is read off the member). */
type AnswerOutcome = Awaited<
  ReturnType<NonNullable<Session["answerQuestion"]>>
>;

/** The host's end of the tool bridge (`mcp-bridge.ts` of the verification report). */
export class McpBridge {
  readonly #served = new Map<
    string,
    {
      url: string;
      headers: Readonly<Record<string, string>>;
      mcpSessionId: string | null;
      shimEpoch: number;
    }
  >();
  readonly #fetch: typeof fetch;
  readonly #idempotency: McpIdempotency | undefined;
  readonly #inFlight = new Map<string, Promise<readonly string[]>>();
  #warn: (message: string) => void;
  /** How lines go out: over the machine's client of the moment. */
  #out: ((method: string, params: Record<string, unknown>) => void) | null =
    null;

  constructor(
    warn: (message: string) => void,
    fetchImpl: typeof fetch = fetch,
    idempotency?: McpIdempotency,
  ) {
    this.#warn = warn;
    this.#fetch = fetchImpl;
    this.#idempotency = idempotency;
  }

  /** The client the bridge's lines travel on from now on; null when the machine is not connected. */
  set out(out:
    | ((method: string, params: Record<string, unknown>) => void)
    | null) {
    this.#out = out;
  }

  /** The entry is the host's served tools (an http entry): it stays here and only its name crosses. */
  served(
    server: McpServer,
  ): { url: string; headers: Readonly<Record<string, string>> } | null {
    if (!("type" in server) || server.type !== "http") return null;
    return { url: server.url, headers: { ...(server.headers ?? {}) } };
  }

  /** A bridge the host is about to ask the machine for: answered from now on when the CLI there writes. */
  register(
    bridgeId: string,
    served: { url: string; headers: Readonly<Record<string, string>> },
  ): void {
    this.#served.set(bridgeId, { ...served, mcpSessionId: null, shimEpoch: 0 });
  }

  /** The host closes a bridge: its tools stopped being served. */
  close(
    bridgeId: string,
    reason = "the host stopped serving these tools",
  ): void {
    if (this.#served.delete(bridgeId))
      this.#out?.("mcp.close", { bridgeId, reason });
  }

  /**
   * The machine says the CLI's MCP server process is gone. The bridge stays the session's: a CLI
   * starts such a server more than once in a session (a probe as it opens, then the one a turn
   * speaks to), and what the next one writes is served here again. The MCP session the old
   * process opened went with it, so the next line begins a new one.
   */
  shimGone(bridgeId: string): void {
    const entry = this.#served.get(bridgeId);
    if (entry !== undefined) {
      entry.mcpSessionId = null;
      entry.shimEpoch += 1;
    }
  }

  /** The host stops serving a bridge of its own accord: the session it was made for is over, or was never opened. */
  forget(bridgeId: string): void {
    this.#served.delete(bridgeId);
  }

  /** The CLI's MCP client wrote a line (through the daemon): post it to the host's tools; answer with a line. */
  async fromRemote(bridgeId: string, data: string): Promise<void> {
    const entry = this.#served.get(bridgeId);
    const ids = jsonRpcIdsOf(data);
    if (entry === undefined) {
      this.#answerError(
        bridgeId,
        ids,
        `no bridge ${bridgeId} on the host`,
        ErrorCode.unknown_bridge,
      );
      return;
    }
    const callKey = toolCallIdempotencyKey(bridgeId, entry.shimEpoch, data);
    if (callKey !== null) {
      const cached = this.#idempotency?.get(callKey);
      if (cached !== undefined) {
        this.#toRemote(bridgeId, cached);
        return;
      }
      const running = this.#inFlight.get(callKey);
      if (running !== undefined) {
        let lines: readonly string[];
        try {
          lines = await running;
        } catch (error) {
          this.#answerError(
            bridgeId,
            ids,
            error instanceof Error ? error.message : String(error),
            ErrorCode.bridge_disconnected,
          );
          return;
        }
        const after = this.#idempotency?.get(callKey);
        if (after !== undefined) {
          this.#toRemote(bridgeId, after);
        } else if (lines.length > 0) {
          for (const line of lines) {
            this.#toRemote(bridgeId, line);
          }
        } else {
          this.#answerError(
            bridgeId,
            ids,
            "in-flight tool call produced no response",
            ErrorCode.bridge_disconnected,
          );
        }
        return;
      }
    }
    const work = this.#forward(bridgeId, entry, data, callKey);
    if (callKey !== null) {
      this.#inFlight.set(callKey, work);
      try {
        await work;
      } finally {
        if (this.#inFlight.get(callKey) === work) {
          this.#inFlight.delete(callKey);
        }
      }
    } else {
      await work;
    }
  }

  async #forward(
    bridgeId: string,
    entry: {
      url: string;
      headers: Readonly<Record<string, string>>;
      mcpSessionId: string | null;
      shimEpoch: number;
    },
    data: string,
    callKey: string | null,
  ): Promise<readonly string[]> {
    const forwarded = await forwardJsonRpcOverHttp({
      fetchImpl: this.#fetch,
      url: entry.url,
      headers: entry.headers,
      mcpSessionId: entry.mcpSessionId,
      line: data,
      timeoutMs: DEFAULT_BRIDGE_FETCH_TIMEOUT_MS,
      errorCode: ErrorCode.bridge_disconnected,
    });
    entry.mcpSessionId = forwarded.mcpSessionId;
    if (forwarded.warning !== undefined) {
      this.#warn(`[ssh] bridge ${bridgeId.slice(0, 8)}: ${forwarded.warning}`);
    }
    const outLines = forwarded.lines.map((line) => `${line}\n`);
    const [singleLine] = outLines;
    if (
      callKey !== null &&
      forwarded.ok === true &&
      outLines.length === 1 &&
      singleLine !== undefined
    ) {
      this.#idempotency?.set(callKey, singleLine);
    }
    for (const line of outLines) {
      this.#toRemote(bridgeId, line);
    }
    return outLines;
  }

  #toRemote(bridgeId: string, data: string): void {
    this.#out?.("mcp.write", { bridgeId, data });
  }

  /** A failure the CLI's client must hear as a JSON-RPC error for every request id, never as silence. */
  #answerError(
    bridgeId: string,
    ids: readonly (number | string)[],
    message: string,
    code: number,
  ): void {
    this.#warn(`[ssh] bridge ${bridgeId.slice(0, 8)}: ${message}`);
    for (const line of jsonRpcErrorLines(ids, code, message)) {
      this.#toRemote(bridgeId, `${line}\n`);
    }
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const field = obj[key];
    if (field === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(field)}`);
  }
  return `{${parts.join(",")}}`;
}

function toolCallIdempotencyKey(
  bridgeId: string,
  shimEpoch: number,
  line: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const record = parsed as { method?: unknown; id?: unknown; params?: unknown };
  if (record.method !== "tools/call") return null;
  if (typeof record.id !== "number" && typeof record.id !== "string")
    return null;
  const params =
    typeof record.params === "object" &&
    record.params !== null &&
    !Array.isArray(record.params)
      ? (record.params as Record<string, unknown>)
      : undefined;
  const payload =
    params === undefined
      ? null
      : { name: params.name ?? null, arguments: params.arguments ?? null };
  const digest = createHash("sha256")
    .update(canonicalJson(payload))
    .digest("hex")
    .slice(0, 32);
  const idTag = `${typeof record.id === "number" ? "n" : "s"}:${String(record.id)}`;
  return `${bridgeId}:${shimEpoch}:${idTag}:${digest}`;
}

/** One remote runtime, as thin as the `Runtime` contract allows. */
export class ThinRuntime implements Runtime {
  /**
   * The machine's own command or skill list, its CLI asked there. An older daemon, or a failed
   * ask, is unsupported.
   */
  readonly #catalog =
    <T>(
      ask: (
        installation: AvailableInstallation,
        options?: InventoryOptions,
      ) => Promise<InventoryResult<T>>,
    ): InventoryReader<T> =>
    async (installation, options) => {
      try {
        return await ask(installation, options);
      } catch (error) {
        return {
          kind: "unsupported",
          code: "transport_unavailable",
          reason:
            error instanceof Error
              ? error.message
              : "the machine did not return this list",
        };
      }
    };

  readonly skills: InventoryReader<SkillEntry> = this.#catalog(
    async (installation, options) =>
      await this.runtimes.rpc(
        "runtime.skills",
        {
          runtimeId: this.id,
          installation,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        120_000,
      ),
  );
  readonly mcpServers: InventoryReader<McpServerEntry> = this.#catalog(
    async (installation, options) =>
      await this.runtimes.rpc(
        "runtime.mcpServers",
        {
          runtimeId: this.id,
          installation,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        120_000,
      ),
  );
  readonly tools: InventoryReader<ToolEntry> = this.#catalog(
    async (installation, options) =>
      await this.runtimes.rpc(
        "runtime.tools",
        {
          runtimeId: this.id,
          installation,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        120_000,
      ),
  );
  readonly commands: InventoryReader<CommandEntry> = this.#catalog(
    async (installation, options) =>
      await this.runtimes.rpc(
        "runtime.commands",
        {
          runtimeId: this.id,
          installation,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        120_000,
      ),
  );

  constructor(
    readonly runtimes: RemoteRuntimes,
    readonly id: string,
    private readonly declared: PlacementRequest = "auto",
  ) {}

  get placement(): PlacementRequest {
    return this.declared;
  }

  withPlacement(placement: PlacementRequest): Runtime {
    return new ThinRuntime(this.runtimes, this.id, placement);
  }

  /** What the machine declared; unknown until the first inventory. */
  get #inventory(): Inventory | undefined {
    return this.runtimes.inventory(this.id);
  }

  get brand(): RuntimeBrand {
    return this.#inventory?.brand ?? { name: this.id, icon: null };
  }

  get execution(): "process" | "in_process" | null {
    return this.#inventory?.execution ?? null;
  }

  get minVersion(): string {
    const version = this.#inventory?.minVersion;
    if (version !== undefined) return version;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return version;
  }

  get verifiedPlatforms(): readonly RuntimePlatform[] {
    const platforms = this.#inventory?.verifiedPlatforms;
    if (platforms !== undefined) return platforms;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return platforms;
  }

  get refusedSessionOptions(): Record<string, string> {
    const options = this.#inventory?.refusedSessionOptions;
    if (options !== undefined) return options;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return options;
  }

  get resumedSessionOptions(): ResumedSessionOptions {
    const options = this.#inventory?.resumedSessionOptions;
    if (options !== undefined) return options;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return options;
  }

  get mcpToolsListChanged(): McpToolsListChanged {
    const changed = this.#inventory?.mcpToolsListChanged;
    if (changed !== undefined) return changed;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return changed;
  }

  get manualCompaction(): ManualCompaction {
    const compaction = this.#inventory?.manualCompaction;
    if (compaction !== undefined) return compaction;
    // @ts-expect-error exactOptionalPropertyTypes: absence is undefined, the read of an optional property
    return compaction;
  }

  /** Pure and synchronous, as the contract asks: what the last inventory said for this runtime. */
  sessionCapabilities(
    installation: AvailableInstallation,
  ): SessionCapabilityDeclaration {
    void installation;
    return this.#inventory?.capabilities ?? {};
  }

  /** What the machine has installed of it: asked there, and kept a minute. */
  readonly installation = async (
    options?: InstallationProbeOptions,
  ): Promise<InstallationSnapshot> => {
    const inventory = await this.runtimes.ask(this.id, options);
    return inventory.installation ?? { kind: "not_found" };
  };

  readonly listModels: ModelLister = async (
    installation: AvailableInstallation,
    options?: ListModelsOptions,
  ): Promise<ListModelsResult> =>
    await this.runtimes.rpc("runtime.models", {
      runtimeId: this.id,
      installation,
      options,
    });

  async authStatus(
    installation: AvailableInstallation,
    options?: AuthStatusOptions,
  ): Promise<AuthStatus> {
    return await this.runtimes.rpc("runtime.authStatus", {
      runtimeId: this.id,
      installation,
      options,
    });
  }

  /** Open a session on the machine for whoever asks by name; the host opens through `RemoteRuntimes.open`. */
  readonly session = async (
    installation: AvailableInstallation,
    options: SessionOptions,
  ): Promise<Session> =>
    await this.runtimes.open(this, installation, options, randomUUID());

  /** Return a ThinRuntime view that opens sessions under a deterministic `hostId` (used for tracked manual subagents). */
  forHostId(
    hostId: string,
    extra?: {
      readonly profile?: RemoteProfileRef;
      readonly profileId?: string;
    },
  ): Runtime {
    const base = this;
    return Object.assign(Object.create(base) as ThinRuntime, {
      session: async (
        installation: AvailableInstallation,
        options: SessionOptions,
      ): Promise<Session> =>
        await base.runtimes.open(base, installation, options, hostId, extra),
    });
  }
}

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
      if (event.agentPath.length > 0) return;
      switch (event.kind) {
        case "turn_started":
          going = true;
          begun = event.requestId;
          break;
        case "input_queued":
          // A clipped replay may start after the original prompt request.
          if (runtime === "claude") going = true;
          break;
        case "turn_ended":
          going = false;
          break;
        case "control_rejected":
          if (event.requestId === begun) going = false;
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
  readonly #mirrors = new Map<string, Mirror>();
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
    if (this.#program === null) throw offline(this.machineId);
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
    return this.#mirrors.get(sessionId);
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
    for (const off of this.#offs.splice(0)) off();
    this.#program = program;
    for (const id of program.hello.runtimes)
      if (!this.#thin.has(id)) this.#thin.set(id, new ThinRuntime(this, id));
    this.#bridge.out = (method, params) => program.notify(method, params);
    this.#offs.push(
      program.on("session.record", (params) => this.#record(params)),
      program.on("session.closed", (params) =>
        this.#ended(
          String(params.sessionId),
          String(params.reason ?? "closed"),
        ),
      ),
      program.on("session.gap", (params) => {
        const sessionId = String(params.sessionId);
        for (const handler of [...this.#gapped]) handler(sessionId);
        const earliestSeq = Number(params.earliestSeq);
        if (
          this.#mirrors.has(sessionId) &&
          Number.isSafeInteger(earliestSeq) &&
          earliestSeq > 0
        ) {
          void this.#resyncAfterGap(program, sessionId, earliestSeq);
          return;
        }
        this.#ended(sessionId, "what the machine kept of it was lost");
      }),
      program.on(
        "mcp.write",
        (params) =>
          void this.#bridge.fromRemote(
            String(params.bridgeId),
            String(params.data ?? ""),
          ),
      ),
      program.on("mcp.close", (params) =>
        this.#bridge.shimGone(String(params.bridgeId)),
      ),
      program.onEnd(() => {
        if (this.#program === program) {
          this.#program = null;
          this.#bridge.out = null;
        }
      }),
    );
  }

  async #resyncAfterGap(
    program: RemoteProgram,
    sessionId: string,
    earliestSeq: number,
  ): Promise<void> {
    const mirror = this.#mirrors.get(sessionId);
    if (mirror === undefined || this.#program !== program) return;
    try {
      mirror.resync(earliestSeq);
      const attached = await this.rpc(
        "session.attach",
        { sessionId, afterSeq: earliestSeq - 1 },
        60_000,
      );
      if (this.#program !== program) return;
      program.adopt(sessionId, attached.hostId, attached.dead, attached.reason);
      await mirror.until(attached.toSeq);
      if (attached.dead) {
        this.#ended(sessionId, attached.reason ?? "closed");
      }
    } catch {
      if (this.#program === program) {
        this.#ended(sessionId, "what the machine kept of it was lost");
      }
    }
  }

  /** The machine's session is over, or cannot be read on from: whoever holds a face over it is told. */
  #ended(sessionId: string, reason: string): void {
    this.#mirrors.get(sessionId)?.markClosed(reason);
    // Its bridges end with it: nothing is served for a session that can no longer run.
    for (const bridgeId of this.#bridgesOf.get(sessionId) ?? [])
      this.#bridge.forget(bridgeId);
    this.#bridgesOf.delete(sessionId);
    this.#rustActivations.delete(sessionId);
    for (const handler of [...this.#closed]) handler(sessionId, reason);
  }

  /** Detach listeners, bridges, and cached runtime metadata when this host is removed. */
  dispose(): void {
    for (const off of this.#offs.splice(0)) off();
    this.#program = null;
    this.#bridge.out = null;
    for (const bridgeIds of this.#bridgesOf.values()) {
      for (const bridgeId of bridgeIds) this.#bridge.forget(bridgeId);
    }
    this.#bridgesOf.clear();
    this.#rustActivations.clear();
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
      )
        throw rebuildRemoteError(error);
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
    return await this.require().control<O>(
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
    return await this.#inventories.get(runtimeId, () =>
      this.rpc("runtime.inventory", { runtimeId }, 120_000),
    );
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
    if (fresh) this.#inventories.invalidate(id);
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
          if (error instanceof RemoteRefusal && error.remoteCode === -1)
            throw offline(this.machineId);
          throw error;
        });
      },
      fresh,
    );
  }

  /** Every runtime as `agents.runtimes` shows them, each asked on its own and kept a minute. */
  async infos(fresh = false): Promise<AgentRuntimeInfo[]> {
    return await Promise.all(this.ids.map((id) => this.info(id, fresh)));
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
    if (model === null) return undefined;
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
    extra?: {
      readonly rustSignature?: string;
      readonly runtimeLibrary?: boolean;
      readonly profile?: RemoteProfileRef;
      readonly profileId?: string;
      readonly rustAcceleration?: {
        readonly enabled: boolean;
        readonly includePromptHint?: boolean;
      };
    },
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
          ...(extra?.rustSignature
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
    } catch (error) {
      for (const { bridgeId } of bridges) this.#bridge.forget(bridgeId);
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
        if (one !== null) named.set(server.name, one);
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
    if (this.held(started.sessionId)) return await this.#anew(started);
    program.adopt(started.sessionId, started.hostId, false, null);
    const mirror = this.hold(started.sessionId);
    await mirror.until(started.lastSeq);
    return sealMirror(mirror, started, this);
  }

  /** Whether the host keeps anything of a session of the machine: a mirror of its stream, or where the client read it to. */
  held(sessionId: string): boolean {
    return this.#mirrors.has(sessionId) || this.require().held(sessionId);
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
    program.forget(sessionId);
    this.#mirrors.set(sessionId, new Mirror(sessionId, 0));
    const { mirror, attached } = await this.#replay(sessionId);
    return sealMirror(mirror, { ...started, lastSeq: attached.toSeq }, this);
  }

  /** Install the replay boundary before attaching: records can precede the RPC answer. */
  async #replay(sessionId: string, claimBridges = false) {
    const program = this.require();
    const existing = this.#mirrors.get(sessionId);
    if (
      existing !== undefined &&
      (existing.closed !== null || existing.gap !== null)
    ) {
      program.forget(sessionId);
      this.#mirrors.set(sessionId, new Mirror(sessionId, 0));
    }
    const attach = async (afterSeq: number): Promise<Attached> =>
      await this.rpc(
        "session.attach",
        claimBridges
          ? { sessionId, afterSeq, claimBridges: true }
          : { sessionId, afterSeq },
        120_000,
      );
    try {
      const attached = await attach(-1).catch((error: unknown) => {
        if (
          !(error instanceof RemoteRefusal) ||
          error.remoteCode !== ErrorCode.gap
        )
          throw error;
        const earliest = (error.data as { earliestSeq?: number } | undefined)
          ?.earliestSeq;
        if (
          earliest === undefined ||
          !Number.isSafeInteger(earliest) ||
          earliest <= 0
        )
          throw error;
        this.#mirrors.set(sessionId, new Mirror(sessionId, earliest));
        return attach(earliest - 1);
      });
      const mirror = this.hold(sessionId);
      program.adopt(sessionId, attached.hostId, attached.dead, attached.reason);
      await mirror.until(attached.toSeq);
      return { mirror, attached };
    } catch (error) {
      program.forget(sessionId);
      this.#mirrors.delete(sessionId);
      throw error;
    }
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
    const { mirror, attached } = await this.#replay(
      sessionId,
      hasCustomBridges,
    );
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
      if (match === null) this.#bridge.forget(bridge.bridgeId);
      else this.#bridge.register(bridge.bridgeId, match);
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
    let mirror = this.#mirrors.get(sessionId);
    if (mirror === undefined) {
      mirror = new Mirror(sessionId);
      this.#mirrors.set(sessionId, mirror);
    }
    return mirror;
  }

  #record(params: Record<string, unknown>): void {
    const sessionId = String(params.sessionId);
    const record = params.record as RawEvent | undefined;
    if (record === undefined) return;
    let mirror = this.#mirrors.get(sessionId);
    if (mirror === undefined) {
      // Records of a session whose open has not answered yet.
      mirror = this.hold(sessionId);
    }
    try {
      mirror.apply(record);
    } catch (error) {
      if (!(error instanceof GapError)) throw error;
      // What came is past a hole: the session is not to be read on from here.
      mirror.markClosed("a record came that the host cannot place");
    }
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
  if (value === undefined || value === null) return null;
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
    if (answer.requestId === undefined)
      throw new Error(
        `the machine answered ${op} without naming its request record`,
      );
    const pair = await mirror.pairWhen(answer.requestId);
    if (pair === null)
      throw new Error(
        `the machine answered ${op}, but its records did not come`,
      );
    return pair;
  };
  const members = async (): Promise<MembersReply> =>
    await runtimes.rpc("session.members", { sessionId: mirror.sessionId });
  const { members: has } = started;
  // Compaction, goal operations and answers use the daemon reply directly.
  return sealSession({
    id: mirror.sessionId,
    capabilities: started.capabilities,
    prompt: async (input: string, options?: PromptOptions) =>
      await control({ op: "prompt", args: { input, options } }),
    ...(has.steer
      ? {
          steer: async (input: string, options?: InputOptions) =>
            await control({ op: "steer", args: { input, options } }),
        }
      : {}),
    queue: async (input: string, options?: InputOptions) =>
      await control({ op: "queue", args: { input, options } }),
    ...(has.withdraw
      ? {
          withdraw: async (inputId: string) =>
            await control({ op: "withdraw", args: { value: inputId } }),
        }
      : {}),
    ...(has.stopTask
      ? {
          stopTask: async (taskId: string) =>
            await control({ op: "stopTask", args: { value: taskId } }),
        }
      : {}),
    ...(has.compact && has.compactControl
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
    ...(has.goal && has.goalControl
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
            await runtimes.control(mirror.sessionId, {
              op: "answerQuestion",
              args: { requestId, answer },
            }),
        }
      : {}),
    abort: async () => await control({ op: "abort", args: {} }),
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
