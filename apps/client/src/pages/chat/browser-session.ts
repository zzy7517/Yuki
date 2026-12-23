/**
 * Pure protocol helpers for `CenterBrowserTabView`: URL normalization against the EMBRACE
 * allowlist, viewport clamping, runtime wire-event guards, WebView bridge message validation,
 * and human-readable browser error/close formatting.
 */
import {
  BROWSER_MAX_DPR,
  BROWSER_MAX_VIEWPORT_DIMENSION,
  BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS,
  BROWSER_MIN_DPR,
  BROWSER_MIN_VIEWPORT_DIMENSION,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  type BrowserBackendMode,
  type BrowserCloseReason,
  type BrowserControlState,
  type BrowserCursorKind,
  type BrowserDownloadState,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserMouseButton,
  type BrowserNodeKind,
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
import { uiText } from "../../i18n";
import { codeOf, workspaceProblem } from "./workspace-policy";

export type BrowserEnded =
  | { reason: BrowserCloseReason; message?: string }
  | { reason: "gone"; message?: string };

export type BrowserPlayerOutbound =
  | { kind: "ready"; viewport: BrowserViewport }
  | { kind: "ack"; seq: number }
  | { kind: "resize"; viewport: BrowserViewport }
  | { kind: "input"; event: BrowserInputEvent };

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LOOPBACK_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?$/i;
const DOTTED_HOST_PORT_RE =
  /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+:\d+(?:[/?#].*)?$/;

const VALID_BUTTONS = new Set<BrowserMouseButton>([
  "none",
  "left",
  "middle",
  "right",
  "back",
  "forward",
]);

const VALID_CURSORS = new Set<BrowserCursorKind>([
  "default",
  "pointer",
  "text",
  "crosshair",
  "move",
  "not-allowed",
  "wait",
  "progress",
  "grab",
  "grabbing",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "zoom-in",
  "zoom-out",
]);

const VALID_CLOSE_REASONS = new Set<BrowserCloseReason>([
  "user_closed",
  "agent_closed",
  "idle_timeout",
  "evicted_lru",
  "node_disconnected",
  "process_exited",
  "workspace_closed",
  "error",
]);

const VALID_DIALOG_TYPES = new Set([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);

const VALID_DOWNLOAD_STATES = new Set<BrowserDownloadState>([
  "started",
  "completed",
  "canceled",
  "failed",
]);

const MAX_PLAYER_MESSAGE_BYTES = 64 * 1024;
const MAX_INPUT_TEXT_CHARS = 32 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Normalize a user-entered address bar string and enforce `isAllowedBrowserUrl`.
 * Rejects disallowed schemes (`file://`, `chrome://`, `javascript:`, `data:`) without
 * rewriting them. Prepends `http://` for loopback hosts and `https://` for bare hostnames.
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "about:blank") return trimmed;
  if (LOOPBACK_HOST_RE.test(trimmed)) {
    const candidate = `http://${trimmed}`;
    return isAllowedBrowserUrl(candidate) ? candidate : null;
  }
  if (DOTTED_HOST_PORT_RE.test(trimmed)) {
    const candidate = `https://${trimmed}`;
    return isAllowedBrowserUrl(candidate) ? candidate : null;
  }
  if (SCHEME_RE.test(trimmed)) {
    return isAllowedBrowserUrl(trimmed) ? trimmed : null;
  }
  const candidate = `https://${trimmed}`;
  return isAllowedBrowserUrl(candidate) ? candidate : null;
}

/** Whether a URL is safe to hand to the OS external browser (`http://` or `https://`). */
export function isExternalOpenableUrl(url: string): boolean {
  return url !== "about:blank" && isAllowedBrowserUrl(url);
}

/**
 * Clamp raw viewport dimensions from the WebView player into valid wire bounds so
 * `fitsBrowserViewport` always holds.
 */
export function clampBrowserViewport(raw: {
  width?: unknown;
  height?: unknown;
  dpr?: unknown;
}): BrowserViewport | null {
  if (
    typeof raw.width !== "number" ||
    typeof raw.height !== "number" ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height)
  ) {
    return null;
  }
  const width = Math.min(
    BROWSER_MAX_VIEWPORT_DIMENSION,
    Math.max(BROWSER_MIN_VIEWPORT_DIMENSION, Math.round(raw.width)),
  );
  const height = Math.min(
    BROWSER_MAX_VIEWPORT_DIMENSION,
    Math.max(BROWSER_MIN_VIEWPORT_DIMENSION, Math.round(raw.height)),
  );
  const rawDpr =
    typeof raw.dpr === "number" && Number.isFinite(raw.dpr) ? raw.dpr : 1;
  let dpr = Math.min(BROWSER_MAX_DPR, Math.max(BROWSER_MIN_DPR, rawDpr));
  // Round DPR to 2 decimals for stable comparisons and avoid exceeding physical pixel cap.
  dpr = Math.round(dpr * 100) / 100;
  const maxDprForPixels = Math.sqrt(
    BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS / (width * height),
  );
  if (dpr > maxDprForPixels) {
    dpr = Math.max(BROWSER_MIN_DPR, Math.floor(maxDprForPixels * 100) / 100);
  }
  const viewport: BrowserViewport = { width, height, dpr };
  return fitsBrowserViewport(viewport) ? viewport : null;
}

export function sameBrowserViewport(
  a: BrowserViewport,
  b: BrowserViewport,
): boolean {
  return a.width === b.width && a.height === b.height && a.dpr === b.dpr;
}

/** Validate a cursor hint before forwarding into CSS. */
export function safeBrowserCursor(
  cursor: unknown,
): BrowserCursorKind | undefined {
  return typeof cursor === "string" &&
    VALID_CURSORS.has(cursor as BrowserCursorKind)
    ? (cursor as BrowserCursorKind)
    : undefined;
}

/** Display title for a browser tab pill: page title, else hostname, else numbered fallback. */
export function browserTabDisplayTitle(
  state: Pick<BrowserTabState, "title" | "url"> | undefined,
  fallbackNumber: number,
): string {
  const title = state?.title?.trim();
  if (title) return title;
  const url = state?.url?.trim();
  if (url && url !== "about:blank" && isAllowedBrowserUrl(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.host) return parsed.host;
    } catch {
      // Fall through to numbered label.
    }
  }
  return uiText("centerBrowserName", { index: fallbackNumber });
}

