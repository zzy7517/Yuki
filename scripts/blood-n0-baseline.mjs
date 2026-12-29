#!/usr/bin/env node
/**
 * N0 Baseline & N3 Paired Benchmark Harness for Yuki Server (Node vs Blood).
 * - Default mode: full N0 Node.js baseline.
 * - `--backend node|blood|both [--sessions 1,20,100] [--quick] [--json] [--json-out <file>]`:
 *   paired Node vs Blood benchmark driving the EXACT same mock ACP agent fixture (`--acp-worker`)
 *   on the same machine and temp root (cold startup, first meaningful event latency, 1 / 20 / 100
 *   concurrent sessions idle/active, full process-tree Linux PSS in KiB/MiB, 0 dropped, 0 orphans).
 * - `--compare [--rounds 2] [--sessions 1] [--acp]`: round-interleaved Node vs Blood-OAR
 *   (and optional Blood-ACP) comparison. Build "node scripts/native.mjs server:build" first.
 *
 * Exercises REAL Yuki Host (`apps/host/src/host.ts`), LocalDaemon (`apps/host/src/local-daemon`),
 * SessionBroker (`@yuki/remote/daemon` or compiled Blood `yuki-server broker`), SQLite store,
 * MCP HTTP-to-stdio bridge, and WebSocket Wire client (`@yuki/client-transport`) against an
 * offline deterministic mock agent running in an isolated temporary directory.
 *
 * Guarantees:
 * - Never touches live `~/.yuki` (all `YUKI_*`, `SSH_*`, and agent config env vars are stripped;
 *   `HOME`, `XDG_*`, `dataDir`, `brokerRoot`, and `ssh.configDir` are isolated in tmpdir).
 * - Never accesses the internet (loopback `127.0.0.1:0` and per-scenario Unix sockets only).
 * - Strictly headless, whole process-tree PSS+RSS via `/proc/<pid>/smaps_rollup`, 0 dropped
 *   events, and 0 orphan processes verified after every scenario.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { cpus, tmpdir, loadavg } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

const scriptPath = import.meta.filename;
const repoRoot = resolvePath(scriptPath, "..", "..");
const hostRequire = createRequire(
  new URL("../apps/host/package.json", import.meta.url),
);
const tsxLoaderUrl = pathToFileURL(hostRequire.resolve("tsx")).href;
const tsxApiUrl = pathToFileURL(hostRequire.resolve("tsx/esm/api")).href;

const noop = () => {};
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const toMb = (kb) => Number((kb / 1024).toFixed(2));

function onJsonLines(stream, onMessage) {
  let buf = "";
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const cut = buf.indexOf("\n");
      if (cut === -1) {
        break;
      }
      const line = buf.slice(0, cut).trim();
      buf = buf.slice(cut + 1);
      if (line === "" || !line.startsWith("{")) {
        continue;
      }
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onMessage(msg);
    }
  });
}

function emitJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function runCommandText(cmd, args, env = process.env) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "unavailable";
  }
}

function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].toSorted((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function summarizeMs(samples) {
  if (samples.length === 0) {
    return { count: 0, min: 0, p50: 0, mean: 0, p95: 0, max: 0 };
  }
  const sorted = [...samples].toSorted((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    max: Number(sorted.at(-1).toFixed(2)),
  };
}

/** Build a sanitized offline environment isolated inside `homeDir`. */
function isolatedEnv(homeDir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:SSH|YUKI|GIT)_/u.test(key)) {
      delete env[key];
    }
  }
  for (const key of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "VIBE_HOME",
    "PI_CODING_AGENT_DIR",
  ]) {
    delete env[key];
  }
  mkdirSync(join(homeDir, ".config"), { recursive: true });
  mkdirSync(join(homeDir, ".local", "share"), { recursive: true });
  mkdirSync(join(homeDir, ".cache"), { recursive: true });
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
  };
}

function readProcMemoryKb(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const pssMatch = /^Pss:\s+(\d+)\s+kB/mu.exec(raw);
    const rssMatch = /^Rss:\s+(\d+)\s+kB/mu.exec(raw);
    if (pssMatch === null || rssMatch === null) {
      return null;
    }
    return { pssKb: Number(pssMatch[1]), rssKb: Number(rssMatch[1]) };
  } catch {
    return null;
  }
}

function snapshotProcTable() {
  const entries = new Map();
  let names = [];
  try {
    names = readdirSync("/proc");
  } catch {
    return entries;
  }
  for (const name of names) {
    if (!/^\d+$/u.test(name)) {
      continue;
    }
    const pid = Number(name);
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen === -1) {
        continue;
      }
      const rest = stat.slice(rparen + 2).split(" ");
      const argv = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      entries.set(pid, {
        pid,
        ppid: Number(rest[1] ?? 0),
        state: rest[0] ?? "?",
        argv,
        started: rest[19],
      });
    } catch {
      // Process exited between readdir and readFile.
    }
  }
  return entries;
}

// Match actual worker arguments. Inspecting a log in the scenario directory
// must never add the inspecting shell/editor to the sample or the kill list.
export function processRole(argv) {
  if (argv[0]?.endsWith("/yuki-server")) {
    if (argv[1] === "broker") {
      return "bloodBroker";
    }
    if (
      [
        "library-serve",
        "tasks-serve",
        "workspace-serve",
        "memory-serve",
      ].includes(argv[1])
    ) {
      return "hostService";
    }
    return null;
  }
  if (argv[0] !== process.execPath) {
    return null;
  }
  if (argv.includes(scriptPath)) {
    if (argv.includes("--host-worker")) {
      return "host";
    }
    if (argv.includes("--agent-worker")) {
      return "agent";
    }
    if (argv.includes("--acp-worker")) {
      return "acpAgent";
    }
  }
  if (argv.some((arg) => arg.endsWith("/broker-main.ts"))) {
    return "nodeBroker";
  }
  if (argv.some((arg) => arg.endsWith("/oar-adapter.ts"))) {
    return "adapter";
  }
  if (argv.some((arg) => arg.endsWith("/local-mcp-shim.mjs"))) {
    return "shim";
  }
  return null;
}

export function ownsProcess(argv, marker) {
  return Boolean(
    marker &&
      argv.some((arg) => arg.startsWith(`${marker}/`)) &&
      processRole(argv),
  );
}

function sampleProcessTree({ hostPid, brokerPid, scenarioMarker }) {
  const table = snapshotProcTable();
  const childrenByPpid = new Map();
  for (const info of table.values()) {
    const list = childrenByPpid.get(info.ppid);
    if (list === undefined) {
      childrenByPpid.set(info.ppid, [info.pid]);
    } else {
      list.push(info.pid);
    }
  }
  const treePids = new Set();
  const queue = [];
  const enqueue = (pid) => {
    if (
      typeof pid === "number" &&
      pid > 0 &&
      table.has(pid) &&
      !treePids.has(pid)
    ) {
      treePids.add(pid);
      queue.push(pid);
    }
  };
  enqueue(hostPid);
  enqueue(brokerPid);
  if (scenarioMarker) {
    for (const info of table.values()) {
      if (info.pid !== process.pid && ownsProcess(info.argv, scenarioMarker)) {
        enqueue(info.pid);
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    for (const kid of childrenByPpid.get(current) ?? []) {
      enqueue(kid);
    }
  }

  let totalPssKb = 0;
  let totalRssKb = 0;
  let hostPssKb = 0;
  let brokerPssKb = 0;
  let childrenPssKb = 0;
  let childCount = 0;
  let hostServices = 0;
  const pids = [];
  const roles = {};
  const rolePssKb = {};
  let unreadable = 0;
  for (const pid of treePids) {
    const info = table.get(pid);
    if (info === undefined || info.state === "Z") {
      continue;
    }
    const mem = readProcMemoryKb(pid);
    if (mem === null) {
      unreadable++;
      continue;
    }
    const role = processRole(info.argv) ?? "other";
    roles[role] = (roles[role] ?? 0) + 1;
    rolePssKb[role] = (rolePssKb[role] ?? 0) + mem.pssKb;
    pids.push(`${pid}:${info.started}`);
    totalPssKb += mem.pssKb;
    totalRssKb += mem.rssKb;
    if (pid === hostPid) {
      hostPssKb = mem.pssKb;
    } else if (pid === brokerPid) {
      brokerPssKb = mem.pssKb;
    } else {
      childCount += 1;
      if (info.ppid === hostPid && role === "hostService") {
        hostServices++;
      }
      childrenPssKb += mem.pssKb;
    }
  }
  return {
    totalPssMb: toMb(totalPssKb),
    totalRssMb: toMb(totalRssKb),
    hostPssMb: toMb(hostPssKb),
    brokerPssMb: toMb(brokerPssKb),
    childrenPssMb: toMb(childrenPssKb),
    totalPssKb,
    totalRssKb,
    hostPssKb,
    brokerPssKb,
    childrenPssKb,
    rolePssKb,
    processCount: pids.length,
    childCount,
    // Persistent Host services remain in PSS and the post-shutdown orphan check.
    sessionChildren: childCount - hostServices,
    pids,
    roles,
    unreadable,
  };
}

function findOrphans(scenarioMarker, trackedPids) {
  const table = snapshotProcTable();
  const orphans = [];
  for (const info of table.values()) {
    if (info.pid === process.pid || info.state === "Z") {
      continue;
    }
    if (
      ownsProcess(info.argv, scenarioMarker) ||
      (trackedPids.has(`${info.pid}:${info.started}`) && processRole(info.argv))
    ) {
      orphans.push({ pid: info.pid, ppid: info.ppid, started: info.started });
    }
  }
  return orphans;
}

function forceKillOrphans(orphans) {
  for (const one of orphans) {
    try {
      const stat = readFileSync(`/proc/${one.pid}/stat`, "utf8");
      if (
        stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === one.started
      ) {
        process.kill(one.pid, "SIGKILL");
      }
    } catch {
      // Already exited.
    }
  }
}

function assertNoOrphans(label, scenarioMarker, trackedPids) {
  const orphans = findOrphans(scenarioMarker, trackedPids);
  if (orphans.length > 0) {
    forceKillOrphans(orphans);
    throw new Error(`${label} left orphans: ${JSON.stringify(orphans)}`);
  }
  return 0;
}

/**
 * Deterministic offline mock agent CLI (`--agent-worker <cwd>`).
 * Speaks newline-delimited JSON on stdin/stdout and standard MCP stdio to attached bridges.
 */
function parseAgentDirective(text) {
  const get = (key, fallback) => {
    const match = new RegExp(`${key}=([^\\s]+)`, "u").exec(text);
    return match === null ? fallback : match[1];
  };
  if (text.includes("BENCH_TOOL")) {
    return { mode: "tool", tag: get("tag", "tool") };
  }
  return {
    mode: "stream",
    tag: get("tag", "stream"),
    count: Math.max(1, Number(get("count", "1"))),
    delayMs: Math.max(0, Number(get("delay_ms", "0"))),
    payloadBytes: Math.max(0, Number(get("payload_bytes", "0"))),
  };
}

async function connectAgentMcp(server) {
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...server.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", noop);
  const pending = new Map();
  let nextId = 1;
  onJsonLines(child.stdout, (msg) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.on("exit", (code, signal) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`MCP server exited (${code},${signal})`));
    }
    pending.clear();
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "yuki-bench-agent", version: "1.0.0" },
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
  );
  return { name: server.name, request };
}

