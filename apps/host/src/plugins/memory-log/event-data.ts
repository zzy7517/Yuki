const MAX_FILE_PATH_CHARS = 1024;
const TOOL_FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "filename",
  "file",
  "notebook_path",
] as const;

const PATCH_FILE_PATTERN = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/mu;

const TOOL_ERROR_TEXT_PATTERN =
  /^(?:Error:|Command failed\b|Exit code [1-9]\d*\b|Process exited with code [1-9]\d*\b)|\b(?:Command|Process) exited with (?:exit )?code[:\s]+[1-9]\d*\b/iu;

export function normalizeFilePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || value.length > MAX_FILE_PATH_CHARS || /[\r\n\0]/u.test(value)) {
    return null;
  }
  value = value.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/");
  while (value.startsWith("./") && value.length > 2) {
    value = value.slice(2);
  }
  if (value.length > 1 && value.endsWith("/")) {
    value = value.slice(0, -1);
  }
  return value || null;
}

function extractToolFilePath(args: unknown): string | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      const patchMatch = PATCH_FILE_PATTERN.exec(args);
      if (patchMatch?.[1]) {
        return normalizeFilePath(patchMatch[1]);
      }
      return null;
    }
  } else if (
    typeof args === "object" &&
    args !== null &&
    !Array.isArray(args)
  ) {
    obj = args as Record<string, unknown>;
  }
  if (!obj) return null;
  for (const key of TOOL_FILE_PATH_KEYS) {
    const normalized = normalizeFilePath(obj[key]);
    if (normalized) return normalized;
  }
  for (const patchKey of ["patch", "input"] as const) {
    const patchText = obj[patchKey];
    if (typeof patchText === "string") {
      const patchMatch = PATCH_FILE_PATTERN.exec(patchText);
      if (patchMatch?.[1]) {
        return normalizeFilePath(patchMatch[1]);
      }
    }
  }
  return null;
}

function detectToolResultError(
  msg: Record<string, unknown>,
  text: string,
): boolean {
  if (msg.isError === true || msg.is_error === true || msg.error === true) {
    return true;
  }
  if (msg.isError === false || msg.is_error === false || msg.error === false) {
    return false;
  }
  return TOOL_ERROR_TEXT_PATTERN.test(text.trimStart());
}

export function extractSessionEntryEvents(rawJson: string): {
  role: "assistant" | "tool";
  kind: "assistant_msg" | "tool_call" | "tool_result";
  toolName: string | null;
  filePath: string | null;
  isError: boolean;
  content: string;
}[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const msg = parsed as Record<string, unknown>;
  const role = msg.role;
  const out: {
    role: "assistant" | "tool";
    kind: "assistant_msg" | "tool_call" | "tool_result";
    toolName: string | null;
    filePath: string | null;
    isError: boolean;
    content: string;
  }[] = [];

  if (role === "assistant" && Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const part of msg.content) {
      if (typeof part !== "object" || part === null) continue;
      const item = part as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        const trimmed = item.text.trim();
        if (trimmed) textParts.push(trimmed);
      } else if (item.type === "toolCall" && typeof item.name === "string") {
        const args =
          item.arguments !== undefined
            ? typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments)
            : "";
        out.push({
          role: "assistant",
          kind: "tool_call",
          toolName: item.name,
          filePath: extractToolFilePath(item.arguments),
          isError: false,
          content: `${item.name}(${args})`,
        });
      }
    }
    if (textParts.length > 0) {
      out.push({
        role: "assistant",
        kind: "assistant_msg",
        toolName: null,
        filePath: null,
        isError: false,
        content: textParts.join("\n"),
      });
    }
  } else if (role === "toolResult") {
    const toolName =
      typeof msg.toolName === "string" ? msg.toolName : "tool_result";
    const parts: string[] = [];
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part !== "object" || part === null) continue;
        const item = part as Record<string, unknown>;
        if (item.type === "text" && typeof item.text === "string") {
          const trimmed = item.text.trim();
          if (trimmed) parts.push(trimmed);
        }
      }
    }
    const text = parts.join("\n").trim();
    if (text) {
      out.push({
        role: "tool",
        kind: "tool_result",
        toolName,
        filePath: null,
        isError: detectToolResultError(msg, text),
        content: text,
      });
    }
  }
  return out;
}
