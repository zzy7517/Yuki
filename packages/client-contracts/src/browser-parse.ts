/**
 * Single shared runtime validator and parser for embedded browser wire contracts.
 *
 * Zero Node built-ins (safe in browser/client/host/remote bundles) and zero type assertions:
 * every boundary (`pipe/browser-ops`, `mcp/browser`, `daemon/browsers`, `ssh/browsers`,
 * desktop companion, and client event handlers) parses untrusted payloads once here and
 * passes strongly-typed values internally.
 */
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DOWNLOAD_CHUNK_BYTES,
  BROWSER_MAX_FRAME_BYTES,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isValidBrowserProfileName,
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
  type BrowserControlSnapshot,
  type BrowserCursorKind,
  type BrowserDiagnostic,
  type BrowserDiagnosticCode,
  type BrowserDialogType,
  type BrowserDownloadState,
  type BrowserErrorCode,
  type BrowserHostArgs,
  type BrowserHostCommand,
  type BrowserHostCommandEvent,
  type BrowserHostCommandResult,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserMouseButton,
  type BrowserNavigateAction,
  type BrowserNetworkEntry,
  type BrowserNodeCapabilities,
  type BrowserNodeCloseParams,
  type BrowserNodeCommandParams,
  type BrowserNodeOpenParams,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeParams,
  type BrowserNodeStreamAckParams,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamDetachParams,
  type BrowserProfileSpec,
  type BrowserProfileView,
  type BrowserProtocolError,
  type BrowserSelectOption,
  type BrowserTabState,
  type BrowserViewport,
  type WorkspaceBrowserEvent,
} from "./browser";
import type { AttachmentView } from "./product";
import { base64EncodedLength } from "./runtime-inventory";

export type BrowserParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function ok<T>(value: T): BrowserParseResult<T> {
  return { ok: true, value };
}

function fail(error: string): BrowserParseResult<never> {
  return { ok: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function readNonEmptyString(
  record: Readonly<Record<string, unknown>>,
  field: string,
): BrowserParseResult<string> {
  const val = record[field];
  if (typeof val !== "string" || val.trim().length === 0) {
    return fail(`${field} must be a non-empty string`);
  }
  return ok(val);
}

function parseOptionalString(
  record: Readonly<Record<string, unknown>>,
  field: string,
): BrowserParseResult<string | undefined> {
  const val = record[field];
  if (val === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof val !== "string") {
    return fail(`${field} must be a string`);
  }
  return ok(val);
}

function parseOptionalBoolean(
  record: Readonly<Record<string, unknown>>,
  field: string,
): BrowserParseResult<boolean | undefined> {
  const val = record[field];
  if (val === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof val !== "boolean") {
    return fail(`${field} must be a boolean`);
  }
  return ok(val);
}

function parseOptionalFiniteNumber(
  record: Readonly<Record<string, unknown>>,
  field: string,
): BrowserParseResult<number | undefined> {
  const val = record[field];
  if (val === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isFiniteNumber(val)) {
    return fail(`${field} must be a finite number`);
  }
  return ok(val);
}

function parseStringArray(
  raw: unknown,
  field: string,
): BrowserParseResult<readonly string[]> {
  if (!Array.isArray(raw)) {
    return fail(`${field} must be an array of strings`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return fail(`${field} entries must be strings`);
    }
    out.push(item);
  }
  return ok(out);
}

function parseStringRecord(
  raw: unknown,
  field: string,
): BrowserParseResult<Readonly<Record<string, string>>> {
  if (!isRecord(raw)) {
    return fail(`${field} must be an object of string values`);
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val !== "string") {
      return fail(`${field}.${key} must be a string`);
    }
    out[key] = val;
  }
  return ok(out);
}

const BASE64_CHUNK_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function fitsBase64Bytes(raw: unknown, maxBytes: number): raw is string {
  if (typeof raw !== "string") {
    return false;
  }
  if (raw.length === 0) {
    return true;
  }
  if (
    raw.length % 4 !== 0 ||
    raw.length > base64EncodedLength(maxBytes) ||
    !BASE64_CHUNK_RE.test(raw)
  ) {
    return false;
  }
  let padding = 0;
  if (raw.endsWith("==")) {
    padding = 2;
  } else if (raw.endsWith("=")) {
    padding = 1;
  }
  const decoded = (raw.length / 4) * 3 - padding;
  return decoded >= 0 && decoded <= maxBytes;
}

/* --------------------------------------------------- primitives & enums */

export function parseBrowserBackendMode(
  raw: unknown,
): BrowserParseResult<BrowserBackendMode> {
  if (raw === "managed" || raw === "attach") {
    return ok(raw);
  }
  return fail("mode must be 'managed' or 'attach'");
}

export function parseBrowserCloseReason(
  raw: unknown,
): BrowserParseResult<BrowserCloseReason> {
  switch (raw) {
    case "user_closed":
    case "agent_closed":
    case "idle_timeout":
    case "evicted_lru":
    case "node_disconnected":
    case "process_exited":
    case "workspace_closed":
    case "error":
      return ok(raw);
    default:
      return fail("invalid browser close reason");
  }
}

export function parseBrowserMouseButton(
  raw: unknown,
): BrowserParseResult<BrowserMouseButton> {
  switch (raw) {
    case "none":
    case "left":
    case "middle":
    case "right":
    case "back":
    case "forward":
      return ok(raw);
    default:
      return fail(
        "button must be one of none, left, middle, right, back, forward",
      );
  }
}

export function parseBrowserClickButton(
  raw: unknown,
): BrowserParseResult<"left" | "middle" | "right"> {
  if (raw === "left" || raw === "middle" || raw === "right") {
    return ok(raw);
  }
  return fail("click button must be 'left', 'middle', or 'right'");
}

export function parseBrowserClipboardAction(
  raw: unknown,
): BrowserParseResult<BrowserClipboardAction> {
  switch (raw) {
    case "copy":
    case "cut":
    case "paste":
    case "selectAll":
      return ok(raw);
    default:
      return fail(
        "clipboard action must be 'copy', 'cut', 'paste', or 'selectAll'",
      );
  }
}

export function parseBrowserConsoleLevel(
  raw: unknown,
): BrowserParseResult<BrowserConsoleLevel> {
  switch (raw) {
    case "log":
    case "info":
    case "warn":
    case "error":
    case "debug":
      return ok(raw);
    default:
      return fail("console level must be log, info, warn, error, or debug");
  }
}

export function parseBrowserCursorKind(
  raw: unknown,
): BrowserParseResult<BrowserCursorKind> {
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
      return ok(raw);
    default:
      return fail("invalid browser cursor kind");
  }
}

export function parseBrowserDialogType(
  raw: unknown,
): BrowserParseResult<BrowserDialogType> {
  switch (raw) {
    case "alert":
    case "confirm":
    case "prompt":
    case "beforeunload":
      return ok(raw);
    default:
      return fail("dialogType must be alert, confirm, prompt, or beforeunload");
  }
}

export function parseBrowserDownloadState(
  raw: unknown,
): BrowserParseResult<BrowserDownloadState> {
  switch (raw) {
    case "started":
    case "completed":
    case "canceled":
    case "failed":
      return ok(raw);
    default:
      return fail(
        "download state must be started, completed, canceled, or failed",
      );
  }
}

export function parseBrowserDiagnosticCode(
  raw: unknown,
): BrowserParseResult<BrowserDiagnosticCode> {
  switch (raw) {
    case "chromium_missing":
    case "attach_unreachable":
    case "attach_non_loopback":
    case "missing_cjk_fonts":
    case "sandbox_restricted":
    case "missing_shared_libs":
    case "unsupported_platform":
      return ok(raw);
    default:
      return fail("invalid browser diagnostic code");
  }
}

export function parseBrowserErrorCode(
  raw: unknown,
): BrowserParseResult<BrowserErrorCode> {
  switch (raw) {
    case "unknown_browser":
    case "browser_unavailable":
    case "browser_policy_denied":
    case "browser_control_conflict":
    case "browser_limit_reached":
    case "browser_timeout":
    case "bad_request":
    case "runtime_error":
      return ok(raw);
    default:
      return fail("invalid browser error code");
  }
}

/* -------------------------------------------------------- value objects */

export function parseBrowserViewport(
  raw: unknown,
): BrowserParseResult<BrowserViewport> {
  if (!isRecord(raw)) {
    return fail("viewport must be an object");
  }
  const { width, height, dpr } = raw;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof dpr !== "number"
  ) {
    return fail("viewport width, height, and dpr must be numbers");
  }
  const viewport: BrowserViewport = { width, height, dpr };
  if (!fitsBrowserViewport(viewport)) {
    return fail("viewport dimensions or dpr exceed allowed bounds");
  }
  return ok(viewport);
}

