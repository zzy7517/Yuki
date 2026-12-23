/**
 * Embedded browser contracts shared across client, host, and remote execution nodes.
 *
 * Covers Scenario A (workspace host / SSH headless Chromium) and Scenario B (remote Mac SSH node
 * and desktop client reverse-registered `/ws` node, supporting managed Chromium and loopback
 * `--remote-debugging-port` Chrome attach; third-party browsers such as Aside are excluded).
 *
 * Security invariants:
 * - Workspace browser operations always bind to `WorkspaceTarget` and never accept client paths.
 * - Default profile is the shared global named profile `"default"`, with explicit named profiles
 *   or ephemeral `"incognito"` contexts available on demand (never a raw `userDataDir` path).
 * - Screencast frames stay far below `REMOTE_MAX_FRAME_BYTES` (4 MiB) and use a strict single-frame
 *   ack window so browser frames never stall `session.record` or terminal output.
 */
import { base64EncodedLength } from "./runtime-inventory";

/** Default persistent named profile shared across workspaces unless overridden. */
export const BROWSER_DEFAULT_PROFILE = "default";

/** Maximum raw JPEG byte budget for a single screencast frame (256 KiB). */
export const BROWSER_MAX_FRAME_BYTES = 256 * 1024;

/** Maximum unacknowledged screencast frames allowed in flight per `(browserId, viewerId)` stream. */
export const BROWSER_MAX_IN_FLIGHT_FRAMES = 1;

/** Minimum and maximum CSS viewport dimensions accepted over the wire. */
export const BROWSER_MIN_VIEWPORT_DIMENSION = 64;
export const BROWSER_MAX_VIEWPORT_DIMENSION = 4096;
export const BROWSER_MAX_DPR = 4;

/** Default initial viewport when a caller omits `viewport` on `browserOpen`. */
export const BROWSER_DEFAULT_VIEWPORT = {
  width: 1280,
  height: 800,
  dpr: 1,
} as const satisfies BrowserViewport;

/** Maximum script length accepted by `evaluate` (64 KiB). */
export const BROWSER_MAX_EVALUATE_CHARS = 64 * 1024;

/** Maximum wait duration accepted by `wait` (30 seconds). */
export const BROWSER_MAX_WAIT_TIMEOUT_MS = 30_000;

/** Allowed URL schemes for browser navigation (`about:` is restricted to `about:blank`). */
export const BROWSER_ALLOWED_URL_SCHEMES = [
  "http:",
  "https:",
  "about:",
] as const;

/** Execution carrier of a browser node across host, SSH remote daemon, and desktop client. */
export type BrowserNodeKind = "host" | "ssh" | "client";

/** How a node connects to its browser process: managed Chromium or loopback Chrome attach. */
export type BrowserBackendMode = "managed" | "attach";

/** Reachability and readiness of a browser execution node. */
export type BrowserNodeStatus = "ready" | "unavailable" | "offline";

/** Structured environment diagnostic codes emitted by node probing (`browser.probe` / doctor). */
export type BrowserDiagnosticCode =
  | "chromium_missing"
  | "attach_unreachable"
  | "attach_non_loopback"
  | "missing_cjk_fonts"
  | "sandbox_restricted"
  | "missing_shared_libs"
  | "unsupported_platform";

export interface BrowserDiagnostic {
  code: BrowserDiagnosticCode;
  severity: "warning" | "error";
  message: string;
}

/** Capabilities advertised by one browser execution node. */
export interface BrowserNodeCapabilities {
  managed: boolean;
  attach: boolean;
  headless: boolean;
  /** Whether the node persists named profiles across restarts (default `"default"`). */
  persistentProfiles: boolean;
  /** Maximum concurrent tabs this node accepts before refusing or evicting. */
  maxTabs: number;
  /** Maximum raw JPEG bytes per screencast frame (`<= BROWSER_MAX_FRAME_BYTES`). */
  maxFrameBytes: number;
}

