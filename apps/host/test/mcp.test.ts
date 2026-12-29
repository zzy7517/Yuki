/**
 * The host's MCP catalog: which agents receive a server, one process for one command, tools past
 * ten given on demand, and a sign-in that never leaves the host.
 */
import { expectPresent } from "../../../test/expect-present";
import type { CallFrame } from "@yuki/client-wire-proto";
import type { McpServer } from "@yuki/runtimes";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import {
  BackendPool,
  type Clock,
  type McpChild,
  type SpawnSpec,
  type Spawner,
  type RemoteTool,
  type McpFailure,
} from "@yuki/machine-library/mcp/backend";
import { FrameReader, encodeFrame } from "@yuki/machine-library/mcp/frame";
import { Catalog } from "@yuki/machine-library/mcp/catalog";
import { OAuth } from "@yuki/machine-library/mcp/oauth";
import { IDLE_MS, startMcp } from "@yuki/machine-library/mcp";
import { mergeMcpServers } from "@yuki/machine-library/mcp/session";

import {
  createWire,
  type WireTransport,
} from "@yuki/host-core/pipe/wire-service";
import { Store } from "@yuki/host-core/store";

const migrations = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

class ManualClock implements Clock {
  now = 0;
  readonly #timers: { at: number; fn: () => void; dead: boolean }[] = [];

  wait(ms: number, fn: () => void): { cancel(): void } {
    const item = { at: this.now + ms, fn, dead: false };
    this.#timers.push(item);
    return {
      cancel: () => {
        item.dead = true;
      },
    };
  }

  advance(ms: number): void {
    this.now += ms;
    const due = this.#timers.filter(
      (timer) => !timer.dead && timer.at <= this.now,
    );
    for (const timer of due) {
      timer.dead = true;
    }
    for (const timer of due) {
      timer.fn();
    }
  }
}

