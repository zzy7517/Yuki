/*
 * Sessions: an agent's side of a conversation, as its runtime holds it.
 *
 * A session is one runtime conversation (a Claude Code or Codex thread, reached through oar). The
 * host keeps what the runtime said in it (`session_entry`, in the clients' message shapes), and
 * what the runtime calls it (`native_id`), so the same conversation continues after a restart or
 * after an idle process was let go.
 *
 * - `Sessions` coordinates `SessionStore` and `Live`: which session holds a side of a conversation, opening
 *   one, and the sections a client reads (`core`, `transcript`, `usage`, `model`).
 * - `Live` is a runtime session that is open right now: one turn at a time, folded (`fold.ts`) into
 *   rows as it happens.
 *
 * What a session opens with, the effort asked for a thinking level, resuming, and letting an
 * idle process go.
 *
 * Each member session belongs to its conversation. The execution chat of a
 * task supplies the task id for MCP, usage and worktree cleanup. The source
 * chat that receives the report keeps its own independent session.
 *
 * An agent pinned to an SSH machine has its sessions there (`ssh/runtimes.ts`, the thin runtime):
 * the runtime session is the machine's daemon's, and what it says is streamed here and folded the
 * same way. Such a session is not this host's to end when the host stops: it is let go of
 * (`Live.detach`) and goes on there, and a host that starts again takes it up from where its
 * transcript stood (`rejoin`, by `remoteSeq`).
 */
import {
  SessionNotFoundError,
  SessionUnavailableError,
  type AnswerQuestionOutcome,
  type CommandEntry,
  type GoalSetOptions,
  type InputImage,
  type InputOrigin,
  type RefusedSessionOptions,
  type Runtime,
  type Session,
  type SessionOptions,
  type UserQuestionAnswer,
} from "@botiverse/oar";
import {
  leaderOptions,
  type ProfileEnvOverlay,
  nativeUsage,
  effortFor,
  effortsFor,
  type Offering,
} from "@yuki/runtimes";
import type { RemoteProfileRef } from "@yuki/remote-protocol";
import type { RuntimeProfiles } from "../runtime-profiles";
import type { SessionMcp } from "@yuki/machine-library/mcp/session";
import type { LocalDaemon } from "../local-daemon";
import type {
  AgentMessage,
  ChatAsk,
  NativeChildDetail,
  RustSessionActivation,
  SessionBreakdownResult,
  TranscriptSection,
  Usage,
} from "@yuki/client-contracts";
import type { AgentSnapshot } from "../agents";
import type { Wire } from "@yuki/host-core/pipe/wire-service";

import { ThinRuntime } from "../ssh/thin-runtime";
import type { RemoteRuntimes } from "../ssh/runtimes";
import {
  messageOf,
  newId,
  type Store,
  sqlNullableText,
  sqlText,
  rowOf,
} from "@yuki/host-core/store";
import { PriceCatalog } from "../usage/pricing";
import { contextReport, baselineContextSources } from "./context-report";
import type { StoredTurnContextSources } from "./context-sources";
export type { StoredTurnContextSources };
import { SessionViews } from "./views";
import {
  loadNativeChildRecords,
  NativeChildWrites,
  settlePersistedNativeChildren,
} from "./native-child-store";
import { cleanSessionTitle } from "../conversations/naming";
import type { Fold, UsageDelta, RunEnd } from "./fold";

import type { SessionTaskOutputSignal } from "../tasks/output";
import {
  SessionStore,
  type SessionRecord,
  type SessionHistory,
  type ProjectTurn,
} from "./store";
import {
  Live,
  Gone,
  Unavailable,
  type RunOutcome,
  type Turn,
  type TurnOptions,
  type TurnOpen,
  type LiveStart,
  type HeldLanding,
  type HeldTurn,
  type SteerAttempt,
} from "./live";
export {
  Live,
  Unavailable,
  type RunOutcome,
  type SessionLedger,
  type TurnOptions,
  type TurnOpen,
  type HeldLanding,
  type HeldTurn,
  type SteerAttempt,
} from "./live";
import { Settings } from "../settings";
import {
  SessionLauncher,
  type ProjectSessionSettings,
  refusalsOf,
  supportsStdioMcp,
  declaredImages,
  sessionImages,
  unavailable,
  sessionInstructions,
} from "./launch";
export { disallowedToolsFor } from "./launch";
import { resumeStream, type ResumeOptions } from "./rejoin";
import { SessionToolServers, type ToolProviders } from "./tool-servers";
import { SessionLifecycle } from "./lifecycle";
import { modelIdOf, modelForLaunch } from "./model-id";
export type { SessionPurpose, SessionRecord } from "./store";

interface SessionTitles {
  afterTurn(record: SessionRecord, runId: string | null): Promise<void>;
  followsSession(record: SessionRecord): boolean;
  fromSession(record: SessionRecord, title: string): void;
}

export type { TaskToolServer } from "./tool-servers";
/** Whether a failed resume means the runtime no longer has the conversation to continue. */
function isUnlistedResume(error: unknown): boolean {
  // Kept but held by another process is another matter, and not this one.
  return (
    error instanceof SessionNotFoundError ||
    (error instanceof SessionUnavailableError && error.reason === "archived")
  );
}

interface SessionServices extends ToolProviders {
  onUsage: (record: SessionRecord) => void;
}

/**
 * The sessions the host keeps, and the runtime sessions it has open.
 */
