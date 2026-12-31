/**
 * The one MCP server a session is given for every catalog server ticked for its agent, except a
 * direct command (that session starts the command itself, in its project directory). Tool names
 * are `<server>__<tool>`. A tool the catalog turned off is neither listed nor run. Past ten
 * tools, a runtime that does not search for itself is given `find_tools` and `call_tool` instead
 * of every schema.
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@yuki/runtimes";
import type { BackendPool } from "./backend";
import { type Catalog, type McpRow, scrubSecrets } from "./catalog";
import type { Checks } from "./check";
import {
  type ListedTool,
  ON_DEMAND_OVER,
  matchTools,
  routerNames,
  runtimeSearchesTools,
  schemaOf,
} from "./names";

export const HUB_NAME = "yuki-mcp";

interface Rpc {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

function authorized(header: string | undefined, secret: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) {
    return false;
  }
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(secret);
  if (got.length !== want.length || got.length === 0) {
    return false;
  }
  return timingSafeEqual(got, want);
}

function toolError(text: string): unknown {
  return { content: [{ type: "text", text }], isError: true };
}

function argumentsOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/** What a model is told a server is for: its name and, where anything says, what it is for. */
function lineOf(
  _catalog: Catalog,
  checks: Checks,
  servers: readonly McpRow[],
): string {
  return servers
    .map((server) => {
      const about = checks.says(server);
      return about === null ? server.name : `${server.name} (${about})`;
    })
    .join(", ");
}

async function listed(
  catalog: Catalog,
  pool: BackendPool,
  checks: Checks,
  agentId: string,
): Promise<{ tools: ListedTool[]; servers: McpRow[] }> {
  const servers = catalog.sharedFor(agentId);
  const groups = await Promise.all(
    servers.map(async (server) => {
      try {
        const got = await pool.use(server, async (backend) => {
          const tools = await backend.list();
          return { tools, hello: await backend.hello().catch(() => null) };
        });
        // A session listed its tools: that is what a check asks.
        checks.reached(server, got.tools, got.hello);
        const tools = got.tools;
        const off = new Set(server.disabledTools);
        return tools
          .filter((tool) => !off.has(tool.name))
          .map((tool) => ({
            server: server.name,
            tool: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }));
      } catch {
        return [];
      }
    }),
  );
  const flat = groups.flat();
  const names = routerNames(flat);
  return {
    servers,
    tools: flat.map((entry) => ({
      ...entry,
      router: names.get(`${entry.server}\u0000${entry.tool}`) ?? entry.tool,
    })),
  };
}

