/**
 * Built-in `yuki-browser` MCP tool group served to Worker and ordinary conversation sessions.
 *
 * Security invariants:
 * - Strictly forbidden on Leader sessions (double-guarded: `serveBrowserMcpTools` refuses to
 *   start when `isLeader()` is true, and every tool handler re-checks `isLeader()` at call time).
 * - Every call resolves the session's bound workspace `Owner` (`taskId` or `{ conversationId }`)
 *   through `TaskBrowsers` -> `TaskWorkspace.where(...)`; no client/model-supplied workspace
 *   paths or cross-workspace `browserId`s are ever trusted.
 * - `browser_upload` passes the host-resolved workspace binding root into `@yuki/browser-engine`
 *   for fail-closed `realpath` containment.
 */
import {
  serveMcpTools,
  type HostTool,
  type HostToolResult,
  type ServedMcpTools,
} from "@botiverse/oar/mcp";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_MAX_EVALUATE_CHARS,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  fitsBrowserViewport,
  isValidBrowserProfileName,
  isValidLoopbackPort,
  type BrowserBackendMode,
  type BrowserCommand,
  type BrowserConsoleLevel,
  type BrowserInputModifiers,
  type BrowserMouseButton,
  type BrowserProfileSpec,
  type BrowserViewport,
} from "@yuki/client-contracts";
import { YUKI_BROWSER_MCP_NAME } from "@yuki/runtimes";
import { toBrowserRefusal, type TaskBrowsers } from "../tasks/browser";
import type { Owner } from "../tasks/task-workspace";
import { Refusal } from "../wire";

export const BROWSER_MCP_SERVER = YUKI_BROWSER_MCP_NAME;

export const BROWSER_MCP_TOOL_NAMES = [
  "browser_nodes",
  "browser_open",
  "browser_tabs",
  "browser_close",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_snapshot",
  "browser_screenshot",
  "browser_console",
  "browser_network",
  "browser_click",
  "browser_fill",
  "browser_type",
  "browser_press",
  "browser_select",
  "browser_scroll",
  "browser_upload",
  "browser_wait",
  "browser_evaluate",
] as const;

export const BROWSER_MCP_INSTRUCTIONS = [
  "Built-in workspace browser tools (`yuki-browser`). Tabs belong to this workspace and survive client disconnects.",
  "Typical workflow: call browser_open (or browser_tabs to inspect existing tabs), then browser_snapshot (interactive: true for concise @eN refs), then interact via browser_click / browser_fill / browser_type / browser_select / browser_press / browser_scroll / browser_upload.",
  "Every navigation and interaction returns structured `state` and `effects` (`urlChanged`, `url`, `title`, `newConsoleErrors`, `loadError`, `dialogsHandled`, `openedTabIds`) so you rarely need a redundant follow-up read.",
  "Respect human-in-the-loop control: if a tab is under human takeover (`browser_control_conflict`) or secretTaint privacy protection (`browser_policy_denied`), stop mutating it and wait for the user to release control.",
  "Use browser_nodes to discover cross-machine nodes (e.g. an online SSH Mac or desktop client node) when a site requires a different machine's network or login state.",
].join("\n\n");

export interface BrowserMcpToolDeps {
  readonly browsers: TaskBrowsers;
  /** Resolve the current workspace owner (`taskId` or `{ conversationId }`) for this session. */
  readonly owner: () => Owner;
  /** Optional directory id within the workspace binding. */
  readonly directoryId?: () => string | undefined;
  /** Display label of the calling agent (shown during `control: "agent"`). */
  readonly agentLabel?: () => string | undefined;
  /** Live Leader guard: returning `true` immediately refuses every browser tool call. */
  readonly isLeader: () => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonText(payload: unknown): HostToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function errorResult(error: unknown): HostToolResult {
  const refusal = toBrowserRefusal(error);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: refusal.problem.code,
          message: refusal.message,
        }),
      },
    ],
    isError: true,
  };
}

