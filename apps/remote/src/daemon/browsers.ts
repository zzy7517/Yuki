/*
 * Remote daemon embedded browser manager (`apps/remote/src/daemon/browsers.ts`).
 *
 * Bridges `@yuki/browser-engine` to the `browser.*` RPC methods and `browser.*` push
 * notifications defined in `apps/remote/src/protocol.ts`:
 * - Supports both managed Chromium (Linux `--headless=new`, macOS local Chrome/Chromium) and
 *   loopback Chrome attach (`--remote-debugging-port`), with no third-party browser shims.
 * - Starts CDP screencast strictly on demand when at least one viewer is attached, enforces
 *   `BROWSER_FRAME_MAX_BYTES` (256 KiB) and `BROWSER_STREAM_ACK_WINDOW = 1`, and defers frame
 *   writes whenever the client socket is backpressured so `session.record` / `mcp.write` are
 *   never starved.
 * - Detaches viewers on client disconnect and reaps managed Chromium child processes on idle
 *   timeout or daemon shutdown without ever killing an attached user Chrome.
 */
import { isAbsolute } from "node:path";
import {
  BrowserEngine,
  isBrowserEngineError,
  probeBrowserEnvironment,
  resolveAttachEndpoint,
  type ActionEffects,
  type BrowserContextSpec,
  type BrowserDoctorReport,
  type BrowserEngineOptions,
  type ConsoleLevel,
  type EngineEvent,
  type HumanInputEvent,
  type ManagedLaunchOptions,
  type ProbeEnvironmentOptions,
  type ScreencastFrame,
  type TabInfo,
  type Viewport,
} from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_FRAME_BYTES,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserActionEffects,
  type BrowserBackendMode,
  type BrowserClipboardAction,
  type BrowserCloseReason,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserControlAction,
  type BrowserDiagnostic,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserMouseButton,
  type BrowserNetworkEntry,
  type BrowserNodeCapabilities,
  type BrowserProfileSpec,
  type BrowserProfileView,
  type BrowserTabState,
  type BrowserViewport,
} from "@yuki/client-contracts";
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  ErrorCode,
  type RemoteBrowserCloseParams,
  type RemoteBrowserCloseReply,
  type RemoteBrowserClosedNotification,
  type RemoteBrowserCommandParams,
  type RemoteBrowserDownloadNotification,
  type RemoteBrowserFrameNotification,
  type RemoteBrowserOpenParams,
  type RemoteBrowserOpenReply,
  type RemoteBrowserProbeParams,
  type RemoteBrowserProbeReply,
  type RemoteBrowserSelectPopupNotification,
  type RemoteBrowserStateNotification,
  type RemoteBrowserStreamAckParams,
  type RemoteBrowserStreamAckReply,
  type RemoteBrowserStreamAttachParams,
  type RemoteBrowserStreamAttachReply,
  type RemoteBrowserStreamDetachParams,
  type RemoteBrowserStreamDetachReply,
} from "../protocol";
import { badRequest, Refused } from "./errors";

const DEFAULT_MAX_TABS_PER_SCOPE = 5;
const DEFAULT_MAX_TOTAL_TABS = 16;
const DEFAULT_BROWSER_IDLE_MS = 10 * 60_000;
const DEFAULT_TAB_IDLE_MS = 45 * 60_000;
const DEFAULT_ATTACH_PROBE_TIMEOUT_MS = 2000;
const MIN_FRAME_BYTES = 16;

export interface RemoteBrowsersOptions {
  readonly root: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly platform?: "linux" | "darwin" | "win32";
  readonly maxTabsPerScope?: number;
  readonly maxTotalTabs?: number;
  readonly browserIdleTimeoutMs?: number;
  readonly tabIdleTimeoutMs?: number;
  readonly unattendedMs?: number;
  readonly now?: () => number;
  readonly log: (
    scope: string,
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
  /** Returns false when the client's socket is currently backpressured. */
  readonly isClientWritable: (clientId: number) => boolean;
  readonly onFrame: (
    clientId: number,
    params: RemoteBrowserFrameNotification,
  ) => void;
  readonly onState: (params: RemoteBrowserStateNotification) => void;
  readonly onSelectPopup?: (
    params: RemoteBrowserSelectPopupNotification,
  ) => void;
  readonly onDownload?: (params: RemoteBrowserDownloadNotification) => void;
  readonly onClosed: (params: RemoteBrowserClosedNotification) => void;
  /** Dependency injection hooks for deterministic unit tests. */
  readonly createEngine?: (options: BrowserEngineOptions) => BrowserEngine;
  readonly probeEnvironment?: (
    options?: ProbeEnvironmentOptions,
  ) => Promise<BrowserDoctorReport>;
  readonly probeAttach?: (
    port: number,
    timeoutMs: number,
  ) => Promise<{ readonly wsUrl: string; readonly browserVersion?: string }>;
}

export interface RemoteBrowsersStatus {
  readonly activeTabs: number;
  readonly engines: number;
  readonly viewers: number;
  readonly inFlightCommands: number;
}

export interface RemoteBrowsers {
  probe(params: Record<string, unknown>): Promise<RemoteBrowserProbeReply>;
  open(params: Record<string, unknown>): Promise<RemoteBrowserOpenReply>;
  close(params: Record<string, unknown>): Promise<RemoteBrowserCloseReply>;
  command(params: Record<string, unknown>): Promise<BrowserCommandResult>;
  streamAttach(
    clientId: number,
    params: Record<string, unknown>,
  ): Promise<RemoteBrowserStreamAttachReply>;
  streamDetach(
    clientId: number,
    params: Record<string, unknown>,
  ): Promise<RemoteBrowserStreamDetachReply>;
  streamAck(
    clientId: number,
    params: Record<string, unknown>,
  ): RemoteBrowserStreamAckReply;
  onClientWritable(clientId: number): void;
  detachClient(clientId: number): Promise<void>;
  tick(nowMs: number, attended: boolean): Promise<void>;
  hasLiveTabs(): boolean;
  hasInFlightCommands(): boolean;
  status(): RemoteBrowsersStatus;
  closeAll(reason?: BrowserCloseReason): Promise<void>;
}

interface EngineEntry {
  readonly key: string;
  readonly mode: BrowserBackendMode;
  readonly profileName: string;
  readonly attachPort: number | null;
  readonly engine: BrowserEngine;
}

interface TrackedViewer {
  readonly browserId: string;
  readonly viewerId: string;
  readonly clientId: number;
  readonly maxFrameBytes: number;
  lastSentSeq: number;
  awaitingAckSeq: number | null;
  deferredFrame: ScreencastFrame | null;
}

interface TrackedTab {
  readonly browserId: string;
  readonly engineKey: string;
  readonly engine: BrowserEngine;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly scope: string;
  readonly startedAt: number;
  viewport: BrowserViewport;
  readonly viewers: Map<string, TrackedViewer>;
  pendingCloseReason: BrowserCloseReason | null;
}

/* ------------------------------------------------------------------ guards */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`${key} must be a non-empty string`);
  }
  return value;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw badRequest(`${key} must be a string`);
  }
  return value;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`${key} must be a finite number`);
  }
  return value;
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw badRequest(`${key} must be a boolean`);
  }
  return value;
}