/** Public view of one browser execution node returned by `taskWorkspace.browserNodes`. */
export interface BrowserNodeView {
  nodeId: string;
  kind: BrowserNodeKind;
  /** Human-readable node label (machine name or desktop client label). */
  label: string;
  /** Associated Yuki machine id for `"host"` and `"ssh"` nodes; omitted for `"client"` nodes. */
  machineId?: string;
  platform: string;
  arch: string;
  status: BrowserNodeStatus;
  /** True when this node is the default execution node for the requested workspace binding. */
  isWorkspaceDefault: boolean;
  /** Default backend mode used when `browserOpen` omits `mode`. */
  defaultMode: BrowserBackendMode;
  supportedModes: BrowserBackendMode[];
  /** Detected browser display/version string; never carries raw host filesystem paths. */
  browserVersion?: string;
  activeTabs: number;
  capabilities: BrowserNodeCapabilities;
  diagnostics?: BrowserDiagnostic[];
}

/**
 * Browser storage/login-state isolation mode requested on `browserOpen`:
 * - `"named"`: persistent named profile (omitting `name` selects `"default"`).
 * - `"incognito"`: ephemeral isolated browser context discarded when the tab closes.
 */
export type BrowserProfileSpec =
  | {
      kind: "named";
      /** Profile identifier (never a filesystem path); omitted defaults to `"default"`. */
      name?: string;
    }
  | {
      kind: "incognito";
    };

/** Resolved profile descriptor reported on open tabs and state updates. */
export type BrowserProfileView =
  | { kind: "named"; name: string }
  | { kind: "incognito" };

/** Viewport dimensions in CSS pixels plus device pixel ratio. */
export interface BrowserViewport {
  width: number;
  height: number;
  dpr: number;
}

/**
 * Human-in-the-loop control state of a browser tab:
 * - `"idle"`: ready for either human or agent interaction.
 * - `"agent"`: actively driven by an Agent tool call.
 * - `"human"`: taken over by a human; agent mutations are blocked/deferred.
 * - `"secretTaint"`: sensitive login/2FA input; agent mutations and sensitive reads are hard-blocked.
 */
export type BrowserControlState = "idle" | "agent" | "human" | "secretTaint";

/** Actions accepted by `taskWorkspace.browserControl`. */
export type BrowserControlAction =
  | { kind: "takeover" }
  | { kind: "release" }
  | { kind: "secretTaint"; enabled: boolean };

/** Live state snapshot of one browser tab. */
export interface BrowserTabState {
  browserId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  control: BrowserControlState;
  /** True whenever `control === "secretTaint"`; kept explicit for direct UI and guard checks. */
  secretTaint: boolean;
  consoleErrorCount: number;
  viewport: BrowserViewport;
  /** Number of clients currently attached to this tab's screencast stream. */
  viewerCount: number;
  /** Optional active agent display label when `control === "agent"`. */
  activeAgentLabel?: string;
  updatedAt: number;
}

/** One browser tab bound to a workspace scope, as `taskWorkspace.browserList` returns it. */
export interface WorkspaceBrowserInfo {
  browserId: string;
  nodeId: string;
  nodeKind: BrowserNodeKind;
  nodeLabel: string;
  /** Associated Yuki machine id for `"host"` and `"ssh"` nodes; omitted for `"client"` nodes. */
  machineId?: string;
  mode: BrowserBackendMode;
  profile: BrowserProfileView;
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  control: BrowserControlState;
  secretTaint: boolean;
  consoleErrorCount: number;
  viewport: BrowserViewport;
  viewerCount: number;
  startedAt: number;
  updatedAt: number;
}

