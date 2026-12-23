/*
 * SSH remote browser proxy adapter (`apps/host/src/ssh/browsers.ts`).
 *
 * Exposes connected SSH machines (`@yuki/remote`) as first-class `BrowserNode` execution targets
 * over the existing stdio framed RPC transport (`ClearAllForwardings=yes` stays intact):
 * - Scenario A (SSH Linux dev machine): workspaces bound to an SSH machine default to running
 *   their browser locally on that SSH machine so `127.0.0.1:<devPort>` works natively.
 * - Scenario B Step 1 (SSH Mac node such as `MacBook-Pro-96`): agents running on Linux `dev`
 *   can transparently route `yuki-browser` calls to an online SSH Mac node (both managed Chrome
 *   and loopback `--remote-debugging-port` Chrome attach) without forwarding Linux workspace
 *   paths as remote upload roots.
 */
import {
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserCursorKind,
  type BrowserDiagnostic,
  type BrowserDownloadState,
  type BrowserNodeCapabilities,
  type BrowserNodeOpenParams,
  type BrowserNodeProbeParams,
  type BrowserNodeProbeReply,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachReply,
  type BrowserNodeView,
  type BrowserProfileView,
  type BrowserSelectOption,
  type BrowserTabState,
  type BrowserViewport,
  type MachineView,
  type WorkspaceBrowserClosedEvent,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserEvent,
  type WorkspaceBrowserFrameEvent,
  type WorkspaceBrowserInfo,
  type WorkspaceBrowserSelectPopupEvent,
  type WorkspaceBrowserStateEvent,
} from "@yuki/client-contracts";
import {
  ErrorCode,
  type BrowserMethodName,
  type DaemonNotificationName,
  type Hello,
  type ParamsOf,
  type RemoteBrowserCloseReply,
  type RemoteBrowserOpenParams,
  type ReplyOf,
} from "@yuki/remote/protocol";
import type { SshBrowserRpcClient } from "../tasks/browser-nodes";
import { Refusal } from "../wire";
import type { SshHostRecord } from "./hosts";
import { RemoteRefusal, type RemoteProgram } from "./remote";

export const SSH_BROWSER_NODE_PREFIX = "ssh:";

export const REQUIRED_REMOTE_BROWSER_CAPABILITIES = [
  "browser.probe",
  "browser.open",
  "browser.close",
  "browser.command",
  "browser.streamAttach",
  "browser.streamDetach",
  "browser.streamAck",
] as const;

const DEFAULT_PROBE_CACHE_MS = 15_000;
const PROBE_RPC_TIMEOUT_MS = 10_000;
const OPEN_RPC_TIMEOUT_MS = 35_000;
const NAVIGATE_RPC_TIMEOUT_MS = 35_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const STREAM_RPC_TIMEOUT_MS = 15_000;

/** Minimal slice of `SshHosts` needed by `SshBrowsers`. */
export interface SshBrowserHostsPort {
  list(): readonly SshHostRecord[];
  byMachine(machineId: string): SshHostRecord | undefined;
  machineView(
    record: SshHostRecord,
  ): Pick<MachineView, "id" | "name" | "status" | "platform">;
  program(machineId: string): RemoteProgram | null;
  watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void;
  onChange(handler: (machineId: string) => void): () => void;
}

