/**
 * Built-in `yuki-computer` MCP tool group served to Worker and ordinary conversation sessions on
 * the Mac the host runs on. The gate each call goes through is `computer/index.ts`'s; this file
 * is the tools' faces: their names, what the model is told of them, and the shape of what comes
 * back.
 *
 * Security invariants:
 * - Each handler re-checks, at call time, that the session is still one that may use these tools
 *   (`isLeader`, `owner`, `local`), before anything reaches the gate: the server was made when
 *   the session opened, and what a session is can change under it.
 * - `clientId` is the host's, from the session. No tool takes one from the model, and a call that
 *   carries one is refused.
 * - Arguments are validated once, here, at the entry; what the gate and the helper get is what
 *   that left.
 * - What the helper refused is passed on as it came, code and all, with a sentence for the model:
 *   a call that did not go through is never shown as one that did.
 */
import {
  type HostTool,
  type HostToolContent,
  type HostToolResult,
  serveMcpTools,
  type ServedMcpTools,
} from "@botiverse/oar/mcp";
import { YUKI_COMPUTER_MCP_NAME } from "@yuki/runtimes";
import {
  adviceFor,
  type ComputerSession,
  type ComputerUse,
  refusalOf,
  type RunSpec,
} from "../computer";
import { signerOf } from "../computer/approvals";
import { blockedCombo, normalizeCombo } from "../computer/blocked";
import {
  type ActionResult,
  type AppInfo,
  type HelperTarget,
  type LaunchResult,
  parseActionResult,
  parseApps,
  parseLaunch,
  parseState,
  type StateResult,
} from "../computer/protocol";
import type { Owner } from "../tasks/task-workspace";
import { Refusal } from "@yuki/host-core/wire";

export { YUKI_COMPUTER_MCP_NAME as COMPUTER_MCP_SERVER } from "@yuki/runtimes";
export { COMPUTER_TOOL_NAMES as COMPUTER_MCP_TOOL_NAMES } from "../computer";

export const COMPUTER_MCP_INSTRUCTIONS = [
  "Built-in computer use tools (`yuki-computer`): operate the apps of the Mac Yuki runs on, in the background, without bringing any app to the front.",
  "Call computer_state first, and act only with the element ids ([eN]) from its latest answer: computer_click, computer_type, computer_set and computer_scroll take `ref`; computer_key takes a chord such as cmd+s.",
  "Never try to bring the target to the front, activate it, or switch to it. There is no way to do that here, and none is wanted.",
  "When a result says not_delivered or unknown, or a call was refused: tell the user what did not go through, and do not work around it.",
  "A state that cannot be read (other_space, window_minimized, window_not_found) is final for that call: do not retry, tell the user.",
  "Never type into or set a password or secure field. System Settings, the keychain, password managers and the lock screen are never targets: they are refused.",
  "With status awaiting_approval the user was asked to allow the app: tell them and end your turn. Their answer starts your next one; do not call again until then.",
  "Each action brings back the changed elements of the window after it, and a screenshot unless you ask for none. Read them before the next action.",
].join("\n\n");

export interface ComputerMcpToolDeps {
  readonly computer: ComputerUse;
  readonly session: ComputerSession;
  /** Resolve the workspace owner (`taskId` or `{ conversationId }`) for this session; throws when there is none. */
  readonly owner: () => Owner;
  /** Live Leader guard: returning `true` refuses every call at once. */
  readonly isLeader: () => boolean;
  /** Whether the session's agent is on this machine, asked again at each call. */
  readonly local: () => boolean;
}

/** A tool's answer with content blocks. */
type ToolAnswer = Exclude<HostToolResult, string>;

const TARGET_PROPERTIES = {
  bundleId: {
    type: "string",
    description: "The app's bundle id, as computer_apps lists it.",
  },
  pid: {
    type: "integer",
    description: "The app's process id, as computer_apps lists it.",
  },
  windowId: {
    type: "integer",
    description:
      "One window of the app, as computer_apps lists it; else its main window.",
  },
} as const;

const REF_PROPERTY = {
  type: "string",
  description: "The element id ([eN]) from the latest computer_state.",
};

const AFTER_PROPERTY = {
  type: "boolean",
  description: "Bring back the window after the action (default true).",
};

const SCROLL_DIRECTIONS = ["up", "down", "left", "right"] as const;
type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];

/* ------------------------------------------------------------ the arguments */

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

/**
 * A text argument, which may be empty: writing an empty value with `replace` is how a field is
 * cleared, so `""` is a text and not a missing one.
 */