/** Navigation actions accepted by `taskWorkspace.browserNavigate`. */
export type BrowserNavigateAction =
  | { kind: "url"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload"; ignoreCache?: boolean }
  | { kind: "stop" };

/** Keyboard modifier flags carried on pointer and key inputs. */
export interface BrowserInputModifiers {
  alt?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export type BrowserMouseButton =
  | "none"
  | "left"
  | "middle"
  | "right"
  | "back"
  | "forward";

export type BrowserClipboardAction = "copy" | "cut" | "paste" | "selectAll";

/** Human input events accepted by `taskWorkspace.browserInput`. */
export type BrowserInputEvent =
  | {
      kind: "mouse";
      action: "move" | "down" | "up";
      /** CSS pixel coordinates inside the current viewport. */
      x: number;
      y: number;
      button?: BrowserMouseButton;
      clickCount?: number;
      modifiers?: BrowserInputModifiers;
    }
  | {
      kind: "wheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      modifiers?: BrowserInputModifiers;
    }
  | {
      kind: "key";
      action: "down" | "up";
      key: string;
      code?: string;
      text?: string;
      repeat?: boolean;
      modifiers?: BrowserInputModifiers;
    }
  | {
      kind: "insertText";
      /** Committed IME text or literal UTF-8 text to insert at the focused element. */
      text: string;
    }
  | {
      kind: "clipboard";
      action: BrowserClipboardAction;
      /** Clipboard text supplied by the client when `action === "paste"`. */
      text?: string;
    }
  | {
      kind: "dialogResponse";
      dialogId: string;
      accept: boolean;
      promptText?: string;
    }
  | {
      kind: "selectPopupResponse";
      popupId: string;
      /** Selected option indices, or `null` to dismiss without changing selection. */
      selectedIndices: number[] | null;
    };

/** CSS cursor hint attached to screencast frames. */
export type BrowserCursorKind =
  | "default"
  | "pointer"
  | "text"
  | "crosshair"
  | "move"
  | "not-allowed"
  | "wait"
  | "progress"
  | "grab"
  | "grabbing"
  | "ew-resize"
  | "ns-resize"
  | "nesw-resize"
  | "nwse-resize"
  | "zoom-in"
  | "zoom-out";

export type BrowserDialogType = "alert" | "confirm" | "prompt" | "beforeunload";

export interface BrowserSelectOption {
  index: number;
  label: string;
  disabled?: boolean;
  selected?: boolean;
  groupLabel?: string;
}

export type BrowserCloseReason =
  | "user_closed"
  | "agent_closed"
  | "idle_timeout"
  | "evicted_lru"
  | "node_disconnected"
  | "process_exited"
  | "workspace_closed"
  | "error";

/** A `frame` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserFrameEvent {
  kind: "frame";
  browserId: string;
  /** Monotonic sequence number acknowledged via `taskWorkspace.browserFrameAck`. */
  seq: number;
  /** Base64-encoded JPEG bytes; decoded size MUST NOT exceed `BROWSER_MAX_FRAME_BYTES`. */
  jpegBase64: string;
  width: number;
  height: number;
  cursor?: BrowserCursorKind;
  timestamp: number;
}

/** A `state` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserStateEvent {
  kind: "state";
  state: BrowserTabState;
}

/** A `dialog` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserDialogEvent {
  kind: "dialog";
  browserId: string;
  dialogId: string;
  dialogType: BrowserDialogType;
  message: string;
  defaultPrompt?: string;
  url?: string;
  /** True when the engine already auto-handled the dialog to avoid blocking an agent turn. */
  autoHandled?: boolean;
}

/** A `selectPopup` event of `taskWorkspace.browsers.<browserId>` for custom `<select>` overlays. */
export interface WorkspaceBrowserSelectPopupEvent {
  kind: "selectPopup";
  browserId: string;
  popupId: string;
  bounds: { x: number; y: number; width: number; height: number };
  multiple: boolean;
  options: BrowserSelectOption[];
}

/** A `closed` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserClosedEvent {
  kind: "closed";
  browserId: string;
  reason: BrowserCloseReason;
  message?: string;
}

/** Discriminated union of every event pushed on `taskWorkspace.browsers.<browserId>`. */
export type WorkspaceBrowserEvent =
  | WorkspaceBrowserFrameEvent
  | WorkspaceBrowserStateEvent
  | WorkspaceBrowserDialogEvent
  | WorkspaceBrowserSelectPopupEvent
  | WorkspaceBrowserClosedEvent;

export type WorkspaceBrowserEventKind = WorkspaceBrowserEvent["kind"];

/** Mapping from event name to payload on `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserEventPayloads {
  frame: WorkspaceBrowserFrameEvent;
  state: WorkspaceBrowserStateEvent;
  dialog: WorkspaceBrowserDialogEvent;
  selectPopup: WorkspaceBrowserSelectPopupEvent;
  closed: WorkspaceBrowserClosedEvent;
}

/** Result of `taskWorkspace.browserNodes`. */
export interface TaskWorkspaceBrowserNodesResult {
  nodes: BrowserNodeView[];
  defaultNodeId: string | null;
}

/** Result of `taskWorkspace.browserList`. */
export interface TaskWorkspaceBrowserListResult {
  browsers: WorkspaceBrowserInfo[];
}

/** Result of `taskWorkspace.browserOpen`. */
export interface TaskWorkspaceBrowserOpenResult {
  browser: WorkspaceBrowserInfo;
}

