#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const flagValue = (name) => {
  const idx = argv.indexOf(name);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
};

const contextFile = flagValue("--context-file");
let loadedContext = "";
const advertiseLoadSession = hasFlag("--load-session");
const imageMode = flagValue("--images") ?? "unknown";
const agentName = flagValue("--agent-name") ?? "mock-acp-agent";
const fragmented = hasFlag("--fragmented");
const earlyNotification = hasFlag("--early-notification");
const refuseOption = flagValue("--refuse-option");
const emitSecretStderr = hasFlag("--emit-secret-stderr");

if (hasFlag("--unique-session") && hasFlag("--session-id")) {
  throw new Error("Unexpected --session-id argument");
}
let sessionId = hasFlag("--unique-session")
  ? crypto.randomUUID()
  : (flagValue("--session-id") ?? "mock-acp-sess-1");
let sessionCwd = process.cwd();
let refusedOnce = false;
let nextReqId = 100;
let activeChild = null;
let formPrompt = undefined;
const steering = flagValue("--steering");
const usageModel = flagValue("--usage-model");
const promptUsage = flagValue("--prompt-usage");
let burst = undefined;

/** @type {Map<string, (outcome: { outcome: string; optionId?: string }) => void>} */
const pendingPermissions = new Map();
/** @type {Array<{ id: unknown; abort: () => void }>} */
const activePrompts = [];

/** @type {Array<string>} */
const writeQueue = [];
let flushing = false;

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

async function flushWrites() {
  if (flushing) {
    return;
  }
  flushing = true;
  try {
    while (writeQueue.length > 0) {
      const line = writeQueue.shift();
      if (line === undefined) {
        continue;
      }
      if (!fragmented) {
        process.stdout.write(line);
        continue;
      }
      for (let i = 0; i < line.length; i += 7) {
        process.stdout.write(line.slice(i, i + 7));
        await sleepMs(1);
      }
    }
  } finally {
    flushing = false;
  }
}

function sendFrame(obj) {
  writeQueue.push(`${JSON.stringify(obj)}\n`);
  void flushWrites();
}

function sendRawLine(raw) {
  writeQueue.push(`${raw}\n`);
  void flushWrites();
}

function sendUpdate(update) {
  sendFrame({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update,
    },
  });
}