export function parseBrowserProfileSpec(
  raw: unknown,
  options?: { readonly allowStringShorthand?: boolean },
): BrowserParseResult<BrowserProfileSpec> {
  if (options?.allowStringShorthand === true && typeof raw === "string") {
    if (raw === "incognito") {
      return ok({ kind: "incognito" });
    }
    if (raw === "" || raw === BROWSER_DEFAULT_PROFILE) {
      return ok({ kind: "named", name: BROWSER_DEFAULT_PROFILE });
    }
    if (!isValidBrowserProfileName(raw)) {
      return fail("invalid browser profile name");
    }
    return ok({ kind: "named", name: raw });
  }

  if (!isRecord(raw)) {
    return fail("profile must be an object");
  }
  if (raw.kind === "incognito") {
    return ok({ kind: "incognito" });
  }
  if (raw.kind === "named") {
    if (raw.name === undefined) {
      return ok({ kind: "named" });
    }
    if (typeof raw.name !== "string") {
      return fail("profile.name must be a string");
    }
    const spec: BrowserProfileSpec = { kind: "named", name: raw.name };
    if (resolveBrowserProfile(spec) === null) {
      return fail("invalid browser profile name");
    }
    return ok(spec);
  }
  return fail("profile.kind must be 'named' or 'incognito'");
}

export function parseBrowserProfileView(
  raw: unknown,
): BrowserParseResult<BrowserProfileView> {
  if (!isRecord(raw)) {
    return fail("profile view must be an object");
  }
  if (raw.kind === "incognito") {
    return ok({ kind: "incognito" });
  }
  if (raw.kind === "named") {
    if (typeof raw.name !== "string" || !isValidBrowserProfileName(raw.name)) {
      return fail("profile.name must be a valid browser profile name");
    }
    return ok({ kind: "named", name: raw.name });
  }
  return fail("profile.kind must be 'named' or 'incognito'");
}

export function parseBrowserInputModifiers(
  raw: unknown,
): BrowserParseResult<BrowserInputModifiers> {
  if (!isRecord(raw)) {
    return fail("modifiers must be an object");
  }
  const alt = parseOptionalBoolean(raw, "alt");
  if (!alt.ok) {
    return alt;
  }
  const ctrl = parseOptionalBoolean(raw, "ctrl");
  if (!ctrl.ok) {
    return ctrl;
  }
  const meta = parseOptionalBoolean(raw, "meta");
  if (!meta.ok) {
    return meta;
  }
  const shift = parseOptionalBoolean(raw, "shift");
  if (!shift.ok) {
    return shift;
  }
  return ok({
    ...(alt.value !== undefined ? { alt: alt.value } : {}),
    ...(ctrl.value !== undefined ? { ctrl: ctrl.value } : {}),
    ...(meta.value !== undefined ? { meta: meta.value } : {}),
    ...(shift.value !== undefined ? { shift: shift.value } : {}),
  });
}

export function parseBrowserNodeCapabilities(
  raw: unknown,
  options?: { readonly minMaxTabs?: number },
): BrowserParseResult<BrowserNodeCapabilities> {
  if (!isRecord(raw)) {
    return fail("capabilities must be an object");
  }
  if (
    typeof raw.managed !== "boolean" ||
    typeof raw.attach !== "boolean" ||
    typeof raw.headless !== "boolean" ||
    typeof raw.persistentProfiles !== "boolean"
  ) {
    return fail(
      "capabilities managed, attach, headless, and persistentProfiles must be booleans",
    );
  }
  const minMaxTabs = options?.minMaxTabs ?? 1;
  if (
    typeof raw.maxTabs !== "number" ||
    !Number.isSafeInteger(raw.maxTabs) ||
    raw.maxTabs < minMaxTabs
  ) {
    return fail(
      `capabilities.maxTabs must be an integer >= ${String(minMaxTabs)}`,
    );
  }
  if (
    typeof raw.maxFrameBytes !== "number" ||
    !Number.isSafeInteger(raw.maxFrameBytes) ||
    raw.maxFrameBytes < 16 ||
    raw.maxFrameBytes > BROWSER_MAX_FRAME_BYTES
  ) {
    return fail(
      `capabilities.maxFrameBytes must be an integer in [16, ${String(BROWSER_MAX_FRAME_BYTES)}]`,
    );
  }
  return ok({
    managed: raw.managed,
    attach: raw.attach,
    headless: raw.headless,
    persistentProfiles: raw.persistentProfiles,
    maxTabs: raw.maxTabs,
    maxFrameBytes: raw.maxFrameBytes,
  });
}

export function parseBrowserDiagnostic(
  raw: unknown,
): BrowserParseResult<BrowserDiagnostic> {
  if (!isRecord(raw)) {
    return fail("diagnostic must be an object");
  }
  const code = parseBrowserDiagnosticCode(raw.code);
  if (!code.ok) {
    return code;
  }
  if (raw.severity !== "warning" && raw.severity !== "error") {
    return fail("diagnostic.severity must be 'warning' or 'error'");
  }
  if (typeof raw.message !== "string") {
    return fail("diagnostic.message must be a string");
  }
  return ok({
    code: code.value,
    severity: raw.severity,
    message: raw.message,
  });
}

export function parseBrowserDiagnostics(
  raw: unknown,
): BrowserParseResult<readonly BrowserDiagnostic[]> {
  if (!Array.isArray(raw)) {
    return fail("diagnostics must be an array");
  }
  const out: BrowserDiagnostic[] = [];
  for (const item of raw) {
    const parsed = parseBrowserDiagnostic(item);
    if (!parsed.ok) {
      return parsed;
    }
    out.push(parsed.value);
  }
  return ok(out);
}

export function parseBrowserProtocolError(
  raw: unknown,
  options?: { readonly strictCode?: boolean },
): BrowserParseResult<BrowserProtocolError> {
  if (!isRecord(raw)) {
    return fail("error must be an object");
  }
  if (typeof raw.message !== "string") {
    return fail("error.message must be a string");
  }
  const parsedCode = parseBrowserErrorCode(raw.code);
  let code: BrowserErrorCode = "runtime_error";
  if (parsedCode.ok) {
    code = parsedCode.value;
  } else if (options?.strictCode === true) {
    return parsedCode;
  }
  if (raw.details !== undefined && !isRecord(raw.details)) {
    return fail("error.details must be an object");
  }
  return ok({
    code,
    message: raw.message,
    ...(raw.details !== undefined ? { details: raw.details } : {}),
  });
}

export function parseBrowserControlSnapshot(
  raw: Readonly<Record<string, unknown>>,
): BrowserParseResult<BrowserControlSnapshot> {
  const { control, secretTaint } = raw;
  if (typeof secretTaint !== "boolean") {
    return fail("secretTaint must be a boolean");
  }
  if (control === "secretTaint") {
    if (!secretTaint) {
      return fail("control='secretTaint' requires secretTaint=true");
    }
    return ok({ control: "secretTaint", secretTaint: true });
  }
  if (control === "idle" || control === "human") {
    if (secretTaint) {
      return fail(`control='${control}' requires secretTaint=false`);
    }
    return ok({ control, secretTaint: false });
  }
  if (control === "agent") {
    if (secretTaint) {
      return fail("control='agent' requires secretTaint=false");
    }
    const label = parseOptionalString(raw, "activeAgentLabel");
    if (!label.ok) {
      return label;
    }
    return ok({
      control: "agent",
      secretTaint: false,
      ...(label.value !== undefined ? { activeAgentLabel: label.value } : {}),
    });
  }
  return fail("control must be 'idle', 'agent', 'human', or 'secretTaint'");
}

