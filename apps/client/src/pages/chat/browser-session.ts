/**
 * Pure protocol helpers for `CenterBrowserTabView`: EMBRACE URL normalization, viewport clamping,
 * wire-event guards, token-authenticated WebView bridge decoding, and localized error/close copy.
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
  type BrowserInputEvent,
  type BrowserNodeKind,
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

const EXPLICIT_HTTP_RE = /^https?:\/\//iu;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const SINGLE_HOST_PORT_RE =
  /^([a-zA-Z0-9][a-zA-Z0-9-]*):(\d{1,5})(?:[/?#].*)?$/u;
const DOTTED_HOST_PORT_RE =
  /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+:\d{1,5}(?:[/?#].*)?$/u;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

const NON_HOST_SCHEMES = new Set([
  "about",
  "blob",
  "chrome",
  "chrome-extension",
  "data",
  "edge",
  "file",
  "filesystem",
  "ftp",
  "ftps",
  "http",
  "https",
  "javascript",
  "mailto",
  "tel",
  "vbscript",
  "view-source",
  "ws",
  "wss",
]);

const VALID_CLOSE_REASONS = new Set<string>([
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
const VALID_DOWNLOAD_STATES = new Set([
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

function isLocalOrPrivateHost(raw: string): boolean {
  const authority = raw.split(/[/?#]/u, 1)[0] ?? "";
  let host = "";
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    host = close > 0 ? authority.slice(0, close + 1).toLowerCase() : "";
  } else {
    const colon = authority.indexOf(":");
    host = (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
  }
  if (!host) {
    return false;
  }
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host === "[::1]" ||
    host.startsWith("[fe80:") ||
    host.startsWith("[fc") ||
    host.startsWith("[fd")
  ) {
    return true;
  }
  const m = IPV4_RE.exec(host);
  if (!m) {
    return false;
  }
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return false;
  }
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Normalize an address bar string against `isAllowedBrowserUrl`.
 * Rejects disallowed schemes (`file://`, `chrome://`, `javascript:`, `data:`) outright;
 * defaults loopback, private/LAN IPs, `.local`, and single-label `host:port` (e.g. `devbox:3000`)
 * to `http://`, and public bare hosts to `https://`.
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "about:blank") {
    return trimmed;
  }
  if (EXPLICIT_HTTP_RE.test(trimmed)) {
    return isAllowedBrowserUrl(trimmed) ? trimmed : null;
  }
  if (isLocalOrPrivateHost(trimmed)) {
    const candidate = `http://${trimmed}`;
    return isAllowedBrowserUrl(candidate) ? candidate : null;
  }
  const single = SINGLE_HOST_PORT_RE.exec(trimmed);
  if (single) {
    const port = Number(single[2]);
    if (
      NON_HOST_SCHEMES.has(single[1]!.toLowerCase()) ||
      port < 1 ||
      port > 65_535
    ) {
      return null;
    }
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

/** Clamp raw WebView viewport dimensions into valid wire bounds. */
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
  let dpr =
    Math.round(
      Math.min(BROWSER_MAX_DPR, Math.max(BROWSER_MIN_DPR, rawDpr)) * 100,
    ) / 100;
  const maxDpr = Math.sqrt(
    BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS / (width * height),
  );
  if (dpr > maxDpr) {
    dpr = Math.max(BROWSER_MIN_DPR, Math.floor(maxDpr * 100) / 100);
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

/** Display title for a browser tab pill: page title, else hostname, else numbered fallback. */
export function browserTabDisplayTitle(
  state: Pick<BrowserTabState, "title" | "url"> | undefined,
  fallbackNumber: number,
): string {
  const title = state?.title?.trim();
  if (title !== undefined && title !== "") {
    return title;
  }
  const url = state?.url?.trim();
  if (
    url !== undefined &&
    url !== "" &&
    url !== "about:blank" &&
    isAllowedBrowserUrl(url)
  ) {
    try {
      const host = new URL(url).host;
      if (host) {
        return host;
      }
    } catch {}
  }
  return uiText("centerBrowserName", { index: fallbackNumber });
}

/** Concise badge text describing where a browser tab executes. */
export function browserNodeBadgeText(input: {
  nodeKind: BrowserNodeKind;
  nodeLabel: string;
  mode: BrowserBackendMode;
}): string {
  const label = input.nodeLabel.trim();
  if (input.mode === "attach") {
    const suffix = uiText("browserNodeAttach");
    return label ? `${label} · ${suffix}` : suffix;
  }
  if (input.nodeKind === "client") {
    return label || uiText("browserNodeClient");
  }
  const suffix = uiText("browserNodeHeadless");
  return label ? `${label} · ${suffix}` : suffix;
}

const PROBLEM_KEY = {
  unknown_browser: "browserClosedGone",
  browser_unavailable: "browserErrorUnavailable",
  browser_policy_denied: "browserErrorPolicyDenied",
  browser_control_conflict: "browserErrorControlConflict",
  browser_limit_reached: "browserErrorLimitReached",
  browser_timeout: "browserErrorTimeout",
} as const;

export function browserProblem(error: unknown): string {
  const code = codeOf(error);
  const key =
    code !== undefined && code !== "" && code in PROBLEM_KEY
      ? PROBLEM_KEY[code as keyof typeof PROBLEM_KEY]
      : undefined;
  return key ? uiText(key) : workspaceProblem(error);
}

const ENDED_KEY = {
  gone: "browserClosedGone",
  idle_timeout: "browserClosedIdle",
  evicted_lru: "browserClosedEvicted",
  node_disconnected: "browserClosedNodeDisconnected",
  process_exited: "browserClosedProcessExited",
  agent_closed: "browserClosedAgent",
} as const;

export function browserEndedText(ended: BrowserEnded): string {
  if (ended.reason === "error") {
    return (ended.message?.trim() ?? "") || uiText("browserClosedGeneric");
  }
  const key =
    ended.reason in ENDED_KEY
      ? ENDED_KEY[ended.reason as keyof typeof ENDED_KEY]
      : undefined;
  return uiText(key ?? "browserClosedGeneric");
}

export function formatBrowserDownloadSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/u, "") : Math.round(value)} ${units[unit]}`;
}

/* --------------------------------------------------- wire event type guards */

export function isBrowserTabState(v: unknown): v is BrowserTabState {
  return (
    isRecord(v) &&
    typeof v.browserId === "string" &&
    typeof v.url === "string" &&
    typeof v.title === "string" &&
    typeof v.loading === "boolean" &&
    isRecord(v.viewport)
  );
}

export function isWorkspaceBrowserFrameEvent(
  d: unknown,
): d is WorkspaceBrowserFrameEvent {
  return (
    isRecord(d) &&
    d.kind === "frame" &&
    typeof d.browserId === "string" &&
    typeof d.viewerId === "string" &&
    typeof d.seq === "number" &&
    Number.isInteger(d.seq) &&
    d.seq >= 0 &&
    typeof d.jpegBase64 === "string"
  );
}

export function isWorkspaceBrowserStateEvent(
  d: unknown,
): d is WorkspaceBrowserStateEvent {
  return isRecord(d) && d.kind === "state" && isBrowserTabState(d.state);
}

export function isWorkspaceBrowserDialogEvent(
  d: unknown,
): d is WorkspaceBrowserDialogEvent {
  return (
    isRecord(d) &&
    d.kind === "dialog" &&
    typeof d.browserId === "string" &&
    typeof d.dialogId === "string" &&
    typeof d.dialogType === "string" &&
    VALID_DIALOG_TYPES.has(d.dialogType) &&
    typeof d.message === "string"
  );
}

export function isWorkspaceBrowserSelectPopupEvent(
  d: unknown,
): d is WorkspaceBrowserSelectPopupEvent {
  return (
    isRecord(d) &&
    d.kind === "selectPopup" &&
    typeof d.browserId === "string" &&
    typeof d.popupId === "string" &&
    isRecord(d.bounds) &&
    Array.isArray(d.options)
  );
}

export function isWorkspaceBrowserDownloadEvent(
  d: unknown,
): d is WorkspaceBrowserDownloadEvent {
  return (
    isRecord(d) &&
    d.kind === "download" &&
    typeof d.browserId === "string" &&
    typeof d.downloadId === "string" &&
    typeof d.filename === "string" &&
    typeof d.state === "string" &&
    VALID_DOWNLOAD_STATES.has(d.state)
  );
}

export function isWorkspaceBrowserClosedEvent(
  d: unknown,
): d is WorkspaceBrowserClosedEvent {
  return (
    isRecord(d) &&
    d.kind === "closed" &&
    typeof d.browserId === "string" &&
    typeof d.reason === "string" &&
    VALID_CLOSE_REASONS.has(d.reason)
  );
}

/* ------------------------------------------- WebView player bridge decoder */

function normalizePlayerInput(raw: unknown): BrowserInputEvent | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") {
    return null;
  }
  if (raw.kind === "mouse") {
    if (typeof raw.x !== "number" || typeof raw.y !== "number") {
      return null;
    }
    return {
      ...(raw as Extract<BrowserInputEvent, { kind: "mouse" }>),
      x: Math.round(raw.x),
      y: Math.round(raw.y),
    };
  }
  if (raw.kind === "wheel") {
    if (
      typeof raw.x !== "number" ||
      typeof raw.y !== "number" ||
      typeof raw.deltaX !== "number" ||
      typeof raw.deltaY !== "number"
    ) {
      return null;
    }
    return {
      ...(raw as Extract<BrowserInputEvent, { kind: "wheel" }>),
      x: Math.round(raw.x),
      y: Math.round(raw.y),
      deltaX: Math.round(raw.deltaX),
      deltaY: Math.round(raw.deltaY),
    };
  }
  if (raw.kind === "key") {
    return typeof raw.key === "string" && raw.key.length > 0
      ? (raw as Extract<BrowserInputEvent, { kind: "key" }>)
      : null;
  }
  if (raw.kind === "insertText") {
    return typeof raw.text === "string" &&
      raw.text.length > 0 &&
      raw.text.length <= MAX_INPUT_TEXT_CHARS
      ? { kind: "insertText", text: raw.text }
      : null;
  }
  if (raw.kind === "clipboard") {
    return raw.action === "copy" ||
      raw.action === "cut" ||
      raw.action === "paste" ||
      raw.action === "selectAll"
      ? (raw as Extract<BrowserInputEvent, { kind: "clipboard" }>)
      : null;
  }
  return null;
}

/**
 * Parse and authenticate one JSON message from our CSP-locked `browserPlayerDocument` `<WebView>`.
 * Token auth blocks untrusted origins; full schema validation runs at the Host wire boundary.
 */
export function parseBrowserPlayerMessage(
  raw: string,
  expectedToken: string,
): BrowserPlayerOutbound | null {
  if (!raw || raw.length > MAX_PLAYER_MESSAGE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.token !== expectedToken) {
    return null;
  }
  if (parsed.kind === "ready" || parsed.kind === "resize") {
    const viewport = clampBrowserViewport({
      width: parsed.width,
      height: parsed.height,
      dpr: parsed.dpr,
    });
    return viewport ? { kind: parsed.kind, viewport } : null;
  }
  if (parsed.kind === "ack") {
    return typeof parsed.seq === "number" &&
      Number.isInteger(parsed.seq) &&
      parsed.seq >= 0
      ? { kind: "ack", seq: parsed.seq }
      : null;
  }
  if (parsed.kind === "input") {
    const event = normalizePlayerInput(parsed.event);
    return event ? { kind: "input", event } : null;
  }
  return null;
}