/** Concise badge text describing where a browser tab executes (e.g. `dev · 无头` / `MacBook-Pro-96`). */
export function browserNodeBadgeText(input: {
  nodeKind: BrowserNodeKind;
  nodeLabel: string;
  mode: BrowserBackendMode;
}): string {
  const label = input.nodeLabel.trim();
  if (input.mode === "attach") {
    return label
      ? `${label} · ${uiText("browserNodeAttach")}`
      : uiText("browserNodeAttach");
  }
  if (input.nodeKind === "client") {
    return label || uiText("browserNodeClient");
  }
  return label
    ? `${label} · ${uiText("browserNodeHeadless")}`
    : uiText("browserNodeHeadless");
}

/** Map wire error codes from `taskWorkspace.browser*` calls to user-facing copy. */
export function browserProblem(error: unknown): string {
  switch (codeOf(error)) {
    case "unknown_browser":
      return uiText("browserClosedGone");
    case "browser_unavailable":
      return uiText("browserErrorUnavailable");
    case "browser_policy_denied":
      return uiText("browserErrorPolicyDenied");
    case "browser_control_conflict":
      return uiText("browserErrorControlConflict");
    case "browser_limit_reached":
      return uiText("browserErrorLimitReached");
    case "browser_timeout":
      return uiText("browserErrorTimeout");
    default:
      return workspaceProblem(error);
  }
}

/** Localized explanation when a browser tab ends or disappears. */
export function browserEndedText(ended: BrowserEnded): string {
  switch (ended.reason) {
    case "gone":
      return uiText("browserClosedGone");
    case "idle_timeout":
      return uiText("browserClosedIdle");
    case "evicted_lru":
      return uiText("browserClosedEvicted");
    case "node_disconnected":
      return uiText("browserClosedNodeDisconnected");
    case "process_exited":
      return uiText("browserClosedProcessExited");
    case "agent_closed":
      return uiText("browserClosedAgent");
    case "error":
      return ended.message?.trim() || uiText("browserClosedGeneric");
    default:
      return uiText("browserClosedGeneric");
  }
}

/* --------------------------------------------------- wire event type guards */

function isControlState(value: unknown): value is BrowserControlState {
  return (
    value === "idle" ||
    value === "agent" ||
    value === "human" ||
    value === "secretTaint"
  );
}

