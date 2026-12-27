/*
 * A scripted stand-in for the `claude` executable, for a machine of the lab: what a host started
 * on its own finds on the machine's PATH (`~/.local/bin/claude`, a launcher of two lines that
 * runs this file with the machine's Node) and runs, through oar's Claude adapter in the remote
 * program, as it runs the real one. It never talks to a model. It starts from the spike's
 * `fake-claude.mjs`, which wrote down what the adapter hands a Claude Code process it starts.
 *
 * What it answers, as the real one does:
 *   claude --version                "2.1.332 (Claude Code)": the identity oar looks for
 *   claude auth status --json       logged in, to an account of the lab's (exit 0)
 *   claude -p ... (a session: stream-json on stdin and stdout)
 *     control requests   initialize, list_models, get_settings, get_status, get_usage, interrupt
 *     a user input       `command_lifecycle started`, the input replayed, then the turn: pieces
 *                        of text, a tool call over MCP when asked, and the turn's result
 *     a steer            said inside the running turn
 *     an interrupt       the turn's result, as a stopped turn ends
 *     stdin's end        exit 0
 * The MCP servers of its `--mcp-config` (a file oar feeds, or a document given inline, as the
 * model listing gives an empty one) are started before the first turn, as Claude Code does.
 *
 * When it says it is initialized, as the real one does: the readbacks oar's adapter makes at an
 * open (`initialize`, which a resume waits for; `get_status`; `get_usage`) are answered before
 * the `system/init` line, which comes `INIT_MS` after the process began, and a user input that
 * came before it is held until then. oar takes an init with no prompt outstanding for a turn of
 * the runtime's own, and refuses the next prompt as busy: a stand-in that said `system/init` at
 * once, before answering, could be resumed under oar, but never prompted after the resume.
 *
 * Knobs, as `scripted-cli.mjs` reads them: the environment (`YUKI_SCRIPT_<name>`), or a file
 * in the directory it works in, `.yuki-script-cli.json`:
 *   TICK_MS     ms between the pieces of a turn (default 300)
 *   COUNT       pieces a turn (default 8)
 *   REPLY       fixed text to return for each piece, e.g. a memory observation
 *   INIT_MS     ms after its start that it says it is initialized (default 300)
 *   TOOL        "call": every turn calls a tool of its first MCP server
 *   MODEL       the model it says it runs (default fake-sonnet; what the session asks, it runs)
 *   MODELS      what `list_models` lists, comma-separated (default fake-sonnet,fake-opus; oar's
 *               Claude listing marks none as the default, and a session asked for none runs the first)
 *   LOG         a file: a trace of what it heard and what it said
 *   SIGNAL_LOG  (environment only) a file: the signals it receives are written there
 *
 * A brief that tells of `finish_task` (a task's) is answered as an executor would: the tool is
 * called by name with a summary, whatever the knobs say. Otherwise a call is to the first tool
 * of the first server, with what was said.
 */
import { spawn } from "node:child_process";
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
const initMs = Number(knob("INIT_MS", 300));
const began = Date.now();
const toolMode = knob("TOOL", "none");
const models = String(knob("MODELS", "fake-sonnet,fake-opus"))
  .split(",")
  .map((one) => one.trim())
  .filter((one) => one !== "");
const signalLog = env.YUKI_SCRIPT_SIGNAL_LOG;
const traceFile = knob("LOG", undefined);
const at = () => new Date().toISOString();
const log = (line) => {
  if (traceFile) {
    appendFileSync(
      traceFile,
      `${at()} [fake-claude ${String(process.pid)}] ${line}\n`,
    );
  }
};
const say = (message) => {
  log(`said ${JSON.stringify(message).slice(0, 300)}`);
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
        `${at()} [fake-claude ${String(process.pid)}] received ${name}; exiting as the default disposition would\n`,
      );
      process.exit(128 + number);
    });
  }
}

const argv = process.argv.slice(2);
/** The value of a flag, given as `--flag value` or as `--flag=value`. */
const value = (flag) => {
  const index = argv.indexOf(flag);
  if (index !== -1) {
    return argv[index + 1];
  }
  const glued = argv.find((word) => word.startsWith(`${flag}=`));
  return glued === undefined ? undefined : glued.slice(flag.length + 1);
};

log(`start ${JSON.stringify({ argv, cwd: process.cwd() })}`);
const promptFile = value("--append-system-prompt-file");
if (traceFile && promptFile) {
  log(
    `append-system-prompt ${JSON.stringify(readFileSync(promptFile, "utf8"))}`,
  );
}
if (argv[0] === "--version") {
  process.stdout.write("2.1.332 (Claude Code)\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(
    `${JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "lab@example.invalid",
      subscriptionType: "pro",
    })}\n`,
  );
  process.exit(0);
}

