import type { RawEvent } from "./runtime-contracts";

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** Only native metadata for the root session. Codex can broadcast other threads' names. */
export function sessionTitle(
  runtime: string,
  sessionId: string,
  record: RawEvent,
): string | undefined {
  if (
    record.kind !== "frame" ||
    record.agentPath.length ||
    record.sessionId !== sessionId
  ) {
    return;
  }
  const { type, native } = record.body;
  const data = object(native);
  if (!data) {
    return;
  }
  let title: unknown;
  if (runtime === "claude" && data.subtype === "session_title_changed") {
    if (data.session_id !== undefined && data.session_id !== sessionId) {
      return;
    }
    title = data.title;
  } else if (runtime === "codex" && type === "thread/name/updated") {
    if (data.threadId !== sessionId) {
      return;
    }
    title = data.threadName;
  } else if (
    runtime === "codex" &&
    (type === "thread/resume" ||
      type === "thread/start" ||
      type === "thread/started")
  ) {
    const thread = object(data.thread);
    if (thread?.id !== sessionId) {
      return;
    }
    title = thread.name;
  } else if (
    runtime !== "claude" &&
    runtime !== "codex" &&
    type === "session_info_update" &&
    data.sessionId === sessionId
  ) {
    const update = object(data.update);
    if (update?.sessionUpdate !== "session_info_update") {
      return;
    }
    title = update.title;
  }
  return typeof title === "string" ? title : undefined;
}
