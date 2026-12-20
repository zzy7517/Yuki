/**
 * The host's MCP catalog and the router in front of it.
 *
 * One list, edited from Settings: a name, a command or a URL, whether it is on, and which agents
 * it is ticked for. A new session of a ticked agent is given one router entry (`yuki-mcp`) beside
 * the task tools, plus any direct command, which that session starts in its project directory.
 * The same stdio command is one process. Tokens stay on the row; the view and the session entry
 * do not carry them.
 *
 * Nothing here writes a runtime's own MCP configuration. The files are read, to list what the
 * runtimes already have and bring one of those into the catalog (`found.ts`), and the official
 * MCP Registry is searched for servers to add (`market.ts`). Each server is checked by being
 * asked for its tools (`check.ts`), and what a model is told of it is what its row says it is for.
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { McpServer } from "@botiverse/oar";
import type {
  McpFoundView,
  McpServerView,
  McpTransport,
} from "@eta/client-contracts";
import type { AgentRecord } from "../agents";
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
import { Catalog, viewOf, type McpDraft, type McpRow } from "./catalog";
import { Checks } from "./check";
import {
  type Found,
  foundServers,
  requireFound,
  viewOf as foundView,
} from "./found";
import { listenHub } from "./hub";
import { Market } from "./market";
import { sanitize } from "./names";
import { type FetchLike, OAuth } from "./oauth";
import type { SessionMcp } from "./session";

export type { SessionMcp } from "./session";
export { mergeMcpServers } from "./session";
export { HUB_NAME } from "./hub";
export { IDLE_MS } from "./backend";

interface McpDeps {
  primary?: string;
  store: Store;
  wire: Wire;
  warn?: (message: string) => void;
  spawn?: Spawner;
  fetch?: FetchLike;
  clock?: Clock;
  idleMs?: number;
  cwd?: string;
  now?: () => number;
  /** The user's home and environment, as the runtimes' own configuration files are found from them. */
  home?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  /** The agents, to know which runtimes are at work when a server is brought in. */
  agents?:
    | {
        get?(
          id: string,
        ): Pick<AgentRecord, "machineId" | "runtime"> | undefined;
        list(): readonly AgentRecord[];
      }
    | undefined;
  /** The MCP Registry's search; a test's own unless the real one. */
  registry?: string | undefined;
}

