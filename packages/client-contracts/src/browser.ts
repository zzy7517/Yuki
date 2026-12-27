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
 *   (validated non-path tokens) or ephemeral `"incognito"` contexts available on demand.
 * - Screencast frames stay far below `REMOTE_MAX_FRAME_BYTES` (4 MiB) and use a strict single-frame
 *   ack window (`BROWSER_STREAM_ACK_WINDOW = 1`) so browser frames never stall `session.record`.
 */
import type { AttachmentView } from "./attachments";
import { base64EncodedLength } from "./runtime-inventory";

/** Default persistent named profile shared across workspaces unless overridden. */
export const BROWSER_DEFAULT_PROFILE = "default";

/** Maximum raw JPEG byte budget for a single screencast frame (256 KiB). */
export const BROWSER_MAX_FRAME_BYTES = 256 * 1024;

/** Maximum raw byte budget for one chunked download transfer over wire/SSH (256 KiB). */
export const BROWSER_DOWNLOAD_CHUNK_BYTES = 256 * 1024;

/** Maximum unacknowledged screencast frames allowed in flight per `(browserId, viewerId)` stream. */
export const BROWSER_STREAM_ACK_WINDOW = 1;

/** Minimum raw byte length for a valid JPEG frame (rejects truncated 3-byte magic-only payloads). */
const BROWSER_MIN_JPEG_BYTES = 16;

/** Viewport geometry bounds enforced over the wire to prevent oversized framebuffers. */
export const BROWSER_MIN_VIEWPORT_DIMENSION = 64;
export const BROWSER_MAX_VIEWPORT_DIMENSION = 4096;
export const BROWSER_MIN_DPR = 0.25;
export const BROWSER_MAX_DPR = 4;
/** Maximum physical pixel count (`width * dpr * height * dpr`), matching workspace image cap. */
export const BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS = 16 * 1024 * 1024;

/** Default initial viewport when a caller omits `viewport` on `browserOpen`. */
export const BROWSER_DEFAULT_VIEWPORT = {
  width: 1280,
  height: 800,
  dpr: 1,
} as const satisfies BrowserViewport;

/** Maximum navigation URL length accepted over the wire. */
export const BROWSER_MAX_URL_LENGTH = 8192;

/** Maximum script length accepted by `evaluate` (64 KiB). */
export const BROWSER_MAX_EVALUATE_CHARS = 64 * 1024;

/** Maximum wait duration accepted by `wait` (30 seconds). */
export const BROWSER_MAX_WAIT_TIMEOUT_MS = 30_000;

/** Canonical `WireEvent.name` values emitted on `taskWorkspace.browsers.<browserId>`. */
export const WORKSPACE_BROWSER_EVENT_NAMES = [
  "frame",
  "state",
  "dialog",
  "selectPopup",
  "download",
  "closed",
] as const;

/** Canonical `WireEvent.name` emitted on `browserHost.commands.<nodeId>`. */
export const BROWSER_HOST_COMMAND_EVENT_NAME = "command" as const;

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
  readonly code: BrowserDiagnosticCode;
  readonly severity: "warning" | "error";
  readonly message: string;
}

/** Capabilities advertised by one browser execution node. */
export interface BrowserNodeCapabilities {
  readonly managed: boolean;
  readonly attach: boolean;
  readonly headless: boolean;
  /** Whether the node persists named profiles across restarts (default `"default"`). */
  readonly persistentProfiles: boolean;
  /** Maximum concurrent tabs this node accepts before refusing or evicting. */
  readonly maxTabs: number;
  /** Maximum raw JPEG bytes per screencast frame (`<= BROWSER_MAX_FRAME_BYTES`). */
  readonly maxFrameBytes: number;
}

/** Public view of one browser execution node returned by `taskWorkspace.browserNodes`. */
export interface BrowserNodeView {
  readonly nodeId: string;
  readonly kind: BrowserNodeKind;
  /** Human-readable node label (machine name or desktop client label). */
  readonly label: string;
  /** Associated Yuki machine id for `"host"` and `"ssh"` nodes; omitted for `"client"` nodes. */
  readonly machineId?: string;
  readonly platform: string;
  readonly arch: string;
  readonly status: BrowserNodeStatus;
  /** True when this node is the default execution node for the requested workspace binding. */
  readonly isWorkspaceDefault: boolean;
  /** Default backend mode used when `browserOpen` omits `mode`. */
  readonly defaultMode: BrowserBackendMode;
  readonly supportedModes: readonly BrowserBackendMode[];
  /** Detected browser display/version string; never carries raw host filesystem paths. */
  readonly browserVersion?: string;
  readonly activeTabs: number;
  readonly capabilities: BrowserNodeCapabilities;
  readonly diagnostics?: readonly BrowserDiagnostic[];
}

