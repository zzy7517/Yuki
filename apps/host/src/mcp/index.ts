/**
 * The host's MCP catalog and the router in front of it.
 *
 * One list, edited from Settings: a name, a command or a URL, whether it is on, and which agents
 * it is ticked for. A new session of a ticked agent is given one router entry (`yuki-mcp`) beside
 * the task tools, plus any direct command, which that session starts in its project directory.
 * The same stdio command is one process. Tokens stay on the row; the view and the session entry
 * do not carry them. Nothing here reads or writes an agent's own MCP config.
 */
import { randomBytes } from "node:crypto";
import type { McpServer } from "@botiverse/oar";
import type { McpServerView, McpTransport } from "@eta/client-contracts";
import type { Wire } from "../pipe/wire-service";
import type { Store } from "../store";
import { type Args, op, publish } from "../wire";
import {
  type Clock,
  type Spawner,
  BackendPool,
  IDLE_MS,
  poolCwd,
  spawnProcess,
  systemClock,
} from "./backend";
import { Catalog, type McpDraft } from "./catalog";
import { listenHub } from "./hub";
import { type FetchLike, OAuth } from "./oauth";
import type { SessionMcp } from "./session";

export type { SessionMcp } from "./session";
export { mergeMcpServers } from "./session";
export { HUB_NAME } from "./hub";
export { IDLE_MS } from "./backend";

interface McpDeps {
  store: Store;
  wire: Wire;
  warn?: (message: string) => void;
  spawn?: Spawner;
  fetch?: FetchLike;
  clock?: Clock;
  idleMs?: number;
  cwd?: string;
  now?: () => number;
}

function recordOf(
  value: unknown,
  label: string,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object of strings`);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string")
      throw new Error(`${label} ${key} must be a string`);
    out[key] = item;
  }
  return out;
}

function transportOf(value: string | undefined): McpTransport | undefined {
  if (value === undefined) return undefined;
  if (value === "stdio" || value === "http" || value === "sse") return value;
  throw new Error("the transport is stdio, http or sse");
}

function draftOf(args: Args, creating: boolean): McpDraft {
  const name = creating ? args.string("name") : args.optionalString("name");
  const transport = transportOf(
    creating ? args.string("transport") : args.optionalString("transport"),
  );
  const env = recordOf(args.raw("env"), "env");
  const headers = recordOf(args.raw("headers"), "headers");
  const agents =
    args.raw("agents") === undefined ? undefined : args.strings("agents");
  const disabled =
    args.raw("disabledTools") === undefined
      ? undefined
      : args.strings("disabledTools");
  return {
    ...(name === undefined ? {} : { name }),
    ...(transport === undefined ? {} : { transport }),
    ...(args.raw("command") === undefined
      ? {}
      : { command: args.nullableString("command") }),
    ...(args.raw("args") === undefined ? {} : { args: args.strings("args") }),
    ...(env === undefined ? {} : { env }),
    ...(args.raw("url") === undefined
      ? {}
      : { url: args.nullableString("url") }),
    ...(headers === undefined ? {} : { headers }),
    ...(agents === undefined ? {} : { agents }),
    ...(args.raw("enabled") === undefined
      ? {}
      : { enabled: args.optionalBoolean("enabled") }),
    ...(args.raw("direct") === undefined
      ? {}
      : { direct: args.optionalBoolean("direct") }),
    ...(disabled === undefined ? {} : { disabledTools: disabled }),
  };
}

export interface McpService extends SessionMcp {
  list(): McpServerView[];
  stop(): Promise<void>;
}

/**
 * Publish the catalog and answer its calls, and listen for sessions on a loopback port.
 * `serversFor` is what a session is opened with, read at that moment.
 */
export async function startMcp(deps: McpDeps): Promise<McpService> {
  const now = deps.now ?? Date.now;
  const catalog = new Catalog(deps.store, now);
  const oauth = new OAuth(deps.fetch ?? fetch, now);
  const pool = new BackendPool({
    catalog,
    oauth,
    spawn: deps.spawn ?? spawnProcess,
    fetch: deps.fetch ?? fetch,
    clock: deps.clock ?? systemClock,
    idleMs: deps.idleMs ?? IDLE_MS,
    cwd: deps.cwd ?? poolCwd(),
  });
  const secret = randomBytes(32).toString("hex");
  const hub = await listenHub({ catalog, pool, secret });
  const changed = (): void => {
    pool.retain(catalog.liveKeys());
    deps.wire.pushNow("mcp");
  };

  const offs = [
    publish(deps.wire, "mcp", { list: () => catalog.list() }, { eager: true }),
    op(deps.wire, "mcp", "add", (args) => {
      const server = catalog.add(draftOf(args, true));
      changed();
      return { server };
    }),
    op(deps.wire, "mcp", "update", (args) => {
      const server = catalog.update(args.string("id"), draftOf(args, false));
      changed();
      return { server };
    }),
    op(deps.wire, "mcp", "remove", (args) => {
      const id = args.string("id");
      catalog.remove(id);
      changed();
      return { id };
    }),
    op(deps.wire, "mcp", "login", async (args) => {
      const started = await oauth.begin(catalog, args.string("id"));
      changed();
      return started;
    }),
    op(deps.wire, "mcp", "completeLogin", async (args) => {
      await oauth.finish(catalog, args.string("id"), args.string("callback"));
      changed();
      return { ok: true as const };
    }),
    op(deps.wire, "mcp", "logout", (args) => {
      oauth.logout(catalog, args.string("id"));
      changed();
      return {};
    }),
  ];

  return {
    list: () => catalog.list(),
    serversFor(agentId: string, runtime: string): McpServer[] {
      const shared = catalog.sharedFor(agentId);
      const direct = catalog.directFor(agentId);
      const out: McpServer[] = [];
      if (shared.length > 0) out.push(hub.entry(agentId, runtime));
      for (const row of direct) {
        if (row.command === null) continue;
        out.push({
          name: row.name,
          command: row.command,
          args: row.args,
          ...(Object.keys(row.env).length === 0 ? {} : { env: row.env }),
        });
      }
      return out;
    },
    async stop(): Promise<void> {
      pool.stopAll();
      for (const off of offs.reverse()) off();
      await hub.close();
    },
  };
}