// Same stream generator as the OAR fixture, framed as ACP v1 over stdio.
function runAcpBenchAgent() {
  const sidIdx = process.argv.indexOf("--session-id");
  const sessionId =
    sidIdx !== -1 && process.argv[sidIdx + 1]
      ? process.argv[sidIdx + 1]
      : `acp-bench-${crypto.randomUUID()}`;
  let cancelled = false;
  const update = (payload) =>
    emitJsonLine({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: payload },
    });
  onJsonLines(process.stdin, async ({ id, method, params }) => {
    const respond = (result) => emitJsonLine({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      respond({
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: "bench", version: "1.0.0-bench" },
      });
    } else if (method === "session/new") {
      respond({ sessionId });
    } else if (method === "session/cancel") {
      cancelled = true;
    } else if (method === "session/prompt") {
      cancelled = false;
      const text = params.prompt.map((block) => block.text).join("\n");
      const spec = parseAgentDirective(text);
      const send = (piece) =>
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: piece },
        });
      if (spec.mode === "tool") {
        const port = /\bport=(\d+)\b/u.exec(text)?.[1];
        const toolCallId = spec.tag;
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          title: "bench_echo",
          status: "in_progress",
        });
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "bench_echo", arguments: { tag: spec.tag } },
          }),
        });
        const { result } = await response.json();
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          rawOutput: result,
        });
        send(result.content[0].text);
      } else {
        await streamPieces(spec, () => cancelled, send);
      }
      update({
        sessionUpdate: "usage_update",
        used: 320,
        size: 200_000,
        inputTokens: 256,
        outputTokens: 64,
      });
      respond({ stopReason: cancelled ? "cancelled" : "end_turn" });
    } else if (id !== undefined) {
      emitJsonLine({
        jsonrpc: "2.0",
        id,
        error: { code: -32_601, message: "Unknown method" },
      });
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

async function streamPieces(spec, cancelled, send) {
  const pad = spec.payloadBytes > 0 ? ` ${"x".repeat(spec.payloadBytes)}` : "";
  for (let i = 1; i <= spec.count; i++) {
    if (i > 1 && spec.delayMs > 0) {
      await sleep(spec.delayMs);
    }
    if (cancelled()) {
      break;
    }
    send(`[${spec.tag}:p${i}/${spec.count}]${pad} `);
  }
}

function runBenchAgent() {
  const servers = [];
  const pendingMcp = [];
  let activeTurn = null;
  let aborted = false;

  emitJsonLine({ n: "ready", model: "bench-1", pid: process.pid });

  async function runTurn(text) {
    const mine = {};
    activeTurn = mine;
    aborted = false;
    const spec = parseAgentDirective(text);
    const messageId = `msg-${spec.tag}`;

    if (spec.mode === "tool") {
      if (pendingMcp.length > 0) {
        await Promise.allSettled(pendingMcp);
      }
      const ready = servers.filter((s) => s !== undefined);
      const srv =
        ready.find((s) => s.name === "yuki-mcp") ??
        ready.find((s) => s.name !== "yuki" && s.name !== "yuki-browser") ??
        ready[0];
      const callId = `call-${spec.tag}`;
      if (srv === undefined) {
        emitJsonLine({
          n: "text",
          text: `[${spec.tag}:no_mcp_server]`,
          messageId,
        });
      } else {
        const t0 = performance.now();
        const listed = await srv.request("tools/list", {});
        const tools = listed.result?.tools ?? [];
        const target =
          tools.find((t) => t.name.includes("bench_echo")) ?? tools[0];
        const toolName = target?.name ?? "bench_echo";
        emitJsonLine({
          n: "tool",
          phase: "started",
          callId,
          tool: `mcp__${srv.name}__${toolName}`,
          input: JSON.stringify({ tag: spec.tag }),
        });
        const called = await srv.request("tools/call", {
          name: toolName,
          arguments: { tag: spec.tag },
        });
        const mcpRttMs = Number((performance.now() - t0).toFixed(3));
        const content = (called.result?.content ?? [])
          .map((p) => p.text ?? "")
          .join("");
        emitJsonLine({
          n: "tool",
          phase: "ended",
          callId,
          text: `${content} mcp_rtt_ms=${mcpRttMs}`,
          ok: called.error === undefined && called.result?.isError !== true,
        });
        emitJsonLine({
          n: "text",
          text: `[${spec.tag}:tool_ok:${content}:mcp_rtt_ms=${mcpRttMs}]`,
          messageId,
        });
      }
    } else {
      await streamPieces(
        spec,
        () => aborted || activeTurn !== mine,
        (piece) => {
          emitJsonLine({ n: "text", text: piece, messageId });
        },
      );
    }

    if (activeTurn !== mine) {
      return;
    }
    activeTurn = null;
    emitJsonLine({
      n: "usage",
      input: 256,
      output: 64,
      tokens: 320,
      contextWindow: 200_000,
    });
    emitJsonLine({ n: "end", outcome: aborted ? "aborted" : "completed" });
  }

  const registerMcp = async (server, slot) => {
    servers[slot] = await connectAgentMcp(server);
  };

  onJsonLines(process.stdin, (msg) => {
    if (msg.type === "mcp") {
      for (const server of msg.servers ?? []) {
        const slot = servers.length;
        servers.push(undefined);
        pendingMcp.push(registerMcp(server, slot));
      }
    } else if (msg.type === "prompt") {
      void runTurn(String(msg.text ?? ""));
    } else if (msg.type === "abort") {
      aborted = true;
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

/**
 * Write the minimal CommonJS OAR runtime adapter into `fixtureDir` for `--with-runtimes`.
 * Delegates all agent behavior to `node scripts/blood-n0-baseline.mjs --agent-worker <cwd>`.
 */
function writeBenchRuntimeAdapter(fixtureDir) {
  mkdirSync(fixtureDir, { recursive: true });
  const runtimePath = join(fixtureDir, "bench-runtime.cjs");
  const source = `"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const SCRIPT = ${JSON.stringify(scriptPath)};

module.exports = async function benchRuntime({ oar, kernel: kn }) {
  const session = async (_inst, opts, ctx) => {
    const k = kn.createSessionKernel();
    k.opened(ctx ?? { requested: "auto", placement: "isolated" });
    let active = null;
    const exited = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const child = spawn(process.execPath, [SCRIPT, "--agent-worker", opts.cwd], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const send = (m) => {
      if (child.stdin && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(m) + "\\n");
    };
    const dec = new StringDecoder("utf8");
    let buf = "";
    const onMsg = (m) => {
      const n = String(m.n ?? "");
      if (n === "ready") {
        ready.resolve();
        k.frame({ type: "bench/ready", native: m, events: [{ kind: "model", model: "bench-1" }, { kind: "effort", effort: "default" }] });
      } else if (n === "text") {
        k.frame({ type: "bench/text", native: m, events: [{ kind: "text_delta", text: String(m.text ?? ""), messageId: m.messageId }] });
      } else if (n === "tool") {
        const ev = m.phase === "started"
          ? { kind: "tool_call_started", callId: String(m.callId ?? ""), tool: String(m.tool ?? ""), input: String(m.input ?? "") }
          : { kind: "tool_call_ended", callId: String(m.callId ?? ""), content: [{ type: "text", text: String(m.text ?? "") }], result: m.ok === false ? "failed" : "ok" };
        k.frame({ type: "bench/tool", native: m, events: [ev] });
      } else if (n === "usage") {
        k.frame({ type: "bench/usage", native: m, events: [{ kind: "usage", usage: { tokens: { input: Number(m.input ?? 0), output: Number(m.output ?? 0) }, context: { tokens: Number(m.tokens ?? 0), contextWindow: 200000, percent: 1 } } }] });
      } else if (n === "end") {
        active = null;
        k.frame({ type: "bench/end", native: m, events: [{ kind: "turn_ended", outcome: m.outcome === "aborted" ? { kind: "aborted" } : { kind: "completed" } }] });
      }
    };
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("data", () => {});
    child.stdout.on("data", (chunk) => {
      buf += dec.write(chunk);
      for (;;) {
        const cut = buf.indexOf("\\n");
        if (cut === -1) break;
        const line = buf.slice(0, cut).trim();
        buf = buf.slice(cut + 1);
        if (line) try { onMsg(JSON.parse(line)); } catch {}
      }
    });
    child.on("exit", (code, sig) => {
      const reason = sig === null ? undefined : "killed by " + sig;
      k.processExited(code, reason);
      exited.resolve({ code, reason });
    });
    send({ type: "mcp", servers: opts.mcpServers ?? [] });
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const sig = (s) => { try { process.kill(-child.pid, s); } catch { child.kill(s); } };
      child.stdin.end();
      sig("SIGTERM");
      const gone = await Promise.race([exited.promise, new Promise((r) => setTimeout(() => r(null), 3000).unref())]);
      if (gone === null) sig("SIGKILL");
      await exited.promise;
    };
    const sealed = kn.sealSession({
      id: k.sessionId,
      capabilities: { queue: { durable: false }, attribution: "none", images: false },
      prompt: async (input, o) => k.control({ kind: "prompt", input, ...(o ?? {}) }, (req) => {
        if (child.exitCode !== null || child.signalCode !== null) return { kind: "rejected", code: "runtime_exited", reason: "exited" };
        if (active !== null) return { kind: "rejected", code: "busy", reason: "busy" };
        active = req;
        send({ type: "prompt", text: input });
        return { kind: "accepted" };
      }),
      steer: async () => k.control({ kind: "steer", input: "" }, () => ({ kind: "rejected", code: "no_active_turn", reason: "unsupported" })),
      queue: async () => k.control({ kind: "queue", input: "" }, () => ({ kind: "rejected", code: "unsupported", reason: "unsupported" })),
      abort: async () => k.control({ kind: "abort" }, () => { if (active === null) return { kind: "rejected", code: "no_active_turn", reason: "none" }; send({ type: "abort" }); return { kind: "accepted" }; }),
      rawEvents: (obs, cur) => k.rawEvents(obs, cur),
      records: () => k.records(),
      graph: () => k.graph(),
      dispose: async () => k.dispose(async (req) => { await stop(); if (k.unreachable()?.code !== "runtime_exited") k.respond(req.id, { kind: "accepted" }); }),
    });
    const first = await Promise.race([exited.promise.then((g) => ({ g })), ready.promise.then(() => ({ g: null })), new Promise((r) => setTimeout(() => r({ g: null }), 10000).unref())]);
    if (first.g !== null) throw new Error("bench-agent exited early: " + first.g.code);
    return sealed;
  };
  return [oar.defineRuntime({
    id: "bench",
    refusedSessionOptions: {},
    verifiedPlatforms: [],
    installation: async () => ({ kind: "available", via: "executable", command: process.execPath, version: "1.0.0-bench" }),
    listModels: async () => ({ kind: "ok", models: [{ id: "bench-1", displayName: "Bench 1", default: true, effortLevels: ["low", "high"] }] }),
    sessionCapabilities: () => ({ steer: false, images: false, mcpTransports: ["stdio"], taskEventTypes: [], fileChanges: false, nativeSessionFile: false }),
    session,
  })];
};
`;
  writeFileSync(runtimePath, source, "utf8");
  return runtimePath;
}

/**
 * Write a minimal CommonJS OAR runtime adapter (`id: "acp"`) that drives the EXACT SAME
 * `--acp-worker` JSON-RPC 2.0 ACP fixture as Blood Native ACP, enabling an apples-to-apples
 * paired Node vs Blood benchmark over the identical mock ACP agent process.
 */
function writeBenchAcpRuntimeAdapter(fixtureDir) {
  mkdirSync(fixtureDir, { recursive: true });
  const runtimePath = join(fixtureDir, "bench-acp-runtime.cjs");
  const source = `"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const SCRIPT = ${JSON.stringify(scriptPath)};

module.exports = async function benchAcpRuntime({ oar, kernel: kn }) {
  const session = async (_inst, opts, ctx) => {
    const k = kn.createSessionKernel();
    k.opened(ctx ?? { requested: "auto", placement: "isolated" });
    let activePromptId = null;
    let nextId = 1;
    const pending = new Map();
    const exited = Promise.withResolvers();
    const child = spawn(process.execPath, [SCRIPT, "--acp-worker", opts.cwd], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const send = (m) => {
      if (child.stdin && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(m) + "\\n");
    };
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method, params });
    });
    const dec = new StringDecoder("utf8");
    let buf = "";
    const onMsg = (m) => {
      if (m.method === "session/update") {
        const u = m.params && m.params.update;
        if (!u) return;
        if (u.sessionUpdate === "agent_message_chunk" && u.content && u.content.type === "text") {
          k.frame({ type: "acp/chunk", native: m, events: [{ kind: "text_delta", text: String(u.content.text ?? "") }] });
        } else if (u.sessionUpdate === "usage_update") {
          k.frame({
            type: "acp/usage",
            native: m,
            events: [{
              kind: "usage",
              usage: {
                tokens: { input: Number(u.inputTokens ?? 0), output: Number(u.outputTokens ?? 0) },
                context: { tokens: Number(u.used ?? 0), contextWindow: Number(u.size ?? 200000), percent: 1 },
              },
            }],
          });
        }
        return;
      }
      if (m.id !== undefined && pending.has(m.id)) {
        const slot = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) slot.reject(new Error(m.error.message || "acp error"));
        else slot.resolve(m.result);
      }
    };
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("data", () => {});
    child.stdout.on("data", (chunk) => {
      buf += dec.write(chunk);
      for (;;) {
        const cut = buf.indexOf("\\n");
        if (cut === -1) break;
        const line = buf.slice(0, cut).trim();
        buf = buf.slice(cut + 1);
        if (line) try { onMsg(JSON.parse(line)); } catch {}
      }
    });
    child.on("exit", (code, sig) => {
      const reason = sig === null ? undefined : "killed by " + sig;
      for (const slot of pending.values()) slot.reject(new Error("acp worker exited"));
      pending.clear();
      k.processExited(code, reason);
      exited.resolve({ code, reason });
    });
    await rpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await rpc("session/new", { cwd: opts.cwd, mcpServers: [] });
    const acpSessionId = String((created && created.sessionId) || k.sessionId);
    k.frame({ type: "acp/ready", native: created, events: [{ kind: "model", model: "bench-1" }, { kind: "effort", effort: "default" }] });
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const sig = (s) => { try { process.kill(-child.pid, s); } catch { child.kill(s); } };
      child.stdin.end();
      sig("SIGTERM");
      const gone = await Promise.race([exited.promise, new Promise((r) => setTimeout(() => r(null), 3000).unref())]);
      if (gone === null) sig("SIGKILL");
      await exited.promise;
    };
    return kn.sealSession({
      id: acpSessionId,
      capabilities: { queue: { durable: false }, attribution: "none", images: false },
      prompt: async (input, o) => k.control({ kind: "prompt", input, ...(o ?? {}) }, (req) => {
        if (child.exitCode !== null || child.signalCode !== null) return { kind: "rejected", code: "runtime_exited", reason: "exited" };
        if (activePromptId !== null) return { kind: "rejected", code: "busy", reason: "busy" };
        activePromptId = req.id;
        void rpc("session/prompt", { sessionId: acpSessionId, prompt: [{ type: "text", text: input }] }).then(
          (res) => {
            activePromptId = null;
            const outcome = res && res.stopReason === "cancelled" ? { kind: "aborted" } : { kind: "completed" };
            k.frame({ type: "acp/end", native: res, events: [{ kind: "turn_ended", outcome }] });
          },
          (err) => {
            activePromptId = null;
            k.frame({ type: "acp/end", native: { error: String(err) }, events: [{ kind: "turn_ended", outcome: { kind: "failed", error: String(err) } }] });
          },
        );
        return { kind: "accepted" };
      }),
      steer: async () => k.control({ kind: "steer", input: "" }, () => ({ kind: "rejected", code: "no_active_turn", reason: "unsupported" })),
      queue: async () => k.control({ kind: "queue", input: "" }, () => ({ kind: "rejected", code: "unsupported", reason: "unsupported" })),
      abort: async () => k.control({ kind: "abort" }, () => {
        if (activePromptId === null) return { kind: "rejected", code: "no_active_turn", reason: "none" };
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
        return { kind: "accepted" };
      }),
      rawEvents: (obs, cur) => k.rawEvents(obs, cur),
      records: () => k.records(),
      graph: () => k.graph(),
      dispose: async () => k.dispose(async (req) => { await stop(); if (k.unreachable()?.code !== "runtime_exited") k.respond(req.id, { kind: "accepted" }); }),
    });
  };
  return [oar.defineRuntime({
    id: "acp",
    refusedSessionOptions: {},
    verifiedPlatforms: [],
    installation: async () => ({ kind: "available", via: "executable", command: process.execPath, version: "1.0.0-bench" }),
    listModels: async () => ({ kind: "ok", models: [{ id: "bench-1", displayName: "Bench 1", default: true, effortLevels: ["low", "high"] }] }),
    sessionCapabilities: () => ({ steer: false, images: false, mcpTransports: ["stdio"], taskEventTypes: [], fileChanges: false, nativeSessionFile: false }),
    session,
  })];
};
`;
  writeFileSync(runtimePath, source, "utf8");
  return runtimePath;
}

function makeTempGitRepo(repoDir, env) {
  mkdirSync(repoDir, { recursive: true });
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        repoDir,
        "-c",
        "user.name=Bench",
        "-c",
        "user.email=bench@example.invalid",
        ...args,
      ],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(repoDir, "README.md"), "# Bench Repo\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "init");
  return repoDir;
}

export function makeScenario(rootDir, name, { withRepo = false } = {}) {
  const dir = join(rootDir, name);
  const dataDir = join(dir, "data");
  const brokerRoot = join(dir, "broker");
  const homeDir = join(dir, "home");
  const sshConfigDir = join(dir, "ssh");
  const repoDir = withRepo
    ? makeTempGitRepo(join(dir, "repo"), isolatedEnv(homeDir))
    : null;
  return {
    dir,
    dataDir,
    brokerRoot,
    homeDir,
    sshConfigDir,
    repoDir,
    trackedPids: new Set(),
  };
}

async function startLocalMcpServer() {
  let calls = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result = {};
      if (body.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "bench-mcp", version: "1.0.0" },
        };
      } else if (body.method === "tools/list") {
        result = {
          tools: [
            {
              name: "bench_echo",
              description: "Deterministic echo tool for N0 benchmark",
              inputSchema: {
                type: "object",
                properties: { tag: { type: "string" } },
              },
            },
          ],
        };
      } else if (body.method === "tools/call") {
        calls += 1;
        const tag = String(body.params?.arguments?.tag ?? "none");
        result = { content: [{ type: "text", text: `echo:${tag}:${calls}` }] };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
    });
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls: () => calls,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** Host worker subprocess (`--host-worker <configPath>`) running real `startHost()`. */
async function runHostWorker(configPath) {
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const { startHost } = await import(
    pathToFileURL(join(repoRoot, "apps", "host", "src", "host.ts")).href
  );
  const host = await startHost({
    dataDir: cfg.dataDir,
    port: 0,
    hostname: "127.0.0.1",
    taskRuns: false,
    timer: false,
    warn: noop,
    ssh: { configDir: cfg.sshConfigDir },
    localDaemon: {
      backend: cfg.backend === "blood-acp" ? "blood" : cfg.backend,
      ...(cfg.backend === "blood-acp"
        ? {
            acpCommand: process.execPath,
            acpArgs: [scriptPath, "--acp-worker", cfg.dataDir],
          }
        : {}),
      root: cfg.brokerRoot,
      fingerprint: cfg.fingerprint,
      withRuntimes: cfg.backend === "blood-acp" ? undefined : cfg.runtimePath,
      loginShell: false,
      idleMs: 300_000,
      unattendedMs: 300_000,
      mcpHoldMs: 15_000,
    },
  });
  emitJsonLine({
    event: "host_ready",
    hostPid: process.pid,
    port: host.port,
    url: host.url,
    socketPath: host.localDaemon?.socketPath ?? null,
    brokerPid: host.localDaemon?.program?.hello.pid ?? null,
  });

  if (host.localDaemon !== undefined) {
    const program = await host.localDaemon.ensureConnected();
    emitJsonLine({
      event: "broker_ready",
      hostPid: process.pid,
      brokerPid: program.hello.pid,
      socketPath: host.localDaemon.socketPath,
      port: host.port,
    });
  }

  onJsonLines(process.stdin, (cmd) => {
    void handleCommand(cmd);
  });

  async function handleCommand(cmd) {
    const { id, op } = cmd;
    try {
      if (op === "broker_status") {
        const sessions = (await host.localDaemon?.runtimes.sessionsOf()) ?? [];
        emitJsonLine({ id, ok: true, result: { sessions } });
      } else if (op === "session_info") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT p.conversation_id, p.session_id FROM participant p",
        );
        for (const row of rows) {
          row.bloodManaged = host.product.sessions.blood.drivers.has(
            row.session_id,
          );
        }
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (op === "session_entries") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT session_id, message FROM session_entry WHERE session_id = ? ORDER BY seq ASC",
          cmd.sessionId,
        );
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (op === "all_entries") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT session_id, message FROM session_entry ORDER BY session_id, seq ASC",
        );
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (op === "release_project") {
        await host.product.sessions.releaseProject(cmd.projectId);
        emitJsonLine({ id, ok: true, result: { released: true } });
      } else if (op === "stop_host_only") {
        await host.stop();
        emitJsonLine({ id, ok: true, result: { stopped: "host_only" } });
        process.exit(0);
      } else if (op === "stop_all") {
        await host.localDaemon?.stopBroker(true).catch(noop);
        await host.stop();
        emitJsonLine({ id, ok: true, result: { stopped: "all" } });
        process.exit(0);
      } else {
        emitJsonLine({ id, ok: false, error: `unknown op: ${op}` });
      }
    } catch (error) {
      emitJsonLine({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function spawnHostProcess(
  scen,
  runtimePath,
  fingerprint,
  backend = "node",
) {
  mkdirSync(scen.dataDir, { recursive: true });
  mkdirSync(scen.sshConfigDir, { recursive: true });
  const cfgPath = join(
    scen.dir,
    `host-cfg-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`,
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      dataDir: scen.dataDir,
      brokerRoot: scen.brokerRoot,
      sshConfigDir: scen.sshConfigDir,
      runtimePath,
      fingerprint,
      backend,
    }),
    "utf8",
  );

  const spawnAt = performance.now();
  const child = spawn(
    process.execPath,
    ["--import", tsxLoaderUrl, scriptPath, "--host-worker", cfgPath],
    {
      cwd: repoRoot,
      env: isolatedEnv(scen.homeDir),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-16_384);
  });

  const pending = new Map();
  let nextCmdId = 1;
  const hostReadyDeferred = Promise.withResolvers();
  const brokerReadyDeferred = Promise.withResolvers();
  let hostInfo = null;
  let brokerInfo = null;

  onJsonLines(child.stdout, (msg) => {
    if (msg.event === "host_ready") {
      hostInfo = { ...msg, wallMs: performance.now() - spawnAt };
      hostReadyDeferred.resolve(hostInfo);
    } else if (msg.event === "broker_ready") {
      brokerInfo = { ...msg, wallMs: performance.now() - spawnAt };
      brokerReadyDeferred.resolve(brokerInfo);
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(String(msg.error ?? "worker command failed")));
      }
    }
  });

  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      if (hostInfo === null) {
        hostReadyDeferred.reject(
          new Error(`host exited early (${code},${signal}): ${stderr}`),
        );
      }
      if (brokerInfo === null) {
        brokerReadyDeferred.reject(
          new Error(`broker exited early (${code},${signal}): ${stderr}`),
        );
      }
      for (const entry of pending.values()) {
        entry.reject(new Error("host worker exited"));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });

  const command = (op, payload = {}, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const id = nextCmdId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`host worker op ${op} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });

  const [hostReady, brokerReady] = await Promise.all([
    hostReadyDeferred.promise,
    brokerReadyDeferred.promise,
  ]);
  return {
    hostPid: hostReady.hostPid,
    brokerPid: brokerReady.brokerPid,
    socketPath: brokerReady.socketPath,
    port: hostReady.port,
    url: hostReady.url,
    hostWallMs: hostReady.wallMs,
    fullWallMs: brokerReady.wallMs,
    command,
    exited,
  };
}

function openWireClient(
  { Wire, fromWebSocket, initialWireState, WebSocket },
  wsUrl,
) {
  let state = initialWireState();
  const listeners = new Set();
  const store = {
    getState: () => state,
    setState: (update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
      for (const listener of listeners) {
        listener(state);
      }
    },
  };
  const greetedDeferred = Promise.withResolvers();
  const wire = new Wire({
    open: (events) => fromWebSocket(new WebSocket(wsUrl), events),
    store,
    observer: { hello: () => greetedDeferred.resolve() },
  });
  wire.connect();

  const waitFor = (predicate, label, timeoutMs = 30_000) => {
    if (predicate(state)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`timed out waiting for ${label} (${timeoutMs}ms)`));
      }, timeoutMs);
      const check = (current) => {
        if (predicate(current)) {
          clearTimeout(timer);
          listeners.delete(check);
          resolve();
        }
      };
      listeners.add(check);
    });
  };

  return {
    greeted: greetedDeferred.promise,
    call: (target, action, args) => wire.call(target, action, args),
    waitFor,
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    follow: async (target) => {
      wire.subscribe(target);
      await waitFor(
        (s) => (s.targets[target]?.version ?? 0) > 0,
        `follow ${target}`,
      );
    },
    timeline: (chatId) =>
      state.targets[`conversations.${chatId}`]?.sections?.timeline?.messages ??
      [],
    sessionCore: (sessionId) =>
      state.targets[`sessions.${sessionId}`]?.sections?.core,
    close: () => wire.close(),
  };
}

async function createAgentChat(
  client,
  projectId,
  name,
  mcpUrl = null,
  runtime = "bench",
) {
  const { agent } = await client.call("agents", "create", {
    name: `${name}Agent`,
    runtime,
  });
  if (mcpUrl !== null) {
    await client.call("mcp", "add", {
      name: `${name}-mcp`,
      transport: "http",
      url: mcpUrl,
      enabled: true,
      agents: [agent.id],
    });
  }
  const { conversation } = await client.call("conversations", "create", {
    projectId,
    name: `${name}Chat`,
    agentIds: [agent.id],
  });
  await client.follow(`conversations.${conversation.id}`);
  return { agent, chat: conversation };
}

async function startBrokerBenchSession(brokerClient, hostId, cwd) {
  await brokerClient.ask("hello");
  return brokerClient.ask("session.start", {
    hostId,
    runtimeId: "bench",
    installation: {
      kind: "available",
      via: "executable",
      command: process.execPath,
      version: "1.0.0-bench",
    },
    options: { cwd },
  });
}

function summarizeTreeMem(snap, includeChildren) {
  return {
    totalPssMb: snap.totalPssMb,
    totalRssMb: snap.totalRssMb,
    hostPssMb: snap.hostPssMb,
    brokerPssMb: snap.brokerPssMb,
    totalPssKb: snap.totalPssKb,
    totalRssKb: snap.totalRssKb,
    hostPssKb: snap.hostPssKb,
    brokerPssKb: snap.brokerPssKb,
    ...(includeChildren
      ? {
          childrenPssMb: snap.childrenPssMb,
          childrenPssKb: snap.childrenPssKb,
          childCount: snap.childCount,
          rolePssKb: snap.rolePssKb,
        }
      : {}),
    processCount: snap.processCount,
  };
}

async function sendAndWaitDone(
  client,
  chatId,
  text,
  label,
  timeoutMs = 30_000,
) {
  const sent = await client.call("conversations", "send", {
    conversationId: chatId,
    text,
  });
  const replyId = sent.replies[0].id;
  await client.waitFor(
    () =>
      client
        .timeline(chatId)
        .some((row) => row.id === replyId && row.status === "done"),
    label,
    timeoutMs,
  );
  return client.timeline(chatId).find((row) => row.id === replyId);
}

async function openBrokerSocketClient(remoteProtocol, socketPath) {
  const { encodeJson, FrameDecoder, parseJson } = remoteProtocol;
  const socket = createConnection(socketPath);
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const decoder = new FrameDecoder();
  const waiting = new Map();
  const records = [];
  const recordListeners = new Set();
  let nextId = 0;

  socket.on("data", (chunk) => {
    let frames = [];
    try {
      frames = [...decoder.feed(chunk)];
      while (decoder.hasPending) {
        frames.push(...decoder.flush());
      }
    } catch {
      socket.destroy();
      return;
    }
    for (const frame of frames) {
      if (frame.type !== 1 && frame.type !== 2) {
        continue;
      }
      let msg = null;
      try {
        msg = parseJson(frame.payload);
      } catch {
        continue;
      }
      if ("method" in msg) {
        if (msg.method === "session.record") {
          const params = msg.params ?? {};
          const entry = {
            sessionId: String(params.sessionId),
            seq: Number(params.seq),
            receivedAt: performance.now(),
            record: params.record ?? {},
          };
          records.push(entry);
          for (const fn of recordListeners) {
            fn(entry);
          }
        }
        continue;
      }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const slot = waiting.get(msg.id);
        waiting.delete(msg.id);
        slot.resolve(msg);
      }
    }
  });
  socket.on("error", noop);

  const ask = (method, params = {}, timeoutMs = 15_000) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`broker rpc ${method} timed out`));
      }, timeoutMs);
      waiting.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          if (msg.error !== undefined) {
            reject(new Error(msg.error.message ?? "broker rpc error"));
          } else {
            resolve(msg.result);
          }
        },
      });
      socket.write(
        encodeJson({ jsonrpc: "2.0", id, method, params }, id, records.length),
      );
    });
  };

  const waitRecord = (predicate, label, timeoutMs = 15_000) => {
    const existing = records.find((entry) => predicate(entry));
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        recordListeners.delete(check);
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      const check = (entry) => {
        if (predicate(entry)) {
          clearTimeout(timer);
          recordListeners.delete(check);
          resolve(entry);
        }
      };
      recordListeners.add(check);
    });
  };

  return {
    records,
    ask,
    waitRecord,
    destroy: () => socket.destroy(),
    end: () => socket.end(),
  };
}

function recordTexts(entry) {
  return (entry.record?.body?.events ?? [])
    .filter((e) => e.kind === "text_delta")
    .map((e) => String(e.text ?? ""))
    .join("");
}

function recordHasTurnEnd(entry) {
  return (entry.record?.body?.events ?? []).some(
    (e) => e.kind === "turn_ended",
  );
}

function countMissingPieces(text, tag, count) {
  let missing = 0;
  for (let p = 1; p <= count; p += 1) {
    if (!text.includes(`[${tag}:p${p}/${count}]`)) {
      missing += 1;
    }
  }
  return missing;
}

function trackTree(worker, scen) {
  const snap = sampleProcessTree({
    hostPid: worker.hostPid,
    brokerPid: worker.brokerPid,
    scenarioMarker: scen.dir,
  });
  for (const pid of snap.pids) {
    scen.trackedPids.add(pid);
  }
  return snap;
}

async function stopHostAndCheckOrphans(label, worker, scen, client = null) {
  client?.close();
  await worker.command("stop_all").catch(noop);
  await worker.exited.catch(noop);
  await sleep(200);
  return assertNoOrphans(label, scen.dir, scen.trackedPids);
}

function collectEnvironmentInfo(rootDir) {
  const osRelease = (() => {
    try {
      const m = /^PRETTY_NAME="?(.*?)"?$/mu.exec(
        readFileSync("/etc/os-release", "utf8"),
      );
      return m ? m[1] : process.platform;
    } catch {
      return process.platform;
    }
  })();
  const cpuList = cpus();
  return {
    timestampUtc: new Date().toISOString(),
    gitSha: runCommandText(
      "git",
      ["-C", repoRoot, "rev-parse", "HEAD"],
      isolatedEnv(join(rootDir, "metadata")),
    ),
    os: osRelease,
    kernel: runCommandText("uname", ["-srmo"]),
    glibc: runCommandText("ldd", ["--version"]).split("\n")[0] ?? "unknown",
    cpuModel: cpuList[0]?.model?.trim() ?? "unknown",
    cpuCores: cpuList.length,
    nodeVersion: process.version,
    pnpmVersion: runCommandText("pnpm", ["-v"], {
      ...isolatedEnv(join(rootDir, "metadata")),
      COREPACK_ENABLE_NETWORK: "0",
      npm_config_offline: "true",
    }),
    bloodVersion: runCommandText("blood", ["--version"]),
    clangVersion:
      runCommandText(process.env.BLOOD_CC ?? "clang", ["--version"]).split(
        "\n",
      )[0] ?? "unavailable",
    pssSource: existsSync("/proc/self/smaps_rollup")
      ? "/proc/<pid>/smaps_rollup"
      : "unsupported",
  };
}

export async function measureStream(
  client,
  chatId,
  sessionId,
  tag,
  delayMs = 0,
) {
  const marker = `[${tag}:p1/4]`;
  let firstEventMs = null;
  let firstSource = null;
  const t0 = performance.now();
  // A push may precede the send response. Only count material visible to the WS client.
  const stop = client.observe(() => {
    const streaming =
      sessionId === null ? undefined : client.sessionCore(sessionId)?.streaming;
    const inStream = JSON.stringify(streaming ?? "").includes(marker);
    const row = client.timeline(chatId).find((r) => r.text?.includes(marker));
    if (inStream || row) {
      firstSource = inStream ? "streaming" : row.status;
      firstEventMs = performance.now() - t0;
      stop();
    }
  });
  try {
    const reply = await sendAndWaitDone(
      client,
      chatId,
      `BENCH_STREAM tag=${tag} count=4 delay_ms=${delayMs} payload_bytes=64`,
      `stream ${tag}`,
    );
    if (firstEventMs === null || !reply.text?.includes(marker)) {
      throw new Error(`Missing WebSocket marker ${marker}`);
    }
    return { firstEventMs, firstSource, doneMs: performance.now() - t0 };
  } finally {
    stop();
  }
}

export function checkSessionPieces(sessions, participants, entries, count) {
  const ids = new Map(
    participants.map((row) => [row.conversation_id, row.session_id]),
  );
  const expected = new Map();
  for (const { idx, chatId } of sessions) {
    const id = ids.get(chatId);
    if (!id || expected.has(id)) {
      throw new Error(`Invalid session for ${chatId}`);
    }
    expected.set(id, { tag: `act-${sessions.length}-${idx}`, next: 1 });
  }
  for (const row of entries) {
    const state = expected.get(row.session_id);
    for (const [marker] of String(row.message).matchAll(
      /\[act-\d+-\d+:p\d+\/\d+\]/gu,
    )) {
      if (!state || marker !== `[${state.tag}:p${state.next}/${count}]`) {
        throw new Error(
          `Unexpected marker ${marker} in session ${row.session_id}`,
        );
      }
      state.next += 1;
    }
  }
  let delivered = 0;
  for (const { tag, next } of expected.values()) {
    if (next !== count + 1) {
      throw new Error(`Incomplete stream ${tag}: ${next - 1}/${count}`);
    }
    delivered += next - 1;
  }
  return delivered;
}

/** Scenario 1: Cold start to ready (Host + LocalDaemon SessionBroker + WS hello). */
async function benchColdStart({ rootDir, runtimePath, wireDeps, iterations }) {
  const hostReadySamples = [];
  const fullReadySamples = [];
  const wsHelloSamples = [];
  let totalOrphans = 0;

  for (let i = 0; i < iterations; i += 1) {
    const scen = makeScenario(rootDir, `cold-start-${i}`);
    const t0 = performance.now();
    const worker = await spawnHostProcess(scen, runtimePath, `n0-cold-${i}`);
    const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
    await client.greeted;
    const wsHelloMs = performance.now() - t0;
    const res = await fetch(`${worker.url}/up`);
    if (!res.ok) {
      throw new Error(`GET /up failed: ${res.status}`);
    }
    hostReadySamples.push(worker.hostWallMs);
    fullReadySamples.push(worker.fullWallMs);
    wsHelloSamples.push(wsHelloMs);
    totalOrphans += await stopHostAndCheckOrphans(
      `cold-start-${i}`,
      worker,
      scen,
      client,
    );
  }

  return {
    iterations,
    hostReadyMs: summarizeMs(hostReadySamples),
    fullHostAndBrokerReadyMs: summarizeMs(fullReadySamples),
    fullReadyPlusWsHelloMs: summarizeMs(wsHelloSamples),
    orphanCount: totalOrphans,
  };
}

/** Scenario 2: First valid streamed event (Broker + Host WS) and Tool call RTT. */
async function benchLatencyAndTools({
  rootDir,
  runtimePath,
  wireDeps,
  remoteProtocol,
  streamIterations,
  toolIterations,
}) {
  const scen = makeScenario(rootDir, "latency-and-tools", { withRepo: true });
  const mcpServer = await startLocalMcpServer();
  const worker = await spawnHostProcess(scen, runtimePath, "n0-latency");
  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  let result = null;

  try {
    await client.greeted;
    const { project } = await client.call("projects", "add", {
      path: scen.repoDir,
      name: "BenchLatencyRepo",
    });

    // Part A1: Host WebSocket streamed event latency.
    const { chat: streamChat } = await createAgentChat(
      client,
      project.id,
      "BenchStream",
    );
    await sendAndWaitDone(
      client,
      streamChat.id,
      "BENCH_STREAM tag=warm count=1 delay_ms=0 payload_bytes=16",
      "stream warmup",
    );
    const infoA = await worker.command("session_info");
    const streamSessionId = infoA.rows.find(
      (r) => r.conversation_id === streamChat.id,
    ).session_id;
    await client.follow(`sessions.${streamSessionId}`);

    const firstEventSamples = [];
    const fullTurnSamples = [];
    for (let i = 0; i < streamIterations; i += 1) {
      const tag = `s-${i}`;
      const { firstEventMs, doneMs } = await measureStream(
        client,
        streamChat.id,
        streamSessionId,
        tag,
      );
      firstEventSamples.push(firstEventMs);
      fullTurnSamples.push(doneMs);
    }

    const entries = await worker.command("session_entries", {
      sessionId: streamSessionId,
    });
    const combinedStream = entries.rows
      .map((r) => String(r.message ?? ""))
      .join("\n");
    let streamDropped = 0;
    for (let i = 0; i < streamIterations; i += 1) {
      streamDropped += countMissingPieces(combinedStream, `s-${i}`, 4);
    }
    if (streamDropped !== 0) {
      throw new Error(`Host WS stream dropped ${streamDropped} events`);
    }

    // Part A2: Unpaced Broker-layer first valid streamed event (explicitly disposed after).
    const brokerFirstEventSamples = [];
    let brokerStreamDropped = 0;
    const brokerClient = await openBrokerSocketClient(
      remoteProtocol,
      worker.socketPath,
    );
    let brokerSessId = null;
    try {
      const started = await startBrokerBenchSession(
        brokerClient,
        "bench-broker-stream-host",
        scen.dir,
      );
      brokerSessId = started.sessionId;
      let cursorSeq = started.lastSeq ?? -1;

      await brokerClient.ask("session.control", {
        sessionId: brokerSessId,
        op: "prompt",
        args: {
          input: "BENCH_STREAM tag=bwarm count=1 delay_ms=0 payload_bytes=16",
        },
      });
      const warmEnd = await brokerClient.waitRecord(
        (r) =>
          r.sessionId === brokerSessId &&
          r.seq > cursorSeq &&
          recordHasTurnEnd(r),
        "broker stream warmup",
      );
      cursorSeq = warmEnd.seq;

      for (let i = 0; i < streamIterations; i += 1) {
        const tag = `bs-${i}`;
        const afterSeq = cursorSeq;
        const t0 = performance.now();
        await brokerClient.ask("session.control", {
          sessionId: brokerSessId,
          op: "prompt",
          args: {
            input: `BENCH_STREAM tag=${tag} count=4 delay_ms=5 payload_bytes=64`,
          },
        });
        const firstRec = await brokerClient.waitRecord(
          (r) =>
            r.sessionId === brokerSessId &&
            r.seq > afterSeq &&
            recordTexts(r).includes(`[${tag}:p1/4]`),
          `broker stream ${i} p1`,
        );
        brokerFirstEventSamples.push(firstRec.receivedAt - t0);
        const endRec = await brokerClient.waitRecord(
          (r) =>
            r.sessionId === brokerSessId &&
            r.seq >= firstRec.seq &&
            recordHasTurnEnd(r),
          `broker stream ${i} end`,
        );
        const turnText = brokerClient.records
          .filter(
            (r) =>
              r.sessionId === brokerSessId &&
              r.seq > afterSeq &&
              r.seq <= endRec.seq,
          )
          .map((r) => recordTexts(r))
          .join("\n");
        brokerStreamDropped += countMissingPieces(turnText, tag, 4);
        cursorSeq = endRec.seq;
      }
    } finally {
      if (brokerSessId !== null) {
        await brokerClient
          .ask("session.control", { sessionId: brokerSessId, op: "dispose" })
          .catch(noop);
      }
      brokerClient.end();
    }
    if (brokerStreamDropped !== 0) {
      throw new Error(`Broker stream dropped ${brokerStreamDropped} events`);
    }

    // Part B: Tool call round-trip latency (full MCP stdio -> Broker -> Host -> HTTP MCP).
    const { chat: toolChat } = await createAgentChat(
      client,
      project.id,
      "BenchTool",
      mcpServer.url,
    );
    await sendAndWaitDone(
      client,
      toolChat.id,
      "BENCH_TOOL tag=twarm",
      "tool warmup",
    );
    if (mcpServer.calls() < 1) {
      throw new Error("MCP tool server was not reached during tool warmup");
    }

    const toolTurnRttSamples = [];
    const mcpBridgeRttSamples = [];
    const callsBefore = mcpServer.calls();
    for (let i = 0; i < toolIterations; i += 1) {
      const tag = `t-${i}`;
      const t0 = performance.now();
      const row = await sendAndWaitDone(
        client,
        toolChat.id,
        `BENCH_TOOL tag=${tag}`,
        `tool iter ${i}`,
      );
      toolTurnRttSamples.push(performance.now() - t0);
      const txt = String(row?.text ?? "");
      if (!txt.includes(`[${tag}:tool_ok:echo:${tag}:`)) {
        throw new Error(`tool iter ${i} missing echo payload: ${txt}`);
      }
      const rttMatch = /mcp_rtt_ms=([0-9.]+)/u.exec(txt);
      if (rttMatch !== null) {
        mcpBridgeRttSamples.push(Number(rttMatch[1]));
      }
    }
    const verifiedCalls = mcpServer.calls() - callsBefore;
    if (verifiedCalls !== toolIterations) {
      throw new Error(
        `expected ${toolIterations} MCP calls, got ${verifiedCalls}`,
      );
    }

    trackTree(worker, scen);
    result = {
      streamIterations,
      brokerFirstStreamedEventMs: summarizeMs(brokerFirstEventSamples),
      brokerStreamDroppedEvents: brokerStreamDropped,
      firstValidStreamedEventMs: summarizeMs(firstEventSamples),
      fullStreamTurnMs: summarizeMs(fullTurnSamples),
      streamDroppedEvents: streamDropped,
      toolIterations,
      toolCallEndToEndTurnMs: summarizeMs(toolTurnRttSamples),
      toolCallMcpBridgeRttMs: summarizeMs(mcpBridgeRttSamples),
      toolMcpCallsVerified: verifiedCalls,
    };
  } finally {
    await mcpServer.close();
    await stopHostAndCheckOrphans("latency-and-tools", worker, scen, client);
  }
  return result;
}

/**
 * Scenario 3: Reconnect / reattach recovery latency.
 * - Part A: Broker socket disconnect -> `hello` + `session.attach` replay.
 * - Part B: Full Host restart mid-stream (`count=25, delay_ms=150` = 3.6s stream) so Host #2
 *   reattaches while the Broker is still actively streaming (asserted via `midStreamReattached`).
 */
async function benchReconnectReattach({
  rootDir,
  runtimePath,
  wireDeps,
  remoteProtocol,
  socketIterations,
  hostRestartIterations,
}) {
  // Part A: Broker socket disconnect -> reattach recovery.
  const sockScen = makeScenario(rootDir, "reconnect-socket");
  const sockWorker = await spawnHostProcess(
    sockScen,
    runtimePath,
    "n0-reattach-sock",
  );
  const brokerReattachSamples = [];
  let brokerDropped = 0;

  try {
    const setupClient = await openBrokerSocketClient(
      remoteProtocol,
      sockWorker.socketPath,
    );
    const started = await startBrokerBenchSession(
      setupClient,
      "bench-reattach-host",
      sockScen.dir,
    );
    const sessionId = started.sessionId;
    setupClient.end();

    for (let i = 0; i < socketIterations; i += 1) {
      const tag = `sock-${i}`;
      const cA = await openBrokerSocketClient(
        remoteProtocol,
        sockWorker.socketPath,
      );
      await cA.ask("hello");
      const preAttach = await cA.ask("session.attach", {
        sessionId,
        afterSeq: -1,
      });
      const baselineSeq = preAttach.toSeq;

      await cA.ask("session.control", {
        sessionId,
        op: "prompt",
        args: {
          input: `BENCH_STREAM tag=${tag} count=8 delay_ms=35 payload_bytes=64`,
        },
      });
      const firstPiece = await cA.waitRecord(
        (r) =>
          r.sessionId === sessionId &&
          r.seq > baselineSeq &&
          recordTexts(r).includes(`[${tag}:p1/8]`),
        `sock iter ${i} p1`,
      );
      const cutSeq = firstPiece.seq;
      const beforeTexts = cA.records
        .filter(
          (r) =>
            r.sessionId === sessionId && r.seq > baselineSeq && r.seq <= cutSeq,
        )
        .map((r) => recordTexts(r));
      cA.destroy();
      // Let >= 1 missed event buffer in the broker ring while disconnected.
      await sleep(55);

      const t0 = performance.now();
      const cB = await openBrokerSocketClient(
        remoteProtocol,
        sockWorker.socketPath,
      );
      await cB.ask("hello");
      const attached = await cB.ask("session.attach", {
        sessionId,
        afterSeq: cutSeq,
      });
      // The broker flushes replay records before answering attach. Later live records do not count.
      const recovered = cB.records.find(
        (r) =>
          r.sessionId === sessionId &&
          r.seq > cutSeq &&
          r.seq <= attached.toSeq &&
          recordTexts(r).includes(`[${tag}:p`),
      );
      if (!(attached.replayed > 0) || !recovered) {
        throw new Error(`sock iter ${i}: no buffered marker replayed`);
      }
      brokerReattachSamples.push(recovered.receivedAt - t0);

      await cB.waitRecord(
        (r) =>
          r.sessionId === sessionId &&
          r.seq >= recovered.seq &&
          recordHasTurnEnd(r),
        `sock iter ${i} end`,
      );
      const combined = [
        ...beforeTexts,
        ...cB.records
          .filter((r) => r.sessionId === sessionId && r.seq > cutSeq)
          .map((r) => recordTexts(r)),
      ].join("\n");
      brokerDropped += countMissingPieces(combined, tag, 8);
      cB.end();
    }
    trackTree(sockWorker, sockScen);
  } finally {
    await stopHostAndCheckOrphans("reconnect-socket", sockWorker, sockScen);
  }
  if (brokerDropped !== 0) {
    throw new Error(`socket reattach dropped ${brokerDropped} events`);
  }

  return {
    brokerSocketReattach: {
      iterations: socketIterations,
      recoveryMs: summarizeMs(brokerReattachSamples),
      droppedEvents: brokerDropped,
      orphanCount: 0,
    },
    fullHostRestartReattach: await benchHostRestart({
      rootDir,
      runtimePath,
      wireDeps,
      hostRestartIterations,
      backend: "node",
      runtime: "bench",
    }),
  };
}

async function benchHostRestart({
  rootDir,
  runtimePath,
  wireDeps,
  hostRestartIterations,
  backend,
  runtime,
}) {
  // Part B: Full Host restart mid-stream -> live Broker reattach + completion.
  const hostRestartSamples = [];
  let hostRestartDropped = 0;
  let hostRestartOrphans = 0;
  let liveMidStreamConfirmed = 0;
  const restartPieces = 25;
  const restartDelayMs = 150;

  for (let i = 0; i < hostRestartIterations; i += 1) {
    const scen = makeScenario(rootDir, `restart-${backend}-${i}`, {
      withRepo: true,
    });
    const fp = `n0-restart-${i}`;
    const host1 = await spawnHostProcess(scen, runtimePath, fp, backend);
    const originalBrokerPid = host1.brokerPid;
    let c1 = null;
    let c2 = null;
    let host2 = null;

    try {
      c1 = openWireClient(wireDeps, `ws://127.0.0.1:${host1.port}/ws`);
      await c1.greeted;
      const { project } = await c1.call("projects", "add", {
        path: scen.repoDir,
        name: `RestartRepo${i}`,
      });
      const { chat } = await createAgentChat(
        c1,
        project.id,
        `Restart${i}`,
        null,
        runtime,
      );
      await sendAndWaitDone(
        c1,
        chat.id,
        `BENCH_STREAM tag=hrw-${i} count=1 delay_ms=0 payload_bytes=16`,
        `host restart ${i} warmup`,
      );
      const info = await host1.command("session_info");
      const sessionId = info.rows.find(
        (r) => r.conversation_id === chat.id,
      ).session_id;
      await c1.follow(`sessions.${sessionId}`);

      const tag = `hr-${i}`;
      const sent = await c1.call("conversations", "send", {
        conversationId: chat.id,
        text: `BENCH_STREAM tag=${tag} count=${restartPieces} delay_ms=${restartDelayMs} payload_bytes=64`,
      });
      const replyId = sent.replies[0].id;
      // The paired ACP path exposes the active turn on both hosts, but only
      // the legacy Fold path publishes partial text in core.streaming.
      await c1.waitFor(
        () =>
          runtime === "acp"
            ? c1.sessionCore(sessionId)?.running === true
            : JSON.stringify(
                c1.sessionCore(sessionId)?.streaming ?? "",
              ).includes(`[${tag}:p1/${restartPieces}]`),
        `host restart ${i} active prompt`,
      );

      // Stop Host #1 ONLY — Broker and Agent keep streaming live!
      c1.close();
      c1 = null;
      await host1.command("stop_host_only");
      await host1.exited;

      const t0 = performance.now();
      host2 = await spawnHostProcess(scen, runtimePath, fp, backend);
      if (host2.brokerPid !== originalBrokerPid) {
        throw new Error(
          `expected reattach to broker pid ${originalBrokerPid}, got ${host2.brokerPid}`,
        );
      }

      c2 = openWireClient(wireDeps, `ws://127.0.0.1:${host2.port}/ws`);
      await c2.greeted;
      await c2.follow(`conversations.${chat.id}`);
      await c2.follow(`sessions.${sessionId}`);

      // Require live reattachment. Final text alone is insufficient.
      const midPiecePattern = new RegExp(
        `\\[${tag}:p(?:[2-9]|1\\d|2[0-4])/${restartPieces}\\]`,
        "u",
      );
      let observedMidStream = false;
      await c2.waitFor(() => {
        const row = c2.timeline(chat.id).find((r) => r.id === replyId);
        const streamingText = JSON.stringify(
          c2.sessionCore(sessionId)?.streaming ?? "",
        );
        if (
          row !== undefined &&
          row.status === "working" &&
          (runtime === "acp"
            ? c2.sessionCore(sessionId)?.running === true
            : midPiecePattern.test(streamingText))
        ) {
          observedMidStream = true;
          return true;
        }
        return row !== undefined && row.status === "done";
      }, `host restart ${i} live mid-stream reattach`);
      hostRestartSamples.push(performance.now() - t0);
      if (!observedMidStream) {
        throw new Error(
          `host restart ${i} finished before Host #2 observed live mid-stream reattach`,
        );
      }
      liveMidStreamConfirmed += 1;

      await c2.waitFor(
        () =>
          c2
            .timeline(chat.id)
            .some((row) => row.id === replyId && row.status === "done"),
        `host restart ${i} turn complete`,
      );
      const entries = await host2.command("all_entries");
      const combined = entries.rows
        .map((r) => String(r.message ?? ""))
        .join("\n");
      hostRestartDropped += countMissingPieces(combined, tag, restartPieces);
      if (combined.split(`[${tag}:p`).length - 1 !== restartPieces) {
        throw new Error(`host restart ${i}: missing or replayed pieces`);
      }
      trackTree(host2, scen);
    } finally {
      c1?.close();
      hostRestartOrphans += await stopHostAndCheckOrphans(
        `reconnect-host-${i}`,
        host2 ?? host1,
        scen,
        c2,
      );
    }
  }
  if (hostRestartDropped !== 0) {
    throw new Error(
      `host restart reattach dropped ${hostRestartDropped} events`,
    );
  }

  return {
    iterations: hostRestartIterations,
    liveMidStreamConfirmed,
    recoveryMs: summarizeMs(hostRestartSamples),
    droppedEvents: hostRestartDropped,
    orphanCount: hostRestartOrphans,
  };
}

