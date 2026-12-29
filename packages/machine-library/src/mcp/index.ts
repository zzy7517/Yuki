/**
 * The host's unified MCP server manager: cross-runtime native configuration sync + session router.
 *
 * One unified list merges servers discovered in each runtime's native configuration files with
 * servers added in Yuki. Toggling a runtime writes or removes that runtime's own native config
 * entry while recording ownership in `mcp_applied`, so unchecking removes only what Yuki wrote
 * and never deletes user-owned native entries.
 *
 * Tokens, header values and environment values stay on the host: views carry only names and auth
 * state. Each server can also be checked for its tools (`check.ts`), searched via the official
 * MCP Registry (`market.ts`), and served through the shared router (`yuki-mcp`) or direct launch.
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { McpServer } from "@botiverse/oar";
import type { McpServerView, McpTransport } from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Store } from "@yuki/host-core/store";
import { type Args, op, publish, Refusal } from "@yuki/host-core/wire";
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
import { Checks } from "./check";
import { listenHub } from "./hub";
import { Market } from "./market";
import { McpAppliedStore } from "./native-sync";
import {
  NativeCatalog,
  type NativeAgents,
  NATIVE_PREFIX,
} from "./native-catalog";
import { OAuth } from "./oauth";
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
  fetch?: typeof fetch;
  clock?: Clock;
  idleMs?: number;
  cwd?: string;
  now?: () => number;
  /** The user's home and environment, as the runtimes' own configuration files are found from them. */
  home?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  /** The agents, to resolve legacy agent ids to runtimes on the primary machine. */
  agents?: NativeAgents | undefined;
  /** The MCP Registry's search; a test's own unless the real one. */
  registry?: string | undefined;
}

/** `env` and `headers` as sent: strings, or `null` for a value that is to stay as it was saved. */
function recordOf(
  value: unknown,
  label: string,
): Record<string, string | null> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object of strings`);
  }
  const out: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item !== "string") {
      throw new Error(`${label} ${key} must be a string`);
    }
    out[key] = item;
  }
  return out;
}

function transportOf(value: string | undefined): McpTransport | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "stdio" || value === "http" || value === "sse") {
    return value;
  }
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
  const said = args.raw("about");
  if (said !== undefined && said !== null && typeof said !== "string") {
    throw new TypeError("mcp: about must be a line of text, or null");
  }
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
 * Publish the unified MCP list and answer its calls, sync native runtime config files with
 * ownership tracking, and listen for sessions on a loopback port.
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
      ? `runtime:${one.runtime}`
      : undefined;
  });
  const applied = new McpAppliedStore(deps.store, now);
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

  const native = new NativeCatalog({
    primary: deps.primary,
    agents: deps.agents,
    catalog,
    applied,
    checks,
    oauth,
    home,
    env,
    warn,
  });

  const changed = (): void => {
    native.invalidate();
    pool.retain(catalog.liveKeys());
    deps.wire.pushNow("mcp");
  };
  // Health checks do not modify native config files or catalog rows: coalesce via paced push
  // instead of synchronously broadcasting every intermediate check transition.
  checks.moved = (): void => {
    deps.wire.push("mcp");
  };
  oauth.moved = (): void => {
    deps.wire.pushNow("mcp");
  };

  const offs = [
    publish(
      deps.wire,
      "mcp",
      { list: () => native.views(), unread: () => native.unreadFiles() },
      { eager: true },
    ),
    op(deps.wire, "mcp", "add", async (args) => {
      const row = await applied.change(() => {
        const added = catalog.add(draftOf(args, true));
        native.syncRow(catalog.require(added.id));
        return added;
      });
      changed();
      return { server: native.viewForRow(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "update", async (args) => {
      const id = args.string("id");
      const draft = draftOf(args, false);
      const row = await applied.change(() => {
        const updated = id.startsWith(NATIVE_PREFIX)
          ? native.promoteNative(id.slice(NATIVE_PREFIX.length), draft)
          : catalog.update(id, draft);
        native.syncRow(catalog.require(updated.id));
        return updated;
      });
      changed();
      return { server: native.viewForRow(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "remove", async (args) => {
      const id = args.string("id");
      if (id.startsWith(NATIVE_PREFIX)) {
        throw new Refusal(
          "nativeOwned",
          "this server lives in a runtime's own configuration; Yuki does not delete original files",
          { id },
        );
      }
      try {
        await applied.change(() => {
          native.remove(id);
        });
      } finally {
        changed();
      }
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
    op(deps.wire, "mcp", "logout", async (args) => {
      await oauth.logout(catalog, args.string("id"));
      changed();
      return {};
    }),
    op(
      deps.wire,
      "mcp",
      "check",
      async (args) => {
        const ids =
          args.raw("ids") === undefined
            ? undefined
            : args.strings("ids").filter((id) => !id.startsWith(NATIVE_PREFIX));
        if (ids !== undefined && ids.length === 0) {
          return { servers: [] };
        }
        const rows = await checks.check(ids);
        return { servers: rows.map((row) => native.viewForRow(row)) };
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "tools",
      async (args) => {
        const id = args.string("id");
        if (id.startsWith(NATIVE_PREFIX)) {
          throw new Refusal(
            "nativeOnly",
            "share or save this server before inspecting its tools",
            { id },
          );
        }
        const row = catalog.require(id);
        return checks.tools(row);
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "reconnect",
      async (args) => {
        const id = args.string("id");
        if (id.startsWith(NATIVE_PREFIX)) {
          throw new Refusal(
            "nativeOnly",
            "share or save this server before reconnecting",
            { id },
          );
        }
        const row = catalog.require(id);
        return { health: await checks.reconnect(row) };
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "market",
      async (args) => ({
        ...(await market.search(
          args.optionalString("query") ?? "",
          native.allKnownLaunches(),
        )),
      }),
      { unordered: true },
    ),
  ];

  return {
    list: () => native.views(),
    serversFor(agentId: string, runtime: string): McpServer[] {
      const agent = deps.agents?.get?.(agentId);
      if (
        deps.primary !== undefined &&
        deps.primary !== "" &&
        agent?.machineId !== undefined &&
        agent.machineId !== null &&
        agent.machineId !== "" &&
        agent.machineId !== deps.primary
      ) {
        return [];
      }
      const shared = catalog.sharedFor(agentId);
      const direct = catalog.directFor(agentId);
      const out: McpServer[] = [];
      if (shared.length > 0) {
        out.push(hub.entry(agentId, runtime));
      }
      for (const row of direct) {
        if (row.command === null) {
          continue;
        }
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
      for (const off of offs.toReversed()) {
        off();
      }
      await hub.close();
    },
  };
}
