/**
 * Single shared `BrowserNodeRunner` orchestrating pooled `@yuki/browser-engine` instances
 * for Host local nodes, SSH Remote Daemons, and Desktop Companion reverse nodes.
 *
 * Unifies:
 * - Serialized `open()` with `launchingCount` protection (prevents cold-start tick eviction,
 *   double-eviction races, and `tabOpened` popup misattribution)
 * - Persistent named profile pooling (`managed:<profileName>`) alongside incognito & loopback attach
 * - Single authoritative `BrowserEngineErrorCode -> BrowserErrorCode` mapping
 * - Pluggable frame backpressure (`canDeliverFrame` / `flushDeferredFrames` / `detachOwner`)
 * - 0-viewer `setViewport`, `windowsVirtualKeyCode` keyboard forwarding, `back`/`forward` mouse buttons,
 *   merged `type(submit: true)` effects, and real ring-buffer `droppedCount`
 */

import { isAbsolute, resolve as resolvePath } from "node:path";
import process from "node:process";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_DOWNLOAD_CHUNK_BYTES,
  BROWSER_MAX_EVALUATE_CHARS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  BROWSER_STREAM_ACK_WINDOW,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserActionEffects,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserCursorKind,
  type BrowserDiagnostic,
  type BrowserErrorCode,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserNetworkEntry,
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
import { BrowserEngine } from "./engine";
import {
  type BrowserEngineError,
  type BrowserEngineErrorCode,
  isBrowserEngineError,
} from "./errors";
import { resolveKeyDefinition } from "./key-map";
import {
  probeBrowserEnvironment,
  type ProbeEnvironmentOptions,
  resolveAttachEndpoint,
} from "./runtime";
import type { BrowserTab } from "./tab";
import type {
  ActionEffects,
  BrowserContextSpec,
  BrowserDoctorReport,
  BrowserEngineOptions,
  ConsoleLevel,
  DownloadEventState,
  ElementTarget,
  EngineEvent,
  ManagedLaunchOptions,
  PlatformKind,
  ScreencastFrame,
  TabInfo,
} from "./types";

const DEFAULT_MAX_TABS_PER_SCOPE = 5;
const DEFAULT_MAX_TOTAL_TABS = 16;
const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_UNATTENDED_MS = 10 * 60_000;
const DEFAULT_ATTACH_PROBE_TIMEOUT_MS = 2000;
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