const sessionId = value("--session-id") ?? value("--resume") ?? "no-session-id";
const model = value("--model") ?? knob("MODEL", "fake-sonnet");
// What the session asked of the effort, as the real one reports it applied: from the flag.
const effort = value("--effort") ?? env.CLAUDE_CODE_EFFORT_LEVEL ?? null;
/** The first words of what was said last, as a reply quotes what it answers: a brief's last line is the user's own. */
const firstWords = (text) => {
  const last =
    text
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "")
      .at(-1) ?? "";
  return last.split(/\s+/u).slice(0, 3).join(" ");
};

/** The MCP servers the config names: a file oar feeds (a FIFO), or the document itself. */
const mcpServers = (() => {
  const given = value("--mcp-config");
  if (given === undefined) {
    return [];
  }
  try {
    const document = JSON.parse(
      given.trimStart().startsWith("{") ? given : readFileSync(given, "utf8"),
    );
    log(`mcp-config ${JSON.stringify(document)}`);
    return Object.entries(document.mcpServers ?? {}).filter(
      ([, server]) =>
        server.type === "stdio" && typeof server.command === "string",
    );
  } catch (error) {
    log(`mcp-config ${String(given)} could not be read: ${error.message}`);
    return [];
  }
})();

const servers = [];
let turn = null;
let serial = 0;

/** One turn's end, as Claude Code writes it: the result, with what the turn used. */
const endTurn = (mine, stopped) => {
  say({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: Math.max(1, Date.now() - mine.began),
    num_turns: 1,
    result: stopped ? "[Request interrupted by user]" : "done",
    session_id: sessionId,
    total_cost_usd: 0,
    usage: {
      input_tokens: 1200,
      output_tokens: 40,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      [model]: {
        inputTokens: 1200,
        outputTokens: 40,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  });
};

async function runTurn(text) {
  const mine = { serial: ++serial, interrupted: false, began: Date.now() };
  turn = mine;
  const startWork =
    text === "start background work" ||
    (knob("BACKGROUND", false) && mine.serial === 1);
  if (startWork || text.includes("finish background work")) {
    const concurrent = knob("BACKGROUND_CONCURRENT", false);
    if (concurrent) {
      for (const id of ["bg-agent-1", "bg-agent-2"]) {
        const callId = `call_${id}`;
        if (startWork) {
          say({
            type: "system",
            session_id: sessionId,
            subtype: "task_started",
            task_id: id,
            tool_use_id: callId,
            task_type: "local_agent",
            description: `Worker ${id}`,
            is_backgrounded: true,
          });
          say({
            type: "assistant",
            uuid: `assistant-${id}-start`,
            session_id: sessionId,
            parent_tool_use_id: callId,
            message: {
              id: `msg_${id}_1`,
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: `Progress from ${id}` }],
              stop_reason: "end_turn",
            },
          });
        } else {
          say({
            type: "assistant",
            uuid: `assistant-${id}-done`,
            session_id: sessionId,
            parent_tool_use_id: callId,
            message: {
              id: `msg_${id}_2`,
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: `Final from ${id}` }],
              stop_reason: "end_turn",
            },
          });
          say({
            type: "system",
            session_id: sessionId,
            subtype: "task_notification",
            task_id: id,
            task_type: "local_agent",
            status: "completed",
            summary: `Completed ${id}`,
            output: `Final from ${id}`,
          });
        }
      }
    } else {
      for (const task_type of ["local_agent", "local_bash"]) {
        const task = {
          type: "system",
          session_id: sessionId,
          task_id: task_type,
          task_type,
        };
        say(
          startWork
            ? { ...task, subtype: "task_started", is_backgrounded: true }
            : {
                ...task,
                subtype: "task_notification",
                status: "completed",
                summary: "Done",
              },
        );
      }
    }
  }
  for (let piece = 1; piece <= count && !mine.interrupted; piece += 1) {
    await sleep(tick);
    say({
      type: "assistant",
      uuid: `assistant-${String(mine.serial)}-p${String(piece)}`,
      session_id: sessionId,
      message: {
        id: `msg_${String(mine.serial)}p${String(piece)}`,
        type: "message",
        role: "assistant",
        model,
        content: [
          {
            type: "text",
            text: knob(
              "REPLY",
              `${firstWords(text)} piece ${String(piece)}/${String(count)} `,
            ),
          },
        ],
        stop_reason: "end_turn",
      },
    });
  }
  // A task's brief names finish_task: an executor calls it by name, with a summary of its own.
  const finish = /call finish_task/u.test(text);
  const server = finish
    ? (servers.find((entry) => entry.name === "yuki") ?? servers[0])
    : servers[0];
  if (
    !mine.interrupted &&
    turn === mine &&
    (finish || toolMode === "call") &&
    server !== undefined
  ) {
    const callId = `toolu_${String(mine.serial)}`;
    let tool;
    try {
      const listed = await server.request("tools/list", {});
      const tools = listed.result?.tools ?? [];
      tool = finish
        ? (tools.find((one) => one.name === "finish_task") ?? tools[0])
        : tools[0];
    } catch (error) {
      log(`tools/list failed: ${error.message}`);
    }
    let resultText = "the tool call failed: the server listed no tool";
    if (tool !== undefined) {
      say({
        type: "assistant",
        uuid: `assistant-${String(mine.serial)}-b`,
        session_id: sessionId,
        message: {
          id: `msg_${String(mine.serial)}b`,
          type: "message",
          role: "assistant",
          model,
          content: [
            {
              type: "tool_use",
              id: callId,
              name: `mcp__${server.name}__${tool.name}`,
              input: finish
                ? {
                    summary: `Done, from the scripted claude: ${text.slice(0, 60)}`,
                  }
                : { summary: text },
            },
          ],
          stop_reason: "tool_use",
        },
      });
      try {
        const called = await server.request("tools/call", {
          name: tool.name,
          arguments: finish
            ? {
                summary: `Done, from the scripted claude: ${text.slice(0, 60)}`,
              }
            : { summary: text },
        });
        resultText =
          (called.result?.content ?? [])
            .map((part) => part.text ?? "")
            .join("") || JSON.stringify(called.error ?? called.result);
      } catch (error) {
        resultText = `the tool call failed: ${error.message}`;
      }
    }
    say({
      type: "user",
      uuid: `toolresult-${String(mine.serial)}`,
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: callId, content: resultText },
        ],
      },
    });
    say({
      type: "assistant",
      uuid: `assistant-${String(mine.serial)}-c`,
      session_id: sessionId,
      message: {
        id: `msg_${String(mine.serial)}c`,
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: `The tool said: ${resultText}` }],
        stop_reason: "end_turn",
      },
    });
  }
  if (turn !== mine) {
    return;
  }
  turn = null;
  endTurn(mine, mine.interrupted);
}