export function isBrowserTabState(value: unknown): value is BrowserTabState {
  if (!isRecord(value)) return false;
  if (
    typeof value.browserId !== "string" ||
    typeof value.url !== "string" ||
    typeof value.title !== "string" ||
    typeof value.loading !== "boolean" ||
    typeof value.canGoBack !== "boolean" ||
    typeof value.canGoForward !== "boolean" ||
    typeof value.consoleErrorCount !== "number" ||
    typeof value.viewerCount !== "number" ||
    typeof value.updatedAt !== "number" ||
    !isControlState(value.control) ||
    typeof value.secretTaint !== "boolean" ||
    !isRecord(value.viewport) ||
    typeof value.viewport.width !== "number" ||
    typeof value.viewport.height !== "number" ||
    typeof value.viewport.dpr !== "number"
  ) {
    return false;
  }
  return true;
}

export function isWorkspaceBrowserFrameEvent(
  data: unknown,
): data is WorkspaceBrowserFrameEvent {
  if (!isRecord(data)) return false;
  return (
    data.kind === "frame" &&
    typeof data.browserId === "string" &&
    typeof data.viewerId === "string" &&
    typeof data.seq === "number" &&
    Number.isInteger(data.seq) &&
    data.seq >= 0 &&
    typeof data.jpegBase64 === "string" &&
    typeof data.width === "number" &&
    typeof data.height === "number" &&
    typeof data.timestamp === "number"
  );
}

export function isWorkspaceBrowserStateEvent(
  data: unknown,
): data is WorkspaceBrowserStateEvent {
  if (!isRecord(data)) return false;
  return data.kind === "state" && isBrowserTabState(data.state);
}

export function isWorkspaceBrowserDialogEvent(
  data: unknown,
): data is WorkspaceBrowserDialogEvent {
  if (!isRecord(data)) return false;
  return (
    data.kind === "dialog" &&
    typeof data.browserId === "string" &&
    typeof data.dialogId === "string" &&
    typeof data.dialogType === "string" &&
    VALID_DIALOG_TYPES.has(data.dialogType) &&
    typeof data.message === "string"
  );
}

export function isWorkspaceBrowserSelectPopupEvent(
  data: unknown,
): data is WorkspaceBrowserSelectPopupEvent {
  if (!isRecord(data)) return false;
  if (
    data.kind !== "selectPopup" ||
    typeof data.browserId !== "string" ||
    typeof data.popupId !== "string" ||
    typeof data.multiple !== "boolean" ||
    !isRecord(data.bounds) ||
    typeof data.bounds.x !== "number" ||
    typeof data.bounds.y !== "number" ||
    typeof data.bounds.width !== "number" ||
    typeof data.bounds.height !== "number" ||
    !Array.isArray(data.options)
  ) {
    return false;
  }
  return data.options.every(
    (item): item is BrowserSelectOption =>
      isRecord(item) &&
      typeof item.index === "number" &&
      Number.isInteger(item.index) &&
      typeof item.label === "string",
  );
}

export function isWorkspaceBrowserDownloadEvent(
  data: unknown,
): data is WorkspaceBrowserDownloadEvent {
  if (!isRecord(data)) return false;
  return (
    data.kind === "download" &&
    typeof data.browserId === "string" &&
    typeof data.downloadId === "string" &&
    typeof data.filename === "string" &&
    typeof data.state === "string" &&
    VALID_DOWNLOAD_STATES.has(data.state as BrowserDownloadState)
  );
}