/** Scenario 4: Concurrent sessions (N = 1, 20, 100) idle + active + post-release + teardown. */
async function benchConcurrencyTier({
  rootDir,
  runtimePath,
  wireDeps,
  sessionCount,
  eventsPerSession,
  streamDelayMs,
  payloadBytes,
}) {
  const scen = makeScenario(rootDir, `concurrency-${sessionCount}`, {
    withRepo: true,
  });
  const worker = await spawnHostProcess(
    scen,
    runtimePath,
    `n0-c${sessionCount}`,
  );
  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);

  try {
    await client.greeted;
    await sleep(200);
    const baseline0 = trackTree(worker, scen);

    const { project } = await client.call("projects", "add", {
      path: scen.repoDir,
      name: `ConcRepo-${sessionCount}`,
    });
    const sessions = [];
    for (let i = 0; i < sessionCount; i += 1) {
      const { chat } = await createAgentChat(
        client,
        project.id,
        `BenchC${sessionCount}-${String(i).padStart(3, "0")}`,
      );
      sessions.push({ idx: i, chatId: chat.id });
    }

    const tOpenStart = performance.now();
    for (let start = 0; start < sessions.length; start += 10) {
      await Promise.all(
        sessions
          .slice(start, start + 10)
          .map((s) =>
            sendAndWaitDone(
              client,
              s.chatId,
              `BENCH_STREAM tag=open-${s.idx} count=1 delay_ms=0 payload_bytes=16`,
              `open session ${s.idx}`,
              60_000,
            ),
          ),
      );
    }
    const openAllMs = performance.now() - tOpenStart;

    const brokerStatus = await worker.command("broker_status");
    const liveCount = brokerStatus.sessions.filter((s) => s.live).length;
    if (liveCount !== sessionCount) {
      throw new Error(
        `expected ${sessionCount} live broker sessions, got ${liveCount}`,
      );
    }

    await sleep(300);
    const idleMem = trackTree(worker, scen);

    let peakActive = trackTree(worker, scen);
    const samplerState = { active: true };
    const samplerPromise = (async () => {
      while (samplerState.active) {
        const snap = trackTree(worker, scen);
        if (snap.totalPssKb > peakActive.totalPssKb) {
          peakActive = snap;
        }
        await sleep(80);
      }
    })();

    const tActiveStart = performance.now();
    await Promise.all(
      sessions.map((s) =>
        sendAndWaitDone(
          client,
          s.chatId,
          `BENCH_STREAM tag=act-${sessionCount}-${s.idx} count=${eventsPerSession} delay_ms=${streamDelayMs} payload_bytes=${payloadBytes}`,
          `active session ${s.idx}`,
          120_000,
        ),
      ),
    );
    const activeWallMs = performance.now() - tActiveStart;
    samplerState.active = false;
    await samplerPromise;

    const allEntries = await worker.command("all_entries", {}, 60_000);
    const participants = await worker.command("session_info");
    const deliveredEvents = checkSessionPieces(
      sessions,
      participants.rows,
      allEntries.rows,
      eventsPerSession,
    );
    const totalExpectedEvents = sessionCount * eventsPerSession;
    const droppedEvents = totalExpectedEvents - deliveredEvents;

    await worker.command("release_project", { projectId: project.id }, 60_000);
    const releaseDeadline = Date.now() + 60_000;
    while (Date.now() < releaseDeadline) {
      const st = await worker.command("broker_status");
      const snapNow = trackTree(worker, scen);
      if (
        st.sessions.filter((s) => s.live).length === 0 &&
        snapNow.sessionChildren === 0
      ) {
        break;
      }
      await sleep(100);
    }
    await sleep(500);

    const postReleaseMem = trackTree(worker, scen);
    const status = await worker.command("broker_status");
    const live = status.sessions.filter((s) => s.live).length;
    if (live !== 0 || postReleaseMem.sessionChildren !== 0) {
      throw new Error(
        `concurrency=${sessionCount} left ${live} live sessions and ${postReleaseMem.sessionChildren} session processes after release`,
      );
    }

    const postShutdownOrphanCount = await stopHostAndCheckOrphans(
      `concurrency-${sessionCount}`,
      worker,
      scen,
      client,
    );
    const activeSec = activeWallMs / 1000;
    return {
      sessionCount,
      eventsPerSession,
      totalExpectedEvents,
      deliveredEvents,
      droppedEvents,
      openAllSessionsMs: Number(openAllMs.toFixed(2)),
      activeBurstMs: Number(activeWallMs.toFixed(2)),
      throughputEventsPerSec: Number(
        (totalExpectedEvents / activeSec).toFixed(1),
      ),
      throughputTurnsPerSec: Number((sessionCount / activeSec).toFixed(2)),
      baselineZeroSessions: summarizeTreeMem(baseline0, false),
      idle: summarizeTreeMem(idleMem, true),
      activePeak: summarizeTreeMem(peakActive, true),
      postReleaseRetained: {
        ...summarizeTreeMem(postReleaseMem, false),
        deltaOverBaselinePssMb: Number(
          (postReleaseMem.totalPssMb - baseline0.totalPssMb).toFixed(2),
        ),
        childCount: postReleaseMem.childCount,
      },
      postShutdownOrphanCount,
    };
  } catch (error) {
    client.close();
    await worker.command("stop_all").catch(noop);
    await worker.exited.catch(noop);
    forceKillOrphans(findOrphans(scen.dir, scen.trackedPids));
    throw error;
  }
}