export interface SshBrowsersOptions {
  readonly probeCacheMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export interface SshBrowserListNodesOptions {
  /** Machine id that owns the current workspace (marks that SSH node `isWorkspaceDefault: true`). */
  readonly workspaceMachineId?: string;
  /** Optional per-machine loopback attach ports to probe (`machineId -> port`). */
  readonly checkAttachPorts?: Readonly<Record<string, number>>;
  /** Bypass the short-lived probe cache. */
  readonly refresh?: boolean;
}

export interface SshBrowserResolveTargetInput {
  /** Requested node selector (`undefined` | `"workspace"` | `"ssh:<machineId>"` | machineId | host alias | label). */
  readonly node?: string;
  /** Machine id owning the workspace binding (Scenario A default target when it is an SSH machine). */
  readonly workspaceMachineId?: string;
}

export interface ResolvedSshBrowserTarget {
  readonly nodeId: string;
  readonly machineId: string;
  readonly label: string;
  readonly record: SshHostRecord;
  readonly isWorkspaceDefault: boolean;
}

export interface SshBrowserOpenInput extends BrowserNodeOpenParams {
  /** Explicit SSH machine id; if omitted, resolved via `node` and `workspaceMachineId`. */
  readonly machineId?: string;
  /** Logical node selector (`"workspace"`, `"ssh:<machineId>"`, `"MacBook-Pro-96"`, etc.). */
  readonly node?: string;
  /** Machine id that owns the workspace (controls Scenario A default routing and upload root containment). */
  readonly workspaceMachineId?: string;
  /** Workspace root path on `workspaceMachineId`; forwarded ONLY when the browser executes on the same machine. */
  readonly workspaceRoot?: string;
}

export type SshBrowserEventHandler = (
  event: WorkspaceBrowserEvent,
  meta: { readonly machineId: string; readonly nodeId: string },
) => void;

interface CachedProbe {
  readonly fetchedAt: number;
  readonly checkAttachPort: number | undefined;
  readonly sha256: string;
  readonly reply: BrowserNodeProbeReply;
}

interface TrackedRemoteTab {
  readonly browserId: string;
  readonly machineId: string;
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly scope: string;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly startedAt: number;
  state: BrowserTabState;
}

const OFFLINE_CAPABILITIES: BrowserNodeCapabilities = {
  managed: false,
  attach: false,
  headless: false,
  persistentProfiles: false,
  maxTabs: 0,
  maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
};

export function sshBrowserNodeId(machineId: string): string {
  return `${SSH_BROWSER_NODE_PREFIX}${machineId}`;
}

export function parseSshBrowserNodeId(nodeId: string): string | null {
  if (!nodeId.startsWith(SSH_BROWSER_NODE_PREFIX)) {
    return null;
  }
  const machineId = nodeId.slice(SSH_BROWSER_NODE_PREFIX.length).trim();
  return machineId.length > 0 ? machineId : null;
}

export function daemonSupportsBrowser(
  hello: Pick<Hello, "capabilities">,
): boolean {
  const caps = new Set(hello.capabilities);
  for (const required of REQUIRED_REMOTE_BROWSER_CAPABILITIES) {
    if (!caps.has(required)) {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ guards */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCloseReason(raw: unknown): BrowserCloseReason {
  if (typeof raw !== "string") {
    return "error";
  }
  switch (raw) {
    case "user_closed":
    case "agent_closed":
    case "idle_timeout":
    case "evicted_lru":
    case "node_disconnected":
    case "process_exited":
    case "workspace_closed":
    case "error":
      return raw;
    default:
      return "error";
  }
}

function parseCursorKind(raw: unknown): BrowserCursorKind | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  switch (raw) {
    case "default":
    case "pointer":
    case "text":
    case "crosshair":
    case "move":
    case "not-allowed":
    case "wait":
    case "progress":
    case "grab":
    case "grabbing":
    case "ew-resize":
    case "ns-resize":
    case "nesw-resize":
    case "nwse-resize":
    case "zoom-in":
    case "zoom-out":
      return raw;
    default:
      return undefined;
  }
}

function parseViewport(raw: unknown): BrowserViewport | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { width, height, dpr } = raw;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof dpr !== "number"
  ) {
    return null;
  }
  const viewport: BrowserViewport = { width, height, dpr };
  return fitsBrowserViewport(viewport) ? viewport : null;
}

function parseTabState(raw: unknown): BrowserTabState | null {
  if (!isRecord(raw)) {
    return null;
  }
  const browserId = raw.browserId;
  const url = raw.url;
  const title = raw.title;
  const loading = raw.loading;
  const canGoBack = raw.canGoBack;
  const canGoForward = raw.canGoForward;
  const consoleErrorCount = raw.consoleErrorCount;
  const viewerCount = raw.viewerCount;
  const updatedAt = raw.updatedAt;
  const viewport = parseViewport(raw.viewport);
  if (
    typeof browserId !== "string" ||
    browserId.length === 0 ||
    typeof url !== "string" ||
    typeof title !== "string" ||
    typeof loading !== "boolean" ||
    typeof canGoBack !== "boolean" ||
    typeof canGoForward !== "boolean" ||
    typeof consoleErrorCount !== "number" ||
    typeof viewerCount !== "number" ||
    typeof updatedAt !== "number" ||
    viewport === null
  ) {
    return null;
  }
  const base = {
    browserId,
    url,
    title,
    loading,
    canGoBack,
    canGoForward,
    consoleErrorCount,
    viewport,
    viewerCount,
    updatedAt,
  };
  if (raw.control === "secretTaint" && raw.secretTaint === true) {
    return { ...base, control: "secretTaint", secretTaint: true };
  }
  if (raw.control === "agent" && raw.secretTaint === false) {
    const label = raw.activeAgentLabel;
    return {
      ...base,
      control: "agent",
      secretTaint: false,
      ...(typeof label === "string" ? { activeAgentLabel: label } : {}),
    };
  }
  if (
    (raw.control === "idle" || raw.control === "human") &&
    raw.secretTaint === false
  ) {
    return { ...base, control: raw.control, secretTaint: false };
  }
  return null;
}

function parseFrameNotification(
  raw: Record<string, unknown>,
): WorkspaceBrowserFrameEvent | null {
  const browserId = raw.browserId;
  const viewerId = raw.viewerId;
  const seq = raw.seq;
  const jpegBase64 = raw.jpegBase64;
  const width = raw.width;
  const height = raw.height;
  const timestamp = raw.timestamp;
  if (
    typeof browserId !== "string" ||
    browserId.length === 0 ||
    typeof viewerId !== "string" ||
    viewerId.length === 0 ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof jpegBase64 !== "string" ||
    !fitsBrowserFrameData(jpegBase64, BROWSER_MAX_FRAME_BYTES) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    height <= 0 ||
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp)
  ) {
    return null;
  }
  const cursor = parseCursorKind(raw.cursor);
  return {
    kind: "frame",
    browserId,
    viewerId,
    seq,
    jpegBase64,
    width,
    height,
    ...(cursor !== undefined ? { cursor } : {}),
    timestamp,
  };
}

function parseStateNotification(
  raw: Record<string, unknown>,
): WorkspaceBrowserStateEvent | null {
  const state = parseTabState(raw.state);
  if (state === null) {
    return null;
  }
  return { kind: "state", state };
}

function parseClosedNotification(
  raw: Record<string, unknown>,
): WorkspaceBrowserClosedEvent | null {
  const browserId = raw.browserId;
  if (typeof browserId !== "string" || browserId.length === 0) {
    return null;
  }
  const message = typeof raw.message === "string" ? raw.message : undefined;
  return {
    kind: "closed",
    browserId,
    reason: parseCloseReason(raw.reason),
    ...(message !== undefined ? { message } : {}),
  };
}

function parseDownloadState(raw: unknown): BrowserDownloadState | null {
  switch (raw) {
    case "started":
    case "completed":
    case "canceled":
    case "failed":
      return raw;
    default:
      return null;
  }
}

