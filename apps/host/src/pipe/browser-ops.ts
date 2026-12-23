/**
 * Wire operation registrations for the embedded browser (`taskWorkspace.browser*` and
 * `browserHost.*`). Every untrusted wire payload is strictly validated here before entering
 * `TaskBrowsers`, and every op is registered `unordered: true` so frame acks and inputs never
 * queue behind slow workspace or session calls.
 */
import {
  BROWSER_MAX_FRAME_BYTES,
  fitsBrowserViewport,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserBackendMode,
  type BrowserClipboardAction,
  type BrowserControlAction,
  type BrowserDiagnostic,
  type BrowserDiagnosticCode,
  type BrowserErrorCode,
  type BrowserHostArgs,
  type BrowserHostCommandResult,
  type BrowserHostResults,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserMouseButton,
  type BrowserNavigateAction,
  type BrowserNodeCapabilities,
  type BrowserProfileSpec,
  type BrowserProtocolError,
  type BrowserViewport,
  type TaskWorkspaceResults,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import type { TaskBrowsers } from "../tasks/browser";
import type { Owner } from "../tasks/task-workspace";
import { browserOp, Refusal, type Args } from "../wire";
import type { Wire } from "./wire-service";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWorkspaceOwner(
  args: Args<{ taskId?: string; conversationId?: string }>,
): Owner {
  const taskId = args.optionalString("taskId");
  const conversationId = args.optionalString("conversationId");
  if (taskId !== undefined && conversationId !== undefined) {
    throw new Refusal(
      "bad_request",
      "Specify either taskId or conversationId, not both",
    );
  }
  if (taskId !== undefined && taskId.trim() !== "") {
    return taskId;
  }
  if (conversationId !== undefined && conversationId.trim() !== "") {
    return { conversationId };
  }
  throw new Refusal("bad_request", "Specify taskId or conversationId");
}

function readDirectoryId(
  args: Args<{ directoryId?: string; projectId?: string }>,
): string | undefined {
  return args.optionalString("directoryId") ?? args.optionalString("projectId");
}

function parseMode(value: unknown): BrowserBackendMode {
  if (value === "managed" || value === "attach") {
    return value;
  }
  throw new Refusal("bad_request", 'mode must be "managed" or "attach"');
}

function parseOptionalMode(value: unknown): BrowserBackendMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseMode(value);
}

function parseProfileSpec(value: unknown): BrowserProfileSpec | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "profile must be an object");
  }
  if (value.kind === "incognito") {
    return { kind: "incognito" };
  }
  if (value.kind === "named") {
    if (value.name !== undefined && typeof value.name !== "string") {
      throw new Refusal("bad_request", "profile.name must be a string");
    }
    const spec: BrowserProfileSpec =
      value.name === undefined
        ? { kind: "named" }
        : { kind: "named", name: value.name };
    if (resolveBrowserProfile(spec) === null) {
      throw new Refusal("bad_request", "Invalid browser profile name");
    }
    return spec;
  }
  throw new Refusal(
    "bad_request",
    'profile.kind must be "named" or "incognito"',
  );
}

function parseViewport(value: unknown): BrowserViewport {
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "viewport must be an object");
  }
  if (
    typeof value.width !== "number" ||
    typeof value.height !== "number" ||
    typeof value.dpr !== "number"
  ) {
    throw new Refusal(
      "bad_request",
      "viewport requires numeric width, height, and dpr",
    );
  }
  const viewport: BrowserViewport = {
    width: value.width,
    height: value.height,
    dpr: value.dpr,
  };
  if (!fitsBrowserViewport(viewport)) {
    throw new Refusal("bad_request", "viewport is outside allowed bounds");
  }
  return viewport;
}

function parseOptionalViewport(value: unknown): BrowserViewport | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseViewport(value);
}

function parseModifiers(value: unknown): BrowserInputModifiers | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "modifiers must be an object");
  }
  return {
    ...(typeof value.alt === "boolean" ? { alt: value.alt } : {}),
    ...(typeof value.ctrl === "boolean" ? { ctrl: value.ctrl } : {}),
    ...(typeof value.meta === "boolean" ? { meta: value.meta } : {}),
    ...(typeof value.shift === "boolean" ? { shift: value.shift } : {}),
  };
}

