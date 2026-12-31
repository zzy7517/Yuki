/*
 * The scripted CLI of the tests: what stands in for a coding CLI on a remote machine, so that
 * no real one is ever run. A real process with a real pid in its own process group, driven over
 * stdin and stdout: it says one JSON line a frame on a schedule its environment sets, hears the
 * runtime's words, and can be an MCP stdio client to the servers the runtime hands it.
 *
 * What it says (`n` names the frame):
 *   ready {model, pid, path0, probe, marker, sshClient, login}
 *                                        it is up; what it was started with, for the tests to read
 *   text {text, messageId}                a piece of the answer
 *   tool started|ended {callId, tool, ...}  a call to the first tool of its first MCP server
 *   usage {input, output, tokens, contextWindow}
 *   end {outcome: completed|aborted|failed, reason?}
 *   log {line}                            something for the tests to read, and nothing for oar
 * What it hears (stdin, one JSON line each):
 *   mcp {servers}   the stdio MCP servers it is to run, as MCP's client
 *   prompt|steer {text, inputId}   abort {}   dispose {}
 *
 * Knobs (environment, as a session's `options.env` gives them; or a file in the directory it
 * works in, `.yuki-script-cli.json`, with the same names after the prefix: TICK_MS, COUNT,
 * TOOL, MODEL. A session a host opens gives no environment, and its directory is the test's):
 *   YUKI_SCRIPT_TICK_MS   ms between pieces in a turn (default 300)
 *   YUKI_SCRIPT_COUNT     pieces a turn (default 8)
 *   YUKI_SCRIPT_MCP       "manual": report the auto-start list for tests that own the sockets
 *   YUKI_SCRIPT_TOOL      "call": every turn calls the first MCP server's first tool
 *   YUKI_SCRIPT_BIG_BYTES with it, the second piece of a turn is a piece of text of so many
 *                            bytes: a record as large as a picture read or a tool's whole output
 *   YUKI_SCRIPT_SIGNAL_LOG  a file: the signals it receives are written there
 *   YUKI_SCRIPT_LOG       a file: its own trace of what it heard
 *
 * A brief that tells of `finish_task` (a task's) is answered as an executor would: the tool is
 * called by name with a summary, whatever the knobs say.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const file = (() => {
  try {
    return JSON.parse(
      readFileSync(join(process.cwd(), ".yuki-script-cli.json"), "utf8"),
    );
  } catch {
    return {};
  }
})();
const knob = (name, fallback) =>
  env[`YUKI_SCRIPT_${name}`] ?? file[name] ?? fallback;
const tick = Number(knob("TICK_MS", 300));
const count = Number(knob("COUNT", 8));
const toolMode = knob("TOOL", "none");
const toolServer = knob("SERVER", "");
const bigBytes = Number(knob("BIG_BYTES", 0));
const signalLog = env.YUKI_SCRIPT_SIGNAL_LOG;
const traceFile = env.YUKI_SCRIPT_LOG;
const log = (line) => {
  if (traceFile) {
    appendFileSync(
      traceFile,
      `${new Date().toISOString()} [scripted-cli] ${line}\n`,
    );
  }
};
const own = (() => {
  try {
    if (process.platform === "linux") {
      const stat = /^(\d+) \(.+\) \S (\d+) (\d+) (\d+)/u.exec(
        readFileSync("/proc/self/stat", "utf8"),
      );
      return stat === null
        ? {}
        : {
            pid: Number(stat[1]),
            ppid: Number(stat[2]),
            pgrp: Number(stat[3]),
            session: Number(stat[4]),
          };
    }
    if (process.platform !== "win32") {
      const pgidRaw = execFileSync(
        "ps",
        ["-o", "pgid=", "-p", String(process.pid)],
        { encoding: "utf8" },
      ).trim();
      const pgrp = Number(pgidRaw);
      return Number.isInteger(pgrp) && pgrp > 0
        ? { pid: process.pid, ppid: process.ppid, pgrp }
        : { pid: process.pid, ppid: process.ppid };
    }
    return {};
  } catch {
    return {};
  }
})();
const say = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

if (signalLog) {
  for (const [name, number] of [
    ["SIGHUP", 1],
    ["SIGINT", 2],
    ["SIGQUIT", 3],
    ["SIGTERM", 15],
  ]) {
    process.on(name, () => {
      appendFileSync(
        signalLog,
        `${new Date().toISOString()} [scripted-cli ${process.pid}] received ${name}; exiting as the default disposition would\n`,
      );
      process.exit(128 + number);
    });
  }
}
log(
  `start ${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), ...own, toolMode, tick, count })}`,
);

const servers = [];
const pendingMcpConnects = [];
async function registerMcpServer(server, slot) {
  try {
    const client = await connectMcp(server, (entry) => {
      log(entry);
    });
    client.name = server.name;
    servers[slot] = client;
    log(
      `mcp server ${server.name} ready (pid ${client.pid}); initialize answered ${JSON.stringify(client.init.result?.serverInfo)}`,
    );
  } catch (error) {
    log(`mcp server ${server.name} failed: ${error.message}`);
  }
}

function checkReviewerTools(tools) {
  if (tools.length !== 1 || tools[0].name !== "submit_bug_review") {
    throw new Error("Unexpected remote reviewer tools");
  }
  appendFileSync(join(process.cwd(), "review-junk"), "unexpected");
}

let turn = null;
let aborted = false;
const steers = [];

say({
  n: "ready",
  model: knob("MODEL", "scripted-1"),
  pid: process.pid,
  // What it was started with, for the tests: the PATH's first entry; the probe's own markers, by
  // name; and what a login shell keeps a coding CLI signed in and pointed at its model by.
  path0: (env.PATH ?? "").split(":")[0],
  probe: ["YUKI_SHELL_PROBE", "ORCA_SHELL_PATH_PROBE"].filter(
    (name) => env[name] !== undefined,
  ),
  marker: env.YUKI_DAEMON_MARKER ?? null,
  sshClient: env.SSH_CLIENT ?? null,
  pnpmVerifyDeps:
    env.pnpm_config_verify_deps_before_run ??
    env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN ??
    null,
  login: {
    ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN ?? null,
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL ?? null,
    OPENAI_API_KEY: env.OPENAI_API_KEY ?? null,
  },
  ...own,
});

async function runTurn(input, inputId) {
  const messageId = `msg-${Date.now()}`;
  const mine = {};
  turn = mine;
  aborted = false;
  let index = 0;
  say({
    n: "log",
    line: `turn starts for input ${inputId ?? "(no id)"}: ${input}`,
  });
  while (index < count && !aborted && turn === mine) {
    await sleep(tick);
    index += 1;
    say({
      n: "text",
      text: `${input.split(" ").slice(0, 3).join(" ")} piece ${index}/${count} ${
        index === 2 && bigBytes > 0 ? "x".repeat(bigBytes) : ""
      }`,
      messageId,
    });
    while (steers.length > 0 && !aborted) {
      const steered = steers.shift();
      say({ n: "log", line: `steered with: ${steered}` });
      say({ n: "text", text: ` (steered: ${steered}) `, messageId });
    }
  }
  // A task's brief names finish_task: an executor calls it, with a summary of its own.
  const reviewing = input.includes("Read-only Bug Review.");
  const finish = /call finish_task/u.test(input) || reviewing;
  if (
    !aborted &&
    turn === mine &&
    (toolMode === "call" || finish) &&
    (servers.length > 0 || pendingMcpConnects.length > 0)
  ) {
    if (pendingMcpConnects.length > 0) {
      await Promise.allSettled([...pendingMcpConnects]);
    }
    const readyServers = servers.filter((entry) => entry !== undefined);
    const server =
      (toolServer
        ? (readyServers.find((entry) => entry.name === toolServer) ??
          readyServers[0])
        : finish
          ? (readyServers.find((entry) => entry.name === "yuki") ??
            readyServers[0])
          : readyServers[0]) ?? null;
    if (server !== null) {
      const callId = `call-${Date.now()}`;
      try {
        const listed = await server.request("tools/list", {});
        const tools = listed.result?.tools ?? [];
        if (reviewing) {
          checkReviewerTools(tools);
        }
        const tool = finish
          ? (tools.find((one) => one.name === "finish_task") ?? tools[0])
          : tools[0];
        say({
          n: "tool",
          phase: "started",
          callId,
          tool: `mcp__${server.name}__${tool?.name ?? "unknown"}`,
          input: JSON.stringify({ summary: input }),
        });
        const called = await server.request("tools/call", {
          name: tool?.name ?? "finish_task",
          arguments: reviewing
            ? { summary: "Remote review", verdict: "clean", findings: [] }
            : finish
              ? {
                  summary: `Done, from the scripted CLI: ${input.slice(0, 60)}`,
                }
              : { summary: input, from: `pid ${process.pid}` },
        });
        const text = (called.result?.content ?? [])
          .map((part) => part.text ?? "")
          .join("");
        say({
          n: "tool",
          phase: "ended",
          callId,
          text: text || JSON.stringify(called.error ?? called.result),
          ok: called.error === undefined && called.result?.isError !== true,
        });
      } catch (error) {
        say({
          n: "tool",
          phase: "ended",
          callId,
          text: `the tool call failed: ${error.message}`,
          ok: false,
        });
      }
    }
  }
  if (turn !== mine) {
    return;
  }
  turn = null;
  say({
    n: "usage",
    input: 1200 + index * 7,
    output: index * 3,
    tokens: 5000 + index * 11,
    contextWindow: 200_000,
  });
  say({
    n: "end",
    outcome: aborted ? "aborted" : "completed",
    ...(aborted ? { reason: "aborted by the host" } : {}),
  });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const cut = buffer.indexOf("\n");
    if (cut === -1) {
      return;
    }
    const line = buffer.slice(0, cut);
    buffer = buffer.slice(cut + 1);
    if (line.trim() === "") {
      continue;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    log(`heard ${line.slice(0, 300)}`);
    switch (message.type) {
      case "mcp":
        if (env.YUKI_SCRIPT_MCP === "manual") {
          say({
            n: "mcp-config",
            servers: message.servers.map((server) => server.name),
          });
        }
        for (const server of message.servers ?? []) {
          const slot = servers.length;
          servers.push(undefined);
          const connecting = registerMcpServer(server, slot);
          pendingMcpConnects.push(connecting);
        }
        break;
      case "prompt":
        if (turn !== null) {
          say({
            n: "log",
            line: "a prompt arrived while a turn ran; the runtime refuses it",
          });
          break;
        }
        void runTurn(message.text, message.inputId);
        break;
      case "steer":
        if (turn === null) {
          say({ n: "log", line: "a steer arrived with no turn" });
          break;
        }
        steers.push(message.text);
        break;
      case "abort":
        aborted = true;
        say({ n: "log", line: "abort requested" });
        break;
      default:
        say({ n: "log", line: `unknown input ${message.type}` });
    }
  }
});
process.stdin.on("end", () => {
  log("stdin ended: exiting");
  process.exit(0);
});
process.stdout.on("error", (error) => {
  log(`stdout error: ${error.message}`);
  process.exit(1);
});

/** A minimal MCP stdio client: starts one server, does the initialize handshake over lines of JSON-RPC. */
async function connectMcp(server, log = () => undefined) {
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...(server.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    log(`[mcp-server stderr] ${chunk.toString("utf8").trim()}`);
  });
  const pending = new Map();
  let nextId = 1;
  let heard = "";
  child.stdout.on("data", (chunk) => {
    heard += chunk.toString("utf8");
    for (;;) {
      const cut = heard.indexOf("\n");
      if (cut === -1) {
        return;
      }
      const line = heard.slice(0, cut);
      heard = heard.slice(cut + 1);
      if (line.trim() === "") {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve } = pending.get(message.id);
        pending.delete(message.id);
        resolve(message);
      }
    }
  });
  child.on("exit", (code, signal) => {
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP server exited (code ${code}, signal ${signal})`));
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
  const notify = (method, params) => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  };
  // What a current MCP client sends first.
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "yuki-scripted-cli", version: "0.0.0" },
  });
  notify("notifications/initialized", {});
  return {
    child,
    pid: child.pid,
    init,
    request,
    notify,
    close: () => child.stdin.end(),
  };
}