function parseViewport(raw: unknown, field: string): BrowserViewport {
  if (!isRecord(raw)) {
    throw badRequest(`${field} must be an object`);
  }
  const width = raw.width;
  const height = raw.height;
  const dpr = raw.dpr;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof dpr !== "number"
  ) {
    throw badRequest(`${field} requires numeric width, height, and dpr`);
  }
  const viewport: BrowserViewport = { width, height, dpr };
  if (!fitsBrowserViewport(viewport)) {
    throw badRequest(
      `${field} is outside allowed viewport bounds (${String(width)}x${String(height)}@${String(dpr)})`,
    );
  }
  return viewport;
}

function parseProfileSpec(raw: unknown): BrowserProfileSpec | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw badRequest("profile must be an object");
  }
  if (raw.kind === "incognito") {
    return { kind: "incognito" };
  }
  if (raw.kind === "named") {
    const name = readOptionalString(raw, "name");
    return name === undefined ? { kind: "named" } : { kind: "named", name };
  }
  throw badRequest("profile.kind must be 'named' or 'incognito'");
}

function parseCloseReason(raw: unknown): BrowserCloseReason | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw badRequest("close reason must be a string");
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
      throw badRequest(`invalid close reason: ${raw}`);
  }
}

function parseMouseButton(raw: unknown): BrowserMouseButton | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw badRequest("mouse button must be a string");
  }
  switch (raw) {
    case "none":
    case "left":
    case "middle":
    case "right":
    case "back":
    case "forward":
      return raw;
    default:
      throw badRequest(`invalid mouse button: ${raw}`);
  }
}

function parseModifiers(raw: unknown): BrowserInputModifiers | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw badRequest("modifiers must be an object");
  }
  const alt = readOptionalBoolean(raw, "alt");
  const ctrl = readOptionalBoolean(raw, "ctrl");
  const meta = readOptionalBoolean(raw, "meta");
  const shift = readOptionalBoolean(raw, "shift");
  return {
    ...(alt !== undefined ? { alt } : {}),
    ...(ctrl !== undefined ? { ctrl } : {}),
    ...(meta !== undefined ? { meta } : {}),
    ...(shift !== undefined ? { shift } : {}),
  };
}