function parseSelectPopupNotification(
  raw: Record<string, unknown>,
): WorkspaceBrowserSelectPopupEvent | null {
  const browserId = raw.browserId;
  const popupId = raw.popupId;
  if (
    typeof browserId !== "string" ||
    browserId.length === 0 ||
    typeof popupId !== "string" ||
    popupId.length === 0 ||
    !isRecord(raw.bounds) ||
    !Array.isArray(raw.options)
  ) {
    return null;
  }
  const { x, y, width, height } = raw.bounds;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number"
  ) {
    return null;
  }
  const options: BrowserSelectOption[] = [];
  for (const item of raw.options) {
    if (
      !isRecord(item) ||
      typeof item.index !== "number" ||
      typeof item.label !== "string"
    ) {
      continue;
    }
    options.push({
      index: item.index,
      label: item.label,
      ...(item.disabled === true ? { disabled: true } : {}),
      ...(item.selected === true ? { selected: true } : {}),
      ...(typeof item.groupLabel === "string" && item.groupLabel.length > 0
        ? { groupLabel: item.groupLabel }
        : {}),
    });
  }
  return {
    kind: "selectPopup",
    browserId,
    popupId,
    bounds: { x, y, width, height },
    multiple: raw.multiple === true,
    options,
  };
}

function parseDownloadNotification(
  raw: Record<string, unknown>,
): WorkspaceBrowserDownloadEvent | null {
  const browserId = raw.browserId;
  const downloadId = raw.downloadId;
  const filename = raw.filename;
  const state = parseDownloadState(raw.state);
  if (
    typeof browserId !== "string" ||
    browserId.length === 0 ||
    typeof downloadId !== "string" ||
    downloadId.length === 0 ||
    typeof filename !== "string" ||
    filename.length === 0 ||
    state === null
  ) {
    return null;
  }
  return {
    kind: "download",
    browserId,
    downloadId,
    filename,
    ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    state,
    ...(typeof raw.receivedBytes === "number"
      ? { receivedBytes: raw.receivedBytes }
      : {}),
    ...(typeof raw.totalBytes === "number"
      ? { totalBytes: raw.totalBytes }
      : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
  };
}

function isDaemonBrowserNotification(
  method: string,
): method is DaemonNotificationName {
  return (
    method === "browser.frame" ||
    method === "browser.state" ||
    method === "browser.selectPopup" ||
    method === "browser.download" ||
    method === "browser.closed"
  );
}

function isCommandParam(
  value: unknown,
): value is { readonly command: BrowserCommand } {
  return (
    isRecord(value) &&
    isRecord(value.command) &&
    typeof value.command.kind === "string"
  );
}

function timeoutForBrowserMethod<M extends BrowserMethodName>(
  method: M,
  params: ParamsOf<M>,
  explicitTimeoutMs?: number,
): number {
  if (explicitTimeoutMs !== undefined) {
    return explicitTimeoutMs;
  }
  switch (method) {
    case "browser.probe":
      return PROBE_RPC_TIMEOUT_MS;
    case "browser.open":
      return OPEN_RPC_TIMEOUT_MS;
    case "browser.command": {
      if (isCommandParam(params)) {
        return timeoutForCommand(params.command);
      }
      return DEFAULT_COMMAND_TIMEOUT_MS;
    }
    case "browser.close":
    case "browser.streamAttach":
    case "browser.streamDetach":
    case "browser.streamAck":
      return STREAM_RPC_TIMEOUT_MS;
    default:
      return DEFAULT_COMMAND_TIMEOUT_MS;
  }
}

function timeoutForCommand(command: BrowserCommand): number {
  switch (command.kind) {
    case "wait": {
      const requested = command.timeoutMs ?? BROWSER_MAX_WAIT_TIMEOUT_MS;
      const clamped = Math.max(
        1000,
        Math.min(BROWSER_MAX_WAIT_TIMEOUT_MS, requested),
      );
      return clamped + 10_000;
    }
    case "navigate":
    case "reload":
    case "back":
    case "forward":
      return NAVIGATE_RPC_TIMEOUT_MS;
    case "stop":
    case "snapshot":
    case "screenshot":
    case "console":
    case "network":
    case "click":
    case "fill":
    case "type":
    case "press":
    case "select":
    case "scroll":
    case "upload":
    case "evaluate":
    case "input":
    case "control":
    case "setViewport":
    case "readDownload":
    case "discardDownload":
      return DEFAULT_COMMAND_TIMEOUT_MS;
    default:
      return DEFAULT_COMMAND_TIMEOUT_MS;
  }
}

function translateRemoteError(error: unknown, machineId: string): Refusal {
  if (error instanceof Refusal && !(error instanceof RemoteRefusal)) {
    return error;
  }
  if (error instanceof RemoteRefusal) {
    const detail = error.message.slice(0, 500);
    if (error.remoteCode === -1) {
      return new Refusal(
        "machine_offline",
        "the connection to that SSH browser node went before it answered",
        { machineId, detail },
      );
    }
    switch (error.remoteCode) {
      case ErrorCode.unknown_browser:
        return new Refusal("unknown_browser", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_unavailable:
        return new Refusal("browser_unavailable", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_policy_denied:
        return new Refusal("browser_policy_denied", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_control_conflict:
        return new Refusal("browser_control_conflict", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_limit_reached:
        return new Refusal("browser_limit_reached", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_timeout:
        return new Refusal("browser_timeout", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.bad_request:
        return new Refusal("bad_request", error.message, {
          machineId,
          detail,
        });
      default:
        return new Refusal("runtime_error", error.message, {
          machineId,
          detail,
        });
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Refusal("runtime_error", message, {
    machineId,
    detail: message.slice(0, 500),
  });
}

function toWorkspaceBrowserInfo(tab: TrackedRemoteTab): WorkspaceBrowserInfo {
  return {
    ...tab.state,
    nodeId: tab.nodeId,
    nodeKind: "ssh",
    nodeLabel: tab.nodeLabel,
    machineId: tab.machineId,
    mode: tab.mode,
    profile: tab.profile,
    open: true,
    startedAt: tab.startedAt,
  };
}

function parsePlatformParts(platformString: string | null): {
  readonly platform: string;
  readonly arch: string;
} {
  if (platformString === null || platformString.trim().length === 0) {
    return { platform: "unknown", arch: "unknown" };
  }
  const cut = platformString.indexOf("-");
  if (cut <= 0) {
    return { platform: platformString, arch: "unknown" };
  }
  return {
    platform: platformString.slice(0, cut),
    arch: platformString.slice(cut + 1) || "unknown",
  };
}

/* ------------------------------------------------------------------ adapter */

export class SshBrowsers {
  readonly #hosts: SshBrowserHostsPort;
  readonly #probeCacheMs: number;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  readonly #probeCache = new Map<string, CachedProbe>();
  readonly #tabs = new Map<string, TrackedRemoteTab>();
  readonly #watchers = new Map<string, () => void>();
  readonly #eventHandlers = new Set<SshBrowserEventHandler>();
  readonly #offChange: () => void;
  #disposed = false;

  public constructor(
    hosts: SshBrowserHostsPort,
    options: SshBrowsersOptions = {},
  ) {
    this.#hosts = hosts;
    this.#probeCacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS;
    this.#now = options.now ?? ((): number => Date.now());
    this.#warn = options.warn ?? ((): void => {});
    this.#offChange = this.#hosts.onChange((machineId) => {
      this.#probeCache.delete(machineId);
      if (this.#hosts.program(machineId) === null) {
        this.#handleMachineOffline(machineId);
      }
    });
  }

  /** Subscribe to typed `frame`, `state`, and `closed` events emitted by any SSH browser node. */
  public onEvent(handler: SshBrowserEventHandler): () => void {
    this.#eventHandlers.add(handler);
    return (): void => {
      this.#eventHandlers.delete(handler);
    };
  }

  /**
   * Resolve a requested browser node selector against registered SSH hosts:
   * - Scenario A: `node === undefined || node === "workspace"` resolves to `workspaceMachineId`
   *   when the workspace lives on an SSH machine.
   * - Scenario B: explicit `node` (by `ssh:<machineId>`, `<machineId>`, SSH alias `MacBook-Pro-96`,
   *   hostname, or label) resolves to that SSH host so an agent on Linux `dev` can drive a remote
   *   Mac browser transparently.
   */
  public resolveTarget(
    input: SshBrowserResolveTargetInput,
  ): ResolvedSshBrowserTarget | null {
    const rawNode = input.node?.trim();
    const workspaceMachineId = input.workspaceMachineId;

    if (
      rawNode === undefined ||
      rawNode.length === 0 ||
      rawNode === "workspace"
    ) {
      if (workspaceMachineId === undefined) {
        return null;
      }
      const record = this.#hosts.byMachine(workspaceMachineId);
      if (record === undefined) {
        return null;
      }
      return this.#buildResolvedTarget(record, workspaceMachineId);
    }

    const prefixedMachineId = parseSshBrowserNodeId(rawNode);
    if (prefixedMachineId !== null) {
      const record = this.#hosts.byMachine(prefixedMachineId);
      if (record === undefined) {
        throw new Refusal(
          "unknown_machine",
          `no SSH browser node is registered for ${rawNode}`,
          { nodeId: rawNode },
        );
      }
      return this.#buildResolvedTarget(record, workspaceMachineId);
    }

    const directByMachine = this.#hosts.byMachine(rawNode);
    if (directByMachine !== undefined) {
      return this.#buildResolvedTarget(directByMachine, workspaceMachineId);
    }

    const all = this.#hosts.list();
    const exactMatches: SshHostRecord[] = [];
    const lowerNode = rawNode.toLowerCase();
    const insensitiveMatches: SshHostRecord[] = [];

    for (const record of all) {
      const name = this.#hosts.machineView(record).name;
      const candidates = [
        name,
        record.label,
        record.configHost ?? "",
        record.host,
      ].filter((value) => value.length > 0);
      if (candidates.includes(rawNode)) {
        exactMatches.push(record);
      } else if (
        candidates.some((value) => value.toLowerCase() === lowerNode)
      ) {
        insensitiveMatches.push(record);
      }
    }

    const chosen = exactMatches.length > 0 ? exactMatches : insensitiveMatches;
    if (chosen.length > 1) {
      throw new Refusal(
        "bad_request",
        `multiple SSH browser nodes match "${rawNode}"; specify an explicit ssh:<machineId> nodeId`,
        { node: rawNode },
      );
    }
    const matched = chosen[0];
    if (matched === undefined) {
      return null;
    }
    return this.#buildResolvedTarget(matched, workspaceMachineId);
  }

  /** List all registered SSH hosts as `BrowserNodeView` entries (online nodes probed via `browser.probe`). */
  public async listNodes(
    options: SshBrowserListNodesOptions = {},
  ): Promise<BrowserNodeView[]> {
    const records = this.#hosts.list();
    const views = await Promise.all(
      records.map(async (record) => {
        const view = await this.#describeNode(record, options);
        return view;
      }),
    );
    return views;
  }

  /** Probe one online SSH machine directly via `browser.probe`. */
  public async probeNode(
    machineId: string,
    params: BrowserNodeProbeParams = {},
  ): Promise<BrowserNodeProbeReply> {
    if (
      params.checkAttachPort !== undefined &&
      !isValidLoopbackPort(params.checkAttachPort)
    ) {
      throw new Refusal(
        "bad_request",
        `checkAttachPort must be a valid loopback port (1..65535), got ${String(params.checkAttachPort)}`,
      );
    }
    const program = this.#requireBrowserProgram(machineId);
    try {
      const reply = await program.request(
        "browser.probe",
        params,
        PROBE_RPC_TIMEOUT_MS,
      );
      this.#probeCache.set(machineId, {
        fetchedAt: this.#now(),
        checkAttachPort: params.checkAttachPort,
        sha256: program.hello.sha256,
        reply,
      });
      return reply;
    } catch (error: unknown) {
      throw translateRemoteError(error, machineId);
    }
  }

  /** Open a browser tab on an SSH machine (Scenario A workspace default or Scenario B remote Mac). */
  public async open(input: SshBrowserOpenInput): Promise<WorkspaceBrowserInfo> {
    if (input.url !== undefined && !isAllowedBrowserUrl(input.url)) {
      throw new Refusal(
        "browser_policy_denied",
        `Navigation URL is blocked by browser policy: ${input.url}`,
      );
    }
    if (
      input.attachPort !== undefined &&
      !isValidLoopbackPort(input.attachPort)
    ) {
      throw new Refusal(
        "bad_request",
        `attachPort must be a valid loopback port (1..65535), got ${String(input.attachPort)}`,
      );
    }
    if (input.viewport !== undefined && !fitsBrowserViewport(input.viewport)) {
      throw new Refusal("bad_request", "viewport is outside allowed bounds");
    }

    const resolved = this.#resolveForOpen(input);
    const program = this.#requireBrowserProgram(resolved.machineId);
    this.#ensureWatched(resolved.machineId);

    // Only forward `workspaceRoot` when the browser executes on the same machine as the workspace
    // (Scenario A). Cross-machine routing (e.g. Linux `dev` -> `MacBook-Pro-96`) keeps upload
    // containment fail-closed on the remote node.
    const sameMachineWorkspace =
      input.workspaceRoot !== undefined &&
      input.workspaceMachineId !== undefined &&
      input.workspaceMachineId === resolved.machineId;

    const rpcParams: RemoteBrowserOpenParams = {
      scope: input.scope,
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.attachPort !== undefined
        ? { attachPort: input.attachPort }
        : {}),
      ...(input.profile !== undefined ? { profile: input.profile } : {}),
      ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
      ...(sameMachineWorkspace ? { workspaceRoot: input.workspaceRoot } : {}),
    };

    try {
      const reply = await program.request(
        "browser.open",
        rpcParams,
        OPEN_RPC_TIMEOUT_MS,
      );
      const tracked: TrackedRemoteTab = {
        browserId: reply.browserId,
        machineId: resolved.machineId,
        nodeId: resolved.nodeId,
        nodeLabel: resolved.label,
        scope: input.scope,
        mode: reply.mode,
        profile: reply.profile,
        startedAt: reply.startedAt,
        state: reply.state,
      };
      this.#tabs.set(tracked.browserId, tracked);
      this.#probeCache.delete(resolved.machineId);
      return toWorkspaceBrowserInfo(tracked);
    } catch (error: unknown) {
      throw translateRemoteError(error, resolved.machineId);
    }
  }

  /** Close an open remote browser tab by its `browserId`. */
  public async close(
    browserId: string,
    reason?: BrowserCloseReason,
  ): Promise<RemoteBrowserCloseReply> {
    const tracked = this.#requireTrackedTab(browserId);
    const reply = await this.closeOnMachine(
      tracked.machineId,
      browserId,
      reason,
    );
    return reply;
  }

  /** Close a browser tab on a specific SSH machine. */
  public async closeOnMachine(
    machineId: string,
    browserId: string,
    reason?: BrowserCloseReason,
  ): Promise<RemoteBrowserCloseReply> {
    const program = this.#requireBrowserProgram(machineId);
    try {
      const reply = await program.request("browser.close", {
        browserId,
        ...(reason !== undefined ? { reason } : {}),
      });
      this.#tabs.delete(browserId);
      this.#probeCache.delete(machineId);
      return reply;
    } catch (error: unknown) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.unknown_browser
      ) {
        this.#tabs.delete(browserId);
      }
      throw translateRemoteError(error, machineId);
    }
  }

  /** Execute one serialized browser command on a tracked remote tab. */
  public async command(
    browserId: string,
    command: BrowserCommand,
    actor: "human" | "agent",
  ): Promise<BrowserCommandResult> {
    const tracked = this.#requireTrackedTab(browserId);
    const result = await this.commandOnMachine(
      tracked.machineId,
      browserId,
      command,
      actor,
    );
    return result;
  }

  /** Execute one serialized browser command on a specific SSH machine. */
  public async commandOnMachine(
    machineId: string,
    browserId: string,
    command: BrowserCommand,
    actor: "human" | "agent",
  ): Promise<BrowserCommandResult> {
    const program = this.#requireBrowserProgram(machineId);
    this.#ensureWatched(machineId);
    try {
      const result = await program.request(
        "browser.command",
        { browserId, command, actor },
        timeoutForCommand(command),
      );
      if (result.kind === "action" || result.kind === "wait") {
        const tracked = this.#tabs.get(browserId);
        if (tracked !== undefined) {
          tracked.state = result.state;
        }
      }
      return result;
    } catch (error: unknown) {
      throw translateRemoteError(error, machineId);
    }
  }

  /** Attach a viewer stream to begin ack-gated `browser.frame` delivery from the remote daemon. */
  public async streamAttach(
    browserId: string,
    params: Omit<BrowserNodeStreamAttachParams, "browserId">,
  ): Promise<BrowserNodeStreamAttachReply> {
    const tracked = this.#requireTrackedTab(browserId);
    const reply = await this.streamAttachOnMachine(tracked.machineId, {
      browserId,
      ...params,
    });
    return reply;
  }

  /** Attach a viewer stream on a specific SSH machine. */
  public async streamAttachOnMachine(
    machineId: string,
    params: BrowserNodeStreamAttachParams,
  ): Promise<BrowserNodeStreamAttachReply> {
    if (!fitsBrowserViewport(params.viewport)) {
      throw new Refusal("bad_request", "viewport is outside allowed bounds");
    }
    const program = this.#requireBrowserProgram(machineId);
    this.#ensureWatched(machineId);
    try {
      const reply = await program.request(
        "browser.streamAttach",
        params,
        STREAM_RPC_TIMEOUT_MS,
      );
      const tracked = this.#tabs.get(params.browserId);
      if (tracked !== undefined) {
        tracked.state = reply.state;
      }
      return reply;
    } catch (error: unknown) {
      throw translateRemoteError(error, machineId);
    }
  }

  /** Detach a viewer stream; stops screencast encoding on the remote daemon when no viewers remain. */
  public async streamDetach(
    browserId: string,
    viewerId: string,
  ): Promise<BrowserNodeStreamDetachReply> {
    const tracked = this.#requireTrackedTab(browserId);
    const reply = await this.streamDetachOnMachine(
      tracked.machineId,
      browserId,
      viewerId,
    );
    return reply;
  }

  /** Detach a viewer stream on a specific SSH machine. */
  public async streamDetachOnMachine(
    machineId: string,
    browserId: string,
    viewerId: string,
  ): Promise<BrowserNodeStreamDetachReply> {
    const program = this.#requireBrowserProgram(machineId);
    try {
      return await program.request(
        "browser.streamDetach",
        { browserId, viewerId },
        STREAM_RPC_TIMEOUT_MS,
      );
    } catch (error: unknown) {
      throw translateRemoteError(error, machineId);
    }
  }

  /** Acknowledge rendering of `seq` for `(browserId, viewerId)` so the remote daemon may send the next frame. */
  public async streamAck(
    browserId: string,
    viewerId: string,
    seq: number,
  ): Promise<BrowserNodeStreamAckReply> {
    const tracked = this.#requireTrackedTab(browserId);
    const reply = await this.streamAckOnMachine(
      tracked.machineId,
      browserId,
      viewerId,
      seq,
    );
    return reply;
  }

  /** Acknowledge rendering of `seq` on a specific SSH machine. */
  public async streamAckOnMachine(
    machineId: string,
    browserId: string,
    viewerId: string,
    seq: number,
  ): Promise<BrowserNodeStreamAckReply> {
    const program = this.#requireBrowserProgram(machineId);
    try {
      return await program.request(
        "browser.streamAck",
        { browserId, viewerId, seq },
        STREAM_RPC_TIMEOUT_MS,
      );
    } catch (error: unknown) {
      throw translateRemoteError(error, machineId);
    }
  }

  /** Return tracked remote tabs (optionally filtered by workspace `scope`). */
  public listTrackedTabs(scope?: string): WorkspaceBrowserInfo[] {
    const result: WorkspaceBrowserInfo[] = [];
    for (const tab of this.#tabs.values()) {
      if (scope === undefined || tab.scope === scope) {
        result.push(toWorkspaceBrowserInfo(tab));
      }
    }
    return result;
  }

  /** Lookup the SSH machine currently owning `browserId`, if tracked here. */
  public machineIdOf(browserId: string): string | undefined {
    return this.#tabs.get(browserId)?.machineId;
  }

  /**
   * Wire all online browser-capable SSH machines into `TaskBrowsers`'s `BrowserNodeRegistry`:
   * - Automatically registers every connected SSH machine whose remote daemon advertises
   *   `REQUIRED_REMOTE_BROWSER_CAPABILITIES` as `ssh:<machineId>`.
   * - Automatically evicts the node (closing orphaned tabs with `node_disconnected`) when the
   *   SSH connection drops, upgrades, or is removed.
   */
  public attachToRegistry(target: {
    registerSshNode(client: SshBrowserRpcClient): () => void;
  }): () => void {
    return attachSshBrowserNodes(this.#hosts, target);
  }

  /** Release all watchers and cached state. Does not close remote browser tabs on the SSH machines. */
  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#offChange();
    for (const off of this.#watchers.values()) {
      off();
    }
    this.#watchers.clear();
    this.#probeCache.clear();
    this.#tabs.clear();
    this.#eventHandlers.clear();
  }

  /* ---------------------------------------------------------------- inside */

  #buildResolvedTarget(
    record: SshHostRecord,
    workspaceMachineId: string | undefined,
  ): ResolvedSshBrowserTarget {
    const view = this.#hosts.machineView(record);
    return {
      nodeId: sshBrowserNodeId(record.machineId),
      machineId: record.machineId,
      label: view.name,
      record,
      isWorkspaceDefault:
        workspaceMachineId !== undefined &&
        record.machineId === workspaceMachineId,
    };
  }

  #resolveForOpen(input: SshBrowserOpenInput): ResolvedSshBrowserTarget {
    if (input.machineId !== undefined) {
      const record = this.#hosts.byMachine(input.machineId);
      if (record === undefined) {
        throw new Refusal(
          "unknown_machine",
          `no SSH host is registered for machine ${input.machineId}`,
          { machineId: input.machineId },
        );
      }
      return this.#buildResolvedTarget(record, input.workspaceMachineId);
    }
    const resolved = this.resolveTarget({
      ...(input.node !== undefined ? { node: input.node } : {}),
      ...(input.workspaceMachineId !== undefined
        ? { workspaceMachineId: input.workspaceMachineId }
        : {}),
    });
    if (resolved === null) {
      throw new Refusal(
        "unknown_machine",
        input.node !== undefined
          ? `no SSH browser node matches "${input.node}"`
          : "workspace is not bound to an SSH machine",
      );
    }
    return resolved;
  }

  #requireTrackedTab(browserId: string): TrackedRemoteTab {
    const tracked = this.#tabs.get(browserId);
    if (tracked === undefined) {
      throw new Refusal(
        "unknown_browser",
        `browser tab ${browserId} is not tracked on any SSH node`,
        { browserId },
      );
    }
    return tracked;
  }

  #requireBrowserProgram(machineId: string): RemoteProgram {
    const record = this.#hosts.byMachine(machineId);
    if (record === undefined) {
      throw new Refusal(
        "unknown_machine",
        `no SSH host is registered for machine ${machineId}`,
        { machineId },
      );
    }
    const program = this.#hosts.program(machineId);
    if (program === null) {
      throw new Refusal(
        "machine_offline",
        "that SSH host is not connected, so its browser node cannot be reached",
        { machineId },
      );
    }
    if (!daemonSupportsBrowser(program.hello)) {
      throw new Refusal(
        "browser_unavailable",
        "the remote daemon on that SSH host does not support embedded browser RPCs; reconnect to upgrade it",
        { machineId },
      );
    }
    return program;
  }

  async #describeNode(
    record: SshHostRecord,
    options: SshBrowserListNodesOptions,
  ): Promise<BrowserNodeView> {
    const view = this.#hosts.machineView(record);
    const nodeId = sshBrowserNodeId(record.machineId);
    const isWorkspaceDefault =
      options.workspaceMachineId !== undefined &&
      record.machineId === options.workspaceMachineId;
    const program = this.#hosts.program(record.machineId);

    if (program === null) {
      const { platform, arch } = parsePlatformParts(view.platform);
      return {
        nodeId,
        kind: "ssh",
        label: view.name,
        machineId: record.machineId,
        platform,
        arch,
        status: "offline",
        isWorkspaceDefault,
        defaultMode: "managed",
        supportedModes: [],
        activeTabs: 0,
        capabilities: OFFLINE_CAPABILITIES,
      };
    }

    const platform = program.hello.platform;
    const arch = program.hello.arch;

    if (!daemonSupportsBrowser(program.hello)) {
      const diagnostics: readonly BrowserDiagnostic[] = [
        {
          code: "unsupported_platform",
          severity: "error",
          message:
            "Remote daemon does not advertise embedded browser capabilities; reconnect to update.",
        },
      ];
      return {
        nodeId,
        kind: "ssh",
        label: view.name,
        machineId: record.machineId,
        platform,
        arch,
        status: "unavailable",
        isWorkspaceDefault,
        defaultMode: "managed",
        supportedModes: [],
        activeTabs: 0,
        capabilities: OFFLINE_CAPABILITIES,
        diagnostics,
      };
    }

    const checkAttachPort = options.checkAttachPorts?.[record.machineId];
    const cached = this.#probeCache.get(record.machineId);
    const nowMs = this.#now();
    const cacheHit =
      options.refresh !== true &&
      cached !== undefined &&
      cached.sha256 === program.hello.sha256 &&
      cached.checkAttachPort === checkAttachPort &&
      nowMs - cached.fetchedAt < this.#probeCacheMs;

    let probeReply: BrowserNodeProbeReply | null = cacheHit
      ? cached.reply
      : null;

    if (probeReply === null) {
      try {
        probeReply = await this.probeNode(
          record.machineId,
          checkAttachPort !== undefined ? { checkAttachPort } : {},
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          nodeId,
          kind: "ssh",
          label: view.name,
          machineId: record.machineId,
          platform,
          arch,
          status: "unavailable",
          isWorkspaceDefault,
          defaultMode: "managed",
          supportedModes: [],
          activeTabs: 0,
          capabilities: OFFLINE_CAPABILITIES,
          diagnostics: [
            {
              code: "chromium_missing",
              severity: "error",
              message,
            },
          ],
        };
      }
    }

    return {
      nodeId,
      kind: "ssh",
      label: view.name,
      machineId: record.machineId,
      platform,
      arch,
      status: probeReply.available ? "ready" : "unavailable",
      isWorkspaceDefault,
      defaultMode: probeReply.defaultMode,
      supportedModes: probeReply.supportedModes,
      ...(probeReply.browserVersion !== undefined
        ? { browserVersion: probeReply.browserVersion }
        : {}),
      activeTabs: probeReply.activeTabs,
      capabilities: probeReply.capabilities,
      diagnostics: probeReply.diagnostics,
    };
  }

  #ensureWatched(machineId: string): void {
    if (this.#disposed || this.#watchers.has(machineId)) {
      return;
    }
    const off = this.#hosts.watch(machineId, (method, params) => {
      this.#handleNotification(machineId, method, params);
    });
    this.#watchers.set(machineId, off);
  }

  #handleNotification(
    machineId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const nodeId = sshBrowserNodeId(machineId);
    if (method === "browser.frame") {
      const event = parseFrameNotification(params);
      if (event === null) {
        this.#warn(
          `[ssh/browsers] dropped malformed or oversized browser.frame from ${machineId}`,
        );
        return;
      }
      this.#emit(event, machineId, nodeId);
      return;
    }
    if (method === "browser.state") {
      const event = parseStateNotification(params);
      if (event === null) {
        return;
      }
      const tracked = this.#tabs.get(event.state.browserId);
      if (tracked !== undefined && tracked.machineId === machineId) {
        tracked.state = event.state;
      }
      this.#emit(event, machineId, nodeId);
      return;
    }
    if (method === "browser.selectPopup") {
      const event = parseSelectPopupNotification(params);
      if (event === null) {
        return;
      }
      this.#emit(event, machineId, nodeId);
      return;
    }
    if (method === "browser.download") {
      const event = parseDownloadNotification(params);
      if (event === null) {
        return;
      }
      this.#emit(event, machineId, nodeId);
      return;
    }
    if (method === "browser.closed") {
      const event = parseClosedNotification(params);
      if (event === null) {
        return;
      }
      const tracked = this.#tabs.get(event.browserId);
      if (tracked !== undefined && tracked.machineId === machineId) {
        this.#tabs.delete(event.browserId);
      }
      this.#probeCache.delete(machineId);
      this.#emit(event, machineId, nodeId);
    }
  }

  #handleMachineOffline(machineId: string): void {
    const nodeId = sshBrowserNodeId(machineId);
    const affected: TrackedRemoteTab[] = [];
    for (const tab of this.#tabs.values()) {
      if (tab.machineId === machineId) {
        affected.push(tab);
      }
    }
    for (const tab of affected) {
      this.#tabs.delete(tab.browserId);
      this.#emit(
        {
          kind: "closed",
          browserId: tab.browserId,
          reason: "node_disconnected",
          message: "SSH browser node disconnected",
        },
        machineId,
        nodeId,
      );
    }
  }

  #emit(event: WorkspaceBrowserEvent, machineId: string, nodeId: string): void {
    for (const handler of this.#eventHandlers) {
      try {
        handler(event, { machineId, nodeId });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.#warn(
          `[ssh/browsers] event listener threw on ${event.kind}: ${message}`,
        );
      }
    }
  }
}