function printHumanSummary(report) {
  const { env, coldStart, latencyAndTools, reconnectReattach, concurrency } =
    report;
  console.log("=== Yuki Node.js N0 Baseline Benchmark ===");
  console.log(
    `SHA: ${env.gitSha} | Node: ${env.nodeVersion} | Blood: ${env.bloodVersion}`,
  );
  console.log(
    `OS: ${env.os} | Kernel: ${env.kernel} | glibc: ${env.glibc} | CPU: ${env.cpuModel} (${env.cpuCores} vCPU)`,
  );
  console.log(`Memory source: ${env.pssSource}\n`);

  console.log("[1] Cold Start to Ready (ms)");
  console.log(
    `  Host ready (n=${coldStart.iterations}):          p50=${coldStart.hostReadyMs.p50} ms | p95=${coldStart.hostReadyMs.p95} ms`,
  );
  console.log(
    `  Host + Broker ready (n=${coldStart.iterations}): p50=${coldStart.fullHostAndBrokerReadyMs.p50} ms | p95=${coldStart.fullHostAndBrokerReadyMs.p95} ms`,
  );
  console.log(
    `  Host + Broker + WS hello:   p50=${coldStart.fullReadyPlusWsHelloMs.p50} ms | p95=${coldStart.fullReadyPlusWsHelloMs.p95} ms | orphans=${coldStart.orphanCount}\n`,
  );

  console.log("[2] Streaming & Tool Call Latency (ms)");
  console.log(
    `  Broker first streamed event (n=${latencyAndTools.streamIterations}): p50=${latencyAndTools.brokerFirstStreamedEventMs.p50} ms | p95=${latencyAndTools.brokerFirstStreamedEventMs.p95} ms | dropped=${latencyAndTools.brokerStreamDroppedEvents}`,
  );
  console.log(
    `  Host WS first valid event (n=${latencyAndTools.streamIterations}):   p50=${latencyAndTools.firstValidStreamedEventMs.p50} ms | p95=${latencyAndTools.firstValidStreamedEventMs.p95} ms | dropped=${latencyAndTools.streamDroppedEvents}`,
  );
  console.log(
    `  Tool call end-to-end RTT (n=${latencyAndTools.toolIterations}):    p50=${latencyAndTools.toolCallEndToEndTurnMs.p50} ms | p95=${latencyAndTools.toolCallEndToEndTurnMs.p95} ms`,
  );
  console.log(
    `  Tool call MCP bridge RTT (n=${latencyAndTools.toolIterations}):    p50=${latencyAndTools.toolCallMcpBridgeRttMs.p50} ms | p95=${latencyAndTools.toolCallMcpBridgeRttMs.p95} ms | verified=${latencyAndTools.toolMcpCallsVerified}\n`,
  );

  console.log("[3] Reconnect / Reattach Recovery Latency (ms)");
  console.log(
    `  Broker socket reattach (n=${reconnectReattach.brokerSocketReattach.iterations}):     p50=${reconnectReattach.brokerSocketReattach.recoveryMs.p50} ms | p95=${reconnectReattach.brokerSocketReattach.recoveryMs.p95} ms | dropped=${reconnectReattach.brokerSocketReattach.droppedEvents} | orphans=${reconnectReattach.brokerSocketReattach.orphanCount}`,
  );
  console.log(
    `  Full Host restart reattach (n=${reconnectReattach.fullHostRestartReattach.iterations}): p50=${reconnectReattach.fullHostRestartReattach.recoveryMs.p50} ms | p95=${reconnectReattach.fullHostRestartReattach.recoveryMs.p95} ms | liveMidStream=${reconnectReattach.fullHostRestartReattach.liveMidStreamConfirmed}/${reconnectReattach.fullHostRestartReattach.iterations} | dropped=${reconnectReattach.fullHostRestartReattach.droppedEvents} | orphans=${reconnectReattach.fullHostRestartReattach.orphanCount}\n`,
  );

  console.log("[4] Concurrent Sessions (Whole Process-Tree PSS & RSS)");
  for (const tier of concurrency) {
    const sign =
      tier.postReleaseRetained.deltaOverBaselinePssMb >= 0 ? "+" : "";
    console.log(
      `  N=${String(tier.sessionCount).padStart(3)} | ` +
        `0-sess=${tier.baselineZeroSessions.totalPssMb}MB | ` +
        `Idle=${tier.idle.totalPssMb}MB (RSS=${tier.idle.totalRssMb}MB, procs=${tier.idle.processCount}) | ` +
        `ActivePeak=${tier.activePeak.totalPssMb}MB (RSS=${tier.activePeak.totalRssMb}MB) | ` +
        `Throughput=${tier.throughputEventsPerSec} ev/s (${tier.throughputTurnsPerSec} turns/s) | ` +
        `PostRelease=${tier.postReleaseRetained.totalPssMb}MB (${sign}${tier.postReleaseRetained.deltaOverBaselinePssMb}MB) | ` +
        `dropped=${tier.droppedEvents} | orphans=${tier.postShutdownOrphanCount}`,
    );
  }
}