/** `env` and `headers` as sent: strings, or `null` for a value that is to stay as it was saved. */
function recordOf(
  value: unknown,
  label: string,
): Record<string, string | null> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object of strings`);
  const out: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item !== "string")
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
  const command =
    args.raw("command") === undefined
      ? undefined
      : args.nullableString("command");
  const listed =
    args.raw("args") === undefined ? undefined : args.strings("args");
  const url =
    args.raw("url") === undefined ? undefined : args.nullableString("url");
  const enabled =
    args.raw("enabled") === undefined
      ? undefined
      : args.optionalBoolean("enabled");
  const direct =
    args.raw("direct") === undefined
      ? undefined
      : args.optionalBoolean("direct");
  // A line, or `null` to clear it; left out, it stays as it was.
  const said = args.raw("about");
  if (said !== undefined && said !== null && typeof said !== "string")
    throw new TypeError("mcp: about must be a line of text, or null");
  const about = said as string | null | undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(transport === undefined ? {} : { transport }),
    ...(command === undefined ? {} : { command }),
    ...(listed === undefined ? {} : { args: listed }),
    ...(env === undefined ? {} : { env }),
    ...(url === undefined ? {} : { url }),
    ...(headers === undefined ? {} : { headers }),
    ...(agents === undefined ? {} : { agents }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(direct === undefined ? {} : { direct }),
    ...(disabled === undefined ? {} : { disabledTools: disabled }),
    ...(about === undefined ? {} : { about }),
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
  const warn = deps.warn ?? (() => undefined);
  const fetchImpl = deps.fetch ?? fetch;
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const catalog = new Catalog(deps.store, now, (id) => {
    const one = deps.agents?.get?.(id);
    return one && (one.machineId ?? deps.primary) === deps.primary
      ? "runtime:" + one.runtime
      : undefined;
  });
  const oauth = new OAuth(fetchImpl, now);
  const pool = new BackendPool({
    catalog,
    oauth,
    spawn: deps.spawn ?? spawnProcess,
    fetch: fetchImpl,
    clock: deps.clock ?? systemClock,
    idleMs: deps.idleMs ?? IDLE_MS,
    cwd: deps.cwd ?? poolCwd(),
  });
  const checks = new Checks({ catalog, pool, now, warn });
  const market = new Market({
    fetch: fetchImpl,
    now,
    warn,
    ...(deps.registry === undefined ? {} : { registry: deps.registry }),
  });
  const secret = randomBytes(32).toString("hex");
  const hub = await listenHub({ catalog, pool, checks, secret });
  const changed = (): void => {
    pool.retain(catalog.liveKeys());
    deps.wire.pushNow("mcp");
  };
  checks.moved = changed;
  oauth.moved = changed;

  /** A row as the page sees it: what it says, and how its server was last checked. */
  const view = (row: McpRow): McpServerView => ({
    ...viewOf(row),
    ...checks.state(row),
    signIn: oauth.signInOf(row.id),
  });
  const views = (): McpServerView[] => catalog.rows().map(view);
  /**
   * The agents that already have a found server of their own: each through its runtime, which
   * keeps a file it was found in. A page shows them as the ones that have it, and they are left
   * unticked when it is brought in, so that the agent is not given the same tools twice. Only
   * an agent of the machine the files were read on has it that way: the same runtime on another
   * machine keeps its own files there.
   */
  const havers = (one: Found): string[] => {
    const runtimes = new Set(one.from.map((place) => place.runtime));
    return (deps.agents ?? { list: () => [] })
      .list()
      .filter(
        (agent) =>
          (agent.machineId ?? deps.primary) === deps.primary &&
          runtimes.has(agent.runtime),
      )
      .map((agent) => agent.id);
  };
  /** A found server as the page sees it, with the agents that already have it. */
  const foundShown = (one: Found): McpFoundView => ({
    ...foundView(one),
    has: havers(one),
  });

  const offs = [
    publish(deps.wire, "mcp", { list: views }, { eager: true }),
    op(deps.wire, "mcp", "add", (args) => {
      const row = catalog.add(draftOf(args, true));
      changed();
      return { server: view(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "update", (args) => {
      const id = args.string("id");
      // What was found of the server is kept while it starts the same way: `Checks` compares.
      const row = catalog.update(id, draftOf(args, false));
      changed();
      return { server: view(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "remove", (args) => {
      const id = args.string("id");
      catalog.remove(id);
      checks.forget(id);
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
    // Asks servers, which may start them: a read that can take as long as a server is slow to.
    op(
      deps.wire,
      "mcp",
      "check",
      async (args) => {
        const ids =
          args.raw("ids") === undefined ? undefined : args.strings("ids");
        const rows = await checks.check(ids);
        return { servers: rows.map(view) };
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "tools",
      async (args) => {
        const row = catalog.require(args.string("id"));
        return await checks.tools(row);
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "reconnect",
      async (args) => {
        const row = catalog.require(args.string("id"));
        return { health: await checks.reconnect(row) };
      },
      { unordered: true },
    ),
    op(deps.wire, "mcp", "found", () => {
      const rows = catalog.rows();
      return {
        servers: foundServers(home, env)
          .filter((one) => !rows.some((row) => sameServer(row, one)))
          .map(foundShown),
      };
    }),
    op(deps.wire, "mcp", "import", (args) => {
      const key = args.string("key");
      const one = requireFound(foundServers(home, env), key);
      const asked =
        args.raw("agents") === undefined ? undefined : args.strings("agents");
      // Not asked: every agent but those that already have it of their own.
      const already = new Set(havers(one));
      const agents =
        asked ??
        (deps.agents ?? { list: () => [] })
          .list()
          .map((agent) => agent.id)
          .filter((id) => !already.has(id));
      // Its name as the catalog may write it, and no other server's.
      const taken = new Set(catalog.rows().map((row) => row.name));
      const base = sanitize(one.name) || "server";
      let name = base;
      for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
      const row = catalog.add({
        name,
        transport: one.transport,
        ...(one.command === null ? {} : { command: one.command }),
        args: one.args,
        ...(Object.keys(one.env).length === 0 ? {} : { env: one.env }),
        ...(one.url === null ? {} : { url: one.url }),
        ...(Object.keys(one.headers).length === 0
          ? {}
          : { headers: one.headers }),
        agents,
      });
      changed();
      return { server: view(catalog.require(row.id)) };
    }),
    op(
      deps.wire,
      "mcp",
      "market",
      async (args) => ({
        ...(await market.search(
          args.optionalString("query") ?? "",
          catalog.rows(),
        )),
      }),
      { unordered: true },
    ),
  ];

  return {
    list: views,
    serversFor(agentId: string, runtime: string): McpServer[] {
      const agent = deps.agents?.get?.(agentId);
      if (deps.primary && agent?.machineId && agent.machineId !== deps.primary)
        return [];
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
      checks.close();
      pool.stopAll();
      oauth.close();
      for (const off of offs.reverse()) off();
      await hub.close();
    },
  };
}

/** Whether a catalog row is a server the runtimes have of their own: the same thing, started the same way. */
function sameServer(
  row: McpRow,
  one: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
  },
): boolean {
  return (
    row.transport === one.transport &&
    row.command === one.command &&
    row.url === one.url &&
    JSON.stringify(row.args) === JSON.stringify(one.args)
  );
}