function tools(count: number, prefix = "tool"): RemoteTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}_${index + 1}`,
    description: `does ${prefix} ${index + 1}`,
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
  }));
}

function scripted(options: { unreadable?: boolean } = {}): {
  spawn: Spawner;
  spawns: () => number;
  kills: () => number;
  set(command: string, list: RemoteTool[]): void;
} {
  let spawns = 0;
  let kills = 0;
  const byCommand = new Map<string, RemoteTool[]>();
  const spawn: Spawner = (spec: SpawnSpec): McpChild => {
    spawns += 1;
    const listed = byCommand.get(spec.command) ?? [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const reader = new FrameReader();
    stdin.on("data", (chunk: Buffer) => {
      for (const message of reader.push(chunk)) {
        const rpc = message as { id?: number; method?: string };
        if (rpc.id === undefined) {
          continue;
        }
        if (options.unreadable === true && rpc.method === "tools/call") {
          // A line that begins like an answer and is cut before it is JSON.
          stdout.write('{"jsonrpc": "2.0", "id": 3, "result":\n');
          continue;
        }
        const result =
          rpc.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "fake", version: "0" },
              }
            : rpc.method === "tools/list"
              ? { tools: listed }
              : { content: [{ type: "text", text: "ran" }] };
        stdout.write(encodeFrame({ jsonrpc: "2.0", id: rpc.id, result }));
      }
    });
    return {
      stdin,
      stdout,
      kill: () => {
        kills += 1;
        stdout.end();
      },
      onExit: (cb) => {
        stdout.on("close", () => {
          cb(0);
        });
      },
    };
  };
  return {
    spawn,
    spawns: () => spawns,
    kills: () => kills,
    set: (command, list) => {
      byCommand.set(command, list);
    },
  };
}

function database(): Store {
  const db = openDatabase(":memory:");
  applyMigrations(db, loadMigrations(migrations));
  return new Store(db);
}

async function call<T>(
  wire: WireTransport,
  action: string,
  args: unknown,
): Promise<T> {
  const frame: CallFrame = { op: "call", target: "mcp", action, args };
  const outcome = await wire.dispatch(frame, {
    reply: () => undefined,
  });
  return outcome.result as T;
}

async function rpc(
  entry: Extract<McpServer, { type: "http" }>,
  method: string,
  params?: unknown,
): Promise<unknown> {
  const res = await fetch(entry.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(entry.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (body.error !== undefined) {
    throw new Error(body.error.message ?? "rpc");
  }
  return body.result;
}

const running: { stop: () => Promise<void> }[] = [];
const homes: string[] = [];
function emptyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-mcp-unit-"));
  homes.push(dir);
  return dir;
}

afterEach(async () => {
  const all = running.splice(0);
  for (const one of all) {
    await one.stop();
  }
  for (const dir of homes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP catalog", () => {
  it("uses runtime assignments for new bindings and keeps local commands off SSH", async () => {
    const wire = createWire();
    const mcp = await startMcp({
      store: database(),
      wire,
      primary: "here",
      home: emptyHome(),
      env: {},
      agents: {
        list: () => [],
        get: (id) => ({
          runtime: id === "other" ? "claude" : "codex",
          machineId: id === "remote" ? "there" : null,
        }),
      },
    });
    running.push(mcp);
    await call(wire, "add", {
      name: "docs",
      transport: "stdio",
      command: "docs",
      agents: ["runtime:codex"],
    });
    for (const id of ["first", "later"]) {
      expect(mcp.serversFor(id, "codex").map((server) => server.name)).toEqual([
        "yuki-mcp",
      ]);
    }
    expect(mcp.serversFor("other", "claude")).toEqual([]);
    expect(mcp.serversFor("remote", "codex")).toEqual([]);
  });

  it("gives a server only to the agents it is ticked for, beside the task tools", async () => {
    const wire = createWire();
    const clock = new ManualClock();
    const fake = scripted();
    fake.set("echo-mcp", tools(1));
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock,
      idleMs: IDLE_MS,
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    await call(wire, "add", {
      name: "echo",
      transport: "stdio",
      command: "echo-mcp",
      agents: ["alpha"],
    });
    const alpha = mcp.serversFor("alpha", "claude");
    const beta = mcp.serversFor("beta", "claude");
    expect(alpha.map((server) => server.name)).toEqual(["yuki-mcp"]);
    expect(beta).toEqual([]);
    const yuki: McpServer = {
      name: "yuki",
      type: "http",
      url: "http://127.0.0.1:9/yuki",
    };
    expect(mergeMcpServers(yuki, alpha).map((server) => server.name)).toEqual([
      "yuki",
      "yuki-mcp",
    ]);
    await call(wire, "update", { id: (await ids(wire))[0], agents: [] });
    expect(mcp.serversFor("alpha", "claude")).toEqual([]);
    await call(wire, "add", {
      name: "local",
      transport: "stdio",
      command: "local-mcp",
      args: ["--cwd"],
      direct: true,
      agents: ["alpha"],
    });
    expect(mcp.serversFor("alpha", "claude")).toEqual([
      { name: "local", command: "local-mcp", args: ["--cwd"] },
    ]);
    expect(fake.spawns()).toBe(0);
  });

  it("starts one process for one command, and stops it when idle or switched off", async () => {
    const wire = createWire();
    const clock = new ManualClock();
    const fake = scripted();
    fake.set("echo-mcp", tools(2, "echo"));
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock,
      idleMs: IDLE_MS,
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    await call(wire, "add", {
      name: "echo",
      transport: "stdio",
      command: "echo-mcp",
      args: ["--once"],
      agents: ["alpha"],
    });
    await call(wire, "add", {
      name: "echo-again",
      transport: "stdio",
      command: "echo-mcp",
      args: ["--once"],
      agents: ["beta"],
    });
    const first = httpOf(mcp.serversFor("alpha", "claude"));
    const second = httpOf(mcp.serversFor("beta", "claude"));
    await rpc(first, "tools/list");
    await rpc(second, "tools/list");
    expect(fake.spawns()).toBe(1);
    clock.advance(IDLE_MS);
    expect(fake.kills()).toBe(1);
    await rpc(first, "tools/list");
    expect(fake.spawns()).toBe(2);
    const [left, right] = await ids(wire);
    // The other row still uses the command, so switching one off leaves the process up.
    await call(wire, "update", { id: left, enabled: false });
    expect(fake.kills()).toBe(1);
    await call(wire, "remove", { id: right });
    expect(fake.kills()).toBe(2);
    expect(mcp.serversFor("alpha", "claude")).toEqual([]);
    expect(mcp.serversFor("beta", "claude")).toEqual([]);
  });

  it("stops the process of a server that wrote what is not JSON, and starts a new one next time", async () => {
    const wire = createWire();
    const clock = new ManualClock();
    const fake = scripted({ unreadable: true });
    fake.set("echo-mcp", tools(1, "echo"));
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock,
      idleMs: IDLE_MS,
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    await call(wire, "add", {
      name: "echo",
      transport: "stdio",
      command: "echo-mcp",
      agents: ["alpha"],
    });
    const entry = httpOf(mcp.serversFor("alpha", "claude"));
    const refused = (await rpc(entry, "tools/call", {
      name: "echo__echo_1",
      arguments: {},
    })) as { isError?: boolean; content?: { text?: string }[] };
    expect(refused.isError).toBe(true);
    expect(refused.content?.[0]?.text).toContain(
      "the server's answer was not JSON",
    );
    // It is let go of at once, so its process is not kept until the idle clock runs out.
    expect(fake.spawns()).toBe(1);
    expect(fake.kills()).toBe(1);
    clock.advance(IDLE_MS);
    expect(fake.kills()).toBe(1);
    const again = (await rpc(entry, "tools/call", {
      name: "echo__echo_1",
      arguments: {},
    })) as { isError?: boolean; content?: { text?: string }[] };
    expect(again.isError).toBe(true);
    expect(fake.spawns()).toBe(2);
    expect(fake.kills()).toBe(2);
  });

  it("lists every tool up to ten, and find_tools past that unless the runtime searches", async () => {
    const wire = createWire();
    const fake = scripted();
    fake.set("few", tools(10, "few"));
    fake.set("many", tools(11, "many"));
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock: new ManualClock(),
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    await call(wire, "add", {
      name: "few",
      transport: "stdio",
      command: "few",
      agents: ["alpha"],
      disabledTools: ["few_10"],
    });
    const fewOnly = httpOf(mcp.serversFor("alpha", "claude"));
    const listedFew = (await rpc(fewOnly, "tools/list")) as {
      tools: { name: string }[];
    };
    expect(listedFew.tools.map((tool) => tool.name)).toEqual(
      tools(9, "few").map((tool) => `few__${tool.name}`),
    );
    await call(wire, "add", {
      name: "many",
      transport: "stdio",
      command: "many",
      agents: ["alpha"],
    });
    const claude = httpOf(mcp.serversFor("alpha", "claude"));
    const pi = httpOf(mcp.serversFor("alpha", "pi"));
    expect(claude.url).toContain("search=0");
    expect(pi.url).toContain("search=1");
    const onDemand = (await rpc(claude, "tools/list")) as {
      tools: { name: string }[];
    };
    expect(onDemand.tools.map((tool) => tool.name)).toEqual([
      "find_tools",
      "call_tool",
    ]);
    const searched = (await rpc(pi, "tools/list")) as {
      tools: { name: string }[];
    };
    expect(searched.tools.length).toBeGreaterThan(10);
    const found = (await rpc(claude, "tools/call", {
      name: "call_tool",
      arguments: { name: "many__many_1", arguments: {} },
    })) as { content?: { text?: string }[]; isError?: boolean };
    expect(found.isError).toBeUndefined();
    expect(found.content?.[0]?.text).toBe("ran");
    const off = (await rpc(claude, "tools/call", {
      name: "few__few_10",
      arguments: {},
    })) as { isError?: boolean };
    expect(off.isError).toBe(true);
  });

  it("keeps an OAuth token out of the view and out of the session entry", async () => {
    const token = "oauth-access-token-secret-value";
    const header = "header-secret-value-xx";
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/upstream") && method === "GET") {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="http://127.0.0.1/meta"',
          },
        });
      }
      if (url.endsWith("/meta")) {
        return Response.json({
          authorization_servers: ["http://127.0.0.1/as"],
        });
      }
      if (url.includes("oauth-authorization-server")) {
        return Response.json({
          authorization_endpoint: "http://127.0.0.1/authorize",
          token_endpoint: "http://127.0.0.1/token",
        });
      }
      if (url.endsWith("/token")) {
        return Response.json({
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/upstream") && method === "POST") {
        seen.push(new Headers(init?.headers).get("authorization") ?? "");
        const body = JSON.parse(String(init?.body)) as {
          id?: number;
          method?: string;
        };
        const result =
          body.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "ping",
                    description: "ping",
                    inputSchema: { type: "object" },
                  },
                ],
              }
            : {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "up", version: "0" },
              };
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      }
      return new Response("missing", { status: 404 });
    };
    const wire = createWire();
    const mcp = await startMcp({
      store: database(),
      wire,
      fetch: fetchImpl,
      clock: new ManualClock(),
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    const added = await call<{ server: { id: string } }>(wire, "add", {
      name: "remote",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      headers: { "X-Api-Key": header },
      agents: ["alpha"],
    });
    const started = await call<{ authorizationUrl: string }>(wire, "login", {
      id: added.server.id,
    });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    await call(wire, "completeLogin", {
      id: added.server.id,
      callback: `http://127.0.0.1/callback?code=abc&state=${state}`,
    });
    const view = JSON.stringify(wire.snapshot("mcp"));
    expect(view).not.toContain(token);
    expect(view).not.toContain(header);
    expect(view).toContain("signed_in");
    const entry = JSON.stringify(mcp.serversFor("alpha", "claude"));
    expect(entry).not.toContain(token);
    expect(entry).not.toContain(header);
    await rpc(httpOf(mcp.serversFor("alpha", "claude")), "tools/list");
    expect(seen.some((value) => value === `Bearer ${token}`)).toBe(true);
    await call(wire, "logout", { id: added.server.id });
    const after = JSON.stringify(wire.snapshot("mcp"));
    expect(after).not.toContain(token);
    expect(after).toContain("needs_login");
  });
});