function parseMouseButton(value: unknown): BrowserMouseButton | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Refusal("bad_request", "Invalid mouse button");
  }
  switch (value) {
    case "none":
    case "left":
    case "middle":
    case "right":
    case "back":
    case "forward":
      return value;
    default:
      throw new Refusal("bad_request", "Invalid mouse button");
  }
}

function parseClipboardAction(value: unknown): BrowserClipboardAction {
  switch (value) {
    case "copy":
    case "cut":
    case "paste":
    case "selectAll":
      return value;
    default:
      throw new Refusal("bad_request", "Invalid clipboard action");
  }
}

function parseNavigateAction(value: unknown): BrowserNavigateAction {
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "action must be an object");
  }
  switch (value.kind) {
    case "url":
      if (typeof value.url !== "string" || value.url.length === 0) {
        throw new Refusal("bad_request", "navigate url action requires url");
      }
      return { kind: "url", url: value.url };
    case "back":
      return { kind: "back" };
    case "forward":
      return { kind: "forward" };
    case "reload":
      if (
        value.ignoreCache !== undefined &&
        typeof value.ignoreCache !== "boolean"
      ) {
        throw new Refusal("bad_request", "reload.ignoreCache must be boolean");
      }
      return {
        kind: "reload",
        ...(value.ignoreCache !== undefined
          ? { ignoreCache: value.ignoreCache }
          : {}),
      };
    case "stop":
      return { kind: "stop" };
    default:
      throw new Refusal("bad_request", "Invalid browser navigate action");
  }
}