function onDemand(_tools: readonly ListedTool[], said: string): unknown[] {
  return [
    {
      name: "find_tools",
      description: `Tools of ${said || "the servers behind this one"}. Pass words for what you need; an empty query names every tool.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          server: { type: "string" },
        },
      },
    },
    {
      name: "call_tool",
      description: "Call a tool by the name find_tools returned.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["name"],
      },
    },
  ];
}

function fullTools(tools: readonly ListedTool[]): unknown[] {
  return tools.map((tool) => ({
    name: tool.router,
    description: tool.description,
    inputSchema: schemaOf(tool.inputSchema),
  }));
}

function findAnswer(
  tools: readonly ListedTool[],
  query: string,
  server: string | undefined,
): unknown {
  const pool =
    server === undefined || server === ""
      ? tools
      : tools.filter((tool) => tool.server === server);
  const matched = matchTools(pool, query);
  if (query.trim() === "") {
    return {
      content: [
        {
          type: "text",
          text: pool
            .map((tool) => `${tool.router}: ${tool.description}`.trim())
            .join("\n"),
        },
      ],
    };
  }
  const full = matched.slice(0, 5).map((tool) => ({
    name: tool.router,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const more = matched.slice(5, 20).map((tool) => tool.router);
  const text =
    matched.length === 0
      ? `No tool matched. Servers: ${[...new Set(tools.map((tool) => tool.server))].join(", ") || "none"}.`
      : JSON.stringify({
          matches: full,
          ...(more.length === 0 ? {} : { also: more }),
        });
  return { content: [{ type: "text", text }] };
}

export async function listenHub(options: {
  catalog: Catalog;
  pool: BackendPool;
  checks: Checks;
  secret: string;
}): Promise<{
  port: number;
  entry(agentId: string, runtime: string): McpServer;
  close(): Promise<void>;
}> {
  const { catalog, pool, checks, secret } = options;

  async function handle(
    agentId: string,
    search: boolean,
    message: Rpc,
  ): Promise<unknown> {
    const method = message.method ?? "";
    if (method === "initialize") {
      const servers = catalog.sharedFor(agentId);
      const said = lineOf(catalog, checks, servers);
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: HUB_NAME, version: "0.1.0" },
        instructions:
          said === ""
            ? "No MCP server is ticked for this agent."
            : `Tools of ${said}. A tool's name is the server, then the tool.`,
      };
    }
    if (method === "ping" || method === "notifications/initialized") {
      return {};
    }
    if (method === "tools/list") {
      const { tools, servers } = await listed(catalog, pool, checks, agentId);
      const demand = !search && tools.length > ON_DEMAND_OVER;
      return {
        tools: demand
          ? onDemand(tools, lineOf(catalog, checks, servers))
          : fullTools(tools),
      };
    }
    if (method === "tools/call") {
      const params = message.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const secrets = catalog.secretsFor(agentId);
      try {
        const { tools } = await listed(catalog, pool, checks, agentId);
        if (name === "find_tools") {
          const query =
            typeof params.arguments === "object" && params.arguments !== null
              ? String((params.arguments as { query?: unknown }).query ?? "")
              : "";
          const server =
            typeof params.arguments === "object" && params.arguments !== null
              ? (params.arguments as { server?: unknown }).server
              : undefined;
          const args = argumentsOf(params.arguments);
          return findAnswer(
            tools,
            typeof args.query === "string" ? args.query : query,
            typeof args.server === "string"
              ? args.server
              : typeof server === "string"
                ? server
                : undefined,
          );
        }
        const callName =
          name === "call_tool"
            ? String(argumentsOf(params.arguments).name ?? "")
            : name;
        const callArgs =
          name === "call_tool"
            ? argumentsOf(argumentsOf(params.arguments).arguments)
            : argumentsOf(params.arguments);
        const tool = tools.find(
          (one) => one.router === callName || one.tool === callName,
        );
        if (tool === undefined) {
          return toolError(`There is no tool ${callName || name}.`);
        }
        const server = catalog
          .sharedFor(agentId)
          .find((one) => one.name === tool.server);
        if (server === undefined || server.disabledTools.includes(tool.tool)) {
          return toolError(`The tool ${tool.router} is off.`);
        }
        const result = await pool.use(server, (backend) =>
          backend.call(tool.tool, callArgs),
        );
        return result;
      } catch (error) {
        const why = error instanceof Error ? error.message : "it failed";
        return toolError(
          scrubSecrets(`The MCP server couldn't run ${name}: ${why}`, secrets),
        );
      }
    }
    return { error: { code: -32_601, message: `unknown method ${method}` } };
  }

  const server = createServer((req, res) => {
    void answer(req, res);
  });

  async function answer(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!authorized(req.headers.authorization, secret)) {
      res.writeHead(401);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([^/]+)$/u.exec(url.pathname);
    if (req.method !== "POST" || match === null) {
      res.writeHead(req.method === "GET" ? 405 : 404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > 4 * 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(buf);
    }
    let message: Rpc;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Rpc;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32_700, message: "parse error" },
        }),
      );
      return;
    }
    const agentId = decodeURIComponent(match[1] ?? "");
    const search = url.searchParams.get("search") === "1";
    if (message.id === undefined || message.id === null) {
      await handle(agentId, search, message).catch(() => undefined);
      res.writeHead(202);
      res.end();
      return;
    }
    try {
      const result = await handle(agentId, search, message);
      const body =
        typeof result === "object" &&
        result !== null &&
        "error" in result &&
        Object.keys(result).length === 1
          ? {
              jsonrpc: "2.0",
              id: message.id,
              error: (result as { error: unknown }).error,
            }
          : { jsonrpc: "2.0", id: message.id, result };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    } catch (error) {
      const text = error instanceof Error ? error.message : "the router failed";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32_603,
            message: scrubSecrets(text, catalog.secretsFor(agentId)),
          },
        }),
      );
    }
  }

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    entry(agentId: string, runtime: string): McpServer {
      const search = runtimeSearchesTools(runtime) ? "1" : "0";
      return {
        name: HUB_NAME,
        type: "http",
        url: `http://127.0.0.1:${address.port}/mcp/${encodeURIComponent(agentId)}?search=${search}`,
        headers: { Authorization: `Bearer ${secret}` },
      };
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  };
}