/** What a control request is answered, as Claude Code answers it; undefined for one it does not know. */
const answer = (request) => {
  switch (request.subtype) {
    case "initialize":
      return {
        commands: [],
        output_style: "default",
        cwd: process.cwd(),
        session_id: sessionId,
        tools: [],
        mcp_servers: servers.map(({ name }) => ({ name, status: "connected" })),
        plugins: [],
        skills: [],
        models: models.map((one) => ({ value: one, displayName: one })),
      };
    case "list_models":
      return {
        models: models.map((one) => ({
          value: one,
          displayName: one,
          supportedEffortLevels: ["low", "medium", "high"],
          supportsFastMode: false,
        })),
      };
    case "get_settings":
      return { applied: { effort, model }, effective: {}, sources: [] };
    case "get_status":
      return {
        sections: [
          { rows: [{ label: "Session ID", value: sessionId }] },
          { rows: [{ label: "Model", value: model }] },
        ],
      };
    case "get_usage":
      return { session: { model_usage: {} } };
    case "interrupt":
      return {};
    default:
      return undefined;
  }
};

const onLine = (line) => {
  if (line.trim() === "") {
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  log(`heard ${line.slice(0, 300)}`);
  if (message.type === "control_request") {
    const requestId = message.request_id;
    const response = answer(message.request ?? {});
    say({
      type: "control_response",
      response: {
        subtype: response === undefined ? "error" : "success",
        request_id: requestId,
        ...(response === undefined
          ? { error: `no ${String(message.request?.subtype)} here` }
          : { response }),
      },
    });
    if (message.request?.subtype === "interrupt" && turn !== null) {
      // Interrupted: a last line, then the turn's result, as a stopped turn ends.
      const stopped = turn;
      stopped.interrupted = true;
      turn = null;
      say({
        type: "assistant",
        uuid: `assistant-${String(stopped.serial)}-x`,
        session_id: sessionId,
        message: {
          id: `msg_${String(stopped.serial)}x`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "(interrupted)" }],
          stop_reason: "end_turn",
        },
      });
      endTurn(stopped, true);
    }
    return;
  }
  if (message.type === "user") {
    const text = (message.message?.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (turn !== null) {
      // A steer: said inside the running turn.
      say({
        type: "assistant",
        uuid: `assistant-${String(turn.serial)}-s`,
        session_id: sessionId,
        message: {
          id: `msg_${String(turn.serial)}s`,
          type: "message",
          role: "assistant",
          model,
          content: [
            { type: "text", text: ` (steered: ${text}) `, interrupt: true },
          ],
          stop_reason: "end_turn",
        },
      });
      return;
    }
    // No turn before it said it is initialized, as the real one's: the input waits for that.
    if (!initialized) {
      held.push(line);
      return;
    }
    // A background completion can open a native turn while the resumed prompt
    // waits. Claude reports the queue receipt before the notification's result.
    if (value("--resume") && knob("RESUME_NOTIFICATION", false)) {
      say({ type: "system", subtype: "init", session_id: sessionId, model });
      say({
        type: "command_lifecycle",
        command_uuid: message.uuid,
        state: "queued",
      });
      endTurn({ began: Date.now() }, false);
    }
    // Claude Code's receipt of the input (`--replay-user-messages` echoes it after this).
    if (message.uuid !== undefined) {
      say({
        type: "command_lifecycle",
        command_uuid: message.uuid,
        state: "started",
      });
    }
    if (message.uuid !== undefined) {
      say({
        type: "user",
        isReplay: true,
        uuid: message.uuid,
        session_id: sessionId,
        message: { role: "user", content: [{ type: "text", text }] },
      });
    }
    void runTurn(text);
  }
};