function parseInputEvent(value: unknown): BrowserInputEvent {
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "event must be an object");
  }
  switch (value.kind) {
    case "mouse": {
      if (
        (value.action !== "move" &&
          value.action !== "down" &&
          value.action !== "up") ||
        typeof value.x !== "number" ||
        typeof value.y !== "number" ||
        !Number.isFinite(value.x) ||
        !Number.isFinite(value.y)
      ) {
        throw new Refusal("bad_request", "Invalid mouse input event");
      }
      const button = parseMouseButton(value.button);
      const modifiers = parseModifiers(value.modifiers);
      return {
        kind: "mouse",
        action: value.action,
        x: value.x,
        y: value.y,
        ...(button !== undefined ? { button } : {}),
        ...(typeof value.clickCount === "number"
          ? { clickCount: value.clickCount }
          : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "wheel": {
      if (
        typeof value.x !== "number" ||
        typeof value.y !== "number" ||
        typeof value.deltaX !== "number" ||
        typeof value.deltaY !== "number" ||
        !Number.isFinite(value.x) ||
        !Number.isFinite(value.y) ||
        !Number.isFinite(value.deltaX) ||
        !Number.isFinite(value.deltaY)
      ) {
        throw new Refusal("bad_request", "Invalid wheel input event");
      }
      const modifiers = parseModifiers(value.modifiers);
      return {
        kind: "wheel",
        x: value.x,
        y: value.y,
        deltaX: value.deltaX,
        deltaY: value.deltaY,
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "key": {
      if (
        (value.action !== "down" && value.action !== "up") ||
        typeof value.key !== "string" ||
        value.key.length === 0
      ) {
        throw new Refusal("bad_request", "Invalid key input event");
      }
      const modifiers = parseModifiers(value.modifiers);
      return {
        kind: "key",
        action: value.action,
        key: value.key,
        ...(typeof value.code === "string" ? { code: value.code } : {}),
        ...(typeof value.text === "string" ? { text: value.text } : {}),
        ...(typeof value.repeat === "boolean" ? { repeat: value.repeat } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      };
    }
    case "insertText": {
      if (typeof value.text !== "string") {
        throw new Refusal("bad_request", "insertText requires text");
      }
      return { kind: "insertText", text: value.text };
    }
    case "clipboard": {
      const action = parseClipboardAction(value.action);
      if (value.text !== undefined && typeof value.text !== "string") {
        throw new Refusal("bad_request", "clipboard.text must be a string");
      }
      return {
        kind: "clipboard",
        action,
        ...(value.text !== undefined ? { text: value.text } : {}),
      };
    }
    case "dialogResponse": {
      if (
        typeof value.dialogId !== "string" ||
        typeof value.accept !== "boolean"
      ) {
        throw new Refusal("bad_request", "Invalid dialogResponse event");
      }
      return {
        kind: "dialogResponse",
        dialogId: value.dialogId,
        accept: value.accept,
        ...(typeof value.promptText === "string"
          ? { promptText: value.promptText }
          : {}),
      };
    }
    case "selectPopupResponse": {
      if (typeof value.popupId !== "string") {
        throw new Refusal("bad_request", "Invalid selectPopupResponse event");
      }
      if (value.selectedIndices === null) {
        return {
          kind: "selectPopupResponse",
          popupId: value.popupId,
          selectedIndices: null,
        };
      }
      if (
        !Array.isArray(value.selectedIndices) ||
        !value.selectedIndices.every(
          (item) => typeof item === "number" && Number.isInteger(item),
        )
      ) {
        throw new Refusal(
          "bad_request",
          "selectPopupResponse.selectedIndices must be integer array or null",
        );
      }
      return {
        kind: "selectPopupResponse",
        popupId: value.popupId,
        selectedIndices: value.selectedIndices,
      };
    }
    default:
      throw new Refusal("bad_request", "Invalid browser input event");
  }
}

function parseControlAction(value: unknown): BrowserControlAction {
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "action must be an object");
  }
  switch (value.kind) {
    case "takeover":
      return { kind: "takeover" };
    case "release":
      return { kind: "release" };
    case "secretTaint":
      if (typeof value.enabled !== "boolean") {
        throw new Refusal("bad_request", "secretTaint.enabled must be boolean");
      }
      return { kind: "secretTaint", enabled: value.enabled };
    default:
      throw new Refusal("bad_request", "Invalid browser control action");
  }
}

function parseCapabilities(value: unknown): BrowserNodeCapabilities {
  if (!isRecord(value)) {
    throw new Refusal("bad_request", "capabilities must be an object");
  }
  if (
    typeof value.managed !== "boolean" ||
    typeof value.attach !== "boolean" ||
    typeof value.headless !== "boolean" ||
    typeof value.persistentProfiles !== "boolean" ||
    typeof value.maxTabs !== "number" ||
    !Number.isInteger(value.maxTabs) ||
    value.maxTabs < 1 ||
    typeof value.maxFrameBytes !== "number" ||
    !Number.isInteger(value.maxFrameBytes) ||
    value.maxFrameBytes < 16 ||
    value.maxFrameBytes > BROWSER_MAX_FRAME_BYTES
  ) {
    throw new Refusal("bad_request", "Invalid browser node capabilities");
  }
  return {
    managed: value.managed,
    attach: value.attach,
    headless: value.headless,
    persistentProfiles: value.persistentProfiles,
    maxTabs: value.maxTabs,
    maxFrameBytes: value.maxFrameBytes,
  };
}

function parseDiagnosticCode(value: unknown): BrowserDiagnosticCode | null {
  switch (value) {
    case "chromium_missing":
    case "attach_unreachable":
    case "attach_non_loopback":
    case "missing_cjk_fonts":
    case "sandbox_restricted":
    case "missing_shared_libs":
    case "unsupported_platform":
      return value;
    default:
      return null;
  }
}

function parseDiagnostics(value: unknown): BrowserDiagnostic[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Refusal("bad_request", "diagnostics must be an array");
  }
  const out: BrowserDiagnostic[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw new Refusal("bad_request", "Invalid diagnostic item");
    }
    const code = parseDiagnosticCode(item.code);
    if (
      code === null ||
      (item.severity !== "warning" && item.severity !== "error") ||
      typeof item.message !== "string"
    ) {
      throw new Refusal("bad_request", "Invalid diagnostic entry");
    }
    out.push({
      code,
      severity: item.severity,
      message: item.message,
    });
  }
  return out;
}

function parseBrowserErrorCode(value: unknown): BrowserErrorCode {
  switch (value) {
    case "unknown_browser":
    case "browser_unavailable":
    case "browser_policy_denied":
    case "browser_control_conflict":
    case "browser_limit_reached":
    case "browser_timeout":
    case "bad_request":
    case "runtime_error":
      return value;
    default:
      return "runtime_error";
  }
}

function parseProtocolError(value: unknown): BrowserProtocolError {
  if (!isRecord(value) || typeof value.message !== "string") {
    throw new Refusal("bad_request", "Invalid browser protocol error");
  }
  return {
    code: parseBrowserErrorCode(value.code),
    message: value.message,
    ...(isRecord(value.details) ? { details: value.details } : {}),
  };
}

function isCommandResult(value: unknown): value is BrowserHostCommandResult {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.kind) {
    case "probe":
    case "open":
    case "close":
    case "action":
    case "snapshot":
    case "screenshot":
    case "console":
    case "network":
    case "evaluate":
    case "wait":
    case "downloadChunk":
    case "streamAttach":
    case "streamDetach":
    case "streamAck":
      return true;
    default:
      return false;
  }
}