/**
 * Browser storage/login-state isolation mode requested on `browserOpen`:
 * - `"named"`: persistent named profile (omitting `name` selects `"default"`; explicit names
 *   must satisfy `isValidBrowserProfileName` and are never filesystem paths).
 * - `"incognito"`: ephemeral isolated browser context discarded when the tab closes.
 */
export type BrowserProfileSpec =
  | {
      readonly kind: "named";
      /** Profile token (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`); omitted defaults to `"default"`. */
      readonly name?: string;
    }
  | {
      readonly kind: "incognito";
    };

/** Resolved profile descriptor reported on open tabs and state updates. */
export type BrowserProfileView =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "incognito" };

/** Viewport dimensions in CSS pixels plus device pixel ratio. */
export interface BrowserViewport {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

/**
 * Human-in-the-loop control state of a browser tab:
 * - `"idle"`: ready for either human or agent interaction.
 * - `"agent"`: actively driven by an Agent tool call.
 * - `"human"`: taken over by a human; agent mutations are blocked/deferred.
 * - `"secretTaint"`: sensitive login/2FA input; agent mutations and sensitive reads are hard-blocked.
 */
export type BrowserControlState = "idle" | "agent" | "human" | "secretTaint";

/**
 * Coupled control/secretTaint snapshot making illegal combinations (such as
 * `{ control: "idle", secretTaint: true }` or `{ control: "secretTaint", secretTaint: false }`)
 * unrepresentable at compile time.
 */
export type BrowserControlSnapshot =
  | {
      readonly control: "idle" | "human";
      readonly secretTaint: false;
      readonly activeAgentLabel?: never;
    }
  | {
      readonly control: "agent";
      readonly secretTaint: false;
      /** Optional active agent display label while `control === "agent"`. */
      readonly activeAgentLabel?: string;
    }
  | {
      readonly control: "secretTaint";
      readonly secretTaint: true;
      readonly activeAgentLabel?: never;
    };

/** Actions accepted by `taskWorkspace.browserControl`. */
export type BrowserControlAction =
  | { readonly kind: "takeover" }
  | { readonly kind: "release" }
  | { readonly kind: "secretTaint"; readonly enabled: boolean };

/** Live state snapshot of one browser tab. */
export type BrowserTabState = BrowserControlSnapshot & {
  readonly browserId: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly consoleErrorCount: number;
  readonly viewport: BrowserViewport;
  /** Number of clients currently attached to this tab's screencast stream. */
  readonly viewerCount: number;
  readonly updatedAt: number;
};

/** One browser tab bound to a workspace scope, as `taskWorkspace.browserList` returns it. */
export type WorkspaceBrowserInfo = BrowserTabState & {
  readonly nodeId: string;
  readonly nodeKind: BrowserNodeKind;
  readonly nodeLabel: string;
  /** Associated Yuki machine id for `"host"` and `"ssh"` nodes; omitted for `"client"` nodes. */
  readonly machineId?: string;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly open: boolean;
  readonly startedAt: number;
};

/** Navigation actions accepted by `taskWorkspace.browserNavigate`. */
export type BrowserNavigateAction =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "back" }
  | { readonly kind: "forward" }
  | { readonly kind: "reload"; readonly ignoreCache?: boolean }
  | { readonly kind: "stop" };

