import { isList, isRecord, parseJson } from "@yuki/json";
import {
  isLeaderLaunch,
  leaderCliArgs,
  type RuntimeEventBody,
  type SessionOptions,
} from "@yuki/runtimes";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

type Frame = Record<string, unknown>;
function servers(options: SessionOptions): Record<string, Frame> {
  return Object.fromEntries(
    (options.mcpServers ?? []).map(({ name, ...server }) => [
      name,
      "command" in server ? { type: "stdio", ...server } : server,
    ]),
  );
}

export async function initializeClaude(
  send: (message: Frame) => void,
  lines: AsyncIterator<string>,
): Promise<void> {
  const requestId = crypto.randomUUID();
  send({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "initialize" },
  });
  for (;;) {
    const line = await lines.next();
    if (line.done === true) {
      throw new Error("Claude closed before initialization");
    }
    const frame = parseJson(line.value);
    if (
      !isRecord(frame) ||
      frame.type !== "control_response" ||
      !isRecord(frame.response) ||
      frame.response.request_id !== requestId
    ) {
      continue;
    }
    if (frame.response.subtype !== "success") {
      throw new Error("Claude refused initialization");
    }
    return;
  }
}

export async function openCodex(
  options: SessionOptions,
  send: (message: Frame) => void,
  lines: AsyncIterator<string>,
): Promise<string> {
  let id = 0;
  async function request(method: string, params: Frame): Promise<Frame> {
    send({ id: ++id, method, params });
    for (;;) {
      const line = await lines.next();
      if (line.done === true) {
        throw new Error(`Codex closed during ${method}`);
      }
      const frame = parseJson(line.value);
      if (!isRecord(frame) || frame.id !== id || frame.method !== undefined) {
        continue;
      }
      if (!isRecord(frame.result)) {
        throw new Error(`Codex rejected ${method}`);
      }
      return frame.result;
    }
  }
  await request("initialize", { clientInfo: { name: "yuki", version: "1" } });
  send({ method: "initialized" });
  const { config } = await request("config/read", {});
  if (!isRecord(config) || !isRecord(config.features)) {
    throw new Error("Missing Codex feature settings");
  }
  const flags = leaderCliArgs("codex", false);
  for (const [i, key] of flags.entries()) {
    if (flags[i - 1] === "--disable" && config.features[key] !== false) {
      throw new Error(`Codex did not disable ${key}`);
    }
  }
  if (config.mcp_servers !== undefined && !isRecord(config.mcp_servers)) {
    throw new Error("Invalid Codex MCP settings");
  }
  if (config.mcp_servers && Object.hasOwn(config.mcp_servers, "yuki")) {
    throw new Error("Codex already defines the private yuki bridge");
  }
  const disabled = Object.keys(config.mcp_servers ?? {}).map(
    (name): [string, Frame] => [name, { enabled: false }],
  );
  const bridge = servers(options).yuki;
  const opened = await request(
    options.resume !== undefined ? "thread/resume" : "thread/start",
    {
      cwd: options.cwd,
      model: options.model,
      threadId: options.resume,
      approvalPolicy: "never",
      sandbox: "read-only",
      developerInstructions: options.appendSystemPrompt,
      config: {
        model_reasoning_effort: options.effort,
        mcp_servers: {
          ...Object.fromEntries(disabled),
          ...(bridge
            ? { yuki: { ...bridge, default_tools_approval_mode: "approve" } }
            : {}),
        },
      },
    },
  );
  const sandbox = opened.sandbox;
  if (
    !isRecord(sandbox) ||
    sandbox.type !== "readOnly" ||
    sandbox.networkAccess !== false ||
    opened.approvalPolicy !== "never"
  ) {
    throw new Error("Leader read-only sandbox was not confirmed");
  }
  if (!isRecord(opened.thread) || typeof opened.thread.id !== "string") {
    throw new Error("Missing Codex thread");
  }
  return opened.thread.id;
}

