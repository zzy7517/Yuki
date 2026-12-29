// Standalone offline ACP peer. Every response travels through the real child pipes.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";

const version = { version: 1 };
const metadata = ({ _meta: meta }) => meta.lody;
const sessionId = "native";
const send = (value) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const notify = (method, params) =>
  send({ method, params: { sessionId, ...params } });
const sendUpdate = (update) => notify("session/update", { update });
const features = {
  promptSuggestions: version,
  subagentEvents: version,
  usage: version,
  sessionActivity: version,
  steering: {
    ...version,
    transport: "request",
    upstreamTurn: "same",
    configPolicy: "active",
  },
  subagents: {
    ...version,
    lifecycle: true,
    list: true,
    output: true,
    cancel: true,
  },
  goal: {
    ...version,
    actions: ["set", "pause"],
    controlActions: ["pause"],
    promptActions: ["set"],
  },
  rateLimits: { ...version, query: true },
  sessionHistory: version,
  sessionArchive: { ...version, mode: "title-marker" },
  forkAtTurn: version,
  compaction: version,
  worktreeProject: version,
  mcpApps: version,
};
let prompt = undefined;
let applied = undefined;
let paused = undefined;
const receipts = process.argv.includes("--receipts");
let repeatForm = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params: p, result: answer } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") {
    assert.equal(metadata(p.clientCapabilities).elicitation.answerNotes, true);
    reply({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: { fork: {} },
        _meta: { lody: features },
      },
    });
  } else if (method === "session/new" || method === "session/fork") {
    if (method === "session/fork") {
      assert.equal(p.sessionId, "original");
      assert.equal(metadata(p).forkAtTurn.turnId, "anchor");
      assert.equal(metadata(p).worktreeProject.originProjectPath, "/origin");
    }
    notify("_lody/session/activity_update", {
      ...version,
      state: "idle",
      backgroundTaskCount: 0,
    });
    reply({
      sessionId,
      configOptions: [
        { id: "plan_mode", type: "boolean", currentValue: false },
      ],
    });
  } else if (method === "session/prompt") {
    prompt = id;
    const text = p.prompt[0].text;
    if (receipts) {
      if (paused !== undefined) {
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "current",
          title: "work",
          _meta: { lody: { goal: { objective: "work", status: "active" } } },
        });
        send({
          id: paused,
          result: { goal: { objective: "previous", status: "paused" } },
        });
        paused = undefined;
      }
      const fallback = text.endsWith("rejected-follow-up");
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: fallback ? "retried" : "ready" },
      });
      if (fallback) {
        reply({ stopReason: "end_turn" });
      }
    } else if (text === "replay") {
      for (const frame of JSON.parse(readFileSync("frames.json", "utf8"))) {
        send(frame);
      }
      reply({ stopReason: "end_turn" });
    } else if (text === "late") {
      notify("_lody/session/steer_applied", { steerId: applied });
      reply({ stopReason: "end_turn" });
    } else if (text === "input" || text === "repeat-input") {
      repeatForm = text === "repeat-input";
      send({
        id: "ask",
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "choose",
          context: { Authorization: "hidden-form-value" },
          requestedSchema: {
            type: "object",
            properties: {
              choice: { type: "string", enum: ["a", "b"] },
              note: {
                type: "string",
                _meta: {
                  lody: { elicitation: { version: 1, noteFor: "choice" } },
                },
              },
            },
          },
        },
      });
    } else {
      if (text === "goal") {
        assert.deepEqual(metadata(p).goalControl, {
          version: 1,
          action: "set",
          objective: "work",
        });
      }
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "tool",
        title: "compact",
        _meta: {
          lody: {
            activity: { version: 1, kind: "context_compaction" },
            goal: { objective: "work", status: "active" },
            mcpApp: {
              version: 1,
              resourceUri: "ui://view",
              tool: "show",
              server: "local",
            },
          },
        },
      });
    }
  } else if (id === "ask" && repeatForm) {
    assert.deepEqual(answer, {
      action: "accept",
      content: { choice: "b", note: "extra" },
    });
    repeatForm = false;
    send({
      id,
      method: "elicitation/create",
      params: {
        sessionId,
        message: "pick again",
        requestedSchema: {
          type: "object",
          required: ["choices"],
          properties: {
            choices: {
              type: "array",
              items: { type: "string", enum: ["a", "b"] },
            },
            note: { type: "string" },
          },
        },
      },
    });
  } else if (id === "ask") {
    assert.deepEqual(answer, {
      action: "accept",
      content: answer.content?.choices
        ? { choices: ["b", "a"] }
        : { choice: "b", note: "extra" },
    });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  } else if (method === "_lody/session/steer") {
    assert.equal(p.sessionId, sessionId);
    if (receipts) {
      const text = p.prompt[0].text;
      if (text.endsWith("rejected-follow-up")) {
        send({ id, error: { code: -32_001, message: "steer rejected" } });
      } else {
        reply({ outcome: "injected" });
      }
      if (text.endsWith("accepted-follow-up")) {
        notify("_lody/session/steer_applied", { steerId: p.steerId });
      }
      send({ id: prompt, result: { stopReason: "end_turn" } });
      continue;
    }
    if (applied) {
      notify("_lody/session/steer_applied", { steerId: applied });
    }
    applied = p.steerId;
    reply({ outcome: "injected" });
    const usage = { inputTokens: 42, outputTokens: 3, cacheReadInputTokens: 2 };
    notify("_lody/session/usage_update", {
      usage,
      modelUsage: { m: usage },
      _meta: { lody: { usageScopeId: "same" } },
    });
    if (p.prompt[0].text === "delayed") {
      continue;
    }
    notify("_lody/session/steer_applied", { steerId: applied });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  } else if (method === "session/cancel") {
    send({ id: prompt, result: { stopReason: "cancelled" } });
  } else if (method === "_lody/session/goal") {
    assert.equal(p.action, "pause");
    if (receipts) {
      paused = id;
      continue;
    }
    reply({ goal: { objective: "work", status: "paused" } });
  } else if (method === "_lody/rate_limits/get") {
    if (p.accountId === "no-response") {
      continue;
    }
    const window = {
      usedPercent: 3,
      windowDurationSeconds: 10,
      resetsAtEpochSeconds: null,
    };
    reply({
      rateLimits: [
        { scope: { providerId: "p" }, limitId: "q", windows: [window, window] },
      ],
    });
  } else if (method === "_lody/subagents/cancel" && receipts) {
    if (p.taskId === "disconnect") {
      process.stdin.destroy();
      break;
    } else if (p.taskId === "refused") {
      send({ id, error: { code: -32_001, message: "cancel rejected" } });
    } else if (p.taskId !== "silent") {
      reply({});
    }
  } else if (method === "_lody/subagents/list") {
    reply({ tasks: [] });
  } else if (method === "_lody/subagents/output") {
    reply({ output: "tail" });
  } else if (method === "_lody/mcp_apps/load") {
    reply({
      app: {
        version: 1,
        server: "local",
        tool: "show",
        resourceUri: "ui://view",
      },
      toolInput: {
        args: [
          {
            api_key: "hidden-tool-value",
            Authorization: "hidden-header value",
            keep: "visible",
          },
        ],
      },
      toolResult: null,
    });
  } else if (method === "_lody/mcp_apps/resource/read") {
    reply({ contents: [] });
  } else if (method === "_lody/mcp_apps/tool/call") {
    reply({ content: [] });
  } else if (method === "session/set_config_option") {
    assert.equal(p.configId, "plan_mode");
    assert.equal(p.value, true);
    reply({ configOptions: [] });
  } else if (
    [
      "_lody/subagents/cancel",
      "_lody/session/history/read",
      "_lody/session/archive",
      "_lody/session/unarchive",
    ].includes(method)
  ) {
    reply({});
  } else {
    assert.fail(method);
  }
}
