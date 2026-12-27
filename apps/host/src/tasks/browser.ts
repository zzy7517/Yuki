/**
 * Embedded browser orchestration (`TaskBrowsers`) and re-exported `BrowserNodeRegistry`.
 *
 * Aligns strictly with `apps/host/src/tasks/terminal.ts`:
 * - Every workspace operation resolves `(owner, directoryId)` via `TaskWorkspace.where(...)`,
 *   binding tabs to `where.scope` and never trusting client paths or cross-workspace ids.
 * - Browser tabs belong to their workspace binding, not to any client socket: disconnecting a
 *   viewer stops its screencast stream (`viewerCount` drops) while keeping the tab alive for
 *   reconnection and re-attachment.
 * - Enforces workspace/node tab caps, HITL control with refcounted `activeAgentOps` and
 *   rollback on failure, fail-closed `secretTaint` and `browser_close` guards, first-frame
 *   attach ordering with dropped-frame auto-ack, and zero global frame broadcast fallback.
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
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { Refusal } from "@yuki/host-core/wire";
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
import {
  BrowserNodeRegistry,
  type BrowserWorkspaceBinding,
} from "./browser-registry";
import type { Owner } from "./task-workspace";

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
export {
  BrowserNodeRegistry,
  type BrowserWorkspaceBinding,
} from "./browser-registry";

const noopDisposer = (): void => {
  // Replaced immediately with wire.stateOf disposer.
};

export interface TaskBrowsersDeps {
  wire: Wire;
  workspace: {
    where(owner: Owner, directoryId?: string): Promise<BrowserWorkspaceBinding>;
  };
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

function isSecretTaintBlockedForAgent(command: BrowserCommand): boolean {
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
    case "snapshot":
    case "screenshot":
    case "console":
    case "network":
    case "readDownload":
      return true;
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
      return event.action === "down";
    case "key":
      return (
        event.action === "down" &&
        !["Meta", "Control", "Alt", "Shift", "AltGraph"].includes(event.key)
      );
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

interface InFlightAttachToken {
  dropped: boolean;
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
  offTarget: () => void;
  open: boolean;
  control: BrowserControlState;
  activeAgentOps: number;
  activeAgentLabel: string | undefined;
  state: BrowserTabState;
  stateRevision: number;
  lastActivityAt: number;
  inputTail: Promise<void>;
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
  readonly #opening = new Set<{ scope: string; node: BrowserNodeAdapter }>();
  readonly #scopeMeta = new Map<string, ScopeMeta>();
  readonly #inFlightAttachBySocket = new Map<
    number,
    Set<InFlightAttachToken>
  >();
  readonly #unsubSocketDrop: () => void;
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
      deps.timer === false
        ? 0
        : (deps.limits?.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS);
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
  }

  /** Register an online SSH machine's browser RPC client into the node registry. */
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

    // Reserve before the first await, including time spent evicting idle tabs.
    const slot = { scope: where.scope, node };
    this.#opening.add(slot);
    try {
      await this.#enforceTabLimits(where.scope, node);
      this.#assertNotDisposed();
      if (this.registry.get(node.nodeId) !== node) {
        throw new Refusal(
          "browser_unavailable",
          "Browser node is no longer available",
        );
      }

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

      try {
        if (this.#disposed || this.registry.get(node.nodeId) !== node) {
          throw new Refusal(
            "browser_unavailable",
            "Browser node or host was closed while opening tab",
          );
        }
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
      } catch (error: unknown) {
        // A duplicate from the same node cannot be addressed independently.
        // Never let one workspace close another workspace's existing tab.
        const existing = this.#tabs.get(opened.browserId);
        if (
          existing?.nodeId === node.nodeId &&
          existing.scope !== where.scope
        ) {
          throw error;
        }
        try {
          await node.close({
            browserId: opened.browserId,
            reason: "workspace_closed",
          });
        } catch {
          // Keep the original registration error if the node went away.
        }
        throw error;
      }
    } finally {
      this.#opening.delete(slot);
    }
  }

  /** Close a tab belonging to this workspace binding (agents are blocked during human/secretTaint). */
  public async close(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    reason: BrowserCloseReason = "user_closed",
    actor: "human" | "agent" = "human",
  ): Promise<{ closed: boolean }> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);
    if (actor === "agent") {
      this.#assertAgentCloseAllowed(tab);
    }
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
    const dropToken = this.#trackInFlightAttach(input.socketId);
    try {
      const where = await this.#deps.workspace.where(owner, directoryId);
      if (this.#disposed || this.#isAttachDropped(dropToken)) {
        throw new Refusal(
          "browser_unavailable",
          "Viewer connection closed before stream attachment started",
        );
      }
      const tab = this.#own(where, input.browserId);
      if (!fitsBrowserViewport(input.viewport)) {
        throw new Refusal("bad_request", "Invalid browser viewport");
      }
      const node = this.#requireNode(tab);
      const maxFrameBytes = Math.min(
        node.capabilities().maxFrameBytes,
        BROWSER_MAX_FRAME_BYTES,
      );

      // Register viewer BEFORE awaiting `node.streamAttach(...)` so a synchronous seq=1
      // frame emitted during `streamAttach` immediately finds its viewer and socketId.
      const prevViewer = tab.viewers.get(input.viewerId);
      const viewer: ViewerRecord = {
        viewerId: input.viewerId,
        socketId: input.socketId,
        viewport: input.viewport,
        lastSeq: 0,
      };
      tab.viewers.set(input.viewerId, viewer);

      let reply: Awaited<
        ReturnType<BrowserNodeAdapter["streamAttach"]>
      > | null = null;
      try {
        reply = await node.streamAttach({
          browserId: tab.browserId,
          viewerId: input.viewerId,
          viewport: input.viewport,
          ...(input.quality !== undefined ? { quality: input.quality } : {}),
          maxFrameBytes,
        });
      } catch (error: unknown) {
        if (tab.viewers.get(input.viewerId) === viewer) {
          if (prevViewer !== undefined) {
            tab.viewers.set(input.viewerId, prevViewer);
          } else {
            tab.viewers.delete(input.viewerId);
          }
        }
        throw error;
      }

      // If the socket dropped, tab closed, or host disposed while streamAttach was in flight,
      // detach immediately so no background screencast encoder or viewer slot leaks.
      if (
        !this.#isTabLive(tab.browserId) ||
        this.#isAttachDropped(dropToken) ||
        tab.viewers.get(input.viewerId) !== viewer
      ) {
        if (tab.viewers.get(input.viewerId) === viewer) {
          tab.viewers.delete(input.viewerId);
        }
        try {
          await node.streamDetach({
            browserId: tab.browserId,
            viewerId: input.viewerId,
          });
        } catch {
          // Ignore detach failure during disconnect/shutdown race.
        }
        throw new Refusal(
          "browser_unavailable",
          "Viewer disconnected while attaching browser stream",
        );
      }

      if (reply.lastSeq > viewer.lastSeq) {
        viewer.lastSeq = reply.lastSeq;
      }
      tab.lastActivityAt = this.#now();
      this.#mergeNodeState(tab, reply.state);
      this.#emitState(tab);

      return {
        browser: this.#viewOf(tab),
        lastSeq: reply.lastSeq,
        maxFrameBytes: reply.maxFrameBytes,
        ackWindow: reply.ackWindow,
      };
    } finally {
      this.#untrackInFlightAttach(input.socketId, dropToken);
    }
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

  /** Human-initiated pointer, keyboard, IME, clipboard, or popup input event (serialized per tab). */
  public async input(
    owner: Owner,
    directoryId: string | undefined,
    browserId: string,
    event: BrowserInputEvent,
  ): Promise<TaskWorkspaceBrowserInputResult> {
    this.#assertNotDisposed();
    const where = await this.#deps.workspace.where(owner, directoryId);
    const tab = this.#own(where, browserId);

    const prev = tab.inputTail;
    const { promise: next, resolve: release } = Promise.withResolvers<void>();
    tab.inputTail = next;

    try {
      await prev;
      if (this.#disposed || !tab.open) {
        throw new Refusal(
          "unknown_browser",
          "That browser tab is no longer open",
        );
      }
      if (
        (tab.control === "idle" || tab.control === "agent") &&
        isActiveHumanTakeoverInput(event)
      ) {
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
    } finally {
      release();
    }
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
   * MCP tools), enforcing workspace isolation, refcounted HITL arbitration, and upload containment.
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
    const sameMachineWorkspace =
      tab.machineId !== undefined && tab.machineId === where.machineId;
    if (command.kind === "upload" && !sameMachineWorkspace) {
      throw new Refusal(
        "browser_policy_denied",
        "Workspace file uploads require the browser to run on the same machine as the workspace",
      );
    }

    const node = this.#requireNode(tab);
    const countsAsAgentDrive =
      options.actor === "agent" && isMutatingCommand(command);

    if (countsAsAgentDrive) {
      tab.activeAgentOps += 1;
      if (tab.control === "idle") {
        tab.control = "agent";
        tab.activeAgentLabel = options.agentLabel;
        tab.state = this.#composeState(tab, tab.state);
        this.#emitState(tab);
      } else if (tab.control === "agent" && options.agentLabel !== undefined) {
        tab.activeAgentLabel = options.agentLabel;
      }
    }

    try {
      tab.lastActivityAt = this.#now();
      const result = await node.command({
        browserId: tab.browserId,
        command,
        actor: options.actor,
        ...(sameMachineWorkspace ? { workspaceRoot: where.path } : {}),
      });
      tab.lastActivityAt = this.#now();
      if (result.kind === "action" || result.kind === "wait") {
        this.#mergeNodeState(tab, result.state);
        if (
          countsAsAgentDrive &&
          tab.activeAgentOps === 1 &&
          tab.control === "agent"
        ) {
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
      if (countsAsAgentDrive) {
        tab.activeAgentOps = Math.max(0, tab.activeAgentOps - 1);
        if (tab.activeAgentOps === 0 && tab.control === "agent") {
          tab.control = "idle";
          tab.activeAgentLabel = undefined;
          tab.state = this.#composeState(tab, tab.state);
          this.#emitState(tab);
        }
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
    const commandTarget = browserHostCommandTarget(node.nodeId);
    if (socketId !== undefined) {
      this.#deps.wire.subscribe(socketId, commandTarget);
    }
    return {
      nodeId: node.nodeId,
      commandTarget,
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
        const tab = this.#tabs.get(event.browserId);
        if (tab !== undefined && tab.open && tab.nodeId === node.nodeId) {
          this.#ackDroppedFrame(tab, event.viewerId, event.seq);
        }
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

  /** Trigger one idle-tab sweep pass (delegated to the local `BrowserNodeRunner` engine). */
  public async sweepIdleTabs(): Promise<readonly string[]> {
    if (this.#disposed || this.#tabIdleTimeoutMs <= 0) {
      return [];
    }
    const reaped = [...(await (this.#localNode.sweepIdleTabs?.() ?? []))];
    const nowMs = this.#now();
    for (const tab of this.#tabs.values()) {
      if (
        tab.open &&
        tab.nodeKind !== "host" &&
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
    return reaped;
  }

  /** Shut down all managed browser nodes, tabs, and wire targets. */
  public async dispose(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#unsubSocketDrop();
    for (const tokens of this.#inFlightAttachBySocket.values()) {
      for (const token of tokens) {
        token.dropped = true;
      }
    }
    this.#inFlightAttachBySocket.clear();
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

  #trackInFlightAttach(socketId: number | undefined): InFlightAttachToken {
    const token: InFlightAttachToken = { dropped: false };
    if (socketId !== undefined) {
      let set = this.#inFlightAttachBySocket.get(socketId);
      if (set === undefined) {
        set = new Set();
        this.#inFlightAttachBySocket.set(socketId, set);
      }
      set.add(token);
    }
    return token;
  }

  #isAttachDropped(token: InFlightAttachToken): boolean {
    return token.dropped;
  }

  #untrackInFlightAttach(
    socketId: number | undefined,
    token: InFlightAttachToken,
  ): void {
    if (socketId === undefined) {
      return;
    }
    const set = this.#inFlightAttachBySocket.get(socketId);
    if (set === undefined) {
      return;
    }
    set.delete(token);
    if (set.size === 0) {
      this.#inFlightAttachBySocket.delete(socketId);
    }
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new Refusal("browser_unavailable", "Browsers are closed");
    }
  }

  #own(where: BrowserWorkspaceBinding, browserId: string): ManagedTab {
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
      if (isSecretTaintBlockedForAgent(command)) {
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

  #assertAgentCloseAllowed(tab: ManagedTab): void {
    if (tab.control === "secretTaint") {
      throw new Refusal(
        "browser_policy_denied",
        `Tab "${tab.browserId}" is under secretTaint privacy protection; agent close is blocked`,
      );
    }
    if (tab.control === "human") {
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
    const prevControl = tab.control;
    const prevAgentLabel = tab.activeAgentLabel;
    const prevState = tab.state;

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

    const node = this.registry.get(tab.nodeId);
    if (node !== undefined && node.status() !== "offline") {
      try {
        const res = await node.command({
          browserId: tab.browserId,
          command: { kind: "control", action },
          actor: "human",
        });
        if (res.kind === "action") {
          this.#mergeNodeState(tab, res.state);
        }
      } catch (error: unknown) {
        // A command or authoritative node event may have advanced the state
        // while the request was in flight. Never restore an old page snapshot.
        if (tab.state === prevState) {
          tab.control =
            prevControl === "agent" && tab.activeAgentOps === 0
              ? "idle"
              : prevControl;
          tab.activeAgentLabel =
            tab.control === "agent" ? prevAgentLabel : undefined;
          tab.state = this.#composeState(tab, tab.state);
        }
        this.#emitState(tab);
        throw error;
      }
    }
    tab.lastActivityAt = this.#now();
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
    const scopeOpens = [...this.#opening].filter(
      (slot) => slot.scope === scope,
    );
    if (scopeTabs.length + scopeOpens.length > this.#maxTabsPerScope) {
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
    const nodeOpens = [...this.#opening].filter((slot) => slot.node === node);
    if (nodeTabs.length + nodeOpens.length > nodeCap) {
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
    // Hard-refuse duplicate browserIds so a compromised/buggy remote or reverse client node
    // can never hijack or overwrite an existing tab in another workspace.
    if (this.#tabs.has(input.browserId)) {
      throw new Refusal(
        "browser_policy_denied",
        `Browser tab id "${input.browserId}" is already registered`,
      );
    }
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
      activeAgentOps: 0,
      activeAgentLabel:
        input.state.control === "agent"
          ? input.state.activeAgentLabel
          : undefined,
      state: input.state,
      stateRevision: 0,
      lastActivityAt: this.#now(),
      inputTail: Promise.resolve(),
    };
    const offTarget = this.#deps.wire.stateOf(
      `taskWorkspace.browsers.${input.browserId}`,
      {
        project: () => ({
          sections: {
            state: tab.state,
            status: { open: tab.open, viewerCount: tab.viewers.size },
          },
          revisions: {
            state: String(tab.stateRevision),
            status: `${tab.open ? "open" : "closed"}:${String(tab.viewers.size)}`,
          },
        }),
      },
    );
    tab.offTarget = offTarget;
    this.#tabs.set(tab.browserId, tab);
    return tab;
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
    this.#deps.wire.event(target, "closed", closedEvent, false);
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
    // Respect authoritative node-reported control/secretTaint transitions rather than
    // blindly clobbering them with stale host state.
    if (incoming.secretTaint) {
      tab.control = "secretTaint";
      tab.activeAgentLabel = undefined;
    } else if (incoming.control === "human") {
      tab.control = "human";
      tab.activeAgentLabel = undefined;
    } else if (incoming.control === "agent") {
      tab.control = "agent";
      if (incoming.activeAgentLabel !== undefined) {
        tab.activeAgentLabel = incoming.activeAgentLabel;
      }
    } else if (tab.activeAgentOps > 0) {
      tab.control = "agent";
    } else {
      tab.control = "idle";
      tab.activeAgentLabel = undefined;
    }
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
    tab.stateRevision += 1;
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
      nodeLabel: this.registry.get(tab.nodeId)?.label ?? tab.nodeLabel,
      ...(tab.machineId !== undefined ? { machineId: tab.machineId } : {}),
      mode: tab.mode,
      profile: tab.profile,
      open: tab.open,
      startedAt: tab.startedAt,
    };
  }

  #ackDroppedFrame(tab: ManagedTab, viewerId: string, seq: number): void {
    const node = this.registry.get(tab.nodeId);
    if (node === undefined || node.status() === "offline") {
      return;
    }
    void this.#ackDroppedFrameSafe(node, tab.browserId, viewerId, seq);
  }

  async #ackDroppedFrameSafe(
    node: BrowserNodeAdapter,
    browserId: string,
    viewerId: string,
    seq: number,
  ): Promise<void> {
    try {
      await node.streamAck({ browserId, viewerId, seq });
    } catch {
      // Ignore ack failure when backend or tab already closed.
    }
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
      this.#ackDroppedFrame(tab, event.viewerId, event.seq);
      return;
    }
    const target = browserEventTarget(tab.browserId);
    const viewer = tab.viewers.get(event.viewerId);
    if (viewer === undefined) {
      this.#ackDroppedFrame(tab, event.viewerId, event.seq);
      return;
    }
    if (event.seq > viewer.lastSeq) {
      viewer.lastSeq = event.seq;
    }
    if (viewer.socketId !== undefined) {
      // Never fall back to global `wire.event` broadcast when targeted delivery misses;
      // drop and immediately ack so the stream never deadlocks or leaks across sockets.
      const sent = this.#deps.wire.eventTo(
        viewer.socketId,
        target,
        "frame",
        event,
      );
      if (!sent) {
        this.#ackDroppedFrame(tab, event.viewerId, event.seq);
      }
      return;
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
    } catch (error: unknown) {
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
    this.#deps.wire.event(target, "closed", event, false);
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
      this.#deps.wire.event(target, "closed", closedEvent, false);
      this.#deps.wire.pushNow(target);
      this.#tabs.delete(tab.browserId);
      tab.offTarget();
    }
  }

  #handleSocketDrop(socketId: number): void {
    if (this.#disposed) {
      return;
    }
    const pendingTokens = this.#inFlightAttachBySocket.get(socketId);
    if (pendingTokens !== undefined) {
      for (const token of pendingTokens) {
        token.dropped = true;
      }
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