process.stdin.setEncoding("utf8");
// The inputs are held until the MCP servers are up, as none is read before that; and until it
// said it is initialized, as no turn is. Control requests are answered from the first line.
let ready = false;
let initialized = false;
let buffer = "";
const early = [];
const held = [];
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const cut = buffer.indexOf("\n");
    if (cut === -1) {
      return;
    }
    const line = buffer.slice(0, cut);
    buffer = buffer.slice(cut + 1);
    if (ready) {
      onLine(line);
    } else {
      early.push(line);
    }
  }
});
process.stdin.on("end", () => {
  log("stdin ended: exiting");
  process.exit(0);
});
process.stdout.on("error", () => process.exit(1));

// Start the MCP servers the config names, as Claude Code does before it says it is initialized.
// Connect them in parallel while preserving config declaration order so multiple host bridges
// (`yuki` + `yuki-browser`) do not compound startup delay.
const connectedServers = await Promise.all(
  mcpServers.map(async ([name, server]) => {
    try {
      const client = await connectMcp(
        { command: server.command, args: server.args ?? [], env: server.env },
        (entry) => {
          log(entry);
        },
      );
      client.name = name;
      log(
        `mcp server ${name} ready (pid ${String(client.pid)}); initialize answered ${JSON.stringify(client.init.result?.serverInfo)}`,
      );
      return client;
    } catch (error) {
      log(`mcp server ${name} failed: ${error.message}`);
      return null;
    }
  }),
);
for (const client of connectedServers) {
  if (client !== null) {
    servers.push(client);
  }
}
ready = true;
for (const line of early) {
  onLine(line);
}
early.length = 0;
// Say it is initialized `INIT_MS` after control requests start being answered: when MCP bridges
// took longer than `INIT_MS`, measuring from process start would clamp the delay to 0 and emit
// `system/init` before oar finished its open readbacks and sent the prompt.
setTimeout(initialize, Math.max(0, initMs));

function initialize() {
  if (initialized) {
    return;
  }
  initialized = true;
  say({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model,
    permissionMode: "bypassPermissions",
    cwd: process.cwd(),
    tools: [
      "Bash",
      "Read",
      ...mcpServers.map(([name]) => `mcp__${name}__finish_task`),
    ],
    mcp_servers: mcpServers.map(([name]) => ({ name, status: "connected" })),
    capabilities: ["interrupt_cancel_queued_v1"],
  });
  for (const line of held) {
    onLine(line);
  }
  held.length = 0;
}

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
  // What a current MCP client sends first, within a time: a server that does not come up is
  // not waited for ever, as the session's first input is.
  const init = await Promise.race([
    request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "yuki-fake-claude", version: "0.0.0" },
    }),
    sleep(15_000).then(() => {
      throw new Error("the server did not answer initialize in 15 s");
    }),
  ]);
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