function requireText(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = input[key];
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
    throw new Refusal("bad_request", `${key} must be true or false`);
  }
  return value;
}

function optionalInteger(
  input: Readonly<Record<string, unknown>>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Refusal(
      "bad_request",
      `${key} must be an integer from ${String(min)} to ${String(max)}`,
    );
  }
  return value;
}

/** The app a call names: by bundle id or by pid, a window optional. Nothing else is a target. */
function targetOf(input: Readonly<Record<string, unknown>>): HelperTarget {
  const bundleId = input.bundleId;
  const pid = input.pid;
  const windowId = input.windowId;
  if (
    bundleId !== undefined &&
    (typeof bundleId !== "string" || bundleId.trim() === "")
  ) {
    throw new Refusal("bad_request", "bundleId must be a non-empty string");
  }
  if (
    pid !== undefined &&
    (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
  ) {
    throw new Refusal("bad_request", "pid must be a positive integer");
  }
  if (
    windowId !== undefined &&
    (typeof windowId !== "number" ||
      !Number.isInteger(windowId) ||
      windowId <= 0)
  ) {
    throw new Refusal("bad_request", "windowId must be a positive integer");
  }
  if (bundleId === undefined && pid === undefined) {
    throw new Refusal("bad_request", "name the app by bundleId or by pid");
  }
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(pid === undefined ? {} : { pid }),
    ...(windowId === undefined ? {} : { windowId }),
  };
}

function comboOf(input: Readonly<Record<string, unknown>>): string {
  const combo = requireString(input, "combo");
  const normalized = normalizeCombo(combo);
  if (normalized === undefined) {
    throw new Refusal(
      "bad_request",
      "combo is a chord such as cmd+s or ctrl+shift+t",
    );
  }
  if (blockedCombo(normalized)) {
    throw new Refusal("key_blocked", adviceFor("key_blocked"));
  }
  return combo;
}

function directionOf(
  input: Readonly<Record<string, unknown>>,
): ScrollDirection {
  const direction = input.direction ?? "down";
  const found = SCROLL_DIRECTIONS.find((one) => one === direction);
  if (found === undefined) {
    throw new Refusal("bad_request", "direction is up, down, left or right");
  }
  return found;
}

function valueOf(
  input: Readonly<Record<string, unknown>>,
): string | number | boolean {
  const value = input.value;
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    throw new Refusal(
      "bad_request",
      "value is a string, a number, or true or false",
    );
  }
  return value;
}

/** Whether the call asks for the window after the action; the default is to bring it. */
const wantsAfter = (input: Readonly<Record<string, unknown>>): boolean =>
  optionalBoolean(input, "screenshot") !== false;

/* ---------------------------------------------------------------- the shapes */

function schema(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  };
}

function textBlock(payload: unknown): HostToolContent {
  return { type: "text", text: JSON.stringify(payload) };
}

function imageBlock(state: StateResult): HostToolContent | undefined {
  const shot = state.screenshot;
  return shot === null
    ? undefined
    : { type: "image", data: shot.data, mimeType: shot.mime };
}

/** What a window reads as, without the picture, which goes beside it as its own block. */
function stateText(state: StateResult): Record<string, unknown> {
  const { screenshot, ...rest } = state;
  return {
    ...rest,
    screenshot:
      screenshot === null
        ? null
        : {
            mime: screenshot.mime,
            width: screenshot.width,
            height: screenshot.height,
          },
  };
}

function answer(
  blocks: readonly HostToolContent[],
  isError?: boolean,
): ToolAnswer {
  return { content: blocks, ...(isError === undefined ? {} : { isError }) };
}

function refused(refusal: {
  readonly code: string;
  readonly message: string;
  readonly advice: string;
  readonly hint?: string | undefined;
}): ToolAnswer {
  return answer(
    [
      textBlock({
        status: "refused",
        error: refusal.code,
        message: refusal.message,
        advice: refusal.advice,
        ...(refusal.hint === undefined ? {} : { hint: refusal.hint }),
      }),
    ],
    true,
  );
}

function awaiting(view: {
  computerUse?:
    | { appName: string; bundleId: string; signer?: string | undefined }
    | undefined;
}): ToolAnswer {
  const ask = view.computerUse;
  return answer([
    textBlock({
      status: "awaiting_approval",
      app:
        ask === undefined
          ? null
          : {
              appName: ask.appName,
              bundleId: ask.bundleId,
              ...(ask.signer === undefined ? {} : { signer: ask.signer }),
            },
      advice: adviceFor("awaiting_approval"),
    }),
  ]);
}