/** Keyboard modifier flags carried on pointer and key inputs. */
export interface BrowserInputModifiers {
  readonly alt?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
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
      readonly kind: "mouse";
      readonly action: "move" | "down" | "up";
      /** CSS pixel coordinates inside the current viewport. */
      readonly x: number;
      readonly y: number;
      readonly button?: BrowserMouseButton;
      readonly clickCount?: number;
      readonly modifiers?: BrowserInputModifiers;
    }
  | {
      readonly kind: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers?: BrowserInputModifiers;
    }
  | {
      readonly kind: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code?: string;
      readonly text?: string;
      readonly repeat?: boolean;
      readonly modifiers?: BrowserInputModifiers;
    }
  | {
      readonly kind: "insertText";
      /** Committed IME text or literal UTF-8 text to insert at the focused element. */
      readonly text: string;
    }
  | {
      readonly kind: "clipboard";
      readonly action: BrowserClipboardAction;
      /** Clipboard text supplied by the client when `action === "paste"`. */
      readonly text?: string;
    }
  | {
      readonly kind: "dialogResponse";
      readonly dialogId: string;
      readonly accept: boolean;
      readonly promptText?: string;
    }
  | {
      readonly kind: "selectPopupResponse";
      readonly popupId: string;
      /** Selected option indices, or `null` to dismiss without changing selection. */
      readonly selectedIndices: readonly number[] | null;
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
  readonly index: number;
  readonly label: string;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly groupLabel?: string;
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
  readonly kind: "frame";
  readonly browserId: string;
  /** Target viewer id so multiple clients watching one tab isolate viewports and ack sequences. */
  readonly viewerId: string;
  /** Monotonic sequence number acknowledged via `taskWorkspace.browserFrameAck`. */
  readonly seq: number;
  /** Base64-encoded JPEG bytes; decoded size MUST NOT exceed `BROWSER_MAX_FRAME_BYTES`. */
  readonly jpegBase64: string;
  readonly width: number;
  readonly height: number;
  readonly cursor?: BrowserCursorKind;
  readonly timestamp: number;
}

/** A `state` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserStateEvent {
  readonly kind: "state";
  readonly state: BrowserTabState;
}

/** A `dialog` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserDialogEvent {
  readonly kind: "dialog";
  readonly browserId: string;
  readonly dialogId: string;
  readonly dialogType: BrowserDialogType;
  readonly message: string;
  readonly defaultPrompt?: string;
  readonly url?: string;
  /** True when the engine already auto-handled the dialog to avoid blocking an agent turn. */
  readonly autoHandled?: boolean;
}

/** A `selectPopup` event of `taskWorkspace.browsers.<browserId>` for custom `<select>` overlays. */
export interface WorkspaceBrowserSelectPopupEvent {
  readonly kind: "selectPopup";
  readonly browserId: string;
  readonly popupId: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly multiple: boolean;
  readonly options: readonly BrowserSelectOption[];
}

export type BrowserDownloadState =
  | "started"
  | "completed"
  | "canceled"
  | "failed";

/**
 * A `download` event of `taskWorkspace.browsers.<browserId>` reporting isolated node downloads
 * relayed into Yuki's attachment store for explicit user saving (never auto-executed).
 */
export interface WorkspaceBrowserDownloadEvent {
  readonly kind: "download";
  readonly browserId: string;
  readonly downloadId: string;
  readonly filename: string;
  readonly url?: string;
  readonly state: BrowserDownloadState;
  readonly receivedBytes?: number;
  readonly totalBytes?: number;
  /** Host-staged attachment ready for download via Yuki's attachment/file-saver pipeline. */
  readonly attachment?: AttachmentView;
  readonly message?: string;
}

/** A `closed` event of `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserClosedEvent {
  readonly kind: "closed";
  readonly browserId: string;
  readonly reason: BrowserCloseReason;
  readonly message?: string;
}

/** Discriminated union of every event pushed on `taskWorkspace.browsers.<browserId>`. */
export type WorkspaceBrowserEvent =
  | WorkspaceBrowserFrameEvent
  | WorkspaceBrowserStateEvent
  | WorkspaceBrowserDialogEvent
  | WorkspaceBrowserSelectPopupEvent
  | WorkspaceBrowserDownloadEvent
  | WorkspaceBrowserClosedEvent;

export type WorkspaceBrowserEventKind = WorkspaceBrowserEvent["kind"];

/** Mapping from `WireEvent.name` to `WireEvent.data` on `taskWorkspace.browsers.<browserId>`. */
export interface WorkspaceBrowserEventPayloads {
  readonly frame: WorkspaceBrowserFrameEvent;
  readonly state: WorkspaceBrowserStateEvent;
  readonly dialog: WorkspaceBrowserDialogEvent;
  readonly selectPopup: WorkspaceBrowserSelectPopupEvent;
  readonly download: WorkspaceBrowserDownloadEvent;
  readonly closed: WorkspaceBrowserClosedEvent;
}

