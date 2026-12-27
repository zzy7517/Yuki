/**
 * The host's MCP catalog as the library page uses it: each server asked for its tools and what
 * is said of how that went; the tools of one, with their switches; a saved value that is never
 * sent back; what a server is for, said to the models that reach it; the servers the runtimes
 * keep of their own, read and brought in; the sign-in's own way back; and Discover.
 */
import type { CallFrame } from "@yuki/client-wire-proto";
import type {
  McpMarketView,
  McpServerView,
  McpToolView,
} from "@yuki/client-contracts";
import type { McpServer } from "@botiverse/oar";
import { PassThrough } from "node:stream";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import type {
  Clock,
  McpChild,
  SpawnSpec,
  Spawner,
  RemoteTool,
} from "@yuki/machine-library/mcp/backend";
import { FrameReader, encodeFrame } from "@yuki/machine-library/mcp/frame";
import { startMcp } from "@yuki/machine-library/mcp";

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
  wait(): { cancel(): void } {
    return { cancel: () => undefined };
  }
  advance(ms: number): void {
    this.now += ms;
  }
}

function tools(count: number, prefix = "tool"): RemoteTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}_${index + 1}`,
    description: `does ${prefix} ${index + 1}`,
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
  }));
}

/** How a fake server answers. */
interface Script {
  tools?: RemoteTool[];
  /** It stops with this code as soon as it is spoken to. */
  exit?: number;
  /** The system's code for not being started at all. */
  problem?: string;
  stderr?: string;
  /** What it says of itself when asked. */
  instructions?: string;
}

/** Servers that answer as told, by command; counts what was started. */
function scripted(): {
  spawn: Spawner;
  spawns: () => number;
  set: (command: string, script: Script) => void;
} {
  let spawns = 0;
  const byCommand = new Map<string, Script>();
  const spawn: Spawner = (spec: SpawnSpec): McpChild => {
    spawns += 1;
    const script = byCommand.get(spec.command) ?? {};
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const reader = new FrameReader();
    stdin.on("data", (chunk: Buffer) => {
      for (const message of reader.push(chunk)) {
        const rpc = message as { id?: number; method?: string };
        // One that could not be started says nothing at all.
        if (rpc.id === undefined || script.problem !== undefined) {
          continue;
        }
        if (script.exit !== undefined) {
          stderr.write(script.stderr ?? "");
          stdout.end();
          return;
        }
        const result =
          rpc.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "fake", version: "0" },
                ...(script.instructions === undefined
                  ? {}
                  : { instructions: script.instructions }),
              }
            : rpc.method === "tools/list"
              ? { tools: script.tools ?? [] }
              : { content: [{ type: "text", text: "ran" }] };
        stdout.write(encodeFrame({ jsonrpc: "2.0", id: rpc.id, result }));
      }
    });
    return {
      stdin,
      stdout,
      stderr,
      kill: () => {
        stdout.end();
      },
      onExit: (cb) => {
        if (script.problem !== undefined) {
          setImmediate(() => {
            cb(null, script.problem);
          });
        } else {
          stdout.on("close", () => {
            cb(script.exit ?? 0);
          });
        }
      },
    };
  };
  return {
    spawn,
    spawns: () => spawns,
    set: (command, script) => {
      byCommand.set(command, script);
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
): Promise<Record<string, unknown>> {
  const res = await fetch(entry.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(entry.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
  const body = (await res.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (body.error !== undefined) {
    throw new Error(body.error.message ?? "rpc");
  }
  return (body.result ?? {}) as Record<string, unknown>;
}

function httpOf(
  servers: readonly McpServer[],
): Extract<McpServer, { type: "http" }> {
  const found = servers.find(
    (server): server is Extract<McpServer, { type: "http" }> =>
      "url" in server && server.type === "http",
  );
  if (found === undefined) {
    throw new Error("no hub entry");
  }
  return found;
}

/** The catalog as a page sees it now. */
const views = (wire: WireTransport): McpServerView[] =>
  (wire.snapshot("mcp")?.sections.list ?? []) as McpServerView[];
const named = (wire: WireTransport, name: string): McpServerView => {
  const one = views(wire).find((server) => server.name === name);
  if (one === undefined) {
    throw new Error(`no server named ${name}`);
  }
  return one;
};

/** What is said of how a server's last check went, where it did not go well. */
function saidOf(server: McpServerView | undefined): string {
  const health = server?.health;
  return health !== null && health !== undefined && health.state !== "ok"
    ? health.detail
    : "";
}

/** Add a command server ticked for one agent; its view. */
async function add(
  wire: WireTransport,
  args: Record<string, unknown>,
): Promise<McpServerView> {
  return (
    await call<{ server: McpServerView }>(wire, "add", {
      transport: "stdio",
      agents: ["alpha"],
      ...args,
    })
  ).server;
}

const running: { stop: () => Promise<void> }[] = [];
const folders: string[] = [];

afterEach(async () => {
  const all = running.splice(0);
  for (const one of all) {
    await one.stop();
  }
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function emptyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-mcp-empty-home-"));
  folders.push(dir);
  return dir;
}

describe("asking servers for their tools", () => {
  it("says of each how it went, in the words of why; a session's listing counts too; the tools come with their switches", async () => {
    const wire = createWire();
    const fake = scripted();
    fake.set("good", {
      tools: tools(3, "good"),
      instructions: "I echo things. And more.",
    });
    fake.set("boom", { exit: 1, stderr: "Error: cannot read config" });
    fake.set("nowhere", { problem: "ENOENT" });
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock: new ManualClock(),
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    const good = await add(wire, { name: "good", command: "good" });
    const boom = await add(wire, { name: "boom", command: "boom" });
    await add(wire, { name: "nowhere", command: "nowhere" });
    // Nothing is started until asked.
    expect(fake.spawns()).toBe(0);
    expect(good).toMatchObject({
      health: null,
      checking: false,
      running: false,
    });

    const asked = await call<{ servers: McpServerView[] }>(wire, "check", {});
    const byName = new Map(
      asked.servers.map((server) => [server.name, server]),
    );
    expect(fake.spawns()).toBe(3);
    expect(byName.get("good")).toMatchObject({
      running: true,
      checking: false,
      retryAt: null,
      health: { state: "ok", tools: 3, name: "fake", version: "0" },
    });
    // Stopped with a code, and what it wrote on its way out.
    expect(byName.get("boom")).toMatchObject({
      running: false,
      health: { state: "error", why: "exited", code: 1 },
    });
    expect(saidOf(byName.get("boom"))).toContain("cannot read config");
    expect(byName.get("nowhere")?.health).toMatchObject({
      state: "error",
      why: "notfound",
    });
    // What did not go well is to be asked again, after a wait.
    for (const name of ["boom", "nowhere"]) {
      const retry = byName.get(name)?.retryAt;
      expect(typeof retry).toBe("number");
      expect(retry as number).toBeGreaterThan(Date.now());
    }

    // The tools of one, each with whether it is off; a switch is a write of the row's own.
    await call(wire, "update", { id: good.id, disabledTools: ["good_2"] });
    expect(
      await call<{ tools: McpToolView[] }>(wire, "tools", { id: good.id }),
    ).toMatchObject({
      health: { state: "ok" },
      tools: [
        { name: "good_1", description: "does good 1", off: false },
        { name: "good_2", description: "does good 2", off: true },
        { name: "good_3", description: "does good 3", off: false },
      ],
    });
    // What was found is kept while the server is the same: ticks and switches change none of it.
    expect(named(wire, "good").health?.state).toBe("ok");
    // Another command is another server.
    await call(wire, "update", { id: good.id, args: ["--other"] });
    expect(named(wire, "good").health).toBeNull();

    // A session lists what a server has: that is a check that went well, and it is not asked again.
    fake.set("late", { tools: tools(1, "late") });
    await add(wire, { name: "late", command: "late" });
    const listed = await rpc(
      httpOf(mcp.serversFor("alpha", "claude")),
      "tools/list",
    );
    expect(JSON.stringify(listed)).toContain("late__late_1");
    expect(named(wire, "late")).toMatchObject({
      health: { state: "ok", tools: 1 },
      retryAt: null,
    });

    // Reconnect starts it again and asks again.
    const before = fake.spawns();
    expect(
      (
        await call<{ health: McpHealthLike }>(wire, "reconnect", {
          id: boom.id,
        })
      ).health,
    ).toMatchObject({ state: "error", why: "exited", code: 1 });
    expect(fake.spawns()).toBe(before + 1);

    // A value the row keeps is not in what is said of a failure.
    fake.set("leaky", {
      exit: 1,
      stderr: "failed with token s3cret-value-12345",
    });
    await add(wire, {
      name: "leaky",
      command: "leaky",
      env: { TOKEN: "s3cret-value-12345" },
    });
    await call(wire, "check", { ids: [named(wire, "leaky").id] });
    expect(saidOf(named(wire, "leaky"))).toContain("failed with token");
    expect(saidOf(named(wire, "leaky"))).not.toContain("s3cret-value-12345");
    expect(JSON.stringify(wire.snapshot("mcp"))).not.toContain(
      "s3cret-value-12345",
    );
  });

  it("keeps what was saved under a name whose value comes back as null, and tells the models what a server is for", async () => {
    const wire = createWire();
    const fake = scripted();
    fake.set("echo", { tools: tools(1) });
    // More tools than are listed at once, so that searching them is a tool of its own.
    fake.set("quiet", {
      tools: tools(11),
      instructions: "I echo things. And more.",
    });
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock: new ManualClock(),
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    const echo = await add(wire, {
      name: "echo",
      command: "echo",
      env: { A: "one" },
      about: "Up-to-date documentation",
      direct: true,
    });
    await add(wire, { name: "quiet", command: "quiet" });
    const loud = await add(wire, {
      name: "loud",
      command: "quiet",
      about: "Loudly",
    });
    // A direct command's entry carries its environment: what the row keeps.
    const entry = () =>
      mcp
        .serversFor("alpha", "claude")
        .find((server) => server.name === "echo");
    expect(entry()).toMatchObject({ env: { A: "one" } });
    // `null` keeps the saved value; a new name is saved; what is not sent is dropped.
    await call(wire, "update", { id: echo.id, env: { A: null, B: "two" } });
    expect(entry()).toMatchObject({ env: { A: "one", B: "two" } });
    await call(wire, "update", { id: echo.id, env: { B: "two" } });
    expect(entry()).toMatchObject({ env: { B: "two" } });
    expect(named(wire, "echo")).toMatchObject({
      envNames: ["B"],
      about: "Up-to-date documentation",
      hasEnv: true,
    });
    // A value is never in what a page is sent.
    expect(JSON.stringify(wire.snapshot("mcp"))).not.toContain("two");

    // What a model is told as its session opens: each shared server's line, and no waiting for
    // any server to start (a direct one is the session's own to start, and is not named here).
    expect(fake.spawns()).toBe(0);
    const initialized = await rpc(
      httpOf(mcp.serversFor("alpha", "claude")),
      "initialize",
    );
    expect(String(initialized.instructions ?? "")).toContain("Loudly");
    expect(String(initialized.instructions ?? "")).not.toContain(
      "Up-to-date documentation",
    );
    // Once a server said what it is for, that is said too where its tools are searched: its first sentence.
    const listed = await rpc(
      httpOf(mcp.serversFor("alpha", "claude")),
      "tools/list",
    );
    const searching = (
      listed.tools as { name: string; description: string }[]
    ).find((tool) => tool.name === "find_tools");
    expect(searching?.description ?? "").toContain("I echo things.");
    expect(searching?.description ?? "").not.toContain("And more.");
    expect(named(wire, "quiet")).toMatchObject({ health: { state: "ok" } });
    // A line cleared is nothing said.
    await call(wire, "update", { id: loud.id, about: null });
    expect(named(wire, "loud").about).toBeNull();
    const again = await rpc(
      httpOf(mcp.serversFor("alpha", "claude")),
      "initialize",
    );
    expect(String(again.instructions ?? "")).not.toContain("Loudly");
  });
});

describe("the servers the runtimes have of their own", () => {
  it("keeps a moved configuration visible and lets the user retry removal from the original location", async () => {
    const home = emptyHome();
    const env: Record<string, string> = {};
    const wire = createWire();
    const mcp = await startMcp({ store: database(), home, env, wire });
    running.push(mcp);
    const added = await add(wire, {
      name: "github",
      command: "from-yuki",
      agents: ["runtime:claude"],
    });
    expect(added.syncedRuntimes).toEqual(["claude"]);
    const other = emptyHome();
    const userFile = join(other, ".claude.json");
    const user = JSON.stringify({
      mcpServers: { github: { command: "from-user" } },
    });
    writeFileSync(userFile, user);
    env.CLAUDE_CONFIG_DIR = other;
    expect(mcp.list()).toMatchObject([
      {
        id: added.id,
        syncedRuntimes: [],
        diffRuntimes: [
          { runtime: "claude", file: userFile, command: "from-user" },
        ],
      },
    ]);
    await expect(call(wire, "remove", { id: added.id })).rejects.toThrow();
    const retained = mcp.list();
    expect(retained).toMatchObject([{ id: added.id }]);
    expect(retained[0]?.syncErrors?.claude).toBeTypeOf("string");
    expect(readFileSync(userFile, "utf8")).toBe(user);
    delete env.CLAUDE_CONFIG_DIR;
    await call(wire, "remove", { id: added.id });
    expect(mcp.list()).toEqual([]);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).not.toContain(
      "github",
    );
  });

  it("merges native runtime servers into the unified list and syncs cross-runtime directly via update without deleting user-owned configs", async () => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-home-"));
    folders.push(home);
    const claude = join(home, ".claude.json");
    const codex = join(home, ".codex", "config.toml");
    writeFileSync(
      claude,
      JSON.stringify({
        mcpServers: {
          linear: {
            command: "npx",
            args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"],
          },
          shared: { command: "npx", args: ["-y", "@scope/shared"] },
          keyed: {
            command: "keyed",
            args: [],
            env: { TOKEN: "never-shown-value-9" },
          },
        },
      }),
    );
    mkdirSync(join(home, ".codex"));
    const codexText = [
      'model = "x"',
      "",
      "[mcp_servers.shared]",
      'command = "npx"',
      'args = ["-y", "@scope/shared"]',
      "",
      "[mcp_servers.fetch]",
      'command = "uvx"',
      'args = ["mcp-server-fetch"]',
      "",
    ].join("\n");
    writeFileSync(codex, codexText);
    const wire = createWire();
    const agentList = [
      { id: "ada", runtime: "claude" },
      { id: "bob", runtime: "codex" },
      { id: "pia", runtime: "pi" },
    ];
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: scripted().spawn,
      clock: new ManualClock(),
      home,
      env: {},
      agents: {
        list: () => agentList as never,
        get: (id) => agentList.find((one) => one.id === id) as never,
      },
    });
    running.push(mcp);
    const list = () =>
      (wire.snapshot("mcp")?.sections.list ?? []) as McpServerView[];
    const first = list();
    const linear = first.find((one) => one.name === "linear");
    const shared = first.find((one) => one.name === "shared");
    const fetcher = first.find((one) => one.name === "fetch");
    const keyed = first.find((one) => one.name === "keyed");

    // All native servers appear directly in the single unified list.
    expect(linear).toMatchObject({
      origin: "native",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"],
      nativeRuntimes: [{ runtime: "claude", file: claude, name: "linear" }],
    });
    expect(shared?.nativeRuntimes).toEqual([
      { runtime: "claude", file: claude, name: "shared" },
      { runtime: "codex", file: codex, name: "shared" },
    ]);
    expect(fetcher).toMatchObject({
      origin: "native",
      command: "uvx",
      args: ["mcp-server-fetch"],
    });
    // Native owners are lit in `agents` right away.
    expect(linear?.agents).toContain("runtime:claude");
    expect(linear?.agents).toContain("ada");
    expect(shared?.agents).toContain("runtime:claude");
    expect(shared?.agents).toContain("runtime:codex");
    // Secrets never leave the host.
    expect(JSON.stringify(first)).not.toContain("never-shown-value-9");
    expect(keyed?.envNames).toEqual(["TOKEN"]);

    // Adding a catalog row with the same launch merges with the native entry (no duplicate row).
    await add(wire, {
      name: "mine",
      command: "uvx",
      args: ["mcp-server-fetch"],
    });
    expect(list().filter((one) => one.command === "uvx")).toHaveLength(1);
    expect(named(wire, "mine").nativeRuntimes).toEqual([
      { runtime: "codex", file: codex, name: "fetch" },
    ]);

    // Directly share `keyed` (from Claude) to Pi by calling `update` on its native id!
    if (keyed === undefined) {
      throw new Error("keyed was not listed");
    }
    const sharedOut = await call<{ server: McpServerView }>(wire, "update", {
      id: keyed.id,
      agents: ["runtime:claude", "runtime:pi"],
    });
    expect(sharedOut.server).toMatchObject({
      origin: "catalog",
      name: "keyed",
      envNames: ["TOKEN"],
      syncedRuntimes: ["pi"],
    });
    expect(JSON.stringify(wire.snapshot("mcp"))).not.toContain(
      "never-shown-value-9",
    );
    // Pi's native mcp.json received the synced server with its env preserved on the host.
    const piFile = join(home, ".pi", "agent", "mcp.json");
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers.keyed).toEqual({
      command: "keyed",
      args: [],
      env: { TOKEN: "never-shown-value-9" },
    });

    // Unchecking Pi removes ONLY Yuki's entry in Pi's mcp.json and leaves Claude's original intact.
    const unshared = await call<{ server: McpServerView }>(wire, "update", {
      id: sharedOut.server.id,
      agents: ["runtime:claude"],
    });
    expect(unshared.server.syncedRuntimes).toEqual([]);
    expect(
      JSON.parse(readFileSync(piFile, "utf8")).mcpServers.keyed,
    ).toBeUndefined();
    expect(readFileSync(claude, "utf8")).toContain('"keyed"');
    expect(readFileSync(codex, "utf8")).toBe(codexText);
  });

  it("publishes unread configuration files in the mcp target while listing servers parsed before the error", async () => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-home-"));
    folders.push(home);
    mkdirSync(join(home, ".codex"));
    const codex = join(home, ".codex", "config.toml");
    writeFileSync(
      codex,
      [
        "[mcp_servers.whole]",
        'command = "uvx"',
        "",
        "[mcp_servers.cut]",
        'command = "npx"',
        'args = ["unterminated',
      ].join("\n"),
    );
    const wire = createWire();
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: scripted().spawn,
      clock: new ManualClock(),
      home,
      env: {},
    });
    running.push(mcp);
    const snap = wire.snapshot("mcp");
    const servers = (snap?.sections.list ?? []) as McpServerView[];
    const unread = (snap?.sections.unread ?? []) as {
      runtime: string;
      file: string;
    }[];
    expect(servers.map((one) => [one.name, one.command])).toEqual([
      ["whole", "uvx"],
    ]);
    expect(unread).toEqual([{ runtime: "codex", file: codex }]);
  });

  it("does not mark an agent on another machine as owning a server found on the primary machine", async () => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-home-"));
    folders.push(home);
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          linear: {
            command: "npx",
            args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"],
          },
        },
      }),
    );
    const wire = createWire();
    const agentList = [
      { id: "ada", runtime: "claude", machineId: null },
      { id: "far", runtime: "claude", machineId: "there" },
    ];
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: scripted().spawn,
      clock: new ManualClock(),
      home,
      env: {},
      primary: "here",
      agents: {
        list: () => agentList as never,
        get: (id) => agentList.find((one) => one.id === id) as never,
      },
    });
    running.push(mcp);
    const list = (wire.snapshot("mcp")?.sections.list ?? []) as McpServerView[];
    expect(list).toHaveLength(1);
    expect(list[0]?.agents).toContain("ada");
    expect(list[0]?.agents).not.toContain("far");
  });

  it("merges same-name servers with differing runtime configs into one view with diffRuntimes, protects differing configs, and coalesces check pushes", async () => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-diff-"));
    folders.push(home);
    const claudeFile = join(home, ".claude.json");
    const codexFile = join(home, ".codex", "config.toml");
    const cursorFile = join(home, ".cursor", "mcp.json");
    writeFileSync(
      claudeFile,
      JSON.stringify({
        mcpServers: {
          "postgres-core": {
            command: "npx",
            args: [
              "-y",
              "@modelcontextprotocol/server-postgres",
              "postgresql://db/core",
            ],
          },
        },
      }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    const codexOriginal = [
      '[mcp_servers."postgres-core"]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-postgres", "postgresql://db/codex-only"]',
      'env = { DB_PASS = "super-secret-codex-pass" }',
      "",
    ].join("\n");
    writeFileSync(codexFile, codexOriginal);
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      cursorFile,
      JSON.stringify({
        mcpServers: {
          "postgres-core": {
            command: "npx",
            args: [
              "-y",
              "@modelcontextprotocol/server-postgres",
              "postgresql://db/core",
            ],
          },
        },
      }),
    );

    const wire = createWire();
    const pushedFrames: unknown[] = [];
    wire.attachSink(({ frame }) => {
      pushedFrames.push(frame);
    });
    const fake = scripted();
    fake.set("s1", { tools: tools(1, "s1") });
    fake.set("s2", { tools: tools(1, "s2") });
    fake.set("s3", { tools: tools(1, "s3") });

    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: fake.spawn,
      clock: new ManualClock(),
      home,
      env: {},
    });
    running.push(mcp);

    const list = () =>
      (wire.snapshot("mcp")?.sections.list ?? []) as McpServerView[];
    // Exactly ONE `postgres-core` entry (no duplicates), with Claude + Cursor active and Codex in `diffRuntimes`.
    expect(list().filter((one) => one.name === "postgres-core")).toHaveLength(
      1,
    );
    const pg = named(wire, "postgres-core");
    expect(pg.origin).toBe("native");
    expect(pg.nativeRuntimes?.map((n) => n.runtime)).toEqual([
      "claude",
      "cursor",
    ]);
    expect(pg.agents).toContain("runtime:claude");
    expect(pg.agents).toContain("runtime:cursor");
    expect(pg.agents).not.toContain("runtime:codex");
    expect(pg.diffRuntimes).toEqual([
      {
        runtime: "codex",
        file: codexFile,
        name: "postgres-core",
        transport: "stdio",
        command: "npx",
        args: [
          "-y",
          "@modelcontextprotocol/server-postgres",
          "postgresql://db/codex-only",
        ],
        url: null,
        envNames: ["DB_PASS"],
        headerNames: [],
      },
    ]);
    // Codex secret env values never leave the host.
    expect(JSON.stringify(wire.snapshot("mcp"))).not.toContain(
      "super-secret-codex-pass",
    );

    // Sharing `postgres-core` to Pi promotes it, writes Pi's config, leaves Codex untouched, and produces zero syncErrors.
    const promoted = await call<{ server: McpServerView }>(wire, "update", {
      id: pg.id,
      agents: ["runtime:claude", "runtime:cursor", "runtime:pi"],
    });
    expect(promoted.server.origin).toBe("catalog");
    expect(promoted.server.syncedRuntimes).toEqual(["pi"]);
    expect(promoted.server.syncErrors).toBeUndefined();
    expect(promoted.server.diffRuntimes?.map((d) => d.runtime)).toEqual([
      "codex",
    ]);
    expect(list().filter((one) => one.name === "postgres-core")).toHaveLength(
      1,
    );
    expect(readFileSync(codexFile, "utf8")).toBe(codexOriginal);

    // Subscribed client receives coalesced paced pushes during multi-server `mcp.check` rather than one flush per check start/end.
    await add(wire, { name: "s1", command: "s1" });
    await add(wire, { name: "s2", command: "s2" });
    await add(wire, { name: "s3", command: "s3" });
    wire.subscribe(1, "mcp");
    pushedFrames.length = 0;
    await call(wire, "check", {});
    // Three checks trigger 1 start + 3 finishes = 4 `checks.moved()` calls; paced `wire.push` coalesces them to <= 2 frames immediately.
    expect(pushedFrames.length).toBeLessThanOrEqual(2);
    wire.unsubscribe(1, "mcp");
  });

  it("keeps differing native entries visible when another catalog row matches by launch under a different name, and avoids conflict traps when editing a native server's command", async () => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-rename-diff-"));
    folders.push(home);
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "postgres-core": {
            command: "npx",
            args: ["-y", "@mcp/postgres", "postgresql://db/a"],
          },
          "edit-me": {
            command: "old-cmd",
            args: ["--v1"],
          },
        },
      }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        '[mcp_servers."postgres-core"]',
        'command = "npx"',
        'args = ["-y", "@mcp/postgres", "postgresql://db/b"]',
        "",
      ].join("\n"),
    );

    const wire = createWire();
    const mcp = await startMcp({
      store: database(),
      wire,
      spawn: scripted().spawn,
      clock: new ManualClock(),
      home,
      env: {},
    });
    running.push(mcp);

    // Adding a catalog server with a DIFFERENT name (`postgres-a`) that matches Claude's launch
    // consumes only Claude's `postgres-core` and leaves Codex's differing `postgres-core` intact!
    await add(wire, {
      name: "postgres-a",
      command: "npx",
      args: ["-y", "@mcp/postgres", "postgresql://db/a"],
      agents: [],
    });
    const pgA = named(wire, "postgres-a");
    expect(pgA.nativeRuntimes?.map((n) => n.runtime)).toEqual(["claude"]);
    expect(pgA.diffRuntimes).toBeUndefined();
    // Codex's `postgres-core` is STILL present as its own native row and can be promoted!
    const codexPg = named(wire, "postgres-core");
    expect(codexPg.origin).toBe("native");
    expect(codexPg.nativeRuntimes?.map((n) => n.runtime)).toEqual(["codex"]);
    expect(codexPg.args).toEqual(["-y", "@mcp/postgres", "postgresql://db/b"]);
    const promotedCodex = await call<{ server: McpServerView }>(
      wire,
      "update",
      { id: codexPg.id, agents: ["runtime:codex", "runtime:pi"] },
    );
    expect(promotedCodex.server.syncedRuntimes).toEqual(["pi"]);

    // Editing a native server's command on promotion drops the now-differing original runtime
    // from `agents` instead of trapping the user in a permanent syncError conflict.
    const editMe = named(wire, "edit-me");
    const edited = await call<{ server: McpServerView }>(wire, "update", {
      id: editMe.id,
      command: "new-cmd",
      args: ["--v2"],
      agents: ["runtime:claude"],
    });
    expect(edited.server.syncErrors).toBeUndefined();
    expect(edited.server.diffRuntimes?.map((d) => d.runtime)).toEqual([
      "claude",
    ]);
    expect(edited.server.agents).not.toContain("runtime:claude");

    // Editing an ALREADY-promoted catalog server whose runtime was previously native also strips
    // the now-differing runtime cleanly instead of producing a permanent `syncErrors` conflict.
    const pgCatalog = named(wire, "postgres-core");
    const editedCatalog = await call<{ server: McpServerView }>(
      wire,
      "update",
      {
        id: pgCatalog.id,
        command: "npx",
        args: ["-y", "@mcp/postgres", "postgresql://db/c"],
        agents: ["runtime:codex", "runtime:pi"],
      },
    );
    expect(editedCatalog.server.syncErrors).toBeUndefined();
    // Both Claude (`db/a`) and Codex (`db/b`) now differ from catalog `postgres-core` (`db/c`).
    expect(editedCatalog.server.diffRuntimes?.map((d) => d.runtime)).toEqual([
      "claude",
      "codex",
    ]);
    expect(editedCatalog.server.agents).toEqual(["runtime:pi"]);

    // Two differently-named servers with the same command/args but different `env` are NOT merged.
    await add(wire, {
      name: "postgres-staging",
      command: "npx",
      args: ["-y", "@mcp/postgres", "postgresql://db/a"],
      env: { DATABASE_URL: "staging" },
      agents: [],
    });
    expect(named(wire, "postgres-staging").nativeRuntimes).toEqual([]);
  });
});

describe("the sign-in", () => {
  it("waits for the browser on a loopback address of its own, and is signed in when it comes back there", async () => {
    const token = "oauth-access-token-secret-value";
    const fetchImpl: typeof fetch = async (input) => {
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
        });
      }
      if (url.endsWith("/token")) {
        return Response.json({ access_token: token, token_type: "Bearer" });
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
    const added = await add(wire, {
      name: "remote",
      transport: "http",
      command: null,
      url: "http://127.0.0.1/upstream",
    });
    const started = await call<{ authorizationUrl: string }>(wire, "login", {
      id: added.id,
    });
    const authorize = new URL(started.authorizationUrl);
    const back = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    expect(back.hostname).toBe("127.0.0.1");
    expect(back.pathname).toBe("/callback");
    expect(named(wire, "remote").signIn).toEqual({ state: "waiting" });
    // The browser comes back with the provider's answer, to the host itself.
    const came = await fetch(
      `${back.origin}${back.pathname}${back.search}${back.search ? "&" : "?"}code=abc&state=${authorize.searchParams.get("state")}`,
    );
    expect([200, 302]).toContain(came.status);
    // Said on the row, with nothing of the token.
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(named(wire, "remote")).toMatchObject({
      auth: "signed_in",
      signIn: null,
    });
    expect(JSON.stringify(wire.snapshot("mcp"))).not.toContain(token);
    expect(mcp.list().length).toBe(1);
  });
});

describe("Discover", () => {
  it("names a few servers before anything is searched, and asks the Registry only for a search; each says whether the catalog has it", async () => {
    const asked: string[] = [];
    let fail = false;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      asked.push(url);
      if (fail) {
        return new Response("down", { status: 500 });
      }
      return Response.json({
        servers: [
          {
            server: {
              name: "io.github.example/pdfs",
              title: "PDFs",
              description: "Read PDFs",
              repository: { url: "https://github.com/example/mcp" },
              version: "1",
              packages: [
                {
                  registryType: "npm",
                  identifier: "mcp-pdf",
                  version: "1.0.0",
                  transport: { type: "stdio" },
                  runtimeArguments: [],
                  packageArguments: [],
                },
              ],
            },
          },
          // One this host cannot start as the Registry writes it.
          {
            server: {
              name: "io.github.example/odd",
              packages: [{ registryType: "nuget", identifier: "x" }],
            },
          },
        ],
      });
    };
    const wire = createWire();
    const mcp = await startMcp({
      store: database(),
      wire,
      fetch: fetchImpl,
      clock: new ManualClock(),
      registry: "https://registry.test/v0/servers",
      home: emptyHome(),
      env: {},
    });
    running.push(mcp);
    await add(wire, {
      name: "context7",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    // The host's own few, and nothing asked.
    const most = await call<{ servers: McpMarketView[]; error: string | null }>(
      wire,
      "market",
      {},
    );
    expect(most.error).toBeNull();
    expect(most.servers.length).toBeGreaterThanOrEqual(10);
    expect(most.servers.every((server) => server.featured)).toBe(true);
    expect(
      most.servers.find((server) => server.name === "context7"),
    ).toMatchObject({
      have: "context7",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    expect(asked).toEqual([]);
    // A search: the Registry is asked, and what it says is turned into what fills the form.
    const found = await call<{
      servers: McpMarketView[];
      error: string | null;
    }>(wire, "market", { query: "pdf" });
    expect(asked).toEqual([
      "https://registry.test/v0/servers?search=pdf&version=latest&limit=100",
    ]);
    expect(found.error).toBeNull();
    // The host's own few that match the words come first; those that do not are not listed.
    expect(found.servers.map((server) => server.name)).toEqual(["pdfs"]);
    expect(found.servers[0]).toMatchObject({
      id: "io.github.example/pdfs",
      name: "pdfs",
      title: "PDFs",
      description: "Read PDFs",
      publisher: "example",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-pdf@1.0.0"],
      env: [],
      have: null,
      featured: false,
    });
    // The Registry's part missing: said, and the host's own few still there.
    fail = true;
    const broken = await call<{
      servers: McpMarketView[];
      error: string | null;
    }>(wire, "market", { query: "github" });
    expect(broken.error).toContain("did not answer");
    expect(broken.servers.map((server) => server.name)).toContain("github");
    expect(broken.servers.some((server) => server.name === "pdfs")).toBe(false);
  });
});

interface McpHealthLike {
  state: string;
  why?: string;
  code?: number;
  detail?: string;
}