function isWorkspaceEvent(value: unknown): value is WorkspaceBrowserEvent {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.kind) {
    case "frame":
      return (
        typeof value.browserId === "string" &&
        typeof value.viewerId === "string" &&
        typeof value.seq === "number" &&
        typeof value.jpegBase64 === "string" &&
        typeof value.width === "number" &&
        typeof value.height === "number" &&
        typeof value.timestamp === "number"
      );
    case "state":
      return isRecord(value.state) && typeof value.state.browserId === "string";
    case "dialog":
      return (
        typeof value.browserId === "string" &&
        typeof value.dialogId === "string" &&
        typeof value.message === "string"
      );
    case "selectPopup":
      return (
        typeof value.browserId === "string" &&
        typeof value.popupId === "string" &&
        isRecord(value.bounds) &&
        Array.isArray(value.options)
      );
    case "download":
      return (
        typeof value.browserId === "string" &&
        typeof value.downloadId === "string" &&
        typeof value.filename === "string" &&
        typeof value.state === "string"
      );
    case "closed":
      return (
        typeof value.browserId === "string" && typeof value.reason === "string"
      );
    default:
      return false;
  }
}

function parseClientReply(
  args: Args<BrowserHostArgs["reply"]>,
): BrowserHostArgs["reply"] {
  const kind = args.string("kind");
  const nodeId = args.string("nodeId");
  if (kind === "result") {
    const commandId = args.string("commandId");
    const ok = args.optionalBoolean("ok");
    if (ok === true) {
      const result = args.raw("result");
      if (!isCommandResult(result)) {
        throw new Refusal("bad_request", "Invalid browserHost result payload");
      }
      return { kind: "result", nodeId, commandId, ok: true, result };
    }
    if (ok === false) {
      const error = parseProtocolError(args.raw("error"));
      return { kind: "result", nodeId, commandId, ok: false, error };
    }
    throw new Refusal(
      "bad_request",
      "browserHost.reply result requires ok boolean",
    );
  }
  if (kind === "event") {
    const event = args.raw("event");
    if (!isWorkspaceEvent(event)) {
      throw new Refusal("bad_request", "Invalid browserHost event payload");
    }
    return { kind: "event", nodeId, event };
  }
  throw new Refusal(
    "bad_request",
    'browserHost.reply kind must be "result" or "event"',
  );
}

/**
 * Register all 10 `taskWorkspace.browser*` ops and 3 `browserHost.*` ops onto `wire`,
 * advertising them in `hello.ops` for client capability gating (`host.can("taskWorkspace.browserOpen")`).
 */