function requestPermission(toolCallId, title) {
  const reqId = `perm-${nextReqId++}`;
  return new Promise((resolve) => {
    pendingPermissions.set(reqId, resolve);
    sendFrame({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: {
          toolCallId,
          title,
        },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow once" },
          { optionId: "deny", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .map((block) => (block && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function extractDirective(raw) {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("create-file:") ||
    trimmed.startsWith("usage-tool:") ||
    trimmed.startsWith("delayed-turn:") ||
    trimmed.startsWith("slow-subchild:") ||
    trimmed.startsWith("stderr-secret") ||
    trimmed.startsWith("fragmented:") ||
    trimmed.startsWith("out-of-order:")
  ) {
    return trimmed;
  }
  const directiveRe =
    /(?:create-file|usage-tool|steer-burst|delayed-turn|slow-subchild|fragmented|out-of-order):[^\s\r\n]+/u;
  // Briefing-wrapped chat prompts start with `[conversation: <auto-truncated-title>]`,
  // so prefer any directive inside the actual message body after the last `says:\n`.
  const saysIdx = raw.lastIndexOf("says:\n");
  if (saysIdx !== -1) {
    const body = raw.slice(saysIdx + "says:\n".length);
    const bodyMatch = directiveRe.exec(body);
    return bodyMatch === null ? raw : bodyMatch[0];
  }
  const match = directiveRe.exec(raw);
  return match === null ? raw : match[0];
}

async function handlePrompt(id, params) {
  const text = extractDirective(extractPromptText(params));
  if (contextFile !== undefined) {
    writeFileSync(contextFile, JSON.stringify({ sessionId, text }));
  }
  let cancelled = false;
  const entry = {
    id,
    abort: () => {
      cancelled = true;
      for (const [reqId, resolve] of pendingPermissions) {
        pendingPermissions.delete(reqId);
        resolve({ outcome: "cancelled" });
      }
      if (activeChild && !activeChild.killed) {
        try {
          activeChild.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    },
  };
  activePrompts.push(entry);

  try {
    if (text.startsWith("create-file:")) {
      const filename = text.slice("create-file:".length).trim();
      const callId = `tc-${nextReqId++}`;
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "write_file",
        title: `write_file ${filename}`,
        rawInput: { filename },
        status: "in_progress",
      });
      const decision = await requestPermission(
        callId,
        `write_file ${filename}`,
      );
      if (cancelled) {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "cancelled",
          rawOutput: "cancelled",
        });
        sendFrame({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "cancelled" },
        });
        return;
      }
      if (decision.outcome === "selected" && decision.optionId === "allow") {
        writeFileSync(join(sessionCwd, filename), `approved:${filename}\n`);
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          rawOutput: `created ${filename}`,
        });
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `created:${filename}` },
        });
      } else {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "cancelled",
          rawOutput: "denied by user",
        });
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `denied:${filename}` },
        });
      }
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text === "invalid-frame") {
      sendRawLine("NOT-VALID-JSON-ON-STDOUT {{{");
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "after-invalid" },
      });
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text === "ooo-tool") {
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-ooo-1",
        title: "ooo_action",
        rawInput: { step: 1 },
        status: "completed",
        rawOutput: "ooo-ok",
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ooo-done" },
      });
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text.startsWith("usage-tool:")) {
      const parts = text.slice("usage-tool:".length).split(":");
      const filename = (parts[0] ?? "out.txt").trim();
      const inputTokens = Number(parts[1] ?? "500");
      const outputTokens = Number(parts[2] ?? "100");
      const callId = `tc-${nextReqId++}`;
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `running:${filename}` },
      });
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "write_file",
        title: `write_file ${filename}`,
        rawInput: { filename },
        status: "in_progress",
      });
      const decision = await requestPermission(
        callId,
        `write_file ${filename}`,
      );
      if (cancelled) {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "cancelled",
          rawOutput: "cancelled",
        });
        sendFrame({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "cancelled" },
        });
        return;
      }
      if (decision.outcome === "selected" && decision.optionId === "allow") {
        writeFileSync(join(sessionCwd, filename), `approved:${filename}\n`);
        sendUpdate({
          sessionUpdate: "usage_update",
          used: inputTokens + outputTokens,
          size: 10_000,
          inputTokens,
          outputTokens,
        });
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          rawOutput: `created ${filename}`,
        });
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `created:${filename}` },
        });
      } else {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "cancelled",
          rawOutput: "denied by user",
        });
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `denied:${filename}` },
        });
      }
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (steering && text.startsWith("steer-burst:")) {
      // Keep the original turn open until two actual control requests arrive.
      burst = { ...Promise.withResolvers(), steers: [] };
      const count = Number(text.slice("steer-burst:".length));
      for (let i = 0; i < count; i++) {
        sendUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "x" },
        });
      }
      const received = await burst.promise;
      burst = undefined;
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: received },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      if (hasFlag("--exit-after-burst")) {
        rl.close();
        process.stdin.unref();
      }
      return;
    }

    if (text.startsWith("delayed-turn:")) {
      const parts = text.slice("delayed-turn:".length).split(":");
      const delayMs = Number(parts[0] ?? "200");
      const inputTokens = Number(parts[1] ?? "300");
      const outputTokens = Number(parts[2] ?? "80");
      const replyText = parts.slice(3).join(":") || "delayed-done";
      const chunks = hasFlag("--split-working")
        ? ["work", "ing:"]
        : ["working:"];
      for (const chunk of chunks) {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        });
      }
      await sleepMs(Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 50);
      if (cancelled) {
        sendFrame({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "cancelled" },
        });
        return;
      }
      sendUpdate({
        sessionUpdate: "usage_update",
        used: inputTokens + outputTokens,
        size: 10_000,
        ...(promptUsage ? {} : { inputTokens, outputTokens }),
      });
      if (usageModel) {
        const usage = {
          inputTokens,
          outputTokens: outputTokens - 5,
          reasoningOutputTokens: 5,
          cacheReadInputTokens: 41,
          cacheCreationInputTokens: 7,
        };
        const modelUsage = { [usageModel]: { ...usage, costUSD: 0.125 } };
        const frame = {
          jsonrpc: "2.0",
          method: "_lody/session/usage_update",
          params: {
            sessionId,
            usage,
            modelUsage,
            delta: { modelUsage },
            _meta: { lody: { usageScopeId: String(id) } },
          },
        };
        sendFrame(frame);
        sendFrame(frame);
      }
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: replyText },
      });
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          // Some adapters repeat a summary of counters already streamed.
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
          },
          ...(promptUsage ? JSON.parse(promptUsage) : {}),
        },
      });
      return;
    }

    if (text.startsWith("slow-subchild:")) {
      const pidFile = text.slice("slow-subchild:".length).trim();
      activeChild = spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 60000)"],
        {
          stdio: "ignore",
        },
      );
      if (pidFile !== "" && activeChild.pid !== undefined) {
        writeFileSync(pidFile, `${activeChild.pid}\n`);
      }
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `grandchild:${activeChild.pid ?? 0}` },
      });
      await requestPermission(`tc-slow-${nextReqId++}`, "slow_tool");
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { stopReason: cancelled ? "cancelled" : "end_turn" },
      });
      return;
    }

    sendUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    });
    sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `echo:${text}${loadedContext}` },
    });
    sendUpdate({
      sessionUpdate: "usage_update",
      used: 42,
      size: 1000,
    });
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn" },
    });
  } finally {
    const idx = activePrompts.indexOf(entry);
    if (idx !== -1) {
      activePrompts.splice(idx, 1);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") {
    return;
  }
  let msg = null;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === undefined && msg.id !== undefined) {
    if (msg.id === "question" && formPrompt !== undefined) {
      const ok =
        msg.result?.action === "accept" &&
        JSON.stringify(msg.result.content?.choice) === '["b","a"]' &&
        msg.result.content?.note === undefined;
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: ok ? "input-received" : "missing-input",
        },
      });
      sendFrame({
        jsonrpc: "2.0",
        id: formPrompt,
        result: { stopReason: "end_turn" },
      });
      formPrompt = undefined;
      return;
    }
    const key = String(msg.id);
    const resolve = pendingPermissions.get(key);
    if (resolve !== undefined) {
      pendingPermissions.delete(key);
      const outcome = msg.result?.outcome ?? { outcome: "cancelled" };
      resolve(outcome);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (emitSecretStderr) {
      process.stderr.write(
        "Authorization: Bearer mock_secret_bearer_token_xyz\nCookie: sid=mock_cookie_val\napi_key=sk-proj-mocksecret123456\n",
      );
    }
    let promptCapabilities = {};
    if (imageMode === "true") {
      promptCapabilities = { image: true };
    } else if (imageMode === "false") {
      promptCapabilities = { image: false };
    }
    let capabilities = {};
    if (steering === "standard") {
      capabilities.steer = true;
    } else if (steering) {
      capabilities = {
        _meta: {
          lody: {
            ...(usageModel ? { usage: { version: 1 } } : {}),
            steering: {
              version: 1,
              transport: "request",
              upstreamTurn: "same",
              configPolicy: steering,
            },
          },
        },
      };
    }
    sendFrame({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          ...capabilities,
          loadSession: advertiseLoadSession,
          promptCapabilities,
          mcpCapabilities: { http: false },
        },
        agentInfo: { name: agentName, version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (
      refuseOption !== undefined &&
      !refusedOnce &&
      msg.params?.[refuseOption] !== undefined
    ) {
      refusedOnce = true;
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32_602,
          message: `unsupported option: ${refuseOption}`,
          data: { unsupportedOption: refuseOption },
        },
      });
      return;
    }
    if (typeof msg.params?.cwd === "string" && msg.params.cwd !== "") {
      sessionCwd = msg.params.cwd;
    }
    if (earlyNotification) {
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "early-before-open" },
      });
    }
    sendFrame({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId },
    });
    return;
  }

  if (msg.method === "session/load") {
    if (!advertiseLoadSession) {
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32_601, message: "loadSession not supported" },
      });
      return;
    }
    if (
      typeof msg.params?.sessionId === "string" &&
      msg.params.sessionId !== ""
    ) {
      sessionId = msg.params.sessionId;
    }
    if (typeof msg.params?.cwd === "string" && msg.params.cwd !== "") {
      sessionCwd = msg.params.cwd;
    }
    if (contextFile !== undefined) {
      const previous = JSON.parse(readFileSync(contextFile, "utf8"));
      if (previous.sessionId === sessionId) {
        loadedContext = ` loaded:${previous.text}`;
      }
    }
    sendFrame({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId },
    });
    return;
  }

  if (
    burst &&
    msg.method ===
      (steering === "standard" ? "session/steer" : "_lody/session/steer")
  ) {
    const text = extractPromptText(msg.params);
    if (text === "missing-receipt") {
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: "injected" },
      });
      return;
    }
    if (text === "failed-receipt") {
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32_603, message: "outcome uncertain" },
      });
      return;
    }
    burst.steers.push(text);
    if (steering === "standard") {
      sendFrame({ jsonrpc: "2.0", id: msg.id, result: { outcome: "applied" } });
    } else {
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: "injected" },
      });
      sendFrame({
        jsonrpc: "2.0",
        method: "_lody/session/steer_applied",
        params: { sessionId, steerId: msg.params.steerId },
      });
    }
    if (burst.steers.length === 2) {
      burst.resolve(burst.steers.join("|"));
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptFile = flagValue("--prompt-file");
    if (promptFile) {
      writeFileSync(promptFile, JSON.stringify(msg.params.prompt));
    }
    if (extractPromptText(msg.params).includes("ask-for-selection")) {
      formPrompt = msg.id;
      sendFrame({
        jsonrpc: "2.0",
        method: "elicitation/create",
        id: "question",
        params: {
          sessionId,
          mode: "form",
          message: "Select",
          requestedSchema: {
            type: "object",
            required: ["choice"],
            properties: {
              choice: {
                type: "array",
                items: { type: "string", enum: ["a", "b"] },
              },
              note: {
                type: "string",
                title: "Note",
                _meta: {
                  lody: { elicitation: { version: 1, noteFor: "choice" } },
                },
              },
            },
          },
        },
      });
      return;
    }
    void handlePrompt(msg.id, msg.params);
    return;
  }

  if (msg.method === "session/cancel") {
    for (const active of activePrompts) {
      active.abort();
    }
  }
});