function schema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  };
}

function requireString(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Refusal("bad_request", `${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Refusal("bad_request", `${key} must be a string`);
  }
  return value;
}

function optionalBoolean(
  input: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Refusal("bad_request", `${key} must be a boolean`);
  }
  return value;
}

function optionalNumber(
  input: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Refusal("bad_request", `${key} must be a finite number`);
  }
  return value;
}

function requireStringArray(
  input: Readonly<Record<string, unknown>>,
  key: string,
): readonly string[] {
  const value = input[key];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Refusal(
      "bad_request",
      `${key} must be a non-empty array of strings`,
    );
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Refusal(
        "bad_request",
        `${key} must be a non-empty array of strings`,
      );
    }
    out.push(item);
  }
  return out;
}

function parseProfileArg(raw: unknown): BrowserProfileSpec | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "string") {
    if (raw === "incognito") {
      return { kind: "incognito" };
    }
    if (raw === "" || raw === BROWSER_DEFAULT_PROFILE) {
      return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
    }
    if (!isValidBrowserProfileName(raw)) {
      throw new Refusal(
        "bad_request",
        `Invalid browser profile name "${raw}" (must be 1-64 ASCII alphanumeric/dash/underscore chars)`,
      );
    }
    return { kind: "named", name: raw };
  }
  if (isRecord(raw)) {
    if (raw.kind === "incognito") {
      return { kind: "incognito" };
    }
    if (raw.kind === "named") {
      if (raw.name === undefined) {
        return { kind: "named", name: BROWSER_DEFAULT_PROFILE };
      }
      if (
        typeof raw.name !== "string" ||
        !isValidBrowserProfileName(raw.name)
      ) {
        throw new Refusal("bad_request", "Invalid browser profile name");
      }
      return { kind: "named", name: raw.name };
    }
  }
  throw new Refusal(
    "bad_request",
    'profile must be "default", "incognito", a profile token, or { kind, name? }',
  );
}

function parseViewportArg(raw: unknown): BrowserViewport | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (
    !isRecord(raw) ||
    typeof raw.width !== "number" ||
    typeof raw.height !== "number" ||
    typeof raw.dpr !== "number"
  ) {
    throw new Refusal("bad_request", "viewport must be { width, height, dpr }");
  }
  const viewport: BrowserViewport = {
    width: raw.width,
    height: raw.height,
    dpr: raw.dpr,
  };
  if (!fitsBrowserViewport(viewport)) {
    throw new Refusal("bad_request", "viewport is outside allowed bounds");
  }
  return viewport;
}

function parseModeArg(raw: unknown): BrowserBackendMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "managed" || raw === "attach") {
    return raw;
  }
  throw new Refusal("bad_request", 'mode must be "managed" or "attach"');
}

function parseModifiersArg(raw: unknown): BrowserInputModifiers | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Refusal("bad_request", "modifiers must be an object");
  }
  return {
    ...(typeof raw.alt === "boolean" ? { alt: raw.alt } : {}),
    ...(typeof raw.ctrl === "boolean" ? { ctrl: raw.ctrl } : {}),
    ...(typeof raw.meta === "boolean" ? { meta: raw.meta } : {}),
    ...(typeof raw.shift === "boolean" ? { shift: raw.shift } : {}),
  };
}

function parseConsoleLevelArg(raw: unknown): BrowserConsoleLevel | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Refusal(
      "bad_request",
      'level must be "log", "info", "warn", "error", or "debug"',
    );
  }
  switch (raw) {
    case "log":
    case "info":
    case "warn":
    case "error":
    case "debug":
      return raw;
    default:
      throw new Refusal(
        "bad_request",
        'level must be "log", "info", "warn", "error", or "debug"',
      );
  }
}

function parseMouseButtonArg(raw: unknown): BrowserMouseButton | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Refusal(
      "bad_request",
      'button must be "left", "middle", or "right"',
    );
  }
  switch (raw) {
    case "left":
    case "middle":
    case "right":
      return raw;
    default:
      throw new Refusal(
        "bad_request",
        'button must be "left", "middle", or "right"',
      );
  }
}

/** Build the `yuki-browser` HostTool definitions bound to one non-Leader session. */
export function browserMcpTools(deps: BrowserMcpToolDeps): HostTool[] {
  const assertPermitted = (): void => {
    if (deps.isLeader()) {
      throw new Refusal(
        "browser_policy_denied",
        "Built-in yuki-browser tools are disabled for Leader sessions.",
      );
    }
  };

  const wrap =
    (
      fn: (input: Readonly<Record<string, unknown>>) => Promise<HostToolResult>,
    ): HostTool["handler"] =>
    async (input): Promise<HostToolResult> => {
      try {
        assertPermitted();
        return await fn(input);
      } catch (error) {
        return errorResult(error);
      }
    };

  const runCommand = async (
    browserId: string,
    command: BrowserCommand,
  ): Promise<HostToolResult> => {
    const label = deps.agentLabel?.();
    const res = await deps.browsers.executeCommand(
      deps.owner(),
      deps.directoryId?.(),
      browserId,
      command,
      {
        actor: "agent",
        ...(label !== undefined ? { agentLabel: label } : {}),
      },
    );
    if (res.kind === "screenshot") {
      return {
        content: [
          {
            type: "image",
            data: res.dataBase64,
            mimeType: res.mime,
          },
          {
            type: "text",
            text: JSON.stringify({
              mime: res.mime,
              width: res.width,
              height: res.height,
            }),
          },
        ],
      };
    }
    return jsonText(res);
  };

  return [
    {
      name: "browser_nodes",
      description:
        "List available browser execution nodes for this workspace (default workspace host/SSH node, online SSH nodes, and reverse-registered desktop client nodes).",
      inputSchema: schema({
        refresh: {
          type: "boolean",
          description:
            "Re-probe node readiness and diagnostics before returning.",
        },
      }),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const refresh = optionalBoolean(input, "refresh") === true;
        const res = await deps.browsers.nodes(
          deps.owner(),
          deps.directoryId?.(),
          refresh,
        );
        return jsonText(res);
      }),
    },
    {
      name: "browser_open",
      description:
        "Open a new browser tab bound to this workspace. Defaults to the workspace execution node and global persistent profile `default`.",
      inputSchema: schema({
        url: {
          type: "string",
          description: "Initial URL (`http://`, `https://`, or `about:blank`).",
        },
        node: {
          type: "string",
          description:
            'Target node selector: "workspace" (default), "client", or a nodeId from browser_nodes.',
        },
        mode: {
          type: "string",
          enum: ["managed", "attach"],
          description:
            "Backend mode: managed Chromium or loopback Chrome attach.",
        },
        attachPort: {
          type: "integer",
          description:
            "Loopback Chrome `--remote-debugging-port` port when mode is attach.",
        },
        profile: {
          description:
            'Profile: "default" (shared persistent), "incognito" (ephemeral), a named token, or { kind, name? }.',
        },
        viewport: {
          type: "object",
          properties: {
            width: { type: "integer" },
            height: { type: "integer" },
            dpr: { type: "number" },
          },
        },
      }),
      handler: wrap(async (input) => {
        const url = optionalString(input, "url");
        const node = optionalString(input, "node");
        const mode = parseModeArg(input.mode);
        const attachPort = optionalNumber(input, "attachPort");
        if (attachPort !== undefined && !isValidLoopbackPort(attachPort)) {
          throw new Refusal(
            "bad_request",
            `Invalid loopback attach port: ${String(attachPort)}`,
          );
        }
        const profile = parseProfileArg(input.profile);
        const viewport = parseViewportArg(input.viewport);
        const res = await deps.browsers.open(
          deps.owner(),
          deps.directoryId?.(),
          {
            ...(url !== undefined ? { url } : {}),
            ...(node !== undefined ? { node } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(attachPort !== undefined ? { attachPort } : {}),
            ...(profile !== undefined ? { profile } : {}),
            ...(viewport !== undefined ? { viewport } : {}),
          },
        );
        return jsonText(res);
      }),
    },
    {
      name: "browser_tabs",
      description: "List live browser tabs belonging to this workspace.",
      inputSchema: schema({}),
      annotations: { readOnlyHint: true },
      handler: wrap(async () => {
        const res = await deps.browsers.list(
          deps.owner(),
          deps.directoryId?.(),
        );
        return jsonText(res);
      }),
    },
    {
      name: "browser_close",
      description: "Close one browser tab belonging to this workspace.",
      inputSchema: schema(
        {
          browserId: { type: "string", description: "Tab id to close." },
        },
        ["browserId"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const res = await deps.browsers.close(
          deps.owner(),
          deps.directoryId?.(),
          browserId,
          "agent_closed",
        );
        return jsonText(res);
      }),
    },
    {
      name: "browser_navigate",
      description:
        "Navigate a tab to an http(s) or about:blank URL and return updated state and result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          url: { type: "string" },
          timeoutMs: { type: "integer" },
        },
        ["browserId", "url"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const url = requireString(input, "url");
        const timeoutMs = optionalNumber(input, "timeoutMs");
        const res = await runCommand(browserId, {
          kind: "navigate",
          url,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_back",
      description:
        "Navigate one step back in tab history and return state and result.effects.",
      inputSchema: schema({ browserId: { type: "string" } }, ["browserId"]),
      handler: wrap(async (input) => {
        const res = await runCommand(requireString(input, "browserId"), {
          kind: "back",
        });
        return res;
      }),
    },
    {
      name: "browser_forward",
      description:
        "Navigate one step forward in tab history and return state and result.effects.",
      inputSchema: schema({ browserId: { type: "string" } }, ["browserId"]),
      handler: wrap(async (input) => {
        const res = await runCommand(requireString(input, "browserId"), {
          kind: "forward",
        });
        return res;
      }),
    },
    {
      name: "browser_reload",
      description:
        "Reload the current page and return state and result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ignoreCache: { type: "boolean" },
        },
        ["browserId"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ignoreCache = optionalBoolean(input, "ignoreCache");
        const res = await runCommand(browserId, {
          kind: "reload",
          ...(ignoreCache !== undefined ? { ignoreCache } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_snapshot",
      description:
        "Capture a compact YAML ARIA accessibility tree annotated with short `@eN` refs for subsequent interactions.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          interactive: {
            type: "boolean",
            description:
              "Only include interactive elements (buttons, links, inputs, etc.).",
          },
          delta: {
            type: "boolean",
            description:
              "Return only changes relative to the previous snapshot.",
          },
          selector: {
            type: "string",
            description: "Optional CSS selector scoping the snapshot subtree.",
          },
          maxChars: { type: "integer" },
          maxRefs: { type: "integer" },
        },
        ["browserId"],
      ),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const interactive = optionalBoolean(input, "interactive");
        const delta = optionalBoolean(input, "delta");
        const selector = optionalString(input, "selector");
        const maxChars = optionalNumber(input, "maxChars");
        const maxRefs = optionalNumber(input, "maxRefs");
        const res = await runCommand(browserId, {
          kind: "snapshot",
          ...(interactive !== undefined ? { interactive } : {}),
          ...(delta !== undefined ? { delta } : {}),
          ...(selector !== undefined ? { selector } : {}),
          ...(maxChars !== undefined ? { maxChars } : {}),
          ...(maxRefs !== undefined ? { maxRefs } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_screenshot",
      description:
        "Capture a PNG or JPEG screenshot of the viewport or full page.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          fullPage: { type: "boolean" },
          format: { type: "string", enum: ["png", "jpeg"] },
          quality: { type: "integer" },
        },
        ["browserId"],
      ),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const fullPage = optionalBoolean(input, "fullPage");
        const rawFormat = optionalString(input, "format");
        const format =
          rawFormat === "png" || rawFormat === "jpeg" ? rawFormat : undefined;
        if (rawFormat !== undefined && format === undefined) {
          throw new Refusal("bad_request", 'format must be "png" or "jpeg"');
        }
        const quality = optionalNumber(input, "quality");
        const res = await runCommand(browserId, {
          kind: "screenshot",
          ...(fullPage !== undefined ? { fullPage } : {}),
          ...(format !== undefined ? { format } : {}),
          ...(quality !== undefined ? { quality } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_console",
      description:
        "Read recent console log/error entries from the tab's ring buffer (blocked during secretTaint).",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          limit: { type: "integer" },
          level: {
            type: "string",
            enum: ["log", "info", "warn", "error", "debug"],
          },
        },
        ["browserId"],
      ),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const limit = optionalNumber(input, "limit");
        const level = parseConsoleLevelArg(input.level);
        const res = await runCommand(browserId, {
          kind: "console",
          ...(limit !== undefined ? { limit } : {}),
          ...(level !== undefined ? { level } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_network",
      description:
        "Read recent network requests from the tab's ring buffer with sensitive headers stripped (includeBody blocked during secretTaint).",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          limit: { type: "integer" },
          includeBody: { type: "boolean" },
        },
        ["browserId"],
      ),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const limit = optionalNumber(input, "limit");
        const includeBody = optionalBoolean(input, "includeBody");
        const res = await runCommand(browserId, {
          kind: "network",
          ...(limit !== undefined ? { limit } : {}),
          ...(includeBody !== undefined ? { includeBody } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_click",
      description:
        "Click an element by `@eN` ref (or CSS coordinates x, y) and return state and result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          button: { type: "string", enum: ["left", "middle", "right"] },
          clickCount: { type: "integer" },
        },
        ["browserId"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = optionalString(input, "ref");
        const x = optionalNumber(input, "x");
        const y = optionalNumber(input, "y");
        const button = parseMouseButtonArg(input.button);
        const clickCount = optionalNumber(input, "clickCount");
        const res = await runCommand(browserId, {
          kind: "click",
          ...(ref !== undefined ? { ref } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(button !== undefined ? { button } : {}),
          ...(clickCount !== undefined ? { clickCount } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_fill",
      description:
        "Set the value of an input/textarea/contentEditable referenced by `@eN` and dispatch input/change events, returning result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          value: { type: "string" },
        },
        ["browserId", "ref", "value"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = requireString(input, "ref");
        const value = input.value;
        if (typeof value !== "string") {
          throw new Refusal("bad_request", "value must be a string");
        }
        const res = await runCommand(browserId, { kind: "fill", ref, value });
        return res;
      }),
    },
    {
      name: "browser_type",
      description:
        "Type literal text into an optional `@eN` target (or currently focused element) with optional Enter submit, returning result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          text: { type: "string" },
          submit: { type: "boolean" },
        },
        ["browserId", "text"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = optionalString(input, "ref");
        const text = input.text;
        if (typeof text !== "string") {
          throw new Refusal("bad_request", "text must be a string");
        }
        const submit = optionalBoolean(input, "submit");
        const res = await runCommand(browserId, {
          kind: "type",
          ...(ref !== undefined ? { ref } : {}),
          text,
          ...(submit !== undefined ? { submit } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_press",
      description:
        "Press a keyboard key or chord (e.g. Enter, Escape, Control+A) and return result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          key: { type: "string" },
          modifiers: {
            type: "object",
            properties: {
              alt: { type: "boolean" },
              ctrl: { type: "boolean" },
              meta: { type: "boolean" },
              shift: { type: "boolean" },
            },
          },
        },
        ["browserId", "key"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const key = requireString(input, "key");
        const modifiers = parseModifiersArg(input.modifiers);
        const res = await runCommand(browserId, {
          kind: "press",
          key,
          ...(modifiers !== undefined ? { modifiers } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_select",
      description:
        "Select one or more option values/labels on a `<select>` element referenced by `@eN`, returning result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          values: { type: "array", items: { type: "string" } },
        },
        ["browserId", "ref", "values"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = requireString(input, "ref");
        const values = requireStringArray(input, "values");
        const res = await runCommand(browserId, {
          kind: "select",
          ref,
          values,
        });
        return res;
      }),
    },
    {
      name: "browser_scroll",
      description:
        "Scroll an element referenced by `@eN` into view and/or scroll the viewport by `(deltaX, deltaY)`, returning result.effects.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          deltaX: { type: "number" },
          deltaY: { type: "number" },
        },
        ["browserId"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = optionalString(input, "ref");
        const deltaX = optionalNumber(input, "deltaX");
        const deltaY = optionalNumber(input, "deltaY");
        const res = await runCommand(browserId, {
          kind: "scroll",
          ...(ref !== undefined ? { ref } : {}),
          ...(deltaX !== undefined ? { deltaX } : {}),
          ...(deltaY !== undefined ? { deltaY } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_upload",
      description:
        "Attach workspace files to a file `<input>` referenced by `@eN`. Paths are strictly checked via realpath containment against the workspace root.",
      inputSchema: schema(
        {
          browserId: { type: "string" },
          ref: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
        },
        ["browserId", "ref", "paths"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const ref = requireString(input, "ref");
        const paths = requireStringArray(input, "paths");
        const res = await runCommand(browserId, {
          kind: "upload",
          ref,
          paths,
        });
        return res;
      }),
    },
    {
      name: "browser_wait",
      description: `Wait for page text, URL substring, CSS selector, or network idle (timeout capped at ${String(BROWSER_MAX_WAIT_TIMEOUT_MS)}ms).`,
      inputSchema: schema(
        {
          browserId: { type: "string" },
          text: { type: "string" },
          url: { type: "string" },
          selector: { type: "string" },
          networkIdle: { type: "boolean" },
          timeoutMs: { type: "integer" },
        },
        ["browserId"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const text = optionalString(input, "text");
        const url = optionalString(input, "url");
        const selector = optionalString(input, "selector");
        const networkIdle = optionalBoolean(input, "networkIdle");
        const timeoutMs = optionalNumber(input, "timeoutMs");
        const res = await runCommand(browserId, {
          kind: "wait",
          ...(text !== undefined ? { text } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(selector !== undefined ? { selector } : {}),
          ...(networkIdle !== undefined ? { networkIdle } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return res;
      }),
    },
    {
      name: "browser_evaluate",
      description: `Evaluate a JavaScript expression (<= ${String(BROWSER_MAX_EVALUATE_CHARS)} chars) in the page context. Hard-rejected during secretTaint.`,
      inputSchema: schema(
        {
          browserId: { type: "string" },
          expression: { type: "string" },
        },
        ["browserId", "expression"],
      ),
      handler: wrap(async (input) => {
        const browserId = requireString(input, "browserId");
        const expression = requireString(input, "expression");
        const res = await runCommand(browserId, {
          kind: "evaluate",
          expression,
        });
        return res;
      }),
    },
  ];
}

/**
 * Serve the built-in `yuki-browser` MCP server for a non-Leader session.
 * Returns `undefined` immediately when `deps.isLeader()` is true.
 */
export async function serveBrowserMcpTools(
  deps: BrowserMcpToolDeps,
): Promise<ServedMcpTools | undefined> {
  if (deps.isLeader()) {
    return undefined;
  }
  const served = await serveMcpTools({
    name: BROWSER_MCP_SERVER,
    tools: browserMcpTools(deps),
    instructions: BROWSER_MCP_INSTRUCTIONS,
  });
  return served;
}