export function registerBrowserOps(
  wire: Wire,
  browsers: TaskBrowsers,
): () => void {
  const offs = [
    browserOp(
      wire,
      "taskWorkspace",
      "browserNodes",
      async (args): Promise<TaskWorkspaceResults["browserNodes"]> => {
        const res = await browsers.nodes(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.optionalBoolean("refresh") === true,
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserList",
      async (args): Promise<TaskWorkspaceResults["browserList"]> => {
        const res = await browsers.list(
          readWorkspaceOwner(args),
          readDirectoryId(args),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserOpen",
      async (args): Promise<TaskWorkspaceResults["browserOpen"]> => {
        const url = args.optionalString("url");
        const node = args.optionalString("node");
        const mode = parseOptionalMode(args.raw("mode"));
        const attachPort = args.optionalInteger("attachPort");
        if (attachPort !== undefined && !isValidLoopbackPort(attachPort)) {
          throw new Refusal(
            "bad_request",
            `Invalid loopback attach port: ${String(attachPort)}`,
          );
        }
        const profile = parseProfileSpec(args.raw("profile"));
        const viewport = parseOptionalViewport(args.raw("viewport"));
        const res = await browsers.open(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          {
            ...(url !== undefined ? { url } : {}),
            ...(node !== undefined ? { node } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(attachPort !== undefined ? { attachPort } : {}),
            ...(profile !== undefined ? { profile } : {}),
            ...(viewport !== undefined ? { viewport } : {}),
          },
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserClose",
      async (args): Promise<TaskWorkspaceResults["browserClose"]> => {
        const res = await browsers.close(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          "user_closed",
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserAttach",
      async (args, context): Promise<TaskWorkspaceResults["browserAttach"]> => {
        const quality = args.optionalInteger("quality");
        if (quality !== undefined && (quality < 1 || quality > 100)) {
          throw new Refusal("bad_request", "quality must be between 1 and 100");
        }
        const res = await browsers.attach(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          {
            browserId: args.string("browserId"),
            viewerId: args.string("viewerId"),
            viewport: parseViewport(args.raw("viewport")),
            ...(quality !== undefined ? { quality } : {}),
            ...(context.socketId !== undefined
              ? { socketId: context.socketId }
              : {}),
          },
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserDetach",
      async (args): Promise<TaskWorkspaceResults["browserDetach"]> => {
        const res = await browsers.detach(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          args.string("viewerId"),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserFrameAck",
      async (args): Promise<TaskWorkspaceResults["browserFrameAck"]> => {
        const res = await browsers.frameAck(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          args.string("viewerId"),
          args.integer("seq"),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserNavigate",
      async (args): Promise<TaskWorkspaceResults["browserNavigate"]> => {
        const res = await browsers.navigate(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          parseNavigateAction(args.raw("action")),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserInput",
      async (args): Promise<TaskWorkspaceResults["browserInput"]> => {
        const res = await browsers.input(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          parseInputEvent(args.raw("event")),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "taskWorkspace",
      "browserControl",
      async (args): Promise<TaskWorkspaceResults["browserControl"]> => {
        const res = await browsers.control(
          readWorkspaceOwner(args),
          readDirectoryId(args),
          args.string("browserId"),
          parseControlAction(args.raw("action")),
        );
        return res;
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "browserHost",
      "register",
      (args, context): BrowserHostResults["register"] => {
        const nodeId = args.optionalString("nodeId");
        const rawModes = args.raw("supportedModes");
        if (!Array.isArray(rawModes) || rawModes.length === 0) {
          throw new Refusal(
            "bad_request",
            "supportedModes must be a non-empty array",
          );
        }
        const supportedModes = rawModes.map((item) => parseMode(item));
        const defaultMode = parseMode(args.raw("defaultMode"));
        if (!supportedModes.includes(defaultMode)) {
          throw new Refusal(
            "bad_request",
            "defaultMode must be listed in supportedModes",
          );
        }
        const browserVersion = args.optionalString("browserVersion");
        const diagnostics = parseDiagnostics(args.raw("diagnostics"));
        return browsers.registerClientHost(
          {
            ...(nodeId !== undefined ? { nodeId } : {}),
            label: args.string("label"),
            platform: args.string("platform"),
            arch: args.string("arch"),
            defaultMode,
            supportedModes,
            ...(browserVersion !== undefined ? { browserVersion } : {}),
            capabilities: parseCapabilities(args.raw("capabilities")),
            ...(diagnostics !== undefined ? { diagnostics } : {}),
          },
          context.socketId,
        );
      },
      { unordered: true },
    ),
    browserOp(
      wire,
      "browserHost",
      "unregister",
      (args, context): BrowserHostResults["unregister"] =>
        browsers.unregisterClientHost(args.string("nodeId"), context.socketId),
      { unordered: true },
    ),
    browserOp(
      wire,
      "browserHost",
      "reply",
      (args, context): BrowserHostResults["reply"] =>
        browsers.handleClientHostReply(
          parseClientReply(args),
          context.socketId,
        ),
      { unordered: true },
    ),
  ];

  return (): void => {
    for (const off of offs) {
      off();
    }
  };
}
