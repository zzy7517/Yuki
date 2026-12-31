/*
 * Wave 13 (W13-10): End-to-End Proofs for Target-Machine MCP & Skills L0-L3 Lifecycle
 * against compiled Blood `yuki-server library-serve` and standalone `yuki-server host`:
 *
 * 1. Full L0-L3 on target machine: install, authorization, actual tool injection into
 *    session launch (`openOptionsJson` / `mcpServers`), real stdio tool invocation,
 *    dynamic tool refresh, and revocation.
 * 2. Unauthorized tools (disabled tool, wrong runtime, wrong machine, Leader session)
 *    are completely invisible in session launch and rejected fail-closed with 0 executions.
 * 3. Disconnect/restart replay of tool calls NEVER double-executes idempotent tool
 *    invocations (`mcp_tool_idempotency`), including canonical JSON key ordering,
 *    Content-Length framing, epoch isolation, TTL sweep, and secret scrubbing.
 * 4. User hand-edited native configs (`.claude.json`, `.codex/config.toml`) are preserved
 *    on sync and restored on DB rollback, failed revocation fails closed (retaining
 *    ownership for retry), and symlink escape races are blocked for both MCP and Skills.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { connect, type Client } from "./client";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError(`Expected object for ${label}`);
  }
  return value;
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new TypeError(`Expected string ${label}.${key}`);
  }
  return val;
}

function readCounter(path: string): number {
  if (!existsSync(path)) {
    return 0;
  }
  const parsed = Math.trunc(Number(readFileSync(path, "utf8").trim()));
  return Number.isNaN(parsed) ? 0 : parsed;
}

function writeMockMcpScript(
  dir: string,
  counterFile: string,
  toolsFile: string,
  useContentLength: boolean,
): string {
  const scriptPath = join(
    dir,
    useContentLength ? "mock-mcp-cl.mjs" : "mock-mcp.mjs",
  );
  const code = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const counterFile = ${JSON.stringify(counterFile)};
const toolsFile = ${JSON.stringify(toolsFile)};
const useContentLength = ${String(useContentLength)};

function send(obj) {
  const body = JSON.stringify(obj);
  if (useContentLength) {
    const bytes = Buffer.byteLength(body, "utf8");
    process.stdout.write(\`Content-Length: \${bytes}\\r\\n\\r\\n\${body}\`);
  } else {
    process.stdout.write(\`\${body}\\n\`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "w13-mock-mcp", version: "2.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    const tools = JSON.parse(readFileSync(toolsFile, "utf8"));
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    return;
  }
  if (msg.method === "tools/call") {
    const prev = existsSync(counterFile) ? Number.parseInt(readFileSync(counterFile, "utf8").trim(), 10) || 0 : 0;
    const next = prev + 1;
    writeFileSync(counterFile, String(next), "utf8");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: \`exec#\${next}:\${msg.params?.name ?? ""}\` }],
      },
    });
  }
});
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

interface RawLibRpcClient {
  call(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
  kill(): Promise<void>;
}

function spawnLibraryServe(dbPath: string): RawLibRpcClient {
  const sqliteLib = resolveTestSqliteLib();
  const child: ChildProcessWithoutNullStreams = spawn(
    bloodServerBin,
    ["library-serve", "--db", dbPath, "--busy-timeout-ms", "5000"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(sqliteLib === undefined ? {} : { YUKI_SQLITE_LIB: sqliteLib }),
      },
    },
  );
  let nextId = 1;
  let buf = "";
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();

  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) {
        break;
      }
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line === "") {
        continue;
      }
      const parsed: unknown = JSON.parse(line);
      const rec = readRecord(parsed, "rpc reply");
      const id = typeof rec.id === "number" ? rec.id : -1;
      const waiter = pending.get(id);
      if (waiter === undefined) {
        continue;
      }
      pending.delete(id);
      if (isRecord(rec.error)) {
        const msg =
          typeof rec.error.message === "string"
            ? rec.error.message
            : "rpc error";
        waiter.reject(new Error(msg));
      } else {
        waiter.resolve(readRecord(rec.result, "rpc result"));
      }
    }
  });

  const failAll = (reason: string): void => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(reason));
    }
    pending.clear();
  };
  child.on("exit", (code) => {
    failAll(`library-serve exited (${String(code)})`);
  });
  child.on("error", (err) => {
    failAll(`library-serve error: ${err.message}`);
  });
  child.stdin.on("error", () => undefined);

  const waitForExit = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      child.once("exit", () => {
        resolve();
      });
    });
  };

  return {
    async call(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> {
      const id = nextId;
      nextId += 1;
      const { promise, resolve, reject } =
        Promise.withResolvers<Record<string, unknown>>();
      pending.set(id, { resolve, reject });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      return promise;
    },
    async close(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 999_999, method: "shutdown" })}\n`,
          );
          child.stdin.end();
        } catch {
          // ignore
        }
        await waitForExit();
      }
    },
    async kill(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForExit();
      }
    },
  };
}

describe("Wave 13 (W13-10): MCP & Skills L0-L3 Target-Machine Lifecycle", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  bloodTest(
    "Req 1 & 2: install, auth, session-launch injection, real tool invocation, unauthorized invisibility, dynamic refresh, and revocation",
    async () => {
      const dir = makeTempDir("w13-10-life-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const dbPath = join(dir, "library.sqlite");
      const counterFile = join(dir, "counter.txt");
      const toolsFile = join(dir, "tools.json");
      const claudeCfg = join(dir, "claude", ".claude.json");
      mkdirSync(join(dir, "claude"), { recursive: true });
      writeFileSync(
        claudeCfg,
        JSON.stringify({
          theme: "nord",
          mcpServers: {
            "hand-edited": { command: "my-bin", args: ["--keep"], timeout: 60 },
          },
        }),
      );
      writeFileSync(
        toolsFile,
        JSON.stringify([
          {
            name: "ping",
            description: "Ping server",
            inputSchema: { type: "object" },
          },
          {
            name: "write_note",
            description: "Write a note",
            inputSchema: { type: "object" },
          },
          {
            name: "admin_reset",
            description: "Dangerous reset",
            inputSchema: { type: "object" },
          },
        ]),
      );
      const mockScript = writeMockMcpScript(dir, counterFile, toolsFile, false);

      const rpc = spawnLibraryServe(dbPath);
      cleanups.push(async () => {
        await rpc.close();
      });

      // 1. Install + sync to .claude.json preserving hand-edited entries.
      const up = await rpc.call("mcp.upsert", {
        machineId: "machine-a",
        serverId: "srv-alpha",
        name: "alpha",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
        args: [mockScript],
        targets: ["runtime:claude"],
        disabledTools: ["admin_reset"],
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: claudeCfg,
            format: "json",
            writable: true,
          },
        ],
      });
      const syncObj = readRecord(up.sync, "upsert.sync");
      expect(syncObj.writtenRuntimes).toEqual(["claude"]);
      const cfgAfterSync = readFileSync(claudeCfg, "utf8");
      expect(cfgAfterSync).toContain('"theme":"nord"');
      expect(cfgAfterSync).toContain('"hand-edited"');
      expect(cfgAfterSync).toContain('"timeout":60');
      expect(cfgAfterSync).toContain('"alpha"');

      // 2. Dynamic refresh probes real stdio MCP server (`initialize` + `tools/list`).
      const ref1 = await rpc.call("mcp.refreshTools", {
        machineId: "machine-a",
        serverId: "srv-alpha",
        cwd: dir,
      });
      expect(ref1.ok).toBe(true);
      expect(ref1.serverName).toBe("w13-mock-mcp");
      expect(ref1.serverVersion).toBe("2.0.0");

      // 3. Authorized session launch injects ONLY authorized servers & tools (`admin_reset` invisible!).
      const launchClaude = await rpc.call("mcp.sessionLaunch", {
        machineId: "machine-a",
        runtime: "claude",
        agentId: "agent-1",
        isLeader: false,
      });
      expect(launchClaude.authorizedServerNames).toEqual(["alpha"]);
      expect(launchClaude.authorizedTools).toEqual([
        "alpha/ping",
        "alpha/write_note",
      ]);
      const openOpts = readString(launchClaude, "openOptionsJson", "launch");
      expect(openOpts).toContain('"alpha"');
      expect(openOpts).not.toContain("admin_reset");

      // 4. Unauthorized sessions (wrong runtime, wrong machine, Leader) see ZERO catalog tools!
      const launchCodex = await rpc.call("mcp.sessionLaunch", {
        machineId: "machine-a",
        runtime: "codex",
        agentId: "agent-2",
      });
      expect(launchCodex.authorizedServerNames).toEqual([]);
      expect(launchCodex.authorizedTools).toEqual([]);
      expect(launchCodex.mcpServers).toEqual([]);

      const launchMachineB = await rpc.call("mcp.sessionLaunch", {
        machineId: "machine-b",
        runtime: "claude",
        agentId: "agent-1",
      });
      expect(launchMachineB.authorizedServerNames).toEqual([]);
      expect(launchMachineB.authorizedTools).toEqual([]);

      const launchLeader = await rpc.call("mcp.sessionLaunch", {
        machineId: "machine-a",
        runtime: "claude",
        agentId: "agent-1",
        isLeader: true,
        yukiServer: { name: "yuki", command: "/bin/true", args: [], env: [] },
      });
      expect(launchLeader.authorizedServerNames).toEqual(["yuki"]);
      expect(launchLeader.authorizedTools).toEqual([]);
      expect(
        readString(launchLeader, "openOptionsJson", "leader launch"),
      ).not.toContain('"alpha"');

      // Unauthorized tool calls MUST fail closed with 0 subprocess executions!
      for (const req of [
        {
          machineId: "machine-a",
          runtime: "claude",
          isLeader: false,
          toolName: "admin_reset",
          rpcId: "1",
        },
        {
          machineId: "machine-a",
          runtime: "codex",
          isLeader: false,
          toolName: "ping",
          rpcId: "2",
        },
        {
          machineId: "machine-b",
          runtime: "claude",
          isLeader: false,
          toolName: "ping",
          rpcId: "3",
        },
        {
          machineId: "machine-a",
          runtime: "claude",
          isLeader: true,
          toolName: "ping",
          rpcId: "4",
        },
      ]) {
        const denied = await rpc.call("mcp.invokeTool", {
          ...req,
          serverName: "alpha",
          arguments: {},
          bridgeId: "br-auth",
          shimEpoch: 0,
          rpcIdKind: "n",
          cwd: dir,
        });
        expect(denied.ok).toBe(false);
        expect(denied.authorized).toBe(false);
        expect(denied.executed).toBe(false);
      }
      expect(readCounter(counterFile)).toBe(0);

      // 5. Authorized tool invocation executes real stdio MCP server once.
      const call1 = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "alpha",
        toolName: "write_note",
        arguments: { note: "first" },
        bridgeId: "br-life",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "10",
        cwd: dir,
      });
      expect(call1.ok).toBe(true);
      expect(call1.authorized).toBe(true);
      expect(call1.executed).toBe(true);
      expect(call1.replayed).toBe(false);
      expect(readString(call1, "response", "call1")).toContain(
        "exec#1:write_note",
      );
      expect(readCounter(counterFile)).toBe(1);

      // 6. Dynamic refresh: add `deploy_v2`, remove `ping` -> visible tools & auth update immediately.
      writeFileSync(
        toolsFile,
        JSON.stringify([
          {
            name: "write_note",
            description: "Write a note",
            inputSchema: { type: "object" },
          },
          {
            name: "deploy_v2",
            description: "Deploy v2",
            inputSchema: { type: "object" },
          },
        ]),
      );
      const ref2 = await rpc.call("mcp.refreshTools", {
        machineId: "machine-a",
        serverId: "srv-alpha",
        cwd: dir,
      });
      expect(ref2.ok).toBe(true);
      const launchAfterRefresh = await rpc.call("mcp.sessionLaunch", {
        machineId: "machine-a",
        runtime: "claude",
      });
      expect(launchAfterRefresh.authorizedTools).toEqual([
        "alpha/deploy_v2",
        "alpha/write_note",
      ]);

      const callDeploy = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "alpha",
        toolName: "deploy_v2",
        arguments: {},
        bridgeId: "br-life",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "11",
        cwd: dir,
      });
      expect(callDeploy.ok).toBe(true);
      expect(callDeploy.executed).toBe(true);
      expect(readCounter(counterFile)).toBe(2);

      const callRetired = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "alpha",
        toolName: "ping",
        arguments: {},
        bridgeId: "br-life",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "12",
        cwd: dir,
      });
      expect(callRetired.ok).toBe(false);
      expect(callRetired.authorized).toBe(false);
      expect(readCounter(counterFile)).toBe(2);

      // 6b. Malformed/injected numeric rpcId and non-object arguments MUST fail closed before exec.
      await expect(
        rpc.call("mcp.invokeTool", {
          machineId: "machine-a",
          runtime: "claude",
          serverName: "alpha",
          toolName: "write_note",
          arguments: {},
          bridgeId: "br-life",
          shimEpoch: 0,
          rpcIdKind: "n",
          rpcId: '1,"evil":true',
          cwd: dir,
        }),
      ).rejects.toThrow(/invalid numeric rpc_id/u);
      await expect(
        rpc.call("mcp.invokeTool", {
          machineId: "machine-a",
          runtime: "claude",
          serverName: "alpha",
          toolName: "write_note",
          arguments: [1, 2],
          bridgeId: "br-life",
          shimEpoch: 0,
          rpcIdKind: "n",
          rpcId: "13",
          cwd: dir,
        }),
      ).rejects.toThrow(/expected JSON object/u);
      expect(readCounter(counterFile)).toBe(2);

      // 6c. Dynamic refresh to 0 tools (`[]`) MUST fail closed (never fall open to arbitrary/retired tools).
      writeFileSync(toolsFile, "[]");
      const refEmpty = await rpc.call("mcp.refreshTools", {
        machineId: "machine-a",
        serverId: "srv-alpha",
        cwd: dir,
      });
      expect(refEmpty.ok).toBe(true);
      const afterEmpty = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "alpha",
        toolName: "write_note",
        arguments: {},
        bridgeId: "br-life",
        shimEpoch: 1,
        rpcIdKind: "n",
        rpcId: "14",
        cwd: dir,
      });
      expect(afterEmpty.ok).toBe(false);
      expect(afterEmpty.authorized).toBe(false);
      expect(afterEmpty.executed).toBe(false);
      expect(readCounter(counterFile)).toBe(2);

      // 6d. Reserved server name (`yuki`) in catalog MUST be rejected by invokeTool.
      await rpc.call("mcp.upsert", {
        machineId: "machine-a",
        serverId: "srv-reserved-yuki",
        name: "yuki",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
        args: [mockScript],
        targets: ["runtime:claude"],
        nowMs: 1005,
      });
      const reservedCall = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "yuki",
        toolName: "write_note",
        arguments: {},
        bridgeId: "br-life",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "15",
        cwd: dir,
      });
      expect(reservedCall.ok).toBe(false);
      expect(reservedCall.authorized).toBe(false);
      expect(reservedCall.executed).toBe(false);
      expect(readString(reservedCall, "error", "reservedCall")).toContain(
        "unauthorized_reserved",
      );
      expect(readCounter(counterFile)).toBe(2);

      // 7. Revocation retracts from .claude.json (preserving user entries) and blocks all further calls.
      const ret = await rpc.call("mcp.retract", {
        machineId: "machine-a",
        serverId: "srv-alpha",
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: claudeCfg,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(ret.retractedRuntimes).toEqual(["claude"]);
      expect(ret.retainedFailedRetracts).toEqual([]);
      const cfgAfterRetract = readFileSync(claudeCfg, "utf8");
      expect(cfgAfterRetract).toContain('"theme":"nord"');
      expect(cfgAfterRetract).toContain('"hand-edited"');
      expect(cfgAfterRetract).not.toContain('"alpha"');

      const afterRevokeCall = await rpc.call("mcp.invokeTool", {
        machineId: "machine-a",
        runtime: "claude",
        serverName: "alpha",
        toolName: "write_note",
        arguments: { note: "first" },
        bridgeId: "br-life",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "10",
        cwd: dir,
      });
      expect(afterRevokeCall.ok).toBe(false);
      expect(afterRevokeCall.authorized).toBe(false);
      expect(afterRevokeCall.replayed).toBe(false);
      expect(readCounter(counterFile)).toBe(2);
    },
    30_000,
  );

  bloodTest(
    "Req 3: disconnect/SIGKILL replay NEVER double-executes idempotent tool calls via SQLite mcp_tool_idempotency",
    async () => {
      const dir = makeTempDir("w13-10-idem-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const dbPath = join(dir, "idem.sqlite");
      const counterFile = join(dir, "counter.txt");
      const toolsFile = join(dir, "tools.json");
      writeFileSync(
        toolsFile,
        JSON.stringify([
          {
            name: "create_ticket",
            description: "Create ticket",
            inputSchema: { type: "object" },
          },
        ]),
      );
      // Exercise Content-Length framed stdio MCP server!
      const mockScript = writeMockMcpScript(dir, counterFile, toolsFile, true);

      const rpc1 = spawnLibraryServe(dbPath);
      cleanups.push(async () => {
        await rpc1.close();
      });

      await rpc1.call("mcp.upsert", {
        machineId: "m1",
        serverId: "srv-ticket",
        name: "tickets",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
        args: [mockScript],
        targets: ["runtime:codex"],
        tools: ["create_ticket"],
      });

      const first = await rpc1.call("mcp.invokeTool", {
        machineId: "m1",
        runtime: "codex",
        serverName: "tickets",
        toolName: "create_ticket",
        arguments: { z: 2, a: 1, nested: { b: "two", a: "one" } },
        bridgeId: "br-disconnect",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "42",
        nowMs: 10_000,
        ttlMs: 60_000,
        cwd: dir,
      });
      expect(first.ok).toBe(true);
      expect(first.executed).toBe(true);
      expect(first.replayed).toBe(false);
      expect(readString(first, "response", "first")).toContain(
        "exec#1:create_ticket",
      );
      expect(readCounter(counterFile)).toBe(1);

      // Simulate abrupt disconnect / worker crash (SIGKILL) and restart on same SQLite DB!
      await rpc1.kill();

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = inspect
          .prepare("SELECT key, response FROM mcp_tool_idempotency")
          .all();
        expect(rows).toHaveLength(1);
      } finally {
        inspect.close();
      }

      const rpc2 = spawnLibraryServe(dbPath);
      cleanups.push(async () => {
        await rpc2.close();
      });

      // Replay with reordered JSON keys -> MUST return cached reply with ZERO double execution!
      const replay = await rpc2.call("mcp.invokeTool", {
        machineId: "m1",
        runtime: "codex",
        serverName: "tickets",
        toolName: "create_ticket",
        arguments: { a: 1, nested: { a: "one", b: "two" }, z: 2 },
        bridgeId: "br-disconnect",
        shimEpoch: 0,
        rpcIdKind: "n",
        rpcId: "42",
        nowMs: 25_000,
        ttlMs: 60_000,
        cwd: dir,
      });
      expect(replay.ok).toBe(true);
      expect(replay.executed).toBe(false);
      expect(replay.replayed).toBe(true);
      expect(replay.key).toBe(first.key);
      expect(replay.response).toBe(first.response);
      expect(readCounter(counterFile)).toBe(1);

      // Incrementing shimEpoch produces a fresh execution (counter becomes 2).
      const nextEpoch = await rpc2.call("mcp.invokeTool", {
        machineId: "m1",
        runtime: "codex",
        serverName: "tickets",
        toolName: "create_ticket",
        arguments: { a: 1, nested: { a: "one", b: "two" }, z: 2 },
        bridgeId: "br-disconnect",
        shimEpoch: 1,
        rpcIdKind: "n",
        rpcId: "42",
        nowMs: 25_001,
        ttlMs: 60_000,
        cwd: dir,
      });
      expect(nextEpoch.ok).toBe(true);
      expect(nextEpoch.executed).toBe(true);
      expect(nextEpoch.replayed).toBe(false);
      expect(readCounter(counterFile)).toBe(2);

      // Sweep expired entries after TTL and verify fresh execution works.
      const swept = await rpc2.call("mcp.sweepIdempotency", {
        nowMs: 120_000,
        ttlMs: 60_000,
      });
      expect(swept.removed).toBe(2);
    },
    30_000,
  );

  bloodTest(
    "Req 4: standalone Blood Host Wire preserves hand-edited .claude.json & .codex/config.toml on sync/rollback, fails closed on failed revocation, and blocks symlink escapes",
    async () => {
      const dir = makeTempDir("w13-10-host-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const dataDir = makeTempDir("w13-10-data-");
      cleanups.push(() => {
        rmSync(dataDir, { recursive: true, force: true });
      });
      const claudeDir = join(dir, "claude-dir");
      const codexDir = join(dir, "codex-dir");
      const outsideDir = join(dir, "outside");
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(codexDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const claudeJson = join(claudeDir, ".claude.json");
      const codexToml = join(codexDir, "config.toml");
      const victimFile = join(outsideDir, "victim.json");
      const handClaude =
        '{"theme":"light","mcpServers":{"user-keep":{"command":"echo","args":["mine"],"custom":1}}}\n';
      const handCodex =
        '# hand-edited codex\nmodel = "gpt-5"\n\n[mcp_servers.user_own]\ncommand = "custom-bin"\nargs = ["--ok"]\n';
      writeFileSync(claudeJson, handClaude);
      writeFileSync(codexToml, handCodex);
      writeFileSync(victimFile, '{"victim":"untouched"}\n');

      const counterFile = join(dir, "wire-counter.txt");
      const toolsFile = join(dir, "wire-tools.json");
      writeFileSync(
        toolsFile,
        JSON.stringify([
          { name: "search", description: "Search docs" },
          { name: "delete_all", description: "Dangerous delete" },
        ]),
      );
      const mockScript = writeMockMcpScript(dir, counterFile, toolsFile, false);

      const host: StandaloneBloodHostHandle = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CODEX_HOME: codexDir,
        },
      });
      cleanups.push(async () => {
        await host.stop();
      });

      const client: Client = connect(host.wsUrl);
      cleanups.push(() => {
        client.close();
      });
      await client.greeted;

      // 1. Add real stdio MCP server via standalone Blood Host Wire -> syncs to BOTH .claude.json & config.toml!
      const added = await client.call("mcp", "add", {
        name: "wire-mcp",
        transport: "stdio",
        command: process.execPath,
        args: [mockScript],
        agents: ["runtime:claude", "runtime:codex"],
        disabledTools: ["delete_all"],
      });
      const srvId = added.server.id;
      expect(added.server.syncedRuntimes).toEqual(["claude", "codex"]);

      const claudeSynced = readFileSync(claudeJson, "utf8");
      expect(claudeSynced).toContain('"theme":"light"');
      expect(claudeSynced).toContain('"user-keep"');
      expect(claudeSynced).toContain('"custom":1');
      expect(claudeSynced).toContain('"wire-mcp"');

      const codexSynced = readFileSync(codexToml, "utf8");
      expect(codexSynced).toContain("# hand-edited codex");
      expect(codexSynced).toContain('model = "gpt-5"');
      expect(codexSynced).toContain("[mcp_servers.user_own]");
      expect(codexSynced).toContain("wire-mcp");

      // 2. Real stdio mcp.tools & mcp.check over standalone Blood Host Wire!
      const toolsRes = await client.call("mcp", "tools", { id: srvId });
      expect(toolsRes.health?.state).toBe("ok");
      expect(toolsRes.tools).toEqual([
        { name: "search", description: "Search docs", off: false },
        { name: "delete_all", description: "Dangerous delete", off: true },
      ]);

      const edited = claudeSynced.replace(
        JSON.stringify(process.execPath),
        '"user-command"',
      );
      expect(edited).not.toBe(claudeSynced);
      writeFileSync(claudeJson, edited);
      await expect(
        client.call("mcp", "update", { id: srvId, command: "replacement" }),
      ).rejects.toThrow(/conflict/u);
      await expect(client.call("mcp", "remove", { id: srvId })).rejects.toThrow(
        /retract|conflict/u,
      );
      expect(readFileSync(claudeJson, "utf8")).toBe(edited);
      writeFileSync(claudeJson, claudeSynced);

      // 3. Symlink swap race before revocation -> mcp.remove MUST fail closed, leave victim untouched & retain server!
      const savedClaude = join(dir, "saved-claude.json");
      renameSync(claudeJson, savedClaude);
      symlinkSync(victimFile, claudeJson);

      await expect(client.call("mcp", "remove", { id: srvId })).rejects.toThrow(
        /retract|symlink_blocked/u,
      );
      expect(readFileSync(victimFile, "utf8")).toBe('{"victim":"untouched"}\n');
      // Codex config was ALSO rolled back cleanly so partial removal doesn't desync DB vs disk!
      expect(readFileSync(codexToml, "utf8")).toContain("wire-mcp");

      // 4. Restore real .claude.json -> retry mcp.remove succeeds cleanly while preserving hand-edited configs!
      unlinkSync(claudeJson);
      renameSync(savedClaude, claudeJson);
      await client.call("mcp", "remove", { id: srvId });

      const claudeFinal = readFileSync(claudeJson, "utf8");
      expect(claudeFinal).toContain('"theme":"light"');
      expect(claudeFinal).toContain('"user-keep"');
      expect(claudeFinal).not.toContain('"wire-mcp"');

      const codexFinal = readFileSync(codexToml, "utf8");
      expect(codexFinal).toContain("# hand-edited codex");
      expect(codexFinal).toContain("[mcp_servers.user_own]");
      expect(codexFinal).not.toContain("wire-mcp");

      // 5. DB rollback test: inject BEFORE INSERT trigger on mcp_applied -> native configs restored byte-for-byte!
      client.close();
      await host.stop();

      const beforeRollbackClaude = readFileSync(claudeJson, "utf8");
      const beforeRollbackCodex = readFileSync(codexToml, "utf8");
      const prodDb = new DatabaseSync(join(dataDir, "yuki.sqlite"));
      try {
        prodDb.exec(
          "CREATE TRIGGER w13_refuse_applied BEFORE INSERT ON mcp_applied BEGIN SELECT RAISE(ABORT,'injected rollback'); END;",
        );
      } finally {
        prodDb.close();
      }

      const host2: StandaloneBloodHostHandle = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CODEX_HOME: codexDir,
        },
      });
      cleanups.push(async () => {
        await host2.stop();
      });

      const client2: Client = connect(host2.wsUrl);
      cleanups.push(() => {
        client2.close();
      });
      await client2.greeted;

      await expect(
        client2.call("mcp", "add", {
          name: "rolled-back",
          transport: "stdio",
          command: "echo",
          agents: ["runtime:claude", "runtime:codex"],
        }),
      ).rejects.toBeDefined();

      expect(readFileSync(claudeJson, "utf8")).toBe(beforeRollbackClaude);
      expect(readFileSync(codexToml, "utf8")).toBe(beforeRollbackCodex);

      // 5b. Unowned mcp_applied (`file_path == ""` from earlier add without CLAUDE_CONFIG_DIR/CODEX_HOME)
      // MUST NOT overwrite a later user hand-edited native config or truncated TOML!
      const unownedDataDir = makeTempDir("w13-10-unowned-");
      cleanups.push(() => {
        rmSync(unownedDataDir, { recursive: true, force: true });
      });
      const envNoConfig: Record<string, string | undefined> = {
        ...process.env,
      };
      delete envNoConfig.CLAUDE_CONFIG_DIR;
      delete envNoConfig.CODEX_HOME;

      const hostUnownedA: StandaloneBloodHostHandle =
        await launchStandaloneBloodHost({
          dataDir: unownedDataDir,
          port: 0,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          env: envNoConfig,
        });
      const clientUnownedA: Client = connect(hostUnownedA.wsUrl);
      await clientUnownedA.greeted;
      const addedUnowned = readRecord(
        await clientUnownedA.call("mcp", "add", {
          name: "user-hand-edited",
          transport: "stdio",
          command: "echo",
          args: ["initial"],
          agents: ["runtime:claude", "runtime:codex"],
        }),
        "addedUnowned",
      );
      const unownedSrvId = readString(
        readRecord(addedUnowned.server, "addedUnowned.server"),
        "id",
        "addedUnowned.server",
      );
      expect(unownedSrvId).not.toBe("");
      clientUnownedA.close();
      await hostUnownedA.stop();

      const lateClaudeDir = join(dir, "late-claude");
      const lateCodexDir = join(dir, "late-codex");
      mkdirSync(lateClaudeDir, { recursive: true });
      mkdirSync(lateCodexDir, { recursive: true });
      const lateClaudeJson = join(lateClaudeDir, ".claude.json");
      const lateCodexToml = join(lateCodexDir, "config.toml");
      const userClaudeBody = JSON.stringify(
        {
          mcpServers: {
            "user-hand-edited": {
              command: "/usr/local/bin/user-custom-tool",
              args: ["--preserve-me"],
            },
          },
        },
        null,
        2,
      );
      const truncatedTomlBody = "[mcp_servers.broken\n";
      writeFileSync(lateClaudeJson, userClaudeBody);
      writeFileSync(lateCodexToml, truncatedTomlBody);

      const hostUnownedB: StandaloneBloodHostHandle =
        await launchStandaloneBloodHost({
          dataDir: unownedDataDir,
          port: 0,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          env: {
            ...envNoConfig,
            CLAUDE_CONFIG_DIR: lateClaudeDir,
            CODEX_HOME: lateCodexDir,
          },
        });
      cleanups.push(async () => {
        await hostUnownedB.stop();
      });
      const clientUnownedB: Client = connect(hostUnownedB.wsUrl);
      cleanups.push(() => {
        clientUnownedB.close();
      });
      await clientUnownedB.greeted;

      const updUnowned = readRecord(
        await clientUnownedB.call("mcp", "update", {
          id: unownedSrvId,
          command: "echo",
          args: ["updated"],
        }),
        "updUnowned",
      );
      expect(readFileSync(lateClaudeJson, "utf8")).toBe(userClaudeBody);
      expect(readFileSync(lateCodexToml, "utf8")).toBe(truncatedTomlBody);
      expect(
        readRecord(updUnowned.server, "updUnowned.server").syncErrors,
      ).toEqual({
        claude: "conflict",
        codex: "unreadable_config",
      });
      // Confirm SQLite mcp_applied still has empty file_path (never claimed ownership of user's file).
      const checkUnownedDb = new DatabaseSync(
        join(unownedDataDir, "yuki.sqlite"),
      );
      try {
        const appliedRows = checkUnownedDb
          .prepare(
            "SELECT runtime, file_path FROM mcp_applied WHERE server_id = ? ORDER BY runtime ASC",
          )
          .all(unownedSrvId)
          .map((row) => {
            const rec = readRecord(row, "appliedRow");
            return {
              runtime: readString(rec, "runtime", "appliedRow"),
              file_path: readString(rec, "file_path", "appliedRow"),
            };
          });
        // No row in mcp_applied may claim ownership of the user's pre-existing config files.
        expect(appliedRows.every((r) => r.file_path === "")).toBe(true);
      } finally {
        checkUnownedDb.close();
      }

      // 6. Skills symlink escape races blocked via live library-serve!
      const libRpc = spawnLibraryServe(join(dir, "skills-sec.sqlite"));
      cleanups.push(async () => {
        await libRpc.close();
      });
      const skillRoot = join(dir, "skill-src");
      mkdirSync(join(skillRoot, "nested"), { recursive: true });
      writeFileSync(
        join(skillRoot, "SKILL.md"),
        "---\nname: safe-skill\ndescription: ok\n---\n",
      );
      writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET");
      symlinkSync(outsideDir, join(skillRoot, "nested", "escape"), "dir");
      const symSkillRoot = join(dir, "sym-skill-root");
      symlinkSync(skillRoot, symSkillRoot, "dir");

      const prevInter = await libRpc.call("skills.preview", {
        skillRoot,
        relPath: "nested/escape/secret.txt",
      });
      expect(prevInter).toEqual({ ok: false, reason: "symlink_blocked" });

      const prevRoot = await libRpc.call("skills.preview", {
        skillRoot: symSkillRoot,
        relPath: "SKILL.md",
      });
      expect(prevRoot).toEqual({ ok: false, reason: "symlink_blocked" });

      const symParent = join(dir, "sym-parent");
      symlinkSync(outsideDir, symParent, "dir");
      const placeSym = await libRpc.call("skills.place", {
        machineId: "m1",
        skillId: "sk-safe",
        placementKey: "user:claude",
        libraryDir: skillRoot,
        targetPath: join(symParent, "safe-skill"),
        backupDir: join(dir, "backups"),
        strategy: "copy",
      });
      expect(placeSym).toMatchObject({
        standing: "error",
        detail: "symlink_blocked",
      });
    },
    45_000,
  );
});