/** Result of `taskWorkspace.browserNodes`. */
export interface TaskWorkspaceBrowserNodesResult {
  readonly nodes: readonly BrowserNodeView[];
  readonly defaultNodeId: string | null;
}

/** Result of `taskWorkspace.browserList`. */
export interface TaskWorkspaceBrowserListResult {
  readonly browsers: readonly WorkspaceBrowserInfo[];
}

/** Result of `taskWorkspace.browserOpen`. */
export interface TaskWorkspaceBrowserOpenResult {
  readonly browser: WorkspaceBrowserInfo;
}

/** Result of `taskWorkspace.browserAttach`. */
export interface TaskWorkspaceBrowserAttachResult {
  readonly browser: WorkspaceBrowserInfo;
  /** Highest frame sequence already emitted before attach; client acks frames `> lastSeq`. */
  readonly lastSeq: number;
  readonly maxFrameBytes: number;
  readonly ackWindow: number;
}

/** Result of `taskWorkspace.browserInput`. */
export interface TaskWorkspaceBrowserInputResult {
  readonly ok: boolean;
  /** Copied text returned when `event.kind === "clipboard"` and `action` is `"copy"` or `"cut"`. */
  readonly clipboardText?: string;
}

/* ------------------------------------------- shared node execution protocol */

/** Structured side-effect summary piggybacked on mutating/navigating browser commands. */
export interface BrowserActionEffects {
  readonly urlChanged: boolean;
  readonly url: string;
  readonly title: string;
  /** Up to 5 newly observed console errors produced during this action. */
  readonly newConsoleErrors: readonly string[];
  readonly loadError?: string;
  readonly dialogsHandled: readonly {
    readonly dialogType: BrowserDialogType;
    readonly message: string;
    readonly accepted: boolean;
  }[];
  readonly openedTabIds: readonly string[];
}

export type BrowserConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export interface BrowserConsoleEntry {
  readonly level: BrowserConsoleLevel;
  readonly text: string;
  readonly timestamp: number;
  readonly url?: string;
  readonly lineNumber?: number;
}

export interface BrowserNetworkEntry {
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  readonly resourceType?: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly mimeType?: string;
  /** Sensitive headers (`authorization`, `cookie`, `set-cookie`, `proxy-authorization`) are stripped. */
  readonly requestHeaders?: Readonly<Record<string, string>>;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly failed?: boolean;
  readonly errorText?: string;
  readonly timestamp: number;
  readonly durationMs?: number;
  readonly responseBody?: string;
  readonly responseBodyTruncated?: boolean;
}