export function parseBrowserTabState(
  raw: unknown,
): BrowserParseResult<BrowserTabState> {
  if (!isRecord(raw)) {
    return fail("tab state must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  if (typeof raw.url !== "string" || typeof raw.title !== "string") {
    return fail("state.url and state.title must be strings");
  }
  if (
    typeof raw.loading !== "boolean" ||
    typeof raw.canGoBack !== "boolean" ||
    typeof raw.canGoForward !== "boolean"
  ) {
    return fail("state loading, canGoBack, and canGoForward must be booleans");
  }
  if (!isFiniteNumber(raw.consoleErrorCount) || raw.consoleErrorCount < 0) {
    return fail("state.consoleErrorCount must be a non-negative finite number");
  }
  if (!isNonNegativeInt(raw.viewerCount)) {
    return fail("state.viewerCount must be a non-negative integer");
  }
  if (!isFiniteNumber(raw.updatedAt)) {
    return fail("state.updatedAt must be a finite number");
  }
  const viewport = parseBrowserViewport(raw.viewport);
  if (!viewport.ok) {
    return viewport;
  }
  const snapshot = parseBrowserControlSnapshot(raw);
  if (!snapshot.ok) {
    return snapshot;
  }
  return ok({
    ...snapshot.value,
    browserId: browserId.value,
    url: raw.url,
    title: raw.title,
    loading: raw.loading,
    canGoBack: raw.canGoBack,
    canGoForward: raw.canGoForward,
    consoleErrorCount: raw.consoleErrorCount,
    viewport: viewport.value,
    viewerCount: raw.viewerCount,
    updatedAt: raw.updatedAt,
  });
}

/* ------------------------------------------- actions, inputs & commands */

export function parseBrowserNavigateAction(
  raw: unknown,
): BrowserParseResult<BrowserNavigateAction> {
  if (!isRecord(raw)) {
    return fail("navigate action must be an object");
  }
  switch (raw.kind) {
    case "url": {
      const url = readNonEmptyString(raw, "url");
      if (!url.ok) {
        return url;
      }
      return ok({ kind: "url", url: url.value });
    }
    case "back":
      return ok({ kind: "back" });
    case "forward":
      return ok({ kind: "forward" });
    case "stop":
      return ok({ kind: "stop" });
    case "reload": {
      const ignoreCache = parseOptionalBoolean(raw, "ignoreCache");
      if (!ignoreCache.ok) {
        return ignoreCache;
      }
      return ok({
        kind: "reload",
        ...(ignoreCache.value !== undefined
          ? { ignoreCache: ignoreCache.value }
          : {}),
      });
    }
    default:
      return fail(
        "navigate action kind must be url, back, forward, reload, or stop",
      );
  }
}

export function parseBrowserControlAction(
  raw: unknown,
): BrowserParseResult<BrowserControlAction> {
  if (!isRecord(raw)) {
    return fail("control action must be an object");
  }
  switch (raw.kind) {
    case "takeover":
      return ok({ kind: "takeover" });
    case "release":
      return ok({ kind: "release" });
    case "secretTaint": {
      if (typeof raw.enabled !== "boolean") {
        return fail("secretTaint action requires boolean enabled");
      }
      return ok({ kind: "secretTaint", enabled: raw.enabled });
    }
    default:
      return fail(
        "control action kind must be takeover, release, or secretTaint",
      );
  }
}

export function parseBrowserInputEvent(
  raw: unknown,
  options?: { readonly maxTextLength?: number },
): BrowserParseResult<BrowserInputEvent> {
  if (!isRecord(raw)) {
    return fail("input event must be an object");
  }
  switch (raw.kind) {
    case "mouse": {
      if (
        raw.action !== "move" &&
        raw.action !== "down" &&
        raw.action !== "up"
      ) {
        return fail("mouse action must be 'move', 'down', or 'up'");
      }
      if (!isFiniteNumber(raw.x) || !isFiniteNumber(raw.y)) {
        return fail("mouse x and y must be finite numbers");
      }
      let button: BrowserMouseButton | undefined = undefined;
      if (raw.button !== undefined) {
        const parsedBtn = parseBrowserMouseButton(raw.button);
        if (!parsedBtn.ok) {
          return parsedBtn;
        }
        button = parsedBtn.value;
      }
      let clickCount: number | undefined = undefined;
      if (raw.clickCount !== undefined) {
        if (!isNonNegativeInt(raw.clickCount)) {
          return fail("mouse clickCount must be a non-negative integer");
        }
        clickCount = raw.clickCount;
      }
      let modifiers: BrowserInputModifiers | undefined = undefined;
      if (raw.modifiers !== undefined) {
        const parsedMod = parseBrowserInputModifiers(raw.modifiers);
        if (!parsedMod.ok) {
          return parsedMod;
        }
        modifiers = parsedMod.value;
      }
      return ok({
        kind: "mouse",
        action: raw.action,
        x: raw.x,
        y: raw.y,
        ...(button !== undefined ? { button } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      });
    }
    case "wheel": {
      if (
        !isFiniteNumber(raw.x) ||
        !isFiniteNumber(raw.y) ||
        !isFiniteNumber(raw.deltaX) ||
        !isFiniteNumber(raw.deltaY)
      ) {
        return fail("wheel x, y, deltaX, and deltaY must be finite numbers");
      }
      let modifiers: BrowserInputModifiers | undefined = undefined;
      if (raw.modifiers !== undefined) {
        const parsedMod = parseBrowserInputModifiers(raw.modifiers);
        if (!parsedMod.ok) {
          return parsedMod;
        }
        modifiers = parsedMod.value;
      }
      return ok({
        kind: "wheel",
        x: raw.x,
        y: raw.y,
        deltaX: raw.deltaX,
        deltaY: raw.deltaY,
        ...(modifiers !== undefined ? { modifiers } : {}),
      });
    }
    case "key": {
      if (raw.action !== "down" && raw.action !== "up") {
        return fail("key action must be 'down' or 'up'");
      }
      if (typeof raw.key !== "string" || raw.key.length === 0) {
        return fail("key must be a non-empty string");
      }
      const code = parseOptionalString(raw, "code");
      if (!code.ok) {
        return code;
      }
      const text = parseOptionalString(raw, "text");
      if (!text.ok) {
        return text;
      }
      const repeat = parseOptionalBoolean(raw, "repeat");
      if (!repeat.ok) {
        return repeat;
      }
      let modifiers: BrowserInputModifiers | undefined = undefined;
      if (raw.modifiers !== undefined) {
        const parsedMod = parseBrowserInputModifiers(raw.modifiers);
        if (!parsedMod.ok) {
          return parsedMod;
        }
        modifiers = parsedMod.value;
      }
      return ok({
        kind: "key",
        action: raw.action,
        key: raw.key,
        ...(code.value !== undefined ? { code: code.value } : {}),
        ...(text.value !== undefined ? { text: text.value } : {}),
        ...(repeat.value !== undefined ? { repeat: repeat.value } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      });
    }
    case "insertText": {
      if (typeof raw.text !== "string") {
        return fail("insertText requires string text");
      }
      if (
        options?.maxTextLength !== undefined &&
        raw.text.length > options.maxTextLength
      ) {
        return fail("insertText text exceeds maximum length");
      }
      return ok({ kind: "insertText", text: raw.text });
    }
    case "clipboard": {
      const action = parseBrowserClipboardAction(raw.action);
      if (!action.ok) {
        return action;
      }
      const text = parseOptionalString(raw, "text");
      if (!text.ok) {
        return text;
      }
      if (
        text.value !== undefined &&
        options?.maxTextLength !== undefined &&
        text.value.length > options.maxTextLength
      ) {
        return fail("clipboard text exceeds maximum length");
      }
      return ok({
        kind: "clipboard",
        action: action.value,
        ...(text.value !== undefined ? { text: text.value } : {}),
      });
    }
    case "dialogResponse": {
      const dialogId = readNonEmptyString(raw, "dialogId");
      if (!dialogId.ok) {
        return dialogId;
      }
      if (typeof raw.accept !== "boolean") {
        return fail("dialogResponse.accept must be a boolean");
      }
      const promptText = parseOptionalString(raw, "promptText");
      if (!promptText.ok) {
        return promptText;
      }
      return ok({
        kind: "dialogResponse",
        dialogId: dialogId.value,
        accept: raw.accept,
        ...(promptText.value !== undefined
          ? { promptText: promptText.value }
          : {}),
      });
    }
    case "selectPopupResponse": {
      const popupId = readNonEmptyString(raw, "popupId");
      if (!popupId.ok) {
        return popupId;
      }
      if (raw.selectedIndices === null) {
        return ok({
          kind: "selectPopupResponse",
          popupId: popupId.value,
          selectedIndices: null,
        });
      }
      if (!Array.isArray(raw.selectedIndices)) {
        return fail(
          "selectPopupResponse.selectedIndices must be null or an array of non-negative integers",
        );
      }
      const indices: number[] = [];
      for (const item of raw.selectedIndices) {
        if (!isNonNegativeInt(item)) {
          return fail(
            "selectPopupResponse.selectedIndices entries must be non-negative integers",
          );
        }
        indices.push(item);
      }
      return ok({
        kind: "selectPopupResponse",
        popupId: popupId.value,
        selectedIndices: indices,
      });
    }
    default:
      return fail("unsupported browser input event kind");
  }
}

export function parseBrowserCommand(
  raw: unknown,
): BrowserParseResult<BrowserCommand> {
  if (!isRecord(raw)) {
    return fail("command must be an object");
  }
  switch (raw.kind) {
    case "navigate": {
      const url = readNonEmptyString(raw, "url");
      if (!url.ok) {
        return url;
      }
      const timeoutMs = parseOptionalFiniteNumber(raw, "timeoutMs");
      if (!timeoutMs.ok) {
        return timeoutMs;
      }
      if (timeoutMs.value !== undefined && timeoutMs.value <= 0) {
        return fail("navigate.timeoutMs must be positive");
      }
      return ok({
        kind: "navigate",
        url: url.value,
        ...(timeoutMs.value !== undefined
          ? { timeoutMs: timeoutMs.value }
          : {}),
      });
    }
    case "back":
      return ok({ kind: "back" });
    case "forward":
      return ok({ kind: "forward" });
    case "stop":
      return ok({ kind: "stop" });
    case "reload": {
      const ignoreCache = parseOptionalBoolean(raw, "ignoreCache");
      if (!ignoreCache.ok) {
        return ignoreCache;
      }
      return ok({
        kind: "reload",
        ...(ignoreCache.value !== undefined
          ? { ignoreCache: ignoreCache.value }
          : {}),
      });
    }
    case "snapshot": {
      const interactive = parseOptionalBoolean(raw, "interactive");
      if (!interactive.ok) {
        return interactive;
      }
      const delta = parseOptionalBoolean(raw, "delta");
      if (!delta.ok) {
        return delta;
      }
      const selector = parseOptionalString(raw, "selector");
      if (!selector.ok) {
        return selector;
      }
      const maxChars = parseOptionalFiniteNumber(raw, "maxChars");
      if (!maxChars.ok) {
        return maxChars;
      }
      if (maxChars.value !== undefined && maxChars.value <= 0) {
        return fail("snapshot.maxChars must be positive");
      }
      const maxRefs = parseOptionalFiniteNumber(raw, "maxRefs");
      if (!maxRefs.ok) {
        return maxRefs;
      }
      if (maxRefs.value !== undefined && maxRefs.value <= 0) {
        return fail("snapshot.maxRefs must be positive");
      }
      return ok({
        kind: "snapshot",
        ...(interactive.value !== undefined
          ? { interactive: interactive.value }
          : {}),
        ...(delta.value !== undefined ? { delta: delta.value } : {}),
        ...(selector.value !== undefined ? { selector: selector.value } : {}),
        ...(maxChars.value !== undefined ? { maxChars: maxChars.value } : {}),
        ...(maxRefs.value !== undefined ? { maxRefs: maxRefs.value } : {}),
      });
    }
    case "screenshot": {
      const fullPage = parseOptionalBoolean(raw, "fullPage");
      if (!fullPage.ok) {
        return fullPage;
      }
      let format: "png" | "jpeg" | undefined = undefined;
      if (raw.format !== undefined) {
        if (raw.format !== "png" && raw.format !== "jpeg") {
          return fail("screenshot.format must be 'png' or 'jpeg'");
        }
        format = raw.format;
      }
      const quality = parseOptionalFiniteNumber(raw, "quality");
      if (!quality.ok) {
        return quality;
      }
      if (
        quality.value !== undefined &&
        (quality.value < 1 || quality.value > 100)
      ) {
        return fail("screenshot.quality must be between 1 and 100");
      }
      return ok({
        kind: "screenshot",
        ...(fullPage.value !== undefined ? { fullPage: fullPage.value } : {}),
        ...(format !== undefined ? { format } : {}),
        ...(quality.value !== undefined ? { quality: quality.value } : {}),
      });
    }
    case "console": {
      const limit = parseOptionalFiniteNumber(raw, "limit");
      if (!limit.ok) {
        return limit;
      }
      if (limit.value !== undefined && limit.value < 0) {
        return fail("console.limit must be non-negative");
      }
      let level: BrowserConsoleLevel | undefined = undefined;
      if (raw.level !== undefined) {
        const parsedLevel = parseBrowserConsoleLevel(raw.level);
        if (!parsedLevel.ok) {
          return parsedLevel;
        }
        level = parsedLevel.value;
      }
      return ok({
        kind: "console",
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
        ...(level !== undefined ? { level } : {}),
      });
    }
    case "network": {
      const limit = parseOptionalFiniteNumber(raw, "limit");
      if (!limit.ok) {
        return limit;
      }
      if (limit.value !== undefined && limit.value < 0) {
        return fail("network.limit must be non-negative");
      }
      const includeBody = parseOptionalBoolean(raw, "includeBody");
      if (!includeBody.ok) {
        return includeBody;
      }
      return ok({
        kind: "network",
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
        ...(includeBody.value !== undefined
          ? { includeBody: includeBody.value }
          : {}),
      });
    }
    case "click": {
      const ref = parseOptionalString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      const x = parseOptionalFiniteNumber(raw, "x");
      if (!x.ok) {
        return x;
      }
      const y = parseOptionalFiniteNumber(raw, "y");
      if (!y.ok) {
        return y;
      }
      let button: "left" | "middle" | "right" | undefined = undefined;
      if (raw.button !== undefined) {
        const parsedBtn = parseBrowserClickButton(raw.button);
        if (!parsedBtn.ok) {
          return parsedBtn;
        }
        button = parsedBtn.value;
      }
      const clickCount = parseOptionalFiniteNumber(raw, "clickCount");
      if (!clickCount.ok) {
        return clickCount;
      }
      if (clickCount.value !== undefined && clickCount.value < 1) {
        return fail("click.clickCount must be >= 1");
      }
      return ok({
        kind: "click",
        ...(ref.value !== undefined ? { ref: ref.value } : {}),
        ...(x.value !== undefined ? { x: x.value } : {}),
        ...(y.value !== undefined ? { y: y.value } : {}),
        ...(button !== undefined ? { button } : {}),
        ...(clickCount.value !== undefined
          ? { clickCount: clickCount.value }
          : {}),
      });
    }
    case "fill": {
      const ref = readNonEmptyString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      if (typeof raw.value !== "string") {
        return fail("fill.value must be a string");
      }
      return ok({ kind: "fill", ref: ref.value, value: raw.value });
    }
    case "type": {
      const ref = parseOptionalString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      if (typeof raw.text !== "string") {
        return fail("type.text must be a string");
      }
      const submit = parseOptionalBoolean(raw, "submit");
      if (!submit.ok) {
        return submit;
      }
      return ok({
        kind: "type",
        ...(ref.value !== undefined ? { ref: ref.value } : {}),
        text: raw.text,
        ...(submit.value !== undefined ? { submit: submit.value } : {}),
      });
    }
    case "press": {
      const key = readNonEmptyString(raw, "key");
      if (!key.ok) {
        return key;
      }
      let modifiers: BrowserInputModifiers | undefined = undefined;
      if (raw.modifiers !== undefined) {
        const parsedMod = parseBrowserInputModifiers(raw.modifiers);
        if (!parsedMod.ok) {
          return parsedMod;
        }
        modifiers = parsedMod.value;
      }
      return ok({
        kind: "press",
        key: key.value,
        ...(modifiers !== undefined ? { modifiers } : {}),
      });
    }
    case "select": {
      const ref = readNonEmptyString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      const values = parseStringArray(raw.values, "select.values");
      if (!values.ok) {
        return values;
      }
      return ok({ kind: "select", ref: ref.value, values: values.value });
    }
    case "scroll": {
      const ref = parseOptionalString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      const deltaX = parseOptionalFiniteNumber(raw, "deltaX");
      if (!deltaX.ok) {
        return deltaX;
      }
      const deltaY = parseOptionalFiniteNumber(raw, "deltaY");
      if (!deltaY.ok) {
        return deltaY;
      }
      return ok({
        kind: "scroll",
        ...(ref.value !== undefined ? { ref: ref.value } : {}),
        ...(deltaX.value !== undefined ? { deltaX: deltaX.value } : {}),
        ...(deltaY.value !== undefined ? { deltaY: deltaY.value } : {}),
      });
    }
    case "upload": {
      const ref = readNonEmptyString(raw, "ref");
      if (!ref.ok) {
        return ref;
      }
      const paths = parseStringArray(raw.paths, "upload.paths");
      if (!paths.ok) {
        return paths;
      }
      return ok({ kind: "upload", ref: ref.value, paths: paths.value });
    }
    case "wait": {
      const text = parseOptionalString(raw, "text");
      if (!text.ok) {
        return text;
      }
      const url = parseOptionalString(raw, "url");
      if (!url.ok) {
        return url;
      }
      const selector = parseOptionalString(raw, "selector");
      if (!selector.ok) {
        return selector;
      }
      const networkIdle = parseOptionalBoolean(raw, "networkIdle");
      if (!networkIdle.ok) {
        return networkIdle;
      }
      const timeoutMs = parseOptionalFiniteNumber(raw, "timeoutMs");
      if (!timeoutMs.ok) {
        return timeoutMs;
      }
      if (timeoutMs.value !== undefined && timeoutMs.value <= 0) {
        return fail("wait.timeoutMs must be positive");
      }
      return ok({
        kind: "wait",
        ...(text.value !== undefined ? { text: text.value } : {}),
        ...(url.value !== undefined ? { url: url.value } : {}),
        ...(selector.value !== undefined ? { selector: selector.value } : {}),
        ...(networkIdle.value !== undefined
          ? { networkIdle: networkIdle.value }
          : {}),
        ...(timeoutMs.value !== undefined
          ? { timeoutMs: timeoutMs.value }
          : {}),
      });
    }
    case "evaluate": {
      const expression = readNonEmptyString(raw, "expression");
      if (!expression.ok) {
        return expression;
      }
      return ok({ kind: "evaluate", expression: expression.value });
    }
    case "input": {
      const event = parseBrowserInputEvent(raw.event);
      if (!event.ok) {
        return event;
      }
      return ok({ kind: "input", event: event.value });
    }
    case "control": {
      const action = parseBrowserControlAction(raw.action);
      if (!action.ok) {
        return action;
      }
      return ok({ kind: "control", action: action.value });
    }
    case "setViewport": {
      const viewport = parseBrowserViewport(raw.viewport);
      if (!viewport.ok) {
        return viewport;
      }
      return ok({ kind: "setViewport", viewport: viewport.value });
    }
    case "readDownload": {
      const downloadId = readNonEmptyString(raw, "downloadId");
      if (!downloadId.ok) {
        return downloadId;
      }
      if (!isNonNegativeInt(raw.offset)) {
        return fail("readDownload.offset must be a non-negative integer");
      }
      if (!isPositiveInt(raw.maxBytes)) {
        return fail("readDownload.maxBytes must be a positive integer");
      }
      const discardOnEof = parseOptionalBoolean(raw, "discardOnEof");
      if (!discardOnEof.ok) {
        return discardOnEof;
      }
      return ok({
        kind: "readDownload",
        downloadId: downloadId.value,
        offset: raw.offset,
        maxBytes: raw.maxBytes,
        ...(discardOnEof.value !== undefined
          ? { discardOnEof: discardOnEof.value }
          : {}),
      });
    }
    case "discardDownload": {
      const downloadId = readNonEmptyString(raw, "downloadId");
      if (!downloadId.ok) {
        return downloadId;
      }
      return ok({ kind: "discardDownload", downloadId: downloadId.value });
    }
    default:
      return fail("unsupported browser command kind");
  }
}

/* ------------------------------------------- node RPC & host commands */

export function parseBrowserNodeProbeParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeProbeParams> {
  if (raw === undefined) {
    return ok({});
  }
  if (!isRecord(raw)) {
    return fail("probe params must be an object");
  }
  if (raw.checkAttachPort !== undefined) {
    if (
      typeof raw.checkAttachPort !== "number" ||
      !isValidLoopbackPort(raw.checkAttachPort)
    ) {
      return fail("checkAttachPort must be a valid loopback port (1-65535)");
    }
    return ok({ checkAttachPort: raw.checkAttachPort });
  }
  return ok({});
}

export function parseBrowserNodeOpenParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeOpenParams> {
  if (!isRecord(raw)) {
    return fail("open params must be an object");
  }
  const scope = readNonEmptyString(raw, "scope");
  if (!scope.ok) {
    return scope;
  }
  const url = parseOptionalString(raw, "url");
  if (!url.ok) {
    return url;
  }
  let mode: BrowserBackendMode | undefined = undefined;
  if (raw.mode !== undefined) {
    const parsedMode = parseBrowserBackendMode(raw.mode);
    if (!parsedMode.ok) {
      return parsedMode;
    }
    mode = parsedMode.value;
  }
  let attachPort: number | undefined = undefined;
  if (raw.attachPort !== undefined) {
    if (
      typeof raw.attachPort !== "number" ||
      !isValidLoopbackPort(raw.attachPort)
    ) {
      return fail("attachPort must be a valid loopback port (1-65535)");
    }
    attachPort = raw.attachPort;
  }
  let profile: BrowserProfileSpec | undefined = undefined;
  if (raw.profile !== undefined) {
    const parsedProfile = parseBrowserProfileSpec(raw.profile);
    if (!parsedProfile.ok) {
      return parsedProfile;
    }
    profile = parsedProfile.value;
  }
  let viewport: BrowserViewport | undefined = undefined;
  if (raw.viewport !== undefined) {
    const parsedViewport = parseBrowserViewport(raw.viewport);
    if (!parsedViewport.ok) {
      return parsedViewport;
    }
    viewport = parsedViewport.value;
  }
  return ok({
    scope: scope.value,
    ...(url.value !== undefined ? { url: url.value } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(attachPort !== undefined ? { attachPort } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
  });
}

export function parseBrowserNodeCloseParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeCloseParams> {
  if (!isRecord(raw)) {
    return fail("close params must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  let reason: BrowserCloseReason | undefined = undefined;
  if (raw.reason !== undefined) {
    const parsedReason = parseBrowserCloseReason(raw.reason);
    if (!parsedReason.ok) {
      return parsedReason;
    }
    reason = parsedReason.value;
  }
  return ok({
    browserId: browserId.value,
    ...(reason !== undefined ? { reason } : {}),
  });
}

export function parseBrowserNodeCommandParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeCommandParams> {
  if (!isRecord(raw)) {
    return fail("command params must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  if (raw.actor !== "human" && raw.actor !== "agent") {
    return fail("actor must be 'human' or 'agent'");
  }
  const command = parseBrowserCommand(raw.command);
  if (!command.ok) {
    return command;
  }
  return ok({
    browserId: browserId.value,
    actor: raw.actor,
    command: command.value,
  });
}

export function parseBrowserNodeStreamAttachParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeStreamAttachParams> {
  if (!isRecord(raw)) {
    return fail("streamAttach params must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  const viewerId = readNonEmptyString(raw, "viewerId");
  if (!viewerId.ok) {
    return viewerId;
  }
  const viewport = parseBrowserViewport(raw.viewport);
  if (!viewport.ok) {
    return viewport;
  }
  let quality: number | undefined = undefined;
  if (raw.quality !== undefined) {
    if (
      typeof raw.quality !== "number" ||
      !Number.isInteger(raw.quality) ||
      raw.quality < 1 ||
      raw.quality > 100
    ) {
      return fail("quality must be an integer between 1 and 100");
    }
    quality = raw.quality;
  }
  let maxFrameBytes: number | undefined = undefined;
  if (raw.maxFrameBytes !== undefined) {
    if (
      typeof raw.maxFrameBytes !== "number" ||
      !Number.isSafeInteger(raw.maxFrameBytes) ||
      raw.maxFrameBytes < 16
    ) {
      return fail("maxFrameBytes must be an integer >= 16");
    }
    maxFrameBytes = raw.maxFrameBytes;
  }
  return ok({
    browserId: browserId.value,
    viewerId: viewerId.value,
    viewport: viewport.value,
    ...(quality !== undefined ? { quality } : {}),
    ...(maxFrameBytes !== undefined ? { maxFrameBytes } : {}),
  });
}

export function parseBrowserNodeStreamDetachParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeStreamDetachParams> {
  if (!isRecord(raw)) {
    return fail("streamDetach params must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  const viewerId = readNonEmptyString(raw, "viewerId");
  if (!viewerId.ok) {
    return viewerId;
  }
  return ok({ browserId: browserId.value, viewerId: viewerId.value });
}

export function parseBrowserNodeStreamAckParams(
  raw: unknown,
): BrowserParseResult<BrowserNodeStreamAckParams> {
  if (!isRecord(raw)) {
    return fail("streamAck params must be an object");
  }
  const browserId = readNonEmptyString(raw, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  const viewerId = readNonEmptyString(raw, "viewerId");
  if (!viewerId.ok) {
    return viewerId;
  }
  if (!isNonNegativeInt(raw.seq)) {
    return fail("seq must be a non-negative integer");
  }
  return ok({
    browserId: browserId.value,
    viewerId: viewerId.value,
    seq: raw.seq,
  });
}

export function parseBrowserHostCommand(
  raw: unknown,
): BrowserParseResult<BrowserHostCommand> {
  if (!isRecord(raw)) {
    return fail("browserHost command must be an object");
  }
  switch (raw.kind) {
    case "probe": {
      const params = parseBrowserNodeProbeParams(raw);
      return params.ok ? ok({ kind: "probe", ...params.value }) : params;
    }
    case "open": {
      const params = parseBrowserNodeOpenParams(raw);
      return params.ok ? ok({ kind: "open", ...params.value }) : params;
    }
    case "close": {
      const params = parseBrowserNodeCloseParams(raw);
      return params.ok ? ok({ kind: "close", ...params.value }) : params;
    }
    case "command": {
      const params = parseBrowserNodeCommandParams(raw);
      return params.ok ? ok({ kind: "command", ...params.value }) : params;
    }
    case "streamAttach": {
      const params = parseBrowserNodeStreamAttachParams(raw);
      return params.ok ? ok({ kind: "streamAttach", ...params.value }) : params;
    }
    case "streamDetach": {
      const params = parseBrowserNodeStreamDetachParams(raw);
      return params.ok ? ok({ kind: "streamDetach", ...params.value }) : params;
    }
    case "streamAck": {
      const params = parseBrowserNodeStreamAckParams(raw);
      return params.ok ? ok({ kind: "streamAck", ...params.value }) : params;
    }
    default:
      return fail("unsupported browserHost command kind");
  }
}

export function parseBrowserHostCommandEvent(
  raw: unknown,
): BrowserParseResult<BrowserHostCommandEvent> {
  if (!isRecord(raw)) {
    return fail("browserHost command event must be an object");
  }
  const nodeId = readNonEmptyString(raw, "nodeId");
  if (!nodeId.ok) {
    return nodeId;
  }
  const commandId = readNonEmptyString(raw, "commandId");
  if (!commandId.ok) {
    return commandId;
  }
  if (!isFiniteNumber(raw.issuedAt)) {
    return fail("issuedAt must be a finite number");
  }
  const command = parseBrowserHostCommand(raw.command);
  if (!command.ok) {
    return command;
  }
  return ok({
    nodeId: nodeId.value,
    commandId: commandId.value,
    issuedAt: raw.issuedAt,
    command: command.value,
  });
}

export function parseBrowserHostRegisterArgs(
  raw: unknown,
): BrowserParseResult<BrowserHostArgs["register"]> {
  if (!isRecord(raw)) {
    return fail("register args must be an object");
  }
  let nodeId: string | undefined = undefined;
  if (raw.nodeId !== undefined) {
    const parsedNodeId = readNonEmptyString(raw, "nodeId");
    if (!parsedNodeId.ok) {
      return parsedNodeId;
    }
    nodeId = parsedNodeId.value;
  }
  const label = readNonEmptyString(raw, "label");
  if (!label.ok) {
    return label;
  }
  const platform = readNonEmptyString(raw, "platform");
  if (!platform.ok) {
    return platform;
  }
  const arch = readNonEmptyString(raw, "arch");
  if (!arch.ok) {
    return arch;
  }
  if (!Array.isArray(raw.supportedModes) || raw.supportedModes.length === 0) {
    return fail("supportedModes must be a non-empty array");
  }
  const supportedModes: BrowserBackendMode[] = [];
  for (const item of raw.supportedModes) {
    const mode = parseBrowserBackendMode(item);
    if (!mode.ok) {
      return mode;
    }
    if (!supportedModes.includes(mode.value)) {
      supportedModes.push(mode.value);
    }
  }
  const defaultMode = parseBrowserBackendMode(raw.defaultMode);
  if (!defaultMode.ok) {
    return defaultMode;
  }
  if (!supportedModes.includes(defaultMode.value)) {
    return fail("defaultMode must be listed in supportedModes");
  }
  const browserVersion = parseOptionalString(raw, "browserVersion");
  if (!browserVersion.ok) {
    return browserVersion;
  }
  const capabilities = parseBrowserNodeCapabilities(raw.capabilities, {
    minMaxTabs: 1,
  });
  if (!capabilities.ok) {
    return capabilities;
  }
  let diagnostics: BrowserDiagnostic[] | undefined = undefined;
  if (raw.diagnostics !== undefined) {
    const parsedDiag = parseBrowserDiagnostics(raw.diagnostics);
    if (!parsedDiag.ok) {
      return parsedDiag;
    }
    diagnostics = [...parsedDiag.value];
  }
  return ok({
    ...(nodeId !== undefined ? { nodeId } : {}),
    label: label.value,
    platform: platform.value,
    arch: arch.value,
    defaultMode: defaultMode.value,
    supportedModes,
    ...(browserVersion.value !== undefined
      ? { browserVersion: browserVersion.value }
      : {}),
    capabilities: capabilities.value,
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  });
}

/* ------------------------------- deep result & event validators (P0-4) */

export function parseBrowserActionEffects(
  raw: unknown,
): BrowserParseResult<BrowserActionEffects> {
  if (!isRecord(raw)) {
    return fail("effects must be an object");
  }
  if (typeof raw.urlChanged !== "boolean") {
    return fail("effects.urlChanged must be a boolean");
  }
  if (typeof raw.url !== "string" || typeof raw.title !== "string") {
    return fail("effects.url and effects.title must be strings");
  }
  const newConsoleErrors = parseStringArray(
    raw.newConsoleErrors,
    "effects.newConsoleErrors",
  );
  if (!newConsoleErrors.ok) {
    return newConsoleErrors;
  }
  const loadError = parseOptionalString(raw, "loadError");
  if (!loadError.ok) {
    return loadError;
  }
  if (!Array.isArray(raw.dialogsHandled)) {
    return fail("effects.dialogsHandled must be an array");
  }
  const dialogsHandled: {
    readonly dialogType: BrowserDialogType;
    readonly message: string;
    readonly accepted: boolean;
  }[] = [];
  for (const item of raw.dialogsHandled) {
    if (!isRecord(item)) {
      return fail("effects.dialogsHandled items must be objects");
    }
    const dialogType = parseBrowserDialogType(item.dialogType);
    if (!dialogType.ok) {
      return dialogType;
    }
    if (
      typeof item.message !== "string" ||
      typeof item.accepted !== "boolean"
    ) {
      return fail(
        "effects.dialogsHandled item requires string message and boolean accepted",
      );
    }
    dialogsHandled.push({
      dialogType: dialogType.value,
      message: item.message,
      accepted: item.accepted,
    });
  }
  const openedTabIds = parseStringArray(
    raw.openedTabIds,
    "effects.openedTabIds",
  );
  if (!openedTabIds.ok) {
    return openedTabIds;
  }
  return ok({
    urlChanged: raw.urlChanged,
    url: raw.url,
    title: raw.title,
    newConsoleErrors: newConsoleErrors.value,
    ...(loadError.value !== undefined ? { loadError: loadError.value } : {}),
    dialogsHandled,
    openedTabIds: openedTabIds.value,
  });
}

export function parseBrowserConsoleEntry(
  raw: unknown,
): BrowserParseResult<BrowserConsoleEntry> {
  if (!isRecord(raw)) {
    return fail("console entry must be an object");
  }
  const level = parseBrowserConsoleLevel(raw.level);
  if (!level.ok) {
    return level;
  }
  if (typeof raw.text !== "string") {
    return fail("console entry text must be a string");
  }
  if (!isFiniteNumber(raw.timestamp)) {
    return fail("console entry timestamp must be a finite number");
  }
  const url = parseOptionalString(raw, "url");
  if (!url.ok) {
    return url;
  }
  const lineNumber = parseOptionalFiniteNumber(raw, "lineNumber");
  if (!lineNumber.ok) {
    return lineNumber;
  }
  return ok({
    level: level.value,
    text: raw.text,
    timestamp: raw.timestamp,
    ...(url.value !== undefined ? { url: url.value } : {}),
    ...(lineNumber.value !== undefined ? { lineNumber: lineNumber.value } : {}),
  });
}

export function parseBrowserNetworkEntry(
  raw: unknown,
): BrowserParseResult<BrowserNetworkEntry> {
  if (!isRecord(raw)) {
    return fail("network entry must be an object");
  }
  const requestId = readNonEmptyString(raw, "requestId");
  if (!requestId.ok) {
    return requestId;
  }
  if (typeof raw.url !== "string" || typeof raw.method !== "string") {
    return fail("network entry url and method must be strings");
  }
  if (!isFiniteNumber(raw.timestamp)) {
    return fail("network entry timestamp must be a finite number");
  }
  const resourceType = parseOptionalString(raw, "resourceType");
  if (!resourceType.ok) {
    return resourceType;
  }
  const status = parseOptionalFiniteNumber(raw, "status");
  if (!status.ok) {
    return status;
  }
  const statusText = parseOptionalString(raw, "statusText");
  if (!statusText.ok) {
    return statusText;
  }
  const mimeType = parseOptionalString(raw, "mimeType");
  if (!mimeType.ok) {
    return mimeType;
  }
  let requestHeaders: Readonly<Record<string, string>> | undefined = undefined;
  if (raw.requestHeaders !== undefined) {
    const parsed = parseStringRecord(raw.requestHeaders, "requestHeaders");
    if (!parsed.ok) {
      return parsed;
    }
    requestHeaders = parsed.value;
  }
  let responseHeaders: Readonly<Record<string, string>> | undefined = undefined;
  if (raw.responseHeaders !== undefined) {
    const parsed = parseStringRecord(raw.responseHeaders, "responseHeaders");
    if (!parsed.ok) {
      return parsed;
    }
    responseHeaders = parsed.value;
  }
  const failed = parseOptionalBoolean(raw, "failed");
  if (!failed.ok) {
    return failed;
  }
  const errorText = parseOptionalString(raw, "errorText");
  if (!errorText.ok) {
    return errorText;
  }
  const durationMs = parseOptionalFiniteNumber(raw, "durationMs");
  if (!durationMs.ok) {
    return durationMs;
  }
  const responseBody = parseOptionalString(raw, "responseBody");
  if (!responseBody.ok) {
    return responseBody;
  }
  const responseBodyTruncated = parseOptionalBoolean(
    raw,
    "responseBodyTruncated",
  );
  if (!responseBodyTruncated.ok) {
    return responseBodyTruncated;
  }
  return ok({
    requestId: requestId.value,
    url: raw.url,
    method: raw.method,
    ...(resourceType.value !== undefined
      ? { resourceType: resourceType.value }
      : {}),
    ...(status.value !== undefined ? { status: status.value } : {}),
    ...(statusText.value !== undefined ? { statusText: statusText.value } : {}),
    ...(mimeType.value !== undefined ? { mimeType: mimeType.value } : {}),
    ...(requestHeaders !== undefined ? { requestHeaders } : {}),
    ...(responseHeaders !== undefined ? { responseHeaders } : {}),
    ...(failed.value !== undefined ? { failed: failed.value } : {}),
    ...(errorText.value !== undefined ? { errorText: errorText.value } : {}),
    timestamp: raw.timestamp,
    ...(durationMs.value !== undefined ? { durationMs: durationMs.value } : {}),
    ...(responseBody.value !== undefined
      ? { responseBody: responseBody.value }
      : {}),
    ...(responseBodyTruncated.value !== undefined
      ? { responseBodyTruncated: responseBodyTruncated.value }
      : {}),
  });
}

export function parseBrowserCommandResult(
  raw: unknown,
): BrowserParseResult<BrowserCommandResult> {
  if (!isRecord(raw)) {
    return fail("command result must be an object");
  }
  switch (raw.kind) {
    case "action": {
      const state = parseBrowserTabState(raw.state);
      if (!state.ok) {
        return state;
      }
      const effects = parseBrowserActionEffects(raw.effects);
      if (!effects.ok) {
        return effects;
      }
      const clipboardText = parseOptionalString(raw, "clipboardText");
      if (!clipboardText.ok) {
        return clipboardText;
      }
      return ok({
        kind: "action",
        state: state.value,
        effects: effects.value,
        ...(clipboardText.value !== undefined
          ? { clipboardText: clipboardText.value }
          : {}),
      });
    }
    case "snapshot": {
      if (
        typeof raw.tree !== "string" ||
        !isNonNegativeInt(raw.refCount) ||
        typeof raw.truncated !== "boolean" ||
        typeof raw.delta !== "boolean" ||
        typeof raw.url !== "string" ||
        typeof raw.title !== "string"
      ) {
        return fail("invalid snapshot command result");
      }
      return ok({
        kind: "snapshot",
        tree: raw.tree,
        refCount: raw.refCount,
        truncated: raw.truncated,
        delta: raw.delta,
        url: raw.url,
        title: raw.title,
      });
    }
    case "screenshot": {
      if (raw.mime !== "image/png" && raw.mime !== "image/jpeg") {
        return fail("screenshot.mime must be 'image/png' or 'image/jpeg'");
      }
      if (
        !isFiniteNumber(raw.width) ||
        raw.width <= 0 ||
        !isFiniteNumber(raw.height) ||
        raw.height <= 0 ||
        !fitsBase64Bytes(raw.dataBase64, 16 * 1024 * 1024)
      ) {
        return fail("invalid screenshot command result");
      }
      return ok({
        kind: "screenshot",
        mime: raw.mime,
        width: raw.width,
        height: raw.height,
        dataBase64: raw.dataBase64,
      });
    }
    case "console": {
      if (!Array.isArray(raw.entries) || !isNonNegativeInt(raw.droppedCount)) {
        return fail("invalid console command result");
      }
      const entries: BrowserConsoleEntry[] = [];
      for (const item of raw.entries) {
        const parsed = parseBrowserConsoleEntry(item);
        if (!parsed.ok) {
          return parsed;
        }
        entries.push(parsed.value);
      }
      return ok({
        kind: "console",
        entries,
        droppedCount: raw.droppedCount,
      });
    }
    case "network": {
      if (!Array.isArray(raw.entries) || !isNonNegativeInt(raw.droppedCount)) {
        return fail("invalid network command result");
      }
      const entries: BrowserNetworkEntry[] = [];
      for (const item of raw.entries) {
        const parsed = parseBrowserNetworkEntry(item);
        if (!parsed.ok) {
          return parsed;
        }
        entries.push(parsed.value);
      }
      return ok({
        kind: "network",
        entries,
        droppedCount: raw.droppedCount,
      });
    }
    case "evaluate":
      return ok({ kind: "evaluate", value: raw.value });
    case "wait": {
      if (typeof raw.matched !== "boolean") {
        return fail("wait.matched must be a boolean");
      }
      const state = parseBrowserTabState(raw.state);
      if (!state.ok) {
        return state;
      }
      const effects = parseBrowserActionEffects(raw.effects);
      if (!effects.ok) {
        return effects;
      }
      return ok({
        kind: "wait",
        matched: raw.matched,
        state: state.value,
        effects: effects.value,
      });
    }
    case "downloadChunk": {
      const downloadId = readNonEmptyString(raw, "downloadId");
      if (!downloadId.ok) {
        return downloadId;
      }
      if (!fitsBase64Bytes(raw.dataBase64, BROWSER_DOWNLOAD_CHUNK_BYTES)) {
        return fail("downloadChunk.dataBase64 is invalid or exceeds chunk cap");
      }
      if (!isNonNegativeInt(raw.totalBytes)) {
        return fail("downloadChunk.totalBytes must be a non-negative integer");
      }
      if (typeof raw.eof !== "boolean") {
        return fail("downloadChunk.eof must be a boolean");
      }
      return ok({
        kind: "downloadChunk",
        downloadId: downloadId.value,
        dataBase64: raw.dataBase64,
        totalBytes: raw.totalBytes,
        eof: raw.eof,
      });
    }
    default:
      return fail("unsupported browser command result kind");
  }
}

export function parseBrowserHostCommandResult(
  raw: unknown,
): BrowserParseResult<BrowserHostCommandResult> {
  if (!isRecord(raw)) {
    return fail("browserHost command result must be an object");
  }
  switch (raw.kind) {
    case "probe": {
      if (typeof raw.available !== "boolean") {
        return fail("probe.available must be a boolean");
      }
      const defaultMode = parseBrowserBackendMode(raw.defaultMode);
      if (!defaultMode.ok) {
        return defaultMode;
      }
      if (!Array.isArray(raw.supportedModes)) {
        return fail("probe.supportedModes must be an array");
      }
      const supportedModes: BrowserBackendMode[] = [];
      for (const item of raw.supportedModes) {
        const mode = parseBrowserBackendMode(item);
        if (!mode.ok) {
          return mode;
        }
        supportedModes.push(mode.value);
      }
      const browserVersion = parseOptionalString(raw, "browserVersion");
      if (!browserVersion.ok) {
        return browserVersion;
      }
      const capabilities = parseBrowserNodeCapabilities(raw.capabilities, {
        minMaxTabs: 0,
      });
      if (!capabilities.ok) {
        return capabilities;
      }
      if (!isNonNegativeInt(raw.activeTabs)) {
        return fail("probe.activeTabs must be a non-negative integer");
      }
      const diagnostics = parseBrowserDiagnostics(raw.diagnostics);
      if (!diagnostics.ok) {
        return diagnostics;
      }
      return ok({
        kind: "probe",
        available: raw.available,
        defaultMode: defaultMode.value,
        supportedModes,
        ...(browserVersion.value !== undefined
          ? { browserVersion: browserVersion.value }
          : {}),
        capabilities: capabilities.value,
        activeTabs: raw.activeTabs,
        diagnostics: diagnostics.value,
      });
    }
    case "open": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const mode = parseBrowserBackendMode(raw.mode);
      if (!mode.ok) {
        return mode;
      }
      const profile = parseBrowserProfileView(raw.profile);
      if (!profile.ok) {
        return profile;
      }
      const state = parseBrowserTabState(raw.state);
      if (!state.ok) {
        return state;
      }
      if (!isFiniteNumber(raw.startedAt)) {
        return fail("open.startedAt must be a finite number");
      }
      return ok({
        kind: "open",
        browserId: browserId.value,
        mode: mode.value,
        profile: profile.value,
        state: state.value,
        startedAt: raw.startedAt,
      });
    }
    case "close": {
      if (typeof raw.closed !== "boolean") {
        return fail("close.closed must be a boolean");
      }
      return ok({ kind: "close", closed: raw.closed });
    }
    case "streamAttach": {
      const state = parseBrowserTabState(raw.state);
      if (!state.ok) {
        return state;
      }
      if (!isNonNegativeInt(raw.lastSeq)) {
        return fail("streamAttach.lastSeq must be a non-negative integer");
      }
      if (
        !isPositiveInt(raw.maxFrameBytes) ||
        raw.maxFrameBytes < 16 ||
        raw.maxFrameBytes > BROWSER_MAX_FRAME_BYTES
      ) {
        return fail("streamAttach.maxFrameBytes is out of range");
      }
      if (!isPositiveInt(raw.ackWindow)) {
        return fail("streamAttach.ackWindow must be a positive integer");
      }
      return ok({
        kind: "streamAttach",
        state: state.value,
        lastSeq: raw.lastSeq,
        maxFrameBytes: raw.maxFrameBytes,
        ackWindow: raw.ackWindow,
      });
    }
    case "streamDetach": {
      if (typeof raw.detached !== "boolean") {
        return fail("streamDetach.detached must be a boolean");
      }
      return ok({ kind: "streamDetach", detached: raw.detached });
    }
    case "streamAck": {
      if (typeof raw.ok !== "boolean") {
        return fail("streamAck.ok must be a boolean");
      }
      return ok({ kind: "streamAck", ok: raw.ok });
    }
    default:
      return parseBrowserCommandResult(raw);
  }
}

function parseAttachmentView(raw: unknown): BrowserParseResult<AttachmentView> {
  if (!isRecord(raw)) {
    return fail("attachment must be an object");
  }
  const id = readNonEmptyString(raw, "id");
  if (!id.ok) {
    return id;
  }
  const name = readNonEmptyString(raw, "name");
  if (!name.ok) {
    return name;
  }
  const contentType = readNonEmptyString(raw, "contentType");
  if (!contentType.ok) {
    return contentType;
  }
  if (!isFiniteNumber(raw.size) || raw.size < 0) {
    return fail("attachment.size must be a non-negative finite number");
  }
  return ok({
    id: id.value,
    name: name.value,
    contentType: contentType.value,
    size: raw.size,
  });
}

function parseSelectOption(
  raw: unknown,
): BrowserParseResult<BrowserSelectOption> {
  if (!isRecord(raw)) {
    return fail("select option must be an object");
  }
  if (!isNonNegativeInt(raw.index)) {
    return fail("select option index must be a non-negative integer");
  }
  if (typeof raw.label !== "string") {
    return fail("select option label must be a string");
  }
  const disabled = parseOptionalBoolean(raw, "disabled");
  if (!disabled.ok) {
    return disabled;
  }
  const selected = parseOptionalBoolean(raw, "selected");
  if (!selected.ok) {
    return selected;
  }
  const groupLabel = parseOptionalString(raw, "groupLabel");
  if (!groupLabel.ok) {
    return groupLabel;
  }
  return ok({
    index: raw.index,
    label: raw.label,
    ...(disabled.value !== undefined ? { disabled: disabled.value } : {}),
    ...(selected.value !== undefined ? { selected: selected.value } : {}),
    ...(groupLabel.value !== undefined ? { groupLabel: groupLabel.value } : {}),
  });
}

export function parseWorkspaceBrowserEvent(
  raw: unknown,
  options?: {
    readonly maxFrameBytes?: number;
    /** Defaults to `false` so untrusted node replies cannot forge host-staged `AttachmentView`s. */
    readonly allowAttachment?: boolean;
  },
): BrowserParseResult<WorkspaceBrowserEvent> {
  if (!isRecord(raw)) {
    return fail("workspace browser event must be an object");
  }
  switch (raw.kind) {
    case "frame": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const viewerId = readNonEmptyString(raw, "viewerId");
      if (!viewerId.ok) {
        return viewerId;
      }
      if (!isNonNegativeInt(raw.seq)) {
        return fail("frame.seq must be a non-negative integer");
      }
      const maxFrameBytes = options?.maxFrameBytes ?? BROWSER_MAX_FRAME_BYTES;
      if (
        typeof raw.jpegBase64 !== "string" ||
        !fitsBrowserFrameData(raw.jpegBase64, maxFrameBytes)
      ) {
        return fail("frame.jpegBase64 is invalid or exceeds frame byte budget");
      }
      if (
        !isFiniteNumber(raw.width) ||
        raw.width <= 0 ||
        !isFiniteNumber(raw.height) ||
        raw.height <= 0
      ) {
        return fail("frame width and height must be positive finite numbers");
      }
      if (!isFiniteNumber(raw.timestamp)) {
        return fail("frame.timestamp must be a finite number");
      }
      let cursor: BrowserCursorKind | undefined = undefined;
      if (raw.cursor !== undefined) {
        const parsedCursor = parseBrowserCursorKind(raw.cursor);
        if (!parsedCursor.ok) {
          return parsedCursor;
        }
        cursor = parsedCursor.value;
      }
      return ok({
        kind: "frame",
        browserId: browserId.value,
        viewerId: viewerId.value,
        seq: raw.seq,
        jpegBase64: raw.jpegBase64,
        width: raw.width,
        height: raw.height,
        ...(cursor !== undefined ? { cursor } : {}),
        timestamp: raw.timestamp,
      });
    }
    case "state": {
      const state = parseBrowserTabState(raw.state);
      if (!state.ok) {
        return state;
      }
      return ok({ kind: "state", state: state.value });
    }
    case "dialog": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const dialogId = readNonEmptyString(raw, "dialogId");
      if (!dialogId.ok) {
        return dialogId;
      }
      const dialogType = parseBrowserDialogType(raw.dialogType);
      if (!dialogType.ok) {
        return dialogType;
      }
      if (typeof raw.message !== "string") {
        return fail("dialog.message must be a string");
      }
      const defaultPrompt = parseOptionalString(raw, "defaultPrompt");
      if (!defaultPrompt.ok) {
        return defaultPrompt;
      }
      const url = parseOptionalString(raw, "url");
      if (!url.ok) {
        return url;
      }
      const autoHandled = parseOptionalBoolean(raw, "autoHandled");
      if (!autoHandled.ok) {
        return autoHandled;
      }
      return ok({
        kind: "dialog",
        browserId: browserId.value,
        dialogId: dialogId.value,
        dialogType: dialogType.value,
        message: raw.message,
        ...(defaultPrompt.value !== undefined
          ? { defaultPrompt: defaultPrompt.value }
          : {}),
        ...(url.value !== undefined ? { url: url.value } : {}),
        ...(autoHandled.value !== undefined
          ? { autoHandled: autoHandled.value }
          : {}),
      });
    }
    case "selectPopup": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const popupId = readNonEmptyString(raw, "popupId");
      if (!popupId.ok) {
        return popupId;
      }
      if (!isRecord(raw.bounds)) {
        return fail("selectPopup.bounds must be an object");
      }
      const { x, y, width, height } = raw.bounds;
      if (
        !isFiniteNumber(x) ||
        !isFiniteNumber(y) ||
        !isFiniteNumber(width) ||
        width < 0 ||
        !isFiniteNumber(height) ||
        height < 0
      ) {
        return fail(
          "selectPopup.bounds must contain finite coordinates and non-negative size",
        );
      }
      if (typeof raw.multiple !== "boolean") {
        return fail("selectPopup.multiple must be a boolean");
      }
      if (!Array.isArray(raw.options)) {
        return fail("selectPopup.options must be an array");
      }
      const parsedOptions: BrowserSelectOption[] = [];
      for (const item of raw.options) {
        const opt = parseSelectOption(item);
        if (!opt.ok) {
          return opt;
        }
        parsedOptions.push(opt.value);
      }
      return ok({
        kind: "selectPopup",
        browserId: browserId.value,
        popupId: popupId.value,
        bounds: { x, y, width, height },
        multiple: raw.multiple,
        options: parsedOptions,
      });
    }
    case "download": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const downloadId = readNonEmptyString(raw, "downloadId");
      if (!downloadId.ok) {
        return downloadId;
      }
      const filename = readNonEmptyString(raw, "filename");
      if (!filename.ok) {
        return filename;
      }
      const state = parseBrowserDownloadState(raw.state);
      if (!state.ok) {
        return state;
      }
      const url = parseOptionalString(raw, "url");
      if (!url.ok) {
        return url;
      }
      const receivedBytes = parseOptionalFiniteNumber(raw, "receivedBytes");
      if (!receivedBytes.ok) {
        return receivedBytes;
      }
      if (receivedBytes.value !== undefined && receivedBytes.value < 0) {
        return fail("download.receivedBytes must be non-negative");
      }
      const totalBytes = parseOptionalFiniteNumber(raw, "totalBytes");
      if (!totalBytes.ok) {
        return totalBytes;
      }
      if (totalBytes.value !== undefined && totalBytes.value < 0) {
        return fail("download.totalBytes must be non-negative");
      }
      const message = parseOptionalString(raw, "message");
      if (!message.ok) {
        return message;
      }
      let attachment: AttachmentView | undefined = undefined;
      if (raw.attachment !== undefined) {
        if (options?.allowAttachment !== true) {
          return fail(
            "download.attachment is only allowed on host-originated events",
          );
        }
        const parsedAtt = parseAttachmentView(raw.attachment);
        if (!parsedAtt.ok) {
          return parsedAtt;
        }
        attachment = parsedAtt.value;
      }
      return ok({
        kind: "download",
        browserId: browserId.value,
        downloadId: downloadId.value,
        filename: filename.value,
        ...(url.value !== undefined ? { url: url.value } : {}),
        state: state.value,
        ...(receivedBytes.value !== undefined
          ? { receivedBytes: receivedBytes.value }
          : {}),
        ...(totalBytes.value !== undefined
          ? { totalBytes: totalBytes.value }
          : {}),
        ...(attachment !== undefined ? { attachment } : {}),
        ...(message.value !== undefined ? { message: message.value } : {}),
      });
    }
    case "closed": {
      const browserId = readNonEmptyString(raw, "browserId");
      if (!browserId.ok) {
        return browserId;
      }
      const reason = parseBrowserCloseReason(raw.reason);
      if (!reason.ok) {
        return reason;
      }
      const message = parseOptionalString(raw, "message");
      if (!message.ok) {
        return message;
      }
      return ok({
        kind: "closed",
        browserId: browserId.value,
        reason: reason.value,
        ...(message.value !== undefined ? { message: message.value } : {}),
      });
    }
    default:
      return fail("unsupported workspace browser event kind");
  }
}

export function parseDaemonBrowserNotification(
  method: string,
  params: Readonly<Record<string, unknown>>,
  options?: { readonly maxFrameBytes?: number },
): BrowserParseResult<WorkspaceBrowserEvent> {
  let kind: WorkspaceBrowserEvent["kind"] | null = null;
  switch (method) {
    case "browser.frame":
      kind = "frame";
      break;
    case "browser.state":
      kind = "state";
      break;
    case "browser.selectPopup":
      kind = "selectPopup";
      break;
    case "browser.download":
      kind = "download";
      break;
    case "browser.closed":
      kind = "closed";
      break;
    default:
      return fail(`unsupported daemon browser notification: ${method}`);
  }
  const parsed = parseWorkspaceBrowserEvent(
    { ...params, kind },
    {
      ...(options?.maxFrameBytes !== undefined
        ? { maxFrameBytes: options.maxFrameBytes }
        : {}),
      allowAttachment: false,
    },
  );
  if (!parsed.ok) {
    return parsed;
  }
  if (
    parsed.value.kind === "state" &&
    typeof params.browserId === "string" &&
    params.browserId !== parsed.value.state.browserId
  ) {
    return fail("browser.state browserId does not match state.browserId");
  }
  return parsed;
}

export function parseDaemonBrowserOpenedNotification(
  params: Readonly<Record<string, unknown>>,
): BrowserParseResult<BrowserNodeOpenReply & { readonly scope: string }> {
  const browserId = readNonEmptyString(params, "browserId");
  if (!browserId.ok) {
    return browserId;
  }
  const scope = readNonEmptyString(params, "scope");
  if (!scope.ok) {
    return scope;
  }
  const mode = parseBrowserBackendMode(params.mode);
  if (!mode.ok) {
    return mode;
  }
  const profile = parseBrowserProfileView(params.profile);
  if (!profile.ok) {
    return profile;
  }
  const state = parseBrowserTabState(params.state);
  if (!state.ok) {
    return state;
  }
  if (state.value.browserId !== browserId.value) {
    return fail("browser.opened browserId does not match state.browserId");
  }
  if (!isFiniteNumber(params.startedAt)) {
    return fail("browser.opened startedAt must be a finite number");
  }
  return ok({
    browserId: browserId.value,
    scope: scope.value,
    mode: mode.value,
    profile: profile.value,
    state: state.value,
    startedAt: params.startedAt,
  });
}
