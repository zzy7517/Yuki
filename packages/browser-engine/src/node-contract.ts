/** Node-facing API and conversion of engine values and failures to wire protocol fields. */
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  isValidLoopbackPort,
  type BrowserActionEffects,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserCommandResult,
  type BrowserConsoleLevel,
  type BrowserCursorKind,
  type BrowserErrorCode,
  type BrowserNodeCloseParams,
  type BrowserNodeCloseReply,
  type BrowserNodeCommandParams,
  type BrowserNodeOpenParams,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeParams,
  type BrowserNodeProbeReply,
  type BrowserNodeStreamAckParams,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachParams,
  type BrowserNodeStreamDetachReply,
  type BrowserProfileView,
  type BrowserProtocolError,
  type BrowserSelectOption,
  type BrowserTabState,
  type BrowserViewport,
} from "@yuki/client-contracts/browser";
import type { BrowserEngine } from "./engine";
import {
  type BrowserEngineError,
  type BrowserEngineErrorCode,
  isBrowserEngineError,
} from "./errors";
import { type ProbeEnvironmentOptions } from "./runtime";
import type {
  ActionEffects,
  BrowserDoctorReport,
  BrowserEngineOptions,
  ConsoleLevel,
  DownloadEventState,
  ManagedLaunchOptions,
  PlatformKind,
  ScreencastFrame,
  TabInfo,
} from "./types";

const MAX_EFFECT_CONSOLE_ERRORS = 5;