/** Unified command union sent by host to execution nodes (SSH remote daemon or reverse client node). */
export type BrowserCommand =
  | {
      readonly kind: "navigate";
      readonly url: string;
      readonly timeoutMs?: number;
    }
  | { readonly kind: "back" }
  | { readonly kind: "forward" }
  | { readonly kind: "reload"; readonly ignoreCache?: boolean }
  | { readonly kind: "stop" }
  | {
      readonly kind: "snapshot";
      readonly interactive?: boolean;
      readonly delta?: boolean;
      readonly selector?: string;
      readonly maxChars?: number;
      readonly maxRefs?: number;
    }
  | {
      readonly kind: "screenshot";
      readonly fullPage?: boolean;
      readonly format?: "png" | "jpeg";
      readonly quality?: number;
    }
  | {
      readonly kind: "console";
      readonly limit?: number;
      readonly level?: BrowserConsoleLevel;
    }
  | {
      readonly kind: "network";
      readonly limit?: number;
      readonly includeBody?: boolean;
    }
  | {
      readonly kind: "click";
      readonly ref?: string;
      readonly x?: number;
      readonly y?: number;
      readonly button?: BrowserMouseButton;
      readonly clickCount?: number;
    }
  | {
      readonly kind: "fill";
      readonly ref: string;
      readonly value: string;
    }
  | {
      readonly kind: "type";
      readonly ref?: string;
      readonly text: string;
      readonly submit?: boolean;
    }
  | {
      readonly kind: "press";
      readonly key: string;
      readonly modifiers?: BrowserInputModifiers;
    }
  | {
      readonly kind: "select";
      readonly ref: string;
      readonly values: readonly string[];
    }
  | {
      readonly kind: "scroll";
      readonly deltaX?: number;
      readonly deltaY?: number;
      readonly ref?: string;
    }
  | {
      readonly kind: "upload";
      readonly ref: string;
      /** Paths validated by host/engine against the workspace root (`realpath` containment). */
      readonly paths: readonly string[];
    }
  | {
      readonly kind: "wait";
      readonly text?: string;
      readonly url?: string;
      readonly networkIdle?: boolean;
      readonly selector?: string;
      /** Clamped to `<= BROWSER_MAX_WAIT_TIMEOUT_MS` (30s). */
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "evaluate";
      /** Script expression (`<= BROWSER_MAX_EVALUATE_CHARS`); hard-rejected during `secretTaint`. */
      readonly expression: string;
    }
  | {
      readonly kind: "input";
      readonly event: BrowserInputEvent;
    }
  | {
      readonly kind: "control";
      readonly action: BrowserControlAction;
    }
  | {
      readonly kind: "setViewport";
      readonly viewport: BrowserViewport;
    }
  | {
      readonly kind: "readDownload";
      readonly downloadId: string;
      readonly offset: number;
      /** Clamped to `<= BROWSER_DOWNLOAD_CHUNK_BYTES`. */
      readonly maxBytes: number;
      /** Remove the staged file on the node once the final chunk has been read. */
      readonly discardOnEof?: boolean;
    }
  | {
      readonly kind: "discardDownload";
      readonly downloadId: string;
    };

export interface BrowserActionCommandResult {
  readonly kind: "action";
  readonly state: BrowserTabState;
  readonly effects: BrowserActionEffects;
  readonly clipboardText?: string;
}

export interface BrowserSnapshotResult {
  readonly kind: "snapshot";
  /** Compact YAML ARIA tree annotated with `@eN` refs. */
  readonly tree: string;
  readonly refCount: number;
  readonly truncated: boolean;
  readonly delta: boolean;
  readonly url: string;
  readonly title: string;
}

export interface BrowserScreenshotResult {
  readonly kind: "screenshot";
  readonly mime: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly dataBase64: string;
}

export interface BrowserConsoleResult {
  readonly kind: "console";
  readonly entries: readonly BrowserConsoleEntry[];
  readonly droppedCount: number;
}

export interface BrowserNetworkResult {
  readonly kind: "network";
  readonly entries: readonly BrowserNetworkEntry[];
  readonly droppedCount: number;
}

export interface BrowserEvaluateResult {
  readonly kind: "evaluate";
  readonly value: unknown;
}

export interface BrowserWaitResult {
  readonly kind: "wait";
  readonly matched: boolean;
  readonly state: BrowserTabState;
  readonly effects: BrowserActionEffects;
}

export interface BrowserDownloadChunkResult {
  readonly kind: "downloadChunk";
  readonly downloadId: string;
  readonly dataBase64: string;
  readonly totalBytes: number;
  readonly eof: boolean;
}

export type BrowserCommandResult =
  | BrowserActionCommandResult
  | BrowserSnapshotResult
  | BrowserScreenshotResult
  | BrowserConsoleResult
  | BrowserNetworkResult
  | BrowserEvaluateResult
  | BrowserWaitResult
  | BrowserDownloadChunkResult;

/**
 * Authoritative list of browser protocol error codes shared across `@yuki/client-contracts` and
 * `@yuki/remote-protocol` (`protocol.test.ts` asserts exact parity with `ErrorCode`).
 */
export const BROWSER_ERROR_CODES = [
  "unknown_browser",
  "browser_unavailable",
  "browser_policy_denied",
  "browser_control_conflict",
  "browser_limit_reached",
  "browser_timeout",
  "bad_request",
  "runtime_error",
] as const;

export type BrowserErrorCode = (typeof BROWSER_ERROR_CODES)[number];