export class Sessions {
  readonly #store: Store;
  readonly #wire: Wire;
  readonly #runtimes: Offering;
  readonly #agentOf: (agentId: string) => AgentSnapshot | undefined;
  readonly #primary: { id: string };
  /** The runtimes of an SSH machine, as thin clients of its remote program (`ssh/runtimes.ts`). */
  readonly #remote: (machineId: string) => RemoteRuntimes;
  /** Optional local SessionBroker hosting primary-machine sessions out of process. */
  readonly #localDaemon: LocalDaemon | undefined;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  readonly #records: SessionStore;
  readonly #launcher: SessionLauncher;
  readonly #lifecycle: SessionLifecycle;
  get #live(): ReadonlyMap<string, Live> {
    return this.#lifecycle.active;
  }
  readonly #taskOutputListeners = new Set<
    (signal: SessionTaskOutputSignal) => void
  >();
  readonly #views: SessionViews;
  readonly #childWrites: NativeChildWrites;
  /**
   * What a task's session is owed once the run working in it is over, by session: its agent's
   * model or runtime changed under the run (`remodel`, `retireAgent`).
   */
  readonly #owed = new Map<string, () => void>();
  /**
   * Whether a runtime takes images, once it has been asked: `installation` runs a binary, and a
   * briefing asks on every wake. A failure is not kept — the machine may be reachable next time.
   */
  readonly #imageCap = new Map<string, boolean>();
  readonly #tools: SessionToolServers;
  #services: Partial<SessionServices>;
  readonly #projectSettings:
    | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
    | undefined;
  readonly #runtimeProfiles: RuntimeProfiles | undefined;
  readonly #rustActivations = new Map<string, RustSessionActivation>();

  constructor(
    store: Store,
    options: {
      wire: Wire;
      runtimes: Offering;
      agentOf: (agentId: string) => AgentSnapshot | undefined;
      /** This machine: an agent pinned to any other has its sessions there, over SSH. */
      primary: { id: string };
      remote: (machineId: string) => RemoteRuntimes;
      /** Optional local SessionBroker hosting primary-machine sessions out of process. */
      localDaemon?: LocalDaemon | undefined;
      warn: (message: string) => void;
      now?: () => number;
      pricing?: PriceCatalog | undefined;
      onUsage?: SessionServices["onUsage"];
      conversationTools?: SessionServices["conversationTools"];
      browserTools?: SessionServices["browserTools"];
      /** Resolve project settings once for both local and SSH sessions. */
      projectSettings?:
        | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
        | undefined;
      /** Isolated per-account runtime profiles (local and SSH). */
      runtimeProfiles?: RuntimeProfiles | undefined;
    },
  ) {
    this.#store = store;
    this.#lifecycle = new SessionLifecycle({
      changed: (id) => {
        this.#views.push(id);
      },
      pushChildren: (id) => {
        this.#views.pushChildStreams(id);
      },
      flush: (live) => {
        this.#childWrites.flush(live);
      },
      warn: options.warn,
      drain: () => this.#localDaemon?.triggerDrain(),
    });
    this.#wire = options.wire;
    this.#runtimes = options.runtimes;
    this.#agentOf = options.agentOf;
    this.#primary = options.primary;
    this.#tools = new SessionToolServers(
      store,
      () => this.#services,
      (record) => this.isLeader(record),
      options.warn,
    );
    this.#launcher = new SessionLauncher({
      settings: new Settings(store),
      primaryId: options.primary.id,
      isLeader: (record) => this.isLeader(record),
      bugReview: (record) => this.#tools.bugReview(record),
      followsSession: (record) => this.#titles?.followsSession(record) ?? false,
      warn: options.warn,
    });
    this.#remote = options.remote;
    this.#localDaemon = options.localDaemon;
    this.#warn = options.warn;
    this.#now = options.now ?? Date.now;
    this.#services = options;
    this.#records = new SessionStore(
      store,
      this.#now,
      options.pricing ?? new PriceCatalog(),
      (record) => this.#services.onUsage?.(record),
    );
    this.#views = new SessionViews(
      options.wire,
      store,
      this.#records,
      this.#live,
      options.agentOf,
      this.#now,
    );
    this.#childWrites = new NativeChildWrites(
      store,
      this.#records,
      this.#live,
      options.warn,
    );
    this.#projectSettings = options.projectSettings;
    this.#runtimeProfiles = options.runtimeProfiles;
  }

  /** Actual Rust acceleration status observed for `sessionId` when it last opened. */
  rustActivationOf(sessionId: string): RustSessionActivation | undefined {
    return (
      this.#live.get(sessionId)?.rustActivation ??
      this.#rustActivations.get(sessionId)
    );
  }

  async #resolveProjectSettings(
    record: SessionRecord,
  ): Promise<ProjectSessionSettings> {
    if (record.purpose === "naming" || this.#projectSettings === undefined) {
      return { rust: { desired: false, signature: "off" } };
    }
    return this.#projectSettings(record);
  }

  // Bound by the product once the conversation store is ready. Shared
  // contexts (including chatless requests) carry their own project id.
  #leader: (record: SessionRecord) => boolean = () => false;
  useLeaderPolicy(resolve: (record: SessionRecord) => boolean): void {
    this.#leader = resolve;
  }

  isLeader(record: SessionRecord): boolean {
    return this.#leader(record);
  }

  #titles: SessionTitles | undefined;
  readonly #knownCommands = new Map<
    string,
    { readonly commands: readonly CommandEntry[]; readonly observedAt: string }
  >();

  useChatTitles(titles: SessionTitles): void {
    this.#titles = titles;
  }

  /** Install the product's providers before any work is recovered and release them together. */
  connectProduct(services: SessionServices): () => void {
    const previous = this.#services;
    this.#services = services;
    return () => {
      if (this.#services === services) {
        this.#services = previous;
      }
    };
  }

  /**
   * The catalog a session is opened with, beside the task tools. Set once the router is
   * listening; until then a session is opened with the task tools alone.
   */
  useMcp(mcp: SessionMcp): void {
    this.#tools.mcp = mcp;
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
    if (sessionId != null) {
      const live = this.#live.get(sessionId);
      if (live !== undefined) {
        return live.takesImages;
      }
    }
    const machine = this.#machineNamed(machineId);
    const key = `${machine ?? "here"}:${runtimeId}`;
    const cached = this.#imageCap.get(key);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const runtime = this.#runtimeOf(runtimeId, machine);
      if (runtime === undefined) {
        return false;
      }
      const installation = await this.#launcher.installed(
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
    const runtime = this.#runtimeOf(runtimeId, null);
    if (!runtime) {
      return false;
    }
    try {
      const installed = await this.#launcher.installed(runtime, {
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
    const machine = this.#machineNamed(machineId);
    let runtime = this.#runtimeOf(runtimeId, machine);
    if (
      runtime === undefined &&
      machine === null &&
      this.#localDaemon !== undefined
    ) {
      await this.#localDaemon.ensureConnected();
      runtime = this.#localDaemon.runtimes.get(runtimeId);
    }
    if (runtime === undefined) {
      return {};
    }
    const installation = await this.#launcher.installed(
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
  #daemonFor(
    machineId: string | null | undefined,
    nativeId?: string | null | undefined,
  ): RemoteRuntimes | null {
    const sshId = this.#machineNamed(machineId);
    if (sshId !== null) {
      return this.#remote(sshId);
    }
    if (this.#localDaemon === undefined) {
      return null;
    }
    if (nativeId !== undefined && nativeId !== null && nativeId !== "") {
      return this.#localDaemon.runtimesForSession(nativeId);
    }
    return this.#localDaemon.runtimes;
  }

  /** Resolve a runtime for spawning a manual subagent on `machineId`, ensuring the local broker is up when used. */
  async runtimeForSubagent(
    machineId: string | null | undefined,
    runtimeId: string,
  ): Promise<Runtime | undefined> {
    const sshId = this.#machineNamed(machineId);
    if (sshId !== null) {
      return this.#remote(sshId).get(runtimeId);
    }
    if (this.#localDaemon !== undefined) {
      await this.#localDaemon.ensureConnected();
      return this.#localDaemon.runtimes.get(runtimeId);
    }
    return this.#runtimes.seats.get(runtimeId)?.runtime;
  }

  /**
   * A machine as named by a caller, when it is not this one: null for this one's, by id or unnamed.
   * An agent's machine is asked the same way (`#machineNamed(agent.machineId)`): an agent pinned
   * to none, and one on the machine this host runs on, have their sessions here.
   */
  #machineNamed(machineId: string | null | undefined): string | null {
    return machineId !== null &&
      machineId !== undefined &&
      machineId !== this.#primary.id
      ? machineId
      : null;
  }

  /**
   * The runtime a session opens on: this machine's, or the thin client of an SSH machine's (which
   * is not there while the machine is not linked, and is said so as a page shows a refusal).
   */
  #runtimeOf(runtimeId: string, machineId: string | null): Runtime | undefined {
    if (machineId === null) {
      return this.#runtimes.seats.get(runtimeId)?.runtime;
    }
    const remote = this.#remote(machineId);
    remote.require();
    return remote.get(runtimeId);
  }

  /**
   * The host is starting: every session a conversation's member points at is shown, for clients
   * that follow one.
   *
   * A naming turn is over when its host is. One that was under way when the host stopped is left
   * unretired in the row (nobody was there to end it): it is retired here, and shown by nobody.
   */
  showAll(): void {
    for (const record of this.#records.restore()) {
      this.#views.show(record);
    }
  }

  get(id: string): SessionRecord | undefined {
    return this.#records.get(id);
  }

  /**
   * Every instance of an agent's context in a project that is not retired: one for each
   * directory a turn of the agent started in there.
   */
  instancesOf(projectId: string, agentId: string): SessionRecord[] {
    return this.#records.instancesOf(projectId, agentId);
  }

  /** The current project context for background collaboration, if any. */
  contextOf(projectId: string, agentId: string): SessionRecord | undefined {
    return this.#records.contextOf(projectId, agentId);
  }

  /**
   * The instance of an agent's context in a project that a turn starting in `cwd` works in.
   *
   * A context has one instance for each directory its turns started in, and one of them is the
   * current one (`agent_context`). The turn takes the current one when it starts where that one
   * does; else the instance that starts there, if there is one, and else a new one. Changing
   * which is current moves every chat's mark across with it: each instance keeps, per chat, how
   * far it was shown it (`session_seen`), and the chat's member row says the current one's.
   *
   * `marks` are the member rows of the agent in the project's ordinary chats, read when asked:
   * how far the context got in each, and (`from`) the last row in it that started the agent's
   * context over there. The member row is moved to the instance taken, as far as that instance
   * was shown the chat, and never back past a clearing.
   *
   * What comes back in `carried` is, for each chat the context went on in without this instance
   * (in the instance that left, or before this one was made), the rows the caller hands over as
   * background: from where this instance had got in that chat to as far as the context got there.
   * The caller tells the instance that much, once, and marks it told (`markTold`). Nothing is
   * carried for a chat the context got no further in than this instance was shown.
   *
   * `conversationId` is the chat the turn is in, where the turn is in one. Of two instances that
   * start in the same directory — what a migration leaves of an agent that had a session for each
   * of two chats that start there, and nothing else does — the one that was shown that chat
   * furthest is taken: the chat goes on where it got to in its own session, and nothing of it is
   * told again to the other.
   *
   * `reason` says why an instance other than the current one was taken, for the log.
   */
  forTurn(
    agent: AgentSnapshot,
    projectId: string,
    input: ProjectTurn,
  ): {
    record: SessionRecord;
    carried: ReadonlyMap<string, { from: number; upTo: number }>;
    reason: "current" | "another instance" | "new" | "new runtime";
  } {
    const instances = this.#records.projectChats(projectId, agent.id);
    // The agent answers on another runtime now: what it knew is kept as history and not resumed.
    const stale = instances.filter((one) => one.runtime !== agent.runtime);
    if (stale.length > 0) {
      for (const one of stale) {
        this.#records.retire(one.id);
        this.#hide(one.id);
        this.#views.push(one.id);
      }
      for (const one of [...this.#live.values()]) {
        if (stale.some((gone) => gone.id === one.record.id))
          void this.#lifecycle.release(one);
      }
    }
    const live = instances.filter((one) => one.runtime === agent.runtime);
    const currentId = this.#records.currentId(projectId, agent.id);
    const current = live.find((one) => one.id === currentId);
    // How far an instance was shown the chat the turn is in. The current instance's mark on it is
    // in the chat's member row until the instance leaves; another instance keeps it in `session_seen`.
    const shown = (one: SessionRecord): number => {
      const chat = input.conversationId;
      if (chat === undefined) {
        return 0;
      }
      return Math.max(
        this.#records.seen(one.id, chat),
        one.id === currentId
          ? (input.marks().find((mark) => mark.conversationId === chat)
              ?.lastSeq ?? 0)
          : 0,
      );
    };
    // The instance for this directory: the one shown the chat furthest, then the current one,
    // then the one last written to.
    const startingHere = live.filter((one) => one.cwd === input.cwd);
    const there = startingHere.sort(
      (a, b) =>
        shown(b) - shown(a) ||
        (a.id === currentId
          ? -1
          : b.id === currentId
            ? 1
            : b.updatedAt - a.updatedAt),
    )[0];
    if (current !== undefined && current === there) {
      return { record: current, carried: new Map(), reason: "current" };
    }
    const now = this.#now();
    const record: SessionRecord = there ?? {
      id: newId(),
      agentId: agent.id,
      conversationId: null,
      projectId,
      taskId: null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    const carried = this.#records.activateInstance(
      record,
      there === undefined,
      current,
      input,
    );
    if (there === undefined) {
      this.#views.show(record);
    }
    this.#warn(
      `[sessions] ${agent.name} in ${projectId}: ${there === undefined ? "a new context instance" : "another context instance"} for ${input.cwd}${current === undefined ? "" : ` (was ${current.cwd})`}`,
    );
    return {
      record,
      carried,
      reason:
        there === undefined
          ? stale.length > 0
            ? "new runtime"
            : "new"
          : "another instance",
    };
  }

  /** The session currently linked to this chat member. */
  of(agentId: string, conversationId: string): SessionRecord | undefined {
    return this.#records.of(agentId, conversationId);
  }

  /** Default to the member’s current session. A caller can continue a specific
   * session or explicitly request a fresh one with null. */
  ensure(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
    previous?: string | null,
  ): SessionRecord {
    const existing =
      previous === undefined
        ? this.of(agent.id, conversationId)
        : previous === null
          ? undefined
          : this.get(previous);
    if (
      existing &&
      !existing.retired &&
      existing.agentId === agent.id &&
      existing.purpose === "chat" &&
      existing.conversationId === conversationId &&
      // An instance of a project's context is no chat's side (`AgentContext.forTurn`).
      existing.projectId === null &&
      existing.runtime === agent.runtime
    ) {
      if (existing.taskId !== null && existing.cwd !== cwd) {
        this.#records.saveDirectory(existing.id, cwd);
        existing.cwd = cwd;
      }
      return existing;
    }
    const record = this.#newChat(agent, conversationId, cwd);
    this.#records.insertForMember(record);
    this.#views.show(record);
    return record;
  }

  #newChat(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
  ): SessionRecord {
    const now = this.#now();
    return {
      id: newId(),
      agentId: agent.id,
      conversationId,
      projectId: null,
      taskId:
        this.#store.readValue(
          sqlNullableText,
          "SELECT COALESCE(task_id,bug_review_task_id) FROM conversation WHERE id = ?",
          conversationId,
        ) ?? null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
  }

  /** Open before changing the recipient. A provisional row is retired until
   * commit, so failed launches and interrupted switches can never be resumed. */
  async prepareHandoff(
    agent: AgentSnapshot,
    conversationId: string,
    name: string,
    cwd: string,
    additionalDirectories: readonly string[],
    commit: (id: string) => void,
  ): Promise<void> {
    const record = this.#newChat(agent, conversationId, cwd);
    record.retired = true;
    this.#records.insert(record);
    let old: string[];
    try {
      await this.open(record, agent, name, {
        hostQuestions: true,
        additionalDirectories,
      });
      old = this.#records.commitHandoff(record, conversationId, commit);
    } catch (error) {
      const live = this.#live.get(record.id);
      if (live) {
        await this.#lifecycle.release(live);
      }
      throw error;
    }
    record.retired = false;
    this.#views.show(record);
    for (const id of old) {
      const live = this.#live.get(id);
      if (live) {
        void this.#lifecycle.release(live);
      }
      this.#hide(id);
      this.#views.push(id);
    }
  }

  /**
   * An instance of a context was shown a chat up to `seq`: from then on it is told only what
   * came after, in that chat as in the one it is working in. The chat's member row says the same
   * while it points at this instance, so a turn in that chat starts from there and not from the
   * beginning.
   */
  markTold(sessionId: string, conversationId: string, seq: number): void {
    this.#records.markTold(sessionId, conversationId, seq);
  }

  /**
   * One turn in a session of the host's own: `prompt` given as it is (verbatim, with none of the
   * agent's instructions around it, and with none of the host's tools to call), its answer, and the
   * session retired as soon as it ends.
   *
   * This is how a chat's title is tidied (`conversations/title.ts`) without borrowing the chat's
   * own session: what is asked here never enters the conversation's context. It is no side of any
   * chat (`purpose: "naming"`), so nothing that reads a chat's sessions finds it; what it spends
   * is the chat's all the same, since its row names the conversation. A turn that runs past
   * `timeoutMs` is stopped, and what it had said by then is thrown away. The time is the caller's
   * whatever the runtime does: a runtime session that is still being opened when it runs out is
   * never given the words, and is let go when its opening ends.
   */
  async oneshot(
    agent: AgentSnapshot,
    input: {
      /** Use the tool restrictions of a Leader with no host tools or questions. */
      restricted?: boolean;
      signal?: AbortSignal;
      /** The chat whose spending this is; null for a turn that belongs to no chat. */
      conversationId: string | null;
      /** Title requests use the agent's own directory. Structured output uses the selected project. */
      cwd: string;
      outputSchema?: SessionOptions["outputSchema"];
      /** What it is asked, word for word. */
      prompt: string;
      /** What the session is called while it is open. */
      name: string;
      /** How long the one turn may take. */
      timeoutMs: number;
    },
  ): Promise<{
    text: string;
    structuredOutput?: unknown;
    end: RunEnd;
    elapsedMs: number;
    /** The turn ran out of time: it was stopped, and `text` is nothing. */
    timedOut: boolean;
  }> {
    const now = this.#now();
    const record: SessionRecord = {
      id: newId(),
      agentId: agent.id,
      conversationId: input.conversationId,
      projectId: null,
      taskId: null,
      purpose: "naming",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    input.signal?.throwIfAborted();
    this.#records.insert(record);
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Said by the clock, and never taken back: from then on nothing more is asked of the runtime,
    // wherever its opening stands.
    let timedOut = false;
    const cancel = (): void => {
      void this.stop(record.id).catch(() => undefined);
    };
    input.signal?.addEventListener("abort", cancel, { once: true });
    const running = this.run(record, agent, input.prompt, input.name, {
      ...(input.restricted === true ? { restrictFork: true } : {}),
      verbatim: true,
      outputSchema: input.outputSchema,
      // Asked once the runtime session is open and before it is given the words: a turn whose time
      // ran out while its session was still being opened asks nothing of it.
      go: () => !timedOut && input.signal?.aborted !== true,
    });
    // What is open for the turn is let go, as soon as there is something to let go of. It may be
    // nobody yet: a runtime session that was still being opened when the turn ran out of time.
    const release = (): void => {
      const live = this.#live.get(record.id);
      if (live !== undefined) {
        void this.#lifecycle.release(live);
      }
    };
    try {
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
        }, input.timeoutMs);
      });
      const outcome = await Promise.race([running, late]);
      if (outcome === undefined) {
        timedOut = true;
        // A turn under way is stopped. A runtime session still being opened is left to finish
        // opening by itself: nothing is asked of it when it does (`go`), and it is let go then,
        // by the watch the end of this method keeps. The answer is not waited for either way.
        await this.stop(record.id).catch(() => undefined);
        return {
          text: "",
          end: { status: "aborted" },
          elapsedMs: Date.now() - started,
          timedOut: true,
        };
      }
      return {
        text:
          input.outputSchema && record.runtime === "codex"
            ? answerOf(
                outcome.rows
                  .filter((row) => row.role === "assistant")
                  .slice(-1),
              )
            : answerOf(outcome.rows),
        ...(outcome.structuredOutput === undefined
          ? {}
          : { structuredOutput: outcome.structuredOutput }),
        end: outcome.end,
        elapsedMs: Date.now() - started,
        timedOut: false,
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      input.signal?.removeEventListener("abort", cancel);
      // Over as soon as it answered, or as soon as its time ran out: the row says so, and its
      // process is let go now rather than when it goes idle.
      this.#records.retire(record.id);
      release();
      // The turn may still be ending, stopped, or an opening that outlasted its time: whatever it
      // leaves open is let go when it settles.
      void running.catch(() => undefined).then(release);
    }
  }

  /* ---------------------------------------------------------------- running */

  /**
   * The open runtime session for this one: the one already open, resumed, or newly opened. One
   * whose process ended between the turns is let go first, and the conversation is opened again:
   * what comes back is a session a turn can run in, and the one the caller keeps is the one that
   * runs (the runtime's own may be gone, and then it is a new session).
   */
  async open(
    record: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    turn?: TurnOpen,
  ): Promise<Live> {
    // A project session can serve several chats. Reopen on a change in either
    // direction, including returning to a chat with no local override.
    const override = agent.modelOverride ?? null;
    if (
      override !== null &&
      override !== "" &&
      !override.startsWith(`${agent.runtime}:`)
    ) {
      throw new Unavailable("The agent runtime changed. Choose another model.");
    }
    const changedModel = (record.modelOverride ?? null) !== override;
    const leader = this.isLeader(record) || turn?.restrictFork === true;
    const live = await this.#lifecycle.open(record, async (signal) => {
      const settings = await this.#resolveProjectSettings(record);
      signal.throwIfAborted();
      const { rust } = settings;
      const open = this.#live.get(record.id);
      if (open !== undefined) {
        // The same conversation to the runtime, in other directories or under a changed Rust
        // toolchain configuration: release the old process and reopen/resume with the new one.
        if (
          !open.gone &&
          (changedModel ||
            open.leader !== leader ||
            open.profileId !== (agent.profileId ?? null) ||
            !sameDirectories(open.directories, turn?.additionalDirectories) ||
            open.rustSignature !== rust.signature ||
            (open.draining && !open.running && !open.hasWork))
        ) {
          if (!open.draining) {
            this.#warn(
              open.rustSignature !== rust.signature
                ? `[sessions] Rust build acceleration configuration changed; ${record.runtime} is opened again with the updated toolchain`
                : `[sessions] the role or working directories changed; ${record.runtime} is opened again there`,
            );
          }
          await this.#lifecycle.release(open);
        } else {
          if (!open.gone) {
            open.watchAsk(turn?.onAsk);
            return open;
          }
          await this.#lifecycle.release(open);
        }
      }
      signal.throwIfAborted();
      if (changedModel || (override !== null && override !== "")) {
        record.model = modelIdOf(override ?? agent.model);
        record.modelOverride = override;
        this.#records.saveModelOverride(record);
      }
      const started = await this.#openRuntime(
        record,
        agent,
        name,
        turn?.hostQuestions === true,
        turn?.onAsk,
        turn?.additionalDirectories ?? [],
        settings,
        signal,
        turn,
      );
      signal.throwIfAborted();
      if (
        started.leader !==
        (this.isLeader(record) || turn?.restrictFork === true)
      ) {
        await this.#lifecycle.release(started);
        throw new Unavailable("Leader changed while opening. Retry.");
      }
      return started;
    });
    // A waiter asking for a different role must leave the owner's process alone.
    if (live.leader !== leader) {
      throw new Unavailable("Leader changed while opening. Retry.");
    }

    live.watchAsk(turn?.onAsk);
    return live;
  }

  /**
   * The turn a reply is: given to the runtime, folded on the way, ended as the runtime ended it.
   * The record the turn ran in is in the answer: the side may have moved to a new session on the way.
   *
   * `go` is asked once the runtime session is open and before it is given the words: a reply that
   * was stopped while the session was being opened says false there, and nothing is asked of the
   * runtime.
   */
  async run(
    record: SessionRecord,
    agent: AgentSnapshot,
    text:
      | string
      | ((live: Live) => Promise<{
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }>),
    name: string,
    hooks: TurnOptions &
      Pick<TurnOpen, "onAsk"> & {
        go?: () => boolean;
        onStart?: (start: { runFrom: number; sessionId: string }) => void;
        /** Images for the turn's first prompt. */
        images?: readonly InputImage[];
      } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    // Said before the session is opened: its tools are served while it opens, and read it; and a
    // title the runtime reports as it opens names this chat (`ChatTitles.chatOf`).
    if (hooks.chat !== undefined) {
      record.spokeIn = hooks.chat;
      const open = this.#live.get(record.id);
      if (open !== undefined) {
        open.record.spokeIn = hooks.chat;
      }
    }
    // Said before the session is opened too: its tools are served while it opens.
    this.#tools.setTurn(record, hooks.chat, hooks.request);
    let first = await this.open(record, agent, name, hooks);
    first.chat = hooks.chat ?? null;
    first.record.spokeIn = hooks.chat ?? null;
    let prepared:
      | {
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }
      | undefined;
    for (let attempt = 0; ; attempt++) {
      if (hooks.go !== undefined && !hooks.go()) {
        return { end: { status: "aborted" }, rows: [], record: first.record };
      }
      try {
        if (prepared === undefined) {
          prepared =
            typeof text === "function"
              ? await text(first)
              : { prompt: text, images: hooks.images ?? [] };
          if (hooks.go !== undefined && !hooks.go()) {
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
          }
        }
        // Prompt commands (including Claude /goal and /loop) stay verbatim.
        // Structured goals use the runtime's control channel and an ordinary
        // first prompt, so the initiating turn is tracked like any other.
        const goal =
          hooks.verbatim === true &&
          hooks.hostQuestions === true &&
          (record.taskId === null || record.taskId === "") &&
          (first.session.goal ||
            record.runtime === "codex" ||
            record.runtime === "dsh")
            ? /^\/goal(?:\s+(.+))?$/iu.exec(prepared.prompt)
            : null;
        let prompt = prepared.prompt;
        if (goal) {
          const result = await first.goalCommand(goal[1] ?? "");
          if ("controlText" in result) {
            return {
              end: { status: "completed" },
              rows: [],
              record: first.record,
              controlText: result.controlText,
            };
          }
          if (hooks.go && !hooks.go()) {
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
          }
          prompt = result.objective;
        }
        const words =
          hooks.verbatim === true || first.instructed || first.resumed
            ? prompt
            : withInstructions(
                prompt,
                sessionInstructions(agent, first.fallbackStyle),
              );
        const turnSources = prepared.contextSources ?? hooks.contextSources;
        const onStart =
          (first.fallbackStyle && hooks.verbatim !== true) ||
          turnSources !== undefined
            ? (start: { runFrom: number; sessionId: string }): void => {
                if (first.fallbackStyle && hooks.verbatim !== true) {
                  first.fallbackStyle = "";
                }
                if (turnSources !== undefined) {
                  this.#records.saveTurnContextSources(
                    start.sessionId,
                    turnSources,
                  );
                }
                hooks.onStart?.(start);
              }
            : hooks.onStart;
        return {
          ...(await first.prompt(
            words,
            onStart,
            prepared.images,
            hooks.origin,
            hooks.taskRunId ?? null,
          )),
          record: first.record,
        };
      } catch (error) {
        // The process ended between the turns: open the conversation again, and give it the words.
        if (!(error instanceof Gone) || attempt > 0) {
          throw error;
        }
        await this.#lifecycle.release(first);
        first = await this.open(record, agent, name, hooks);
        first.chat = hooks.chat ?? null;
        first.record.spokeIn = hooks.chat ?? null;
        if (typeof text === "function") {
          prepared = undefined;
        }
      }
    }
  }

  /** The sessions open now that are instances of an agent's context in a project. */
  openOf(projectId: string, agentId: string): string[] {
    return [...this.#live.values()]
      .filter(
        (one) =>
          one.record.projectId === projectId && one.record.agentId === agentId,
      )
      .map((one) => one.record.id);
  }

  /**
   * Let go of what is open for a session, if anything is: its process ends and the runtime's
   * conversation stays where the runtime keeps it, to be taken up by the next turn there.
   */
  async letGo(recordId: string): Promise<void> {
    this.#lifecycle.cancelWhere((record) => record.id === recordId);
    const live = this.#live.get(recordId);
    if (live !== undefined) {
      await this.#lifecycle.release(live);
    }
  }

  /** The runtime session that is open for this one, while one is. */
  live(recordId: string): Live | undefined {
    return this.#live.get(recordId);
  }

  /**
   * Executable slash commands last observed from a live session, or from the
   * bounded per-(machine, runtime, cwd) in-memory cache when the target session
   * has not opened or advertised commands yet. A live session's explicit report
   * (including `[]`) is authoritative over the cache.
   */
  observedCommands(options: {
    sessionId?: string | null | undefined;
    machineId: string;
    runtime: string;
    cwd: string;
  }):
    | {
        readonly commands: readonly CommandEntry[];
        readonly observedAt: string;
        readonly live: boolean;
      }
    | undefined {
    const live =
      options.sessionId != null
        ? this.#live.get(options.sessionId)?.availableCommands
        : undefined;
    if (live !== undefined) {
      return {
        commands: live.commands,
        observedAt: live.observedAt,
        live: true,
      };
    }
    const key = `${options.machineId}\0${options.runtime}\0${options.cwd}`;
    const cached = this.#knownCommands.get(key);
    if (cached === undefined) {
      return undefined;
    }
    return {
      commands: cached.commands,
      observedAt: cached.observedAt,
      live: false,
    };
  }

  /**
   * Give the runtime session holding a question the person's answer (`Session.answerQuestion`):
   * what it answered with, and the turn goes on. Null when the session is not open any more, or
   * its runtime takes no answer of the host's. A question that is already settled is the
   * runtime's own to say, in the outcome's `code` (`already_resolved`, `unknown_request`).
   */
  async answerQuestion(
    recordId: string,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome | null> {
    const live = this.#live.get(recordId);
    const ask = live?.session.answerQuestion;
    if (live === undefined || ask === undefined) {
      return null;
    }
    return ask.call(live.session, requestId, answer);
  }

  chatOf(record: SessionRecord): string | null {
    return this.#tools.chatOf(record);
  }

  requestOf(record: SessionRecord): string | null {
    return this.#tools.requestOf(record);
  }

  /** Whether sessions on `machineId` are hosted by an out-of-process daemon that survives host restarts. */
  isDaemonHosted(machineId: string | null | undefined): boolean {
    return this.#daemonFor(machineId) !== null;
  }

  /** Whether the local SessionBroker is currently connected (used by startup recovery). */
  isLocalBrokerOnline(): boolean {
    return this.#localDaemon?.connected === true;
  }

  /**
   * Take up a task session on a daemon-hosted machine after host restart.
   */
  async resumeTask(record: SessionRecord, agent: AgentSnapshot, runId: string) {
    return this.#attach(record, agent, { taskRunId: runId, observe: false });
  }

  /**
   * Take up an ordinary chat session on a daemon-hosted machine after host restart.
   */
  async resumeChat(record: SessionRecord, agent: AgentSnapshot) {
    return this.#attach(record, agent, { taskRunId: null, observe: false });
  }

  /** Restore only processes this host still owns. Active runs and chats have their own
   * reader. Merely observing a child must not create a turn, run or message. */
  async rejoinBackground(machineId: string): Promise<void> {
    const sshId = this.#machineNamed(machineId);
    const targets: readonly RemoteRuntimes[] =
      sshId !== null
        ? [this.#remote(sshId)]
        : (this.#localDaemon?.allRuntimes() ?? []);
    for (const remote of targets) {
      await this.#rejoinBackgroundOn(machineId, remote);
    }
  }

  async #rejoinBackgroundOn(
    machineId: string,
    remote: RemoteRuntimes,
  ): Promise<void> {
    const program = remote.joined;
    if (program === null) {
      return;
    }
    const entries = await remote.sessionsOf();
    for (const entry of entries) {
      if (this.#lifecycle.stopping || remote.joined !== program) {
        return;
      }
      if (
        !entry.live ||
        entry.nativeWork !== true ||
        !entry.hostId ||
        this.#live.has(entry.hostId) ||
        this.#lifecycle.pending(entry.hostId)
      ) {
        continue;
      }
      const record = this.get(entry.hostId);
      if (
        !record ||
        record.retired ||
        record.purpose !== "chat" ||
        record.nativeId !== entry.sessionId ||
        record.runtime !== entry.runtimeId ||
        this.#records.hasActivePersistedTurn(record)
      ) {
        continue;
      }
      const agent = this.#agentOf(record.agentId);
      const agentMachine = agent?.machineId ?? this.#primary.id;
      if (
        !agent ||
        agentMachine !== machineId ||
        agent.runtime !== record.runtime ||
        entry.restricted !== this.isLeader(record) ||
        record.cwd !== entry.cwd
      ) {
        continue;
      }
      const opening = this.#attach(record, agent, { observe: true }).then(
        (result) => {
          if ("gone" in result) {
            throw new Unavailable(result.why);
          }
          return result.live;
        },
      );
      void opening.catch((error) => {
        this.#warn(`[sessions] rejoining background work: ${messageOf(error)}`);
      });
    }
  }

  async #attach(
    record: SessionRecord,
    agent: AgentSnapshot,
    options?: {
      readonly taskRunId?: string | null | undefined;
      readonly observe?: boolean | undefined;
    },
  ) {
    return this.#lifecycle.rejoin(record, async (signal) => {
      const acquired = await this.#tools.acquire(record, signal);
      let attached = false;
      try {
        signal.throwIfAborted();
        const taken = await this.#rejoin(record, agent, signal, {
          tools: acquired.tools,
          browserServer: acquired.browserServer,
          taskRunId: options?.taskRunId,
          observing: options?.observe === true,
        });
        attached = !("gone" in taken);
        return taken;
      } finally {
        acquired.detach();
        if (!attached) {
          await acquired.tools?.close();
        }
      }
    });
  }

  async #rejoin(
    record: SessionRecord,
    agent: AgentSnapshot,
    signal: AbortSignal,
    options: ResumeOptions,
  ): Promise<
    | { live: Live; outcome: Promise<RunOutcome> | null }
    | { gone: true; why: string }
  > {
    const sshId = this.#machineNamed(agent.machineId);
    if (sshId === null && this.#localDaemon !== undefined) {
      if (
        !this.#localDaemon.connected &&
        !(await this.#localDaemon.tryConnectExisting())
      ) {
        return {
          gone: true,
          why: "the local session broker is no longer running",
        };
      }
    }
    signal.throwIfAborted();
    const remote = this.#daemonFor(agent.machineId, record.nativeId);
    if (remote === null || record.nativeId === null) {
      return { gone: true, why: "the session is not on a daemon machine" };
    }

    const taken = await resumeStream(
      record,
      remote,
      {
        records: this.#records,
        mcp: this.#tools.mcp,
        closing: () => signal.aborted,
        isLeader: () => this.isLeader(record),
        bugReview: () => this.#tools.bugReview(record),
        reconcile: (session) =>
          this.reconcile(record, options.taskRunId ?? null, remote, session),
        stopped: () => {
          this.#settlePersisted(record.id, "stopped", "all");
        },
      },
      options,
    );
    if ("gone" in taken) {
      return taken;
    }
    // Shutdown or a replacement may have won while the usage ledger was reconciled.
    if (signal.aborted || this.get(record.id)?.nativeId !== record.nativeId) {
      return { gone: true, why: "the owner of the session changed" };
    }
    const live = this.#makeLive(record, remote, taken.start);
    this.#lifecycle.register(live, signal);
    if (taken.closed === undefined) {
      void this.#captureNativeFile(live);
    }
    // The replay was at the taking up: what the turn said is in the transcript. The session is
    // over there, and says so here as one ended under a host does.
    if (taken.closed !== undefined) {
      live.closed(taken.closed);
    }
    return { live, outcome: live.rejoined };
  }

  /**
   * Let go of every session of an SSH machine that is open, as the host stops (`Live.detach`):
   * nothing is asked of the machine, the turns go on there, and whoever waited for one is let on
   * his own. A task's run that worked in one knows better than to take that for its end.
   */
  detachRemote(options?: { deferToolClose?: boolean }): () => void {
    return this.#lifecycle.detachRemote(options);
  }

  /**
   * Compact this session. `Session.compact` when the runtime has it; otherwise the text is a
   * prompt, which is how a slash command runs.
   */
  async compact(
    record: SessionRecord,
    agent: AgentSnapshot,
    text: string,
    name: string,
    hooks: TurnOpen & {
      go?: () => boolean;
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      origin?: InputOrigin;
    } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    const live = await this.open(record, agent, name, hooks);
    if (hooks.go !== undefined && !hooks.go()) {
      return { end: { status: "aborted" }, rows: [], record: live.record };
    }
    return {
      ...(await live.compact(text, hooks.onStart, hooks.origin)),
      record: live.record,
    };
  }

  /**
   * Hold text for the next turn of a session that is open (`Session.queue`). Undefined when it is not
   * open or the runtime would not take it: the caller still owns the text.
   */
  async enqueue(
    recordId: string,
    text: string,
    holdId: string,
    hooks: {
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      onAsk?: (ask: ChatAsk | null) => void;
      origin?: InputOrigin;
      /** The conversation the held turn will speak in (`TurnOptions.chat`). */
      chat?: string;
    } = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) {
      return;
    }
    if (hooks.chat !== undefined) {
      live.chat = hooks.chat;
      live.record.spokeIn = hooks.chat;
    }
    // The held turn speaks in the chat it is held for, and answers no request of another agent.
    this.#tools.setTurn(
      live.record,
      hooks.chat ?? live.chat ?? undefined,
      undefined,
    );
    return live.enqueue(text, holdId, hooks, images);
  }

  /** Deliver a held input now. `rejected` when it is not still waiting. */
  async sendHeld(recordId: string, holdId: string): Promise<HeldLanding> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) {
      return "rejected";
    }
    return live.sendHeld(holdId);
  }

  /** Take a held input back before its turn starts. */
  async withdrawHold(recordId: string, holdId: string): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (live === undefined) {
      return false;
    }
    return live.withdrawHold(holdId);
  }

  /** Stop one native task of an open session. */
  async stopTask(recordId: string, taskId: string): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (live === undefined) {
      return false;
    }
    return live.stopTask(taskId);
  }

  async breakdownReport(
    recordId: string,
    options?: { readonly includeRuntime?: boolean | undefined },
  ): Promise<SessionBreakdownResult> {
    const record = this.get(recordId);
    if (!record) {
      return { breakdown: null };
    }
    return contextReport(record, this.#live.get(recordId), this.#records, {
      includeRuntime: options?.includeRuntime !== false,
      now: this.#now,
      baseline: () =>
        baselineContextSources(
          record,
          this.#store,
          this.#agentOf(record.agentId),
          this.#tools,
        ),
    });
  }

  /** Words into the turn of this session, when one is under way and the runtime takes them. */
  async steer(
    recordId: string,
    text: string,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) {
      return false;
    }
    return live.steer(text, images, origin, attempt);
  }

  /** Read against the installed version, on the session's own machine. */
  async nativeActions(
    record: SessionRecord,
    agent: AgentSnapshot,
  ): Promise<{ fork: boolean; structuredOutput: boolean }> {
    const machine = this.#machineNamed(agent.machineId);
    const runtime = this.#runtimeOf(record.runtime, machine);
    if (!runtime) {
      throw new Unavailable("The runtime is not available");
    }
    const installation = await this.#launcher.installed(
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

  /** Set the runtime's native goal. False when this session has none. */
  async setGoal(
    recordId: string,
    options: {
      objective: string;
      status?: string;
      tokenBudget?: number;
    },
  ): Promise<boolean> {
    const goal = this.#live.get(recordId)?.session.goal;
    const objective = options.objective.trim();
    if (goal === undefined || objective === "") {
      return false;
    }
    // Preserve unknown non-empty statuses returned by newer runtimes.
    const status = (options.status?.trim() ?? "") || undefined;
    const budget = options.tokenBudget;
    const tokenBudget =
      typeof budget === "number" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    const asked: GoalSetOptions = {
      objective,
      ...(status === undefined ? {} : { status }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
    };
    try {
      const outcome = await goal.set(asked);
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** Clear the runtime's native goal. False when this session has none. */
  async clearGoal(recordId: string): Promise<boolean> {
    const goal = this.#live.get(recordId)?.session.goal;
    if (goal === undefined) {
      return false;
    }
    try {
      const outcome = await goal.clear();
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** The runtime process's memory, read now. Null when it cannot be read. */
  async resources(
    recordId: string,
  ): Promise<{ rss: number; processes: number } | null> {
    const read = this.#live.get(recordId)?.session.resources;
    if (read === undefined) {
      return null;
    }
    try {
      const reading = await read();
      if (reading === null) {
        return null;
      }
      return { rss: reading.rss, processes: reading.processes };
    } catch {
      return null;
    }
  }

  /** Direct in-process live sessions on the primary machine for on-demand resource inspection. */
  liveLocalSessionInputs(
    primaryMachineId: string,
  ): readonly import("@yuki/remote/monitor").MonitoredSessionInput[] {
    const out: import("@yuki/remote/monitor").MonitoredSessionInput[] = [];
    for (const live of this.#live.values()) {
      if (live.gone) {
        continue;
      }
      const machineId =
        this.#agentOf(live.record.agentId)?.machineId ?? primaryMachineId;
      if (machineId !== primaryMachineId) {
        continue;
      }
      // Skip sessions already hosted in the local SessionBroker so we never double-query them.
      const nativeId = live.record.nativeId;
      if (
        nativeId !== null &&
        this.#localDaemon
          ?.allRuntimes()
          .some((remote) => remote.mirrorOf(nativeId) !== undefined) === true
      ) {
        continue;
      }
      const read = live.session.resources;
      out.push({
        sessionId: live.record.nativeId ?? live.record.id,
        hostId: live.record.id,
        runtimeId: live.record.runtime,
        cwd: live.record.cwd,
        running: live.hasWork,
        startedAt: live.record.createdAt,
        shared: live.session.placement === "shared",
        ...(read === undefined
          ? {}
          : { readOarResources: () => read.call(live.session) }),
      });
    }
    return out;
  }

  /** The runtime's session file, while the session is open. */
  async nativeFile(recordId: string): Promise<string | null> {
    const live = this.#live.get(recordId);
    if (live === undefined) {
      return null;
    }
    const expectedNativeId = live.record.nativeId;
    const path = await live.nativeFile();
    if (path !== null && path !== "" && !path.includes("\0")) {
      this.#records.saveNativeFile(live.record, path, expectedNativeId);
    }
    return path;
  }

  /**
   * Probe an already-open session for its runtime-verified native session file without ever
   * opening or waking a closed runtime process.
   */
  async probeNativeFile(
    recordId: string,
    timeoutMs = 5000,
  ): Promise<
    | { kind: "not_live" }
    | { kind: "unsupported" }
    | { kind: "verified"; path: string; verifiedAt: number }
    | { kind: "missing" }
    | { kind: "failed"; reason: string }
  > {
    const live = this.#live.get(recordId);
    if (live === undefined || live.gone) {
      return { kind: "not_live" };
    }
    const reader = live.session.nativeSessionFile;
    if (reader === undefined) {
      return { kind: "unsupported" };
    }
    const expectedNativeId = live.record.nativeId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const path = await Promise.race([
        reader.call(live.session),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("timed out querying native session file"));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
      if (typeof path !== "string" || path === "" || path.includes("\0")) {
        return { kind: "missing" };
      }
      const verifiedAt = this.#records.saveNativeFile(
        live.record,
        path,
        expectedNativeId,
      );
      return { kind: "verified", path, verifiedAt };
    } catch (error) {
      return { kind: "failed", reason: messageOf(error) };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Stop the turn of this session, when one is under way. */
  async stop(recordId: string): Promise<void> {
    await this.#live.get(recordId)?.abort();
  }

  /**
   * A session of an SSH machine is about to be ended from the host's page
   * (`sshHosts.stopSession`), by the machine's id of it: the turn under way in it is stopped as
   * the user stopped it, so that the session's going ends it as stopped, not as failed. The board
   * is told of the same for a task's run that works in it (`tasks/index.ts`).
   */
  stopOnMachine(nativeId: string): void {
    for (const live of this.#live.values()) {
      if (live.record.nativeId === nativeId) void live.abort();
    }
  }

  /**
   * Let an agent's runtime processes go, stopping any turn under way: it is being taken away, or
   * changed in how it answers. Resolves when every one of its turns has ended. The sessions in
   * `keep` are left alone: a run is working in them.
   */
  async releaseAgent(
    agentId: string,
    keep: readonly Live[] = [],
  ): Promise<void> {
    this.#lifecycle.cancelWhere(
      (record) =>
        record.agentId === agentId &&
        !keep.some((live) => live.record.id === record.id),
    );
    await Promise.all(
      [...this.#live.values()]
        .filter((one) => one.record.agentId === agentId && !keep.includes(one))
        .map((one) => this.#lifecycle.release(one)),
    );
  }

  /**
   * Release idle live CLI processes matching `(machineId, runtime, profileId)`
   * so re-login / logout takes effect on the next turn without interrupting
   * an active turn in flight.
   */
  async releaseProfile(
    machineId: string,
    runtime: string,
    profileId: string | null,
  ): Promise<void> {
    await Promise.all(
      [...this.#live.values()]
        .filter((one) => {
          if (one.running || one.hasWork) {
            return false;
          }
          if (one.record.runtime !== runtime) {
            return false;
          }
          if (one.profileId !== profileId) {
            return false;
          }
          const liveMachine =
            this.#agentOf(one.record.agentId)?.machineId ?? this.#primary.id;
          return liveMachine === machineId;
        })
        .map((one) => this.#lifecycle.release(one)),
    );
  }

  /**
   * Release idle chat processes for one conversation so the next turn reopens with
   * updated static instructions (`appendSystemPrompt`) without interrupting an active turn
   * or retiring the persisted native session.
   */
  async releaseIdleConversation(conversationId: string): Promise<void> {
    this.#lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId &&
        record.purpose === "chat" &&
        this.#live.get(record.id)?.running !== true,
    );
    await Promise.all(
      [...this.#live.values()]
        .filter(
          (one) =>
            one.record.conversationId === conversationId &&
            one.record.purpose === "chat" &&
            !one.running,
        )
        .map((one) => this.#lifecycle.release(one)),
    );
  }

  /**
   * Release any open runtime processes belonging to a soft-deleted project (shared project
   * contexts, project chats, or tasks of the project), keeping persisted session rows intact.
   */
  async releaseProject(projectId: string): Promise<void> {
    const convIds = new Set(
      this.#store
        .readAll(
          rowOf({ id: sqlText }),
          "SELECT id FROM conversation WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    const taskIds = new Set(
      this.#store
        .readAll(
          rowOf({ id: sqlText }),
          "SELECT id FROM task WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    const belongs = (record: SessionRecord): boolean =>
      record.projectId === projectId ||
      (record.conversationId !== null && convIds.has(record.conversationId)) ||
      (record.taskId !== null && taskIds.has(record.taskId));
    this.#lifecycle.cancelWhere(belongs);
    await Promise.all(
      [...this.#live.values()]
        .filter((one) => belongs(one.record))
        .map((one) => this.#lifecycle.release(one)),
    );
  }

  /**
   * Start a conversation's sides over, each with an empty context: every session that holds one
   * is let go and retired, and each member's next wake opens a new one. What was said in them
   * stays where it is. Names the sessions that were cleared.
   */
  async clearConversation(conversationId: string): Promise<string[]> {
    this.#lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId && record.purpose === "chat",
    );
    const ids = this.#records.conversationIds(conversationId);
    const live = [...this.#live.values()].filter(
      (one) =>
        one.record.conversationId === conversationId &&
        one.record.purpose === "chat",
    );
    for (const one of live) {
      if (!ids.includes(one.record.id)) {
        ids.push(one.record.id);
      }
    }
    await Promise.all(live.map((one) => this.#lifecycle.release(one)));
    if (ids.length === 0) {
      return [];
    }
    return this.retireIdleConversation(conversationId, ids);
  }

  /** Switch an idle project entry atomically. Shared project sessions survive. */
  retireIdleConversation(
    conversationId: string,
    sessionIds?: readonly string[],
  ): string[] {
    this.#lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId &&
        record.purpose === "chat" &&
        (sessionIds === undefined || sessionIds.includes(record.id)),
    );
    const records = this.#records.retireConversation(
      conversationId,
      sessionIds,
    );
    for (const record of records) {
      const live = this.#live.get(record.id);
      if (live) {
        void this.#lifecycle.release(live);
      }
      this.#hide(record.id);
      this.#views.push(record.id);
    }
    return records.map((record) => record.id);
  }

  /**
   * Start an agent's context in a project over, every chat of the project's with it: what is
   * open for it is let go, every instance of it is retired, and each chat's member row points at
   * nothing until the agent's next turn there makes an instance. What was said in the chats
   * stays where it is. Names the instances that were cleared.
   */
  async clearContext(projectId: string, agentId: string): Promise<string[]> {
    this.#lifecycle.cancelWhere(
      (record) => record.projectId === projectId && record.agentId === agentId,
    );
    await Promise.all(
      [...this.#live.values()]
        .filter(
          (one) =>
            one.record.projectId === projectId &&
            one.record.agentId === agentId,
        )
        .map((one) => this.#lifecycle.release(one)),
    );
    const records = this.#records.clearContext(projectId, agentId);
    for (const record of records) {
      this.#hide(record.id);
      this.#views.push(record.id);
    }
    return records.map((record) => record.id);
  }

  /**
   * The agent answers on another runtime now: every side it holds starts over on it. What the
   * old sessions said stays where it is.
   *
   * A task's session that a run is working in is left to the run: stopped now, the run would be
   * cut short, and retired now, the run's log would be gone from under it. It is retired when the
   * run is over (`runOver`).
   */
  retireAgent(agentId: string): void {
    const working = this.#workingOf(agentId);
    this.#lifecycle.cancelWhere(
      (record) =>
        record.agentId === agentId &&
        !working.some((one) => one.record.id === record.id),
    );
    const records = this.#records.retireAgent(
      agentId,
      working.map((one) => one.record.id),
    );
    for (const row of records) {
      this.#hide(String(row.id));
    }
    for (const record of records) {
      this.#views.push(record.id);
    }
    for (const one of working) {
      this.#owed.set(one.record.id, () => {
        this.#retire(one);
      });
    }
  }

  /**
   * The agent's model changed. Its open processes are let go (when none is answering), so its
   * sides are opened again on the model; the rows say which. A task's session that a run is
   * working in is left to the run: it takes the model when the run is over (`runOver`), so the
   * task's next run opens on it.
   */
  async remodel(agentId: string, model: string | null): Promise<void> {
    const working = this.#workingOf(agentId);
    this.#records.remodel(
      agentId,
      model,
      working.map((one) => one.record.id),
    );
    for (const one of working) {
      this.#owed.set(one.record.id, () => {
        // The run's turn may have left the model it ran on in the row: the row says the agent's.
        this.#records.saveModel(one.record.id, model);
        void this.#lifecycle.release(one);
      });
    }
    await this.releaseAgent(agentId, working);
  }

  /**
   * The run that worked in this task's session is over. What its agent's change (of model, of
   * runtime) left for the session while the run was under way is done now.
   */
  runOver(sessionId: string): void {
    const owed = this.#owed.get(sessionId);
    if (owed === undefined) {
      return;
    }
    this.#owed.delete(sessionId);
    owed();
  }

  /**
   * The host is going away. Stopping the turn under way makes a runtime deliver what it holds as
   * the next turn, so from here on no session begins a held input: it stays waiting, and the host
   * that starts after runs it (`Engine.recover`). Said before anything is stopped, not only when
   * the processes go, which is last.
   */
  closing(): void {
    this.#lifecycle.closing();
  }

  /** Background-only sessions do not have an active task_run or a working message. */
  localBackground(): SessionRecord[] {
    return [...this.#live.values()]
      .filter((live) => !live.remote && !live.running && live.hasWork)
      .map((live) => live.record);
  }

  async closeAll(): Promise<void> {
    this.#childWrites.flushAll();
    for (const [sessionId, owed] of [...this.#owed]) {
      this.#owed.delete(sessionId);
      owed();
    }
    await this.#lifecycle.closeAll();
    this.#childWrites.flushAll();
    this.#views.closeChildStreams();
  }

  /**
   * The task is deleted, and the rows of its sessions with it. A runtime process still open for
   * one (its run ended, and the session was not idle long enough) is let go, and clients stop
   * following them: there is nothing left for them to read.
   */
  forgetTask(taskId: string): void {
    this.#lifecycle.cancelWhere((record) => record.taskId === taskId);
    for (const id of this.#views.sessionsForTask(taskId)) {
      this.#hide(id);
    }
    for (const one of [...this.#live.values()]) {
      if (one.record.taskId === taskId) void this.#lifecycle.release(one);
    }
  }

  /**
   * The worktree the task's sessions were working in is gone: they are let go, since a process
   * whose working directory is not there any more has nowhere to be. The rows stay, and a client
   * keeps reading them — the task itself is untouched (`tasks/cleanup.ts`).
   */
  letGoTask(taskId: string): void {
    this.#lifecycle.cancelWhere((record) => record.taskId === taskId);
    for (const one of [...this.#live.values()]) {
      if (one.record.taskId === taskId) void this.#lifecycle.release(one);
    }
  }

  /**
   * Settle non-terminal native subagents owned by a task's sessions when the task enters
   * `in_review`, `done`, or `cancelled`.
   */
  settleTaskNativeChildren(
    taskId: string,
    status: "completed" | "stopped",
    liveScope: "no_terminal_event" | "all" = "no_terminal_event",
    persistedScope: "no_terminal_event" | "all" = liveScope,
  ): void {
    const at = this.#now();
    const handled = new Set<string>();
    for (const live of this.#live.values()) {
      if (live.record.taskId !== taskId) {
        continue;
      }
      handled.add(live.record.id);
      live.settleNativeChildren(status, liveScope, at);
    }
    const rows = this.#store.readAll(
      rowOf({ id: sqlText }),
      `SELECT DISTINCT s.id
         FROM session s
         JOIN session_native_child nc ON nc.session_id = s.id
        WHERE nc.status NOT IN ('completed', 'failed', 'stopped')
          AND (
            s.task_id = ?
            OR s.conversation_id IN (SELECT id FROM conversation WHERE task_id = ?)
          )`,
      taskId,
      taskId,
    );
    for (const row of rows) {
      if (handled.has(row.id)) {
        continue;
      }
      this.#settlePersisted(row.id, status, persistedScope, at);
    }
  }

  /**
   * Startup recovery for persisted native children left non-terminal by an earlier process:
   * - Always converges `no_terminal_event = 1` rows (e.g. Antigravity, Mistral Vibe) whose
   *   parent session has no active turn.
   * - Converges all non-terminal rows for sessions whose runtime process cannot have survived
   *   the host restart (local non-daemon runtimes or offline local SessionBroker).
   * - Leaves daemon-hosted `no_terminal_event = 0` sessions (e.g. Claude/Codex background
   *   work on SSH or a live local Broker) intact for `rejoinBackground`.
   */
  recoverNativeChildren(): void {
    const at = this.#now();
    const rows = this.#store.readAll(
      rowOf({ session_id: sqlText }),
      `SELECT DISTINCT session_id
         FROM session_native_child
        WHERE status NOT IN ('completed', 'failed', 'stopped')`,
    );
    for (const row of rows) {
      const sessionId = row.session_id;
      if (this.#live.has(sessionId)) {
        continue;
      }
      const record = this.get(sessionId);
      if (record === undefined) {
        continue;
      }
      if (this.#records.hasActivePersistedTurn(record)) {
        continue;
      }
      const taskStatus =
        record.taskId === null
          ? undefined
          : this.#store.readValue(
              sqlText,
              "SELECT status FROM task WHERE id = ?",
              record.taskId,
            );
      const noTerminalStatus: "completed" | "stopped" =
        taskStatus === "in_review" || taskStatus === "done"
          ? "completed"
          : "stopped";
      this.#settlePersisted(
        sessionId,
        noTerminalStatus,
        "no_terminal_event",
        at,
      );
      const agent = this.#agentOf(record.agentId);
      const machineId = agent?.machineId ?? null;
      const isPrimary = this.#machineNamed(machineId) === null;
      const survives =
        this.isDaemonHosted(machineId) &&
        (!isPrimary || this.isLocalBrokerOnline());
      if (!survives) {
        this.#settlePersisted(sessionId, "stopped", "all", at);
      }
    }
  }

  #settlePersisted(
    sessionId: string,
    status: "completed" | "stopped",
    scope: "no_terminal_event" | "all",
    at = this.#now(),
  ): void {
    const settled = settlePersistedNativeChildren(
      this.#store,
      sessionId,
      status,
      { scope, at },
    );
    if (settled.length === 0) {
      return;
    }
    this.#views.push(sessionId);
    this.#views.pushChildStreams(sessionId);
  }

  /**
   * The task's sessions of an agent that have a turn under way: a run is working in each. What is
   * done to the agent's other sessions waits for these until the run is over, since it would cut
   * the run short.
   */
  #workingOf(agentId: string): Live[] {
    return [...this.#live.values()].filter(
      (one) =>
        one.record.agentId === agentId &&
        one.record.taskId !== null &&
        one.running,
    );
  }

  /** Retire a session `retireAgent` left to a run: the row says so, clients stop following it, and what is open for it is let go. */
  #retire(live: Live): void {
    this.#records.retireMember(live.record);
    this.#hide(live.record.id);
    this.#views.push(live.record.id);
    void this.#lifecycle.release(live);
  }

  /* ---------------------------------------------------------------- what a client reads */

  /**
   * The session, shown to clients: `resync` is how a client that follows one makes sure it is a
   * target. One that was retired is not followed any more (its side moved to another), and an id
   * the host never made is an error naming it.
   */
  require(id: string): SessionRecord {
    const record = this.get(id);
    if (record === undefined || record.retired) {
      throw new Error(`no session is ${id}`);
    }
    this.#views.show(record);
    return record;
  }

  /** The newest rows of the transcript, oldest first, and how many are before them. */
  transcript(record: SessionRecord): TranscriptSection {
    return this.#records.transcript(record);
  }

  /** A page of rows before `beforeSeq` (the newest when omitted), oldest first. */
  history(
    record: SessionRecord,
    beforeSeq?: number,
    limit?: number,
  ): SessionHistory {
    return this.#records.history(record, beforeSeq, limit);
  }

  /** A picture a view left out: the part at `index` of the message entry's content. */
  image(
    record: SessionRecord,
    entryId: string,
    index: number,
  ): { mimeType: string; data: string } | undefined {
    return this.#records.image(record, entryId, index);
  }

  /** What the session cost so far (evaluated live against the catalog): zero when nothing reported. */
  usage(record: SessionRecord): Usage {
    return this.#records.usage(record);
  }

  pushAllUsage(): void {
    this.#views.pushAllUsage();
  }

  /* ---------------------------------------------------------------- opening a runtime session */

  async #openRuntime(
    first: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    hostQuestions: boolean,
    onAsk: ((ask: ChatAsk | null) => void) | undefined,
    directories: readonly string[],
    settings: ProjectSessionSettings,
    signal: AbortSignal,
    request?: TurnOpen,
  ): Promise<Live> {
    const machineId = this.#machineNamed(agent.machineId);
    if (machineId === null && this.#localDaemon !== undefined) {
      await this.#localDaemon.ensureConnected();
    }
    signal.throwIfAborted();
    const remote = this.#daemonFor(agent.machineId);
    const runtime =
      remote !== null
        ? remote.get(first.runtime)
        : this.#runtimeOf(first.runtime, null);
    if (runtime === undefined) {
      throw new Unavailable(
        machineId === null
          ? `${first.runtime} is not a runtime this machine has`
          : `${first.runtime} is not a runtime that SSH host has`,
      );
    }
    const installation = await this.#launcher.installed(
      runtime,
      first,
      machineId,
    );
    signal.throwIfAborted();
    if (request?.forkFrom !== undefined && first.nativeId !== null) {
      throw new Unavailable("A fork requires a fresh session");
    }
    const refused = refusalsOf(runtime, installation);
    if (request?.forkFrom !== undefined && refused.fork !== undefined) {
      throw new Unavailable(refused.fork);
    }
    if (
      request?.outputSchema !== undefined &&
      refused.outputSchema !== undefined
    ) {
      throw new Unavailable(refused.outputSchema);
    }
    // A level nobody asked for needs no list from the runtime (which can be slow to give one).
    const askEffort =
      agent.thinkingLevel === null
        ? undefined
        : effortFor(
            agent.thinkingLevel,
            remote === null
              ? await effortsFor(this.#runtimes, first.runtime, first.model)
              : await remote.effortsFor(first.runtime, first.model),
          );
    signal.throwIfAborted();
    const leader = this.isLeader(first) || request?.restrictFork === true;
    if (leader) {
      try {
        leaderOptions(first.runtime, refused, false);
      } catch (error) {
        throw new Unavailable(messageOf(error));
      }
    }
    const { tools, catalogServers, detach } = await this.#tools.acquire(
      first,
      signal,
      {
        leader,
        agentId: agent.id,
        bridge:
          machineId === null &&
          remote === null &&
          refused.mcpServers === undefined &&
          refused.mcpServerCredentials !== undefined &&
          supportsStdioMcp(runtime, installation),
      },
    );
    let opened: Session | undefined;
    let live: Live | undefined;
    let registered = false;
    try {
      signal.throwIfAborted();
      this.#keepLaunchModel(first, agent.model);
      const { rust } = settings;
      const isSshTarget =
        runtime instanceof ThinRuntime &&
        runtime.runtimes.machineId !== this.#primary.id;
      let localProfileEnv: ProfileEnvOverlay | undefined;
      let remoteProfileRef: RemoteProfileRef | undefined;
      if (agent.profileId !== null && agent.profileId !== undefined) {
        const profiles = this.#runtimeProfiles;
        if (profiles === undefined) {
          throw new Unavailable(
            "Isolated account profiles are unavailable on this host.",
          );
        }
        const targetMachineId = agent.machineId ?? this.#primary.id;
        let profile;
        try {
          profile = profiles.requireFor(
            agent.profileId,
            targetMachineId,
            first.runtime,
          );
        } catch (error) {
          throw new Unavailable(messageOf(error));
        }
        if (isSshTarget) {
          remoteProfileRef = {
            id: profile.id,
            sharedHostAssets: profile.sharedHostAssets,
          };
        } else {
          if (refused.env !== undefined) {
            throw new Unavailable(
              `Runtime ${first.runtime} cannot isolate account profile environment (${refused.env}).`,
            );
          }
          try {
            const prepared = await profiles.prepareLocal(profile);
            localProfileEnv = prepared.env;
          } catch (error) {
            throw new Unavailable(messageOf(error));
          }
        }
      }
      signal.throwIfAborted();
      const launch = {
        runtime,
        installation,
        agent,
        name,
        effort: askEffort,
        tools,
        catalogServers,
        leader,
        hostQuestions,
        directories,
        settings,
        signal,
        localProfileEnv,
        remoteProfile: remoteProfileRef,
      };
      let record = first;
      let attempt = this.#launcher.prepare({ ...launch, record, request });
      let started: Awaited<ReturnType<typeof attempt.start>>;
      try {
        started = await attempt.start();
      } catch (error) {
        signal.throwIfAborted();
        if (record.nativeId === null || !isUnlistedResume(error)) {
          throw unavailable(record, error);
        }
        this.#warn(
          `[sessions] ${record.runtime} no longer has session ${record.nativeId}; the conversation starts a new one`,
        );
        record = this.#replace(record);
        // A replacement starts fresh, without the original turn's fork or output schema.
        attempt = this.#launcher.prepare({ ...launch, record });
        started = await attempt.start();
      }
      const activeOptions = attempt.options;
      const { session } = started;
      opened = session;
      signal.throwIfAborted();
      if (request?.forkFrom !== undefined && session.id === request.forkFrom) {
        throw new Unavailable("The runtime did not create a separate session");
      }
      const wasResumed = record.nativeId !== null;
      live = this.#makeLive(record, remote, {
        session,
        resumed: wasResumed,
        leader,
        instructed: started.instructed,
        fallbackStyle:
          started.instructed || wasResumed ? "" : activeOptions.style,
        tools,
        images: sessionImages(session, activeOptions.images),
        directories,
        rustSignature: rust.signature,
        rustActivation: started.rustActivation,
        profileId: agent.profileId ?? null,
        ...(onAsk === undefined ? {} : { onAsk }),
      });
      this.#records.saveLaunch(
        record,
        session.id,
        remote === null ? null : (session.records().at(-1)?.seq ?? null),
        attempt.sources(started),
      );
      this.#rustActivations.set(record.id, started.rustActivation);
      this.#lifecycle.register(live, signal);
      registered = true;
      detach();
      void this.#captureNativeFile(live);
      if (live.resumed) {
        await this.reconcile(record, null, remote, session);
      }
      signal.throwIfAborted();
      // A resumed session may already have a goal. The report arrives as `goal_changed`.
      if (session.goal !== undefined) {
        void session.goal.read().catch(() => undefined);
      }
      return live;
    } catch (error) {
      if (!registered) {
        // Nothing in the live map owns an uncommitted launch. This also
        // covers a CLI returning after its caller has been cancelled.
        if (live) {
          await live.release().catch((e) => {
            this.#warn(`[sessions] launch cleanup failed: ${messageOf(e)}`);
          });
        } else {
          await tools?.close();
          // Preserve the daemon process across host shutdown and never
          // dispose a fork source returned by a broken runtime adapter.
          if (
            opened &&
            !(remote && this.#lifecycle.stopping) &&
            ![...this.#live.values()].some((one) => one.session === opened)
          ) {
            await opened.dispose().catch((e) => {
              this.#warn(`[sessions] launch cleanup failed: ${messageOf(e)}`);
            });
          }
        }
      }
      throw error;
    } finally {
      detach();
    }
  }

  /** A stored display name is put back to the agent's id before the next launch. */
  #keepLaunchModel(record: SessionRecord, agentModel: string | null): void {
    const launch = modelForLaunch(record.model, agentModel);
    if (record.model === launch) {
      return;
    }
    record.model = launch;
    this.#records.saveModel(record.id, launch);
  }

  /** The side of the conversation moves to a new session: the runtime's own is gone. */
  #replace(record: SessionRecord): SessionRecord {
    const next = this.#records.replace(record);
    this.#hide(record.id);
    this.#views.show(next);
    return next;
  }

  onTaskOutput(
    listener: (signal: SessionTaskOutputSignal) => void,
  ): () => void {
    this.#taskOutputListeners.add(listener);
    return () => {
      this.#taskOutputListeners.delete(listener);
    };
  }

  #makeLive(
    record: SessionRecord,
    remote: RemoteRuntimes | null,
    options: LiveStart,
  ): Live {
    if (
      options.skipBefore === undefined &&
      options.persistedNativeChildren === undefined
    ) {
      // Launching a fresh process (not reattaching to a live daemon stream):
      // any persisted non-terminal children from a prior dead process cannot still be running.
      settlePersistedNativeChildren(this.#store, record.id, "stopped", {
        scope: "all",
        at: this.#now(),
      });
    }
    const persistedNativeChildren =
      options.persistedNativeChildren ??
      loadNativeChildRecords(this.#store, record.id);
    const persistedManualChildren = this.#records.loadManualChildren(record.id);
    const draining = this.#localDaemon?.isDrainingRuntimes(remote) === true;
    return new Live({
      ...options,
      persistedNativeChildren,
      persistedManualChildren,
      onManualChildrenPersist: (sessionId, views) => {
        this.#records.saveManualChildren(sessionId, views);
      },
      record,
      remote: remote !== null,
      draining,
      ...(draining ? { idleMs: 250 } : {}),
      warn: this.#warn,
      ...this.#accounting(record, remote),
      onChange: (open) => {
        this.#views.push(open.record.id);
      },
      onNativeChildChange: (open, change) => {
        if (change.detailChanged) {
          this.#views.pushChild(open.record.id, change.childKey);
        }
        this.#childWrites.changed(open, change);
      },
      onTaskOutput: (signal) => {
        for (const listener of this.#taskOutputListeners) {
          listener(signal);
        }
      },
      onIdle: (open) => void this.#lifecycle.release(open),
      onContext: (open, saved) => {
        this.#records.saveContext(open.record, saved);
      },
      onTitle: this.#onTitle,
      onCommands: (sessionRecord, commands, observedAt) => {
        this.#rememberCommands(
          remote?.machineId ?? this.#primary.id,
          sessionRecord.runtime,
          sessionRecord.cwd,
          commands,
          observedAt,
        );
      },
      ...(remote === null
        ? {}
        : {
            closed: (handler) => remote.onClosed(handler),
            gapped: (handler) => remote.onGap(handler),
          }),
    });
  }

  async #captureNativeFile(live: Live): Promise<void> {
    if (live.session.nativeSessionFile === undefined) {
      return;
    }
    const expectedNativeId = live.record.nativeId;
    if (expectedNativeId === null) {
      return;
    }
    const path = await live.nativeFile();
    if (path === null || path === "" || path.includes("\0")) {
      return;
    }
    try {
      this.#records.saveNativeFile(live.record, path, expectedNativeId);
    } catch {
      // Host may have closed while the background probe was in flight.
    }
  }

  #accounting(record: SessionRecord, remote: RemoteRuntimes | null) {
    return {
      onCommit: (
        open: Live,
        rows: AgentMessage[],
        fold: Fold,
        seq: number | null,
        requests: readonly UsageDelta[],
        runId: string | null,
      ) => {
        this.#records.append(open.record, rows, fold, seq, requests, runId);
      },
      onSpan: (thread: string, span: string, run: string) => {
        this.#records.linkRun(record.id, thread, span, run);
      },
      onEnd: async (live: Live, turn: Turn, end: RunEnd) => {
        this.#records.finishUsage(record.id, turn.fold.id, end);
        if (record.purpose === "chat" && end.status === "completed") {
          void this.#titles
            ?.afterTurn(record, turn.taskRunId)
            .catch((error) => {
              this.#warn(`[naming] fallback failed: ${messageOf(error)}`);
            });
        }
        await this.#captureNativeFile(live);
        await this.reconcile(record, turn.taskRunId, remote, live.session);
      },
    };
  }

  /** Idempotent on replay, including recovery when the process is gone. */
  async reconcile(
    record: SessionRecord,
    runId: string | null,
    remote: RemoteRuntimes | null,
    session?: Session,
  ): Promise<void> {
    const root = record.nativeId;
    if (record.runtime !== "codex" || root === null || root === "") {
      return;
    }
    try {
      const profileId = this.#agentOf(record.agentId)?.profileId ?? null;
      const localCodexHome =
        !remote &&
        profileId !== null &&
        profileId !== "" &&
        this.#runtimeProfiles
          ? await this.#runtimeProfiles.existingLocalHome("codex", profileId)
          : undefined;
      const requests = remote
        ? await remote.rpc(
            "session.nativeUsage",
            {
              sessionId: root,
              ...(profileId === null ? {} : { profileId }),
            },
            10_000,
          )
        : await nativeUsage(
            record.runtime,
            root,
            session,
            ...(localCodexHome === undefined ? [] : [localCodexHome]),
          );
      if (
        record.nativeId !== root ||
        !requests.length ||
        this.get(record.id)?.nativeId !== root
      ) {
        return;
      }
      if (this.#records.reconcile(record, requests, runId)) {
        this.#views.push(record.id);
      }
    } catch {
      // Old daemons and missing or rotated logs leave the live ledger usable.
      this.#warn("[sessions] native usage unavailable, keeping live counts");
    }
  }

  async recoverUsage(
    sessionId: string,
    runId: string | null,
    machineId: string | null,
  ): Promise<void> {
    const record = this.get(sessionId);
    if (
      !record ||
      record.runtime !== "codex" ||
      this.#live.get(sessionId)?.running === true
    ) {
      return;
    }
    const remote = this.#daemonFor(machineId, record.nativeId);
    await this.reconcile(record, runId, remote?.joined ? remote : null);
  }

  /** All saved entries for the in-flight turn, including its pre-restart prefix. */
  turnRows(sessionId: string, runFrom: number): AgentMessage[] {
    return this.#records.turnRows(sessionId, runFrom);
  }

  #hide(sessionId: string): void {
    this.#childWrites.forget(sessionId);
    this.#views.hide(sessionId);
  }

  nativeChildDetail(
    sessionId: string,
    childKey: string,
    afterSeq?: number,
  ): NativeChildDetail | undefined {
    return this.#views.nativeChildDetail(sessionId, childKey, afterSeq);
  }

  // Task runs can share a session. Keep its name on that session, never on the task.
  #rememberCommands(
    machineId: string,
    runtime: string,
    cwd: string,
    commands: readonly CommandEntry[],
    observedAt: string,
  ): void {
    const key = `${machineId}\0${runtime}\0${cwd}`;
    this.#knownCommands.delete(key);
    this.#knownCommands.set(key, { commands, observedAt });
    while (this.#knownCommands.size > 128) {
      const oldest = this.#knownCommands.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#knownCommands.delete(oldest);
    }
  }

  readonly #onTitle = (record: SessionRecord, raw: string): void => {
    if (record.taskId === null) {
      this.#titles?.fromSession(record, raw);
      return;
    }
    // A resumed session can echo the label older hosts supplied.
    if (
      raw.startsWith("#") &&
      raw ===
        this.#store.value(
          "SELECT name FROM conversation WHERE id = ?",
          record.conversationId,
        )
    ) {
      return;
    }
    const title = cleanSessionTitle(raw);
    if (title === undefined || title === "") {
      return;
    }
    this.setTaskSessionTitle(record, title, "session");
  };

  /** Claim the one paid attempt for an unnamed executor session, even across continuations. */
  claimTaskTitle(id: string, runId: string): boolean {
    return this.#records.claimTaskTitle(id, runId);
  }

  setTaskSessionTitle(
    record: SessionRecord,
    title: string,
    source: "session" | "model",
  ): void {
    const changes = this.#records.setTaskSessionTitle(record, title, source);
    if (changes) {
      this.#wire.push(`tasks.${record.taskId}`);
    }
  }
}

/** What a turn answered: the text of its assistant messages, oldest first. */
function answerOf(rows: readonly AgentMessage[]): string {
  const said: string[] = [];
  for (const row of rows) {
    if (row.role !== "assistant") {
      continue;
    }
    for (const block of row.content) {
      if (block.type === "text") said.push(block.text);
    }
  }
  return said.join("\n").trim();
}

/**
 * Give standing instructions inline when the runtime takes no system prompt.
 */
function withInstructions(text: string, instructions: string): string {
  return instructions === ""
    ? text
    : `[instructions: hold for this whole conversation]\n${instructions}\n[/instructions]\n\n${text}`;
}

/** Whether an open session was opened with just these directories besides its own. */
function sameDirectories(
  opened: readonly string[],
  asked: readonly string[] | undefined,
): boolean {
  const wanted = [...(asked ?? [])];
  return (
    opened.length === wanted.length &&
    opened.every((one) => wanted.includes(one))
  );
}

export { spokeIn } from "./spoke-in";