/**
 * Linux, Node 24. Build with "node scripts/native.mjs server:build", then run
 * "node scripts/blood-n0-baseline.mjs --compare --rounds 2 --sessions 1".
 * Both paths use the formal Node Host and the same offline OAR runtime. The
 * Blood path includes the production adapter. Each round starts fresh DBs.
 * --acp adds a separate native ACP arm with the same payload and pacing.
 * First turn observes the chat timeline. Warm turns also observe session
 * streaming. firstSource="done" means no earlier visible output was seen.
 * PSS is in MiB, including Agent, adapter and shim processes. The 1 s sample
 * reports live sessions even when project release did not close them.
 */
export function parseBackendFlag(argv) {
  const idx = argv.indexOf("--backend");
  if (idx === -1) {
    return null;
  }
  const value = argv[idx + 1];
  if (value !== "node" && value !== "blood" && value !== "both") {
    throw new Error(
      `Invalid --backend ${JSON.stringify(value)}; expected "node", "blood", or "both"`,
    );
  }
  return value;
}

export function parsePairedSessionsFlag(argv) {
  const idx = argv.indexOf("--sessions");
  if (idx === -1) {
    return null;
  }
  const raw = argv[idx + 1];
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      "Expected comma-separated positive integers for --sessions (e.g. --sessions 1,20,100)",
    );
  }
  const parts = raw.split(",").map((part) => part.trim());
  const tiers = [];
  const seen = new Set();
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) {
      throw new Error(`Invalid --sessions entry ${JSON.stringify(part)}`);
    }
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new Error(`Expected positive integer in --sessions, got ${part}`);
    }
    if (!seen.has(n)) {
      seen.add(n);
      tiers.push(n);
    }
  }
  if (tiers.length === 0) {
    throw new Error("Expected at least one session tier for --sessions");
  }
  return tiers;
}