export interface BrowserProtocolError {
  readonly code: BrowserErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Shared RPC parameter and reply shapes used by both SSH remote daemon (`packages/remote-protocol/src/index.ts`)
 * and reverse-registered desktop client nodes (`browserHost`), avoiding dual vocabulary drift.
 */
export interface BrowserNodeProbeParams {
  /** Optional loopback (`127.0.0.1`) port to probe for `--remote-debugging-port` attach mode. */
  readonly checkAttachPort?: number;
}

export interface BrowserNodeProbeReply {
  readonly available: boolean;
  readonly defaultMode: BrowserBackendMode;
  readonly supportedModes: readonly BrowserBackendMode[];
  readonly browserVersion?: string;
  readonly capabilities: BrowserNodeCapabilities;
  readonly activeTabs: number;
  readonly diagnostics: readonly BrowserDiagnostic[];
}

export interface BrowserNodeOpenParams {
  /** Host-issued opaque workspace scope key (never a client-supplied raw path). */
  readonly scope: string;
  readonly url?: string;
  readonly mode?: BrowserBackendMode;
  /** Loopback (`127.0.0.1`) port used when `mode === "attach"`. */
  readonly attachPort?: number;
  readonly profile?: BrowserProfileSpec;
  readonly viewport?: BrowserViewport;
}

export interface BrowserNodeOpenReply {
  readonly browserId: string;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly state: BrowserTabState;
  readonly startedAt: number;
}

export interface BrowserNodeCloseParams {
  readonly browserId: string;
  readonly reason?: BrowserCloseReason;
}

export interface BrowserNodeCloseReply {
  readonly closed: boolean;
}

export interface BrowserNodeCommandParams {
  readonly browserId: string;
  readonly command: BrowserCommand;
  /** Originator of the command so human-takeover and `secretTaint` guards apply to agents. */
  readonly actor: "human" | "agent";
}

export interface BrowserNodeStreamAttachParams {
  readonly browserId: string;
  readonly viewerId: string;
  readonly viewport: BrowserViewport;
  readonly quality?: number;
  /** Requested raw JPEG budget in bytes; node clamps to `<= BROWSER_MAX_FRAME_BYTES`. */
  readonly maxFrameBytes?: number;
}

export interface BrowserNodeStreamAttachReply {
  readonly state: BrowserTabState;
  readonly lastSeq: number;
  /** Effective raw JPEG ceiling enforced by the node (`<= BROWSER_MAX_FRAME_BYTES`). */
  readonly maxFrameBytes: number;
  /** Effective in-flight ack window enforced by the node (`BROWSER_STREAM_ACK_WINDOW`). */
  readonly ackWindow: number;
}

export interface BrowserNodeStreamDetachParams {
  readonly browserId: string;
  readonly viewerId: string;
}

export interface BrowserNodeStreamDetachReply {
  readonly detached: boolean;
}

export interface BrowserNodeStreamAckParams {
  readonly browserId: string;
  readonly viewerId: string;
  readonly seq: number;
}

export interface BrowserNodeStreamAckReply {
  readonly ok: boolean;
}

/* ------------------------------------------------ browserHost (Scenario B reverse registration) */

export type BrowserHostCommandResult =
  | ({ readonly kind: "probe" } & BrowserNodeProbeReply)
  | ({ readonly kind: "open" } & BrowserNodeOpenReply)
  | ({ readonly kind: "close" } & BrowserNodeCloseReply)
  | BrowserCommandResult
  | ({ readonly kind: "streamAttach" } & BrowserNodeStreamAttachReply)
  | ({ readonly kind: "streamDetach" } & BrowserNodeStreamDetachReply)
  | ({ readonly kind: "streamAck" } & BrowserNodeStreamAckReply);

/** Reverse command payload pushed from host to client on `browserHost.commands.<nodeId>`. */
export type BrowserHostCommand =
  | ({ readonly kind: "probe" } & BrowserNodeProbeParams)
  | ({ readonly kind: "open" } & BrowserNodeOpenParams)
  | ({ readonly kind: "close" } & BrowserNodeCloseParams)
  | ({ readonly kind: "command" } & BrowserNodeCommandParams)
  | ({ readonly kind: "streamAttach" } & BrowserNodeStreamAttachParams)
  | ({ readonly kind: "streamDetach" } & BrowserNodeStreamDetachParams)
  | ({ readonly kind: "streamAck" } & BrowserNodeStreamAckParams);

/** Event payload emitted by host on `browserHost.commands.<nodeId>` under `WireEvent.name === "command"`. */
export interface BrowserHostCommandEvent {
  readonly nodeId: string;
  readonly commandId: string;
  readonly command: BrowserHostCommand;
  readonly issuedAt: number;
}

/**
 * Arguments for the `browserHost` wire target (desktop client Scenario B reverse node).
 *
 * Every variant of `reply` declares `?: never` for mutually exclusive keys so `keyof` keeps
 * all fields accessible to `packages/host-core/src/args.ts`'s `Args<A>` reader at compile time.
 */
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
   * (`kind: "event"`, carrying ack-gated frames with `event.viewerId`, state, dialog, selectPopup,
   * or close).
   */
  reply:
    | {
        kind: "result";
        nodeId: string;
        commandId: string;
        ok: true;
        result: BrowserHostCommandResult;
        error?: never;
        event?: never;
      }
    | {
        kind: "result";
        nodeId: string;
        commandId: string;
        ok: false;
        error: BrowserProtocolError;
        result?: never;
        event?: never;
      }
    | {
        kind: "event";
        nodeId: string;
        event: WorkspaceBrowserEvent;
        commandId?: never;
        ok?: never;
        result?: never;
        error?: never;
      };
}