/** Result of `taskWorkspace.browserAttach`. */
export interface TaskWorkspaceBrowserAttachResult {
  browser: WorkspaceBrowserInfo;
  /** Highest frame sequence already emitted before attach; client acks frames `> lastSeq`. */
  lastSeq: number;
  maxFrameBytes: number;
  maxInFlight: number;
}

/** Result of `taskWorkspace.browserInput`. */
export interface TaskWorkspaceBrowserInputResult {
  ok: boolean;
  /** Copied text returned when `event.kind === "clipboard"` and `action` is `"copy"` or `"cut"`. */
  clipboardText?: string;
}

/** Structured side-effect summary piggybacked on mutating/navigating browser commands. */
export interface BrowserActionEffects {
  urlChanged: boolean;
  url: string;
  title: string;
  /** Up to 5 newly observed console errors produced during this action. */
  newConsoleErrors: string[];
  loadError?: string;
  dialogsHandled: {
    dialogType: BrowserDialogType;
    message: string;
    accepted: boolean;
  }[];
  openedTabIds: string[];
}

export type BrowserConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export interface BrowserConsoleEntry {
  level: BrowserConsoleLevel;
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
}

export interface BrowserNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  /** Sensitive headers (`authorization`, `cookie`, `set-cookie`, `proxy-authorization`) are stripped. */
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  failed?: boolean;
  errorText?: string;
  timestamp: number;
  durationMs?: number;
  responseBody?: string;
  responseBodyTruncated?: boolean;
}

/** Unified command union sent by host to execution nodes (SSH remote daemon or reverse client node). */
export type BrowserCommand =
  | {
      kind: "navigate";
      url: string;
      timeoutMs?: number;
    }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload"; ignoreCache?: boolean }
  | { kind: "stop" }
  | {
      kind: "snapshot";
      interactive?: boolean;
      delta?: boolean;
      selector?: string;
      maxChars?: number;
      maxRefs?: number;
    }
  | {
      kind: "screenshot";
      fullPage?: boolean;
      format?: "png" | "jpeg";
      quality?: number;
    }
  | {
      kind: "console";
      limit?: number;
      level?: BrowserConsoleLevel;
    }
  | {
      kind: "network";
      limit?: number;
      includeBody?: boolean;
    }
  | {
      kind: "click";
      ref?: string;
      x?: number;
      y?: number;
      button?: BrowserMouseButton;
      clickCount?: number;
    }
  | {
      kind: "fill";
      ref: string;
      value: string;
    }
  | {
      kind: "type";
      ref?: string;
      text: string;
      submit?: boolean;
    }
  | {
      kind: "press";
      key: string;
      modifiers?: BrowserInputModifiers;
    }
  | {
      kind: "select";
      ref: string;
      values: string[];
    }
  | {
      kind: "scroll";
      deltaX?: number;
      deltaY?: number;
      ref?: string;
    }
  | {
      kind: "upload";
      ref: string;
      /** Paths validated by host/engine against the workspace root (`realpath` containment). */
      paths: string[];
    }
  | {
      kind: "wait";
      text?: string;
      url?: string;
      networkIdle?: boolean;
      selector?: string;
      /** Clamped to `<= BROWSER_MAX_WAIT_TIMEOUT_MS` (30s). */
      timeoutMs?: number;
    }
  | {
      kind: "evaluate";
      /** Script expression (`<= BROWSER_MAX_EVALUATE_CHARS`); hard-rejected during `secretTaint`. */
      expression: string;
    }
  | {
      kind: "input";
      event: BrowserInputEvent;
    }
  | {
      kind: "control";
      action: BrowserControlAction;
    }
  | {
      kind: "setViewport";
      viewport: BrowserViewport;
    };

export interface BrowserActionCommandResult {
  kind: "action";
  state: BrowserTabState;
  effects: BrowserActionEffects;
  clipboardText?: string;
}

export interface BrowserSnapshotResult {
  kind: "snapshot";
  /** Compact YAML ARIA tree annotated with `@eN` refs. */
  tree: string;
  refCount: number;
  truncated: boolean;
  delta: boolean;
  url: string;
  title: string;
}

export interface BrowserScreenshotResult {
  kind: "screenshot";
  mime: "image/png" | "image/jpeg";
  width: number;
  height: number;
  dataBase64: string;
}

export interface BrowserConsoleResult {
  kind: "console";
  entries: BrowserConsoleEntry[];
  droppedCount: number;
}

