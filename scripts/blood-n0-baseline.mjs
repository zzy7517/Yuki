#!/usr/bin/env node
/**
 * N0 Baseline Benchmark Harness for the Node.js Yuki Server.
 *
 * Exercises REAL Yuki Host (`apps/host/src/host.ts`), LocalDaemon (`apps/host/src/local-daemon`),
 * SessionBroker (`@yuki/remote/daemon`), OAR session kernel, SQLite store, MCP HTTP-to-stdio
 * bridge, and WebSocket Wire client (`@yuki/client-transport`) against an offline deterministic
 * mock agent fixture placed inside an isolated temporary directory.
 *
 * Guarantees:
 * - Never reads or writes live `~/.yuki` (all state, HOME, XDG, and SSH config live in tmpdir).
 * - Never accesses the internet (loopback 127.0.0.1 / Unix domain sockets only).
 * - Never pops UI (strictly headless).
 * - Measures whole process-tree PSS and RSS from `/proc/<pid>/smaps_rollup` on Linux.
 * - Verifies 0 dropped events and 0 orphan processes after every scenario.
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
import { cpus, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const scriptPath = import.meta.filename;
const repoRoot = resolvePath(scriptPath, "..", "..");
const hostPkgUrl = new URL("../apps/host/package.json", import.meta.url);
const hostRequire = createRequire(hostPkgUrl);
const tsxLoaderUrl = pathToFileURL(hostRequire.resolve("tsx")).href;
const tsxApiUrl = pathToFileURL(hostRequire.resolve("tsx/esm/api")).href;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const noop = () => {};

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

/** Compute nearest-rank percentile on a non-empty numeric array. */
function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].toSorted((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx];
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
function isolatedEnv(homeDir, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SSH_")) {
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
    "YUKI_PACKAGED",
    "YUKI_LOCAL_DAEMON",
    "YUKI_BROKER_FINGERPRINT",
  ]) {
    delete env[key];
  }
  mkdirSync(join(homeDir, ".config"), { recursive: true });
  mkdirSync(join(homeDir, ".local", "share"), { recursive: true });
  mkdirSync(join(homeDir, ".cache"), { recursive: true });
  return {
    ...env,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    ...extra,
  };
}

/** Read a single process's PSS & RSS (in KiB) from `/proc/<pid>/smaps_rollup`. */
function readProcMemoryKb(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const pssMatch = /^Pss:\s+(\d+)\s+kB/mu.exec(raw);
    const rssMatch = /^Rss:\s+(\d+)\s+kB/mu.exec(raw);
    const pssAnonMatch = /^Pss_Anon:\s+(\d+)\s+kB/mu.exec(raw);
    const pssFileMatch = /^Pss_File:\s+(\d+)\s+kB/mu.exec(raw);
    if (pssMatch === null || rssMatch === null) {
      return null;
    }
    return {
      pssKb: Number(pssMatch[1]),
      rssKb: Number(rssMatch[1]),
      pssAnonKb: pssAnonMatch === null ? 0 : Number(pssAnonMatch[1]),
      pssFileKb: pssFileMatch === null ? 0 : Number(pssFileMatch[1]),
    };
  } catch {
    return null;
  }
}

/** Scan `/proc` for all numeric PIDs with their PPID, state, and cmdline. */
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
      const state = rest[0] ?? "?";
      const ppid = Number(rest[1] ?? 0);
      let cmdline = "";
      try {
        cmdline = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll(
          "\0",
          " ",
        );
      } catch {
        cmdline = "";
      }
      entries.set(pid, { pid, ppid, state, cmdline });
    } catch {
      // Process exited between readdir and readFile.
    }
  }
  return entries;
}

/**
 * Sample the whole process tree rooted at `hostPid` and `brokerPid` (plus any
 * detached process referencing `scenarioMarker` in its cmdline).
 */
