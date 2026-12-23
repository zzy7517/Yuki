/**
 * Browser execution node adapters (`host`, `ssh`, `client`) used by `BrowserNodeRegistry` and
 * `TaskBrowsers`. Implemented as closure-backed factory functions to stay small, modular, and
 * strictly oxlint-clean (`max-classes-per-file`).
 */
import {
  BrowserEngine,
  isBrowserEngineError,
  type ActionEffects,
  type BrowserContextSpec,
  type BrowserDoctorReport,
  type BrowserEngineError,
  type BrowserEngineErrorCode,
  type BrowserEngineOptions,
  type ConsoleEntry,
  type DiagnosticIssue,
  type EngineEvent,
  type HumanInputEvent,
  type ManagedLaunchOptions,
  type NetworkEntry,
  type ScreencastFrame,
  type TabInfo,
} from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_DOWNLOAD_CHUNK_BYTES,
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_EVALUATE_CHARS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  BROWSER_STREAM_ACK_WINDOW,
  browserHostCommandTarget,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserActionCommandResult,
  type BrowserActionEffects,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserControlSnapshot,
  type BrowserControlState,
  type BrowserDiagnostic,
  type BrowserDiagnosticCode,
  type BrowserDownloadState,
  type BrowserErrorCode,
  type BrowserHostArgs,
  type BrowserHostCommand,
  type BrowserHostCommandEvent,
  type BrowserHostCommandResult,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserNetworkEntry,
  type BrowserNodeCapabilities,
  type BrowserNodeCloseParams,
  type BrowserNodeCloseReply,
  type BrowserNodeCommandParams,
  type BrowserNodeKind,
  type BrowserNodeOpenParams,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeParams,
  type BrowserNodeProbeReply,
  type BrowserNodeStatus,
  type BrowserNodeStreamAckParams,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachParams,
  type BrowserNodeStreamDetachReply,
  type BrowserNodeView,
  type BrowserProfileView,
  type BrowserProtocolError,
  type BrowserSelectOption,
  type BrowserTabState,
  type BrowserViewport,
  type WorkspaceBrowserClosedEvent,
  type WorkspaceBrowserDialogEvent,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserFrameEvent,
  type WorkspaceBrowserSelectPopupEvent,
  type WorkspaceBrowserStateEvent,
} from "@yuki/client-contracts";
import type {
  BrowserMethodName,
  DaemonNotificationName,
  ParamsOf,
  ReplyOf,
} from "@yuki/remote/protocol";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve as resolvePath } from "node:path";
import process from "node:process";
import type { Wire } from "../pipe/wire-service";
import { Refusal } from "../wire";

export const DEFAULT_MAX_TABS_PER_SCOPE = 5;
export const DEFAULT_MAX_TOTAL_TABS = 16;
export const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;
export const DEFAULT_ATTACH_PORT = 9222;
export const DEFAULT_CLIENT_COMMAND_TIMEOUT_MS = 30_000;

export interface BrowserNodeEventSink {
  onFrame(nodeId: string, event: WorkspaceBrowserFrameEvent): void;
  onState(nodeId: string, event: WorkspaceBrowserStateEvent): void;
  onDialog(nodeId: string, event: WorkspaceBrowserDialogEvent): void;
  onSelectPopup(nodeId: string, event: WorkspaceBrowserSelectPopupEvent): void;
  onDownload(nodeId: string, event: WorkspaceBrowserDownloadEvent): void;
  onClosed(nodeId: string, event: WorkspaceBrowserClosedEvent): void;
  onPopupOpened(
    nodeId: string,
    opened: BrowserNodeOpenReply & { readonly scope: string },
  ): void;
}

export interface BrowserNodeOpenInput extends BrowserNodeOpenParams {
  /** Host-resolved workspace root for upload `realpath` containment (never from wire). */
  readonly workspaceRoot?: string;
}

export interface BrowserNodeAdapter {
  readonly nodeId: string;
  readonly kind: BrowserNodeKind;
  readonly label: string;
  /** Optional host/SSH aliases (e.g. `MacBook-Pro-96`) accepted by explicit node selectors. */
  readonly aliases?: readonly string[];
  readonly machineId?: string;
  readonly platform: string;
  readonly arch: string;
  readonly ownerSocketId?: number | undefined;
  status(): BrowserNodeStatus;
  capabilities(): BrowserNodeCapabilities;
  view(isWorkspaceDefault: boolean): BrowserNodeView;
  probe(params?: BrowserNodeProbeParams): Promise<BrowserNodeProbeReply>;
  open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply>;
  close(params: BrowserNodeCloseParams): Promise<BrowserNodeCloseReply>;
  command(
    params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
  ): Promise<BrowserCommandResult>;
  streamAttach(
    params: BrowserNodeStreamAttachParams,
  ): Promise<BrowserNodeStreamAttachReply>;
  streamDetach(
    params: BrowserNodeStreamDetachParams,
  ): Promise<BrowserNodeStreamDetachReply>;
  streamAck(
    params: BrowserNodeStreamAckParams,
  ): Promise<BrowserNodeStreamAckReply>;
  sweepIdleTabs?(): Promise<readonly string[]>;
  dispose?(): Promise<void> | void;
}

export interface ClientBrowserNodeHandle extends BrowserNodeAdapter {
  hasTab(browserId: string): boolean;
  noteTabClosed(browserId: string): void;
  resolveReply(
    commandId: string,
    reply:
      | { readonly ok: true; readonly result: BrowserHostCommandResult }
      | { readonly ok: false; readonly error: BrowserProtocolError },
  ): boolean;
}

/**
 * Clean transport interface for W2-3 (`apps/remote` SSH browser nodes) to plug online SSH
 * machines directly into `BrowserNodeRegistry.registerSshNode(...)`.
 */
export interface SshBrowserRpcClient {
  readonly machineId: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly platform: string;
  readonly arch: string;
  isOnline(): boolean;
  request<M extends BrowserMethodName>(
    method: M,
    params: ParamsOf<M>,
    timeoutMs?: number,
  ): Promise<ReplyOf<M>>;
  onNotification(
    handler: (
      method: DaemonNotificationName,
      params: Record<string, unknown>,
    ) => void,
  ): () => void;
}

