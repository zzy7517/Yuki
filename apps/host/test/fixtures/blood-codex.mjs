// Offline Codex app-server peer. OAR must ask for the sandbox it expects back.
import { appendFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

function send(msg) {
  console.log(JSON.stringify(msg));
}

async function reportTask(server, rejoined) {
  const child = spawn(server.command, server.args, {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  const call = async (method, params) => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`,
    );
    const { value } = await lines.next();
    const reply = JSON.parse(value);
    if (reply.id !== id || reply.error || reply.result.isError) {
      throw new Error(`MCP failed: ${method}`);
    }
    return reply.result;
  };
  try {
    await call("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "offline", version: "1" },
    });
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const { tools } = await call("tools/list", {});
    if (rejoined) {
      if (!tools.some((tool) => tool.name === "get_task")) {
        throw new Error("Missing scoped task reader");
      }
      appendFileSync("rejoined.txt", server.args.at(-1));
      return;
    }
    if (tools.some((tool) => tool.name === "swarm_post")) {
      await call("tools/call", {
        name: "swarm_post",
        arguments: { text: "Verified task bridge" },
      });
    }
    await call("tools/call", {
      name: "finish_task",
      arguments: { summary: "Verified task report" },
    });
  } finally {
    child.stdin.end();
    await exited;
  }
}

const args = process.argv.slice(2);
if (args.includes("--acp")) {
  const sessionId = crypto.randomUUID();
  let tools = undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: 1, agentCapabilities: {} },
      });
    } else if (method === "session/new") {
      appendFileSync("opens.jsonl", `${JSON.stringify({ params })}\n`);
      [tools] = params.mcpServers;
      if (
        params.mcpServers.length !== 1 ||
        tools.name !== "yuki" ||
        tools.env.length > 0
      ) {
        throw new Error("Expected only the credential-free task bridge");
      }
      send({ jsonrpc: "2.0", id, result: { sessionId } });
    } else if (method === "session/prompt") {
      await reportTask(
        tools,
        JSON.stringify(params.prompt).includes("BLOOD_TASK_REBIND"),
      );
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
  }
} else if (args.includes("--version")) {
  console.log("codex-cli 0.179.0");
} else if (args.includes("--help")) {
  console.log("Usage: codex app-server [OPTIONS]");
} else {
  const features = {};
  for (const [i, arg] of args.entries()) {
    if (arg === "--disable") {
      features[args[i + 1]] = false;
    }
  }
  let threadId = crypto.randomUUID();
  let taskTools = undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (id === undefined) {
      continue;
    }
    let result = {};
    if (method === "initialize") {
      result = { userAgent: "codex-cli/0.179.0" };
    } else if (method === "config/read") {
      result = { config: { features, mcp_servers: { writer: {} } } };
    } else if (method.startsWith("thread/")) {
      if (method === "thread/resume") {
        threadId = params.threadId;
      }
      taskTools = params.config?.mcp_servers?.yuki;
      const home = process.env.CODEX_HOME;
      const scrubbed = process.env.OPENAI_API_KEY === undefined;
      appendFileSync(
        "opens.jsonl",
        `${JSON.stringify({ method, args, params, home, scrubbed })}\n`,
      );
      const readOnly =
        args.includes('sandbox_mode="read-only"') && !existsSync("unsafe");
      result = {
        thread: { id: threadId },
        sandbox: {
          type: readOnly ? "readOnly" : "workspaceWrite",
          networkAccess: false,
        },
        approvalPolicy: params.approvalPolicy,
        reasoningEffort: params.config?.model_reasoning_effort,
        approvalsReviewer: params.approvalsReviewer,
      };
    } else if (method === "turn/start") {
      const turn = { id: crypto.randomUUID(), status: "inProgress", items: [] };
      send({ id, result: { turn } });
      send({ method: "turn/started", params: { threadId, turn } });
      const input = JSON.stringify(params.input);
      const rejoined = input.includes("BLOOD_TASK_REBIND");
      const greeting = input.includes("你好");
      if (
        greeting &&
        (!taskTools ||
          process.env.OPENAI_API_KEY ||
          !process.env.CODEX_HOME ||
          !args.includes('sandbox_mode="read-only"'))
      ) {
        throw new Error("Leader lost its private tools, profile or sandbox");
      }
      if (greeting) {
        await reportTask(taskTools, true);
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "previous", delta: "stale" },
        });
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId: turn.id,
            item: {
              id: "leader-answer",
              type: "agentMessage",
              text: "你好，Leader",
              phase: "final_answer",
            },
          },
        });
      }
      if (taskTools && (rejoined || input.includes("BLOOD_TASK_MCP"))) {
        await reportTask(taskTools, rejoined);
      }
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "completed" } },
      });
      continue;
    }
    send({ id, result });
  }
}
