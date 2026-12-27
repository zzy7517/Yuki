import type { ToolResultMessage, JsonValue } from "@yuki/client-contracts";
import { parseJson } from "@yuki/json";
import type { ToolOutputPart } from "@botiverse/oar";

export type ToolResultContent = ToolResultMessage["content"];

/** A call's arguments as an object: JSON when the runtime gave JSON, its words otherwise. */
export function argumentsOf(
  input: string | undefined,
): Record<string, JsonValue> {
  if (input === undefined || input.trim() === "") {
    return {};
  }
  try {
    const parsed = parseJson(input);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Not JSON: the runtime's words, kept as they are.
  }
  return { input };
}

/**
 * A tool result's parts as a tool-result message's content. A part oar does not recognize stays
 * in the content as its JSON too, so the model replaying the transcript still sees it.
 */
export function resultContent(
  parts: readonly ToolOutputPart[] | undefined,
): ToolResultContent {
  const content: ToolResultContent = [];
  for (const part of parts ?? []) {
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      content.push({
        type: "image",
        data: part.data,
        mimeType: part.mediaType,
      });
    } else {
      content.push({ type: "text", text: JSON.stringify(part) });
    }
  }
  return content;
}

function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === "" || /\s/u.test(trimmed)) {
    return undefined;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.codePointAt(i);
    if (code !== undefined && (code < 32 || code === 127)) {
      return undefined;
    }
  }
  return trimmed;
}

function unwrapMcpArguments(
  value: JsonValue | undefined,
): Record<string, JsonValue> {
  if (value === undefined || value === null) {
    return {};
  }
  if (isJsonRecord(value)) {
    return value;
  }
  if (typeof value === "string") {
    return argumentsOf(value);
  }
  return { input: value };
}

/**
 * Antigravity (`agy acp`) invokes lazy-loaded MCP tools through its built-in
 * `call_mcp_tool({ ServerName, ToolName, Arguments })` wrapper rather than
 * emitting `mcp__<server>__<tool>` directly. Normalize that envelope once here
 * so streaming, `replyOf`, history replay, Artifact export, and tool labels see
 * the same canonical MCP tool shape across runtimes.
 */
export function normalizeToolCall(
  runtime: string,
  tool: string,
  args: Record<string, JsonValue>,
): { name: string; arguments: Record<string, JsonValue> } {
  if (runtime !== "antigravity" || tool !== "call_mcp_tool") {
    return { name: tool, arguments: args };
  }
  const server = mcpIdentifier(args.ServerName ?? args.serverName);
  const target = mcpIdentifier(args.ToolName ?? args.toolName);
  if (server === undefined || target === undefined) {
    return { name: tool, arguments: args };
  }
  const rawArgs =
    args.Arguments !== undefined ? args.Arguments : args.arguments;
  return {
    name: `mcp__${server}__${target}`,
    arguments: unwrapMcpArguments(rawArgs),
  };
}