/** Answers for the `browserHost` wire target. */
export interface BrowserHostResults {
  register: {
    nodeId: string;
    commandTarget: `browserHost.commands.${string}`;
    maxFrameBytes: number;
    ackWindow: number;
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

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const WINDOWS_RESERVED_PROFILE_RE =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu;

/** Check whether a profile identifier is a safe non-path token (1–64 ASCII alnum/dash/underscore, excluding Windows reserved device names). */
export function isValidBrowserProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name) && !WINDOWS_RESERVED_PROFILE_RE.test(name);
}

/**
 * Resolve an optional profile spec to its canonical profile view (`"default"` when omitted).
 * Returns `null` when an explicit named profile fails `isValidBrowserProfileName` (e.g. path
 * traversal, slashes, whitespace, empty string, or oversized token) so callers reject it cleanly.
 */
export function resolveBrowserProfile(
  spec: BrowserProfileSpec | undefined,
): BrowserProfileView | null {
  if (spec === undefined) {
    return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
  }
  if (spec.kind === "incognito") {
    return { kind: "incognito" };
  }
  if (spec.name === undefined) {
    return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
  }
  if (!isValidBrowserProfileName(spec.name)) {
    return null;
  }
  return { kind: "named", name: spec.name };
}

/** Validate a loopback TCP port number for Chrome `--remote-debugging-port` attach mode. */
export function isValidLoopbackPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/** Validate viewport geometry and physical pixel budget before opening or resizing a stream. */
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
    dpr >= BROWSER_MIN_DPR &&
    dpr <= BROWSER_MAX_DPR &&
    width * dpr * height * dpr <= BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS
  );
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;

/** Verify a base64-encoded JPEG screencast frame fits within the configured raw byte budget (`<= BROWSER_MAX_FRAME_BYTES`). */
export function fitsBrowserFrameData(
  jpegBase64: unknown,
  maxBytes: number = BROWSER_MAX_FRAME_BYTES,
): boolean {
  if (
    typeof jpegBase64 !== "string" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < BROWSER_MIN_JPEG_BYTES ||
    maxBytes > BROWSER_MAX_FRAME_BYTES ||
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
  return decodedBytes >= BROWSER_MIN_JPEG_BYTES && decodedBytes <= maxBytes;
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

const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//iu;

/**
 * Enforce the EMBRACE navigation URL allowlist:
 * - Allows exact `"about:blank"` or `http://` / `https://` URLs without leading/trailing spaces,
 *   control characters, or embedded userinfo credentials (`user:pass@host`).
 * - Rejects `file://`, `chrome://`, `chrome-extension://`, `javascript:`, `data:`, `about:srcdoc`,
 *   schemeless/single-slash forms (`http:example.com`), and oversized URLs.
 */
export function isAllowedBrowserUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > BROWSER_MAX_URL_LENGTH ||
    rawUrl !== rawUrl.trim() ||
    hasControlChar(rawUrl)
  ) {
    return false;
  }
  if (rawUrl === "about:blank") {
    return true;
  }
  if (!HTTP_SCHEME_PREFIX_RE.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return false;
    }
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}