export class BrowserNodeRunnerError extends Error {
  public readonly code: BrowserErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: BrowserErrorCode,
    message: string,
    options?: {
      readonly cause?: unknown;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "BrowserNodeRunnerError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isBrowserNodeRunnerError(
  error: unknown,
): error is BrowserNodeRunnerError {
  return error instanceof BrowserNodeRunnerError;
}

export function mapEngineErrorCode(
  error: BrowserEngineError,
): BrowserErrorCode {
  const code: BrowserEngineErrorCode = error.code;
  switch (code) {
    case "TAB_NOT_FOUND":
      return "unknown_browser";
    case "BROWSER_NOT_FOUND":
    case "BROWSER_LAUNCH_FAILED":
    case "ATTACH_FAILED":
    case "CDP_DISCONNECTED":
    case "ENGINE_CLOSED":
      return "browser_unavailable";
    case "URL_BLOCKED":
    case "UPLOAD_PATH_BLOCKED":
    case "SECRET_TAINT_BLOCKED":
    case "EVALUATE_TOO_LARGE":
      return "browser_policy_denied";
    case "ATTACH_INVALID_TARGET":
      return /loopback/iu.test(error.message)
        ? "browser_policy_denied"
        : "bad_request";
    case "HUMAN_IN_CONTROL":
      return "browser_control_conflict";
    case "TAB_LIMIT_EXCEEDED":
      return "browser_limit_reached";
    case "CDP_TIMEOUT":
    case "WAIT_TIMEOUT":
      return "browser_timeout";
    case "REF_NOT_FOUND":
      return "bad_request";
    case "ACTION_FAILED":
    case "CDP_PROTOCOL_ERROR":
      return "runtime_error";
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

export function toBrowserProtocolError(error: unknown): BrowserProtocolError {
  if (error instanceof BrowserNodeRunnerError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (isBrowserEngineError(error)) {
    const code = mapEngineErrorCode(error);
    const details: Record<string, unknown> = {
      engineCode: error.code,
      ...error.details,
    };
    return { code, message: error.message, details };
  }
  return {
    code: "runtime_error",
    message: error instanceof Error ? error.message : String(error),
  };
}

export function wrapRunnerError(error: unknown): BrowserNodeRunnerError {
  if (error instanceof BrowserNodeRunnerError) {
    return error;
  }
  if (isBrowserEngineError(error)) {
    const code = mapEngineErrorCode(error);
    return new BrowserNodeRunnerError(code, error.message, {
      cause: error,
      details: { engineCode: error.code, ...error.details },
    });
  }
  return new BrowserNodeRunnerError(
    "runtime_error",
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

export interface BrowserNodeRunnerFrameEvent {
  readonly browserId: string;
  readonly viewerId: string;
  readonly ownerId?: string | number;
  readonly seq: number;
  readonly jpegBase64: string;
  readonly width: number;
  readonly height: number;
  readonly cursor?: BrowserCursorKind;
  readonly timestamp: number;
}

export interface BrowserNodeRunnerPopupEvent extends BrowserNodeOpenReply {
  readonly scope: string;
}

export interface BrowserNodeRunnerSelectPopupEvent {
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

export interface BrowserNodeRunnerDownloadEvent {
  readonly browserId: string;
  readonly downloadId: string;
  readonly filename: string;
  readonly url?: string;
  readonly state: DownloadEventState;
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export interface BrowserNodeRunnerStatus {
  readonly activeTabs: number;
  readonly engines: number;
  readonly viewers: number;
  readonly inFlightCommands: number;
}

export interface BrowserNodeRunnerOptions {
  /** Base data directory for managed profiles and isolated download staging. */
  readonly dataDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: PlatformKind;
  readonly managedLaunch?: ManagedLaunchOptions;
  /**
   * Managed profile pooling policy:
   * - `"per-profile"` (default): dedicated `BrowserEngine` per named profile for true disk persistence.
   * - `"isolated-context"`: shared `managed:default` engine with CDP `{ isolated }` contexts.
   */
  readonly managedProfilePooling?: "per-profile" | "isolated-context";
  /** Optional fallback loopback attach port when `open({ mode: "attach" })` omits `attachPort`. */
  readonly defaultAttachPort?: number;
  /** Whether file `upload` commands are allowed on this node (default `true`; `false` on reverse desktop clients). */
  readonly allowUpload?: boolean;
  readonly maxTabsPerScope?: number;
  readonly maxTotalTabs?: number;
  readonly browserIdleTimeoutMs?: number;
  readonly tabIdleTimeoutMs?: number;
  readonly tabSweepIntervalMs?: number;
  readonly unattendedMs?: number;
  readonly now?: () => number;
  readonly log?: (
    scope: string,
    message: string,
    extra?: Readonly<Record<string, unknown>>,
  ) => void;

  /** Pluggable frame backpressure hook (e.g. socket write-buffer high-water check). Defaults to `() => true`. */
  readonly canDeliverFrame?: (meta: {
    readonly browserId: string;
    readonly viewerId: string;
    readonly ownerId?: string | number;
  }) => boolean;

  readonly onFrame: (frame: BrowserNodeRunnerFrameEvent) => void;
  readonly onState: (event: {
    readonly browserId: string;
    readonly state: BrowserTabState;
  }) => void;
  readonly onSelectPopup?: (event: BrowserNodeRunnerSelectPopupEvent) => void;
  readonly onDownload?: (event: BrowserNodeRunnerDownloadEvent) => void;
  readonly onClosed: (event: {
    readonly browserId: string;
    readonly reason: BrowserCloseReason;
    readonly message?: string;
  }) => void;
  readonly onPopupOpened?: (opened: BrowserNodeRunnerPopupEvent) => void;

  /** Dependency injection hooks for deterministic tests. */
  readonly createEngine?: (options: BrowserEngineOptions) => BrowserEngine;
  readonly probeEnvironment?: (
    options?: ProbeEnvironmentOptions,
  ) => Promise<BrowserDoctorReport>;
  readonly probeAttach?: (
    port: number,
    timeoutMs: number,
  ) => Promise<{ readonly wsUrl: string; readonly browserVersion?: string }>;
}

export interface BrowserNodeRunner {
  probe(params?: BrowserNodeProbeParams): Promise<BrowserNodeProbeReply>;
  open(
    params: BrowserNodeOpenParams & { readonly workspaceRoot?: string },
  ): Promise<BrowserNodeOpenReply>;
  close(params: BrowserNodeCloseParams): Promise<BrowserNodeCloseReply>;
  command(
    params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
  ): Promise<BrowserCommandResult>;
  streamAttach(
    params: BrowserNodeStreamAttachParams & {
      readonly ownerId?: string | number;
    },
  ): Promise<BrowserNodeStreamAttachReply>;
  streamDetach(
    params: BrowserNodeStreamDetachParams,
  ): Promise<BrowserNodeStreamDetachReply>;
  streamAck(
    params: BrowserNodeStreamAckParams & {
      readonly ownerId?: string | number;
    },
  ): BrowserNodeStreamAckReply;

  flushDeferredFrames(ownerId?: string | number): void;
  detachOwner(ownerId: string | number): Promise<void>;
  tick(nowMs: number, attended: boolean): Promise<void>;
  sweepIdleTabs(): Promise<readonly string[]>;

  hasTab(browserId: string): boolean;
  hasLiveTabs(): boolean;
  hasInFlightCommands(): boolean;
  status(): BrowserNodeRunnerStatus;
  closeAll(reason?: BrowserCloseReason): Promise<void>;
  dispose(): Promise<void>;
}

export interface ViewerRecord {
  readonly viewerId: string;
  readonly ownerId: string | number | undefined;
  readonly maxFrameBytes: number;
  lastSentSeq: number;
  awaitingAckSeq: number | null;
  deferredFrame: ScreencastFrame | null;
}

export interface EngineEntry {
  readonly key: string;
  readonly mode: BrowserBackendMode;
  readonly profileName: string;
  readonly attachPort: number | undefined;
  readonly engine: BrowserEngine;
  launchingCount: number;
  lastActiveAt: number;
}

export interface TrackedTab {
  readonly browserId: string;
  readonly scope: string;
  readonly engineEntry: EngineEntry;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly workspaceRoot: string | undefined;
  readonly startedAt: number;
  readonly viewers: Map<string, ViewerRecord>;
  pendingCloseReason: BrowserCloseReason | null;
}

export function viewportOf(tracked: TrackedTab): BrowserViewport {
  try {
    return tracked.engineEntry.engine
      .getTab(tracked.browserId)
      .currentViewport();
  } catch {
    return BROWSER_DEFAULT_VIEWPORT;
  }
}

export function parseEnvAttachPort(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env.YUKI_CHROME_ATTACH_PORT?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const num = Number(raw);
  return isValidLoopbackPort(num) ? num : undefined;
}

export function shouldRunHeadless(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env.YUKI_CHROME_HEADLESS?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

export function sanitizeVersionDisplay(
  raw: string | null | undefined,
): string | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return undefined;
  }
  // Never leak raw host filesystem paths in browserVersion.
  if (firstLine.startsWith("/") || /^[A-Za-z]:\\/u.test(firstLine)) {
    return undefined;
  }
  return firstLine.length > 120 ? firstLine.slice(0, 120) : firstLine;
}

export function toBrowserTabState(
  info: TabInfo,
  viewport: BrowserViewport,
  nowMs: number,
): BrowserTabState {
  const base = {
    browserId: info.tabId,
    url: info.url,
    title: info.title,
    loading: info.loading,
    canGoBack: info.canGoBack,
    canGoForward: info.canGoForward,
    consoleErrorCount: info.consoleErrorCount,
    viewport,
    viewerCount: info.viewerCount,
    updatedAt: nowMs,
  };
  if (info.secretTaint) {
    return { ...base, control: "secretTaint", secretTaint: true };
  }
  if (info.controller === "agent") {
    return { ...base, control: "agent", secretTaint: false };
  }
  if (info.controller === "human") {
    return { ...base, control: "human", secretTaint: false };
  }
  return { ...base, control: "idle", secretTaint: false };
}

export function toContractEffects(
  effects: ActionEffects,
): BrowserActionEffects {
  return {
    urlChanged: effects.urlChanged,
    url: effects.url,
    title: effects.title,
    newConsoleErrors: effects.newConsoleErrors.slice(
      0,
      MAX_EFFECT_CONSOLE_ERRORS,
    ),
    ...(effects.loadError !== null ? { loadError: effects.loadError } : {}),
    dialogsHandled: effects.dialogsHandled.map((dialog) => ({
      dialogType: dialog.type,
      message: dialog.message,
      accepted: dialog.accepted,
    })),
    openedTabIds: [...effects.openedTabIds],
  };
}

export function mergeContractEffects(
  first: BrowserActionEffects,
  second: BrowserActionEffects,
): BrowserActionEffects {
  const loadError = second.loadError ?? first.loadError;
  return {
    urlChanged: first.urlChanged || second.urlChanged,
    url: second.url,
    title: second.title,
    newConsoleErrors: [
      ...first.newConsoleErrors,
      ...second.newConsoleErrors,
    ].slice(0, MAX_EFFECT_CONSOLE_ERRORS),
    ...(loadError !== undefined ? { loadError } : {}),
    dialogsHandled: [...first.dialogsHandled, ...second.dialogsHandled],
    openedTabIds: [...first.openedTabIds, ...second.openedTabIds],
  };
}

export function emptyEffects(url: string, title: string): BrowserActionEffects {
  return {
    urlChanged: false,
    url,
    title,
    newConsoleErrors: [],
    dialogsHandled: [],
    openedTabIds: [],
  };
}

export function mapEngineCloseReason(
  reason:
    | "explicit"
    | "idle_reaped"
    | "lru_evicted"
    | "target_destroyed"
    | "engine_closed",
  pending: BrowserCloseReason | null,
): BrowserCloseReason {
  if (pending !== null) {
    return pending;
  }
  switch (reason) {
    case "explicit":
      return "user_closed";
    case "idle_reaped":
      return "idle_timeout";
    case "lru_evicted":
      return "evicted_lru";
    case "target_destroyed":
      return "process_exited";
    case "engine_closed":
      return "workspace_closed";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

export function mapConsoleLevel(level: ConsoleLevel): BrowserConsoleLevel {
  switch (level) {
    case "log":
    case "info":
    case "warn":
    case "error":
    case "debug":
      return level;
    case "trace":
      return "debug";
    case "other":
      return "log";
    default: {
      const unreachable: never = level;
      return unreachable;
    }
  }
}

export function derivePopupProfile(
  contextKey: string,
  entry: EngineEntry,
): BrowserProfileView {
  if (contextKey.startsWith("incognito:")) {
    return { kind: "incognito" };
  }
  if (contextKey.startsWith("isolated:")) {
    const isolatedName = contextKey.slice("isolated:".length).trim();
    return {
      kind: "named",
      name: isolatedName.length > 0 ? isolatedName : BROWSER_DEFAULT_PROFILE,
    };
  }
  return { kind: "named", name: entry.profileName };
}