export interface LocalHostEngineFactoryInput {
  readonly mode: BrowserBackendMode;
  readonly attachPort?: number;
  readonly onEvent: (event: EngineEvent) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function controlSnapshotOf(
  control: BrowserControlState,
  activeAgentLabel?: string,
): BrowserControlSnapshot {
  if (control === "secretTaint") {
    return { control: "secretTaint", secretTaint: true };
  }
  if (control === "agent") {
    return {
      control: "agent",
      secretTaint: false,
      ...(activeAgentLabel !== undefined && activeAgentLabel !== ""
        ? { activeAgentLabel }
        : {}),
    };
  }
  return { control, secretTaint: false };
}

function controlStateOfTabInfo(info: TabInfo): BrowserControlState {
  if (info.secretTaint) {
    return "secretTaint";
  }
  return info.controller;
}

function mapEngineErrorCode(code: BrowserEngineErrorCode): BrowserErrorCode {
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
    case "HUMAN_IN_CONTROL":
      return "browser_control_conflict";
    case "TAB_LIMIT_EXCEEDED":
      return "browser_limit_reached";
    case "CDP_TIMEOUT":
    case "WAIT_TIMEOUT":
      return "browser_timeout";
    case "ATTACH_INVALID_TARGET":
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

export function toBrowserRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) {
    return error;
  }
  if (isBrowserEngineError(error)) {
    const engineErr: BrowserEngineError = error;
    return new Refusal(mapEngineErrorCode(engineErr.code), engineErr.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Refusal("runtime_error", message);
}

function protocolErrorToRefusal(err: BrowserProtocolError): Refusal {
  return new Refusal(err.code, err.message);
}

function modifierBitmask(modifiers?: BrowserInputModifiers): number {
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

function mapEffects(effects: ActionEffects): BrowserActionEffects {
  return {
    urlChanged: effects.urlChanged,
    url: effects.url,
    title: effects.title,
    newConsoleErrors: effects.newConsoleErrors,
    ...(effects.loadError !== null ? { loadError: effects.loadError } : {}),
    dialogsHandled: effects.dialogsHandled.map((dialog) => ({
      dialogType: dialog.type,
      message: dialog.message,
      accepted: dialog.accepted,
    })),
    openedTabIds: effects.openedTabIds,
  };
}

function mapConsoleLevel(level: ConsoleEntry["level"]): BrowserConsoleLevel {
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

function mapConsoleEntry(entry: ConsoleEntry): BrowserConsoleEntry {
  return {
    level: mapConsoleLevel(entry.level),
    text: entry.text,
    timestamp: entry.timestamp,
    ...(entry.url !== undefined ? { url: entry.url } : {}),
    ...(entry.lineNumber !== undefined ? { lineNumber: entry.lineNumber } : {}),
  };
}

function mapNetworkEntry(entry: NetworkEntry): BrowserNetworkEntry {
  return {
    requestId: entry.requestId,
    url: entry.url,
    method: entry.method,
    ...(entry.resourceType !== undefined
      ? { resourceType: entry.resourceType }
      : {}),
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.statusText !== undefined ? { statusText: entry.statusText } : {}),
    ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
    requestHeaders: entry.requestHeaders,
    responseHeaders: entry.responseHeaders,
    ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
    ...(entry.errorText !== undefined ? { errorText: entry.errorText } : {}),
    timestamp: entry.startedAt,
    ...(entry.finishedAt !== undefined
      ? { durationMs: Math.max(0, entry.finishedAt - entry.startedAt) }
      : {}),
    ...(entry.responseBody !== undefined
      ? { responseBody: entry.responseBody }
      : {}),
  };
}

function mapDiagnosticCode(
  code: DiagnosticIssue["code"],
): BrowserDiagnosticCode {
  switch (code) {
    case "BROWSER_MISSING":
    case "VERSION_CHECK_FAILED":
      return "chromium_missing";
    case "MISSING_ZH_FONTS":
      return "missing_cjk_fonts";
    case "SANDBOX_HINT":
      return "sandbox_restricted";
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

function mapDoctorDiagnostics(
  report: BrowserDoctorReport,
): readonly BrowserDiagnostic[] {
  return report.issues.map((issue) => ({
    code: mapDiagnosticCode(issue.code),
    severity: issue.severity === "error" ? "error" : "warning",
    message:
      issue.hint !== undefined && issue.hint.length > 0
        ? `${issue.message} (${issue.hint})`
        : issue.message,
  }));
}

function mapEngineCloseReason(
  reason: Extract<EngineEvent, { type: "tabClosed" }>["reason"],
): BrowserCloseReason {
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

function profileToContextSpec(profile: BrowserProfileView): BrowserContextSpec {
  if (profile.kind === "incognito") {
    return "incognito";
  }
  if (profile.name === BROWSER_DEFAULT_PROFILE) {
    return "default";
  }
  return { isolated: profile.name };
}

function contextKeyToProfile(contextKey: string): BrowserProfileView {
  if (contextKey === "default") {
    return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
  }
  if (contextKey.startsWith("isolated:")) {
    const name = contextKey.slice("isolated:".length);
    return name.length > 0
      ? { kind: "named", name }
      : { kind: "named", name: BROWSER_DEFAULT_PROFILE };
  }
  return { kind: "incognito" };
}

function parseControlSnapshot(
  raw: Record<string, unknown>,
): BrowserControlSnapshot | null {
  const control = raw.control;
  const secretTaint = raw.secretTaint;
  if (control === "secretTaint" && secretTaint === true) {
    return { control: "secretTaint", secretTaint: true };
  }
  if ((control === "idle" || control === "human") && secretTaint === false) {
    return { control, secretTaint: false };
  }
  if (control === "agent" && secretTaint === false) {
    return {
      control: "agent",
      secretTaint: false,
      ...(typeof raw.activeAgentLabel === "string"
        ? { activeAgentLabel: raw.activeAgentLabel }
        : {}),
    };
  }
  return null;
}

function parseViewport(raw: unknown): BrowserViewport | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.width !== "number" ||
    typeof raw.height !== "number" ||
    typeof raw.dpr !== "number"
  ) {
    return null;
  }
  const viewport: BrowserViewport = {
    width: raw.width,
    height: raw.height,
    dpr: raw.dpr,
  };
  return fitsBrowserViewport(viewport) ? viewport : null;
}

function parseTabState(raw: Record<string, unknown>): BrowserTabState | null {
  const snap = parseControlSnapshot(raw);
  const viewport = parseViewport(raw.viewport);
  if (
    snap === null ||
    viewport === null ||
    typeof raw.browserId !== "string" ||
    typeof raw.url !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.loading !== "boolean" ||
    typeof raw.canGoBack !== "boolean" ||
    typeof raw.canGoForward !== "boolean" ||
    typeof raw.consoleErrorCount !== "number" ||
    typeof raw.viewerCount !== "number" ||
    typeof raw.updatedAt !== "number"
  ) {
    return null;
  }
  return {
    ...snap,
    browserId: raw.browserId,
    url: raw.url,
    title: raw.title,
    loading: raw.loading,
    canGoBack: raw.canGoBack,
    canGoForward: raw.canGoForward,
    consoleErrorCount: raw.consoleErrorCount,
    viewport,
    viewerCount: raw.viewerCount,
    updatedAt: raw.updatedAt,
  };
}

function parseCloseReason(value: unknown): BrowserCloseReason | null {
  switch (value) {
    case "user_closed":
    case "agent_closed":
    case "idle_timeout":
    case "evicted_lru":
    case "node_disconnected":
    case "process_exited":
    case "workspace_closed":
    case "error":
      return value;
    default:
      return null;
  }
}

function parseDownloadState(value: unknown): BrowserDownloadState | null {
  switch (value) {
    case "started":
    case "completed":
    case "canceled":
    case "failed":
      return value;
    default:
      return null;
  }
}

function parseSelectPopupNotification(
  params: Record<string, unknown>,
): WorkspaceBrowserSelectPopupEvent | null {
  const browserId =
    typeof params.browserId === "string" ? params.browserId : "";
  const popupId = typeof params.popupId === "string" ? params.popupId : "";
  if (
    browserId === "" ||
    popupId === "" ||
    !isRecord(params.bounds) ||
    !Array.isArray(params.options)
  ) {
    return null;
  }
  const bx = params.bounds.x;
  const by = params.bounds.y;
  const bw = params.bounds.width;
  const bh = params.bounds.height;
  if (
    typeof bx !== "number" ||
    typeof by !== "number" ||
    typeof bw !== "number" ||
    typeof bh !== "number"
  ) {
    return null;
  }
  const options: BrowserSelectOption[] = [];
  for (const item of params.options) {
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
    bounds: { x: bx, y: by, width: bw, height: bh },
    multiple: params.multiple === true,
    options,
  };
}

function parseDownloadNotification(
  params: Record<string, unknown>,
): WorkspaceBrowserDownloadEvent | null {
  const browserId =
    typeof params.browserId === "string" ? params.browserId : "";
  const downloadId =
    typeof params.downloadId === "string" ? params.downloadId : "";
  const filename = typeof params.filename === "string" ? params.filename : "";
  const state = parseDownloadState(params.state);
  if (
    browserId === "" ||
    downloadId === "" ||
    filename === "" ||
    state === null
  ) {
    return null;
  }
  return {
    kind: "download",
    browserId,
    downloadId,
    filename,
    ...(typeof params.url === "string" ? { url: params.url } : {}),
    state,
    ...(typeof params.receivedBytes === "number"
      ? { receivedBytes: params.receivedBytes }
      : {}),
    ...(typeof params.totalBytes === "number"
      ? { totalBytes: params.totalBytes }
      : {}),
    ...(typeof params.message === "string" ? { message: params.message } : {}),
  };
}

/* ----------------------------------------------------- Local host node */

interface LocalTabBinding {
  readonly engine: BrowserEngine;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  viewport: BrowserViewport;
  readonly lastSeqByViewer: Map<string, number>;
}

export function createLocalBrowserNode(options: {
  readonly machineId: string;
  readonly label: string;
  readonly dataDir: string;
  readonly now: () => number;
  readonly sink: BrowserNodeEventSink;
  readonly maxTabsPerScope: number;
  readonly maxTotalTabs: number;
  readonly tabIdleTimeoutMs: number;
  readonly browserIdleTimeoutMs: number;
  readonly tabSweepIntervalMs: number;
  readonly managedLaunch?: ManagedLaunchOptions | undefined;
  readonly platform?: BrowserEngineOptions["platform"] | undefined;
  readonly arch?: string | undefined;
  readonly createLocalEngine?:
    | ((input: LocalHostEngineFactoryInput) => BrowserEngine)
    | undefined;
}): BrowserNodeAdapter {
  const nodeId = `host:${options.machineId}`;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  let managedEngine: BrowserEngine | null = null;
  const attachEngines = new Map<number, BrowserEngine>();
  const tabs = new Map<string, LocalTabBinding>();
  const openingManagedTabIds = new Set<string>();
  let lastProbe: BrowserNodeProbeReply | null = null;
  let disposed = false;

  const capabilities = (): BrowserNodeCapabilities => ({
    managed: true,
    attach: true,
    headless: true,
    persistentProfiles: true,
    maxTabs: options.maxTotalTabs,
    maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
  });

  const status = (): BrowserNodeStatus => {
    if (disposed) {
      return "offline";
    }
    if (lastProbe !== null && !lastProbe.available) {
      return "unavailable";
    }
    return "ready";
  };

  const toTabState = (
    info: TabInfo,
    viewport: BrowserViewport,
  ): BrowserTabState => {
    const control = controlStateOfTabInfo(info);
    return {
      ...controlSnapshotOf(control),
      browserId: info.tabId,
      url: info.url,
      title: info.title,
      loading: info.loading,
      canGoBack: info.canGoBack,
      canGoForward: info.canGoForward,
      consoleErrorCount: info.consoleErrorCount,
      viewport,
      viewerCount: info.viewerCount,
      updatedAt: options.now(),
    };
  };

  const actionResult = (
    binding: LocalTabBinding,
    tabId: string,
    effects: ActionEffects,
  ): BrowserActionCommandResult => ({
    kind: "action",
    state: toTabState(binding.engine.getTab(tabId).info(), binding.viewport),
    effects: mapEffects(effects),
  });

  const requireTab = (browserId: string): LocalTabBinding => {
    const binding = tabs.get(browserId);
    if (binding === undefined) {
      throw new Refusal(
        "unknown_browser",
        `Browser tab "${browserId}" does not exist on local node`,
      );
    }
    return binding;
  };

  const handleEngineEvent = (
    event: EngineEvent,
    engine: BrowserEngine,
    mode: BrowserBackendMode,
  ): void => {
    if (disposed) {
      return;
    }
    switch (event.type) {
      case "tabOpened": {
        if (
          tabs.has(event.tab.tabId) ||
          openingManagedTabIds.has(event.tab.tabId)
        ) {
          return;
        }
        const profile = contextKeyToProfile(event.tab.contextKey);
        const viewport = BROWSER_DEFAULT_VIEWPORT;
        tabs.set(event.tab.tabId, {
          engine,
          mode,
          profile,
          viewport,
          lastSeqByViewer: new Map(),
        });
        options.sink.onPopupOpened(nodeId, {
          browserId: event.tab.tabId,
          scope: event.tab.scope,
          mode,
          profile,
          state: toTabState(event.tab, viewport),
          startedAt: event.tab.createdAt,
        });
        return;
      }
      case "tabStateChanged": {
        const binding = tabs.get(event.tab.tabId);
        if (binding === undefined) {
          return;
        }
        options.sink.onState(nodeId, {
          kind: "state",
          state: toTabState(event.tab, binding.viewport),
        });
        return;
      }
      case "selectPopup": {
        if (!tabs.has(event.tabId)) {
          return;
        }
        options.sink.onSelectPopup(nodeId, {
          kind: "selectPopup",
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
        options.sink.onDownload(nodeId, {
          kind: "download",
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
        tabs.delete(event.tabId);
        options.sink.onClosed(nodeId, {
          kind: "closed",
          browserId: event.tabId,
          reason: mapEngineCloseReason(event.reason),
        });
        break;
      }
      case "browserStarted":
      case "browserStopped":
        break;
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  };

  const ensureManagedEngine = (): BrowserEngine => {
    if (managedEngine !== null && !managedEngine.isClosed()) {
      return managedEngine;
    }
    const onEvent = (event: EngineEvent): void => {
      handleEngineEvent(event, engine, "managed");
    };
    const engine: BrowserEngine =
      options.createLocalEngine !== undefined
        ? options.createLocalEngine({ mode: "managed", onEvent })
        : new BrowserEngine({
            mode: "managed",
            managed: {
              dataDir: options.dataDir,
              profileName: BROWSER_DEFAULT_PROFILE,
              headless: true,
              ...options.managedLaunch,
            },
            limits: {
              maxPerScope: options.maxTabsPerScope,
              maxTotal: options.maxTotalTabs,
            },
            idle: {
              browserIdleTimeoutMs: options.browserIdleTimeoutMs,
              tabIdleTimeoutMs: options.tabIdleTimeoutMs,
              tabSweepIntervalMs: options.tabSweepIntervalMs,
            },
            now: options.now,
            ...(options.platform !== undefined
              ? { platform: options.platform }
              : {}),
            onEvent,
          });
    managedEngine = engine;
    return engine;
  };

  const ensureAttachEngine = (port: number): BrowserEngine => {
    const existing = attachEngines.get(port);
    if (existing !== undefined && !existing.isClosed()) {
      return existing;
    }
    const onEvent = (event: EngineEvent): void => {
      handleEngineEvent(event, engine, "attach");
    };
    const engine: BrowserEngine =
      options.createLocalEngine !== undefined
        ? options.createLocalEngine({
            mode: "attach",
            attachPort: port,
            onEvent,
          })
        : new BrowserEngine({
            mode: "attach",
            attach: { target: port },
            limits: {
              maxPerScope: options.maxTabsPerScope,
              maxTotal: options.maxTotalTabs,
            },
            idle: {
              browserIdleTimeoutMs: 0,
              tabIdleTimeoutMs: options.tabIdleTimeoutMs,
              tabSweepIntervalMs: options.tabSweepIntervalMs,
            },
            now: options.now,
            ...(options.platform !== undefined
              ? { platform: options.platform }
              : {}),
            onEvent,
          });
    attachEngines.set(port, engine);
    return engine;
  };

  const dispatchInput = async (
    binding: LocalTabBinding,
    tabId: string,
    event: BrowserInputEvent,
  ): Promise<string | undefined> => {
    const { engine } = binding;
    switch (event.kind) {
      case "mouse": {
        const mappedButton: "none" | "left" | "middle" | "right" | undefined =
          event.button === "none" ||
          event.button === "left" ||
          event.button === "middle" ||
          event.button === "right"
            ? event.button
            : undefined;
        const payload: HumanInputEvent = {
          kind: "mouse",
          action: event.action,
          x: event.x,
          y: event.y,
          ...(mappedButton !== undefined ? { button: mappedButton } : {}),
          ...(event.clickCount !== undefined
            ? { clickCount: event.clickCount }
            : {}),
          modifiers: modifierBitmask(event.modifiers),
        };
        await engine.dispatchHumanInput(tabId, payload);
        return undefined;
      }
      case "wheel": {
        await engine.dispatchHumanInput(tabId, {
          kind: "wheel",
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: modifierBitmask(event.modifiers),
        });
        return undefined;
      }
      case "key": {
        await engine.dispatchHumanInput(tabId, {
          kind: "key",
          action: event.action,
          key: event.key,
          ...(event.code !== undefined ? { code: event.code } : {}),
          ...(event.text !== undefined ? { text: event.text } : {}),
          modifiers: modifierBitmask(event.modifiers),
        });
        return undefined;
      }
      case "insertText": {
        await engine.dispatchHumanInput(tabId, {
          kind: "insertText",
          text: event.text,
        });
        return undefined;
      }
      case "clipboard": {
        const copied = await engine.clipboardAction(
          tabId,
          event.action,
          event.text,
        );
        return copied;
      }
      case "dialogResponse":
        return undefined;
      case "selectPopupResponse": {
        await engine.respondToSelectPopup(
          tabId,
          event.popupId,
          event.selectedIndices,
        );
        return undefined;
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  };

  return {
    nodeId,
    kind: "host",
    label: options.label,
    machineId: options.machineId,
    platform,
    arch,
    status,
    capabilities,
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      const probed = lastProbe;
      return {
        nodeId,
        kind: "host",
        label: options.label,
        machineId: options.machineId,
        platform,
        arch,
        status: status(),
        isWorkspaceDefault,
        defaultMode: probed?.defaultMode ?? "managed",
        supportedModes: probed?.supportedModes ?? ["managed", "attach"],
        ...(probed?.browserVersion !== undefined
          ? { browserVersion: probed.browserVersion }
          : {}),
        activeTabs: tabs.size,
        capabilities: probed?.capabilities ?? capabilities(),
        ...(probed !== null && probed.diagnostics.length > 0
          ? { diagnostics: probed.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      const engine = ensureManagedEngine();
      const report = await engine.probe();
      const diagnostics: BrowserDiagnostic[] = [
        ...mapDoctorDiagnostics(report),
      ];
      let attachReady = false;
      if (params?.checkAttachPort !== undefined) {
        if (!isValidLoopbackPort(params.checkAttachPort)) {
          diagnostics.push({
            code: "attach_non_loopback",
            severity: "error",
            message: `Invalid loopback attach port: ${String(params.checkAttachPort)}`,
          });
        } else {
          try {
            const response = await fetch(
              `http://127.0.0.1:${String(params.checkAttachPort)}/json/version`,
              { signal: AbortSignal.timeout(1500) },
            );
            attachReady = response.ok;
            if (!response.ok) {
              diagnostics.push({
                code: "attach_unreachable",
                severity: "warning",
                message: `Chrome attach endpoint 127.0.0.1:${String(params.checkAttachPort)} returned HTTP ${String(response.status)}`,
              });
            }
          } catch {
            diagnostics.push({
              code: "attach_unreachable",
              severity: "warning",
              message: `Chrome attach endpoint 127.0.0.1:${String(params.checkAttachPort)} is unreachable`,
            });
          }
        }
      }
      let defaultMode: BrowserBackendMode = "managed";
      if (!report.ok && attachReady) {
        defaultMode = "attach";
      }
      const reply: BrowserNodeProbeReply = {
        available: report.ok || attachReady,
        defaultMode,
        supportedModes: ["managed", "attach"],
        ...(report.version !== null ? { browserVersion: report.version } : {}),
        capabilities: capabilities(),
        activeTabs: tabs.size,
        diagnostics,
      };
      lastProbe = reply;
      return reply;
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      if (disposed) {
        throw new Refusal(
          "browser_unavailable",
          "Local browser node is closed",
        );
      }
      const mode: BrowserBackendMode = params.mode ?? "managed";
      const profile = resolveBrowserProfile(params.profile);
      if (profile === null) {
        throw new Refusal("bad_request", "Invalid browser profile name");
      }
      const viewport = params.viewport ?? BROWSER_DEFAULT_VIEWPORT;
      if (!fitsBrowserViewport(viewport)) {
        throw new Refusal("bad_request", "Invalid browser viewport");
      }
      if (params.url !== undefined && !isAllowedBrowserUrl(params.url)) {
        throw new Refusal(
          "browser_policy_denied",
          `Navigation URL is not allowed: ${params.url}`,
        );
      }

      const engine = ((): BrowserEngine => {
        if (mode === "attach") {
          const port = params.attachPort ?? DEFAULT_ATTACH_PORT;
          if (!isValidLoopbackPort(port)) {
            throw new Refusal(
              "bad_request",
              `Invalid loopback attach port: ${String(port)}`,
            );
          }
          return ensureAttachEngine(port);
        }
        return ensureManagedEngine();
      })();

      try {
        const tabInfo = await engine.openTab({
          ...(params.url !== undefined ? { url: params.url } : {}),
          scope: params.scope,
          context: profileToContextSpec(profile),
          viewport,
          ...(params.workspaceRoot !== undefined
            ? { allowedUploadRoots: [params.workspaceRoot] }
            : {}),
        });
        openingManagedTabIds.add(tabInfo.tabId);
        const existing = tabs.get(tabInfo.tabId);
        if (existing !== undefined) {
          existing.viewport = viewport;
        } else {
          tabs.set(tabInfo.tabId, {
            engine,
            mode,
            profile,
            viewport,
            lastSeqByViewer: new Map(),
          });
        }
        openingManagedTabIds.delete(tabInfo.tabId);
        return {
          browserId: tabInfo.tabId,
          mode,
          profile,
          state: toTabState(tabInfo, viewport),
          startedAt: tabInfo.createdAt,
        };
      } catch (error) {
        throw toBrowserRefusal(error);
      }
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      const binding = tabs.get(params.browserId);
      if (binding === undefined) {
        return { closed: false };
      }
      tabs.delete(params.browserId);
      try {
        await binding.engine.closeTab(params.browserId);
      } catch (error) {
        if (isBrowserEngineError(error, "TAB_NOT_FOUND")) {
          return { closed: false };
        }
        throw toBrowserRefusal(error);
      }
      return { closed: true };
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      const binding = requireTab(params.browserId);
      const { engine } = binding;
      const tabId = params.browserId;
      const { command, actor } = params;

      try {
        switch (command.kind) {
          case "navigate": {
            if (!isAllowedBrowserUrl(command.url)) {
              throw new Refusal(
                "browser_policy_denied",
                `Navigation URL is not allowed: ${command.url}`,
              );
            }
            const res = await engine.navigate(tabId, command.url, {
              actor,
              ...(command.timeoutMs !== undefined
                ? { timeoutMs: command.timeoutMs }
                : {}),
            });
            return actionResult(binding, tabId, res.effects);
          }
          case "back": {
            const res = await engine.back(tabId, { actor });
            return actionResult(binding, tabId, res.effects);
          }
          case "forward": {
            const res = await engine.forward(tabId, { actor });
            return actionResult(binding, tabId, res.effects);
          }
          case "reload": {
            const res = await engine.reload(tabId, {
              actor,
              ...(command.ignoreCache !== undefined
                ? { ignoreCache: command.ignoreCache }
                : {}),
            });
            return actionResult(binding, tabId, res.effects);
          }
          case "stop": {
            const res = await engine.stop(tabId, { actor });
            return actionResult(binding, tabId, res.effects);
          }
          case "snapshot": {
            const snap = await engine.snapshot(tabId, {
              ...(command.interactive !== undefined
                ? { interactive: command.interactive }
                : {}),
              ...(command.delta !== undefined ? { delta: command.delta } : {}),
              ...(command.selector !== undefined
                ? { selector: command.selector }
                : {}),
              ...(command.maxChars !== undefined
                ? { maxChars: command.maxChars }
                : {}),
              ...(command.maxRefs !== undefined
                ? { maxRefs: command.maxRefs }
                : {}),
            });
            return {
              kind: "snapshot",
              tree: snap.yaml,
              refCount: snap.totalRefs,
              truncated: snap.truncated,
              delta: snap.isDelta,
              url: snap.url,
              title: snap.title,
            };
          }
          case "screenshot": {
            const shot = await engine.screenshot(tabId, {
              ...(command.fullPage !== undefined
                ? { fullPage: command.fullPage }
                : {}),
              ...(command.format !== undefined
                ? { format: command.format }
                : {}),
              ...(command.quality !== undefined
                ? { quality: command.quality }
                : {}),
            });
            return {
              kind: "screenshot",
              mime: shot.format === "jpeg" ? "image/jpeg" : "image/png",
              width: shot.width,
              height: shot.height,
              dataBase64: shot.dataBase64,
            };
          }
          case "console": {
            const entries = engine.console(tabId, {
              ...(command.limit !== undefined ? { limit: command.limit } : {}),
              ...(command.level !== undefined ? { level: command.level } : {}),
            });
            return {
              kind: "console",
              entries: entries.map((entry) => mapConsoleEntry(entry)),
              droppedCount: 0,
            };
          }
          case "network": {
            const entries = await engine.network(tabId, {
              ...(command.limit !== undefined ? { limit: command.limit } : {}),
              ...(command.includeBody !== undefined
                ? { includeBody: command.includeBody }
                : {}),
            });
            return {
              kind: "network",
              entries: entries.map((entry) => mapNetworkEntry(entry)),
              droppedCount: 0,
            };
          }
          case "click": {
            let target:
              | { readonly ref: string }
              | { readonly x: number; readonly y: number }
              | null = null;
            if (command.ref !== undefined) {
              target = { ref: command.ref };
            } else if (command.x !== undefined && command.y !== undefined) {
              target = { x: command.x, y: command.y };
            }
            if (target === null) {
              throw new Refusal(
                "bad_request",
                "click requires either ref or (x, y) coordinates",
              );
            }
            const button =
              command.button === "middle" || command.button === "right"
                ? command.button
                : "left";
            const res = await engine.click(tabId, target, {
              actor,
              button,
              ...(command.clickCount !== undefined
                ? { clickCount: command.clickCount }
                : {}),
            });
            return actionResult(binding, tabId, res.effects);
          }
          case "fill": {
            const res = await engine.fill(
              tabId,
              { ref: command.ref },
              command.value,
              { actor },
            );
            return actionResult(binding, tabId, res.effects);
          }
          case "type": {
            const target =
              command.ref !== undefined ? { ref: command.ref } : undefined;
            let res = await engine.type(tabId, target, command.text, { actor });
            if (command.submit === true) {
              res = await engine.press(tabId, "Enter", { actor });
            }
            return actionResult(binding, tabId, res.effects);
          }
          case "press": {
            const res = await engine.press(tabId, command.key, {
              actor,
              modifiers: modifierBitmask(command.modifiers),
            });
            return actionResult(binding, tabId, res.effects);
          }
          case "select": {
            const res = await engine.select(
              tabId,
              { ref: command.ref },
              command.values,
              { actor },
            );
            return actionResult(binding, tabId, res.effects);
          }
          case "scroll": {
            const res = await engine.scroll(tabId, {
              actor,
              ...(command.ref !== undefined
                ? { target: { ref: command.ref } }
                : {}),
              ...(command.deltaX !== undefined
                ? { deltaX: command.deltaX }
                : {}),
              ...(command.deltaY !== undefined
                ? { deltaY: command.deltaY }
                : {}),
            });
            return actionResult(binding, tabId, res.effects);
          }
          case "upload": {
            if (command.paths.length === 0) {
              throw new Refusal(
                "bad_request",
                "upload requires at least one file path",
              );
            }
            const workspaceRoot = params.workspaceRoot;
            if (workspaceRoot === undefined || workspaceRoot.trim() === "") {
              throw new Refusal(
                "browser_policy_denied",
                "Workspace root is required to authorize browser file uploads",
              );
            }
            const resolvedPaths = command.paths.map((item) =>
              isAbsolute(item) ? item : resolvePath(workspaceRoot, item),
            );
            const res = await engine.upload(
              tabId,
              { ref: command.ref },
              resolvedPaths,
              {
                actor,
                allowedRoots: [workspaceRoot],
              },
            );
            return actionResult(binding, tabId, res.effects);
          }
          case "wait": {
            const timeoutMs =
              command.timeoutMs !== undefined
                ? Math.min(
                    Math.max(0, Math.floor(command.timeoutMs)),
                    BROWSER_MAX_WAIT_TIMEOUT_MS,
                  )
                : undefined;
            const res = await engine.wait(tabId, {
              ...(command.text !== undefined ? { text: command.text } : {}),
              ...(command.url !== undefined ? { url: command.url } : {}),
              ...(command.selector !== undefined
                ? { selector: command.selector }
                : {}),
              ...(command.networkIdle !== undefined
                ? { networkIdle: command.networkIdle }
                : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            });
            return {
              kind: "wait",
              matched: true,
              state: toTabState(engine.getTab(tabId).info(), binding.viewport),
              effects: mapEffects(res.effects),
            };
          }
          case "evaluate": {
            if (command.expression.length > BROWSER_MAX_EVALUATE_CHARS) {
              throw new Refusal(
                "browser_policy_denied",
                `Expression exceeds maximum size (${String(BROWSER_MAX_EVALUATE_CHARS)} chars)`,
              );
            }
            const res = await engine.evaluate(tabId, command.expression, {
              actor,
            });
            if (res.exception !== undefined) {
              throw new Refusal("runtime_error", res.exception);
            }
            return {
              kind: "evaluate",
              value: res.value,
            };
          }
          case "input": {
            const clipboardText = await dispatchInput(
              binding,
              tabId,
              command.event,
            );
            const state = toTabState(
              engine.getTab(tabId).info(),
              binding.viewport,
            );
            return {
              kind: "action",
              state,
              effects: {
                urlChanged: false,
                url: state.url,
                title: state.title,
                newConsoleErrors: [],
                dialogsHandled: [],
                openedTabIds: [],
              },
              ...(clipboardText !== undefined ? { clipboardText } : {}),
            };
          }
          case "control": {
            const tab = engine.getTab(tabId);
            const action = command.action;
            switch (action.kind) {
              case "takeover":
                if (!tab.secretTaint()) {
                  engine.setController(tabId, "human");
                }
                break;
              case "release":
                engine.setSecretTaint(tabId, false);
                engine.setController(tabId, "idle");
                break;
              case "secretTaint":
                if (action.enabled) {
                  engine.setController(tabId, "human");
                  engine.setSecretTaint(tabId, true);
                } else {
                  engine.setSecretTaint(tabId, false);
                }
                break;
              default: {
                const unreachable: never = action;
                return unreachable;
              }
            }
            const state = toTabState(
              engine.getTab(tabId).info(),
              binding.viewport,
            );
            return {
              kind: "action",
              state,
              effects: {
                urlChanged: false,
                url: state.url,
                title: state.title,
                newConsoleErrors: [],
                dialogsHandled: [],
                openedTabIds: [],
              },
            };
          }
          case "setViewport": {
            if (!fitsBrowserViewport(command.viewport)) {
              throw new Refusal("bad_request", "Invalid browser viewport");
            }
            binding.viewport = command.viewport;
            const firstViewer = binding.lastSeqByViewer.keys().next().value;
            if (firstViewer !== undefined) {
              await engine.updateViewport(tabId, firstViewer, command.viewport);
            }
            const state = toTabState(
              engine.getTab(tabId).info(),
              binding.viewport,
            );
            return {
              kind: "action",
              state,
              effects: {
                urlChanged: false,
                url: state.url,
                title: state.title,
                newConsoleErrors: [],
                dialogsHandled: [],
                openedTabIds: [],
              },
            };
          }
          case "readDownload": {
            const chunk = await engine.readDownloadChunk(
              command.downloadId,
              command.offset,
              Math.min(command.maxBytes, BROWSER_DOWNLOAD_CHUNK_BYTES),
              command.discardOnEof === true,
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
            await engine.discardDownload(command.downloadId);
            const state = toTabState(
              engine.getTab(tabId).info(),
              binding.viewport,
            );
            return {
              kind: "action",
              state,
              effects: {
                urlChanged: false,
                url: state.url,
                title: state.title,
                newConsoleErrors: [],
                dialogsHandled: [],
                openedTabIds: [],
              },
            };
          }
          default: {
            const unreachable: never = command;
            return unreachable;
          }
        }
      } catch (error) {
        throw toBrowserRefusal(error);
      }
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      const binding = requireTab(params.browserId);
      if (!fitsBrowserViewport(params.viewport)) {
        throw new Refusal("bad_request", "Invalid browser viewport");
      }
      const maxFrameBytes = Math.min(
        params.maxFrameBytes ?? BROWSER_MAX_FRAME_BYTES,
        BROWSER_MAX_FRAME_BYTES,
      );
      binding.viewport = params.viewport;
      try {
        await binding.engine.attachScreencast(
          params.browserId,
          params.viewerId,
          {
            viewport: params.viewport,
            onFrame: (frame: ScreencastFrame): void => {
              if (!fitsBrowserFrameData(frame.dataBase64, maxFrameBytes)) {
                return;
              }
              binding.lastSeqByViewer.set(params.viewerId, frame.seq);
              options.sink.onFrame(nodeId, {
                kind: "frame",
                browserId: params.browserId,
                viewerId: params.viewerId,
                seq: frame.seq,
                jpegBase64: frame.dataBase64,
                width: frame.width,
                height: frame.height,
                timestamp: frame.timestamp,
              });
            },
          },
        );
        const lastSeq = binding.lastSeqByViewer.get(params.viewerId) ?? 0;
        const state = toTabState(
          binding.engine.getTab(params.browserId).info(),
          binding.viewport,
        );
        return {
          state,
          lastSeq,
          maxFrameBytes,
          ackWindow: BROWSER_STREAM_ACK_WINDOW,
        };
      } catch (error) {
        throw toBrowserRefusal(error);
      }
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      const binding = tabs.get(params.browserId);
      if (binding === undefined) {
        return { detached: false };
      }
      binding.lastSeqByViewer.delete(params.viewerId);
      try {
        await binding.engine.detachScreencast(
          params.browserId,
          params.viewerId,
        );
        return { detached: true };
      } catch (error) {
        if (isBrowserEngineError(error, "TAB_NOT_FOUND")) {
          return { detached: false };
        }
        throw toBrowserRefusal(error);
      }
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      const binding = requireTab(params.browserId);
      try {
        binding.engine.ackScreencastFrame(
          params.browserId,
          params.viewerId,
          params.seq,
        );
        return await Promise.resolve({ ok: true });
      } catch (error) {
        throw toBrowserRefusal(error);
      }
    },
    async sweepIdleTabs(): Promise<readonly string[]> {
      const reaped: string[] = [];
      if (managedEngine !== null) {
        const ids = await managedEngine.sweepIdleTabs();
        reaped.push(...ids);
      }
      for (const engine of attachEngines.values()) {
        const ids = await engine.sweepIdleTabs();
        reaped.push(...ids);
      }
      return reaped;
    },
    async dispose(): Promise<void> {
      disposed = true;
      const engines: BrowserEngine[] = [];
      if (managedEngine !== null) {
        engines.push(managedEngine);
        managedEngine = null;
      }
      for (const engine of attachEngines.values()) {
        engines.push(engine);
      }
      attachEngines.clear();
      tabs.clear();
      await Promise.allSettled(
        engines.map(async (engine) => {
          await engine.close();
        }),
      );
    },
  };
}

/* ----------------------------------------------------- SSH remote node */

export function createSshBrowserNode(
  client: SshBrowserRpcClient,
  sink: BrowserNodeEventSink,
): BrowserNodeAdapter {
  const nodeId = `ssh:${client.machineId}`;
  const tabs = new Set<string>();
  let lastProbe: BrowserNodeProbeReply | null = null;

  const capabilities = (): BrowserNodeCapabilities =>
    lastProbe?.capabilities ?? {
      managed: true,
      attach: true,
      headless: true,
      persistentProfiles: true,
      maxTabs: DEFAULT_MAX_TOTAL_TABS,
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
    };

  const status = (): BrowserNodeStatus => {
    if (!client.isOnline()) {
      return "offline";
    }
    if (lastProbe !== null && !lastProbe.available) {
      return "unavailable";
    }
    return "ready";
  };

  const requireOnline = (): void => {
    if (!client.isOnline()) {
      throw new Refusal(
        "browser_unavailable",
        `SSH browser node "${client.label}" is offline`,
      );
    }
  };

  const unsub = client.onNotification((method, params) => {
    switch (method) {
      case "browser.frame": {
        const browserId =
          typeof params.browserId === "string" ? params.browserId : "";
        const viewerId =
          typeof params.viewerId === "string" ? params.viewerId : "";
        const seq = typeof params.seq === "number" ? params.seq : -1;
        const jpegBase64 = params.jpegBase64;
        const width = typeof params.width === "number" ? params.width : 0;
        const height = typeof params.height === "number" ? params.height : 0;
        const timestamp =
          typeof params.timestamp === "number" ? params.timestamp : Date.now();
        if (
          browserId === "" ||
          viewerId === "" ||
          !Number.isInteger(seq) ||
          seq < 0 ||
          typeof jpegBase64 !== "string" ||
          !fitsBrowserFrameData(jpegBase64, capabilities().maxFrameBytes)
        ) {
          return;
        }
        sink.onFrame(nodeId, {
          kind: "frame",
          browserId,
          viewerId,
          seq,
          jpegBase64,
          width,
          height,
          timestamp,
        });
        return;
      }
      case "browser.state": {
        if (
          !isRecord(params.state) ||
          typeof params.state.browserId !== "string"
        ) {
          return;
        }
        const parsedState = parseTabState(params.state);
        if (parsedState === null) {
          return;
        }
        sink.onState(nodeId, { kind: "state", state: parsedState });
        return;
      }
      case "browser.selectPopup": {
        const parsedPopup = parseSelectPopupNotification(params);
        if (parsedPopup === null) {
          return;
        }
        sink.onSelectPopup(nodeId, parsedPopup);
        return;
      }
      case "browser.download": {
        const parsedDownload = parseDownloadNotification(params);
        if (parsedDownload === null) {
          return;
        }
        sink.onDownload(nodeId, parsedDownload);
        return;
      }
      case "browser.closed": {
        const browserId =
          typeof params.browserId === "string" ? params.browserId : "";
        const reason = parseCloseReason(params.reason);
        if (browserId === "" || reason === null) {
          return;
        }
        tabs.delete(browserId);
        sink.onClosed(nodeId, {
          kind: "closed",
          browserId,
          reason,
          ...(typeof params.message === "string"
            ? { message: params.message }
            : {}),
        });
        return;
      }
      default: {
        const unreachable: never = method;
        void unreachable;
      }
    }
  });

  return {
    nodeId,
    kind: "ssh",
    label: client.label,
    ...(client.aliases !== undefined ? { aliases: client.aliases } : {}),
    machineId: client.machineId,
    platform: client.platform,
    arch: client.arch,
    status,
    capabilities,
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      const probed = lastProbe;
      return {
        nodeId,
        kind: "ssh",
        label: client.label,
        machineId: client.machineId,
        platform: client.platform,
        arch: client.arch,
        status: status(),
        isWorkspaceDefault,
        defaultMode: probed?.defaultMode ?? "managed",
        supportedModes: probed?.supportedModes ?? ["managed", "attach"],
        ...(probed?.browserVersion !== undefined
          ? { browserVersion: probed.browserVersion }
          : {}),
        activeTabs: tabs.size,
        capabilities: capabilities(),
        ...(probed !== null && probed.diagnostics.length > 0
          ? { diagnostics: probed.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      requireOnline();
      const reply = await client.request("browser.probe", params ?? {}, 15_000);
      lastProbe = reply;
      return reply;
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      requireOnline();
      const reply = await client.request("browser.open", params, 30_000);
      tabs.add(reply.browserId);
      return reply;
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      tabs.delete(params.browserId);
      if (!client.isOnline()) {
        return { closed: false };
      }
      const reply = await client.request("browser.close", params, 15_000);
      return reply;
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      requireOnline();
      const reply = await client.request(
        "browser.command",
        {
          browserId: params.browserId,
          command: params.command,
          actor: params.actor,
        },
        60_000,
      );
      return reply;
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      requireOnline();
      const reply = await client.request(
        "browser.streamAttach",
        params,
        15_000,
      );
      return reply;
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      if (!client.isOnline()) {
        return { detached: false };
      }
      const reply = await client.request(
        "browser.streamDetach",
        params,
        15_000,
      );
      return reply;
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      requireOnline();
      const reply = await client.request("browser.streamAck", params, 10_000);
      return reply;
    },
    dispose(): void {
      unsub();
      tabs.clear();
    },
  };
}

/* ----------------------------------------------------- Client reverse node */

interface PendingClientCommand {
  readonly kind: BrowserHostCommand["kind"];
  readonly resolve: (result: BrowserHostCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createClientBrowserNode(options: {
  readonly nodeId: string;
  readonly registration: BrowserHostArgs["register"];
  readonly ownerSocketId: number | undefined;
  readonly wire: Wire;
  readonly now: () => number;
  readonly commandTimeoutMs: number;
}): ClientBrowserNodeHandle {
  const { nodeId, registration, ownerSocketId, wire, now, commandTimeoutMs } =
    options;
  const supportedModes = [...registration.supportedModes];
  const nodeCapabilities: BrowserNodeCapabilities = {
    ...registration.capabilities,
    maxFrameBytes: Math.min(
      registration.capabilities.maxFrameBytes,
      BROWSER_MAX_FRAME_BYTES,
    ),
  };
  const pending = new Map<string, PendingClientCommand>();
  const tabs = new Set<string>();
  let disposed = false;

  const offTarget = wire.stateOf(browserHostCommandTarget(nodeId), {
    project: () => ({
      sections: {
        status: {
          nodeId,
          active: !disposed,
        },
      },
      revisions: {
        status: disposed ? "closed" : "active",
      },
    }),
  });

  const sendCommand = async (
    command: BrowserHostCommand,
  ): Promise<BrowserHostCommandResult> => {
    if (disposed) {
      throw new Refusal(
        "browser_unavailable",
        `Client browser node "${nodeId}" is offline`,
      );
    }
    const commandId = `cmd_${randomUUID().slice(0, 12)}`;
    const payload: BrowserHostCommandEvent = {
      nodeId,
      commandId,
      command,
      issuedAt: now(),
    };
    const target = browserHostCommandTarget(nodeId);

    const reply = await new Promise<BrowserHostCommandResult>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(commandId)) {
            reject(
              new Refusal(
                "browser_timeout",
                `Client browser node "${nodeId}" timed out executing "${command.kind}"`,
              ),
            );
          }
        }, commandTimeoutMs);
        timer.unref();

        pending.set(commandId, {
          kind: command.kind,
          resolve,
          reject,
          timer,
        });

        const delivered =
          ownerSocketId !== undefined
            ? wire.eventTo(
                ownerSocketId,
                target,
                BROWSER_HOST_COMMAND_EVENT_NAME,
                payload,
              )
            : false;
        if (!delivered) {
          if (ownerSocketId !== undefined) {
            const watchers = wire.state.watchersOf(target);
            if (
              watchers.length === 0 ||
              !watchers.some((watcher) => watcher.socketId === ownerSocketId)
            ) {
              clearTimeout(timer);
              pending.delete(commandId);
              reject(
                new Refusal(
                  "browser_unavailable",
                  `Client browser node "${nodeId}" owner socket is not subscribed to ${target}`,
                ),
              );
              return;
            }
          }
          wire.event(target, BROWSER_HOST_COMMAND_EVENT_NAME, payload, false);
        }
      },
    );
    return reply;
  };

  return {
    nodeId,
    kind: "client",
    label: registration.label,
    platform: registration.platform,
    arch: registration.arch,
    ownerSocketId,
    status(): BrowserNodeStatus {
      return disposed ? "offline" : "ready";
    },
    capabilities(): BrowserNodeCapabilities {
      return nodeCapabilities;
    },
    hasTab(browserId: string): boolean {
      return tabs.has(browserId);
    },
    noteTabClosed(browserId: string): void {
      tabs.delete(browserId);
    },
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      return {
        nodeId,
        kind: "client",
        label: registration.label,
        platform: registration.platform,
        arch: registration.arch,
        status: disposed ? "offline" : "ready",
        isWorkspaceDefault,
        defaultMode: registration.defaultMode,
        supportedModes,
        ...(registration.browserVersion !== undefined
          ? { browserVersion: registration.browserVersion }
          : {}),
        activeTabs: tabs.size,
        capabilities: nodeCapabilities,
        ...(registration.diagnostics !== undefined &&
        registration.diagnostics.length > 0
          ? { diagnostics: registration.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      const res = await sendCommand({
        kind: "probe",
        ...(params?.checkAttachPort !== undefined
          ? { checkAttachPort: params.checkAttachPort }
          : {}),
      });
      if (res.kind !== "probe") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for probe`,
        );
      }
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      const res = await sendCommand({
        kind: "open",
        scope: params.scope,
        ...(params.url !== undefined ? { url: params.url } : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(params.attachPort !== undefined
          ? { attachPort: params.attachPort }
          : {}),
        ...(params.profile !== undefined ? { profile: params.profile } : {}),
        ...(params.viewport !== undefined ? { viewport: params.viewport } : {}),
      });
      if (res.kind !== "open") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for open`,
        );
      }
      tabs.add(res.browserId);
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      tabs.delete(params.browserId);
      if (disposed) {
        return { closed: false };
      }
      const res = await sendCommand({
        kind: "close",
        browserId: params.browserId,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      });
      if (res.kind !== "close") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for close`,
        );
      }
      return { closed: res.closed };
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      if (params.command.kind === "upload") {
        throw new Refusal(
          "browser_policy_denied",
          "Host workspace file uploads are not supported on reverse desktop client nodes",
        );
      }
      const res = await sendCommand({
        kind: "command",
        browserId: params.browserId,
        command: params.command,
        actor: params.actor,
      });
      if (
        res.kind === "probe" ||
        res.kind === "open" ||
        res.kind === "close" ||
        res.kind === "streamAttach" ||
        res.kind === "streamDetach" ||
        res.kind === "streamAck"
      ) {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned unexpected "${res.kind}" for command`,
        );
      }
      return res;
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      const res = await sendCommand({ kind: "streamAttach", ...params });
      if (res.kind !== "streamAttach") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamAttach`,
        );
      }
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      if (disposed) {
        return { detached: false };
      }
      const res = await sendCommand({ kind: "streamDetach", ...params });
      if (res.kind !== "streamDetach") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamDetach`,
        );
      }
      return { detached: res.detached };
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      const res = await sendCommand({ kind: "streamAck", ...params });
      if (res.kind !== "streamAck") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamAck`,
        );
      }
      return { ok: res.ok };
    },
    resolveReply(
      commandId: string,
      reply:
        | { readonly ok: true; readonly result: BrowserHostCommandResult }
        | { readonly ok: false; readonly error: BrowserProtocolError },
    ): boolean {
      const item = pending.get(commandId);
      if (item === undefined) {
        return false;
      }
      pending.delete(commandId);
      clearTimeout(item.timer);
      if (reply.ok) {
        item.resolve(reply.result);
      } else {
        item.reject(protocolErrorToRefusal(reply.error));
      }
      return true;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      const error = new Refusal(
        "browser_unavailable",
        `Client browser node "${nodeId}" disconnected`,
      );
      for (const [id, item] of pending) {
        clearTimeout(item.timer);
        item.reject(error);
        pending.delete(id);
      }
      tabs.clear();
      offTarget();
    },
  };
}
