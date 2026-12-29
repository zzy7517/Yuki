#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeSync, createReadStream } from "node:fs";

const send = (x) => writeSync(1, `${JSON.stringify(x)}\n`);
if (process.argv.includes("--version")) {
  console.log("2.1.400 (Claude Code)");
  process.exit(0);
}
if (process.argv.includes("auth")) {
  send({});
  process.exit(0);
}
if (process.argv.includes("plugin")) {
  send([]);
  process.exit(0);
}
for await (const line of createInterface({
  input: createReadStream(null, { fd: 0 }),
})) {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: m.request_id,
        response: {
          commands: [],
          models: [],
          agents: [],
          account: {},
          mcpServers: [],
          output_style: "default",
          available_output_styles: [],
        },
      },
    });
  } else if (m.type === "user") {
    send({
      type: "assistant",
      session_id: m.session_id,
      message: {
        id: "msg",
        role: "assistant",
        type: "message",
        content: [{ type: "text", text: "offline" }],
        model: "claude",
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
    });
    send({
      type: "result",
      subtype: "success",
      result: "offline",
      duration_ms: 1,
      session_id: m.session_id,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      num_turns: 1,
      total_cost_usd: 0,
      is_error: false,
      uuid: crypto.randomUUID(),
    });
  } else if (m.id !== undefined) {
    const thread = {
      id: "n2-test",
      cwd: process.cwd(),
      turns: [],
      status: { type: "idle" },
      createdAt: 1,
      updatedAt: 1,
      modelProvider: "openai",
      preview: "",
      path: null,
    };
    const results = {
      initialize: {
        userAgent: "codex/0.179.0",
        platformFamily: "unix",
        platformOs: "linux",
      },
      "account/read": {
        account: { type: "apiKey" },
        requiresOpenaiAuth: false,
      },
      "account/rateLimits/read": {
        rateLimits: { primary: null, secondary: null },
        rateLimitsByLimitId: {},
      },
      "model/list": {
        data: [
          {
            id: "demo",
            model: "demo",
            displayName: "Demo",
            isDefault: true,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: "medium",
            inputModalities: ["text"],
          },
        ],
        nextCursor: null,
      },
      "config/read": {
        config: { model: "demo" },
        origins: {},
        layers: [
          {
            name: { type: "user", file: `${process.env.HOME}/config.toml` },
            version: "v",
            config: {},
          },
        ],
      },
      "thread/start": {
        thread,
        model: "demo",
        modelProvider: "openai",
        cwd: thread.cwd,
        approvalPolicy: "on-request",
        sandbox: { type: "readOnly" },
        reasoningEffort: "medium",
      },
      "turn/start": { turn: { id: "t", status: "inProgress", items: [] } },
    };
    send({
      id: m.id,
      result: results[m.method] ?? { data: [], nextCursor: null },
    });
    if (m.method === "turn/start") {
      const note = (method, params) =>
        send({
          method,
          params: { threadId: thread.id, turnId: "t", ...params },
        });
      note("turn/started", results[m.method]);
      note("item/agentMessage/delta", { itemId: "msg", delta: "offline" });
      note("turn/completed", {
        turn: { id: "t", status: "completed", items: [], error: null },
      });
    }
  }
}