interface AttachedSshNodeEntry {
  readonly program: RemoteProgram;
  readonly label: string;
  readonly aliasSignature: string;
  readonly unregister: () => void;
}

function sshHostAliasesOf(record: SshHostRecord, viewName: string): string[] {
  const out: string[] = [];
  for (const candidate of [
    viewName,
    record.label,
    record.configHost ?? "",
    record.host,
  ]) {
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Bridge `SshHosts` connectivity lifecycle into `TaskBrowsers` (`BrowserNodeRegistry`).
 * Reconciles every existing SSH host immediately and keeps registrations synchronized on
 * connect, reconnect/upgrade, rename, and disconnect.
 */
export function attachSshBrowserNodes(
  hosts: SshBrowserHostsPort,
  target: {
    registerSshNode(client: SshBrowserRpcClient): () => void;
  },
): () => void {
  const attached = new Map<string, AttachedSshNodeEntry>();
  let disposed = false;

  const detachMachine = (machineId: string): void => {
    const existing = attached.get(machineId);
    if (existing === undefined) {
      return;
    }
    attached.delete(machineId);
    existing.unregister();
  };

  const reconcile = (machineId: string): void => {
    if (disposed) {
      return;
    }
    const record = hosts.byMachine(machineId);
    const program = hosts.program(machineId);
    if (
      record === undefined ||
      program === null ||
      !daemonSupportsBrowser(program.hello)
    ) {
      detachMachine(machineId);
      return;
    }

    const view = hosts.machineView(record);
    const label = view.name;
    const aliases = sshHostAliasesOf(record, label);
    const aliasSignature = aliases.join("\u0000");
    const existing = attached.get(machineId);
    if (
      existing !== undefined &&
      existing.program === program &&
      existing.label === label &&
      existing.aliasSignature === aliasSignature
    ) {
      return;
    }
    if (existing !== undefined) {
      detachMachine(machineId);
    }

    const rpcClient: SshBrowserRpcClient = {
      machineId,
      label,
      aliases,
      platform: program.hello.platform,
      arch: program.hello.arch,
      isOnline: (): boolean =>
        !disposed && hosts.program(machineId) === program,
      async request<M extends BrowserMethodName>(
        method: M,
        params: ParamsOf<M>,
        timeoutMs?: number,
      ): Promise<ReplyOf<M>> {
        if (disposed || hosts.program(machineId) !== program) {
          throw new Refusal(
            "browser_unavailable",
            `SSH browser node "${label}" is offline`,
            { machineId },
          );
        }
        try {
          const reply = await program.request(
            method,
            params,
            timeoutForBrowserMethod(method, params, timeoutMs),
          );
          return reply;
        } catch (error: unknown) {
          throw translateRemoteError(error, machineId);
        }
      },
      onNotification(handler): () => void {
        return hosts.watch(machineId, (method, params) => {
          if (disposed || hosts.program(machineId) !== program) {
            return;
          }
          if (isDaemonBrowserNotification(method)) {
            handler(method, params);
          }
        });
      },
    };

    const unregister = target.registerSshNode(rpcClient);
    attached.set(machineId, {
      program,
      label,
      aliasSignature,
      unregister,
    });
  };

  for (const record of hosts.list()) {
    reconcile(record.machineId);
  }
  const offChange = hosts.onChange((machineId) => {
    reconcile(machineId);
  });

  return (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    offChange();
    for (const machineId of attached.keys()) {
      detachMachine(machineId);
    }
  };
}
