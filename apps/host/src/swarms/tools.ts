/**
 * Authenticated `yuki` MCP tools for Swarm mode (`swarm_*`).
 *
 * Security invariant: caller identity (`conversationId`, `agentId`) comes
 * strictly from the host closure (`caller`). No tool accepts `conversationId`,
 * `pane`, `as`, or `sender` from the model, and every handler validates input
 * keys against its closed allowlist at runtime (since OAR passes raw JSON).
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { isList, isOneOf, isRecord } from "@yuki/json";
import { failure, schema } from "../tasks/tool-input";
import { SWARM_LIMITS, SWARM_WORKSPACE_STRATEGIES } from "./core";
import type { SwarmService } from "./service";
import {
  SwarmError,
  type SwarmActor,
  type SwarmAddInput,
  type SwarmChannelAction,
  type SwarmChannelInput,
  type SwarmPlanInput,
  type SwarmReadInput,
  type SwarmWaitInput,
  type SwarmWorkspaceStrategy,
} from "./types";

const CHANNEL_ACTIONS: readonly SwarmChannelAction[] = [
  "list",
  "create",
  "subscribe",
  "unsubscribe",
  "archive",
];

const ADD_ALLOWED_KEYS = new Set([
  "name",
  "brief",
  "n",
  "tasks",
  "runtime",
  "assignee",
  "model",
  "channels",
  "cwd",
  "workspace",
  "title",
]);
const POST_ALLOWED_KEYS = new Set(["text", "channel"]);
const READ_ALLOWED_KEYS = new Set(["since", "mentions"]);
const WAIT_ALLOWED_KEYS = new Set(["since", "all", "timeout"]);
const STATUS_ALLOWED_KEYS = new Set<string>();
const TITLE_ALLOWED_KEYS = new Set(["title"]);
const PLAN_ALLOWED_KEYS = new Set(["goal", "tasks", "threads"]);
const PLAN_GOAL_ALLOWED_KEYS = new Set(["title", "line"]);
const PLAN_THREAD_ALLOWED_KEYS = new Set(["id", "title", "goal", "tasks"]);
const CHANNEL_ALLOWED_KEYS = new Set(["action", "name", "members", "member"]);
const KILL_ALLOWED_KEYS = new Set(["name"]);
const MODEL_ALLOWED_KEYS = new Set(["name", "model"]);

/** Authenticated conversation identity bound by the host session closure. */
export interface SwarmToolCaller {
  readonly conversationId: string | (() => string | null);
  readonly agentId: string;
}

type ToolInput = Readonly<Record<string, unknown>>;

function assertAllowedKeys(
  input: ToolInput,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new SwarmError(
        400,
        "bad_input",
        `${toolName}: unexpected field "${key}"`,
      );
    }
  }
}

function requiredString(input: ToolInput, key: string): string {
  const value = input[key];
  if (typeof value !== "string") {
    throw new SwarmError(400, "bad_input", `${key} must be a string`);
  }
  return value;
}

function optionalString(input: ToolInput, key: string): string | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new SwarmError(400, "bad_input", `${key} must be a string`);
  }
  return value;
}

function optionalInteger(input: ToolInput, key: string): number | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new SwarmError(400, "bad_input", `${key} must be an integer`);
  }
  return value;
}

function optionalBoolean(input: ToolInput, key: string): boolean | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new SwarmError(400, "bad_input", `${key} must be a boolean`);
  }
  return value;
}

function optionalStringList(
  input: ToolInput,
  key: string,
): string[] | undefined {
  const value = input[key];
  if (value === undefined) {
    return undefined;
  }
  if (!isList(value)) {
    throw new SwarmError(
      400,
      "bad_input",
      `${key} must be an array of strings`,
    );
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new SwarmError(
        400,
        "bad_input",
        `${key} must be an array of strings`,
      );
    }
    out.push(entry);
  }
  return out;
}