/** How long backend.ts waits for an answer on the SSE transport. */
const CALL_MS = 50_000;

/**
 * A server on the old SSE transport, as a fetch stand-in: one open GET carries the answers, and
 * every POST is answered on it at once, except the method told to hang.
 */
function ssePlatform(hangOn: string): {
  fetch: typeof fetch;
  posts: RequestInit[];
} {
  let send: (text: string) => void = () => undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      send = (text) => {
        controller.enqueue(encoder.encode(text));
      };
      send("event: endpoint\ndata: http://127.0.0.1/messages\n\n");
    },
  });
  const posts: RequestInit[] = [];
  const fake: typeof fetch = async (_input, init) => {
    if (init?.method !== "POST") {
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    posts.push(init);
    const message = JSON.parse(String(init.body)) as {
      id?: number;
      method?: string;
    };
    if (message.method === hangOn) {
      return new Promise<Response>((_resolve, reject) => {
        const giveUp = (): void => {
          reject(new DOMException("timed out", "TimeoutError"));
        };
        // A signal's own clock is the platform's, which a fake clock cannot reach: a request
        // sent with one is given up when the fake clock reaches how long it was given.
        init.signal?.addEventListener("abort", giveUp);
        if (init.signal !== undefined && init.signal !== null)
          setTimeout(giveUp, CALL_MS);
      });
    }
    if (message.id === undefined) {
      return new Response(null, { status: 202 });
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "old", version: "0" },
          }
        : message.method === "tools/list"
          ? {
              tools: [
                {
                  name: "ping",
                  description: "pings",
                  inputSchema: { type: "object" },
                },
              ],
            }
          : { content: [] };
    send(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
    );
    return new Response(null, { status: 202 });
  };
  return { fetch: fake, posts };
}

