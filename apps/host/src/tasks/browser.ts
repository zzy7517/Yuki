/**
 * Embedded browser orchestration (`TaskBrowsers`) and re-exported `BrowserNodeRegistry`.
 *
 * Aligns strictly with `apps/host/src/tasks/terminal.ts`:
 * - Every workspace operation resolves `(owner, directoryId)` via `TaskWorkspace.where(...)`,
 *   binding tabs to `where.scope` and never trusting client paths or cross-workspace ids.
 * - Browser tabs belong to their workspace binding, not to any client socket: disconnecting a
 *   viewer stops its screencast stream (`viewerCount` drops) while keeping the tab alive for
 *   reconnection and re-attachment.
 * - Enforces default resource guardrails (5 tabs/workspace, 16 tabs/machine, 45m idle tab reap,
 *   10m 0-tab Chromium exit) and the 4-state HITL control machine (`idle` / `agent` / `human` /
 *   `secretTaint`).
 */
import type {
  BrowserEngine,
  BrowserEngineOptions,
  ManagedLaunchOptions,
} from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_DOWNLOAD_CHUNK_BYTES,
  BROWSER_MAX_EVALUATE_CHARS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  MAX_ATTACHMENT_BYTES,
  browserEventTarget,
  browserHostCommandTarget,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserControlAction,
  type BrowserControlState,
  type BrowserHostArgs,
  type BrowserHostResults,
  type BrowserInputEvent,
  type BrowserNavigateAction,
  type BrowserNodeKind,
  type BrowserNodeOpenReply,
  type BrowserProfileSpec,
  type BrowserProfileView,
  type BrowserTabState,
  type BrowserViewport,
  type TaskWorkspaceBrowserAttachResult,
  type TaskWorkspaceBrowserInputResult,
  type TaskWorkspaceBrowserListResult,
  type TaskWorkspaceBrowserNodesResult,
  type TaskWorkspaceBrowserOpenResult,
  type WorkspaceBrowserClosedEvent,
  type WorkspaceBrowserDialogEvent,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserFrameEvent,
  type WorkspaceBrowserInfo,
  type WorkspaceBrowserSelectPopupEvent,
  type WorkspaceBrowserStateEvent,
} from "@yuki/client-contracts";
import type { AttachmentOwner, Attachments } from "../attachments";
import type { Wire } from "../pipe/wire-service";
import { Refusal } from "../wire";
import {
  controlSnapshotOf,
  createLocalBrowserNode,
  DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
  DEFAULT_CLIENT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_TABS_PER_SCOPE,
  DEFAULT_MAX_TOTAL_TABS,
  DEFAULT_TAB_IDLE_TIMEOUT_MS,
  DEFAULT_TAB_SWEEP_INTERVAL_MS,
  type BrowserNodeAdapter,
  type BrowserNodeEventSink,
  type LocalHostEngineFactoryInput,
  type SshBrowserRpcClient,
} from "./browser-nodes";
import { BrowserNodeRegistry } from "./browser-registry";
import type { BoundCheckout, Owner, TaskWorkspace } from "./task-workspace";

export {
  DEFAULT_ATTACH_PORT,
  DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
  DEFAULT_CLIENT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_TABS_PER_SCOPE,
  DEFAULT_MAX_TOTAL_TABS,
  DEFAULT_TAB_IDLE_TIMEOUT_MS,
  DEFAULT_TAB_SWEEP_INTERVAL_MS,
  toBrowserRefusal,
  type BrowserNodeAdapter,
  type BrowserNodeEventSink,
  type BrowserNodeOpenInput,
  type LocalHostEngineFactoryInput,
  type SshBrowserRpcClient,
} from "./browser-nodes";
export { BrowserNodeRegistry } from "./browser-registry";

const noopDisposer = (): void => {
  // Replaced immediately with wire.stateOf disposer.
};

export interface TaskBrowsersDeps {
  wire: Wire;
  workspace: Pick<TaskWorkspace, "where">;
  /** Optional host attachment store used to relay isolated browser downloads for safe client saving. */
  attachments?: Pick<Attachments, "save"> | undefined;
  /** This host's primary machine id and display label. */
  primary: { readonly id: string; readonly name: string };
  /** Host data directory for managed Chromium profiles (`<dataDir>/browser-profiles/<name>`). */
  dataDir: string;
  warn: (message: string) => void;
  now?: (() => number) | undefined;
  /** Disable periodic idle sweep timer (useful in deterministic tests). */
  timer?: boolean | undefined;
  /** Resource guardrail overrides (defaults: 5/scope, 16/host, 45m tab idle, 10m Chromium idle). */
  limits?: {
    readonly maxTabsPerScope?: number;
    readonly maxTotalTabs?: number;
    readonly tabIdleTimeoutMs?: number;
    readonly browserIdleTimeoutMs?: number;
    readonly tabSweepIntervalMs?: number;
    readonly clientCommandTimeoutMs?: number;
  };
  /** Optional managed Chromium launch overrides (e.g. executablePath, noSandbox, env). */
  managedLaunch?: ManagedLaunchOptions | undefined;
  /** Optional platform override for testing. */
  platform?: BrowserEngineOptions["platform"] | undefined;
  /** Optional arch override for testing. */
  arch?: string | undefined;
  /** Optional engine factory for unit tests using fake CDP sockets or mocked engines. */
  createLocalEngine?:
    | ((input: LocalHostEngineFactoryInput) => BrowserEngine)
    | undefined;
}