function wrapRunnerError(error: unknown): BrowserNodeRunnerError {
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

interface ViewerRecord {
  readonly viewerId: string;
  readonly ownerId: string | number | undefined;
  readonly maxFrameBytes: number;
  lastSentSeq: number;
  awaitingAckSeq: number | null;
  deferredFrame: ScreencastFrame | null;
}

interface EngineEntry {
  readonly key: string;
  readonly mode: BrowserBackendMode;
  readonly profileName: string;
  readonly attachPort: number | undefined;
  readonly engine: BrowserEngine;
  launchingCount: number;
  lastActiveAt: number;
}

interface TrackedTab {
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

function viewportOf(tracked: TrackedTab): BrowserViewport {
  try {
    return tracked.engineEntry.engine
      .getTab(tracked.browserId)
      .currentViewport();
  } catch {
    return BROWSER_DEFAULT_VIEWPORT;
  }
}

async function closeTabQuietly(
  engine: BrowserEngine,
  tabId: string,
): Promise<void> {
  try {
    await engine.closeTab(tabId);
  } catch {
    // Ignore concurrent close error
  }
}

function modifierBitmask(modifiers: BrowserInputModifiers | undefined): number {
  if (modifiers === undefined) {
    return 0;
  }
  let mask = 0;
  if (modifiers.alt === true) {
    mask |= 1;
  }
  if (modifiers.ctrl === true) {
    mask |= 2;
  }
  if (modifiers.meta === true) {
    mask |= 4;
  }
  if (modifiers.shift === true) {
    mask |= 8;
  }
  return mask;
}

function parseEnvAttachPort(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env.YUKI_CHROME_ATTACH_PORT?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const num = Number(raw);
  return isValidLoopbackPort(num) ? num : undefined;
}

function shouldRunHeadless(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env.YUKI_CHROME_HEADLESS?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

function sanitizeVersionDisplay(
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

function toBrowserTabState(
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

function toContractEffects(effects: ActionEffects): BrowserActionEffects {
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

function mergeContractEffects(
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

function emptyEffects(url: string, title: string): BrowserActionEffects {
  return {
    urlChanged: false,
    url,
    title,
    newConsoleErrors: [],
    dialogsHandled: [],
    openedTabIds: [],
  };
}

function mapEngineCloseReason(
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

function mapConsoleLevel(level: ConsoleLevel): BrowserConsoleLevel {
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

function derivePopupProfile(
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

export function createBrowserNodeRunner(
  options: BrowserNodeRunnerOptions,
): BrowserNodeRunner {
  const env = options.env ?? process.env;
  const now = options.now ?? ((): number => Date.now());
  const maxTabsPerScope = Math.max(
    1,
    options.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
  );
  const maxTotalTabs = Math.max(
    1,
    options.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS,
  );
  const browserIdleTimeoutMs =
    options.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
  const tabIdleTimeoutMs =
    options.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS;
  const tabSweepIntervalMs =
    options.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS;
  const unattendedMs = options.unattendedMs ?? DEFAULT_UNATTENDED_MS;
  const pooling = options.managedProfilePooling ?? "per-profile";
  const allowUpload = options.allowUpload !== false;
  const createEngine =
    options.createEngine ??
    ((engineOptions: BrowserEngineOptions): BrowserEngine =>
      new BrowserEngine(engineOptions));
  const probeEnv = options.probeEnvironment ?? probeBrowserEnvironment;
  const probeAttach =
    options.probeAttach ??
    (async (
      port: number,
      timeoutMs: number,
    ): Promise<{
      readonly wsUrl: string;
      readonly browserVersion?: string;
    }> => {
      const resolved = await resolveAttachEndpoint({
        target: port,
        connectTimeoutMs: timeoutMs,
      });
      return resolved;
    });

  const engines = new Map<string, EngineEntry>();
  const tabs = new Map<string, TrackedTab>();

  let openTail: Promise<void> = Promise.resolve();
  let closingAll: Promise<void> | null = null;
  let inFlightCommands = 0;
  let unattendedSince: number | null = null;
  let disposed = false;

  const isDisposed = (): boolean => disposed;

  const hasTabsForEngine = (entry: EngineEntry): boolean => {
    for (const tab of tabs.values()) {
      if (tab.engineEntry === entry) {
        return true;
      }
    }
    return false;
  };

  const emitStateForTracked = (tracked: TrackedTab, info: TabInfo): void => {
    const state = toBrowserTabState(info, viewportOf(tracked), now());
    options.onState({ browserId: tracked.browserId, state });
  };

  const handleEngineEvent = (entry: EngineEntry, event: EngineEvent): void => {
    switch (event.type) {
      case "tabOpened": {
        // Ignore non-popup opens: `open()` registers its own `TrackedTab` with requested
        // viewport/profile/workspaceRoot after `engine.openTab()` returns.
        if (event.isPopup === false || tabs.has(event.tab.tabId)) {
          return;
        }
        const scopeTabs = [...tabs.values()].filter(
          (t) => t.scope === event.tab.scope,
        );
        const evictPopupRoom = (
          candidates: readonly TrackedTab[],
        ): TrackedTab | null => {
          const victim = pickEvictionVictim(candidates);
          if (victim === null) {
            return null;
          }
          victim.pendingCloseReason = "evicted_lru";
          tabs.delete(victim.browserId);
          void closeTabQuietly(victim.engineEntry.engine, victim.browserId);
          return victim;
        };
        if (
          scopeTabs.length >= maxTabsPerScope &&
          evictPopupRoom(scopeTabs) === null
        ) {
          void closeTabQuietly(entry.engine, event.tab.tabId);
          return;
        }
        if (
          tabs.size >= maxTotalTabs &&
          evictPopupRoom([...tabs.values()]) === null
        ) {
          void closeTabQuietly(entry.engine, event.tab.tabId);
          return;
        }
        const profile = derivePopupProfile(event.tab.contextKey, entry);
        const startedAt = now();
        const tracked: TrackedTab = {
          browserId: event.tab.tabId,
          scope: event.tab.scope,
          engineEntry: entry,
          mode: entry.mode,
          profile,
          workspaceRoot: undefined,
          startedAt,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);
        entry.lastActiveAt = startedAt;
        const state = toBrowserTabState(
          event.tab,
          viewportOf(tracked),
          startedAt,
        );
        options.onPopupOpened?.({
          browserId: tracked.browserId,
          scope: tracked.scope,
          mode: tracked.mode,
          profile: tracked.profile,
          state,
          startedAt,
        });
        return;
      }
      case "tabStateChanged": {
        const tracked = tabs.get(event.tab.tabId);
        if (tracked !== undefined) {
          entry.lastActiveAt = now();
          emitStateForTracked(tracked, event.tab);
        }
        return;
      }
      case "selectPopup": {
        if (!tabs.has(event.tabId)) {
          return;
        }
        options.onSelectPopup?.({
          browserId: event.tabId,
          popupId: event.popup.popupId,
          bounds: event.popup.bounds,
          multiple: event.popup.multiple,
          options: event.popup.options,
        });
        return;
      }
      case "download": {
        if (!tabs.has(event.tabId)) {
          return;
        }
        options.onDownload?.({
          browserId: event.tabId,
          downloadId: event.download.downloadId,
          filename: event.download.filename,
          ...(event.download.url.length > 0 ? { url: event.download.url } : {}),
          state: event.download.state,
          receivedBytes: event.download.receivedBytes,
          totalBytes: event.download.totalBytes,
        });
        return;
      }
      case "tabClosed": {
        const tracked = tabs.get(event.tabId);
        if (tracked === undefined) {
          return;
        }
        tabs.delete(event.tabId);
        tracked.viewers.clear();
        entry.lastActiveAt = now();
        const reason = mapEngineCloseReason(
          event.reason,
          tracked.pendingCloseReason,
        );
        options.onClosed({ browserId: event.tabId, reason });
        return;
      }
      case "browserStarted":
      case "browserStopped":
        entry.lastActiveAt = now();
    }
  };

  const getOrCreateEngine = (
    mode: BrowserBackendMode,
    profileName: string,
    attachPort: number | undefined,
  ): EngineEntry => {
    const engineProfileName =
      pooling === "per-profile" ? profileName : BROWSER_DEFAULT_PROFILE;
    const key =
      mode === "attach"
        ? `attach:${String(attachPort ?? 0)}`
        : `managed:${engineProfileName}`;
    const existing = engines.get(key);
    if (existing !== undefined && !existing.engine.isClosed()) {
      existing.lastActiveAt = now();
      return existing;
    }

    const entryBox: { current: EngineEntry | null } = { current: null };
    const engineOptions: BrowserEngineOptions = {
      mode,
      ...(mode === "attach" && attachPort !== undefined
        ? { attach: { target: attachPort } }
        : {
            managed: {
              ...options.managedLaunch,
              dataDir: options.dataDir,
              profileName: engineProfileName,
              headless:
                options.managedLaunch?.headless ?? shouldRunHeadless(env),
              env,
            },
          }),
      limits: { maxPerScope: maxTabsPerScope, maxTotal: maxTotalTabs },
      idle: {
        browserIdleTimeoutMs: mode === "managed" ? browserIdleTimeoutMs : 0,
        tabIdleTimeoutMs,
        tabSweepIntervalMs,
      },
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      now,
      onEvent: (event): void => {
        if (entryBox.current !== null) {
          handleEngineEvent(entryBox.current, event);
        }
      },
    };

    const entry: EngineEntry = {
      key,
      mode,
      profileName: engineProfileName,
      attachPort,
      engine: createEngine(engineOptions),
      launchingCount: 0,
      lastActiveAt: now(),
    };
    entryBox.current = entry;
    engines.set(key, entry);
    return entry;
  };

  const pickEvictionVictim = (
    candidates: readonly TrackedTab[],
  ): TrackedTab | null => {
    let oldest: TrackedTab | null = null;
    let oldestActivity = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      if (candidate.viewers.size > 0) {
        continue;
      }
      let info: TabInfo | null = null;
      try {
        info = candidate.engineEntry.engine.getTab(candidate.browserId).info();
      } catch {
        continue;
      }
      if (info.controller !== "idle") {
        continue;
      }
      if (info.lastActivityAt < oldestActivity) {
        oldestActivity = info.lastActivityAt;
        oldest = candidate;
      }
    }
    return oldest;
  };

  const enforceGlobalLimits = async (scope: string): Promise<void> => {
    const scopeTabs = [...tabs.values()].filter((t) => t.scope === scope);
    if (scopeTabs.length >= maxTabsPerScope) {
      const victim = pickEvictionVictim(scopeTabs);
      if (victim === null) {
        throw new BrowserNodeRunnerError(
          "browser_limit_reached",
          `Scope "${scope}" reached max live tab limit (${String(maxTabsPerScope)}) with no idle tab available to evict.`,
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      try {
        await victim.engineEntry.engine.closeTab(victim.browserId);
      } catch {
        tabs.delete(victim.browserId);
      }
    }

    if (tabs.size >= maxTotalTabs) {
      const victim = pickEvictionVictim([...tabs.values()]);
      if (victim === null) {
        throw new BrowserNodeRunnerError(
          "browser_limit_reached",
          `Node reached max total tab limit (${String(maxTotalTabs)}) with no idle tab available to evict.`,
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      try {
        await victim.engineEntry.engine.closeTab(victim.browserId);
      } catch {
        tabs.delete(victim.browserId);
      }
    }
  };

  const requireTab = (browserId: string): TrackedTab => {
    const tracked = tabs.get(browserId);
    if (tracked === undefined) {
      throw new BrowserNodeRunnerError(
        "unknown_browser",
        `Unknown browser tab "${browserId}".`,
      );
    }
    return tracked;
  };

  const deliverFrameToViewer = (
    tracked: TrackedTab,
    viewer: ViewerRecord,
    frame: ScreencastFrame,
  ): void => {
    if (tracked.viewers.get(viewer.viewerId) !== viewer) {
      return;
    }
    if (!fitsBrowserFrameData(frame.dataBase64, viewer.maxFrameBytes)) {
      options.log?.(
        "browser",
        "dropped oversized or invalid screencast frame",
        {
          browserId: tracked.browserId,
          viewerId: viewer.viewerId,
          seq: frame.seq,
        },
      );
      queueMicrotask(() => {
        try {
          tracked.engineEntry.engine
            .getTab(tracked.browserId)
            .ackScreencastFrame(viewer.viewerId, frame.seq);
        } catch {
          // Tab may already be closed
        }
      });
      return;
    }

    if (
      options.canDeliverFrame !== undefined &&
      !options.canDeliverFrame({
        browserId: tracked.browserId,
        viewerId: viewer.viewerId,
        ...(viewer.ownerId !== undefined ? { ownerId: viewer.ownerId } : {}),
      })
    ) {
      viewer.deferredFrame = frame;
      return;
    }

    viewer.deferredFrame = null;
    viewer.lastSentSeq = frame.seq;
    viewer.awaitingAckSeq = frame.seq;
    options.onFrame({
      browserId: tracked.browserId,
      viewerId: viewer.viewerId,
      ...(viewer.ownerId !== undefined ? { ownerId: viewer.ownerId } : {}),
      seq: frame.seq,
      jpegBase64: frame.dataBase64,
      width: frame.width,
      height: frame.height,
      timestamp: frame.timestamp,
    });
  };

  const closeAllInternal = async (
    reason?: BrowserCloseReason,
  ): Promise<void> => {
    const entries = [...engines.values()];
    engines.clear();
    if (reason !== undefined) {
      for (const tab of tabs.values()) {
        tab.pendingCloseReason = reason;
      }
    }
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.engine.close();
      }),
    );
    // A concurrent open can already own a replacement engine under the same key.
    for (const [id, tab] of tabs) {
      if (entries.includes(tab.engineEntry)) {
        tabs.delete(id);
      }
    }
    unattendedSince = null;
  };

  const closeAll = async (reason?: BrowserCloseReason): Promise<void> => {
    if (closingAll !== null) {
      await closingAll;
      if (engines.size > 0) {
        await closeAll(reason);
      }
      return;
    }
    const task = (async (): Promise<void> => {
      try {
        await closeAllInternal(reason);
      } finally {
        closingAll = null;
      }
    })();
    closingAll = task;
    await task;
  };

  const executeInputEvent = async (
    tab: BrowserTab,
    event: BrowserInputEvent,
  ): Promise<BrowserCommandResult> => {
    switch (event.kind) {
      case "mouse": {
        if (event.button === "back" || event.button === "forward") {
          if (event.action === "down") {
            const nav =
              event.button === "back"
                ? await tab.back({ actor: "human" })
                : await tab.forward({ actor: "human" });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(nav.effects),
            };
          }
          const info = tab.info();
          return {
            kind: "action",
            state: toBrowserTabState(info, tab.currentViewport(), now()),
            effects: emptyEffects(info.url, info.title),
          };
        }
        await tab.dispatchHumanInput({
          kind: "mouse",
          action: event.action,
          x: event.x,
          y: event.y,
          ...(event.button !== undefined ? { button: event.button } : {}),
          ...(event.clickCount !== undefined
            ? { clickCount: event.clickCount }
            : {}),
          modifiers: modifierBitmask(event.modifiers),
        });
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      case "wheel": {
        await tab.dispatchHumanInput({
          kind: "wheel",
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: modifierBitmask(event.modifiers),
        });
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      case "key": {
        const def = resolveKeyDefinition(event.key);
        const code = event.code ?? def.code;
        const vk =
          def.windowsVirtualKeyCode > 0 ? def.windowsVirtualKeyCode : undefined;
        await tab.dispatchHumanInput({
          kind: "key",
          action: event.action,
          key: event.key,
          ...(code.length > 0 ? { code } : {}),
          ...(event.action === "down" && event.text !== undefined
            ? { text: event.text }
            : {}),
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers: modifierBitmask(event.modifiers),
        });
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      case "insertText": {
        await tab.dispatchHumanInput({
          kind: "insertText",
          text: event.text,
        });
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      case "clipboard": {
        const clipboardText = await tab.clipboardAction(
          event.action,
          event.text,
        );
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
          ...(clipboardText !== undefined ? { clipboardText } : {}),
        };
      }
      case "selectPopupResponse": {
        await tab.respondToSelectPopup(event.popupId, event.selectedIndices);
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      case "dialogResponse": {
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  };

  return {
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      if (
        params?.checkAttachPort !== undefined &&
        !isValidLoopbackPort(params.checkAttachPort)
      ) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          `Invalid checkAttachPort: ${String(params.checkAttachPort)}`,
        );
      }

      const doctor = await probeEnv({
        dataDir: options.dataDir,
        env,
        ...(options.platform !== undefined
          ? { platform: options.platform }
          : {}),
        ...(options.managedLaunch?.executablePath !== undefined
          ? { executablePath: options.managedLaunch.executablePath }
          : {}),
      });

      const targetAttachPort =
        params?.checkAttachPort ?? parseEnvAttachPort(env);
      let attachReachable = false;
      let attachVersion: string | undefined = undefined;
      const diagnostics: BrowserDiagnostic[] = [];

      if (targetAttachPort !== undefined) {
        try {
          const attached = await probeAttach(
            targetAttachPort,
            DEFAULT_ATTACH_PROBE_TIMEOUT_MS,
          );
          attachReachable = true;
          attachVersion = sanitizeVersionDisplay(attached.browserVersion);
        } catch (error: unknown) {
          diagnostics.push({
            code: "attach_unreachable",
            severity: "warning",
            message:
              error instanceof Error
                ? error.message
                : `Loopback Chrome attach port ${String(targetAttachPort)} is unreachable.`,
          });
        }
      }

      const managedAvailable = doctor.executablePath !== null;
      for (const issue of doctor.issues) {
        switch (issue.code) {
          case "BROWSER_MISSING":
            diagnostics.push({
              code: "chromium_missing",
              severity: attachReachable ? "warning" : "error",
              message: issue.message,
            });
            break;
          case "MISSING_ZH_FONTS":
            diagnostics.push({
              code: "missing_cjk_fonts",
              severity: "warning",
              message: issue.message,
            });
            break;
          case "SANDBOX_HINT":
            diagnostics.push({
              code: "sandbox_restricted",
              severity: "warning",
              message: issue.message,
            });
            break;
          case "VERSION_CHECK_FAILED":
            diagnostics.push({
              code: "missing_shared_libs",
              severity: "warning",
              message: issue.message,
            });
            break;
          default: {
            const unreachable: never = issue.code;
            void unreachable;
          }
        }
      }

      const supportedModes: BrowserBackendMode[] = [];
      if (managedAvailable) {
        supportedModes.push("managed");
      }
      if (attachReachable || targetAttachPort === undefined) {
        supportedModes.push("attach");
      }
      const available = managedAvailable || attachReachable;
      const defaultMode: BrowserBackendMode = managedAvailable
        ? "managed"
        : (supportedModes[0] ?? "attach");
      const browserVersion =
        sanitizeVersionDisplay(doctor.version) ?? attachVersion;

      return {
        available,
        defaultMode,
        supportedModes,
        ...(browserVersion !== undefined ? { browserVersion } : {}),
        capabilities: {
          managed: managedAvailable,
          attach: true,
          headless: managedAvailable && shouldRunHeadless(env),
          persistentProfiles: managedAvailable,
          maxTabs: maxTotalTabs,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
        activeTabs: tabs.size,
        diagnostics,
      };
    },

    async open(
      params: BrowserNodeOpenParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserNodeOpenReply> {
      if (disposed) {
        throw new BrowserNodeRunnerError(
          "browser_unavailable",
          "BrowserNodeRunner has been disposed.",
        );
      }
      if (params.url !== undefined && !isAllowedBrowserUrl(params.url)) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          `Disallowed navigation URL: ${params.url}`,
        );
      }
      const profile = resolveBrowserProfile(params.profile);
      if (profile === null) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Invalid browser profile specification.",
        );
      }
      const viewport = params.viewport ?? BROWSER_DEFAULT_VIEWPORT;
      if (!fitsBrowserViewport(viewport)) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Viewport dimensions or dpr exceed allowed bounds.",
        );
      }
      const mode: BrowserBackendMode = params.mode ?? "managed";
      let attachPort: number | undefined = undefined;
      if (mode === "attach") {
        attachPort =
          params.attachPort ??
          parseEnvAttachPort(env) ??
          options.defaultAttachPort;
        if (attachPort === undefined || !isValidLoopbackPort(attachPort)) {
          throw new BrowserNodeRunnerError(
            "bad_request",
            "Attach mode requires a valid loopback attachPort (1-65535).",
          );
        }
      }

      // Serialize open() so concurrent opens never bypass limits, double-evict victims,
      // or race with tick() during cold start.
      const prevOpen = openTail;
      const { promise: nextOpen, resolve: releaseOpen } =
        Promise.withResolvers<void>();
      openTail = nextOpen;

      inFlightCommands += 1;
      unattendedSince = null;
      let entry: EngineEntry | null = null;
      try {
        await prevOpen;
        if (isDisposed()) {
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            "BrowserNodeRunner has been disposed.",
          );
        }

        await enforceGlobalLimits(params.scope);

        const targetProfileName =
          profile.kind === "named" ? profile.name : BROWSER_DEFAULT_PROFILE;
        entry = getOrCreateEngine(mode, targetProfileName, attachPort);
        entry.launchingCount += 1;

        let context: BrowserContextSpec = "default";
        if (profile.kind === "incognito") {
          context = "incognito";
        } else if (
          pooling === "isolated-context" &&
          profile.name !== BROWSER_DEFAULT_PROFILE
        ) {
          context = { isolated: profile.name };
        }

        const workspaceRoot =
          allowUpload &&
          params.workspaceRoot !== undefined &&
          params.workspaceRoot.trim().length > 0
            ? params.workspaceRoot
            : undefined;

        const tabInfo = await entry.engine.openTab({
          scope: params.scope,
          context,
          viewport,
          ...(params.url !== undefined ? { url: params.url } : {}),
          ...(workspaceRoot !== undefined
            ? { allowedUploadRoots: [workspaceRoot] }
            : {}),
        });

        if (isDisposed()) {
          await closeTabQuietly(entry.engine, tabInfo.tabId);
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            "BrowserNodeRunner has been disposed.",
          );
        }
        let openedTab: BrowserTab | null = null;
        try {
          openedTab = entry.engine.getTab(tabInfo.tabId);
        } catch {
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            `Browser tab "${tabInfo.tabId}" closed before open completed.`,
          );
        }

        const startedAt = now();
        entry.lastActiveAt = startedAt;
        const tracked: TrackedTab = {
          browserId: tabInfo.tabId,
          scope: params.scope,
          engineEntry: entry,
          mode,
          profile,
          workspaceRoot,
          startedAt,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);

        const state = toBrowserTabState(
          tabInfo,
          openedTab.currentViewport(),
          startedAt,
        );
        return {
          browserId: tracked.browserId,
          mode,
          profile,
          state,
          startedAt,
        };
      } catch (error: unknown) {
        throw wrapRunnerError(error);
      } finally {
        if (entry !== null) {
          entry.launchingCount = Math.max(0, entry.launchingCount - 1);
          entry.lastActiveAt = now();
        }
        inFlightCommands = Math.max(0, inFlightCommands - 1);
        releaseOpen();
      }
    },

    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      const tracked = requireTab(params.browserId);
      inFlightCommands += 1;
      tracked.pendingCloseReason = params.reason ?? "user_closed";
      try {
        await tracked.engineEntry.engine.closeTab(tracked.browserId);
        return { closed: true };
      } catch (error: unknown) {
        if (isBrowserEngineError(error, "TAB_NOT_FOUND")) {
          tabs.delete(tracked.browserId);
          return { closed: false };
        }
        throw wrapRunnerError(error);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
      }
    },

    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      const tracked = requireTab(params.browserId);
      const tab = tracked.engineEntry.engine.getTab(tracked.browserId);
      const actor = params.actor;
      const cmd = params.command;

      inFlightCommands += 1;
      unattendedSince = null;
      tracked.engineEntry.lastActiveAt = now();
      try {
        switch (cmd.kind) {
          case "navigate": {
            if (!isAllowedBrowserUrl(cmd.url)) {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                `Disallowed navigation URL: ${cmd.url}`,
              );
            }
            const res = await tab.navigate(cmd.url, {
              actor,
              ...(cmd.timeoutMs !== undefined
                ? { timeoutMs: cmd.timeoutMs }
                : {}),
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "back": {
            const res = await tab.back({ actor });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "forward": {
            const res = await tab.forward({ actor });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "reload": {
            const res = await tab.reload({
              actor,
              ...(cmd.ignoreCache !== undefined
                ? { ignoreCache: cmd.ignoreCache }
                : {}),
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "stop": {
            const res = await tab.stop({ actor });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "snapshot": {
            const res = await tab.snapshot({
              ...(cmd.interactive !== undefined
                ? { interactive: cmd.interactive }
                : {}),
              ...(cmd.delta !== undefined ? { delta: cmd.delta } : {}),
              ...(cmd.selector !== undefined ? { selector: cmd.selector } : {}),
              ...(cmd.maxChars !== undefined ? { maxChars: cmd.maxChars } : {}),
              ...(cmd.maxRefs !== undefined ? { maxRefs: cmd.maxRefs } : {}),
            });
            return {
              kind: "snapshot",
              tree: res.yaml,
              refCount: res.refs.length,
              truncated: res.truncated,
              delta: res.isDelta,
              url: res.url,
              title: res.title,
            };
          }
          case "screenshot": {
            const res = await tab.screenshot({
              ...(cmd.fullPage !== undefined ? { fullPage: cmd.fullPage } : {}),
              ...(cmd.format !== undefined ? { format: cmd.format } : {}),
              ...(cmd.quality !== undefined ? { quality: cmd.quality } : {}),
            });
            return {
              kind: "screenshot",
              mime: res.format === "jpeg" ? "image/jpeg" : "image/png",
              width: res.width,
              height: res.height,
              dataBase64: res.dataBase64,
            };
          }
          case "console": {
            const rawEntries = tab.console({
              ...(cmd.limit !== undefined ? { limit: cmd.limit } : {}),
              ...(cmd.level !== undefined ? { level: cmd.level } : {}),
            });
            // The viewer requests 20 entries. Bound page-controlled strings
            // before JSON encoding, including escaping, on the SSH connection.
            const display = (value: string) =>
              actor === "human" && value.length > 4096
                ? value.slice(0, 4095) + "…"
                : value;
            const entries: BrowserConsoleEntry[] = [];
            for (const entry of rawEntries) {
              entries.push({
                level: mapConsoleLevel(entry.level),
                text: display(entry.text),
                timestamp: entry.timestamp,
                ...(entry.url !== undefined ? { url: display(entry.url) } : {}),
                ...(entry.lineNumber !== undefined
                  ? { lineNumber: entry.lineNumber }
                  : {}),
              });
            }
            return {
              kind: "console",
              entries,
              droppedCount: tab.consoleDroppedCount(),
            };
          }
          case "network": {
            const rawEntries = await tab.network({
              ...(cmd.limit !== undefined ? { limit: cmd.limit } : {}),
              ...(cmd.includeBody !== undefined
                ? { includeBody: cmd.includeBody }
                : {}),
            });
            const entries: BrowserNetworkEntry[] = [];
            for (const entry of rawEntries) {
              entries.push({
                requestId: entry.requestId,
                url: entry.url,
                method: entry.method,
                ...(entry.resourceType !== undefined
                  ? { resourceType: entry.resourceType }
                  : {}),
                ...(entry.status !== undefined ? { status: entry.status } : {}),
                ...(entry.statusText !== undefined
                  ? { statusText: entry.statusText }
                  : {}),
                ...(entry.mimeType !== undefined
                  ? { mimeType: entry.mimeType }
                  : {}),
                requestHeaders: entry.requestHeaders,
                responseHeaders: entry.responseHeaders,
                ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
                ...(entry.errorText !== undefined
                  ? { errorText: entry.errorText }
                  : {}),
                timestamp: entry.startedAt,
                ...(entry.finishedAt !== undefined
                  ? {
                      durationMs: Math.max(
                        0,
                        entry.finishedAt - entry.startedAt,
                      ),
                    }
                  : {}),
                ...(entry.responseBody !== undefined
                  ? { responseBody: entry.responseBody }
                  : {}),
              });
            }
            return {
              kind: "network",
              entries,
              droppedCount: tab.networkDroppedCount(),
            };
          }
          case "click": {
            let target: ElementTarget | null = null;
            if (cmd.ref !== undefined && cmd.ref.trim().length > 0) {
              target = cmd.ref;
            } else if (cmd.x !== undefined && cmd.y !== undefined) {
              target = { x: cmd.x, y: cmd.y };
            }
            if (target === null) {
              throw new BrowserNodeRunnerError(
                "bad_request",
                "click requires either ref or both x and y coordinates.",
              );
            }
            let button: "left" | "middle" | "right" = "left";
            if (cmd.button !== undefined) {
              if (
                cmd.button !== "left" &&
                cmd.button !== "middle" &&
                cmd.button !== "right"
              ) {
                throw new BrowserNodeRunnerError(
                  "bad_request",
                  `Unsupported click button "${cmd.button}".`,
                );
              }
              button = cmd.button;
            }
            const res = await tab.click(target, {
              actor,
              button,
              ...(cmd.clickCount !== undefined
                ? { clickCount: cmd.clickCount }
                : {}),
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "fill": {
            const res = await tab.fill(cmd.ref, cmd.value, { actor });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "type": {
            const typed = await tab.type(cmd.ref, cmd.text, { actor });
            let effects = toContractEffects(typed.effects);
            if (cmd.submit === true) {
              const submitted = await tab.press("Enter", { actor });
              effects = mergeContractEffects(
                effects,
                toContractEffects(submitted.effects),
              );
            }
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects,
            };
          }
          case "press": {
            const res = await tab.press(cmd.key, {
              actor,
              modifiers: modifierBitmask(cmd.modifiers),
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "select": {
            const res = await tab.select(cmd.ref, cmd.values, { actor });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "scroll": {
            const res = await tab.scroll({
              actor,
              ...(cmd.ref !== undefined ? { target: cmd.ref } : {}),
              ...(cmd.deltaX !== undefined ? { deltaX: cmd.deltaX } : {}),
              ...(cmd.deltaY !== undefined ? { deltaY: cmd.deltaY } : {}),
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "upload": {
            if (!allowUpload) {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                "Workspace file uploads are not permitted on this browser node.",
              );
            }
            if (cmd.paths.length === 0) {
              throw new BrowserNodeRunnerError(
                "bad_request",
                "upload requires at least one file path.",
              );
            }
            const effectiveRoot = tracked.workspaceRoot ?? params.workspaceRoot;
            if (
              effectiveRoot === undefined ||
              effectiveRoot.trim().length === 0
            ) {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                "upload requires a workspace root bound to this node.",
              );
            }
            const resolvedPaths = cmd.paths.map((item) =>
              isAbsolute(item) ? item : resolvePath(effectiveRoot, item),
            );
            const res = await tab.upload(cmd.ref, resolvedPaths, {
              actor,
              allowedRoots: [effectiveRoot],
            });
            return {
              kind: "action",
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "wait": {
            const clampedTimeout =
              cmd.timeoutMs !== undefined
                ? Math.min(
                    Math.max(0, Math.floor(cmd.timeoutMs)),
                    BROWSER_MAX_WAIT_TIMEOUT_MS,
                  )
                : undefined;
            const res = await tab.wait({
              actor,
              ...(cmd.text !== undefined ? { text: cmd.text } : {}),
              ...(cmd.url !== undefined ? { url: cmd.url } : {}),
              ...(cmd.selector !== undefined ? { selector: cmd.selector } : {}),
              ...(cmd.networkIdle !== undefined
                ? { networkIdle: cmd.networkIdle }
                : {}),
              ...(clampedTimeout !== undefined
                ? { timeoutMs: clampedTimeout }
                : {}),
            });
            return {
              kind: "wait",
              matched: true,
              state: toBrowserTabState(
                tab.info(),
                tab.currentViewport(),
                now(),
              ),
              effects: toContractEffects(res.effects),
            };
          }
          case "evaluate": {
            if (cmd.expression.length > BROWSER_MAX_EVALUATE_CHARS) {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                `Evaluate expression exceeds ${String(BROWSER_MAX_EVALUATE_CHARS)} character limit.`,
              );
            }
            const res = await tab.evaluate(cmd.expression, { actor });
            if (res.exception !== undefined) {
              throw new BrowserNodeRunnerError(
                "runtime_error",
                `Evaluate threw: ${res.exception}`,
              );
            }
            return { kind: "evaluate", value: res.value };
          }
          case "input": {
            if (actor !== "human") {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                "Direct browser input events require a human actor.",
              );
            }
            return await executeInputEvent(tab, cmd.event);
          }
          case "control": {
            if (actor !== "human") {
              throw new BrowserNodeRunnerError(
                "browser_policy_denied",
                "Browser takeover and secretTaint controls require a human actor.",
              );
            }
            const action = cmd.action;
            switch (action.kind) {
              case "takeover": {
                if (!tab.secretTaint()) {
                  tab.setController("human");
                }
                break;
              }
              case "release": {
                tab.setSecretTaint(false);
                tab.setController("idle");
                break;
              }
              case "secretTaint": {
                if (action.enabled) {
                  tab.setController("human");
                  tab.setSecretTaint(true);
                } else {
                  tab.setSecretTaint(false);
                }
                break;
              }
              default: {
                const unreachable: never = action;
                return unreachable;
              }
            }
            const info = tab.info();
            return {
              kind: "action",
              state: toBrowserTabState(info, tab.currentViewport(), now()),
              effects: emptyEffects(info.url, info.title),
            };
          }
          case "setViewport": {
            if (actor === "agent") {
              if (tab.secretTaint()) {
                throw new BrowserNodeRunnerError(
                  "browser_policy_denied",
                  "Agent cannot change viewport while secret taint is active.",
                );
              }
              if (tab.controller() === "human") {
                throw new BrowserNodeRunnerError(
                  "browser_control_conflict",
                  "Agent cannot change viewport while human is in control.",
                );
              }
            }
            if (!fitsBrowserViewport(cmd.viewport)) {
              throw new BrowserNodeRunnerError(
                "bad_request",
                "Viewport dimensions or dpr exceed allowed bounds.",
              );
            }
            await tab.setViewport(cmd.viewport);
            const info = tab.info();
            return {
              kind: "action",
              state: toBrowserTabState(info, tab.currentViewport(), now()),
              effects: emptyEffects(info.url, info.title),
            };
          }
          case "readDownload": {
            if (actor === "agent") {
              if (tab.secretTaint()) {
                throw new BrowserNodeRunnerError(
                  "browser_policy_denied",
                  "Agent cannot read downloads while secret taint is active.",
                );
              }
              if (tab.controller() === "human") {
                throw new BrowserNodeRunnerError(
                  "browser_control_conflict",
                  "Agent cannot read downloads while human is in control.",
                );
              }
            }
            const clampedMax = Math.max(
              1,
              Math.min(BROWSER_DOWNLOAD_CHUNK_BYTES, Math.floor(cmd.maxBytes)),
            );
            const chunk = await tracked.engineEntry.engine.readDownloadChunk(
              cmd.downloadId,
              cmd.offset,
              clampedMax,
              cmd.discardOnEof === true,
              { expectedTabId: tracked.browserId, actor },
            );
            return {
              kind: "downloadChunk",
              downloadId: chunk.downloadId,
              dataBase64: chunk.dataBase64,
              totalBytes: chunk.totalBytes,
              eof: chunk.eof,
            };
          }
          case "discardDownload": {
            if (actor === "agent") {
              if (tab.secretTaint()) {
                throw new BrowserNodeRunnerError(
                  "browser_policy_denied",
                  "Agent cannot discard downloads while secret taint is active.",
                );
              }
              if (tab.controller() === "human") {
                throw new BrowserNodeRunnerError(
                  "browser_control_conflict",
                  "Agent cannot discard downloads while human is in control.",
                );
              }
            }
            await tracked.engineEntry.engine.discardDownload(cmd.downloadId, {
              expectedTabId: tracked.browserId,
            });
            const info = tab.info();
            return {
              kind: "action",
              state: toBrowserTabState(info, tab.currentViewport(), now()),
              effects: emptyEffects(info.url, info.title),
            };
          }
          default: {
            const unreachable: never = cmd;
            return unreachable;
          }
        }
      } catch (error: unknown) {
        throw wrapRunnerError(error);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
      }
    },

    async streamAttach(
      params: BrowserNodeStreamAttachParams & {
        readonly ownerId?: string | number;
      },
    ): Promise<BrowserNodeStreamAttachReply> {
      const tracked = requireTab(params.browserId);
      if (!fitsBrowserViewport(params.viewport)) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Viewport dimensions or dpr exceed allowed bounds.",
        );
      }
      const maxFrameBytes = Math.min(
        BROWSER_MAX_FRAME_BYTES,
        Math.max(
          16,
          Math.floor(params.maxFrameBytes ?? BROWSER_MAX_FRAME_BYTES),
        ),
      );
      const tab = tracked.engineEntry.engine.getTab(tracked.browserId);

      if (tracked.viewers.has(params.viewerId)) {
        tracked.viewers.delete(params.viewerId);
        try {
          await tab.detachScreencast(params.viewerId);
        } catch {
          // Ignore prior detach error
        }
      }

      const viewer: ViewerRecord = {
        viewerId: params.viewerId,
        ownerId: params.ownerId,
        maxFrameBytes,
        lastSentSeq: 0,
        awaitingAckSeq: null,
        deferredFrame: null,
      };
      tracked.viewers.set(params.viewerId, viewer);
      tracked.engineEntry.lastActiveAt = now();
      unattendedSince = null;

      try {
        await tab.attachScreencast(params.viewerId, {
          viewport: params.viewport,
          onFrame: (frame): void => {
            deliverFrameToViewer(tracked, viewer, frame);
          },
        });
      } catch (error: unknown) {
        if (tracked.viewers.get(params.viewerId) === viewer) {
          tracked.viewers.delete(params.viewerId);
        }
        throw wrapRunnerError(error);
      }

      // If viewer was detached (e.g. client disconnected) while attachScreencast was in flight,
      // stop screencast only when no newer attach replaced this viewerId.
      if (tracked.viewers.get(params.viewerId) !== viewer) {
        if (!tracked.viewers.has(params.viewerId)) {
          try {
            await tab.detachScreencast(params.viewerId);
          } catch {
            // Ignore detach race
          }
        }
        throw new BrowserNodeRunnerError(
          "browser_unavailable",
          `Viewer "${params.viewerId}" detached while attaching screencast.`,
        );
      }

      const state = toBrowserTabState(tab.info(), tab.currentViewport(), now());
      return {
        state,
        lastSeq: viewer.lastSentSeq,
        maxFrameBytes,
        ackWindow: BROWSER_STREAM_ACK_WINDOW,
      };
    },

    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      const tracked = requireTab(params.browserId);
      const existed = tracked.viewers.delete(params.viewerId);
      if (!existed) {
        return { detached: false };
      }
      try {
        await tracked.engineEntry.engine
          .getTab(tracked.browserId)
          .detachScreencast(params.viewerId);
      } catch {
        // Tab may have closed concurrently
      }
      return { detached: true };
    },

    streamAck(
      params: BrowserNodeStreamAckParams & {
        readonly ownerId?: string | number;
      },
    ): BrowserNodeStreamAckReply {
      const tracked = requireTab(params.browserId);
      const viewer = tracked.viewers.get(params.viewerId);
      if (viewer === undefined) {
        return { ok: false };
      }
      if (
        params.ownerId !== undefined &&
        viewer.ownerId !== undefined &&
        viewer.ownerId !== params.ownerId
      ) {
        return { ok: false };
      }
      if (viewer.awaitingAckSeq === params.seq) {
        viewer.awaitingAckSeq = null;
      }
      try {
        tracked.engineEntry.engine
          .getTab(tracked.browserId)
          .ackScreencastFrame(params.viewerId, params.seq);
      } catch {
        return { ok: false };
      }
      return { ok: true };
    },

    flushDeferredFrames(ownerId?: string | number): void {
      for (const tracked of tabs.values()) {
        for (const viewer of tracked.viewers.values()) {
          if (ownerId !== undefined && viewer.ownerId !== ownerId) {
            continue;
          }
          const deferred = viewer.deferredFrame;
          if (deferred !== null) {
            deliverFrameToViewer(tracked, viewer, deferred);
          }
        }
      }
    },

    async detachOwner(ownerId: string | number): Promise<void> {
      const detachTasks: Promise<void>[] = [];
      for (const tracked of tabs.values()) {
        const viewersSnapshot = [...tracked.viewers.values()];
        for (const viewer of viewersSnapshot) {
          if (viewer.ownerId !== ownerId) {
            continue;
          }
          tracked.viewers.delete(viewer.viewerId);
          detachTasks.push(
            (async (): Promise<void> => {
              try {
                await tracked.engineEntry.engine
                  .getTab(tracked.browserId)
                  .detachScreencast(viewer.viewerId);
              } catch {
                // Ignore disconnect races
              }
            })(),
          );
        }
      }
      await Promise.allSettled(detachTasks);
    },

    async tick(nowMs: number, attended: boolean): Promise<void> {
      const engineEntries = [...engines.entries()];
      for (const [key, entry] of engineEntries) {
        if (entry.launchingCount > 0 || hasTabsForEngine(entry)) {
          continue;
        }
        if (!entry.engine.isRunning()) {
          engines.delete(key);
          continue;
        }
        // Close idle attach CDP connections once idle timeout elapses (never kills external Chrome).
        if (
          entry.mode === "attach" &&
          browserIdleTimeoutMs > 0 &&
          nowMs - entry.lastActiveAt >= browserIdleTimeoutMs
        ) {
          engines.delete(key);
          try {
            await entry.engine.close();
          } catch {
            // Ignore shutdown races
          }
        }
      }

      const anyRunning = [...engines.values()].some(
        (entry) => entry.launchingCount > 0 || entry.engine.isRunning(),
      );
      if (attended || (tabs.size === 0 && !anyRunning)) {
        unattendedSince = null;
        return;
      }
      unattendedSince ??= nowMs;
      if (unattendedMs > 0 && nowMs - unattendedSince >= unattendedMs) {
        await closeAll("idle_timeout");
      }
    },

    async sweepIdleTabs(): Promise<readonly string[]> {
      const reaped: string[] = [];
      const engineSnapshot = [...engines.values()];
      for (const entry of engineSnapshot) {
        if (entry.engine.isClosed()) {
          continue;
        }
        try {
          const ids = await entry.engine.sweepIdleTabs();
          reaped.push(...ids);
        } catch {
          // Ignore individual engine sweep failure
        }
      }
      return reaped;
    },

    hasTab(browserId: string): boolean {
      return tabs.has(browserId);
    },

    hasLiveTabs(): boolean {
      return tabs.size > 0;
    },

    hasInFlightCommands(): boolean {
      return inFlightCommands > 0;
    },

    status(): BrowserNodeRunnerStatus {
      let viewers = 0;
      for (const tab of tabs.values()) {
        viewers += tab.viewers.size;
      }
      return {
        activeTabs: tabs.size,
        engines: engines.size,
        viewers,
        inFlightCommands,
      };
    },

    closeAll,

    async dispose(): Promise<void> {
      disposed = true;
      await closeAll("workspace_closed");
    },
  };
}