function sampleProcessTree({
  hostPid,
  brokerPid,
  scenarioMarker,
  extraPids = [],
}) {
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
  for (const rootPid of [hostPid, brokerPid, ...extraPids]) {
    if (
      typeof rootPid === "number" &&
      rootPid > 0 &&
      table.has(rootPid) &&
      !treePids.has(rootPid)
    ) {
      treePids.add(rootPid);
      queue.push(rootPid);
    }
  }
  if (scenarioMarker) {
    for (const info of table.values()) {
      if (
        info.pid !== process.pid &&
        info.cmdline.includes(scenarioMarker) &&
        !treePids.has(info.pid)
      ) {
        treePids.add(info.pid);
        queue.push(info.pid);
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    const kids = childrenByPpid.get(current) ?? [];
    for (const kid of kids) {
      if (!treePids.has(kid)) {
        treePids.add(kid);
        queue.push(kid);
      }
    }
  }

  let totalPssKb = 0;
  let totalRssKb = 0;
  let hostPssKb = 0;
  let hostRssKb = 0;
  let brokerPssKb = 0;
  let brokerRssKb = 0;
  let childrenPssKb = 0;
  let childrenRssKb = 0;
  let childCount = 0;
  let liveCount = 0;
  const pids = [];

  for (const pid of treePids) {
    const info = table.get(pid);
    if (info === undefined || info.state === "Z") {
      continue;
    }
    const mem = readProcMemoryKb(pid);
    if (mem === null) {
      continue;
    }
    liveCount += 1;
    pids.push(pid);
    totalPssKb += mem.pssKb;
    totalRssKb += mem.rssKb;
    if (pid === hostPid) {
      hostPssKb = mem.pssKb;
      hostRssKb = mem.rssKb;
    } else if (pid === brokerPid) {
      brokerPssKb = mem.pssKb;
      brokerRssKb = mem.rssKb;
    } else {
      childCount += 1;
      childrenPssKb += mem.pssKb;
      childrenRssKb += mem.rssKb;
    }
  }

  return {
    totalPssMb: Number((totalPssKb / 1024).toFixed(2)),
    totalRssMb: Number((totalRssKb / 1024).toFixed(2)),
    hostPssMb: Number((hostPssKb / 1024).toFixed(2)),
    hostRssMb: Number((hostRssKb / 1024).toFixed(2)),
    brokerPssMb: Number((brokerPssKb / 1024).toFixed(2)),
    brokerRssMb: Number((brokerRssKb / 1024).toFixed(2)),
    childrenPssMb: Number((childrenPssKb / 1024).toFixed(2)),
    childrenRssMb: Number((childrenRssKb / 1024).toFixed(2)),
    totalPssKb,
    totalRssKb,
    processCount: liveCount,
    childCount,
    pids,
  };
}

/** Find any lingering processes belonging to `scenarioMarker` or `trackedPids`. */
function findOrphans(scenarioMarker, trackedPids) {
  const table = snapshotProcTable();
  const orphans = [];
  for (const info of table.values()) {
    if (info.pid === process.pid || info.state === "Z") {
      continue;
    }
    const matchesMarker =
      scenarioMarker !== "" && info.cmdline.includes(scenarioMarker);
    const matchesTracked =
      trackedPids.has(info.pid) &&
      (info.cmdline.includes("blood-n0-baseline") ||
        info.cmdline.includes("broker-main") ||
        info.cmdline.includes("bench-agent") ||
        info.cmdline.includes("local-mcp-shim"));
    if (matchesMarker || matchesTracked) {
      orphans.push({ pid: info.pid, ppid: info.ppid, cmdline: info.cmdline });
    }
  }
  return orphans;
}

function forceKillOrphans(orphans) {
  for (const one of orphans) {
    try {
      process.kill(one.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

/** Write the deterministic offline mock agent CLI and OAR runtime module into `fixtureDir`. */
function writeOfflineBenchFixtures(fixtureDir) {
  mkdirSync(fixtureDir, { recursive: true });
  const agentPath = join(fixtureDir, "bench-agent.mjs");
  const runtimePath = join(fixtureDir, "bench-runtime.cjs");

  const agentSource = `
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

const say = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\\n");
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const servers = [];
const pendingMcp = [];

async function connectMcp(server, slot) {
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...(server.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", () => undefined);
  const pending = new Map();
  let nextId = 1;
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const cut = buf.indexOf("\\n");
      if (cut === -1) break;
      const line = buf.slice(0, cut);
      buf = buf.slice(cut + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.on("exit", (code, signal) => {
    for (const entry of pending.values()) {
      entry.reject(new Error("MCP server exited (" + code + "," + signal + ")"));
    }
    pending.clear();
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "yuki-bench-agent", version: "1.0.0" },
  });
  notify("notifications/initialized", {});
  servers[slot] = { name: server.name, child, request, notify };
}

function parseDirective(text) {
  const get = (key, fallback) => {
    const m = new RegExp(key + "=([^\\\\s]+)").exec(text);
    return m ? m[1] : fallback;
  };
  if (text.includes("BENCH_TOOL")) {
    return {
      mode: "tool",
      tag: get("tag", "tool"),
    };
  }
  return {
    mode: "stream",
    tag: get("tag", "stream"),
    count: Math.max(1, Number(get("count", "1"))),
    delayMs: Math.max(0, Number(get("delay_ms", "0"))),
    payloadBytes: Math.max(0, Number(get("payload_bytes", "0"))),
  };
}

let activeTurn = null;
let aborted = false;

say({ n: "ready", model: "bench-1", pid: process.pid });

async function runTurn(text) {
  const mine = {};
  activeTurn = mine;
  aborted = false;
  const spec = parseDirective(text);
  const messageId = "msg-" + spec.tag;

  if (spec.mode === "tool") {
    if (pendingMcp.length > 0) {
      await Promise.allSettled([...pendingMcp]);
    }
    const readyServers = servers.filter((s) => s !== undefined);
    const srv =
      readyServers.find((s) => s.name === "yuki-mcp") ??
      readyServers.find((s) => s.name !== "yuki" && s.name !== "yuki-browser") ??
      readyServers[0];
    const callId = "call-" + spec.tag;
    if (srv !== undefined) {
      const t0 = performance.now();
      const listed = await srv.request("tools/list", {});
      const tools = listed.result?.tools ?? [];
      const target = tools.find((t) => t.name.includes("bench_echo")) ?? tools[0];
      say({
        n: "tool",
        phase: "started",
        callId,
        tool: "mcp__" + srv.name + "__" + (target?.name ?? "bench_echo"),
        input: JSON.stringify({ tag: spec.tag }),
      });
      const called = await srv.request("tools/call", {
        name: target?.name ?? "bench_echo",
        arguments: { tag: spec.tag },
      });
      const mcpRttMs = Number((performance.now() - t0).toFixed(3));
      const content = (called.result?.content ?? []).map((p) => p.text ?? "").join("");
      say({
        n: "tool",
        phase: "ended",
        callId,
        text: content + " mcp_rtt_ms=" + mcpRttMs,
        ok: called.error === undefined && called.result?.isError !== true,
      });
      say({
        n: "text",
        text: "[" + spec.tag + ":tool_ok:" + content + ":mcp_rtt_ms=" + mcpRttMs + "]",
        messageId,
      });
    } else {
      say({
        n: "text",
        text: "[" + spec.tag + ":no_mcp_server]",
        messageId,
      });
    }
  } else {
    const pad = spec.payloadBytes > 0 ? "x".repeat(spec.payloadBytes) : "";
    for (let i = 1; i <= spec.count; i += 1) {
      if (aborted || activeTurn !== mine) break;
      if (i > 1 && spec.delayMs > 0) {
        await sleep(spec.delayMs);
      }
      if (aborted || activeTurn !== mine) break;
      say({
        n: "text",
        text: "[" + spec.tag + ":p" + i + "/" + spec.count + "]" + (pad ? " " + pad : "") + " ",
        messageId,
      });
    }
  }

  if (activeTurn !== mine) return;
  activeTurn = null;
  say({
    n: "usage",
    input: 256,
    output: 64,
    tokens: 320,
    contextWindow: 200000,
  });
  say({
    n: "end",
    outcome: aborted ? "aborted" : "completed",
  });
}

let inputBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inputBuf += chunk;
  for (;;) {
    const cut = inputBuf.indexOf("\\n");
    if (cut === -1) return;
    const line = inputBuf.slice(0, cut);
    inputBuf = inputBuf.slice(cut + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "mcp") {
      for (const server of msg.servers ?? []) {
        const slot = servers.length;
        servers.push(undefined);
        pendingMcp.push(connectMcp(server, slot));
      }
    } else if (msg.type === "prompt") {
      void runTurn(String(msg.text ?? ""));
    } else if (msg.type === "abort") {
      aborted = true;
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

  const runtimeSource = `
"use strict";
const { spawn } = require("node:child_process");
const { dirname, join } = require("node:path");
const { StringDecoder } = require("node:string_decoder");

const REFUSED = {
  systemPrompt: "bench runtime has no system prompt",
  appendSystemPrompt: "bench runtime has no system prompt",
  modelRequests: "bench runtime captures nothing",
  fork: "no fork for bench runtime",
  goals: "no goals for bench runtime",
  endTurnProcessesOnAbort: "not for bench runtime",
  sessionLogUpload: "bench runtime uploads nothing",
  nativeMemoryDefault: "no memory for bench runtime",
  outputSchema: "no structured output for bench runtime",
  launchArgs: "no launch args for bench runtime",
  userConfiguration: "no user configuration for bench runtime",
  additionalDirectories: "one directory for bench runtime",
  nativePermissions: "no permissions for bench runtime",
  serviceTier: "no service tier for bench runtime",
  mcpServerCredentials: "stdio only",
};

class LineReader {
  #buf = "";
  #dec = new StringDecoder("utf8");
  constructor(onLine) {
    this.onLine = onLine;
  }
  write(chunk) {
    this.#buf += this.#dec.write(chunk);
    for (;;) {
      const cut = this.#buf.indexOf("\\n");
      if (cut === -1) break;
      const line = this.#buf.slice(0, cut).replace(/\\r$/u, "");
      this.#buf = this.#buf.slice(cut + 1);
      if (line.trim() !== "") this.onLine(line);
    }
  }
}

module.exports = async function benchRuntime({ oar, kernel: kernelNamespace }) {
  const { defineRuntime } = oar;
  const { createSessionKernel, sealSession } = kernelNamespace;
  const cliPath = join(dirname(__filename), "bench-agent.mjs");

  const session = async (installation, sessionOptions, context) => {
    const kernel = createSessionKernel();
    kernel.opened(context ?? { requested: "auto", placement: "isolated" });

    let child = null;
    let active = null;
    const exited = Promise.withResolvers();
    const ready = Promise.withResolvers();

    const write = (msg) => {
      if (child !== null && child.stdin !== null && !child.stdin.writableEnded) {
        child.stdin.write(JSON.stringify(msg) + "\\n");
      }
    };

    const handleMessage = (msg) => {
      switch (String(msg.n ?? "")) {
        case "ready":
          ready.resolve();
          kernel.frame({
            type: "bench/ready",
            native: msg,
            events: [
              { kind: "model", model: String(msg.model ?? "bench-1") },
              { kind: "effort", effort: "default" },
            ],
          });
          break;
        case "text":
          kernel.frame({
            type: "bench/text",
            native: msg,
            events: [
              {
                kind: "text_delta",
                text: String(msg.text ?? ""),
                ...(typeof msg.messageId === "string"
                  ? { messageId: msg.messageId }
                  : {}),
              },
            ],
          });
          break;
        case "tool":
          if (msg.phase === "started") {
            kernel.frame({
              type: "bench/tool_started",
              native: msg,
              events: [
                {
                  kind: "tool_call_started",
                  callId: String(msg.callId ?? ""),
                  tool: String(msg.tool ?? ""),
                  ...(typeof msg.input === "string" ? { input: msg.input } : {}),
                },
              ],
            });
          } else {
            kernel.frame({
              type: "bench/tool_ended",
              native: msg,
              events: [
                {
                  kind: "tool_call_ended",
                  callId: String(msg.callId ?? ""),
                  content: [{ type: "text", text: String(msg.text ?? "") }],
                  result: msg.ok === false ? "failed" : "ok",
                },
              ],
            });
          }
          break;
        case "usage":
          kernel.frame({
            type: "bench/usage",
            native: msg,
            events: [
              {
                kind: "usage",
                usage: {
                  tokens: {
                    input: Number(msg.input ?? 0),
                    output: Number(msg.output ?? 0),
                  },
                  context: {
                    tokens: Number(msg.tokens ?? 0),
                    contextWindow: Number(msg.contextWindow ?? 200000),
                    percent: 1,
                  },
                },
              },
            ],
          });
          break;
        case "end": {
          active = null;
          const outcome =
            msg.outcome === "aborted" ? { kind: "aborted" } : { kind: "completed" };
          kernel.frame({
            type: "bench/end",
            native: msg,
            events: [{ kind: "turn_ended", outcome }],
          });
          break;
        }
        default:
          kernel.frame({ type: "bench/other", native: msg, events: [] });
      }
    };

    const spawned = spawn(process.execPath, [cliPath], {
      cwd: sessionOptions.cwd,
      env: { ...process.env, ...(sessionOptions.env ?? {}) },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = spawned;
    spawned.stdin.on("error", () => undefined);
    spawned.stdout.on("error", () => undefined);
    spawned.stderr.on("data", () => undefined);
    const reader = new LineReader((line) => {
      try {
        handleMessage(JSON.parse(line));
      } catch {
        // ignore
      }
    });
    spawned.stdout.on("data", (chunk) => reader.write(chunk));
    spawned.on("exit", (code, signal) => {
      const reason = signal === null ? undefined : "killed by " + signal;
      kernel.processExited(code, reason);
      exited.resolve({ code, reason });
    });
    write({ type: "mcp", servers: sessionOptions.mcpServers ?? [] });

    const stop = async () => {
      if (child === null || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      const pid = child.pid;
      const sig = (name) => {
        if (pid === undefined) return;
        try {
          process.kill(-pid, name);
        } catch {
          child.kill(name);
        }
      };
      child.stdin.end();
      sig("SIGTERM");
      const gone = await Promise.race([
        exited.promise,
        new Promise((r) => setTimeout(() => r(null), 3000).unref()),
      ]);
      if (gone === null) sig("SIGKILL");
      await exited.promise;
    };

    const sealed = sealSession({
      id: kernel.sessionId,
      capabilities: {
        queue: { durable: false },
        attribution: "none",
        images: false,
      },
      prompt: async (input, opts) =>
        kernel.control({ kind: "prompt", input, ...(opts ?? {}) }, (req) => {
          if (child === null || child.exitCode !== null || child.signalCode !== null) {
            return { kind: "rejected", code: "runtime_exited", reason: "exited" };
          }
          if (active !== null) {
            return { kind: "rejected", code: "busy", reason: "busy" };
          }
          active = req;
          write({ type: "prompt", text: input });
          return { kind: "accepted" };
        }),
      steer: async () =>
        kernel.control({ kind: "steer", input: "" }, () => ({
          kind: "rejected",
          code: "no_active_turn",
          reason: "unsupported",
        })),
      queue: async () =>
        kernel.control({ kind: "queue", input: "" }, () => ({
          kind: "rejected",
          code: "unsupported",
          reason: "unsupported",
        })),
      abort: async () =>
        kernel.control({ kind: "abort" }, () => {
          if (active === null) {
            return { kind: "rejected", code: "no_active_turn", reason: "no turn" };
          }
          write({ type: "abort" });
          return { kind: "accepted" };
        }),
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: async () => {
        await kernel.dispose(async (req) => {
          await stop();
          if (kernel.unreachable()?.code !== "runtime_exited") {
            kernel.respond(req.id, { kind: "accepted" });
          }
        });
      },
    });

    const first = await Promise.race([
      exited.promise.then((g) => ({ gone: g })),
      ready.promise.then(() => ({ gone: null })),
      new Promise((r) => setTimeout(() => r({ gone: null }), 10000).unref()),
    ]);
    if (first.gone !== null) {
      throw new Error("bench-agent exited before ready: " + first.gone.code);
    }
    return sealed;
  };

  return [
    defineRuntime({
      id: "bench",
      refusedSessionOptions: REFUSED,
      verifiedPlatforms: [],
      async installation() {
        return {
          kind: "available",
          via: "executable",
          command: process.execPath,
          version: "1.0.0-bench",
        };
      },
      listModels: async () => ({
        kind: "ok",
        models: [
          {
            id: "bench-1",
            displayName: "Bench Deterministic 1",
            default: true,
            effortLevels: ["low", "high"],
          },
        ],
      }),
      sessionCapabilities: () => ({
        steer: false,
        images: false,
        mcpTransports: ["stdio"],
        taskEventTypes: [],
        fileChanges: false,
        nativeSessionFile: false,
      }),
      session,
    }),
  ];
};
`;

  writeFileSync(agentPath, agentSource.trimStart(), "utf8");
  writeFileSync(runtimePath, runtimeSource.trimStart(), "utf8");
  return { agentPath, runtimePath };
}

/** Create a minimal 1-commit git repository in `repoDir` for `projects.add`. */
function makeTempGitRepo(repoDir) {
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
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(repoDir, "README.md"), "# Bench Repo\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "init");
  return repoDir;
}

/** Start a local loopback HTTP MCP server for deterministic tool round-trip measurement. */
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
        result = {
          content: [{ type: "text", text: `echo:${tag}:${calls}` }],
        };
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

/**
 * Host worker subprocess entrypoint (`--host-worker <configPath>`).
 * Runs the real Yuki Host (`startHost`) in a clean isolated process and speaks
 * newline-delimited JSON commands on stdin/stdout so the driver can measure
 * exact cold-start latency and whole process-tree PSS/RSS without polluting Host memory.
 */
async function runHostWorker(configPath) {
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const hostModuleUrl = pathToFileURL(
    join(repoRoot, "apps", "host", "src", "host.ts"),
  ).href;
  const { startHost } = await import(hostModuleUrl);

  const tHostStart = performance.now();
  const host = await startHost({
    dataDir: cfg.dataDir,
    port: 0,
    hostname: "127.0.0.1",
    taskRuns: false,
    timer: false,
    warn: noop,
    ssh: { configDir: cfg.sshConfigDir },
    localDaemon: {
      root: cfg.brokerRoot,
      fingerprint: cfg.fingerprint,
      withRuntimes: cfg.runtimePath,
      loginShell: false,
      idleMs: 300_000,
      unattendedMs: 300_000,
      mcpHoldMs: 15_000,
    },
  });
  const hostReadyMs = performance.now() - tHostStart;
  emitJsonLine({
    event: "host_ready",
    hostPid: process.pid,
    port: host.port,
    url: host.url,
    socketPath: host.localDaemon?.socketPath ?? null,
    brokerPid: host.localDaemon?.program?.hello.pid ?? null,
    hostReadyMs: Number(hostReadyMs.toFixed(2)),
  });

  if (cfg.ensureBroker !== false && host.localDaemon !== undefined) {
    const program = await host.localDaemon.ensureConnected();
    const fullReadyMs = performance.now() - tHostStart;
    emitJsonLine({
      event: "broker_ready",
      hostPid: process.pid,
      brokerPid: program.hello.pid,
      socketPath: host.localDaemon.socketPath,
      port: host.port,
      fullReadyMs: Number(fullReadyMs.toFixed(2)),
    });
  }

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const cut = buf.indexOf("\n");
      if (cut === -1) {
        break;
      }
      const line = buf.slice(0, cut).trim();
      buf = buf.slice(cut + 1);
      if (line === "") {
        continue;
      }
      void handleCommand(JSON.parse(line));
    }
  });

  async function handleCommand(cmd) {
    const id = cmd.id;
    try {
      if (cmd.op === "broker_status") {
        const status = await host.localDaemon?.runtimes.sessionsOf();
        emitJsonLine({ id, ok: true, result: { sessions: status ?? [] } });
      } else if (cmd.op === "session_info") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT p.conversation_id, p.agent_id, p.session_id, s.native_id, s.remote_seq FROM participant p LEFT JOIN session s ON s.id = p.session_id",
        );
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (cmd.op === "session_entries") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT session_id, seq, message FROM session_entry WHERE session_id = ? ORDER BY seq ASC",
          cmd.sessionId,
        );
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (cmd.op === "all_entries") {
        const rows = host.store.readAll(
          (row) => row,
          "SELECT session_id, message FROM session_entry ORDER BY session_id, seq ASC",
        );
        emitJsonLine({ id, ok: true, result: { rows } });
      } else if (cmd.op === "release_project") {
        await host.product.sessions.releaseProject(cmd.projectId);
        emitJsonLine({ id, ok: true, result: { released: true } });
      } else if (cmd.op === "stop_host_only") {
        await host.stop();
        emitJsonLine({ id, ok: true, result: { stopped: "host_only" } });
        process.exit(0);
      } else if (cmd.op === "stop_all") {
        if (host.localDaemon !== undefined) {
          await host.localDaemon.stopBroker(true).catch(noop);
        }
        await host.stop();
        emitJsonLine({ id, ok: true, result: { stopped: "all" } });
        process.exit(0);
      } else {
        emitJsonLine({ id, ok: false, error: `unknown op: ${cmd.op}` });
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

/** Spawn and manage a real isolated Yuki Host worker subprocess. */
async function spawnHostProcess({
  scenarioDir,
  dataDir,
  brokerRoot,
  homeDir,
  sshConfigDir,
  runtimePath,
  fingerprint,
  ensureBroker = true,
}) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sshConfigDir, { recursive: true });
  const cfgPath = join(
    scenarioDir,
    `host-cfg-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`,
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      dataDir,
      brokerRoot,
      sshConfigDir,
      runtimePath,
      fingerprint,
      ensureBroker,
    }),
    "utf8",
  );

  const spawnAt = performance.now();
  const child = spawn(
    process.execPath,
    ["--import", tsxLoaderUrl, scriptPath, "--host-worker", cfgPath],
    {
      cwd: repoRoot,
      env: isolatedEnv(homeDir),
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
  let buf = "";

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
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
    }
  });

  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      if (hostInfo === null) {
        hostReadyDeferred.reject(
          new Error(
            `host worker exited before host_ready (code=${code}, signal=${signal}): ${stderr}`,
          ),
        );
      }
      if (brokerInfo === null) {
        brokerReadyDeferred.reject(
          new Error(
            `host worker exited before broker_ready (code=${code}, signal=${signal}): ${stderr}`,
          ),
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
        reject(
          new Error(`host worker op ${op} timed out after ${timeoutMs}ms`),
        );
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

  const hostReady = await hostReadyDeferred.promise;
  const brokerReady = ensureBroker ? await brokerReadyDeferred.promise : null;

  return {
    child,
    hostPid: hostReady.hostPid,
    brokerPid: brokerReady?.brokerPid ?? hostReady.brokerPid,
    socketPath: brokerReady?.socketPath ?? hostReady.socketPath,
    port: hostReady.port,
    url: hostReady.url,
    hostWallMs: hostReady.wallMs,
    fullWallMs: brokerReady?.wallMs ?? hostReady.wallMs,
    command,
    exited,
    stderr: () => stderr,
  };
}

/**
 * Event-driven WebSocket Wire client (zero polling jitter for latency benchmarks).
 */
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
    wire,
    greeted: greetedDeferred.promise,
    state: () => state,
    call: (target, action, args) => wire.call(target, action, args),
    waitFor,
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
    sessionTranscript: (sessionId) =>
      state.targets[`sessions.${sessionId}`]?.sections?.transcript?.messages ??
      [],
    close: () => wire.close(),
  };
}

/** Direct Unix socket client for the SessionBroker framed JSON-RPC protocol. */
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
  const events = entry.record?.body?.events ?? [];
  return events
    .filter((e) => e.kind === "text_delta")
    .map((e) => String(e.text ?? ""))
    .join("");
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

function recordHasTurnEnd(entry) {
  const events = entry.record?.body?.events ?? [];
  return events.some((e) => e.kind === "turn_ended");
}

/** Collect environment metadata for the baseline report. */
function collectEnvironmentInfo() {
  const bloodEnv = {
    ...process.env,
    PATH: `/tmp/yuki-blood-0.0.25:/tmp/yuki-llvm-21.1.8/usr/bin:/opt/alma-server/runtime:${process.env.PATH ?? ""}`,
    LD_LIBRARY_PATH: `/tmp/yuki-llvm-21.1.8/usr/lib64${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
  };
  const osRelease = (() => {
    try {
      const raw = readFileSync("/etc/os-release", "utf8");
      const m = /^PRETTY_NAME="?(.*?)"?$/mu.exec(raw);
      return m ? m[1] : process.platform;
    } catch {
      return process.platform;
    }
  })();
  const cpuList = cpus();
  return {
    timestampUtc: new Date().toISOString(),
    gitSha: runCommandText("git", ["rev-parse", "HEAD"]),
    os: osRelease,
    kernel: runCommandText("uname", ["-srmo"]),
    glibc: runCommandText("ldd", ["--version"]).split("\n")[0] ?? "unknown",
    cpuModel: cpuList[0]?.model?.trim() ?? "unknown",
    cpuCores: cpuList.length,
    nodeVersion: process.version,
    pnpmVersion: runCommandText("pnpm", ["-v"]),
    bloodVersion: runCommandText("blood", ["--version"], bloodEnv),
    clangVersion:
      runCommandText("clang", ["--version"], bloodEnv).split("\n")[0] ??
      "unavailable",
    pssSource: existsSync("/proc/self/smaps_rollup")
      ? "/proc/<pid>/smaps_rollup"
      : "unsupported",
  };
}

/** Scenario 1: Cold start to ready (real Host + real LocalDaemon SessionBroker). */
async function benchColdStart({ rootDir, runtimePath, wireDeps, iterations }) {
  const hostReadySamples = [];
  const wsHelloSamples = [];
  const fullReadySamples = [];
  let totalOrphans = 0;

  for (let i = 0; i < iterations; i += 1) {
    const scenDir = join(rootDir, `cold-start-${i}`);
    const dataDir = join(scenDir, "data");
    const brokerRoot = join(scenDir, "broker");
    const homeDir = join(scenDir, "home");
    const sshConfigDir = join(scenDir, "ssh");
    const trackedPids = new Set();

    const t0 = performance.now();
    const worker = await spawnHostProcess({
      scenarioDir: scenDir,
      dataDir,
      brokerRoot,
      homeDir,
      sshConfigDir,
      runtimePath,
      fingerprint: `n0-cold-${i}`,
      ensureBroker: true,
    });
    trackedPids.add(worker.hostPid);
    if (worker.brokerPid !== null) {
      trackedPids.add(worker.brokerPid);
    }

    const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
    await client.greeted;
    const wsHelloMs = performance.now() - t0;
    const res = await fetch(`${worker.url}/up`);
    if (!res.ok) {
      throw new Error(`GET /up failed: ${res.status}`);
    }
    client.close();

    hostReadySamples.push(worker.hostWallMs);
    fullReadySamples.push(worker.fullWallMs);
    wsHelloSamples.push(wsHelloMs);

    await worker.command("stop_all");
    await worker.exited;
    await sleep(200);

    const orphans = findOrphans(scenDir, trackedPids);
    totalOrphans += orphans.length;
    if (orphans.length > 0) {
      forceKillOrphans(orphans);
      throw new Error(
        `cold-start iteration ${i} left orphans: ${JSON.stringify(orphans)}`,
      );
    }
  }

  return {
    iterations,
    hostReadyMs: summarizeMs(hostReadySamples),
    fullHostAndBrokerReadyMs: summarizeMs(fullReadySamples),
    fullReadyPlusWsHelloMs: summarizeMs(wsHelloSamples),
    orphanCount: totalOrphans,
  };
}

/** Scenario 2: First valid streamed event latency + Tool call round-trip latency. */
async function benchLatencyAndTools({
  rootDir,
  runtimePath,
  wireDeps,
  remoteProtocol,
  streamIterations,
  toolIterations,
}) {
  const scenDir = join(rootDir, "latency-and-tools");
  const dataDir = join(scenDir, "data");
  const brokerRoot = join(scenDir, "broker");
  const homeDir = join(scenDir, "home");
  const sshConfigDir = join(scenDir, "ssh");
  const repoDir = makeTempGitRepo(join(scenDir, "repo"));
  const trackedPids = new Set();

  const mcpServer = await startLocalMcpServer();
  const worker = await spawnHostProcess({
    scenarioDir: scenDir,
    dataDir,
    brokerRoot,
    homeDir,
    sshConfigDir,
    runtimePath,
    fingerprint: "n0-latency",
    ensureBroker: true,
  });
  trackedPids.add(worker.hostPid);
  if (worker.brokerPid !== null) {
    trackedPids.add(worker.brokerPid);
  }

  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  let result = null;
  try {
    await client.greeted;
    const { project } = await client.call("projects", "add", {
      path: repoDir,
      name: "BenchLatencyRepo",
    });

    // --- Part A: First valid streamed event latency ---
    const { agent: streamAgent } = await client.call("agents", "create", {
      name: "BenchStreamAgent",
      runtime: "bench",
    });
    const { conversation: streamChat } = await client.call(
      "conversations",
      "create",
      {
        projectId: project.id,
        name: "BenchStreamChat",
        agentIds: [streamAgent.id],
      },
    );
    await client.follow(`conversations.${streamChat.id}`);

    // Warmup turn opens session & live agent process.
    const warmSend = await client.call("conversations", "send", {
      conversationId: streamChat.id,
      text: "BENCH_STREAM tag=warm count=1 delay_ms=0 payload_bytes=16",
    });
    const warmReplyId = warmSend.replies[0].id;
    await client.waitFor(
      () =>
        client
          .timeline(streamChat.id)
          .some((row) => row.id === warmReplyId && row.status === "done"),
      "stream warmup done",
    );

    const infoA = await worker.command("session_info");
    const streamSessionRow = infoA.rows.find(
      (r) => r.conversation_id === streamChat.id,
    );
    const streamSessionId = streamSessionRow.session_id;
    await client.follow(`sessions.${streamSessionId}`);

    const firstEventSamples = [];
    const fullTurnSamples = [];
    let streamDropped = 0;

    for (let i = 0; i < streamIterations; i += 1) {
      const tag = `s-${i}`;
      const marker1 = `[${tag}:p1/4]`;
      const t0 = performance.now();
      let firstEventMs = null;

      const sent = await client.call("conversations", "send", {
        conversationId: streamChat.id,
        text: `BENCH_STREAM tag=${tag} count=4 delay_ms=0 payload_bytes=64`,
      });
      const replyId = sent.replies[0].id;

      await client.waitFor(() => {
        const row = client
          .timeline(streamChat.id)
          .find((r) => r.id === replyId);
        const streamingText = JSON.stringify(
          client.sessionCore(streamSessionId)?.streaming ?? "",
        );
        const hasFirst =
          (row !== undefined && String(row.text ?? "").includes(marker1)) ||
          streamingText.includes(marker1);
        if (hasFirst && firstEventMs === null) {
          firstEventMs = performance.now() - t0;
        }
        return row !== undefined && row.status === "done";
      }, `stream iter ${i} done`);

      const doneMs = performance.now() - t0;
      if (firstEventMs === null) {
        firstEventMs = doneMs;
      }
      firstEventSamples.push(firstEventMs);
      fullTurnSamples.push(doneMs);
    }

    // Verify zero dropped events in persisted SQLite transcript.
    const streamEntries = await worker.command("session_entries", {
      sessionId: streamSessionId,
    });
    const combinedStream = streamEntries.rows
      .map((r) => String(r.message ?? ""))
      .join("\n");
    for (let i = 0; i < streamIterations; i += 1) {
      for (let p = 1; p <= 4; p += 1) {
        if (!combinedStream.includes(`[s-${i}:p${p}/4]`)) {
          streamDropped += 1;
        }
      }
    }
    if (streamDropped !== 0) {
      throw new Error(
        `stream latency benchmark dropped ${streamDropped} events`,
      );
    }

    // --- Part A2: Unpaced Broker-layer first valid streamed event (session.control -> session.record) ---
    const brokerFirstEventSamples = [];
    let brokerStreamDropped = 0;
    const brokerClient = await openBrokerSocketClient(
      remoteProtocol,
      worker.socketPath,
    );
    try {
      await brokerClient.ask("hello");
      const started = await brokerClient.ask("session.start", {
        hostId: "bench-broker-stream-host",
        runtimeId: "bench",
        installation: {
          kind: "available",
          via: "executable",
          command: process.execPath,
          version: "1.0.0-bench",
        },
        options: { cwd: scenDir },
      });
      const brokerSessId = started.sessionId;
      let cursorSeq = started.lastSeq ?? -1;

      // Warmup 1 turn on broker session.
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
        "broker stream warmup end",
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
          `broker stream iter ${i} p1`,
        );
        brokerFirstEventSamples.push(performance.now() - t0);

        const endRec = await brokerClient.waitRecord(
          (r) =>
            r.sessionId === brokerSessId &&
            r.seq >= firstRec.seq &&
            recordHasTurnEnd(r),
          `broker stream iter ${i} end`,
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
      brokerClient.end();
    }
    if (brokerStreamDropped !== 0) {
      throw new Error(
        `broker stream latency benchmark dropped ${brokerStreamDropped} events`,
      );
    }

    // --- Part B: Tool call round-trip latency ---
    const { agent: toolAgent } = await client.call("agents", "create", {
      name: "BenchToolAgent",
      runtime: "bench",
    });
    await client.call("mcp", "add", {
      name: "bench-echo-srv",
      transport: "http",
      url: mcpServer.url,
      enabled: true,
      agents: [toolAgent.id],
    });
    const { conversation: toolChat } = await client.call(
      "conversations",
      "create",
      {
        projectId: project.id,
        name: "BenchToolChat",
        agentIds: [toolAgent.id],
      },
    );
    await client.follow(`conversations.${toolChat.id}`);

    // Warmup tool turn completes MCP stdio shim initialization.
    const toolWarm = await client.call("conversations", "send", {
      conversationId: toolChat.id,
      text: "BENCH_TOOL tag=twarm",
    });
    const toolWarmId = toolWarm.replies[0].id;
    await client.waitFor(
      () =>
        client
          .timeline(toolChat.id)
          .some((row) => row.id === toolWarmId && row.status === "done"),
      "tool warmup done",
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
      const sent = await client.call("conversations", "send", {
        conversationId: toolChat.id,
        text: `BENCH_TOOL tag=${tag}`,
      });
      const replyId = sent.replies[0].id;
      await client.waitFor(
        () =>
          client
            .timeline(toolChat.id)
            .some((row) => row.id === replyId && row.status === "done"),
        `tool iter ${i} done`,
      );
      const turnMs = performance.now() - t0;
      toolTurnRttSamples.push(turnMs);

      const row = client.timeline(toolChat.id).find((r) => r.id === replyId);
      const txt = String(row?.text ?? "");
      if (!txt.includes(`[${tag}:tool_ok:echo:${tag}:`)) {
        throw new Error(`tool iter ${i} missing expected echo payload: ${txt}`);
      }
      const rttMatch = /mcp_rtt_ms=([0-9.]+)/u.exec(txt);
      if (rttMatch !== null) {
        mcpBridgeRttSamples.push(Number(rttMatch[1]));
      }
    }

    const callsAfter = mcpServer.calls();
    if (callsAfter - callsBefore !== toolIterations) {
      throw new Error(
        `expected ${toolIterations} MCP calls, got ${callsAfter - callsBefore}`,
      );
    }

    const treeBeforeStop = sampleProcessTree({
      hostPid: worker.hostPid,
      brokerPid: worker.brokerPid,
      scenarioMarker: scenDir,
    });
    for (const pid of treeBeforeStop.pids) {
      trackedPids.add(pid);
    }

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
      toolMcpCallsVerified: callsAfter - callsBefore,
    };
  } finally {
    client.close();
    await worker.command("stop_all").catch(noop);
    await worker.exited.catch(noop);
    await mcpServer.close();
    await sleep(200);
  }
  const orphans = findOrphans(scenDir, trackedPids);
  if (orphans.length > 0) {
    forceKillOrphans(orphans);
    throw new Error(
      `latency/tools scenario left orphans: ${JSON.stringify(orphans)}`,
    );
  }
  return result;
}

/**
 * Scenario 3: Reconnect / reattach recovery latency.
 * Measures:
 * A. Broker socket drop -> fresh socket connect + `hello` + `session.attach` replay (10 iterations)
 * B. Full Host restart while Broker + Agent keep streaming mid-turn -> Host2 rejoin + completion (5 iterations)
 */
async function benchReconnectReattach({
  rootDir,
  runtimePath,
  wireDeps,
  remoteProtocol,
  socketIterations,
  hostRestartIterations,
}) {
  // --- Part A: Broker socket disconnect -> reattach recovery ---
  const sockDir = join(rootDir, "reconnect-socket");
  const sockTracked = new Set();
  const sockWorker = await spawnHostProcess({
    scenarioDir: sockDir,
    dataDir: join(sockDir, "data"),
    brokerRoot: join(sockDir, "broker"),
    homeDir: join(sockDir, "home"),
    sshConfigDir: join(sockDir, "ssh"),
    runtimePath,
    fingerprint: "n0-reattach-sock",
    ensureBroker: true,
  });
  sockTracked.add(sockWorker.hostPid);
  if (sockWorker.brokerPid !== null) {
    sockTracked.add(sockWorker.brokerPid);
  }

  const brokerReattachSamples = [];
  let brokerDropped = 0;

  try {
    const client1 = await openBrokerSocketClient(
      remoteProtocol,
      sockWorker.socketPath,
    );
    await client1.ask("hello");
    const started = await client1.ask("session.start", {
      hostId: "bench-reattach-host",
      runtimeId: "bench",
      installation: {
        kind: "available",
        via: "executable",
        command: process.execPath,
        version: "1.0.0-bench",
      },
      options: { cwd: sockDir },
    });
    const sessionId = started.sessionId;
    client1.end();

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
        `sock iter ${i} piece 1`,
      );
      const cutSeq = firstPiece.seq;
      const seenTexts = new Set(
        cA.records
          .filter((r) => r.sessionId === sessionId && r.seq > baselineSeq)
          .map((r) => recordTexts(r)),
      );
      // Abruptly sever the socket mid-stream and allow >=1 missed event to buffer
      // in the broker ring while disconnected so recovery measures true replay latency.
      cA.destroy();
      await sleep(55);

      // Reconnect & reattach from `cutSeq` and measure time to first recovered event.
      const t0 = performance.now();
      const cB = await openBrokerSocketClient(
        remoteProtocol,
        sockWorker.socketPath,
      );
      await cB.ask("hello");
      await cB.ask("session.attach", { sessionId, afterSeq: cutSeq });
      const recovered = await cB.waitRecord(
        (r) =>
          r.sessionId === sessionId &&
          r.seq > cutSeq &&
          recordTexts(r).includes(`[${tag}:p`),
        `sock iter ${i} recovered piece`,
      );
      const reattachMs = performance.now() - t0;
      brokerReattachSamples.push(reattachMs);

      await cB.waitRecord(
        (r) =>
          r.sessionId === sessionId &&
          r.seq >= recovered.seq &&
          recordHasTurnEnd(r),
        `sock iter ${i} turn end`,
      );

      const allCombined = [
        ...seenTexts,
        ...cB.records
          .filter((r) => r.sessionId === sessionId && r.seq > cutSeq)
          .map((r) => recordTexts(r)),
      ].join("\n");
      for (let p = 1; p <= 8; p += 1) {
        if (!allCombined.includes(`[${tag}:p${p}/8]`)) {
          brokerDropped += 1;
        }
      }
      cB.end();
    }

    const snap = sampleProcessTree({
      hostPid: sockWorker.hostPid,
      brokerPid: sockWorker.brokerPid,
      scenarioMarker: sockDir,
    });
    for (const pid of snap.pids) {
      sockTracked.add(pid);
    }
  } finally {
    await sockWorker.command("stop_all").catch(noop);
    await sockWorker.exited.catch(noop);
    await sleep(200);
  }
  const sockOrphans = findOrphans(sockDir, sockTracked);
  if (sockOrphans.length > 0) {
    forceKillOrphans(sockOrphans);
    throw new Error(
      `socket reattach left orphans: ${JSON.stringify(sockOrphans)}`,
    );
  }
  if (brokerDropped !== 0) {
    throw new Error(`socket reattach dropped ${brokerDropped} events`);
  }

  // --- Part B: Full Host restart + Broker reattach recovery ---
  const hostRestartSamples = [];
  let hostRestartDropped = 0;
  let hostRestartOrphans = 0;

  for (let i = 0; i < hostRestartIterations; i += 1) {
    const scenDir = join(rootDir, `reconnect-host-${i}`);
    const dataDir = join(scenDir, "data");
    const brokerRoot = join(scenDir, "broker");
    const homeDir = join(scenDir, "home");
    const sshConfigDir = join(scenDir, "ssh");
    const repoDir = makeTempGitRepo(join(scenDir, "repo"));
    const trackedPids = new Set();

    const host1 = await spawnHostProcess({
      scenarioDir: scenDir,
      dataDir,
      brokerRoot,
      homeDir,
      sshConfigDir,
      runtimePath,
      fingerprint: `n0-restart-${i}`,
      ensureBroker: true,
    });
    const originalBrokerPid = host1.brokerPid;
    trackedPids.add(host1.hostPid);
    if (originalBrokerPid !== null) {
      trackedPids.add(originalBrokerPid);
    }

    let c1 = null;
    let c2 = null;
    let host2 = null;
    try {
      c1 = openWireClient(wireDeps, `ws://127.0.0.1:${host1.port}/ws`);
      await c1.greeted;
      const { project } = await c1.call("projects", "add", {
        path: repoDir,
        name: `RestartRepo${i}`,
      });
      const { agent } = await c1.call("agents", "create", {
        name: `RestartAgent${i}`,
        runtime: "bench",
      });
      const { conversation: chat } = await c1.call("conversations", "create", {
        projectId: project.id,
        name: `RestartChat${i}`,
        agentIds: [agent.id],
      });
      await c1.follow(`conversations.${chat.id}`);

      // Warmup turn so session & native_id are opened before the mid-stream restart turn.
      const warm = await c1.call("conversations", "send", {
        conversationId: chat.id,
        text: `BENCH_STREAM tag=hrw-${i} count=1 delay_ms=0 payload_bytes=16`,
      });
      const warmId = warm.replies[0].id;
      await c1.waitFor(
        () =>
          c1
            .timeline(chat.id)
            .some((row) => row.id === warmId && row.status === "done"),
        `host restart ${i} warmup`,
      );
      const info = await host1.command("session_info");
      const sessionId = info.rows.find(
        (r) => r.conversation_id === chat.id,
      )?.session_id;
      await c1.follow(`sessions.${sessionId}`);

      const tag = `hr-${i}`;
      const sent = await c1.call("conversations", "send", {
        conversationId: chat.id,
        text: `BENCH_STREAM tag=${tag} count=12 delay_ms=150 payload_bytes=64`,
      });
      const replyId = sent.replies[0].id;
      await c1.waitFor(() => {
        const streamingText = JSON.stringify(
          c1.sessionCore(sessionId)?.streaming ?? "",
        );
        return streamingText.includes(`[${tag}:p1/12]`);
      }, `host restart ${i} piece 1`);

      // Stop Host #1 ONLY — Broker and Agent keep streaming!
      c1.close();
      c1 = null;
      await host1.command("stop_host_only");
      await host1.exited;

      // Start Host #2 on the exact same dataDir & brokerRoot and time full recovery.
      const t0 = performance.now();
      host2 = await spawnHostProcess({
        scenarioDir: scenDir,
        dataDir,
        brokerRoot,
        homeDir,
        sshConfigDir,
        runtimePath,
        fingerprint: `n0-restart-${i}`,
        ensureBroker: true,
      });
      trackedPids.add(host2.hostPid);
      if (host2.brokerPid !== originalBrokerPid) {
        throw new Error(
          `expected Host #2 to reattach to broker pid ${originalBrokerPid}, got ${host2.brokerPid}`,
        );
      }

      c2 = openWireClient(wireDeps, `ws://127.0.0.1:${host2.port}/ws`);
      await c2.greeted;
      await c2.follow(`conversations.${chat.id}`);
      await c2.follow(`sessions.${sessionId}`);
      // Measure until Host #2 has reattached & synced live progress beyond piece 1 (or done).
      await c2.waitFor(() => {
        const row = c2.timeline(chat.id).find((r) => r.id === replyId);
        if (row !== undefined && row.status === "done") {
          return true;
        }
        const streamingText = JSON.stringify(
          c2.sessionCore(sessionId)?.streaming ?? "",
        );
        return (
          streamingText.includes(`[${tag}:p2/12]`) ||
          streamingText.includes(`[${tag}:p3/12]`) ||
          streamingText.includes(`[${tag}:p4/12]`) ||
          streamingText.includes(`[${tag}:p5/12]`) ||
          streamingText.includes(`[${tag}:p6/12]`) ||
          streamingText.includes(`[${tag}:p7/12]`) ||
          streamingText.includes(`[${tag}:p8/12]`) ||
          streamingText.includes(`[${tag}:p9/12]`) ||
          streamingText.includes(`[${tag}:p10/12]`) ||
          streamingText.includes(`[${tag}:p11/12]`) ||
          streamingText.includes(`[${tag}:p12/12]`)
        );
      }, `host restart ${i} reattach stream`);
      const reattachMs = performance.now() - t0;
      hostRestartSamples.push(reattachMs);

      // Wait for complete turn finish and verify 0 dropped pieces.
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
      for (let p = 1; p <= 12; p += 1) {
        if (!combined.includes(`[${tag}:p${p}/12]`)) {
          hostRestartDropped += 1;
        }
      }

      const snap = sampleProcessTree({
        hostPid: host2.hostPid,
        brokerPid: host2.brokerPid,
        scenarioMarker: scenDir,
      });
      for (const pid of snap.pids) {
        trackedPids.add(pid);
      }
    } finally {
      c1?.close();
      c2?.close();
      if (host2 !== null) {
        await host2.command("stop_all").catch(noop);
        await host2.exited.catch(noop);
      } else {
        await host1.command("stop_all").catch(noop);
        await host1.exited.catch(noop);
      }
      await sleep(200);
    }

    const orphans = findOrphans(scenDir, trackedPids);
    hostRestartOrphans += orphans.length;
    if (orphans.length > 0) {
      forceKillOrphans(orphans);
      throw new Error(
        `host restart ${i} left orphans: ${JSON.stringify(orphans)}`,
      );
    }
  }

  if (hostRestartDropped !== 0) {
    throw new Error(
      `host restart reattach dropped ${hostRestartDropped} events`,
    );
  }

  return {
    brokerSocketReattach: {
      iterations: socketIterations,
      recoveryMs: summarizeMs(brokerReattachSamples),
      droppedEvents: brokerDropped,
      orphanCount: 0,
    },
    fullHostRestartReattach: {
      iterations: hostRestartIterations,
      recoveryMs: summarizeMs(hostRestartSamples),
      droppedEvents: hostRestartDropped,
      orphanCount: hostRestartOrphans,
    },
  };
}

/**
 * Scenario 4: Concurrent sessions benchmark for N = 1, 20, 100.
 * Measures idle & active whole process-tree PSS/RSS, throughput, post-release retained PSS,
 * orphan process count (must be 0), and dropped event count (must be 0).
 */
async function benchConcurrencyTier({
  rootDir,
  runtimePath,
  wireDeps,
  sessionCount,
  eventsPerSession,
  streamDelayMs,
  payloadBytes,
}) {
  const scenDir = join(rootDir, `concurrency-${sessionCount}`);
  const dataDir = join(scenDir, "data");
  const brokerRoot = join(scenDir, "broker");
  const homeDir = join(scenDir, "home");
  const sshConfigDir = join(scenDir, "ssh");
  const repoDir = makeTempGitRepo(join(scenDir, "repo"));
  const trackedPids = new Set();

  const worker = await spawnHostProcess({
    scenarioDir: scenDir,
    dataDir,
    brokerRoot,
    homeDir,
    sshConfigDir,
    runtimePath,
    fingerprint: `n0-c${sessionCount}`,
    ensureBroker: true,
  });
  trackedPids.add(worker.hostPid);
  if (worker.brokerPid !== null) {
    trackedPids.add(worker.brokerPid);
  }

  const client = openWireClient(wireDeps, `ws://127.0.0.1:${worker.port}/ws`);
  try {
    await client.greeted;
    await sleep(200);

    // 1. Baseline 0-session Host + Broker memory.
    const baseline0 = sampleProcessTree({
      hostPid: worker.hostPid,
      brokerPid: worker.brokerPid,
      scenarioMarker: scenDir,
    });
    for (const pid of baseline0.pids) {
      trackedPids.add(pid);
    }

    // 2. Create project, N distinct agents, and N distinct conversations.
    const { project } = await client.call("projects", "add", {
      path: repoDir,
      name: `ConcRepo-${sessionCount}`,
    });

    const sessions = [];
    for (let i = 0; i < sessionCount; i += 1) {
      const { agent } = await client.call("agents", "create", {
        name: `BenchC${sessionCount}-A${String(i).padStart(3, "0")}`,
        runtime: "bench",
      });
      const { conversation } = await client.call("conversations", "create", {
        projectId: project.id,
        name: `BenchC${sessionCount}-C${String(i).padStart(3, "0")}`,
        agentIds: [agent.id],
      });
      await client.follow(`conversations.${conversation.id}`);
      sessions.push({ idx: i, agentId: agent.id, chatId: conversation.id });
    }

    // 3. Open all N sessions in bounded batches of 10 so every session is live in Host + Broker.
    const openBatchSize = 10;
    const tOpenStart = performance.now();
    for (let start = 0; start < sessions.length; start += openBatchSize) {
      const batch = sessions.slice(start, start + openBatchSize);
      await Promise.all(
        batch.map(async (s) => {
          const sent = await client.call("conversations", "send", {
            conversationId: s.chatId,
            text: `BENCH_STREAM tag=open-${s.idx} count=1 delay_ms=0 payload_bytes=16`,
          });
          const replyId = sent.replies[0].id;
          await client.waitFor(
            () =>
              client
                .timeline(s.chatId)
                .some((row) => row.id === replyId && row.status === "done"),
            `open session ${s.idx}`,
            60_000,
          );
        }),
      );
    }
    const openAllMs = performance.now() - tOpenStart;

    const brokerIdleStatus = await worker.command("broker_status");
    const liveBrokerSessions = brokerIdleStatus.sessions.filter((s) => s.live);
    if (liveBrokerSessions.length !== sessionCount) {
      throw new Error(
        `expected ${sessionCount} live broker sessions, got ${liveBrokerSessions.length}`,
      );
    }

    // 4. Sample IDLE state with N open sessions.
    await sleep(300);
    const idleMem = sampleProcessTree({
      hostPid: worker.hostPid,
      brokerPid: worker.brokerPid,
      scenarioMarker: scenDir,
    });
    for (const pid of idleMem.pids) {
      trackedPids.add(pid);
    }

    // 5. Launch ACTIVE concurrent streaming across all N sessions simultaneously.
    let peakActive = sampleProcessTree({
      hostPid: worker.hostPid,
      brokerPid: worker.brokerPid,
      scenarioMarker: scenDir,
    });
    const samplerState = { active: true };
    const samplerPromise = (async () => {
      while (samplerState.active) {
        const snap = sampleProcessTree({
          hostPid: worker.hostPid,
          brokerPid: worker.brokerPid,
          scenarioMarker: scenDir,
        });
        for (const pid of snap.pids) {
          trackedPids.add(pid);
        }
        if (snap.totalPssKb > peakActive.totalPssKb) {
          peakActive = snap;
        }
        await sleep(80);
      }
    })();

    const tActiveStart = performance.now();
    await Promise.all(
      sessions.map(async (s) => {
        const tag = `act-${sessionCount}-${s.idx}`;
        const sent = await client.call("conversations", "send", {
          conversationId: s.chatId,
          text: `BENCH_STREAM tag=${tag} count=${eventsPerSession} delay_ms=${streamDelayMs} payload_bytes=${payloadBytes}`,
        });
        const replyId = sent.replies[0].id;
        await client.waitFor(
          () =>
            client
              .timeline(s.chatId)
              .some((row) => row.id === replyId && row.status === "done"),
          `active session ${s.idx} done`,
          120_000,
        );
      }),
    );
    const activeWallMs = performance.now() - tActiveStart;
    samplerState.active = false;
    await samplerPromise;

    // 6. Verify 0 dropped events across all N * eventsPerSession streamed events in SQLite.
    const allEntries = await worker.command("all_entries", {}, 60_000);
    const bySessionText = new Map();
    for (const row of allEntries.rows) {
      const prev = bySessionText.get(row.session_id) ?? "";
      bySessionText.set(
        row.session_id,
        `${prev}\n${String(row.message ?? "")}`,
      );
    }
    const combinedAll = [...bySessionText.values()].join("\n");
    const totalExpectedEvents = sessionCount * eventsPerSession;
    let droppedEvents = 0;
    for (const s of sessions) {
      const tag = `act-${sessionCount}-${s.idx}`;
      for (let p = 1; p <= eventsPerSession; p += 1) {
        if (!combinedAll.includes(`[${tag}:p${p}/${eventsPerSession}]`)) {
          droppedEvents += 1;
        }
      }
    }
    if (droppedEvents !== 0) {
      throw new Error(
        `concurrency=${sessionCount} dropped ${droppedEvents}/${totalExpectedEvents} events`,
      );
    }

    // 7. Release all N sessions and measure post-release retained PSS (Host + Broker still alive).
    await worker.command("release_project", { projectId: project.id }, 60_000);

    // Wait until broker reports 0 live sessions and all agent child processes exit.
    const releaseDeadline = Date.now() + 30_000;
    while (Date.now() < releaseDeadline) {
      const st = await worker.command("broker_status");
      const liveNow = st.sessions.filter((s) => s.live).length;
      const snapNow = sampleProcessTree({
        hostPid: worker.hostPid,
        brokerPid: worker.brokerPid,
        scenarioMarker: scenDir,
      });
      if (liveNow === 0 && snapNow.childCount === 0) {
        break;
      }
      await sleep(100);
    }
    await sleep(500);

    const postReleaseMem = sampleProcessTree({
      hostPid: worker.hostPid,
      brokerPid: worker.brokerPid,
      scenarioMarker: scenDir,
    });
    if (postReleaseMem.childCount !== 0) {
      throw new Error(
        `concurrency=${sessionCount} still has ${postReleaseMem.childCount} child processes after release`,
      );
    }

    // 8. Shut down Broker + Host and verify 0 orphan processes.
    client.close();
    await worker.command("stop_all", {}, 30_000);
    await worker.exited;
    await sleep(250);

    const orphans = findOrphans(scenDir, trackedPids);
    if (orphans.length > 0) {
      forceKillOrphans(orphans);
      throw new Error(
        `concurrency=${sessionCount} left ${orphans.length} orphans: ${JSON.stringify(orphans)}`,
      );
    }

    const activeSec = activeWallMs / 1000;
    return {
      sessionCount,
      eventsPerSession,
      totalExpectedEvents,
      deliveredEvents: totalExpectedEvents - droppedEvents,
      droppedEvents,
      openAllSessionsMs: Number(openAllMs.toFixed(2)),
      activeBurstMs: Number(activeWallMs.toFixed(2)),
      throughputEventsPerSec: Number(
        (totalExpectedEvents / activeSec).toFixed(1),
      ),
      throughputTurnsPerSec: Number((sessionCount / activeSec).toFixed(2)),
      baselineZeroSessions: {
        totalPssMb: baseline0.totalPssMb,
        totalRssMb: baseline0.totalRssMb,
        hostPssMb: baseline0.hostPssMb,
        brokerPssMb: baseline0.brokerPssMb,
        processCount: baseline0.processCount,
      },
      idle: {
        totalPssMb: idleMem.totalPssMb,
        totalRssMb: idleMem.totalRssMb,
        hostPssMb: idleMem.hostPssMb,
        brokerPssMb: idleMem.brokerPssMb,
        childrenPssMb: idleMem.childrenPssMb,
        processCount: idleMem.processCount,
        childCount: idleMem.childCount,
      },
      activePeak: {
        totalPssMb: peakActive.totalPssMb,
        totalRssMb: peakActive.totalRssMb,
        hostPssMb: peakActive.hostPssMb,
        brokerPssMb: peakActive.brokerPssMb,
        childrenPssMb: peakActive.childrenPssMb,
        processCount: peakActive.processCount,
        childCount: peakActive.childCount,
      },
      postReleaseRetained: {
        totalPssMb: postReleaseMem.totalPssMb,
        totalRssMb: postReleaseMem.totalRssMb,
        hostPssMb: postReleaseMem.hostPssMb,
        brokerPssMb: postReleaseMem.brokerPssMb,
        deltaOverBaselinePssMb: Number(
          (postReleaseMem.totalPssMb - baseline0.totalPssMb).toFixed(2),
        ),
        processCount: postReleaseMem.processCount,
        childCount: postReleaseMem.childCount,
      },
      postShutdownOrphanCount: orphans.length,
    };
  } catch (error) {
    client.close();
    await worker.command("stop_all").catch(noop);
    await worker.exited.catch(noop);
    const orphans = findOrphans(scenDir, trackedPids);
    if (orphans.length > 0) {
      forceKillOrphans(orphans);
    }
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
    `  Host ready (n=${coldStart.iterations}):            p50=${coldStart.hostReadyMs.p50} ms | p95=${coldStart.hostReadyMs.p95} ms | min=${coldStart.hostReadyMs.min} | max=${coldStart.hostReadyMs.max}`,
  );
  console.log(
    `  Host + Broker ready (n=${coldStart.iterations}):   p50=${coldStart.fullHostAndBrokerReadyMs.p50} ms | p95=${coldStart.fullHostAndBrokerReadyMs.p95} ms | min=${coldStart.fullHostAndBrokerReadyMs.min} | max=${coldStart.fullHostAndBrokerReadyMs.max}`,
  );
  console.log(
    `  Host + Broker + WS hello:     p50=${coldStart.fullReadyPlusWsHelloMs.p50} ms | p95=${coldStart.fullReadyPlusWsHelloMs.p95} ms | orphans=${coldStart.orphanCount}\n`,
  );

  console.log("[2] Streaming & Tool Call Latency (ms)");
  console.log(
    `  Broker first streamed event (n=${latencyAndTools.streamIterations}): p50=${latencyAndTools.brokerFirstStreamedEventMs.p50} ms | p95=${latencyAndTools.brokerFirstStreamedEventMs.p95} ms | dropped=${latencyAndTools.brokerStreamDroppedEvents}`,
  );
  console.log(
    `  Host WS first valid event (n=${latencyAndTools.streamIterations}):   p50=${latencyAndTools.firstValidStreamedEventMs.p50} ms | p95=${latencyAndTools.firstValidStreamedEventMs.p95} ms | dropped=${latencyAndTools.streamDroppedEvents}`,
  );
  console.log(
    `  Host WS 4-piece turn (n=${latencyAndTools.streamIterations}):        p50=${latencyAndTools.fullStreamTurnMs.p50} ms | p95=${latencyAndTools.fullStreamTurnMs.p95} ms`,
  );
  console.log(
    `  Tool call end-to-end RTT (n=${latencyAndTools.toolIterations}):   p50=${latencyAndTools.toolCallEndToEndTurnMs.p50} ms | p95=${latencyAndTools.toolCallEndToEndTurnMs.p95} ms`,
  );
  console.log(
    `  Tool call MCP bridge RTT (n=${latencyAndTools.toolIterations}):   p50=${latencyAndTools.toolCallMcpBridgeRttMs.p50} ms | p95=${latencyAndTools.toolCallMcpBridgeRttMs.p95} ms | verified=${latencyAndTools.toolMcpCallsVerified}\n`,
  );

  console.log("[3] Reconnect / Reattach Recovery Latency (ms)");
  console.log(
    `  Broker socket reattach (n=${reconnectReattach.brokerSocketReattach.iterations}):     p50=${reconnectReattach.brokerSocketReattach.recoveryMs.p50} ms | p95=${reconnectReattach.brokerSocketReattach.recoveryMs.p95} ms | dropped=${reconnectReattach.brokerSocketReattach.droppedEvents} | orphans=${reconnectReattach.brokerSocketReattach.orphanCount}`,
  );
  console.log(
    `  Full Host restart reattach (n=${reconnectReattach.fullHostRestartReattach.iterations}): p50=${reconnectReattach.fullHostRestartReattach.recoveryMs.p50} ms | p95=${reconnectReattach.fullHostRestartReattach.recoveryMs.p95} ms | dropped=${reconnectReattach.fullHostRestartReattach.droppedEvents} | orphans=${reconnectReattach.fullHostRestartReattach.orphanCount}\n`,
  );

  console.log("[4] Concurrent Sessions (Whole Process-Tree PSS & RSS)");
  for (const tier of concurrency) {
    console.log(
      `  N=${String(tier.sessionCount).padStart(3)} | ` +
        `0-sess PSS=${tier.baselineZeroSessions.totalPssMb}MB | ` +
        `Idle PSS=${tier.idle.totalPssMb}MB (RSS=${tier.idle.totalRssMb}MB, procs=${tier.idle.processCount}) | ` +
        `Active Peak PSS=${tier.activePeak.totalPssMb}MB (RSS=${tier.activePeak.totalRssMb}MB) | ` +
        `Throughput=${tier.throughputEventsPerSec} ev/s (${tier.throughputTurnsPerSec} turns/s) | ` +
        `Post-Release Retained PSS=${tier.postReleaseRetained.totalPssMb}MB (delta=${tier.postReleaseRetained.deltaOverBaselinePssMb >= 0 ? "+" : ""}${tier.postReleaseRetained.deltaOverBaselinePssMb}MB) | ` +
        `dropped=${tier.droppedEvents} | orphans=${tier.postShutdownOrphanCount}`,
    );
  }
}

async function runBenchmarkMain(argv) {
  const quick = argv.includes("--quick");
  const jsonOnly = argv.includes("--json");
  const jsonOutIdx = argv.indexOf("--json-out");
  const jsonOutPath = jsonOutIdx === -1 ? null : argv[jsonOutIdx + 1];

  // Register tsx ESM hook so workspace TypeScript packages import cleanly.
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
    const leftovers = findOrphans(rootDir, new Set());
    forceKillOrphans(leftovers);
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
    const env = collectEnvironmentInfo();
    const { runtimePath } = writeOfflineBenchFixtures(
      join(rootDir, "fixtures"),
    );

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
      const tier = await benchConcurrencyTier({
        rootDir,
        runtimePath,
        wireDeps,
        sessionCount,
        eventsPerSession: profile.eventsPerSession,
        streamDelayMs: profile.streamDelayMs,
        payloadBytes: profile.payloadBytes,
      });
      concurrency.push(tier);
    }

    const totalElapsedMs = Number((performance.now() - benchStart).toFixed(2));
    const report = {
      schemaVersion: 1,
      profile,
      totalElapsedMs,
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
    const leftovers = findOrphans(rootDir, new Set());
    if (leftovers.length > 0) {
      forceKillOrphans(leftovers);
    }
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
const workerIdx = argv.indexOf("--host-worker");
if (workerIdx !== -1) {
  const cfgPath = argv[workerIdx + 1];
  if (cfgPath === undefined || cfgPath === "") {
    process.stderr.write("--host-worker requires a config file path\n");
    process.exit(2);
  }
  await runHostWorker(cfgPath);
} else {
  await runBenchmarkMain(argv);
}