function isMutatingCommand(command: BrowserCommand): boolean {
  switch (command.kind) {
    case "navigate":
    case "back":
    case "forward":
    case "reload":
    case "stop":
    case "click":
    case "fill":
    case "type":
    case "press":
    case "select":
    case "scroll":
    case "upload":
    case "wait":
    case "evaluate":
    case "input":
      return true;
    case "snapshot":
    case "screenshot":
    case "console":
    case "network":
    case "control":
    case "setViewport":
    case "readDownload":
    case "discardDownload":
      return false;
    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}

function isSecretTaintSensitiveRead(command: BrowserCommand): boolean {
  switch (command.kind) {
    case "evaluate":
    case "console":
    case "readDownload":
      return true;
    case "network":
      return command.includeBody === true;
    case "wait":
      return command.text !== undefined;
    case "navigate":
    case "back":
    case "forward":
    case "reload":
    case "stop":
    case "snapshot":
    case "screenshot":
    case "click":
    case "fill":
    case "type":
    case "press":
    case "select":
    case "scroll":
    case "upload":
    case "input":
    case "control":
    case "setViewport":
    case "discardDownload":
      return false;
    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}

function isActiveHumanTakeoverInput(event: BrowserInputEvent): boolean {
  switch (event.kind) {
    case "mouse":
    case "key":
      return event.action === "down";
    case "insertText":
    case "clipboard":
      return true;
    case "wheel":
    case "dialogResponse":
    case "selectPopupResponse":
      return false;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

function toNavigateCommand(action: BrowserNavigateAction): BrowserCommand {
  switch (action.kind) {
    case "url":
      if (!isAllowedBrowserUrl(action.url)) {
        throw new Refusal(
          "browser_policy_denied",
          `Navigation URL is not allowed: ${action.url}`,
        );
      }
      return { kind: "navigate", url: action.url };
    case "back":
      return { kind: "back" };
    case "forward":
      return { kind: "forward" };
    case "reload":
      return {
        kind: "reload",
        ...(action.ignoreCache !== undefined
          ? { ignoreCache: action.ignoreCache }
          : {}),
      };
    case "stop":
      return { kind: "stop" };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

interface ViewerRecord {
  readonly viewerId: string;
  readonly socketId: number | undefined;
  viewport: BrowserViewport;
  lastSeq: number;
}

interface ManagedTab {
  readonly browserId: string;
  readonly scope: string;
  readonly owner: Owner;
  readonly workspaceRoot: string;
  readonly nodeId: string;
  readonly nodeKind: BrowserNodeKind;
  readonly nodeLabel: string;
  readonly machineId: string | undefined;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly startedAt: number;
  readonly viewers: Map<string, ViewerRecord>;
  readonly offTarget: () => void;
  open: boolean;
  control: BrowserControlState;
  activeAgentLabel: string | undefined;
  state: BrowserTabState;
  lastActivityAt: number;
}

interface ScopeMeta {
  readonly owner: Owner;
  readonly workspaceRoot: string;
  readonly machineId: string;
}

function ownerToAttachmentOwner(owner: Owner): AttachmentOwner {
  if (typeof owner === "string") {
    return { kind: "task", id: owner };
  }
  return { kind: "conversation", id: owner.conversationId };
}

export class TaskBrowsers {
  public readonly registry: BrowserNodeRegistry;

  readonly #deps: TaskBrowsersDeps;
  readonly #now: () => number;
  readonly #maxTabsPerScope: number;
  readonly #maxTotalTabs: number;
  readonly #tabIdleTimeoutMs: number;
  readonly #browserIdleTimeoutMs: number;
  readonly #tabSweepIntervalMs: number;
  readonly #clientCommandTimeoutMs: number;
  readonly #localNode: BrowserNodeAdapter;
  readonly #tabs = new Map<string, ManagedTab>();
  readonly #scopeMeta = new Map<string, ScopeMeta>();
  readonly #unsubSocketDrop: () => void;
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #disposed = false;

  public constructor(deps: TaskBrowsersDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#maxTabsPerScope = Math.max(
      1,
      deps.limits?.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
    );
    this.#maxTotalTabs = Math.max(
      1,
      deps.limits?.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS,
    );
    this.#tabIdleTimeoutMs =
      deps.limits?.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS;
    this.#browserIdleTimeoutMs =
      deps.limits?.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    this.#tabSweepIntervalMs =
      deps.limits?.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS;
    this.#clientCommandTimeoutMs =
      deps.limits?.clientCommandTimeoutMs ?? DEFAULT_CLIENT_COMMAND_TIMEOUT_MS;

    this.registry = new BrowserNodeRegistry({
      onNodeRemoved: (nodeId): void => {
        this.#handleNodeRemoved(nodeId);
      },
    });

    this.#localNode = createLocalBrowserNode({
      machineId: deps.primary.id,
      label: deps.primary.name,
      dataDir: deps.dataDir,
      now: this.#now,
      sink: this.#eventSink(),
      maxTabsPerScope: this.#maxTabsPerScope,
      maxTotalTabs: this.#maxTotalTabs,
      tabIdleTimeoutMs: this.#tabIdleTimeoutMs,
      browserIdleTimeoutMs: this.#browserIdleTimeoutMs,
      tabSweepIntervalMs: this.#tabSweepIntervalMs,
      managedLaunch: deps.managedLaunch,
      platform: deps.platform,
      arch: deps.arch,
      createLocalEngine: deps.createLocalEngine,
    });
    this.registry.registerHostNode(this.#localNode);

    this.#unsubSocketDrop = deps.wire.onSocketDrop((socketId) => {
      this.#handleSocketDrop(socketId);
    });

    if (deps.timer !== false && this.#tabIdleTimeoutMs > 0) {
      this.#sweepTimer = setInterval(() => {
        void this.#runScheduledSweep();
      }, this.#tabSweepIntervalMs);
      this.#sweepTimer.unref();
    }
  }

  /** Register an online SSH machine's browser RPC client into the node registry (W2-3 hook). */
  public registerSshNode(client: SshBrowserRpcClient): () => void {
    return this.registry.registerSshNode(client, this.#eventSink());
  }

  /** List available browser execution nodes for a workspace binding. */
  public async nodes(
    owner: Owner,
    directoryId: string | undefined,
    refresh = false,
  ): Promise<TaskWorkspaceBrowserNodesResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const list = this.registry.list();
    if (refresh) {
      await Promise.allSettled(
        list.map(async (node) => {
          if (node.status() !== "offline") {
            await node.probe();
          }
        }),
      );
    }
    const defaultNode = this.registry.defaultNodeFor(where);
    const defaultNodeId = defaultNode?.nodeId ?? null;
    return {
      nodes: list.map((node) => node.view(node.nodeId === defaultNodeId)),
      defaultNodeId,
    };
  }

  /** List live browser tabs belonging to this workspace binding, newest first. */
  public async list(
    owner: Owner,
    directoryId: string | undefined,
  ): Promise<TaskWorkspaceBrowserListResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const browsers: WorkspaceBrowserInfo[] = [];
    for (const tab of this.#tabs.values()) {
      if (tab.scope === where.scope && tab.open) {
        browsers.push(this.#viewOf(tab));
      }
    }
    browsers.sort((a, b) => b.startedAt - a.startedAt);
    return { browsers };
  }

  /** Open a new browser tab bound to this workspace scope. */
  public async open(
    owner: Owner,
    directoryId: string | undefined,
    options: {
      readonly url?: string;
      readonly node?: string;
      readonly mode?: BrowserBackendMode;
      readonly attachPort?: number;
      readonly profile?: BrowserProfileSpec;
      readonly viewport?: BrowserViewport;
    } = {},
  ): Promise<TaskWorkspaceBrowserOpenResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    if (options.url !== undefined && !isAllowedBrowserUrl(options.url)) {
      throw new Refusal(
        "browser_policy_denied",
        `Navigation URL is not allowed: ${options.url}`,
      );
    }
    const resolvedProfile = resolveBrowserProfile(options.profile);
    if (resolvedProfile === null) {
      throw new Refusal("bad_request", "Invalid browser profile name");
    }
    const viewport = options.viewport ?? BROWSER_DEFAULT_VIEWPORT;
    if (!fitsBrowserViewport(viewport)) {
      throw new Refusal("bad_request", "Invalid browser viewport");
    }
    if (
      options.attachPort !== undefined &&
      !isValidLoopbackPort(options.attachPort)
    ) {
      throw new Refusal(
        "bad_request",
        `Invalid loopback attach port: ${String(options.attachPort)}`,
      );
    }

    const node = this.registry.resolveFor(where, options.node);
    const caps = node.capabilities();
    const mode = options.mode ?? node.view(false).defaultMode;
    if (mode === "managed" && !caps.managed) {
      throw new Refusal(
        "browser_unavailable",
        `Browser node "${node.label}" does not support managed mode`,
      );
    }
    if (mode === "attach" && !caps.attach) {
      throw new Refusal(
        "browser_unavailable",
        `Browser node "${node.label}" does not support attach mode`,
      );
    }

    this.#scopeMeta.set(where.scope, {
      owner,
      workspaceRoot: where.path,
      machineId: where.machineId,
    });

    await this.#enforceTabLimits(where.scope, node);

    // Only forward `workspaceRoot` when the execution node runs on the SAME machine as the
    // workspace (Scenario A). Cross-machine routing (e.g. Linux dev -> Mac SSH/client) keeps
    // upload containment strictly fail-closed on the remote node.
    const sameMachineWorkspace =
      node.machineId !== undefined && node.machineId === where.machineId;

    const opened = await node.open({
      scope: where.scope,
      ...(sameMachineWorkspace ? { workspaceRoot: where.path } : {}),
      ...(options.url !== undefined ? { url: options.url } : {}),
      mode,
      ...(options.attachPort !== undefined
        ? { attachPort: options.attachPort }
        : {}),
      profile: resolvedProfile,
      viewport,
    });

    const tab = this.#registerTab({
      browserId: opened.browserId,
      scope: where.scope,
      owner,
      workspaceRoot: where.path,
      node,
      mode: opened.mode,
      profile: opened.profile,
      startedAt: opened.startedAt,
      state: opened.state,
    });

    return { browser: this.#viewOf(tab) };
  }

  /** Close a tab belonging to this workspace binding. */
  public async close(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    reason: BrowserCloseReason = "user_closed",
  ): Promise<{ closed: boolean }> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    const closed = await this.#closeTab(tab, reason);
    return { closed };
  }

  /** Attach a viewer client to a tab's ack-gated screencast stream. */
  public async attach(
    owner: Owner,
    directoryId: string | undefined,
    input: {
      readonly browserId: string;
      readonly viewerId: string;
      readonly viewport: BrowserViewport;
      readonly quality?: number;
      readonly socketId?: number;
    },
  ): Promise<TaskWorkspaceBrowserAttachResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, input.browserId);
    if (!fitsBrowserViewport(input.viewport)) {
      throw new Refusal("bad_request", "Invalid browser viewport");
    }
    const node = this.#requireNode(tab);
    const maxFrameBytes = Math.min(
      node.capabilities().maxFrameBytes,
      BROWSER_MAX_FRAME_BYTES,
    );

    const reply = await node.streamAttach({
      browserId: tab.browserId,
      viewerId: input.viewerId,
      viewport: input.viewport,
      ...(input.quality !== undefined ? { quality: input.quality } : {}),
      maxFrameBytes,
    });

    tab.viewers.set(input.viewerId, {
      viewerId: input.viewerId,
      socketId: input.socketId,
      viewport: input.viewport,
      lastSeq: reply.lastSeq,
    });
    tab.lastActivityAt = this.#now();
    this.#mergeNodeState(tab, reply.state);
    this.#emitState(tab);

    return {
      browser: this.#viewOf(tab),
      lastSeq: reply.lastSeq,
      maxFrameBytes: reply.maxFrameBytes,
      ackWindow: reply.ackWindow,
    };
  }

  /** Detach a viewer from a tab's screencast stream without closing the tab. */
  public async detach(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    viewerId: string,
  ): Promise<{ detached: boolean }> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    const detached = await this.#detachViewer(tab, viewerId);
    return { detached };
  }

  /** Acknowledge screencast frame `seq` for `(browserId, viewerId)`. */
  public async frameAck(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    viewerId: string,
    seq: number,
  ): Promise<{ ok: boolean }> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    if (!Number.isInteger(seq) || seq < 0) {
      throw new Refusal(
        "bad_request",
        "Frame ack seq must be a non-negative integer",
      );
    }
    const node = this.#requireNode(tab);
    const reply = await node.streamAck({
      browserId: tab.browserId,
      viewerId,
      seq,
    });
    const viewer = tab.viewers.get(viewerId);
    if (viewer !== undefined && seq > viewer.lastSeq) {
      viewer.lastSeq = seq;
    }
    return reply;
  }

  /** Human-initiated navigation action from the workspace panel. */
  public async navigate(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    action: BrowserNavigateAction,
  ): Promise<{ state: BrowserTabState }> {
    const command = toNavigateCommand(action);
    const result = await this.executeCommand(
      owner,
      directoryId,
      browserId,
      command,
      { actor: "human" },
    );
    if (result.kind !== "action") {
      throw new Refusal("runtime_error", "Unexpected navigation result");
    }
    return { state: result.state };
  }

  /** Human-initiated pointer, keyboard, IME, clipboard, or popup input event. */
  public async input(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    event: BrowserInputEvent,
  ): Promise<TaskWorkspaceBrowserInputResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    if (tab.control === "agent" && isActiveHumanTakeoverInput(event)) {
      await this.#applyControl(tab, { kind: "takeover" });
    }
    const result = await this.executeCommand(
      owner,
      directoryId,
      browserId,
      { kind: "input", event },
      { actor: "human" },
    );
    if (result.kind !== "action") {
      return { ok: true };
    }
    return {
      ok: true,
      ...(result.clipboardText !== undefined
        ? { clipboardText: result.clipboardText }
        : {}),
    };
  }

  /** Human-in-the-loop control transition (`takeover` / `release` / `secretTaint`). */
  public async control(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    action: BrowserControlAction,
  ): Promise<{ state: BrowserTabState }> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    const state = await this.#applyControl(tab, action);
    return { state };
  }

  /**
   * Execute any unified `BrowserCommand` (used by both Wire human ops and built-in `yuki-browser`
   * MCP tools), enforcing workspace isolation, HITL arbitration, and upload root containment.
   */
  public async executeCommand(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    command: BrowserCommand,
    options: {
      readonly actor: "human" | "agent";
      readonly agentLabel?: string;
    },
  ): Promise<BrowserCommandResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);

    if (options.actor === "agent") {
      this.#assertAgentAllowed(tab, command);
    }
    if (command.kind === "navigate" && !isAllowedBrowserUrl(command.url)) {
      throw new Refusal(
        "browser_policy_denied",
        `Navigation URL is not allowed: ${command.url}`,
      );
    }
    if (
      command.kind === "evaluate" &&
      command.expression.length > BROWSER_MAX_EVALUATE_CHARS
    ) {
      throw new Refusal(
        "browser_policy_denied",
        `Evaluate expression exceeds maximum size (${String(BROWSER_MAX_EVALUATE_CHARS)} chars)`,
      );
    }
    if (command.kind === "upload" && tab.machineId !== where.machineId) {
      throw new Refusal(
        "browser_policy_denied",
        "Workspace file uploads require the browser to run on the same machine as the workspace",
      );
    }

    const node = this.#requireNode(tab);
    const entersAgentDrive =
      options.actor === "agent" &&
      isMutatingCommand(command) &&
      tab.control === "idle";

    if (entersAgentDrive) {
      tab.control = "agent";
      tab.activeAgentLabel = options.agentLabel;
      tab.state = this.#composeState(tab, tab.state);
      this.#emitState(tab);
    }

    try {
      tab.lastActivityAt = this.#now();
      const result = await node.command({
        browserId: tab.browserId,
        command,
        actor: options.actor,
        workspaceRoot: where.path,
      });
      tab.lastActivityAt = this.#now();
      if (result.kind === "action" || result.kind === "wait") {
        this.#mergeNodeState(tab, result.state);
        if (entersAgentDrive && tab.control === "agent") {
          tab.control = "idle";
          tab.activeAgentLabel = undefined;
          tab.state = this.#composeState(tab, tab.state);
        }
        this.#emitState(tab);
        return {
          ...result,
          state: tab.state,
        };
      }
      return result;
    } finally {
      if (entersAgentDrive && tab.control === "agent") {
        tab.control = "idle";
        tab.activeAgentLabel = undefined;
        tab.state = this.#composeState(tab, tab.state);
        this.#emitState(tab);
      }
    }
  }

  /* ---------------------------------------- browserHost Scenario B ops */

  public registerClientHost(
    registration: BrowserHostArgs["register"],
    socketId?: number,
  ): BrowserHostResults["register"] {
    this.#assertNotDisposed();
    const node = this.registry.registerClientNode({
      registration,
      ownerSocketId: socketId,
      wire: this.#deps.wire,
      now: this.#now,
      commandTimeoutMs: this.#clientCommandTimeoutMs,
    });
    return {
      nodeId: node.nodeId,
      commandTarget: browserHostCommandTarget(node.nodeId),
      maxFrameBytes: node.capabilities().maxFrameBytes,
      ackWindow: BROWSER_STREAM_ACK_WINDOW,
    };
  }

  public unregisterClientHost(
    nodeId: string,
    socketId?: number,
  ): BrowserHostResults["unregister"] {
    const node = this.registry.getClient(nodeId);
    if (node === undefined) {
      return { unregistered: false };
    }
    if (
      socketId !== undefined &&
      node.ownerSocketId !== undefined &&
      node.ownerSocketId !== socketId
    ) {
      throw new Refusal(
        "browser_policy_denied",
        `Cannot unregister client browser node "${nodeId}" owned by another connection`,
      );
    }
    return { unregistered: this.registry.unregisterNode(nodeId) };
  }

  public handleClientHostReply(
    reply: BrowserHostArgs["reply"],
    socketId?: number,
  ): BrowserHostResults["reply"] {
    const node = this.registry.getClient(reply.nodeId);
    if (node === undefined) {
      return { accepted: false };
    }
    if (
      socketId !== undefined &&
      node.ownerSocketId !== undefined &&
      node.ownerSocketId !== socketId
    ) {
      throw new Refusal(
        "browser_policy_denied",
        `Cannot reply for client browser node "${reply.nodeId}" owned by another connection`,
      );
    }
    if (reply.kind === "result") {
      const accepted = node.resolveReply(
        reply.commandId,
        reply.ok
          ? { ok: true, result: reply.result }
          : { ok: false, error: reply.error },
      );
      return { accepted };
    }
    const event = reply.event;
    const browserId =
      event.kind === "state" ? event.state.browserId : event.browserId;
    if (!node.hasTab(browserId)) {
      return { accepted: false };
    }
    if (event.kind === "frame") {
      if (
        !fitsBrowserFrameData(
          event.jpegBase64,
          node.capabilities().maxFrameBytes,
        )
      ) {
        throw new Refusal(
          "bad_request",
          "Screencast frame exceeds budget or is invalid JPEG",
        );
      }
      this.#onNodeFrame(node.nodeId, event);
      return { accepted: true };
    }
    if (event.kind === "state") {
      this.#onNodeState(node.nodeId, event);
      return { accepted: true };
    }
    if (event.kind === "dialog") {
      this.#onNodeDialog(node.nodeId, event);
      return { accepted: true };
    }
    if (event.kind === "selectPopup") {
      this.#onNodeSelectPopup(node.nodeId, event);
      return { accepted: true };
    }
    if (event.kind === "download") {
      this.#onNodeDownload(node.nodeId, event);
      return { accepted: true };
    }
    node.noteTabClosed(event.browserId);
    this.#onNodeClosed(node.nodeId, event);
    return { accepted: true };
  }

  /** Manually trigger one idle-tab sweep pass (reaps unviewed idle tabs >= 45m). */
  public async sweepIdleTabs(): Promise<readonly string[]> {
    if (this.#disposed || this.#tabIdleTimeoutMs <= 0) {
      return [];
    }
    const nowMs = this.#now();
    const reaped: string[] = [];
    for (const tab of this.#tabs.values()) {
      if (
        tab.open &&
        tab.viewers.size === 0 &&
        tab.control === "idle" &&
        nowMs - tab.lastActivityAt >= this.#tabIdleTimeoutMs
      ) {
        const closed = await this.#closeTab(tab, "idle_timeout");
        if (closed) {
          reaped.push(tab.browserId);
        }
      }
    }
    await this.#localNode.sweepIdleTabs?.();
    return reaped;
  }

  /** Shut down all managed browser nodes, tabs, timers, and wire targets. */
  public async dispose(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    if (this.#sweepTimer !== null) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    this.#unsubSocketDrop();
    for (const tab of this.#tabs.values()) {
      tab.open = false;
      tab.offTarget();
      this.#tabs.delete(tab.browserId);
    }
    await this.registry.dispose();
  }

  /* ----------------------------------------------------- Internals */

  #eventSink(): BrowserNodeEventSink {
    return {
      onFrame: (nodeId, event): void => {
        this.#onNodeFrame(nodeId, event);
      },
      onState: (nodeId, event): void => {
        this.#onNodeState(nodeId, event);
      },
      onDialog: (nodeId, event): void => {
        this.#onNodeDialog(nodeId, event);
      },
      onSelectPopup: (nodeId, event): void => {
        this.#onNodeSelectPopup(nodeId, event);
      },
      onDownload: (nodeId, event): void => {
        this.#onNodeDownload(nodeId, event);
      },
      onClosed: (nodeId, event): void => {
        this.#onNodeClosed(nodeId, event);
      },
      onPopupOpened: (nodeId, opened): void => {
        this.#onPopupOpened(nodeId, opened);
      },
    };
  }

  async #runScheduledSweep(): Promise<void> {
    try {
      await this.sweepIdleTabs();
    } catch (error) {
      this.#deps.warn(
        `[browser] idle tab sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new Refusal("browser_unavailable", "Browsers are closed");
    }
  }

  #own(where: BoundCheckout, browserId: string): ManagedTab {
    const tab = this.#tabs.get(browserId);
    if (tab === undefined || !tab.open || tab.scope !== where.scope) {
      throw new Refusal(
        "unknown_browser",
        "That browser tab is not this workspace's",
      );
    }
    return tab;
  }

  #requireNode(tab: ManagedTab): BrowserNodeAdapter {
    const node = this.registry.get(tab.nodeId);
    if (node === undefined || node.status() === "offline") {
      throw new Refusal(
        "browser_unavailable",
        `Browser node "${tab.nodeLabel}" is offline`,
      );
    }
    return node;
  }

  #assertAgentAllowed(tab: ManagedTab, command: BrowserCommand): void {
    if (tab.control === "secretTaint") {
      if (isMutatingCommand(command) || isSecretTaintSensitiveRead(command)) {
        throw new Refusal(
          "browser_policy_denied",
          `Tab "${tab.browserId}" is under secretTaint privacy protection; agent "${command.kind}" is blocked`,
        );
      }
      return;
    }
    if (tab.control === "human" && isMutatingCommand(command)) {
      throw new Refusal(
        "browser_control_conflict",
        `Tab "${tab.browserId}" is currently under human takeover control`,
      );
    }
  }

  async #applyControl(
    tab: ManagedTab,
    action: BrowserControlAction,
  ): Promise<BrowserTabState> {
    switch (action.kind) {
      case "takeover":
        if (tab.control !== "secretTaint") {
          tab.control = "human";
          tab.activeAgentLabel = undefined;
        }
        break;
      case "release":
        tab.control = "idle";
        tab.activeAgentLabel = undefined;
        break;
      case "secretTaint":
        if (action.enabled) {
          tab.control = "secretTaint";
          tab.activeAgentLabel = undefined;
        } else if (tab.control === "secretTaint") {
          tab.control = "human";
          tab.activeAgentLabel = undefined;
        }
        break;
      default: {
        const unreachable: never = action;
        return unreachable;
      }
    }
    tab.lastActivityAt = this.#now();
    const node = this.registry.get(tab.nodeId);
    if (node !== undefined && node.status() !== "offline") {
      const res = await node.command({
        browserId: tab.browserId,
        command: { kind: "control", action },
        actor: "human",
      });
      if (res.kind === "action") {
        this.#mergeNodeState(tab, res.state);
      }
    }
    tab.state = this.#composeState(tab, tab.state);
    this.#emitState(tab);
    return tab.state;
  }

  async #enforceTabLimits(
    scope: string,
    node: BrowserNodeAdapter,
  ): Promise<void> {
    const scopeTabs = [...this.#tabs.values()].filter(
      (tab) => tab.open && tab.scope === scope,
    );
    if (scopeTabs.length >= this.#maxTabsPerScope) {
      const victim = this.#pickEvictionVictim(scopeTabs);
      if (victim === undefined) {
        throw new Refusal(
          "browser_limit_reached",
          `Workspace already has ${String(this.#maxTabsPerScope)} active browser tabs`,
        );
      }
      await this.#closeTab(victim, "evicted_lru");
    }

    const nodeCap = Math.min(this.#maxTotalTabs, node.capabilities().maxTabs);
    const nodeTabs = [...this.#tabs.values()].filter(
      (tab) => tab.open && tab.nodeId === node.nodeId,
    );
    if (nodeTabs.length >= nodeCap) {
      const victim = this.#pickEvictionVictim(nodeTabs);
      if (victim === undefined) {
        throw new Refusal(
          "browser_limit_reached",
          `Browser node "${node.label}" already has ${String(nodeCap)} active tabs`,
        );
      }
      await this.#closeTab(victim, "evicted_lru");
    }
  }

  #pickEvictionVictim(
    candidates: readonly ManagedTab[],
  ): ManagedTab | undefined {
    let victim: ManagedTab | undefined = undefined;
    for (const tab of candidates) {
      if (tab.viewers.size > 0 || tab.control !== "idle") {
        continue;
      }
      if (victim === undefined || tab.lastActivityAt < victim.lastActivityAt) {
        victim = tab;
      }
    }
    return victim;
  }

  #registerTab(input: {
    readonly browserId: string;
    readonly scope: string;
    readonly owner: Owner;
    readonly workspaceRoot: string;
    readonly node: BrowserNodeAdapter;
    readonly mode: BrowserBackendMode;
    readonly profile: BrowserProfileView;
    readonly startedAt: number;
    readonly state: BrowserTabState;
  }): ManagedTab {
    const existing = this.#tabs.get(input.browserId);
    if (existing !== undefined) {
      this.#mergeNodeState(existing, input.state);
      return existing;
    }
    const target = browserEventTarget(input.browserId);
    const tab: ManagedTab = {
      browserId: input.browserId,
      scope: input.scope,
      owner: input.owner,
      workspaceRoot: input.workspaceRoot,
      nodeId: input.node.nodeId,
      nodeKind: input.node.kind,
      nodeLabel: input.node.label,
      machineId: input.node.machineId,
      mode: input.mode,
      profile: input.profile,
      startedAt: input.startedAt,
      viewers: new Map(),
      offTarget: noopDisposer,
      open: true,
      control: input.state.control,
      activeAgentLabel:
        input.state.control === "agent"
          ? input.state.activeAgentLabel
          : undefined,
      state: input.state,
      lastActivityAt: this.#now(),
    };
    const offTarget = this.#deps.wire.stateOf(target, {
      project: () => ({
        sections: {
          state: tab.state,
          status: { open: tab.open, viewerCount: tab.viewers.size },
        },
        revisions: {
          state: `${String(tab.state.updatedAt)}:${tab.state.url}:${tab.state.control}:${String(tab.viewers.size)}`,
          status: `${tab.open ? "open" : "closed"}:${String(tab.viewers.size)}`,
        },
      }),
    });
    const registered: ManagedTab = { ...tab, offTarget };
    this.#tabs.set(registered.browserId, registered);
    return registered;
  }

  async #closeTab(
    tab: ManagedTab,
    reason: BrowserCloseReason,
    message?: string,
  ): Promise<boolean> {
    if (!tab.open) {
      return false;
    }
    tab.open = false;
    tab.viewers.clear();
    const target = browserEventTarget(tab.browserId);
    const node = this.registry.get(tab.nodeId);
    if (node !== undefined && node.status() !== "offline") {
      try {
        await node.close({ browserId: tab.browserId, reason });
      } catch {
        // Ignore close errors on already-terminated backends.
      }
    }
    const closedEvent: WorkspaceBrowserClosedEvent = {
      kind: "closed",
      browserId: tab.browserId,
      reason,
      ...(message !== undefined ? { message } : {}),
    };
    this.#deps.wire.event(target, "closed", closedEvent);
    this.#deps.wire.pushNow(target);
    this.#tabs.delete(tab.browserId);
    tab.offTarget();
    return true;
  }

  async #detachViewer(tab: ManagedTab, viewerId: string): Promise<boolean> {
    const removed = tab.viewers.delete(viewerId);
    if (!removed) {
      return false;
    }
    const node = this.registry.get(tab.nodeId);
    if (node !== undefined && node.status() !== "offline") {
      try {
        await node.streamDetach({ browserId: tab.browserId, viewerId });
      } catch {
        // Ignore detach errors on already-terminated backends.
      }
    }
    tab.state = this.#composeState(tab, tab.state);
    this.#emitState(tab);
    return true;
  }

  #mergeNodeState(tab: ManagedTab, incoming: BrowserTabState): void {
    tab.state = this.#composeState(tab, incoming);
  }

  #composeState(tab: ManagedTab, base: BrowserTabState): BrowserTabState {
    return {
      ...controlSnapshotOf(tab.control, tab.activeAgentLabel),
      browserId: tab.browserId,
      url: base.url,
      title: base.title,
      loading: base.loading,
      canGoBack: base.canGoBack,
      canGoForward: base.canGoForward,
      consoleErrorCount: base.consoleErrorCount,
      viewport: base.viewport,
      viewerCount: tab.viewers.size,
      updatedAt: this.#now(),
    };
  }

  #emitState(tab: ManagedTab): void {
    if (this.#disposed || !tab.open) {
      return;
    }
    const target = browserEventTarget(tab.browserId);
    const payload: WorkspaceBrowserStateEvent = {
      kind: "state",
      state: tab.state,
    };
    this.#deps.wire.event(target, "state", payload, false);
    this.#deps.wire.pushNow(target);
  }

  #viewOf(tab: ManagedTab): WorkspaceBrowserInfo {
    return {
      ...tab.state,
      nodeId: tab.nodeId,
      nodeKind: tab.nodeKind,
      nodeLabel: tab.nodeLabel,
      ...(tab.machineId !== undefined ? { machineId: tab.machineId } : {}),
      mode: tab.mode,
      profile: tab.profile,
      open: tab.open,
      startedAt: tab.startedAt,
    };
  }

  #onNodeFrame(nodeId: string, event: WorkspaceBrowserFrameEvent): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    if (!fitsBrowserFrameData(event.jpegBase64, BROWSER_MAX_FRAME_BYTES)) {
      return;
    }
    const target = browserEventTarget(tab.browserId);
    const viewer = tab.viewers.get(event.viewerId);
    if (viewer !== undefined) {
      if (event.seq > viewer.lastSeq) {
        viewer.lastSeq = event.seq;
      }
      if (
        viewer.socketId !== undefined &&
        this.#deps.wire.eventTo(viewer.socketId, target, "frame", event)
      ) {
        return;
      }
    }
    this.#deps.wire.event(target, "frame", event, false);
  }

  #onNodeState(nodeId: string, event: WorkspaceBrowserStateEvent): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.state.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    this.#mergeNodeState(tab, event.state);
    this.#emitState(tab);
  }

  #onNodeDialog(nodeId: string, event: WorkspaceBrowserDialogEvent): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    this.#deps.wire.event(
      browserEventTarget(tab.browserId),
      "dialog",
      event,
      false,
    );
  }

  #onNodeSelectPopup(
    nodeId: string,
    event: WorkspaceBrowserSelectPopupEvent,
  ): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    this.#deps.wire.event(
      browserEventTarget(tab.browserId),
      "selectPopup",
      event,
      false,
    );
  }

  #onNodeDownload(nodeId: string, event: WorkspaceBrowserDownloadEvent): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    const target = browserEventTarget(tab.browserId);
    if (event.state !== "completed" || this.#deps.attachments === undefined) {
      this.#deps.wire.event(target, "download", event, false);
      return;
    }
    void this.#relayCompletedDownload(tab, event);
  }

  async #relayCompletedDownload(
    tab: ManagedTab,
    event: WorkspaceBrowserDownloadEvent,
  ): Promise<void> {
    const attachments = this.#deps.attachments;
    const target = browserEventTarget(tab.browserId);
    if (attachments === undefined || this.#disposed || !tab.open) {
      return;
    }
    const node = this.registry.get(tab.nodeId);
    if (node === undefined || node.status() === "offline") {
      this.#deps.wire.event(
        target,
        "download",
        {
          ...event,
          state: "failed",
          message:
            "Browser node went offline before download transfer completed",
        },
        false,
      );
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let offset = 0;
      let totalReceived = 0;
      let eof = false;
      while (!eof) {
        const res = await node.command({
          browserId: tab.browserId,
          actor: "human",
          command: {
            kind: "readDownload",
            downloadId: event.downloadId,
            offset,
            maxBytes: BROWSER_DOWNLOAD_CHUNK_BYTES,
            discardOnEof: true,
          },
        });
        if (res.kind !== "downloadChunk") {
          throw new Error("Unexpected response while reading browser download");
        }
        if (res.totalBytes > MAX_ATTACHMENT_BYTES) {
          try {
            await node.command({
              browserId: tab.browserId,
              actor: "human",
              command: {
                kind: "discardDownload",
                downloadId: event.downloadId,
              },
            });
          } catch {
            // Ignore cleanup failure for oversized remote downloads.
          }
          throw new Error(
            `Download exceeds maximum relay size (${String(MAX_ATTACHMENT_BYTES)} bytes)`,
          );
        }
        const part = Buffer.from(res.dataBase64, "base64");
        totalReceived += part.byteLength;
        if (totalReceived > MAX_ATTACHMENT_BYTES) {
          throw new Error(
            `Download exceeds maximum relay size (${String(MAX_ATTACHMENT_BYTES)} bytes)`,
          );
        }
        if (part.byteLength > 0) {
          chunks.push(part);
          offset += part.byteLength;
        }
        eof = res.eof || part.byteLength === 0;
      }
      if (!this.#isTabLive(tab.browserId)) {
        return;
      }
      const bytes = Buffer.concat(chunks, totalReceived);
      const attachment = await attachments.save(
        ownerToAttachmentOwner(tab.owner),
        {
          name: event.filename,
          contentType: "application/octet-stream",
          bytes,
        },
      );
      const relayed: WorkspaceBrowserDownloadEvent = {
        kind: "download",
        browserId: tab.browserId,
        downloadId: event.downloadId,
        filename: attachment.name,
        ...(event.url !== undefined ? { url: event.url } : {}),
        state: "completed",
        receivedBytes: attachment.size,
        totalBytes: attachment.size,
        attachment,
      };
      this.#deps.wire.event(target, "download", relayed, false);
    } catch (error) {
      if (!this.#isTabLive(tab.browserId)) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#deps.wire.event(
        target,
        "download",
        {
          kind: "download",
          browserId: tab.browserId,
          downloadId: event.downloadId,
          filename: event.filename,
          ...(event.url !== undefined ? { url: event.url } : {}),
          state: "failed",
          message,
        },
        false,
      );
    }
  }

  #isTabLive(browserId: string): boolean {
    if (this.#disposed) {
      return false;
    }
    const current = this.#tabs.get(browserId);
    return current !== undefined && current.open;
  }

  #onNodeClosed(nodeId: string, event: WorkspaceBrowserClosedEvent): void {
    if (this.#disposed) {
      return;
    }
    const tab = this.#tabs.get(event.browserId);
    if (tab === undefined || !tab.open || tab.nodeId !== nodeId) {
      return;
    }
    tab.open = false;
    tab.viewers.clear();
    const target = browserEventTarget(tab.browserId);
    this.#deps.wire.event(target, "closed", event);
    this.#deps.wire.pushNow(target);
    this.#tabs.delete(tab.browserId);
    tab.offTarget();
  }

  #onPopupOpened(
    nodeId: string,
    opened: BrowserNodeOpenReply & { readonly scope: string },
  ): void {
    if (this.#disposed || this.#tabs.has(opened.browserId)) {
      return;
    }
    const node = this.registry.get(nodeId);
    const meta = this.#scopeMeta.get(opened.scope);
    if (node === undefined || meta === undefined) {
      return;
    }
    this.#registerTab({
      browserId: opened.browserId,
      scope: opened.scope,
      owner: meta.owner,
      workspaceRoot: meta.workspaceRoot,
      node,
      mode: opened.mode,
      profile: opened.profile,
      startedAt: opened.startedAt,
      state: opened.state,
    });
  }

  #handleNodeRemoved(nodeId: string): void {
    if (this.#disposed) {
      return;
    }
    for (const tab of this.#tabs.values()) {
      if (tab.nodeId !== nodeId || !tab.open) {
        continue;
      }
      tab.open = false;
      tab.viewers.clear();
      const target = browserEventTarget(tab.browserId);
      const closedEvent: WorkspaceBrowserClosedEvent = {
        kind: "closed",
        browserId: tab.browserId,
        reason: "node_disconnected",
        message: `Browser node "${tab.nodeLabel}" disconnected`,
      };
      this.#deps.wire.event(target, "closed", closedEvent);
      this.#deps.wire.pushNow(target);
      this.#tabs.delete(tab.browserId);
      tab.offTarget();
    }
  }

  #handleSocketDrop(socketId: number): void {
    if (this.#disposed) {
      return;
    }
    this.registry.dropSocket(socketId);
    for (const tab of this.#tabs.values()) {
      if (!tab.open) {
        continue;
      }
      for (const viewer of tab.viewers.values()) {
        if (viewer.socketId === socketId) {
          void this.#detachViewerSafe(tab, viewer.viewerId);
        }
      }
    }
  }

  async #detachViewerSafe(tab: ManagedTab, viewerId: string): Promise<void> {
    try {
      await this.#detachViewer(tab, viewerId);
    } catch {
      // Ignore cleanup failures after disconnect.
    }
  }
}