export function claudeEvents(frame: Frame): RuntimeEventBody[] {
  if (
    (frame.type === "assistant" || frame.type === "user") &&
    isRecord(frame.message) &&
    isList(frame.message.content)
  ) {
    const events: RuntimeEventBody[] = [];
    for (const part of frame.message.content) {
      if (!isRecord(part)) {
        continue;
      }
      if (
        frame.type === "assistant" &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        events.push({ kind: "text_delta", text: part.text });
      } else if (
        frame.type === "assistant" &&
        part.type === "tool_use" &&
        typeof part.id === "string" &&
        typeof part.name === "string"
      ) {
        events.push({
          kind: "tool_call_started",
          callId: part.id,
          tool: part.name,
          input: JSON.stringify(part.input ?? {}),
        });
      } else if (
        frame.type === "user" &&
        part.type === "tool_result" &&
        typeof part.tool_use_id === "string"
      ) {
        events.push({
          kind: "tool_call_ended",
          callId: part.tool_use_id,
          content: [
            {
              type: "text",
              text:
                typeof part.content === "string"
                  ? part.content
                  : JSON.stringify(part.content ?? []),
            },
          ],
          result: part.is_error === true ? "failed" : "ok",
        });
      }
    }
    return events;
  }
  if (frame.type !== "system" || typeof frame.task_id !== "string") {
    return [];
  }
  const taskId = frame.task_id;
  if (frame.subtype === "task_started") {
    return [
      {
        kind: "task_started",
        taskId,
        taskType: frame.task_type === "local_agent" ? "agent" : "shell",
        background: frame.is_backgrounded === true,
        ...(typeof frame.tool_use_id === "string"
          ? { toolCallId: frame.tool_use_id }
          : {}),
      },
    ];
  }
  if (frame.subtype === "task_notification") {
    return [
      {
        kind: "task_ended",
        taskId,
        status:
          frame.status === "completed" || frame.status === "stopped"
            ? frame.status
            : "failed",
        ...(typeof frame.output === "string" ? { output: frame.output } : {}),
      },
    ];
  }
  return [];
}

export async function cliArguments(
  runtime: "codex" | "claude",
  options: SessionOptions,
  id: string,
  dir: string | undefined,
): Promise<string[]> {
  const restricted = runtime === "codex" || isLeaderLaunch(options);
  const args = restricted
    ? leaderCliArgs(
        runtime,
        options.launchArgs?.includes("AskUserQuestion") === true,
      )
    : [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(options.launchArgs ?? []),
      ];
  if (dir !== undefined) {
    args.push(options.resume !== undefined ? "--resume" : "--session-id", id);
    const path = join(dir, "mcp.json");
    await writeFile(path, JSON.stringify({ mcpServers: servers(options) }), {
      mode: 0o600,
    });
    args.push("--mcp-config", path);
    if (restricted || options.userConfiguration === "exclude") {
      args.push("--strict-mcp-config");
    }
    // Only ordinary unattended workers use the product default. A restricted
    // session must never inherit it, even on resume.
    if (
      !restricted &&
      options.nativePermissions !== "inherit" &&
      options.disallowedTools === undefined &&
      options.approvals === undefined &&
      options.userConfiguration === undefined
    ) {
      args.push("--dangerously-skip-permissions");
    }
    if (
      !restricted &&
      options.disallowedTools !== undefined &&
      options.disallowedTools.length > 0
    ) {
      args.push("--disallowedTools", ...options.disallowedTools);
    }
    if (options.model !== undefined) {
      args.push("--model", options.model);
    }
    if (options.effort !== undefined) {
      args.push("--effort", options.effort);
    }
    if (options.appendSystemPrompt !== undefined) {
      const prompt = join(dir, "append.txt");
      await writeFile(prompt, options.appendSystemPrompt, { mode: 0o600 });
      args.push("--append-system-prompt-file", prompt);
    }
    if (options.systemPrompt !== undefined) {
      args.push("--system-prompt", options.systemPrompt);
    }
  }
  return args;
}