describe("a server on the old SSE transport", () => {
  it("gives up on a request its POST never answers, and leaves no refusal unseen", async () => {
    const platform = ssePlatform("tools/call");
    const catalog = new Catalog(database());
    catalog.add({
      name: "old",
      transport: "sse",
      url: "http://127.0.0.1/sse",
      agents: ["alpha"],
    });
    const pool = new BackendPool({
      catalog,
      oauth: new OAuth(platform.fetch),
      spawn: scripted().spawn,
      fetch: platform.fetch,
      clock: new ManualClock(),
      idleMs: IDLE_MS,
      cwd: "",
    });
    // Started and asked for its tools under the real clock: both are answered at once.
    const row = expectPresent(catalog.rows()[0]);
    await pool.use(row, (backend) => backend.list());
    const unseen: unknown[] = [];
    const listen = (error: unknown): void => {
      unseen.push(error);
    };
    process.on("unhandledRejection", listen);
    vi.useFakeTimers();
    let failure: McpFailure | undefined;
    try {
      void pool
        .use(row, (backend) => backend.call("ping", {}))
        .then(
          () => undefined,
          (error: McpFailure) => {
            failure = error;
          },
        );
      await vi.advanceTimersByTimeAsync(CALL_MS);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", listen);
      pool.stopAll();
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(unseen).toEqual([]);
    expect(failure).toMatchObject({ why: "timeout" });
    expect(platform.posts.at(-1)?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("OAuth concurrency and lifecycle safety", () => {
  function oauthMetadataFetch(handlers: {
    token?: (body: URLSearchParams) => Promise<Response> | Response;
    register?: (body: Record<string, unknown>) => Promise<Response> | Response;
    registrationEndpoint?: string;
  }): typeof fetch {
    return async (input, init) => {
      const url = String(input);
      if (url.endsWith("/upstream")) {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="http://127.0.0.1/meta"',
          },
        });
      }
      if (url.endsWith("/meta")) {
        return Response.json({
          authorization_servers: ["http://127.0.0.1/as"],
        });
      }
      if (url.includes("oauth-authorization-server")) {
        return Response.json({
          authorization_endpoint: "http://127.0.0.1/authorize",
          token_endpoint: "http://127.0.0.1/token",
          ...(handlers.registrationEndpoint === undefined
            ? {}
            : { registration_endpoint: handlers.registrationEndpoint }),
        });
      }
      if (url.endsWith("/register") && handlers.register !== undefined) {
        return handlers.register(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
      }
      if (url.endsWith("/token") && handlers.token !== undefined) {
        return handlers.token(
          new URLSearchParams(await new Response(init?.body).text()),
        );
      }
      return new Response("missing", { status: 404 });
    };
  }

  it("single-flights concurrent token refreshes so rotating refresh tokens are never wiped, and guards against logout during refresh (V-08)", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "rotator",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    const nowMs = 1_000_000;
    await catalog.setAuth(
      added.id,
      {
        accessToken: "access-1",
        refreshToken: "R1",
        expiresAt: nowMs + 1000,
        tokenEndpoint: "http://127.0.0.1/token",
        clientId: "yuki",
        resource: "http://127.0.0.1/upstream",
      },
      false,
    );

    let expectedRefresh = "R1";
    let tokenCalls = 0;
    let releaseRefresh!: () => void;
    let refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const oauth = new OAuth(
      oauthMetadataFetch({
        token: async (body) => {
          tokenCalls += 1;
          await refreshGate;
          if (body.get("refresh_token") !== expectedRefresh) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          expectedRefresh = "R2";
          return Response.json({
            access_token: "access-2",
            refresh_token: "R2",
            expires_in: 3600,
          });
        },
      }),
      () => nowMs,
    );

    const row = catalog.require(added.id);
    const p1 = oauth.token(catalog, row);
    const p2 = oauth.token(catalog, row);
    releaseRefresh();
    const [t1, t2] = await Promise.all([p1, p2]);
    expect(tokenCalls).toBe(1);
    expect(t1).toBe("access-2");
    expect(t2).toBe("access-2");
    expect(catalog.require(added.id).auth).toMatchObject({
      accessToken: "access-2",
      refreshToken: "R2",
    });
    expect(catalog.require(added.id).authRequired).toBe(false);

    // Logout while a refresh is in flight must never resurrect credentials.
    await catalog.setAuth(
      added.id,
      {
        accessToken: "access-2",
        refreshToken: "R2",
        expiresAt: nowMs + 1000,
        tokenEndpoint: "http://127.0.0.1/token",
        clientId: "yuki",
        resource: "http://127.0.0.1/upstream",
      },
      false,
    );
    let releaseSecond!: () => void;
    refreshGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const inflight = oauth.token(catalog, catalog.require(added.id));
    await oauth.logout(catalog, added.id);
    releaseSecond();
    expect(await inflight).toBeNull();
    expect(catalog.require(added.id).auth).toBeNull();
    oauth.close();
  });

  it("does not resurrect credentials when logout races with an in-flight #complete token exchange (V-09)", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "logout-race",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const oauth = new OAuth(
      oauthMetadataFetch({
        token: async () => {
          await exchangeGate;
          return Response.json({
            access_token: "resurrected-token",
            token_type: "Bearer",
          });
        },
      }),
    );
    try {
      const started = await oauth.begin(catalog, added.id);
      const state = new URL(started.authorizationUrl).searchParams.get("state");
      const finishing = oauth.finish(
        catalog,
        added.id,
        `http://127.0.0.1/callback?code=abc&state=${state}`,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      await oauth.logout(catalog, added.id);
      releaseExchange();
      await expect(finishing).rejects.toThrow(/did not complete/u);
      expect(catalog.require(added.id).auth).toBeNull();
      expect(oauth.signInOf(added.id)).toBeNull();
    } finally {
      oauth.close();
    }
  });

  it("deduplicates concurrent callbacks so a duplicate single-use auth code cannot clobber sign-in success (V-10)", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "dup-callback",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    let tokenCalls = 0;
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const oauth = new OAuth(
      oauthMetadataFetch({
        token: async () => {
          tokenCalls += 1;
          await exchangeGate;
          if (tokenCalls > 1) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({
            access_token: "good-token",
            token_type: "Bearer",
          });
        },
      }),
    );
    try {
      const started = await oauth.begin(catalog, added.id);
      const authorize = new URL(started.authorizationUrl);
      const state = authorize.searchParams.get("state");
      const callbackUrl = `http://127.0.0.1/callback?code=once&state=${state}`;
      const first = oauth.finish(catalog, added.id, callbackUrl);
      const second = oauth.finish(catalog, added.id, callbackUrl);
      releaseExchange();
      const results = await Promise.allSettled([first, second]);
      expect(results[0]?.status).toBe("fulfilled");
      expect(tokenCalls).toBe(1);
      expect(catalog.require(added.id).auth?.accessToken).toBe("good-token");
      expect(catalog.require(added.id).authRequired).toBe(false);
      expect(oauth.signInOf(added.id)).toBeNull();
    } finally {
      oauth.close();
    }
  });

  it("settles pending state and leaves waiting status when the loopback listener times out (V-41)", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "timeout-login",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    const oauth = new OAuth(oauthMetadataFetch({}), Date.now, 40);
    try {
      const started = await oauth.begin(catalog, added.id);
      expect(oauth.signInOf(added.id)).toEqual({ state: "waiting" });
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      expect(oauth.signInOf(added.id)).toMatchObject({
        state: "failed",
        detail: expect.stringContaining("timed out"),
      });
      const state = new URL(started.authorizationUrl).searchParams.get("state");
      await expect(
        oauth.finish(
          catalog,
          added.id,
          `http://127.0.0.1/callback?code=late&state=${state}`,
        ),
      ).rejects.toThrow(/start the sign-in again/u);
    } finally {
      oauth.close();
    }
  });

  it("preserves the live prior listener when a second begin() fails dynamic registration (V-42)", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "rebegin-fail",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    let registerCalls = 0;
    const oauth = new OAuth(
      oauthMetadataFetch({
        registrationEndpoint: "http://127.0.0.1/register",
        register: () => {
          registerCalls += 1;
          if (registerCalls === 1) {
            return Response.json({ client_id: "registered-1" });
          }
          return new Response("failed", { status: 500 });
        },
        token: () =>
          Response.json({
            access_token: "prior-still-works",
            token_type: "Bearer",
          }),
      }),
    );
    try {
      const first = await oauth.begin(catalog, added.id);
      const firstAuth = new URL(first.authorizationUrl);
      const redirect = firstAuth.searchParams.get("redirect_uri") ?? "";
      const state = firstAuth.searchParams.get("state") ?? "";

      await expect(oauth.begin(catalog, added.id)).rejects.toThrow(
        /refused to register/u,
      );
      expect(oauth.signInOf(added.id)).toEqual({ state: "waiting" });

      // The first loopback listener must still be open and able to complete sign-in.
      const res = await fetch(`${redirect}?code=ok&state=${state}`);
      expect(res.status).toBe(200);
      expect(catalog.require(added.id).auth?.accessToken).toBe(
        "prior-still-works",
      );
      expect(oauth.signInOf(added.id)).toBeNull();
    } finally {
      oauth.close();
    }
  });

  it("keeps rotating refresh tokens intact during a concurrent begin() and lets the login finish afterward", async () => {
    const catalog = new Catalog(database());
    const added = catalog.add({
      name: "refresh-during-begin",
      transport: "http",
      url: "http://127.0.0.1/upstream",
      agents: ["alpha"],
    });
    const nowMs = 1_000_000;
    await catalog.setAuth(
      added.id,
      {
        accessToken: "expired-access",
        refreshToken: "R1",
        expiresAt: nowMs + 5000,
        tokenEndpoint: "http://127.0.0.1/token",
        clientId: "yuki",
        resource: "http://127.0.0.1/upstream",
      },
      false,
    );
    const refreshGate = Promise.withResolvers<void>();
    const oauth = new OAuth(
      oauthMetadataFetch({
        token: async (body) => {
          if (body.get("grant_type") === "refresh_token") {
            await refreshGate.promise;
            return Response.json({
              access_token: "refreshed-access",
              refresh_token: "R2",
              expires_in: 3600,
            });
          }
          return Response.json({
            access_token: "fresh-login-access",
            refresh_token: "R3",
            expires_in: 3600,
          });
        },
      }),
      () => nowMs,
    );
    try {
      const refreshing = oauth.token(catalog, catalog.require(added.id));
      const started = await oauth.begin(catalog, added.id);
      refreshGate.resolve();
      expect(await refreshing).toBe("refreshed-access");
      expect(catalog.require(added.id).auth).toMatchObject({
        accessToken: "refreshed-access",
        refreshToken: "R2",
      });

      const state = new URL(started.authorizationUrl).searchParams.get("state");
      await oauth.finish(
        catalog,
        added.id,
        `http://127.0.0.1/callback?code=ok&state=${state}`,
      );
      expect(catalog.require(added.id).auth).toMatchObject({
        accessToken: "fresh-login-access",
        refreshToken: "R3",
      });
    } finally {
      oauth.close();
    }
  });
});

function httpOf(
  servers: readonly McpServer[],
): Extract<McpServer, { type: "http" }> {
  const found = servers.find(
    (server): server is Extract<McpServer, { type: "http" }> =>
      "type" in server && server.type === "http",
  );
  if (found === undefined) {
    throw new Error("no hub entry");
  }
  return found;
}

async function ids(wire: WireTransport): Promise<string[]> {
  const snap = wire.snapshot("mcp");
  const list = snap?.sections.list as { id: string }[];
  return list.map((item) => item.id);
}