/** What the helper's answer says of an action: it went through, it did not, or it cannot be told. */
function outcomeOf(
  method: string,
  result: ActionResult,
): "done" | "not_delivered" | "unknown" {
  const state = result.verification?.state;
  if (method === "click" || method === "scroll") {
    return state === "verified" ? "done" : "unknown";
  }
  if (method === "type" || method === "set") {
    if (state === "landed") {
      return "done";
    }
    return state === "failed" ? "not_delivered" : "unknown";
  }
  if (method === "key") {
    if (result.delivery === "menu_ax_press") {
      return "done";
    }
    return result.delivery === "suppressed" ? "not_delivered" : "unknown";
  }
  return method === "launch" ? "done" : "unknown";
}

/**
 * What the model is told of a launch that went through. An app allowed with "always allow"
 * before it was running is on the allow list by bundle id alone, for its signer cannot be read
 * until it runs; once it does, the first call in it asks once more to bind that signer. A model
 * that is not told so takes the question for an allowance that did not take, and asks again or
 * launches again. Only an app with a team signer can be asked for: an unsigned or ad-hoc one
 * matches its allowance as it is.
 */
function launchAdvice(launch: LaunchResult): string {
  const read = "Call computer_state on the app before acting in it.";
  if (signerOf(launch.signer) === null) {
    return read;
  }
  return `${read} If the user chose always allow for this app before it was running, that allowance was recorded without its signer, which could not be read until the app ran: the first call in it may ask them once more, to bind the signer. That is expected and the allowance did take: tell them and end your turn, and do not launch the app again.`;
}

/* ---------------------------------------------------------------- the tools */