function parsePlanInput(input: ToolInput): SwarmPlanInput {
  assertAllowedKeys(input, PLAN_ALLOWED_KEYS, "swarm_plan");

  let goal:
    | {
        readonly title?: string | undefined;
        readonly line?: string | undefined;
      }
    | undefined = undefined;
  if (input.goal !== undefined) {
    if (!isRecord(input.goal)) {
      throw new SwarmError(400, "bad_input", "goal must be an object");
    }
    assertAllowedKeys(input.goal, PLAN_GOAL_ALLOWED_KEYS, "swarm_plan.goal");
    const title = optionalString(input.goal, "title");
    const line = optionalString(input.goal, "line");
    goal = {
      ...(title !== undefined ? { title } : {}),
      ...(line !== undefined ? { line } : {}),
    };
  }

  let tasks: Record<string, string> | undefined = undefined;
  if (input.tasks !== undefined) {
    if (!isRecord(input.tasks)) {
      throw new SwarmError(
        400,
        "bad_input",
        "tasks must be an object mapping member names to strings",
      );
    }
    const parsedTasks: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.tasks)) {
      if (typeof v !== "string") {
        throw new SwarmError(
          400,
          "bad_input",
          `tasks["${k}"] must be a string`,
        );
      }
      parsedTasks[k] = v;
    }
    tasks = parsedTasks;
  }

  let threads:
    | {
        readonly id?: string | undefined;
        readonly title: string;
        readonly goal?: string | undefined;
        readonly tasks: readonly string[];
      }[]
    | undefined = undefined;
  if (input.threads !== undefined) {
    if (!isList(input.threads)) {
      throw new SwarmError(400, "bad_input", "threads must be an array");
    }
    const parsedThreads: {
      readonly id?: string | undefined;
      readonly title: string;
      readonly goal?: string | undefined;
      readonly tasks: readonly string[];
    }[] = [];
    for (const rawThread of input.threads) {
      if (!isRecord(rawThread)) {
        throw new SwarmError(
          400,
          "bad_input",
          "each thread entry must be an object",
        );
      }
      assertAllowedKeys(
        rawThread,
        PLAN_THREAD_ALLOWED_KEYS,
        "swarm_plan.threads[]",
      );
      const id = optionalString(rawThread, "id");
      const title = requiredString(rawThread, "title");
      const threadGoal = optionalString(rawThread, "goal");
      const threadTasks = optionalStringList(rawThread, "tasks");
      if (threadTasks === undefined) {
        throw new SwarmError(
          400,
          "bad_input",
          "each thread requires a tasks string array",
        );
      }
      parsedThreads.push({
        ...(id !== undefined ? { id } : {}),
        title,
        ...(threadGoal !== undefined ? { goal: threadGoal } : {}),
        tasks: threadTasks,
      });
    }
    threads = parsedThreads;
  }

  return {
    ...(goal !== undefined ? { goal } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
    ...(threads !== undefined ? { threads } : {}),
  };
}

function parseOptionalWorkspace(
  raw: string | undefined,
): SwarmWorkspaceStrategy | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isOneOf(raw, SWARM_WORKSPACE_STRATEGIES)) {
    throw new SwarmError(
      400,
      "bad_workspace",
      'workspace must be "inherit", "share", or "branch"',
    );
  }
  return raw;
}

function jsonResult(value: unknown): HostToolResult {
  return JSON.stringify(value, null, 2);
}