async function benchPairedColdStart({
  rootDir,
  acpRuntimePath,
  wireDeps,
  backends,
  iterations,
}) {
  const perBackend = {};
  for (const backend of backends) {
    perBackend[backend] = {
      hostReadySamples: [],
      fullReadySamples: [],
      brokerDeltaSamples: [],
      wsHelloSamples: [],
      orphanCount: 0,
    };
  }
  for (let i = 0; i < iterations; i += 1) {
    for (let b = 0; b < backends.length; b += 1) {
      const backend = backends[(i + b) % backends.length];
      const tag = backend === "blood" ? "b" : "n";
      const spawnKind = backend === "blood" ? "blood-acp" : "node";
      const scen = makeScenario(rootDir, `c-${tag}-${i}`);
      const t0 = performance.now();
      const worker = await spawnHostProcess(
        scen,
        acpRuntimePath,
        `${tag}c${i}`,
        spawnKind,
      );
      const client = openWireClient(
        wireDeps,
        `ws://127.0.0.1:${worker.port}/ws`,
      );
      await client.greeted;
      const wsHelloMs = performance.now() - t0;
      const res = await fetch(`${worker.url}/up`);
      if (!res.ok) {
        throw new Error(`GET /up failed (${backend}): ${res.status}`);
      }
      const bucket = perBackend[backend];
      bucket.hostReadySamples.push(worker.hostWallMs);
      bucket.fullReadySamples.push(worker.fullWallMs);
      bucket.brokerDeltaSamples.push(
        Math.max(0, worker.fullWallMs - worker.hostWallMs),
      );
      bucket.wsHelloSamples.push(wsHelloMs);
      bucket.orphanCount += await stopHostAndCheckOrphans(
        `paired-cold-${backend}-${i}`,
        worker,
        scen,
        client,
      );
    }
  }
  const out = {};
  for (const backend of backends) {
    const bucket = perBackend[backend];
    out[backend] = {
      iterations,
      hostReadyMs: summarizeMs(bucket.hostReadySamples),
      fullHostAndBrokerReadyMs: summarizeMs(bucket.fullReadySamples),
      brokerStartupDeltaMs: summarizeMs(bucket.brokerDeltaSamples),
      fullReadyPlusWsHelloMs: summarizeMs(bucket.wsHelloSamples),
      orphanCount: bucket.orphanCount,
    };
  }
  return out;
}

// Both brokers drive the same ACP worker. This times a turn with a loopback
// tool, not the Host's separate stdio-to-HTTP bridge measured by N0.
async function measureAcpToolTurns(client, chatId, iterations) {
  const server = await startLocalMcpServer();
  const samples = [];
  try {
    const port = new URL(server.url).port;
    for (let i = 0; i <= iterations; i++) {
      const tag = `paired-${i}`;
      const start = performance.now();
      const row = await sendAndWaitDone(
        client,
        chatId,
        `BENCH_TOOL tag=${tag} port=${port}`,
        tag,
      );
      if (i > 0) {
        samples.push(performance.now() - start);
      }
      if (
        !String(row?.text).includes(`echo:${tag}:${i + 1}`) ||
        server.calls() !== i + 1
      ) {
        throw new Error(`Missing or duplicated tool result for ${tag}`);
      }
    }
    return summarizeMs(samples);
  } finally {
    await server.close();
  }
}