export function formatBrowserDownloadSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)} ${units[unit]}`;
}

export function isWorkspaceBrowserClosedEvent(
  data: unknown,
): data is WorkspaceBrowserClosedEvent {
  if (!isRecord(data)) return false;
  return (
    data.kind === "closed" &&
    typeof data.browserId === "string" &&
    typeof data.reason === "string" &&
    VALID_CLOSE_REASONS.has(data.reason as BrowserCloseReason)
  );
}

/* ------------------------------------------- WebView player bridge decoder */

function parseModifiers(raw: unknown): BrowserInputModifiers | undefined {
  if (!isRecord(raw)) return undefined;
  const mods: {
    alt?: boolean;
    ctrl?: boolean;
    meta?: boolean;
    shift?: boolean;
  } = {};
  if (raw.alt === true) mods.alt = true;
  if (raw.ctrl === true) mods.ctrl = true;
  if (raw.meta === true) mods.meta = true;
  if (raw.shift === true) mods.shift = true;
  return Object.keys(mods).length > 0 ? mods : undefined;
}

function parseInputEvent(raw: unknown): BrowserInputEvent | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "mouse": {
      if (
        (raw.action !== "move" &&
          raw.action !== "down" &&
          raw.action !== "up") ||
        typeof raw.x !== "number" ||
        typeof raw.y !== "number" ||
        !Number.isFinite(raw.x) ||
        !Number.isFinite(raw.y)
      ) {
        return null;
      }
      const button =
        typeof raw.button === "string" &&
        VALID_BUTTONS.has(raw.button as BrowserMouseButton)
          ? (raw.button as BrowserMouseButton)
          : undefined;
      const clickCount =
        typeof raw.clickCount === "number" &&
        Number.isInteger(raw.clickCount) &&
        raw.clickCount >= 0 &&
        raw.clickCount <= 10
          ? raw.clickCount
          : undefined;
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "mouse",
        action: raw.action,
        x: Math.round(raw.x),
        y: Math.round(raw.y),
        ...(button !== undefined ? { button } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "wheel": {
      if (
        typeof raw.x !== "number" ||
        typeof raw.y !== "number" ||
        typeof raw.deltaX !== "number" ||
        typeof raw.deltaY !== "number" ||
        !Number.isFinite(raw.x) ||
        !Number.isFinite(raw.y) ||
        !Number.isFinite(raw.deltaX) ||
        !Number.isFinite(raw.deltaY)
      ) {
        return null;
      }
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "wheel",
        x: Math.round(raw.x),
        y: Math.round(raw.y),
        deltaX: Math.round(raw.deltaX),
        deltaY: Math.round(raw.deltaY),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "key": {
      if (
        (raw.action !== "down" && raw.action !== "up") ||
        typeof raw.key !== "string" ||
        raw.key.length === 0 ||
        raw.key.length > 64
      ) {
        return null;
      }
      const code =
        typeof raw.code === "string" && raw.code.length <= 64
          ? raw.code
          : undefined;
      const text =
        typeof raw.text === "string" && raw.text.length <= 64
          ? raw.text
          : undefined;
      const repeat = raw.repeat === true ? true : undefined;
      const modifiers = parseModifiers(raw.modifiers);
      return {
        kind: "key",
        action: raw.action,
        key: raw.key,
        ...(code !== undefined ? { code } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(repeat !== undefined ? { repeat } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "insertText": {
      if (
        typeof raw.text !== "string" ||
        raw.text.length === 0 ||
        raw.text.length > MAX_INPUT_TEXT_CHARS
      ) {
        return null;
      }
      return { kind: "insertText", text: raw.text };
    }
    case "clipboard": {
      if (
        raw.action !== "copy" &&
        raw.action !== "cut" &&
        raw.action !== "paste" &&
        raw.action !== "selectAll"
      ) {
        return null;
      }
      if (raw.action === "paste") {
        const text =
          typeof raw.text === "string" &&
          raw.text.length <= MAX_INPUT_TEXT_CHARS
            ? raw.text
            : undefined;
        return {
          kind: "clipboard",
          action: "paste",
          ...(text !== undefined ? { text } : {}),
        };
      }
      return { kind: "clipboard", action: raw.action };
    }
    default:
      return null;
  }
}

/**
 * Parse and authenticate one JSON message arriving from the sandboxed `<WebView>` canvas player.
 * Rejects oversized payloads, mismatched tokens, or malformed events.
 */
export function parseBrowserPlayerMessage(
  raw: string,
  expectedToken: string,
): BrowserPlayerOutbound | null {
  if (!raw || raw.length > MAX_PLAYER_MESSAGE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.token !== expectedToken) return null;
  switch (parsed.kind) {
    case "ready": {
      const viewport = clampBrowserViewport({
        width: parsed.width,
        height: parsed.height,
        dpr: parsed.dpr,
      });
      return viewport ? { kind: "ready", viewport } : null;
    }
    case "ack": {
      if (
        typeof parsed.seq !== "number" ||
        !Number.isInteger(parsed.seq) ||
        parsed.seq < 0
      ) {
        return null;
      }
      return { kind: "ack", seq: parsed.seq };
    }
    case "resize": {
      const viewport = clampBrowserViewport({
        width: parsed.width,
        height: parsed.height,
        dpr: parsed.dpr,
      });
      return viewport ? { kind: "resize", viewport } : null;
    }
    case "input": {
      const event = parseInputEvent(parsed.event);
      return event ? { kind: "input", event } : null;
    }
    default:
      return null;
  }
}