function modifiersToBitmask(
  modifiers: BrowserInputModifiers | undefined,
): number {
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

function parseClipboardAction(raw: unknown): BrowserClipboardAction {
  if (typeof raw !== "string") {
    throw badRequest("clipboard action must be a string");
  }
  switch (raw) {
    case "copy":
    case "cut":
    case "paste":
    case "selectAll":
      return raw;
    default:
      throw badRequest(`invalid clipboard action: ${raw}`);
  }
}

function parseInputEvent(raw: unknown): BrowserInputEvent {
  if (!isRecord(raw)) {
    throw badRequest("event must be an object");
  }
  switch (raw.kind) {
    case "mouse": {
      const action = raw.action;
      if (action !== "move" && action !== "down" && action !== "up") {
        throw badRequest("mouse event action must be move, down, or up");
      }
      const x = readOptionalNumber(raw, "x");
      const y = readOptionalNumber(raw, "y");
      if (x === undefined || y === undefined) {
        throw badRequest("mouse event requires numeric x and y");
      }
      const button = parseMouseButton(raw.button);
      const clickCount = readOptionalNumber(raw, "clickCount");
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "mouse",
        action,
        x,
        y,
        ...(button !== undefined ? { button } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "wheel": {
      const x = readOptionalNumber(raw, "x");
      const y = readOptionalNumber(raw, "y");
      const deltaX = readOptionalNumber(raw, "deltaX");
      const deltaY = readOptionalNumber(raw, "deltaY");
      if (
        x === undefined ||
        y === undefined ||
        deltaX === undefined ||
        deltaY === undefined
      ) {
        throw badRequest("wheel event requires numeric x, y, deltaX, deltaY");
      }
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "wheel",
        x,
        y,
        deltaX,
        deltaY,
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "key": {
      const action = raw.action;
      if (action !== "down" && action !== "up") {
        throw badRequest("key event action must be down or up");
      }
      const key = readRequiredString(raw, "key");
      const code = readOptionalString(raw, "code");
      const text = readOptionalString(raw, "text");
      const repeat = readOptionalBoolean(raw, "repeat");
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "key",
        action,
        key,
        ...(code !== undefined ? { code } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(repeat !== undefined ? { repeat } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "insertText": {
      const text = readOptionalString(raw, "text");
      if (text === undefined) {
        throw badRequest("insertText event requires text");
      }
      return { kind: "insertText", text };
    }
    case "clipboard": {
      const action = parseClipboardAction(raw.action);
      const text = readOptionalString(raw, "text");
      return {
        kind: "clipboard",
        action,
        ...(text !== undefined ? { text } : {}),
      };
    }
    case "dialogResponse": {
      const dialogId = readRequiredString(raw, "dialogId");
      const accept = readOptionalBoolean(raw, "accept");
      if (accept === undefined) {
        throw badRequest("dialogResponse requires boolean accept");
      }
      const promptText = readOptionalString(raw, "promptText");
      return {
        kind: "dialogResponse",
        dialogId,
        accept,
        ...(promptText !== undefined ? { promptText } : {}),
      };
    }
    case "selectPopupResponse": {
      const popupId = readRequiredString(raw, "popupId");
      const rawIndices = raw.selectedIndices;
      if (rawIndices === null) {
        return { kind: "selectPopupResponse", popupId, selectedIndices: null };
      }
      if (!Array.isArray(rawIndices)) {
        throw badRequest("selectedIndices must be an array of numbers or null");
      }
      const selectedIndices: number[] = [];
      for (const item of rawIndices) {
        if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
          throw badRequest(
            "selectedIndices entries must be non-negative integers",
          );
        }
        selectedIndices.push(item);
      }
      return { kind: "selectPopupResponse", popupId, selectedIndices };
    }
    default:
      throw badRequest(`unsupported input event kind: ${String(raw.kind)}`);
  }
}

function parseControlAction(raw: unknown): BrowserControlAction {
  if (!isRecord(raw)) {
    throw badRequest("control action must be an object");
  }
  switch (raw.kind) {
    case "takeover":
      return { kind: "takeover" };
    case "release":
      return { kind: "release" };
    case "secretTaint": {
      const enabled = readOptionalBoolean(raw, "enabled");
      if (enabled === undefined) {
        throw badRequest("secretTaint requires boolean enabled");
      }
      return { kind: "secretTaint", enabled };
    }
    default:
      throw badRequest(`unsupported control action kind: ${String(raw.kind)}`);
  }
}

function parseConsoleLevel(raw: unknown): BrowserConsoleLevel | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw badRequest("console level must be a string");
  }
  switch (raw) {
    case "log":
    case "info":
    case "warn":
    case "error":
    case "debug":
      return raw;
    default:
      throw badRequest(`invalid console level: ${raw}`);
  }
}

function parseStringArray(raw: unknown, field: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw badRequest(`${field} must be an array of strings`);
  }
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw badRequest(`${field} entries must be strings`);
    }
    values.push(item);
  }
  return values;
}

function parseCommand(raw: unknown): BrowserCommand {
  if (!isRecord(raw)) {
    throw badRequest("command must be an object");
  }
  switch (raw.kind) {
    case "navigate": {
      const url = readRequiredString(raw, "url");
      const timeoutMs = readOptionalNumber(raw, "timeoutMs");
      return {
        kind: "navigate",
        url,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "back":
      return { kind: "back" };
    case "forward":
      return { kind: "forward" };
    case "reload": {
      const ignoreCache = readOptionalBoolean(raw, "ignoreCache");
      return {
        kind: "reload",
        ...(ignoreCache !== undefined ? { ignoreCache } : {}),
      };
    }
    case "stop":
      return { kind: "stop" };
    case "snapshot": {
      const interactive = readOptionalBoolean(raw, "interactive");
      const delta = readOptionalBoolean(raw, "delta");
      const selector = readOptionalString(raw, "selector");
      const maxChars = readOptionalNumber(raw, "maxChars");
      const maxRefs = readOptionalNumber(raw, "maxRefs");
      return {
        kind: "snapshot",
        ...(interactive !== undefined ? { interactive } : {}),
        ...(delta !== undefined ? { delta } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxRefs !== undefined ? { maxRefs } : {}),
      };
    }
    case "screenshot": {
      const fullPage = readOptionalBoolean(raw, "fullPage");
      const format = raw.format;
      if (format !== undefined && format !== "png" && format !== "jpeg") {
        throw badRequest("screenshot format must be png or jpeg");
      }
      const quality = readOptionalNumber(raw, "quality");
      return {
        kind: "screenshot",
        ...(fullPage !== undefined ? { fullPage } : {}),
        ...(format !== undefined ? { format } : {}),
        ...(quality !== undefined ? { quality } : {}),
      };
    }
    case "console": {
      const limit = readOptionalNumber(raw, "limit");
      const level = parseConsoleLevel(raw.level);
      return {
        kind: "console",
        ...(limit !== undefined ? { limit } : {}),
        ...(level !== undefined ? { level } : {}),
      };
    }
    case "network": {
      const limit = readOptionalNumber(raw, "limit");
      const includeBody = readOptionalBoolean(raw, "includeBody");
      return {
        kind: "network",
        ...(limit !== undefined ? { limit } : {}),
        ...(includeBody !== undefined ? { includeBody } : {}),
      };
    }
    case "click": {
      const ref = readOptionalString(raw, "ref");
      const x = readOptionalNumber(raw, "x");
      const y = readOptionalNumber(raw, "y");
      const button = parseMouseButton(raw.button);
      const clickCount = readOptionalNumber(raw, "clickCount");
      return {
        kind: "click",
        ...(ref !== undefined ? { ref } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(button !== undefined ? { button } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
      };
    }
    case "fill": {
      const ref = readRequiredString(raw, "ref");
      const value = readOptionalString(raw, "value");
      if (value === undefined) {
        throw badRequest("fill requires string value");
      }
      return { kind: "fill", ref, value };
    }
    case "type": {
      const ref = readOptionalString(raw, "ref");
      const text = readOptionalString(raw, "text");
      if (text === undefined) {
        throw badRequest("type requires string text");
      }
      const submit = readOptionalBoolean(raw, "submit");
      return {
        kind: "type",
        ...(ref !== undefined ? { ref } : {}),
        text,
        ...(submit !== undefined ? { submit } : {}),
      };
    }
    case "press": {
      const key = readRequiredString(raw, "key");
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "press",
        key,
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "select": {
      const ref = readRequiredString(raw, "ref");
      const values = parseStringArray(raw.values, "values");
      return { kind: "select", ref, values };
    }
    case "scroll": {
      const ref = readOptionalString(raw, "ref");
      const deltaX = readOptionalNumber(raw, "deltaX");
      const deltaY = readOptionalNumber(raw, "deltaY");
      return {
        kind: "scroll",
        ...(ref !== undefined ? { ref } : {}),
        ...(deltaX !== undefined ? { deltaX } : {}),
        ...(deltaY !== undefined ? { deltaY } : {}),
      };
    }
    case "upload": {
      const ref = readRequiredString(raw, "ref");
      const paths = parseStringArray(raw.paths, "paths");
      return { kind: "upload", ref, paths };
    }
    case "wait": {
      const text = readOptionalString(raw, "text");
      const url = readOptionalString(raw, "url");
      const selector = readOptionalString(raw, "selector");
      const networkIdle = readOptionalBoolean(raw, "networkIdle");
      const timeoutMs = readOptionalNumber(raw, "timeoutMs");
      return {
        kind: "wait",
        ...(text !== undefined ? { text } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(networkIdle !== undefined ? { networkIdle } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "evaluate": {
      const expression = readRequiredString(raw, "expression");
      return { kind: "evaluate", expression };
    }
    case "input":
      return { kind: "input", event: parseInputEvent(raw.event) };
    case "control":
      return { kind: "control", action: parseControlAction(raw.action) };
    case "setViewport":
      return {
        kind: "setViewport",
        viewport: parseViewport(raw.viewport, "viewport"),
      };
    case "readDownload": {
      const downloadId = readRequiredString(raw, "downloadId");
      const offset = readOptionalNumber(raw, "offset");
      const maxBytes = readOptionalNumber(raw, "maxBytes");
      if (offset === undefined || maxBytes === undefined) {
        throw badRequest("readDownload requires numeric offset and maxBytes");
      }
      const discardOnEof = readOptionalBoolean(raw, "discardOnEof");
      return {
        kind: "readDownload",
        downloadId,
        offset,
        maxBytes,
        ...(discardOnEof !== undefined ? { discardOnEof } : {}),
      };
    }
    case "discardDownload":
      return {
        kind: "discardDownload",
        downloadId: readRequiredString(raw, "downloadId"),
      };
    default:
      throw badRequest(`unsupported browser command kind: ${String(raw.kind)}`);
  }
}

function parseProbeParams(
  raw: Record<string, unknown>,
): RemoteBrowserProbeParams {
  const checkAttachPort = readOptionalNumber(raw, "checkAttachPort");
  if (checkAttachPort !== undefined && !isValidLoopbackPort(checkAttachPort)) {
    throw badRequest(
      `checkAttachPort must be a valid loopback port (1..65535), got ${String(checkAttachPort)}`,
    );
  }
  return checkAttachPort === undefined ? {} : { checkAttachPort };
}

function parseOpenParams(
  raw: Record<string, unknown>,
): RemoteBrowserOpenParams {
  const scope = readRequiredString(raw, "scope");
  const url = readOptionalString(raw, "url");
  if (url !== undefined && !isAllowedBrowserUrl(url)) {
    throw new Refused(
      ErrorCode.browser_policy_denied,
      `Navigation URL is blocked by browser policy: ${url}`,
      { url },
    );
  }
  const modeRaw = raw.mode;
  let mode: BrowserBackendMode | undefined = undefined;
  if (modeRaw !== undefined) {
    if (modeRaw !== "managed" && modeRaw !== "attach") {
      throw badRequest("mode must be 'managed' or 'attach'");
    }
    mode = modeRaw;
  }
  const attachPort = readOptionalNumber(raw, "attachPort");
  if (attachPort !== undefined && !isValidLoopbackPort(attachPort)) {
    throw badRequest(
      `attachPort must be a valid loopback port (1..65535), got ${String(attachPort)}`,
    );
  }
  const profile = parseProfileSpec(raw.profile);
  const viewport =
    raw.viewport === undefined
      ? undefined
      : parseViewport(raw.viewport, "viewport");
  const workspaceRoot = readOptionalString(raw, "workspaceRoot");
  if (workspaceRoot !== undefined && !isAbsolute(workspaceRoot)) {
    throw badRequest("workspaceRoot must be an absolute path");
  }
  return {
    scope,
    ...(url !== undefined ? { url } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(attachPort !== undefined ? { attachPort } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
  };
}

function parseCloseParams(
  raw: Record<string, unknown>,
): RemoteBrowserCloseParams {
  const browserId = readRequiredString(raw, "browserId");
  const reason = parseCloseReason(raw.reason);
  return {
    browserId,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function parseCommandParams(
  raw: Record<string, unknown>,
): RemoteBrowserCommandParams {
  const browserId = readRequiredString(raw, "browserId");
  const actor = raw.actor;
  if (actor !== "human" && actor !== "agent") {
    throw badRequest("actor must be 'human' or 'agent'");
  }
  const command = parseCommand(raw.command);
  return { browserId, actor, command };
}

function parseStreamAttachParams(
  raw: Record<string, unknown>,
): RemoteBrowserStreamAttachParams {
  const browserId = readRequiredString(raw, "browserId");
  const viewerId = readRequiredString(raw, "viewerId");
  const viewport = parseViewport(raw.viewport, "viewport");
  const quality = readOptionalNumber(raw, "quality");
  if (
    quality !== undefined &&
    (!Number.isInteger(quality) || quality < 1 || quality > 100)
  ) {
    throw badRequest("quality must be an integer between 1 and 100");
  }
  const maxFrameBytes = readOptionalNumber(raw, "maxFrameBytes");
  if (
    maxFrameBytes !== undefined &&
    (!Number.isInteger(maxFrameBytes) || maxFrameBytes < MIN_FRAME_BYTES)
  ) {
    throw badRequest(
      `maxFrameBytes must be an integer of at least ${String(MIN_FRAME_BYTES)}`,
    );
  }
  return {
    browserId,
    viewerId,
    viewport,
    ...(quality !== undefined ? { quality } : {}),
    ...(maxFrameBytes !== undefined ? { maxFrameBytes } : {}),
  };
}

function parseStreamDetachParams(
  raw: Record<string, unknown>,
): RemoteBrowserStreamDetachParams {
  return {
    browserId: readRequiredString(raw, "browserId"),
    viewerId: readRequiredString(raw, "viewerId"),
  };
}

function parseStreamAckParams(
  raw: Record<string, unknown>,
): RemoteBrowserStreamAckParams {
  const browserId = readRequiredString(raw, "browserId");
  const viewerId = readRequiredString(raw, "viewerId");
  const seq = readOptionalNumber(raw, "seq");
  if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) {
    throw badRequest("seq must be a non-negative integer");
  }
  return { browserId, viewerId, seq };
}

/* ------------------------------------------------------------------ mappers */

function mapEngineError(error: unknown): Refused {
  if (error instanceof Refused) {
    return error;
  }
  if (!isBrowserEngineError(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return new Refused(ErrorCode.runtime_error, message);
  }
  const data: Record<string, unknown> = {
    engineCode: error.code,
    ...error.details,
  };
  switch (error.code) {
    case "TAB_NOT_FOUND":
      return new Refused(ErrorCode.unknown_browser, error.message, data);
    case "BROWSER_NOT_FOUND":
    case "BROWSER_LAUNCH_FAILED":
    case "ATTACH_FAILED":
    case "CDP_DISCONNECTED":
    case "ENGINE_CLOSED":
      return new Refused(ErrorCode.browser_unavailable, error.message, data);
    case "ATTACH_INVALID_TARGET": {
      const isPolicy = /loopback/iu.test(error.message);
      return new Refused(
        isPolicy ? ErrorCode.browser_policy_denied : ErrorCode.bad_request,
        error.message,
        data,
      );
    }
    case "URL_BLOCKED":
    case "UPLOAD_PATH_BLOCKED":
    case "SECRET_TAINT_BLOCKED":
      return new Refused(ErrorCode.browser_policy_denied, error.message, data);
    case "HUMAN_IN_CONTROL":
      return new Refused(
        ErrorCode.browser_control_conflict,
        error.message,
        data,
      );
    case "TAB_LIMIT_EXCEEDED":
      return new Refused(ErrorCode.browser_limit_reached, error.message, data);
    case "WAIT_TIMEOUT":
    case "CDP_TIMEOUT":
      return new Refused(ErrorCode.browser_timeout, error.message, data);
    case "EVALUATE_TOO_LARGE":
    case "REF_NOT_FOUND":
      return new Refused(ErrorCode.bad_request, error.message, data);
    case "ACTION_FAILED":
    case "CDP_PROTOCOL_ERROR":
      return new Refused(ErrorCode.runtime_error, error.message, data);
    default:
      return new Refused(ErrorCode.runtime_error, error.message, data);
  }
}

function toTabState(info: TabInfo, viewport: BrowserViewport): BrowserTabState {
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
    updatedAt: info.lastActivityAt,
  };
  if (info.secretTaint) {
    return {
      ...base,
      control: "secretTaint",
      secretTaint: true,
    };
  }
  if (info.controller === "agent") {
    return {
      ...base,
      control: "agent",
      secretTaint: false,
    };
  }
  if (info.controller === "human") {
    return {
      ...base,
      control: "human",
      secretTaint: false,
    };
  }
  return {
    ...base,
    control: "idle",
    secretTaint: false,
  };
}

function toActionEffects(effects: ActionEffects): BrowserActionEffects {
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

function emptyEffects(state: BrowserTabState): BrowserActionEffects {
  return {
    urlChanged: false,
    url: state.url,
    title: state.title,
    newConsoleErrors: [],
    dialogsHandled: [],
    openedTabIds: [],
  };
}

function mergeEffects(
  first: BrowserActionEffects,
  second: BrowserActionEffects,
): BrowserActionEffects {
  const combinedErrors = [
    ...first.newConsoleErrors,
    ...second.newConsoleErrors,
  ].slice(0, 5);
  const loadError = second.loadError ?? first.loadError;
  return {
    urlChanged: first.urlChanged || second.urlChanged,
    url: second.url,
    title: second.title,
    newConsoleErrors: combinedErrors,
    ...(loadError !== undefined ? { loadError } : {}),
    dialogsHandled: [...first.dialogsHandled, ...second.dialogsHandled],
    openedTabIds: [...first.openedTabIds, ...second.openedTabIds],
  };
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
    default:
      return "log";
  }
}

function mapEngineCloseReason(
  reason: Extract<EngineEvent, { readonly type: "tabClosed" }>["reason"],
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
    case "engine_closed":
      return "process_exited";
    default:
      return "process_exited";
  }
}

function mapDoctorDiagnostics(
  report: BrowserDoctorReport,
  attachReachable: boolean,
): BrowserDiagnostic[] {
  const diagnostics: BrowserDiagnostic[] = [];
  for (const issue of report.issues) {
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
          message:
            "Browser executable failed `--version` check; verify required shared libraries are installed.",
        });
        break;
    }
  }
  return diagnostics;
}

function parseEnvAttachPort(
  env: Readonly<NodeJS.ProcessEnv>,
): number | undefined {
  const raw = env.YUKI_CHROME_ATTACH_PORT?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  return isValidLoopbackPort(parsed) ? parsed : undefined;
}

function shouldRunHeadless(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return env.YUKI_CHROME_HEADLESS?.trim() !== "0";
}

function toClickButton(
  button: BrowserMouseButton | undefined,
): "left" | "middle" | "right" | undefined {
  if (button === undefined || button === "left") {
    return button;
  }
  if (button === "middle" || button === "right") {
    return button;
  }
  return "left";
}

function toHumanMouseButton(
  button: BrowserMouseButton | undefined,
): "none" | "left" | "middle" | "right" | undefined {
  if (
    button === undefined ||
    button === "none" ||
    button === "left" ||
    button === "middle" ||
    button === "right"
  ) {
    return button;
  }
  return "left";
}

function sanitizeVersionDisplay(
  raw: string | null | undefined,
): string | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  // Never expose raw filesystem paths in `browserVersion`.
  const firstLine = trimmed.split(/\r?\n/u)[0]?.trim() ?? "";
  if (
    firstLine.length === 0 ||
    firstLine.startsWith("/") ||
    /^[A-Za-z]:\\/u.test(firstLine)
  ) {
    return undefined;
  }
  return firstLine.slice(0, 120);
}

function scheduleOversizedAck(
  engine: BrowserEngine,
  browserId: string,
  viewerId: string,
  seq: number,
): void {
  queueMicrotask(() => {
    try {
      engine.ackScreencastFrame(browserId, viewerId, seq);
    } catch {
      // Tab or viewer was closed before microtask ran.
    }
  });
}

async function executeInputEvent(
  tab: ReturnType<BrowserEngine["getTab"]>,
  event: BrowserInputEvent,
): Promise<string | undefined> {
  switch (event.kind) {
    case "mouse": {
      const button = toHumanMouseButton(event.button);
      const humanEvent: HumanInputEvent = {
        kind: "mouse",
        action: event.action,
        x: event.x,
        y: event.y,
        ...(button !== undefined ? { button } : {}),
        ...(event.clickCount !== undefined
          ? { clickCount: event.clickCount }
          : {}),
        modifiers: modifiersToBitmask(event.modifiers),
      };
      await tab.dispatchHumanInput(humanEvent);
      return undefined;
    }
    case "wheel": {
      await tab.dispatchHumanInput({
        kind: "wheel",
        x: event.x,
        y: event.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers: modifiersToBitmask(event.modifiers),
      });
      return undefined;
    }
    case "key": {
      await tab.dispatchHumanInput({
        kind: "key",
        action: event.action,
        key: event.key,
        ...(event.code !== undefined ? { code: event.code } : {}),
        ...(event.text !== undefined ? { text: event.text } : {}),
        modifiers: modifiersToBitmask(event.modifiers),
      });
      return undefined;
    }
    case "insertText": {
      await tab.dispatchHumanInput({
        kind: "insertText",
        text: event.text,
      });
      return undefined;
    }
    case "clipboard": {
      const copied = await tab.clipboardAction(event.action, event.text);
      return copied;
    }
    case "dialogResponse":
      return undefined;
    case "selectPopupResponse": {
      await tab.respondToSelectPopup(event.popupId, event.selectedIndices);
      return undefined;
    }
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ manager */

export function createRemoteBrowsers(
  options: RemoteBrowsersOptions,
): RemoteBrowsers {
  const maxPerScope = Math.max(
    1,
    options.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
  );
  const maxTotal = Math.max(1, options.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS);
  const browserIdleTimeoutMs =
    options.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_MS;
  const tabIdleTimeoutMs = options.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_MS;
  const unattendedMs = options.unattendedMs ?? DEFAULT_BROWSER_IDLE_MS;
  const now = options.now ?? ((): number => Date.now());
  const createEngine =
    options.createEngine ??
    ((engineOptions: BrowserEngineOptions): BrowserEngine =>
      new BrowserEngine(engineOptions));
  const probeEnvironment = options.probeEnvironment ?? probeBrowserEnvironment;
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
  let unattendedSince: number | null = null;
  let inFlightCommands = 0;
  let closingAll: Promise<void> | null = null;

  const countViewers = (): number => {
    let total = 0;
    for (const tab of tabs.values()) {
      total += tab.viewers.size;
    }
    return total;
  };

  const requireTrackedTab = (browserId: string): TrackedTab => {
    const tracked = tabs.get(browserId);
    if (tracked === undefined) {
      throw new Refused(
        ErrorCode.unknown_browser,
        `browser tab ${browserId} is not known here`,
        { browserId },
      );
    }
    return tracked;
  };

  const handleEngineEvent = (entry: EngineEntry, event: EngineEvent): void => {
    switch (event.type) {
      case "tabOpened": {
        if (tabs.has(event.tab.tabId)) {
          return;
        }
        // Adopt popup tabs (`window.open` / `target="_blank"`) emitted by the engine.
        const profile: BrowserProfileView = event.tab.contextKey.startsWith(
          "incognito:",
        )
          ? { kind: "incognito" }
          : { kind: "named", name: entry.profileName };
        const tracked: TrackedTab = {
          browserId: event.tab.tabId,
          engineKey: entry.key,
          engine: entry.engine,
          mode: entry.mode,
          profile,
          scope: event.tab.scope,
          startedAt: event.tab.createdAt,
          viewport: BROWSER_DEFAULT_VIEWPORT,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);
        options.onState({
          browserId: tracked.browserId,
          state: toTabState(event.tab, tracked.viewport),
        });
        return;
      }
      case "tabStateChanged": {
        const tracked = tabs.get(event.tab.tabId);
        if (tracked === undefined) {
          return;
        }
        options.onState({
          browserId: tracked.browserId,
          state: toTabState(event.tab, tracked.viewport),
        });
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
        const reason = mapEngineCloseReason(
          event.reason,
          tracked.pendingCloseReason,
        );
        options.onClosed({
          browserId: event.tabId,
          reason,
        });
        return;
      }
      case "browserStarted": {
        options.log("browser", "engine started", {
          key: entry.key,
          mode: event.mode,
        });
        return;
      }
      case "browserStopped": {
        options.log("browser", "engine stopped", {
          key: entry.key,
          reason: event.reason,
        });
      }
    }
  };

  const getOrCreateEngine = (
    mode: BrowserBackendMode,
    profileName: string,
    attachPort: number | null,
  ): EngineEntry => {
    const key =
      mode === "attach"
        ? `attach:${String(attachPort)}`
        : `managed:${profileName}`;
    const existing = engines.get(key);
    if (existing !== undefined && !existing.engine.isClosed()) {
      return existing;
    }

    const managed: ManagedLaunchOptions = {
      dataDir: options.root,
      profileName,
      headless: shouldRunHeadless(options.env),
      env: options.env,
    };

    const entryRef: { current: EngineEntry | null } = { current: null };
    const engineOptions: BrowserEngineOptions = {
      mode,
      ...(mode === "managed"
        ? { managed }
        : {
            attach: {
              target: attachPort ?? 9222,
              connectTimeoutMs: 5000,
            },
          }),
      limits: {
        maxPerScope,
        maxTotal,
      },
      idle: {
        browserIdleTimeoutMs,
        tabIdleTimeoutMs,
      },
      defaultViewport: BROWSER_DEFAULT_VIEWPORT,
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      now,
      onEvent: (event): void => {
        if (entryRef.current !== null) {
          handleEngineEvent(entryRef.current, event);
        }
      },
    };
    const engine = createEngine(engineOptions);
    const entry: EngineEntry = {
      key,
      mode,
      profileName,
      attachPort,
      engine,
    };
    entryRef.current = entry;
    engines.set(key, entry);
    return entry;
  };

  const pickEvictionCandidate = (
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
        info = candidate.engine.getTab(candidate.browserId).info();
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
    const scopeTabs = [...tabs.values()].filter((tab) => tab.scope === scope);
    if (scopeTabs.length >= maxPerScope) {
      const victim = pickEvictionCandidate(scopeTabs);
      if (victim === null) {
        throw new Refused(
          ErrorCode.browser_limit_reached,
          `Workspace scope reached max browser tab limit (${String(maxPerScope)})`,
          { scope, maxPerScope },
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      await victim.engine.closeTab(victim.browserId);
    }

    if (tabs.size >= maxTotal) {
      const victim = pickEvictionCandidate([...tabs.values()]);
      if (victim === null) {
        throw new Refused(
          ErrorCode.browser_limit_reached,
          `Remote node reached max total browser tab limit (${String(maxTotal)})`,
          { maxTotal },
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      await victim.engine.closeTab(victim.browserId);
    }
  };

  const emitViewerFrame = (
    viewer: TrackedViewer,
    frame: ScreencastFrame,
  ): void => {
    viewer.lastSentSeq = frame.seq;
    viewer.awaitingAckSeq = frame.seq;
    options.onFrame(viewer.clientId, {
      browserId: viewer.browserId,
      viewerId: viewer.viewerId,
      seq: frame.seq,
      jpegBase64: frame.dataBase64,
      width: frame.width,
      height: frame.height,
      timestamp: frame.timestamp,
    });
  };

  const executeCommand = async (
    tracked: TrackedTab,
    actor: "human" | "agent",
    command: BrowserCommand,
  ): Promise<BrowserCommandResult> => {
    const tab = tracked.engine.getTab(tracked.browserId);
    switch (command.kind) {
      case "navigate": {
        if (!isAllowedBrowserUrl(command.url)) {
          throw new Refused(
            ErrorCode.browser_policy_denied,
            `Navigation URL is blocked by browser policy: ${command.url}`,
            { url: command.url },
          );
        }
        const res = await tab.navigate(command.url, {
          actor,
          ...(command.timeoutMs !== undefined
            ? { timeoutMs: command.timeoutMs }
            : {}),
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "back": {
        const res = await tab.back({ actor });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "forward": {
        const res = await tab.forward({ actor });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "reload": {
        const res = await tab.reload({
          actor,
          ...(command.ignoreCache !== undefined
            ? { ignoreCache: command.ignoreCache }
            : {}),
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "stop": {
        const res = await tab.stop({ actor });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "snapshot": {
        const res = await tab.snapshot({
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
          tree: res.yaml,
          refCount: res.totalRefs,
          truncated: res.truncated,
          delta: res.isDelta,
          url: res.url,
          title: res.title,
        };
      }
      case "screenshot": {
        const res = await tab.screenshot({
          ...(command.fullPage !== undefined
            ? { fullPage: command.fullPage }
            : {}),
          ...(command.format !== undefined ? { format: command.format } : {}),
          ...(command.quality !== undefined
            ? { quality: command.quality }
            : {}),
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
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
          ...(command.level !== undefined ? { level: command.level } : {}),
        });
        const entries: BrowserConsoleEntry[] = [];
        for (const entry of rawEntries) {
          entries.push({
            level: mapConsoleLevel(entry.level),
            text: entry.text,
            timestamp: entry.timestamp,
            ...(entry.url !== undefined ? { url: entry.url } : {}),
            ...(entry.lineNumber !== undefined
              ? { lineNumber: entry.lineNumber }
              : {}),
          });
        }
        return {
          kind: "console",
          entries,
          droppedCount: 0,
        };
      }
      case "network": {
        const rawEntries = await tab.network({
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
          ...(command.includeBody !== undefined
            ? { includeBody: command.includeBody }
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
              ? { durationMs: Math.max(0, entry.finishedAt - entry.startedAt) }
              : {}),
            ...(entry.responseBody !== undefined
              ? { responseBody: entry.responseBody }
              : {}),
          });
        }
        return {
          kind: "network",
          entries,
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
          throw badRequest("click requires either ref or numeric x and y");
        }
        const button = toClickButton(command.button);
        const res = await tab.click(target, {
          actor,
          ...(button !== undefined ? { button } : {}),
          ...(command.clickCount !== undefined
            ? { clickCount: command.clickCount }
            : {}),
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "fill": {
        const res = await tracked.engine.fill(
          tracked.browserId,
          { ref: command.ref },
          command.value,
          { actor },
        );
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "type": {
        const first = await tab.type(
          command.ref !== undefined ? { ref: command.ref } : undefined,
          command.text,
          { actor },
        );
        let effects = toActionEffects(first.effects);
        if (command.submit === true) {
          const pressed = await tab.press("Enter", { actor });
          effects = mergeEffects(effects, toActionEffects(pressed.effects));
        }
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects,
        };
      }
      case "press": {
        const modifiers = modifiersToBitmask(command.modifiers);
        const res = await tab.press(command.key, { actor, modifiers });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "select": {
        const res = await tab.select({ ref: command.ref }, command.values, {
          actor,
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "scroll": {
        const res = await tab.scroll({
          actor,
          ...(command.ref !== undefined
            ? { target: { ref: command.ref } }
            : {}),
          ...(command.deltaX !== undefined ? { deltaX: command.deltaX } : {}),
          ...(command.deltaY !== undefined ? { deltaY: command.deltaY } : {}),
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "upload": {
        const res = await tab.upload({ ref: command.ref }, command.paths, {
          actor,
        });
        return {
          kind: "action",
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "wait": {
        const res = await tab.wait({
          ...(command.text !== undefined ? { text: command.text } : {}),
          ...(command.url !== undefined ? { url: command.url } : {}),
          ...(command.selector !== undefined
            ? { selector: command.selector }
            : {}),
          ...(command.networkIdle !== undefined
            ? { networkIdle: command.networkIdle }
            : {}),
          ...(command.timeoutMs !== undefined
            ? { timeoutMs: command.timeoutMs }
            : {}),
        });
        return {
          kind: "wait",
          matched: true,
          state: toTabState(tab.info(), tracked.viewport),
          effects: toActionEffects(res.effects),
        };
      }
      case "evaluate": {
        if (tab.secretTaint()) {
          throw new Refused(
            ErrorCode.browser_policy_denied,
            "evaluate is blocked while secretTaint is active on this tab",
            { engineCode: "SECRET_TAINT_BLOCKED" },
          );
        }
        const res = await tab.evaluate(command.expression, { actor });
        if (res.exception !== undefined) {
          throw new Refused(ErrorCode.runtime_error, res.exception, {
            exception: res.exception,
          });
        }
        return {
          kind: "evaluate",
          value: res.value,
        };
      }
      case "input": {
        const clipboardText = await executeInputEvent(tab, command.event);
        const state = toTabState(tab.info(), tracked.viewport);
        return {
          kind: "action",
          state,
          effects: emptyEffects(state),
          ...(clipboardText !== undefined ? { clipboardText } : {}),
        };
      }
      case "control": {
        switch (command.action.kind) {
          case "takeover":
            tab.setController("human");
            break;
          case "release":
            tab.setSecretTaint(false);
            tab.setController("idle");
            break;
          case "secretTaint":
            tab.setSecretTaint(command.action.enabled);
            if (command.action.enabled) {
              tab.setController("human");
            }
            break;
        }
        const state = toTabState(tab.info(), tracked.viewport);
        return {
          kind: "action",
          state,
          effects: emptyEffects(state),
        };
      }
      case "setViewport": {
        tracked.viewport = command.viewport;
        const firstViewer = tracked.viewers.values().next().value;
        if (firstViewer !== undefined) {
          const vp: Viewport = command.viewport;
          await tracked.engine.updateViewport(
            tracked.browserId,
            firstViewer.viewerId,
            vp,
          );
        }
        const state = toTabState(tab.info(), tracked.viewport);
        return {
          kind: "action",
          state,
          effects: emptyEffects(state),
        };
      }
      case "readDownload": {
        const chunk = await tracked.engine.readDownloadChunk(
          command.downloadId,
          command.offset,
          command.maxBytes,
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
        await tracked.engine.discardDownload(command.downloadId);
        const state = toTabState(tab.info(), tracked.viewport);
        return {
          kind: "action",
          state,
          effects: emptyEffects(state),
        };
      }
      default:
        throw badRequest("unsupported browser command");
    }
  };

  const closeAll = async (reason?: BrowserCloseReason): Promise<void> => {
    if (closingAll !== null) {
      await closingAll;
      return;
    }
    const run = (async (): Promise<void> => {
      if (reason !== undefined) {
        for (const tracked of tabs.values()) {
          tracked.pendingCloseReason = reason;
        }
      }
      const snapshot = [...engines.values()];
      engines.clear();
      await Promise.allSettled(
        snapshot.map(async (entry) => {
          await entry.engine.close();
        }),
      );
      tabs.clear();
      unattendedSince = null;
    })();
    closingAll = run;
    try {
      await run;
    } finally {
      if (closingAll === run) {
        closingAll = null;
      }
    }
  };

  return {
    async probe(rawParams): Promise<RemoteBrowserProbeReply> {
      const params = parseProbeParams(rawParams);
      try {
        const doctor = await probeEnvironment({
          dataDir: options.root,
          env: options.env,
          ...(options.platform !== undefined
            ? { platform: options.platform }
            : {}),
        });
        const managedAvailable = doctor.ok && doctor.executablePath !== null;
        const envAttachPort = parseEnvAttachPort(options.env);
        const targetAttachPort = params.checkAttachPort ?? envAttachPort;

        let attachReachable = false;
        let attachVersion: string | undefined = undefined;
        let attachProbeFailed = false;
        let attachErrorMessage = "";

        if (targetAttachPort !== undefined) {
          try {
            const resolved = await probeAttach(
              targetAttachPort,
              DEFAULT_ATTACH_PROBE_TIMEOUT_MS,
            );
            attachReachable = true;
            attachVersion = sanitizeVersionDisplay(resolved.browserVersion);
          } catch (error: unknown) {
            attachProbeFailed = true;
            attachErrorMessage =
              error instanceof Error ? error.message : String(error);
          }
        }

        const diagnostics = mapDoctorDiagnostics(doctor, attachReachable);
        if (attachProbeFailed && targetAttachPort !== undefined) {
          diagnostics.push({
            code: "attach_unreachable",
            severity: managedAvailable ? "warning" : "error",
            message: `Local Chrome debug port 127.0.0.1:${String(targetAttachPort)} is unreachable: ${attachErrorMessage}`,
          });
        }

        const attachCapable =
          targetAttachPort === undefined ? true : attachReachable;
        const supportedModes: BrowserBackendMode[] = [];
        if (managedAvailable) {
          supportedModes.push("managed");
        }
        if (attachCapable) {
          supportedModes.push("attach");
        }

        const available = managedAvailable || attachReachable;
        const defaultMode: BrowserBackendMode =
          !managedAvailable && attachReachable ? "attach" : "managed";
        const browserVersion =
          sanitizeVersionDisplay(doctor.version) ?? attachVersion;

        const capabilities: BrowserNodeCapabilities = {
          managed: managedAvailable,
          attach: attachCapable,
          headless: managedAvailable && shouldRunHeadless(options.env),
          persistentProfiles: managedAvailable,
          maxTabs: maxTotal,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        };

        return {
          available,
          defaultMode,
          supportedModes,
          ...(browserVersion !== undefined ? { browserVersion } : {}),
          capabilities,
          activeTabs: tabs.size,
          diagnostics,
        };
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    },

    async open(rawParams): Promise<RemoteBrowserOpenReply> {
      const params = parseOpenParams(rawParams);
      const profileView = resolveBrowserProfile(params.profile);
      if (profileView === null) {
        throw badRequest(
          "profile.name must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
        );
      }
      const mode: BrowserBackendMode = params.mode ?? "managed";
      const attachPort =
        mode === "attach"
          ? (params.attachPort ?? parseEnvAttachPort(options.env))
          : null;
      if (mode === "attach" && attachPort === undefined) {
        throw badRequest(
          "attach mode requires a loopback attachPort (1..65535)",
        );
      }

      const engineProfileName =
        mode === "managed" && profileView.kind === "named"
          ? profileView.name
          : BROWSER_DEFAULT_PROFILE;

      let context: BrowserContextSpec = "default";
      if (profileView.kind === "incognito") {
        context = "incognito";
      } else if (
        mode === "attach" &&
        profileView.name !== BROWSER_DEFAULT_PROFILE
      ) {
        context = { isolated: profileView.name };
      }

      const viewport = params.viewport ?? BROWSER_DEFAULT_VIEWPORT;
      const entry = getOrCreateEngine(
        mode,
        engineProfileName,
        attachPort ?? null,
      );

      inFlightCommands += 1;
      try {
        await enforceGlobalLimits(params.scope);
        const tabInfo = await entry.engine.openTab({
          scope: params.scope,
          context,
          viewport,
          ...(params.url !== undefined ? { url: params.url } : {}),
          ...(params.workspaceRoot !== undefined
            ? { allowedUploadRoots: [params.workspaceRoot] }
            : {}),
        });
        const tracked: TrackedTab = {
          browserId: tabInfo.tabId,
          engineKey: entry.key,
          engine: entry.engine,
          mode,
          profile: profileView,
          scope: params.scope,
          startedAt: tabInfo.createdAt,
          viewport,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);
        unattendedSince = null;
        return {
          browserId: tracked.browserId,
          mode,
          profile: profileView,
          state: toTabState(tabInfo, viewport),
          startedAt: tracked.startedAt,
        };
      } catch (error: unknown) {
        throw mapEngineError(error);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
      }
    },

    async close(rawParams): Promise<RemoteBrowserCloseReply> {
      const params = parseCloseParams(rawParams);
      const tracked = requireTrackedTab(params.browserId);
      tracked.pendingCloseReason = params.reason ?? "user_closed";
      inFlightCommands += 1;
      try {
        await tracked.engine.closeTab(tracked.browserId);
        return { closed: true };
      } catch (error: unknown) {
        throw mapEngineError(error);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
      }
    },

    async command(rawParams): Promise<BrowserCommandResult> {
      const params = parseCommandParams(rawParams);
      const tracked = requireTrackedTab(params.browserId);
      unattendedSince = null;
      inFlightCommands += 1;
      try {
        return await executeCommand(tracked, params.actor, params.command);
      } catch (error: unknown) {
        throw mapEngineError(error);
      } finally {
        inFlightCommands = Math.max(0, inFlightCommands - 1);
      }
    },

    async streamAttach(
      clientId,
      rawParams,
    ): Promise<RemoteBrowserStreamAttachReply> {
      const params = parseStreamAttachParams(rawParams);
      const tracked = requireTrackedTab(params.browserId);
      const maxFrameBytes = Math.min(
        BROWSER_FRAME_MAX_BYTES,
        params.maxFrameBytes ?? BROWSER_FRAME_MAX_BYTES,
      );

      if (tracked.viewers.has(params.viewerId)) {
        tracked.viewers.delete(params.viewerId);
        await tracked.engine.detachScreencast(
          tracked.browserId,
          params.viewerId,
        );
      }

      const viewer: TrackedViewer = {
        browserId: tracked.browserId,
        viewerId: params.viewerId,
        clientId,
        maxFrameBytes,
        lastSentSeq: 0,
        awaitingAckSeq: null,
        deferredFrame: null,
      };
      tracked.viewers.set(params.viewerId, viewer);
      tracked.viewport = params.viewport;
      unattendedSince = null;

      try {
        await tracked.engine.attachScreencast(
          tracked.browserId,
          params.viewerId,
          {
            viewport: params.viewport,
            onFrame: (frame): void => {
              const current = tracked.viewers.get(params.viewerId);
              if (current !== viewer) {
                return;
              }
              if (
                !fitsBrowserFrameData(frame.dataBase64, viewer.maxFrameBytes)
              ) {
                options.log("browser", "dropped oversized or invalid frame", {
                  browserId: tracked.browserId,
                  viewerId: params.viewerId,
                  seq: frame.seq,
                  base64Length: frame.dataBase64.length,
                  maxFrameBytes: viewer.maxFrameBytes,
                });
                scheduleOversizedAck(
                  tracked.engine,
                  tracked.browserId,
                  params.viewerId,
                  frame.seq,
                );
                return;
              }
              if (!options.isClientWritable(viewer.clientId)) {
                viewer.deferredFrame = frame;
                return;
              }
              emitViewerFrame(viewer, frame);
            },
          },
        );
        const info = tracked.engine.getTab(tracked.browserId).info();
        return {
          state: toTabState(info, tracked.viewport),
          lastSeq: viewer.lastSentSeq,
          maxFrameBytes,
          ackWindow: BROWSER_STREAM_ACK_WINDOW,
        };
      } catch (error: unknown) {
        tracked.viewers.delete(params.viewerId);
        throw mapEngineError(error);
      }
    },

    async streamDetach(
      _clientId,
      rawParams,
    ): Promise<RemoteBrowserStreamDetachReply> {
      const params = parseStreamDetachParams(rawParams);
      const tracked = requireTrackedTab(params.browserId);
      const existed = tracked.viewers.delete(params.viewerId);
      try {
        await tracked.engine.detachScreencast(
          tracked.browserId,
          params.viewerId,
        );
        return { detached: existed };
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    },

    streamAck(clientId, rawParams): RemoteBrowserStreamAckReply {
      const params = parseStreamAckParams(rawParams);
      const tracked = requireTrackedTab(params.browserId);
      const viewer = tracked.viewers.get(params.viewerId);
      if (viewer === undefined || viewer.clientId !== clientId) {
        return { ok: false };
      }
      if (viewer.awaitingAckSeq === params.seq) {
        viewer.awaitingAckSeq = null;
      }
      try {
        tracked.engine.ackScreencastFrame(
          tracked.browserId,
          params.viewerId,
          params.seq,
        );
        return { ok: true };
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    },

    onClientWritable(clientId): void {
      if (!options.isClientWritable(clientId)) {
        return;
      }
      for (const tracked of tabs.values()) {
        for (const viewer of tracked.viewers.values()) {
          if (viewer.clientId !== clientId || viewer.deferredFrame === null) {
            continue;
          }
          if (!options.isClientWritable(clientId)) {
            return;
          }
          const frame = viewer.deferredFrame;
          viewer.deferredFrame = null;
          emitViewerFrame(viewer, frame);
        }
      }
    },

    async detachClient(clientId): Promise<void> {
      const detachments: Promise<void>[] = [];
      for (const tracked of tabs.values()) {
        for (const viewer of tracked.viewers.values()) {
          if (viewer.clientId !== clientId) {
            continue;
          }
          tracked.viewers.delete(viewer.viewerId);
          detachments.push(
            tracked.engine.detachScreencast(tracked.browserId, viewer.viewerId),
          );
        }
      }
      if (detachments.length > 0) {
        await Promise.allSettled(detachments);
      }
    },

    async tick(nowMs, attended): Promise<void> {
      // Remove stopped engines that no longer hold any live tabs.
      for (const [key, entry] of engines.entries()) {
        const hasTabs = [...tabs.values()].some((tab) => tab.engineKey === key);
        if (!hasTabs && !entry.engine.isRunning()) {
          engines.delete(key);
        }
      }

      if (attended) {
        unattendedSince = null;
        return;
      }

      const hasWork =
        tabs.size > 0 ||
        [...engines.values()].some((entry) => entry.engine.isRunning());
      if (!hasWork) {
        unattendedSince = null;
        return;
      }

      if (unattendedSince === null) {
        unattendedSince = nowMs;
        return;
      }
      if (unattendedMs > 0 && nowMs - unattendedSince >= unattendedMs) {
        options.log("browser", "reaping unattended browser processes", {
          tabs: tabs.size,
          engines: engines.size,
          unattendedMs,
        });
        await closeAll("idle_timeout");
      }
    },

    hasLiveTabs(): boolean {
      return tabs.size > 0;
    },

    hasInFlightCommands(): boolean {
      return inFlightCommands > 0;
    },

    status(): RemoteBrowsersStatus {
      return {
        activeTabs: tabs.size,
        engines: engines.size,
        viewers: countViewers(),
        inFlightCommands,
      };
    },

    closeAll,
  };
}