async function benchPairedFirstEvent({
  rootDir,
  acpRuntimePath,
  wireDeps,
  backend,
  warmIterations,
}) {
  const tag = backend === "blood" ? "b" : "n";
  const spawnKind = backend === "blood" ? "blood-acp" : "node";
  const scen = makeScenario(rootDir, `l-${tag}`, {
    withRepo: true,
  });
  const worker = await spawnHostProcess(
    scen,
    acpRuntimePath,
    `${tag}l`,
    spawnKind,
  );
  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  let result = null;
  try {
    await client.greeted;
    const { project } = await client.call("projects", "add", {
      path: scen.repoDir,
      name: `PairedLatency-${backend}`,
    });
    const { chat } = await createAgentChat(
      client,
      project.id,
      "PairedAcp",
      null,
      "acp",
    );
    const coldTurn = await measureStream(client, chat.id, null, "cold");
    const { rows } = await worker.command("session_info");
    verifyRoute(spawnKind, [{ idx: 0, chatId: chat.id }], rows);
    const sessionId = rows.find(
      (r) => r.conversation_id === chat.id,
    ).session_id;
    await client.follow(`sessions.${sessionId}`);

    const firstEventSamples = [];
    const fullTurnSamples = [];
    let streamingPushCount = 0;
    for (let i = 0; i < warmIterations; i += 1) {
      const sample = await measureStream(client, chat.id, sessionId, `w-${i}`);
      firstEventSamples.push(sample.firstEventMs);
      fullTurnSamples.push(sample.doneMs);
      if (sample.firstSource === "streaming") {
        streamingPushCount += 1;
      }
    }

    const entries = await worker.command("session_entries", { sessionId });
    const combined = entries.rows
      .map((r) => String(r.message ?? ""))
      .join("\n");
    let droppedEvents = countMissingPieces(combined, "cold", 4);
    for (let i = 0; i < warmIterations; i += 1) {
      droppedEvents += countMissingPieces(combined, `w-${i}`, 4);
    }
    if (droppedEvents !== 0) {
      throw new Error(`${backend} latency run dropped ${droppedEvents} events`);
    }
    trackTree(worker, scen);
    result = {
      toolTurnMs: await measureAcpToolTurns(client, chat.id, warmIterations),
      backend,
      warmIterations,
      coldFirstEventMs: Number(coldTurn.firstEventMs.toFixed(2)),
      coldFirstSource: coldTurn.firstSource,
      coldFullTurnMs: Number(coldTurn.doneMs.toFixed(2)),
      warmFirstEventMs: summarizeMs(firstEventSamples),
      warmFullTurnMs: summarizeMs(fullTurnSamples),
      streamingPushCount,
      droppedEvents,
      errors: 0,
    };
  } finally {
    const orphans = await stopHostAndCheckOrphans(
      `paired-latency-${backend}`,
      worker,
      scen,
      client,
    );
    if (result !== null) {
      result.orphanCount = orphans;
    }
  }
  return result;
}

async function benchPairedConcurrencyTier({
  rootDir,
  acpRuntimePath,
  wireDeps,
  backend,
  sessionCount,
  eventsPerSession,
  streamDelayMs,
  payloadBytes,
}) {
  const tag = backend === "blood" ? "b" : "n";
  const spawnKind = backend === "blood" ? "blood-acp" : "node";
  const scen = makeScenario(rootDir, `s${sessionCount}-${tag}`, {
    withRepo: true,
  });
  const worker = await spawnHostProcess(
    scen,
    acpRuntimePath,
    `${tag}${sessionCount}`,
    spawnKind,
  );
  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  try {
    await client.greeted;
    await sleep(200);
    const baseline0 = trackTree(worker, scen);

    const { project } = await client.call("projects", "add", {
      path: scen.repoDir,
      name: `PairedConc-${backend}-${sessionCount}`,
    });
    const sessions = [];
    for (let i = 0; i < sessionCount; i += 1) {
      const { chat } = await createAgentChat(
        client,
        project.id,
        `PairedC${sessionCount}-${String(i).padStart(3, "0")}`,
        null,
        "acp",
      );
      sessions.push({ idx: i, chatId: chat.id });
    }

    const tOpenStart = performance.now();
    await Promise.all(
      sessions.map((s) =>
        sendAndWaitDone(
          client,
          s.chatId,
          `BENCH_STREAM tag=open-${s.idx} count=1 delay_ms=0 payload_bytes=16`,
          `open ${backend} session ${s.idx}`,
          60_000,
        ),
      ),
    );
    const openAllMs = performance.now() - tOpenStart;

    const participants = await worker.command("session_info");
    verifyRoute(spawnKind, sessions, participants.rows);
    const brokerStatus = await worker.command("broker_status");
    const liveCount = brokerStatus.sessions.filter((s) => s.live).length;
    if (liveCount !== sessionCount) {
      throw new Error(
        `${backend} expected ${sessionCount} live broker sessions, got ${liveCount}`,
      );
    }

    await sleep(300);
    const idleMem = trackTree(worker, scen);
    const expectedBrokerRole =
      backend === "blood" ? "bloodBroker" : "nodeBroker";
    if (
      idleMem.roles[expectedBrokerRole] !== 1 ||
      idleMem.roles.acpAgent !== sessionCount ||
      Boolean(idleMem.roles.adapter)
    ) {
      throw new Error(
        `Unexpected ${backend} process tree at N=${sessionCount}: ${JSON.stringify(idleMem.roles)}`,
      );
    }

    let peakActive = idleMem;
    const samplerState = { active: true };
    const samplerPromise = (async () => {
      while (samplerState.active) {
        const snap = trackTree(worker, scen);
        if (snap.totalPssKb > peakActive.totalPssKb) {
          peakActive = snap;
        }
        await sleep(80);
      }
    })();

    const tActiveStart = performance.now();
    const replies = await Promise.all(
      sessions.map((s) =>
        sendAndWaitDone(
          client,
          s.chatId,
          `BENCH_STREAM tag=act-${sessionCount}-${s.idx} count=${eventsPerSession} delay_ms=${streamDelayMs} payload_bytes=${payloadBytes}`,
          `active ${backend} session ${s.idx}`,
          120_000,
        ),
      ),
    );
    const activeWallMs = performance.now() - tActiveStart;
    samplerState.active = false;
    await samplerPromise;

    const allEntries = await worker.command("all_entries", {}, 60_000);
    const deliveredEvents = checkSessionPieces(
      sessions,
      participants.rows,
      allEntries.rows,
      eventsPerSession,
    );
    const wireDelivered = checkSessionPieces(
      sessions,
      participants.rows,
      replies.map((reply, i) => ({
        session_id: participants.rows.find(
          (r) => r.conversation_id === sessions[i].chatId,
        ).session_id,
        message: reply.text,
      })),
      eventsPerSession,
    );
    const totalExpectedEvents = sessionCount * eventsPerSession;
    const droppedEvents =
      totalExpectedEvents - Math.min(deliveredEvents, wireDelivered);

    await worker.command("release_project", { projectId: project.id }, 60_000);
    const releaseDeadline = Date.now() + 60_000;
    while (Date.now() < releaseDeadline) {
      const st = await worker.command("broker_status");
      const snapNow = trackTree(worker, scen);
      if (
        st.sessions.filter((s) => s.live).length === 0 &&
        snapNow.sessionChildren === 0
      ) {
        break;
      }
      await sleep(100);
    }
    await sleep(400);

    const postReleaseMem = trackTree(worker, scen);
    const statusAfterRelease = await worker.command("broker_status");
    const liveAfterRelease = statusAfterRelease.sessions.filter(
      (s) => s.live,
    ).length;
    if (liveAfterRelease !== 0 || postReleaseMem.sessionChildren !== 0) {
      throw new Error(
        `${backend} N=${sessionCount} left ${liveAfterRelease} live sessions and ${postReleaseMem.sessionChildren} session processes after release`,
      );
    }

    const postShutdownOrphanCount = await stopHostAndCheckOrphans(
      `paired-conc-${backend}-${sessionCount}`,
      worker,
      scen,
      client,
    );
    const activeSec = activeWallMs / 1000;
    return {
      backend,
      sessionCount,
      eventsPerSession,
      totalExpectedEvents,
      deliveredEvents,
      wireDelivered,
      droppedEvents,
      errors: 0,
      openAllSessionsMs: Number(openAllMs.toFixed(2)),
      activeBurstMs: Number(activeWallMs.toFixed(2)),
      throughputEventsPerSec: Number(
        (totalExpectedEvents / activeSec).toFixed(1),
      ),
      throughputTurnsPerSec: Number((sessionCount / activeSec).toFixed(2)),
      baselineZeroSessions: {
        ...summarizeTreeMem(baseline0, false),
        roles: baseline0.roles,
        rolePssKb: baseline0.rolePssKb,
      },
      idle: {
        ...summarizeTreeMem(idleMem, true),
        roles: idleMem.roles,
      },
      activePeak: {
        ...summarizeTreeMem(peakActive, true),
        roles: peakActive.roles,
      },
      postReleaseRetained: {
        ...summarizeTreeMem(postReleaseMem, false),
        deltaOverBaselinePssKb:
          postReleaseMem.totalPssKb - baseline0.totalPssKb,
        deltaOverBaselinePssMb: Number(
          (postReleaseMem.totalPssMb - baseline0.totalPssMb).toFixed(2),
        ),
        childCount: postReleaseMem.childCount,
        roles: postReleaseMem.roles,
      },
      postShutdownOrphanCount,
    };
  } catch (error) {
    client.close();
    await worker.command("stop_all").catch(noop);
    await worker.exited.catch(noop);
    forceKillOrphans(findOrphans(scen.dir, scen.trackedPids));
    throw error;
  }
}

function printPairedBackendSummary(report) {
  const { env, backendMode, backends, coldStart, firstEvent, concurrency } =
    report;
  console.log(
    `=== Yuki Paired Broker Benchmark (--backend ${backendMode}, mock ACP fixture) ===`,
  );
  console.log(
    `SHA: ${env.gitSha} | Node: ${env.nodeVersion} | Blood: ${env.bloodVersion}`,
  );
  console.log(
    `OS: ${env.os} | Kernel: ${env.kernel} | CPU: ${env.cpuModel} (${env.cpuCores} vCPU)`,
  );
  console.log(`Memory source: ${env.pssSource}\n`);

  console.log("[1] Cold Startup to Ready (ms)");
  for (const b of backends) {
    const c = coldStart[b];
    console.log(
      `  ${b.padEnd(5)} (n=${c.iterations}): host p50=${c.hostReadyMs.p50} | host+broker p50=${c.fullHostAndBrokerReadyMs.p50} (p95=${c.fullHostAndBrokerReadyMs.p95}) | brokerDelta p50=${c.brokerStartupDeltaMs.p50} | +WS hello p50=${c.fullReadyPlusWsHelloMs.p50} | orphans=${c.orphanCount}`,
    );
  }
  console.log("");

  console.log("[2] First Meaningful Event Latency (ms, mock ACP fixture)");
  for (const b of backends) {
    const l = firstEvent[b];
    console.log(
      `  ${b.padEnd(5)}: coldFirst=${l.coldFirstEventMs} ms (${l.coldFirstSource}) | warmFirst (n=${l.warmIterations}) p50=${l.warmFirstEventMs.p50} ms p95=${l.warmFirstEventMs.p95} ms | warmTurn p50=${l.warmFullTurnMs.p50} ms | dropped=${l.droppedEvents} | orphans=${l.orphanCount}`,
    );
  }
  console.log("");

  for (const backend of backends) {
    const tools = report.firstEvent[backend].toolTurnMs;
    const restart = report.recovery[backend].recoveryMs;
    console.log(
      `  ${backend} MCP turn p50/p95=${tools.p50}/${tools.p95} ms | ACP restart p50/p95=${restart.p50}/${restart.p95} ms`,
    );
  }

  const tiersLabel = report.profile.concurrencyTiers.join(", ");
  console.log(
    `[3] Concurrent Sessions (${tiersLabel}) — Whole Process-Tree Linux PSS`,
  );
  for (const tier of concurrency) {
    const b = tier.backend;
    console.log(
      `  ${b.padEnd(5)} N=${String(tier.sessionCount).padStart(3)} | ` +
        `Procs=${String(tier.idle.processCount).padStart(3)} | ` +
        `OpenAll=${tier.openAllSessionsMs} ms | ` +
        `Idle=${tier.idle.totalPssMb} MiB (${tier.idle.totalPssKb} KiB) [Host=${tier.idle.hostPssMb} | Broker=${tier.idle.brokerPssMb} (${tier.idle.brokerPssKb} KiB) | Children=${tier.idle.childrenPssMb} (${tier.idle.childrenPssKb} KiB)] | ` +
        `Peak=${tier.activePeak.totalPssMb} MiB (${tier.activePeak.totalPssKb} KiB) | ` +
        `Burst=${tier.activeBurstMs} ms (${tier.throughputEventsPerSec} ev/s) | ` +
        `PostRel=${tier.postReleaseRetained.totalPssMb} MiB | ` +
        `dropped=${tier.droppedEvents} | orphans=${tier.postShutdownOrphanCount}`,
    );
  }
}

