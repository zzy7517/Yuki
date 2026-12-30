import { isRecord, isList } from "@yuki/json";
import type { TaskEventBody } from "@yuki/runtimes/contracts";
import type { RawEvent, RuntimeEventBody } from "./runtime-contracts";

function parseJsonObject(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (raw === undefined || raw.trim() === "") {
    return null;
  }
  try {
    return object(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

export interface AntigravityPendingInvoke {
  readonly prompt?: string;
  readonly typeName?: string;
  readonly childSessionId?: string;
}

export interface AntigravityPendingManage {
  readonly action?: string;
  readonly conversationIds?: readonly string[];
}

export function parseAntigravityInvokeInput(
  raw: string | undefined | Record<string, unknown>,
): AntigravityPendingInvoke | undefined {
  const obj = typeof raw === "object" ? raw : parseJsonObject(raw);
  if (obj === null) {
    return undefined;
  }
  const prompt = trimmedString(obj.Prompt) ?? trimmedString(obj.prompt);
  const typeName =
    trimmedString(obj.TypeName) ??
    trimmedString(obj.typeName) ??
    trimmedString(obj.type);
  if (prompt === undefined && typeName === undefined) {
    return undefined;
  }
  return {
    ...(prompt === undefined ? {} : { prompt }),
    ...(typeName === undefined ? {} : { typeName }),
  };
}

export function childIdOf(
  record: Record<string, unknown> | null,
): string | undefined {
  if (record === null) {
    return undefined;
  }
  return (
    trimmedString(record.conversationId) ??
    trimmedString(record.conversation_id) ??
    trimmedString(record.childSessionId) ??
    trimmedString(record.child_session_id)
  );
}

export function extractAntigravityChildId(
  content:
    | readonly { readonly type: string; readonly text?: string }[]
    | undefined,
): string | undefined {
  for (const part of content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") {
      continue;
    }
    const match =
      /"(?:conversationId|conversation_id|childSessionId|child_session_id)"\s*:\s*"([^"\s]+)"/u.exec(
        part.text,
      );
    const id = trimmedString(match?.[1]);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

export function parseAntigravityManageInput(
  raw: string | undefined | Record<string, unknown>,
): AntigravityPendingManage | undefined {
  const obj = typeof raw === "object" ? raw : parseJsonObject(raw);
  if (obj === null) {
    return undefined;
  }
  const action = (
    trimmedString(obj.Action) ?? trimmedString(obj.action)
  )?.toLowerCase();
  const rawIds = obj.ConversationIds ?? obj.conversationIds;
  const conversationIds = isList(rawIds)
    ? [
        ...new Set(
          rawIds.flatMap((item) => {
            const id = trimmedString(item);
            return id === undefined ? [] : [id];
          }),
        ),
      ]
    : undefined;
  if (action === undefined && conversationIds === undefined) {
    return undefined;
  }
  return {
    ...(action === undefined ? {} : { action }),
    ...(conversationIds === undefined ? {} : { conversationIds }),
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

const META = "_meta";

function toolUpdate(value: unknown): Record<string, unknown> | null {
  const update = object(value);
  return update?.sessionUpdate === "tool_call" ||
    update?.sessionUpdate === "tool_call_update"
    ? update
    : null;
}

function outputId(value: unknown): string | undefined {
  for (const part of isList(value) ? value : [value]) {
    const content = object(object(part)?.content) ?? object(part);
    const text =
      trimmedString(part) ??
      trimmedString(content?.text) ??
      trimmedString(content?.output);
    if (text !== undefined) {
      const id = extractAntigravityChildId([{ type: "text", text }]);
      if (id !== undefined) {
        return id;
      }
    }
  }
  return undefined;
}

export function antigravityTaskViews(value: unknown): TaskEventBody[] {
  const update = toolUpdate(value);
  if (update?.status !== "completed") {
    return [];
  }
  const meta = object(update[META]);
  const output = object(update.rawOutput);
  if (output?.isError === true) {
    return [];
  }
  const name =
    trimmedString(update.name) ??
    trimmedString(update.toolName) ??
    trimmedString(meta?.tool_name);
  const input = object(update.rawInput) ?? object(update.args) ?? {};
  if (name === "manage_subagents") {
    const manage = parseAntigravityManageInput(input);
    return manage?.action === "kill"
      ? (manage.conversationIds ?? []).map((taskId) => ({
          kind: "task_ended",
          taskId,
          status: "stopped",
        }))
      : [];
  }
  const toolCallId = trimmedString(update.toolCallId);
  if (name !== "invoke_subagent" || toolCallId === undefined) {
    return [];
  }
  const childSessionId =
    childIdOf(meta) ??
    childIdOf(output) ??
    outputId(update.rawOutput) ??
    outputId(update.content);
  const info = parseAntigravityInvokeInput(input);
  const nativeType = info?.typeName;
  const description =
    trimmedString(input.Role) ??
    trimmedString(input.role) ??
    info?.prompt?.split(/\r?\n/u, 1)[0]?.trim() ??
    nativeType;
  const model = trimmedString(input.Model) ?? trimmedString(input.model);
  return [
    {
      kind: "task_started",
      taskId: childSessionId ?? toolCallId,
      taskType: "agent",
      toolCallId,
      background: true,
      ...(nativeType !== undefined && { nativeType }),
      ...(description !== undefined && { description }),
      ...(model !== undefined &&
        model.toLowerCase() !== "inherit" && { model }),
      ...(childSessionId !== undefined && { childSessionId }),
    },
  ];
}

export function vibeTaskViews(value: unknown): TaskEventBody[] {
  const update = toolUpdate(value);
  const meta = object(update?.[META]);
  const tool = trimmedString(meta?.tool_name);
  const taskId = trimmedString(update?.toolCallId);
  if (
    !update ||
    taskId === undefined ||
    meta?.effect_kind !== "subagent" ||
    (tool !== "agents.spawn" && tool !== "subagent.spawn")
  ) {
    return [];
  }
  if (update.status === "failed" || update.status === "cancelled") {
    return [
      {
        kind: "task_ended",
        taskId,
        status: update.status === "failed" ? "failed" : "stopped",
      },
    ];
  }
  const childSessionId = trimmedString(meta.child_session_id);
  const description = trimmedString(meta.task);
  const nativeType = trimmedString(meta.agent);
  return [
    {
      kind: "task_started",
      taskId,
      taskType: "agent",
      toolCallId: taskId,
      background: true,
      ...(nativeType !== undefined && { nativeType }),
      ...(description !== undefined && { description }),
      ...(childSessionId !== undefined && { childSessionId }),
    },
  ];
}

// Some daemons retain the ACP update without projecting the corresponding task.
export function mirrorFrameEvents(
  record: Extract<RawEvent, { kind: "frame" }>,
  runtime: string | undefined,
): readonly RuntimeEventBody[] {
  const { events, native, type } = record.body;
  if (
    (runtime !== "vibe" && runtime !== "antigravity") ||
    record.agentPath.length > 0 ||
    (type !== "tool_call" && type !== "tool_call_update") ||
    record.body.elided
  ) {
    return events;
  }
  const frame = object(native);
  const update = object(frame?.update);
  if (
    frame?.sessionId !== record.sessionId ||
    update?.sessionUpdate !== type ||
    events.some(
      (event) =>
        event.kind === "task_started" ||
        event.kind === "task_ended" ||
        event.kind === "task_updated",
    )
  ) {
    return events;
  }
  const tasks =
    runtime === "vibe" ? vibeTaskViews(update) : antigravityTaskViews(update);
  return tasks.length > 0 ? [...events, ...tasks] : events;
}