export interface BrowserNetworkResult {
  kind: "network";
  entries: BrowserNetworkEntry[];
  droppedCount: number;
}

export interface BrowserEvaluateResult {
  kind: "evaluate";
  value: unknown;
}

export interface BrowserWaitResult {
  kind: "wait";
  matched: boolean;
  state: BrowserTabState;
  effects: BrowserActionEffects;
}

export type BrowserCommandResult =
  | BrowserActionCommandResult
  | BrowserSnapshotResult
  | BrowserScreenshotResult
  | BrowserConsoleResult
  | BrowserNetworkResult
  | BrowserEvaluateResult
  | BrowserWaitResult;

/** Stable machine-readable error codes shared across host, remote daemon, and client browser nodes. */
export type BrowserErrorCode =
  | "unknown_browser"
  | "browser_unavailable"
  | "browser_policy_denied"
  | "browser_control_conflict"
  | "browser_limit_reached"
  | "browser_timeout"
  | "bad_request"
  | "runtime_error";

export interface BrowserProtocolError {
  code: BrowserErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/* ------------------------------------------------ browserHost (Scenario B reverse registration) */

/** Probe reply returned by a reverse-registered desktop client node (`browserHost`). */
export interface BrowserHostProbeResult {
  kind: "probe";
  available: boolean;
  defaultMode: BrowserBackendMode;
  supportedModes: BrowserBackendMode[];
  browserVersion?: string;
  capabilities: BrowserNodeCapabilities;
  activeTabs: number;
  diagnostics: BrowserDiagnostic[];
}

export interface BrowserHostOpenResult {
  kind: "open";
  browserId: string;
  mode: BrowserBackendMode;
  profile: BrowserProfileView;
  state: BrowserTabState;
  startedAt: number;
}

export interface BrowserHostCloseResult {
  kind: "close";
  closed: boolean;
}

export interface BrowserHostStreamAttachResult {
  kind: "streamAttach";
  state: BrowserTabState;
  lastSeq: number;
  maxFrameBytes: number;
  ackWindow: number;
}

export interface BrowserHostStreamDetachResult {
  kind: "streamDetach";
  detached: boolean;
}

export interface BrowserHostStreamAckResult {
  kind: "streamAck";
  ok: boolean;
}

export type BrowserHostCommandResult =
  | BrowserHostProbeResult
  | BrowserHostOpenResult
  | BrowserHostCloseResult
  | BrowserCommandResult
  | BrowserHostStreamAttachResult
  | BrowserHostStreamDetachResult
  | BrowserHostStreamAckResult;

/** Reverse command payload pushed from host to client on `browserHost.commands.<nodeId>`. */
export type BrowserHostCommand =
  | {
      kind: "probe";
      /** Optional loopback port to probe for `--remote-debugging-port` Chrome attach. */
      checkAttachPort?: number;
    }
  | {
      kind: "open";
      scope: string;
      url?: string;
      mode?: BrowserBackendMode;
      /** Loopback port (`127.0.0.1` only) when `mode === "attach"`. */
      attachPort?: number;
      profile?: BrowserProfileSpec;
      viewport?: BrowserViewport;
    }
  | {
      kind: "close";
      browserId: string;
      reason?: BrowserCloseReason;
    }
  | {
      kind: "command";
      browserId: string;
      actor: "human" | "agent";
      command: BrowserCommand;
    }
  | {
      kind: "streamAttach";
      browserId: string;
      viewerId: string;
      viewport: BrowserViewport;
      quality?: number;
      maxFrameBytes?: number;
    }
  | {
      kind: "streamDetach";
      browserId: string;
      viewerId: string;
    }
  | {
      kind: "streamAck";
      browserId: string;
      viewerId: string;
      seq: number;
    };

/** Event emitted by host on `browserHost.commands.<nodeId>` for a reverse-registered client node. */
export interface BrowserHostCommandEvent {
  nodeId: string;
  commandId: string;
  command: BrowserHostCommand;
  issuedAt: number;
}

/** Arguments for the `browserHost` wire target (desktop client Scenario B reverse node). */
export interface BrowserHostArgs {
  register: {
    /** Optional client-chosen stable node id; omitted lets the host issue one. */
    nodeId?: string;
    label: string;
    platform: string;
    arch: string;
    defaultMode: BrowserBackendMode;
    supportedModes: BrowserBackendMode[];
    browserVersion?: string;
    capabilities: BrowserNodeCapabilities;
    diagnostics?: BrowserDiagnostic[];
  };
  unregister: {
    nodeId: string;
    reason?: string;
  };
  /**
   * Client -> host reply to a reverse command (`kind: "result"`) or asynchronous tab push
   * (`kind: "event"`, carrying ack-gated frames, state updates, dialogs, select popups, or close).
   */
  reply:
    | {
        kind: "result";
        nodeId: string;
        commandId: string;
        ok: true;
        result: BrowserHostCommandResult;
      }
    | {
        kind: "result";
        nodeId: string;
        commandId: string;
        ok: false;
        error: BrowserProtocolError;
      }
    | {
        kind: "event";
        nodeId: string;
        /** Viewer id when `event.kind === "frame"` so host routes per-viewer ack flow control. */
        viewerId?: string;
        event: WorkspaceBrowserEvent;
      };
}

/** Answers for the `browserHost` wire target. */
export interface BrowserHostResults {
  register: {
    nodeId: string;
    commandTarget: `browserHost.commands.${string}`;
    maxFrameBytes: number;
    maxInFlight: number;
  };
  unregister: {
    unregistered: boolean;
  };
  reply: {
    accepted: boolean;
  };
}

/* ------------------------------------------------------------------ helpers */

/** Build the wire event target for one workspace browser tab. */
export function browserEventTarget(
  browserId: string,
): `taskWorkspace.browsers.${string}` {
  return `taskWorkspace.browsers.${browserId}`;
}

/** Build the wire event target for reverse commands addressed to a client browser node. */
export function browserHostCommandTarget(
  nodeId: string,
): `browserHost.commands.${string}` {
  return `browserHost.commands.${nodeId}`;
}

/** Resolve an optional profile spec to its canonical profile view (`"default"` when omitted). */
export function resolveBrowserProfile(
  spec: BrowserProfileSpec | undefined,
): BrowserProfileView {
  if (spec === undefined) {
    return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
  }
  if (spec.kind === "incognito") {
    return { kind: "incognito" };
  }
  const trimmed = spec.name?.trim() ?? "";
  return {
    kind: "named",
    name: trimmed.length > 0 ? trimmed : BROWSER_DEFAULT_PROFILE,
  };
}

/** Validate viewport geometry before applying device metrics or opening a screencast stream. */
export function fitsBrowserViewport(viewport: BrowserViewport): boolean {
  const { width, height, dpr } = viewport;
  return (
    Number.isInteger(width) &&
    width >= BROWSER_MIN_VIEWPORT_DIMENSION &&
    width <= BROWSER_MAX_VIEWPORT_DIMENSION &&
    Number.isInteger(height) &&
    height >= BROWSER_MIN_VIEWPORT_DIMENSION &&
    height <= BROWSER_MAX_VIEWPORT_DIMENSION &&
    Number.isFinite(dpr) &&
    dpr > 0 &&
    dpr <= BROWSER_MAX_DPR
  );
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;

/** Verify a base64-encoded JPEG screencast frame fits within the configured raw byte budget. */
export function fitsBrowserFrameData(
  jpegBase64: string,
  maxBytes: number = BROWSER_MAX_FRAME_BYTES,
): boolean {
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes <= 0 ||
    jpegBase64.length === 0 ||
    jpegBase64.length % 4 !== 0 ||
    jpegBase64.length > base64EncodedLength(maxBytes) ||
    !jpegBase64.startsWith("/9j/") ||
    !BASE64_RE.test(jpegBase64)
  ) {
    return false;
  }
  let padding = 0;
  if (jpegBase64.endsWith("==")) {
    padding = 2;
  } else if (jpegBase64.endsWith("=")) {
    padding = 1;
  }
  const decodedBytes = (jpegBase64.length / 4) * 3 - padding;
  return decodedBytes > 0 && decodedBytes <= maxBytes;
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code !== undefined && (code <= 31 || code === 127)) {
      return true;
    }
  }
  return false;
}

/** Enforce the EMBRACE navigation URL allowlist (`http://`, `https://`, or exact `about:blank`). */
export function isAllowedBrowserUrl(rawUrl: string): boolean {
  if (rawUrl.length === 0 || hasControlChar(rawUrl)) {
    return false;
  }
  if (rawUrl === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