export function compareOptions(argv) {
  const number = (flag, fallback) => {
    const index = argv.indexOf(flag);
    const value = index === -1 ? fallback : Number(argv[index + 1]);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Expected a positive integer for ${flag}`);
    }
    return value;
  };
  return {
    backends: argv.includes("--acp")
      ? ["node", "blood", "blood-acp"]
      : ["node", "blood"],
    rounds: number("--rounds", 2),
    sessions: number("--sessions", 1),
  };
}

export function verifyRoute(backend, sessions, rows) {
  const ids = new Set();
  for (const { chatId } of sessions) {
    const row = rows.find((r) => r.conversation_id === chatId);
    if (
      !row?.session_id ||
      ids.has(row.session_id) ||
      row.bloodManaged !== (backend !== "node")
    ) {
      throw new Error(`Unexpected ${backend} route for ${chatId}`);
    }
    ids.add(row.session_id);
  }
}

async function compareRun({
  rootDir,
  runtimePath,
  wireDeps,
  backend,
  round,
  sessions: count,
}) {
  const label = `${backend}-${round}`;
  const scen = makeScenario(rootDir, label, { withRepo: true });
  const start = performance.now();
  const worker = await spawnHostProcess(
    scen,
    runtimePath,
    "n0-compare",
    backend,
  );
  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  const snapshot = () => {
    const snap = trackTree(worker, scen);
    if (snap.unreadable || !snap.hostPssMb || !snap.brokerPssMb) {
      throw new Error("Missing Host or Broker PSS");
    }
    return { ...summarizeTreeMem(snap, true), roles: snap.roles };
  };
  const result = {
    backend,
    round,
    load1: loadavg()[0],
    hostMs: worker.hostWallMs,
    brokerReadyMs: worker.fullWallMs,
  };
  try {
    await client.greeted;
    result.helloMs = performance.now() - start;
    result.baseline = snapshot();
    const { project } = await client.call("projects", "add", {
      path: scen.repoDir,
      name: "Compare",
    });
    const sessions = [];
    for (let idx = 0; idx < count; idx++) {
      const { chat } = await createAgentChat(
        client,
        project.id,
        `Bench${idx}`,
        null,
        backend === "blood-acp" ? "acp" : "bench",
      );
      sessions.push({ idx, chatId: chat.id });
    }
    const first = sessions[0];
    const setupMs = performance.now() - start;
    result.firstTurn = await measureStream(client, first.chatId, null, "cold");
    result.startToOutputMs = setupMs + result.firstTurn.firstEventMs;
    for (const session of sessions.slice(1)) {
      await sendAndWaitDone(
        client,
        session.chatId,
        "BENCH_STREAM tag=open count=1",
        "open",
      );
    }
    const { rows } = await worker.command("session_info");
    verifyRoute(backend, sessions, rows);
    const id = rows.find((r) => r.conversation_id === first.chatId).session_id;
    await client.follow(`sessions.${id}`);
    result.warmTurns = [];
    for (let i = 0; i < 3; i++) {
      result.warmTurns.push(
        await measureStream(client, first.chatId, id, `warm-${i}`),
      );
    }
    // Keep the artificial 3 x 100 ms gap out of the latency distributions.
    result.pacedTurn = await measureStream(
      client,
      first.chatId,
      id,
      "paced",
      100,
    );
    await sleep(300);
    result.idle = snapshot();
    const roles = result.idle.roles;
    if (
      roles[backend === "node" ? "nodeBroker" : "bloodBroker"] !== 1 ||
      roles[backend === "blood-acp" ? "acpAgent" : "agent"] !== count ||
      Boolean(roles.adapter) !== (backend === "blood")
    ) {
      throw new Error(
        `Unexpected ${backend} process tree: ${JSON.stringify(roles)}`,
      );
    }
    const events = 10;
    let peak = null;
    const sampler = setInterval(() => {
      const snap = trackTree(worker, scen);
      if (!peak || snap.totalPssKb > peak.totalPssKb) {
        peak = snap;
      }
    }, 80);
    const burst = performance.now();
    let replies = [];
    try {
      replies = await Promise.all(
        sessions.map(({ idx, chatId }) =>
          sendAndWaitDone(
            client,
            chatId,
            `BENCH_STREAM tag=act-${count}-${idx} count=${events} delay_ms=25 payload_bytes=128`,
            "active",
          ),
        ),
      );
      result.burstMs = performance.now() - burst;
    } finally {
      clearInterval(sampler);
    }
    if (!peak?.hostPssMb || !peak.brokerPssMb || peak.unreadable) {
      throw new Error("Missing active PSS");
    }
    result.activePeak = { ...summarizeTreeMem(peak, true), roles: peak.roles };
    const entries = await worker.command("all_entries");
    result.storedMarkers = checkSessionPieces(
      sessions,
      rows,
      entries.rows,
      events,
    );
    result.wireMarkers = checkSessionPieces(
      sessions,
      rows,
      replies.map((reply, i) => ({
        session_id: rows.find((r) => r.conversation_id === sessions[i].chatId)
          .session_id,
        message: reply.text,
      })),
      events,
    );
    result.eventsPerSecond = (result.storedMarkers * 1000) / result.burstMs;
    await worker.command("release_project", { projectId: project.id });
    await sleep(1000);
    result.afterRelease1s = snapshot();
    const status = await worker.command("broker_status");
    result.liveAfterRelease1s = status.sessions.filter((s) => s.live).length;
  } finally {
    result.orphans = await stopHostAndCheckOrphans(label, worker, scen, client);
  }
  const exit = await worker.exited;
  if (exit.code !== 0) {
    throw new Error(`${label} exited with ${exit.signal ?? exit.code}`);
  }
  return result;
}

async function fileHash(path) {
  const digest = await crypto.subtle.digest("SHA-256", readFileSync(path));
  return Buffer.from(digest).toString("hex");
}

async function compareBrokers(options) {
  const { rounds, sessions, backends } = options;
  const runs = [];
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < backends.length; i++) {
      const backend = backends[(round + i) % backends.length];
      runs.push(await compareRun({ ...options, backend, round }));
    }
  }
  const summary = {};
  for (const backend of backends) {
    const group = runs.filter((run) => run.backend === backend);
    summary[backend] = {
      startToOutputMs: summarizeMs(group.map((run) => run.startToOutputMs)),
      helloMs: summarizeMs(group.map((run) => run.helloMs)),
      firstTurnOutputMs: summarizeMs(
        group.map((run) => run.firstTurn.firstEventMs),
      ),
      warmOutputMs: summarizeMs(
        group.flatMap((run) => run.warmTurns.map((t) => t.firstEventMs)),
      ),
    };
  }
  return { rounds, sessions, summary, runs };
}

async function runBenchmarkMain(argv) {
  const quick = argv.includes("--quick");
  const jsonOnly = argv.includes("--json");
  const jsonOutIdx = argv.indexOf("--json-out");
  const jsonOutPath = jsonOutIdx === -1 ? null : argv[jsonOutIdx + 1];

  const tsxApi = await import(tsxApiUrl);
  tsxApi.register();
  const clientTransport = await import(
    pathToFileURL(hostRequire.resolve("@yuki/client-transport")).href
  );
  const remoteProtocol = await import(
    pathToFileURL(hostRequire.resolve("@yuki/remote-protocol")).href
  );
  const wsMod = await import(pathToFileURL(hostRequire.resolve("ws")).href);
  const wireDeps = {
    Wire: clientTransport.Wire,
    fromWebSocket: clientTransport.fromWebSocket,
    initialWireState: clientTransport.initialWireState,
    WebSocket: wsMod.default ?? wsMod.WebSocket,
  };

  const rootDir = mkdtempSync(join(tmpdir(), "yuki-n0-baseline-"));
  const onSignal = (sig) => {
    forceKillOrphans(findOrphans(rootDir, new Set()));
    rmSync(rootDir, { recursive: true, force: true });
    process.stderr.write(`Interrupted by ${sig}; cleaned ${rootDir}\n`);
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const profile = quick
    ? {
        coldStartIterations: 2,
        streamIterations: 5,
        toolIterations: 5,
        socketReattachIterations: 4,
        hostRestartIterations: 2,
        concurrencyTiers: [1, 10],
        eventsPerSession: 10,
        streamDelayMs: 20,
        payloadBytes: 128,
      }
    : {
        coldStartIterations: 5,
        streamIterations: 20,
        toolIterations: 20,
        socketReattachIterations: 10,
        hostRestartIterations: 5,
        concurrencyTiers: [1, 20, 100],
        eventsPerSession: 20,
        streamDelayMs: 25,
        payloadBytes: 128,
      };

  const benchStart = performance.now();
  try {
    const env = collectEnvironmentInfo(rootDir);
    const runtimePath = writeBenchRuntimeAdapter(join(rootDir, "fixtures"));
    const backendMode = parseBackendFlag(argv);

    if (backendMode !== null) {
      const backends =
        backendMode === "both" ? ["node", "blood"] : [backendMode];
      const yukiServerPath = join(repoRoot, "native/server/dist/yuki-server");
      if (backends.includes("blood")) {
        if (!existsSync(yukiServerPath)) {
          throw new Error(
            `Compiled yuki-server binary not found at ${yukiServerPath}; run "node scripts/native.mjs server:build" first`,
          );
        }
        env.brokerSha256 = await fileHash(yukiServerPath);
      }
      env.harnessSha256 = await fileHash(scriptPath);
      env.agentFixture = "mock-acp-worker";
      const acpRuntimePath = writeBenchAcpRuntimeAdapter(
        join(rootDir, "fixtures"),
      );
      const explicitSessions = parsePairedSessionsFlag(argv);
      const pairedProfile = quick
        ? {
            coldStartIterations: 2,
            warmIterations: 5,
            concurrencyTiers: explicitSessions ?? [1, 5],
            eventsPerSession: 10,
            streamDelayMs: 25,
            payloadBytes: 128,
          }
        : {
            coldStartIterations: 5,
            warmIterations: 20,
            concurrencyTiers: explicitSessions ?? [1, 20, 100],
            eventsPerSession: 20,
            streamDelayMs: 25,
            payloadBytes: 128,
          };

      const recovery = {};
      for (const backend of backends) {
        recovery[backend] = await benchHostRestart({
          rootDir,
          runtimePath: acpRuntimePath,
          wireDeps,
          backend: backend === "blood" ? "blood-acp" : "node",
          runtime: "acp",
          hostRestartIterations: profile.hostRestartIterations,
        });
      }
      const coldStart = await benchPairedColdStart({
        rootDir,
        acpRuntimePath,
        wireDeps,
        backends,
        iterations: pairedProfile.coldStartIterations,
      });
      const firstEvent = {};
      for (const backend of backends) {
        firstEvent[backend] = await benchPairedFirstEvent({
          rootDir,
          acpRuntimePath,
          wireDeps,
          backend,
          warmIterations: pairedProfile.warmIterations,
        });
      }
      const concurrency = [];
      for (const sessionCount of pairedProfile.concurrencyTiers) {
        for (const backend of backends) {
          concurrency.push(
            await benchPairedConcurrencyTier({
              rootDir,
              acpRuntimePath,
              wireDeps,
              backend,
              sessionCount,
              eventsPerSession: pairedProfile.eventsPerSession,
              streamDelayMs: pairedProfile.streamDelayMs,
              payloadBytes: pairedProfile.payloadBytes,
            }),
          );
        }
      }
      const report = {
        schemaVersion: 2,
        mode: "paired-acp",
        recovery,
        backendMode,
        backends,
        profile: pairedProfile,
        totalElapsedMs: Number((performance.now() - benchStart).toFixed(2)),
        env,
        coldStart,
        firstEvent,
        concurrency,
      };
      if (
        jsonOutPath !== null &&
        jsonOutPath !== undefined &&
        jsonOutPath !== ""
      ) {
        writeFileSync(
          jsonOutPath,
          `${JSON.stringify(report, null, 2)}\n`,
          "utf8",
        );
      }
      if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printPairedBackendSummary(report);
      }
      return;
    }

    if (argv.includes("--compare")) {
      env.brokerSha256 = await fileHash(
        join(repoRoot, "native/server/dist/yuki-server"),
      );
      env.harnessSha256 = await fileHash(scriptPath);
      env.agentVersion = "1.0.0-bench";
      const comparison = await compareBrokers({
        rootDir,
        runtimePath,
        wireDeps,
        ...compareOptions(argv),
      });
      const json = JSON.stringify({ env, ...comparison }, null, 2);
      if (jsonOutPath) {
        writeFileSync(jsonOutPath, `${json}\n`);
      }
      console.log(json);
      return;
    }
    const coldStart = await benchColdStart({
      rootDir,
      runtimePath,
      wireDeps,
      iterations: profile.coldStartIterations,
    });
    const latencyAndTools = await benchLatencyAndTools({
      rootDir,
      runtimePath,
      wireDeps,
      remoteProtocol,
      streamIterations: profile.streamIterations,
      toolIterations: profile.toolIterations,
    });
    const reconnectReattach = await benchReconnectReattach({
      rootDir,
      runtimePath,
      wireDeps,
      remoteProtocol,
      socketIterations: profile.socketReattachIterations,
      hostRestartIterations: profile.hostRestartIterations,
    });
    const concurrency = [];
    for (const sessionCount of profile.concurrencyTiers) {
      concurrency.push(
        await benchConcurrencyTier({
          rootDir,
          runtimePath,
          wireDeps,
          sessionCount,
          eventsPerSession: profile.eventsPerSession,
          streamDelayMs: profile.streamDelayMs,
          payloadBytes: profile.payloadBytes,
        }),
      );
    }

    const report = {
      schemaVersion: 1,
      profile,
      totalElapsedMs: Number((performance.now() - benchStart).toFixed(2)),
      env,
      coldStart,
      latencyAndTools,
      reconnectReattach,
      concurrency,
    };
    if (
      jsonOutPath !== null &&
      jsonOutPath !== undefined &&
      jsonOutPath !== ""
    ) {
      writeFileSync(
        jsonOutPath,
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8",
      );
    }
    if (jsonOnly) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanSummary(report);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    forceKillOrphans(findOrphans(rootDir, new Set()));
    rmSync(rootDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const workerIdx = argv.indexOf("--host-worker");
  if (argv.includes("--acp-worker")) {
    runAcpBenchAgent();
  } else if (argv.includes("--agent-worker")) {
    runBenchAgent();
  } else if (workerIdx !== -1) {
    const cfgPath = argv[workerIdx + 1];
    if (cfgPath === undefined || cfgPath === "") {
      process.stderr.write("--host-worker requires a config file path\n");
      process.exit(2);
    }
    await runHostWorker(cfgPath);
  } else {
    await runBenchmarkMain(argv);
  }
}