/** Construct all 10 authenticated `swarm_*` MCP tools bound to `caller`. */
export function swarmTools(
  service: SwarmService,
  caller: SwarmToolCaller,
): HostTool[] {
  const resolveActor = (): SwarmActor => {
    const conversationId =
      typeof caller.conversationId === "function"
        ? (caller.conversationId() ?? "")
        : caller.conversationId;
    if (conversationId === "") {
      throw new SwarmError(400, "no_pane", "missing conversation identity");
    }
    return {
      kind: "conversation",
      conversationId,
      agentId: caller.agentId,
    };
  };

  return [
    {
      name: "swarm_add",
      description:
        "Add a worker (or numbered group via `n` or `tasks`) to the swarm. The first call from an eligible chat creates the swarm and makes this chat the coordinator.",
      inputSchema: schema(
        {
          name: {
            type: "string",
            description:
              "Lowercase worker or group base name (1–24 chars: letters, digits, - and _, starting with a letter; must not end in -<number>).",
          },
          brief: {
            type: "string",
            description:
              "Self-contained public assignment posted on the board for the new member(s).",
          },
          n: {
            type: "integer",
            minimum: 1,
            maximum: 12,
            description:
              "Spawn a numbered group `<name>-1`..`<name>-<n>` sharing one brief.",
          },
          tasks: {
            type: "array",
            items: { type: "string" },
            description:
              "Per-worker slices spawning `<name>-1`..`<name>-<len(tasks)>`; takes precedence over `n`.",
          },
          runtime: {
            type: "string",
            description:
              "Optional runtime override (leave unset to match your own setup unless asked).",
          },
          assignee: {
            type: "string",
            description:
              "Optional existing custom agent name or ID on this machine.",
          },
          model: {
            type: "string",
            description:
              "Optional model override (leave unset unless the user asked).",
          },
          channels: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional open channels to subscribe the new member(s) to (`main` is always included).",
          },
          cwd: {
            type: "string",
            description: "Optional working directory override.",
          },
          workspace: {
            type: "string",
            enum: ["inherit", "share", "branch"],
            description:
              "Working copy strategy: `inherit` (default shared directory), `share` (git worktree), or `branch` (local clone).",
          },
          title: {
            type: "string",
            description: "Optional swarm title (up to 80 UTF-16 code units).",
          },
        },
        ["name", "brief"],
        true,
      ),
      handler: async (input) => {
        try {
          assertAllowedKeys(input, ADD_ALLOWED_KEYS, "swarm_add");
          const name = requiredString(input, "name");
          const brief = requiredString(input, "brief");
          const n = optionalInteger(input, "n");
          if (
            isList(input.tasks) &&
            input.tasks.length > SWARM_LIMITS.membersMax
          ) {
            throw new SwarmError(
              400,
              "too_many",
              "a swarm has at most 40 members",
            );
          }
          const tasks = optionalStringList(input, "tasks");
          const runtime = optionalString(input, "runtime");
          const assignee = optionalString(input, "assignee");
          const model = optionalString(input, "model");
          const channels = optionalStringList(input, "channels");
          const cwd = optionalString(input, "cwd");
          const workspace = parseOptionalWorkspace(
            optionalString(input, "workspace"),
          );
          const title = optionalString(input, "title");

          const addInput: SwarmAddInput = {
            name,
            brief,
            ...(n !== undefined ? { n } : {}),
            ...(tasks !== undefined ? { tasks } : {}),
            ...(runtime !== undefined ? { runtime } : {}),
            ...(assignee !== undefined ? { assignee } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(channels !== undefined ? { channels } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
            ...(workspace !== undefined ? { workspace } : {}),
            ...(title !== undefined ? { title } : {}),
          };
          const result = await service.add(resolveActor(), addInput);
          return jsonResult(result);
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_post",
      description:
        "Post a message to the swarm board. `@name`, `@group`, `@#channel`, `@all` wake recipients; `@you` flags an ask for the user; `#N` cites post N without waking anyone.",
      inputSchema: schema(
        {
          text: {
            type: "string",
            description:
              "Message body (capped at 16,000 UTF-16 code units). Prefix `[done]` to mark your piece (or the swarm, as coordinator without leading `@`) complete.",
          },
          channel: {
            type: "string",
            description:
              "Optional open channel name (defaults to `main`; posting in a channel does not wake subscribers unless `@#channel` appears in `text`).",
          },
        },
        ["text"],
        true,
      ),
      handler: (input) => {
        try {
          assertAllowedKeys(input, POST_ALLOWED_KEYS, "swarm_post");
          const text = requiredString(input, "text");
          const channel = optionalString(input, "channel");
          const result = service.post(resolveActor(), {
            text,
            ...(channel !== undefined ? { channel } : {}),
          });
          return jsonResult(result);
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_read",
      description:
        "Read visible posts on the swarm board (defaults to the last 40 visible posts) and advance your read cursor to the board head.",
      annotations: { readOnlyHint: true },
      inputSchema: schema(
        {
          since: {
            type: "integer",
            minimum: 0,
            description: "Return visible posts with `seq > since`.",
          },
          mentions: {
            type: "boolean",
            description:
              "When true, filter to posts explicitly addressing you.",
          },
        },
        [],
        true,
      ),
      handler: (input) => {
        try {
          assertAllowedKeys(input, READ_ALLOWED_KEYS, "swarm_read");
          const since = optionalInteger(input, "since");
          const mentions = optionalBoolean(input, "mentions");
          const readInput: SwarmReadInput = {
            ...(since !== undefined ? { since } : {}),
            ...(mentions !== undefined ? { mentions } : {}),
          };
          return jsonResult(service.read(resolveActor(), readInput));
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_wait",
      description:
        "Wait in-host for the next board post naming you (or any visible post when `all: true`). Prefer ending your turn over polling; use only when actively waiting within a turn.",
      annotations: { readOnlyHint: true },
      inputSchema: schema(
        {
          since: {
            type: "integer",
            minimum: 0,
            description:
              "Only consider posts with `seq > since` (defaults to your current `lastReadSeq`).",
          },
          all: {
            type: "boolean",
            description:
              "When true, wake on any visible post in your channels from another author; default false (mentions only).",
          },
          timeout: {
            type: "integer",
            minimum: 1,
            maximum: 280,
            description:
              "Timeout in seconds (default 240, clamped to [5, 280]).",
          },
        },
        [],
        true,
      ),
      handler: async (input, context) => {
        try {
          assertAllowedKeys(input, WAIT_ALLOWED_KEYS, "swarm_wait");
          const since = optionalInteger(input, "since");
          const all = optionalBoolean(input, "all");
          const timeout = optionalInteger(input, "timeout");
          const waitInput: SwarmWaitInput = {
            ...(since !== undefined ? { since } : {}),
            ...(all !== undefined ? { all } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            signal: context.signal,
          };
          const result = await service.wait(resolveActor(), waitInput);
          return jsonResult(result);
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_status",
      description:
        "Inspect the swarm title, completion status, live member states, channels, open `@you` asks, and stall count.",
      annotations: { readOnlyHint: true },
      inputSchema: schema({}, [], true),
      handler: (input) => {
        try {
          assertAllowedKeys(input, STATUS_ALLOWED_KEYS, "swarm_status");
          return service.status(resolveActor()).text;
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_title",
      description:
        "Rename the swarm (coordinator only; capped at 80 UTF-16 code units).",
      inputSchema: schema(
        {
          title: {
            type: "string",
            description: "New swarm title.",
          },
        },
        ["title"],
        true,
      ),
      handler: (input) => {
        try {
          assertAllowedKeys(input, TITLE_ALLOWED_KEYS, "swarm_title");
          const title = requiredString(input, "title");
          return jsonResult(service.title(resolveActor(), { title }));
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_plan",
      description:
        "Set or replace the structured swarm plan (`goal`, `tasks`, and up to 12 `threads`) shown in the Overview tab (coordinator only).",
      inputSchema: schema(
        {
          goal: {
            type: "object",
            properties: {
              title: { type: "string" },
              line: { type: "string" },
            },
            additionalProperties: false,
          },
          tasks: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          threads: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                goal: { type: "string" },
                tasks: { type: "array", items: { type: "string" } },
              },
              required: ["title", "tasks"],
              additionalProperties: false,
            },
          },
        },
        [],
        true,
      ),
      handler: (input) => {
        try {
          const planInput = parsePlanInput(input);
          return jsonResult(service.plan(resolveActor(), planInput));
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_channel",
      description:
        "Manage swarm channels: `list`, `create` (or unarchive), `subscribe`, `unsubscribe`, or `archive` (`main` is always open and protected).",
      inputSchema: schema(
        {
          action: {
            type: "string",
            enum: ["list", "create", "subscribe", "unsubscribe", "archive"],
          },
          name: {
            type: "string",
            description: "Channel name (optional leading `#` is stripped).",
          },
          members: {
            type: "array",
            items: { type: "string" },
            description:
              "Member names to auto-subscribe when `action` is `create`.",
          },
          member: {
            type: "string",
            description:
              "Target member name for `subscribe` or `unsubscribe` (defaults to caller).",
          },
        },
        ["action"],
        true,
      ),
      handler: (input) => {
        try {
          assertAllowedKeys(input, CHANNEL_ALLOWED_KEYS, "swarm_channel");
          const rawAction = requiredString(input, "action");
          if (!isOneOf(rawAction, CHANNEL_ACTIONS)) {
            throw new SwarmError(
              400,
              "invalid_action",
              `invalid channel action "${rawAction}"`,
            );
          }
          const action: SwarmChannelAction = rawAction;
          const name = optionalString(input, "name");
          const members = optionalStringList(input, "members");
          const member = optionalString(input, "member");
          const channelInput: SwarmChannelInput = {
            action,
            ...(name !== undefined ? { name } : {}),
            ...(members !== undefined ? { members } : {}),
            ...(member !== undefined ? { member } : {}),
          };
          return jsonResult(service.channel(resolveActor(), channelInput));
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_kill",
      description:
        "Permanently kill a worker or numbered group you manage (non-recursive; coordinator cannot be killed; killed names are never reused).",
      annotations: { destructiveHint: true },
      inputSchema: schema(
        {
          name: {
            type: "string",
            description: "Live worker name or numbered group base name.",
          },
        },
        ["name"],
        true,
      ),
      handler: async (input) => {
        try {
          assertAllowedKeys(input, KILL_ALLOWED_KEYS, "swarm_kill");
          const name = requiredString(input, "name");
          const result = await service.kill(resolveActor(), { name });
          return jsonResult(result);
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
    {
      name: "swarm_model",
      description:
        "Switch a single non-working member's model (allowed for yourself or a managed descendant; refuses codex and group names).",
      inputSchema: schema(
        {
          name: {
            type: "string",
            description: "Exact live member name (not a group base name).",
          },
          model: {
            type: "string",
            description: "Target model name for the member's runtime.",
          },
        },
        ["name", "model"],
        true,
      ),
      handler: async (input) => {
        try {
          assertAllowedKeys(input, MODEL_ALLOWED_KEYS, "swarm_model");
          const name = requiredString(input, "name");
          const model = requiredString(input, "model");
          const result = await service.model(resolveActor(), { name, model });
          return jsonResult(result);
        } catch (error: unknown) {
          return failure(error);
        }
      },
    },
  ];
}