/** Build the `yuki-computer` HostTool definitions bound to one session. */
export function computerMcpTools(deps: ComputerMcpToolDeps): HostTool[] {
  const assertPermitted = (): void => {
    if (deps.isLeader()) {
      throw new Refusal(
        "computer_policy_denied",
        "Built-in yuki-computer tools are disabled for Leader sessions.",
      );
    }
    if (!deps.local()) {
      throw new Refusal("not_local_session", adviceFor("not_local_session"));
    }
    deps.owner();
  };

  const wrap =
    (
      fn: (input: Readonly<Record<string, unknown>>) => Promise<HostToolResult>,
    ): HostTool["handler"] =>
    async (input): Promise<HostToolResult> => {
      try {
        assertPermitted();
        if (input.clientId !== undefined) {
          throw new Refusal(
            "bad_request",
            "clientId is the host's own and is never taken from a call",
          );
        }
        return await fn(input);
      } catch (error: unknown) {
        return refused(refusalOf(error));
      }
    };

  /** One call through the gate, with the refusals and the question put to the user as results. */
  const run = async <T>(
    spec: RunSpec<T>,
    done: (
      value: T,
      replayed: boolean,
    ) => HostToolResult | Promise<HostToolResult>,
  ): Promise<HostToolResult> => {
    const result = await deps.session.run(spec);
    if (result.kind === "refused") {
      return refused(result);
    }
    if (result.kind === "awaiting_approval") {
      return awaiting(result.view);
    }
    return done(result.value, result.replayed);
  };

  /** The window after an action: its changed elements and a picture, or why there is none. */
  const after = async (
    target: HelperTarget,
  ): Promise<{
    after: Record<string, unknown>;
    image: HostToolContent | undefined;
  }> => {
    const read = await deps.session.after(target, deps.computer.screenshots());
    if ("code" in read) {
      return {
        after: { error: read.code, advice: read.advice },
        image: undefined,
      };
    }
    return { after: stateText(read.state), image: imageBlock(read.state) };
  };

  /** One action on a resolved target, and the window after it when asked for. */
  const action = async (
    method: "click" | "type" | "key" | "scroll" | "set",
    input: Readonly<Record<string, unknown>>,
    target: HelperTarget,
    args: Readonly<Record<string, unknown>>,
    params: Record<string, unknown>,
  ): Promise<HostToolResult> => {
    const result = await deps.session.run({
      tool: `computer_${method}`,
      target,
      action: true,
      args,
      send: (ctx) => {
        if (ctx.actionId === null || ctx.expect === null) {
          throw new Error(
            "an action goes with its id and the target it was resolved to",
          );
        }
        return {
          method,
          params: {
            clientId: ctx.clientId,
            actionId: ctx.actionId,
            expect: ctx.expect,
            ...params,
          },
        };
      },
      parse: parseActionResult,
    });
    if (result.kind === "refused") {
      return refused(result);
    }
    if (result.kind === "awaiting_approval") {
      return awaiting(result.view);
    }
    const said = {
      status: outcomeOf(method, result.value),
      result: result.value,
      replayed: result.replayed,
    };
    if (!wantsAfter(input)) {
      return answer([textBlock(said)]);
    }
    const { after: state, image } = await after(target);
    return answer([
      textBlock({ ...said, after: state }),
      ...(image === undefined ? [] : [image]),
    ]);
  };

  const tools: HostTool[] = [
    {
      name: "computer_apps",
      description:
        "List the apps running on this Mac and their windows. Read-only.",
      inputSchema: schema({}),
      annotations: { readOnlyHint: true },
      handler: wrap(async () => {
        const result = await run(
          {
            tool: "computer_apps",
            action: false,
            args: {},
            send: ({ clientId }) => ({
              method: "apps",
              params: { clientId },
            }),
            parse: parseApps,
          },
          (apps: AppInfo[]) => answer([textBlock({ apps })]),
        );
        return result;
      }),
    },
    {
      name: "computer_state",
      description:
        "Read one window: its elements with their ids ([eN]) and a screenshot. Starts nothing and restores nothing.",
      inputSchema: schema({
        ...TARGET_PROPERTIES,
        depth: {
          type: "integer",
          description: "How deep to read, 1 to 20 (default 6).",
        },
        interactiveOnly: {
          type: "boolean",
          description: "Only elements that can be acted on (default true).",
        },
        screenshot: {
          type: "boolean",
          description: "Bring a screenshot (default true).",
        },
        maxWidth: {
          type: "integer",
          description: "Screenshot width in pixels, 1 to 2000 (default 1280).",
        },
        full: {
          type: "boolean",
          description:
            "The whole tree, not only what changed since this session's last read.",
        },
      }),
      annotations: { readOnlyHint: true },
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const depth = optionalInteger(input, "depth", 1, 20);
        const interactiveOnly = optionalBoolean(input, "interactiveOnly");
        const screenshot =
          optionalBoolean(input, "screenshot") !== false &&
          deps.computer.screenshots();
        const maxWidth = optionalInteger(input, "maxWidth", 1, 2000);
        const full = optionalBoolean(input, "full");
        const result = await run(
          {
            tool: "computer_state",
            target,
            action: false,
            args: {
              target,
              depth: depth ?? null,
              interactiveOnly: interactiveOnly ?? null,
              screenshot,
              maxWidth: maxWidth ?? null,
              full: full ?? null,
            },
            send: ({ clientId }) => ({
              method: "state",
              params: {
                clientId,
                target,
                ...(depth === undefined ? {} : { depth }),
                ...(interactiveOnly === undefined ? {} : { interactiveOnly }),
                screenshot,
                ...(maxWidth === undefined ? {} : { maxWidth }),
                ...(full === undefined ? {} : { full }),
              },
            }),
            parse: parseState,
          },
          (state: StateResult) => {
            const image = imageBlock(state);
            return answer([
              textBlock(stateText(state)),
              ...(image === undefined ? [] : [image]),
            ]);
          },
        );
        return result;
      }),
    },
    {
      name: "computer_launch",
      description:
        "Start an installed app by its bundle id, in the background. Does not bring it to the front. An app the user allowed with always allow before it was running is allowed by its bundle id alone, for its signer cannot be read until it runs: the first call in it after it starts may ask the user once more, to bind the signer.",
      inputSchema: schema({ bundleId: TARGET_PROPERTIES.bundleId }, [
        "bundleId",
      ]),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const bundleId = target.bundleId;
        if (bundleId === undefined) {
          throw new Refusal("bad_request", "launch takes a bundleId");
        }
        const result = await run(
          {
            tool: "computer_launch",
            target,
            byBundleOnly: true,
            action: true,
            args: { bundleId },
            send: ({ clientId, actionId }) => ({
              method: "launch",
              params: { clientId, actionId, bundleId },
            }),
            parse: parseLaunch,
          },
          (launch: LaunchResult, replayed) =>
            answer([
              textBlock({
                status: "done",
                launch,
                replayed,
                advice: launchAdvice(launch),
              }),
            ]),
        );
        return result;
      }),
    },
    {
      name: "computer_click",
      description:
        "Press one element by its id from the latest computer_state (a left click). Brings back the window after it.",
      inputSchema: schema(
        { ...TARGET_PROPERTIES, ref: REF_PROPERTY, screenshot: AFTER_PROPERTY },
        ["ref"],
      ),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const ref = requireString(input, "ref");
        if (input.button !== undefined && input.button !== "left") {
          throw new Refusal("bad_request", "only a left click is offered");
        }
        const result = await action(
          "click",
          input,
          target,
          { target, ref },
          { ref, button: "left" },
        );
        return result;
      }),
    },
    {
      name: "computer_type",
      description:
        "Write text into a text field by its id from the latest computer_state (its value is replaced; an empty text clears it). Brings back the window after it.",
      inputSchema: schema(
        {
          ...TARGET_PROPERTIES,
          ref: REF_PROPERTY,
          text: {
            type: "string",
            description: "What to write; an empty string clears the field.",
          },
          replace: {
            type: "boolean",
            description:
              "Replace the field's value (default true); false writes at its selection.",
          },
          screenshot: AFTER_PROPERTY,
        },
        ["ref", "text"],
      ),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const ref = requireString(input, "ref");
        const text = requireText(input, "text");
        const replace = optionalBoolean(input, "replace") !== false;
        const result = await action(
          "type",
          input,
          target,
          { target, ref, text, replace },
          { ref, text, replace },
        );
        return result;
      }),
    },
    {
      name: "computer_key",
      description:
        "Press a keyboard chord in the app by way of its own menus (cmd+s, ctrl+shift+t). A chord the app has no menu item for is suppressed, not sent. Brings back the window after it.",
      inputSchema: schema(
        {
          ...TARGET_PROPERTIES,
          combo: {
            type: "string",
            description:
              "The chord, xdotool style: cmd, ctrl, shift, opt, fn with +.",
          },
          screenshot: AFTER_PROPERTY,
        },
        ["combo"],
      ),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const combo = comboOf(input);
        const result = await action(
          "key",
          input,
          target,
          { target, combo },
          { combo },
        );
        return result;
      }),
    },
    {
      name: "computer_scroll",
      description:
        "Scroll one element by its id from the latest computer_state, by pages. Brings back the window after it.",
      inputSchema: schema(
        {
          ...TARGET_PROPERTIES,
          ref: REF_PROPERTY,
          direction: {
            type: "string",
            enum: [...SCROLL_DIRECTIONS],
            description: "Which way (default down).",
          },
          pages: {
            type: "integer",
            description:
              "How many pages, 1 to 20 (default 1). A slow app may stop early; the reply then says how many it turned.",
          },
          screenshot: AFTER_PROPERTY,
        },
        ["ref"],
      ),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const ref = requireString(input, "ref");
        const direction = directionOf(input);
        const pages = optionalInteger(input, "pages", 1, 20);
        const result = await action(
          "scroll",
          input,
          target,
          { target, ref, direction, pages: pages ?? null },
          { ref, direction, ...(pages === undefined ? {} : { pages }) },
        );
        return result;
      }),
    },
    {
      name: "computer_set",
      description:
        "Set an element's value directly by its id from the latest computer_state (a checkbox, a slider, a popup). Brings back the window after it.",
      inputSchema: schema(
        {
          ...TARGET_PROPERTIES,
          ref: REF_PROPERTY,
          value: {
            description:
              "The value to set: a string, a number, or true or false.",
          },
          screenshot: AFTER_PROPERTY,
        },
        ["ref", "value"],
      ),
      handler: wrap(async (input) => {
        const target = targetOf(input);
        const ref = requireString(input, "ref");
        const value = valueOf(input);
        const result = await action(
          "set",
          input,
          target,
          { target, ref, value },
          { ref, value },
        );
        return result;
      }),
    },
  ];
  const offered = new Set<string>(deps.computer.toolNames());
  return tools.filter((tool) => offered.has(tool.name));
}

/**
 * Serve the built-in `yuki-computer` MCP server for one session that may use it: the tools the
 * helper's handshake says it can do, and nothing when that is none.
 */
export async function serveComputerMcpTools(
  deps: ComputerMcpToolDeps,
): Promise<ServedMcpTools | undefined> {
  if (deps.isLeader() || !deps.local()) {
    return undefined;
  }
  const tools = computerMcpTools(deps);
  if (tools.length === 0) {
    return undefined;
  }
  const served = await serveMcpTools({
    name: YUKI_COMPUTER_MCP_NAME,
    tools,
    instructions: COMPUTER_MCP_INSTRUCTIONS,
  });
  return served;
}
