/** Decode Broker commit payloads. The native Fold owns accounting and sequence transitions. */
import type { TokenTotals } from "@yuki/runtimes";
import type {
  AgentMessage,
  AssistantMessage,
  JsonValue,
  TextContent,
  Usage,
} from "@yuki/client-contracts";
import { isList, isOneOf } from "@yuki/json";
import type { ChargedBaseline } from "../../usage/counters";
import type {
  BloodCommitBatch,
  BloodExtraUsage,
  BloodUsageDelta,
} from "../store";
import { isPlainRecord, readBool, readNum, readStr } from "./wire";

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (isList(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (isPlainRecord(value)) {
    return toJsonRecord(value);
  }
  return null;
}

function toJsonRecord(obj: Record<string, unknown>): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = toJsonValue(value);
    }
  }
  return out;
}

function parseUsage(raw: Record<string, unknown>): Usage {
  const input = readNum(raw, "input") ?? 0;
  const output = readNum(raw, "output") ?? 0;
  const cacheRead = readNum(raw, "cacheRead") ?? 0;
  const cacheWrite = readNum(raw, "cacheWrite") ?? 0;
  const totalTokens =
    readNum(raw, "totalTokens") ?? input + output + cacheRead + cacheWrite;
  const reasoning = readNum(raw, "reasoning");
  const cost = isPlainRecord(raw.cost) ? raw.cost : {};
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(reasoning === null ? {} : { reasoning }),
    cost: {
      input: readNum(cost, "input") ?? 0,
      output: readNum(cost, "output") ?? 0,
      cacheRead: readNum(cost, "cacheRead") ?? 0,
      cacheWrite: readNum(cost, "cacheWrite") ?? 0,
      total: readNum(cost, "total") ?? 0,
    },
  };
}

function parseTokenTotals(raw: unknown): TokenTotals | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const input = readNum(raw, "input");
  const output = readNum(raw, "output");
  if (input === null || output === null) {
    return null;
  }
  const cacheRead = readNum(raw, "cacheRead");
  const cacheWrite = readNum(raw, "cacheWrite");
  const reasoning = readNum(raw, "reasoning");
  return {
    input,
    output,
    ...(cacheRead === null ? {} : { cacheRead }),
    ...(cacheWrite === null ? {} : { cacheWrite }),
    ...(reasoning === null ? {} : { reasoning }),
  };
}

function parseChargedBaselineObj(raw: unknown): ChargedBaseline | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const root = parseTokenTotals(raw.root);
  const total = parseTokenTotals(raw.total);
  const children = new Map<string, TokenTotals>();
  if (isPlainRecord(raw.children)) {
    for (const [key, value] of Object.entries(raw.children)) {
      const totals = parseTokenTotals(value);
      if (totals !== null) {
        children.set(key, totals);
      }
    }
  }
  if (root === null && total === null && children.size === 0) {
    return null;
  }
  return {
    ...(root === null ? {} : { root }),
    ...(total === null ? {} : { total }),
    ...(children.size === 0 ? {} : { children: Object.fromEntries(children) }),
  };
}

function parseRunEnd(raw: unknown): BloodCommitBatch["end"] {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const { status } = raw;
  if (status === "failed") {
    return { status, error: readStr(raw, "error") ?? "turn failed" };
  }
  return status === "aborted" || status === "completed" ? { status } : null;
}

function textBlock(item: Record<string, unknown>): TextContent | null {
  return item.type === "text"
    ? { type: "text", text: readStr(item, "text") ?? "" }
    : null;
}

function assistantBlock(
  item: Record<string, unknown>,
): AssistantMessage["content"][number] | null {
  if (item.type === "thinking") {
    return {
      type: "thinking",
      thinking: readStr(item, "thinking") ?? "",
      ...(item.redacted === true ? { redacted: true } : {}),
    };
  }
  if (item.type === "toolCall") {
    return {
      type: "toolCall",
      id: readStr(item, "id") ?? "",
      name: readStr(item, "name") ?? "tool",
      arguments: isPlainRecord(item.arguments)
        ? toJsonRecord(item.arguments)
        : {},
    };
  }
  return textBlock(item);
}

function parseAgentMessage(raw: Record<string, unknown>): AgentMessage | null {
  const { role } = raw;
  const timestamp = readNum(raw, "timestamp") ?? Date.now();
  if (role === "user") {
    return { role, content: decodeEntries(raw.content, textBlock), timestamp };
  }
  if (role === "assistant") {
    const errorMessage = readStr(raw, "errorMessage");
    const { stopReason } = raw;
    return {
      role,
      content: decodeEntries(raw.content, assistantBlock),
      api: readStr(raw, "api") ?? "blood-acp",
      provider: readStr(raw, "provider") ?? "acp",
      model: readStr(raw, "model") ?? "default",
      usage: parseUsage(isPlainRecord(raw.usage) ? raw.usage : {}),
      stopReason: isOneOf(stopReason, ["length", "toolUse", "error", "aborted"])
        ? stopReason
        : "stop",
      ...(errorMessage === null ? {} : { errorMessage }),
      timestamp,
    };
  }
  if (role === "toolResult") {
    return {
      role,
      toolCallId: readStr(raw, "toolCallId") ?? "",
      toolName: readStr(raw, "toolName") ?? "tool",
      content: decodeEntries(raw.content, textBlock),
      isError: readBool(raw, "isError") === true,
      ...(isPlainRecord(raw.details)
        ? { details: toJsonRecord(raw.details) }
        : {}),
      timestamp,
    };
  }
  return null;
}

function parseUsageDelta(raw: Record<string, unknown>): BloodUsageDelta | null {
  const idempotencyKey = readStr(raw, "idempotencyKey");
  const turnId = readStr(raw, "turnId");
  const seq = readNum(raw, "seq");
  const index = readNum(raw, "index");
  const model = readStr(raw, "model");
  const { usage } = raw;
  const thread = readStr(raw, "thread");
  const at = readNum(raw, "at");
  if (
    idempotencyKey === null ||
    turnId === null ||
    seq === null ||
    index === null ||
    model === null ||
    !isPlainRecord(usage) ||
    thread === null ||
    at === null
  ) {
    return null;
  }
  return {
    idempotencyKey,
    turnId,
    seq,
    index,
    model,
    providerCost: readNum(raw, "providerCost"),
    usage: parseUsage(usage),
    cacheReported: readBool(raw, "cacheReported") === true,
    cacheWrite1h: readNum(raw, "cacheWrite1h"),
    aggregate: readBool(raw, "aggregate") === true,
    thread,
    parent: readStr(raw, "parent"),
    spanId: readStr(raw, "spanId"),
    at,
  };
}

function parseExtraUsage(raw: Record<string, unknown>): BloodExtraUsage | null {
  const model = readStr(raw, "model");
  const { usage } = raw;
  const at = readNum(raw, "at");
  const statusRaw = readStr(raw, "status");
  if (model === null || !isPlainRecord(usage) || at === null) {
    return null;
  }
  const status: BloodExtraUsage["status"] =
    statusRaw === "error" || statusRaw === "aborted" ? statusRaw : "ok";
  return {
    model,
    usage: parseUsage(usage),
    cacheReported: readBool(raw, "cacheReported") === true,
    cacheWrite1h: readNum(raw, "cacheWrite1h"),
    status,
    error: readStr(raw, "error"),
    at,
  };
}

function decodeEntries<T>(
  items: unknown,
  decode: (item: Record<string, unknown>) => T | null,
): T[] {
  const result: T[] = [];
  if (isList(items)) {
    for (const item of items) {
      const entry = isPlainRecord(item) ? decode(item) : null;
      if (entry !== null) {
        result.push(entry);
      }
    }
  }
  return result;
}

/** Validates and parses a Contract A.5 `session.commitBatch` notification payload. */
export function parseBloodCommitBatch(
  raw: Record<string, unknown>,
): BloodCommitBatch | null {
  const connGen = readNum(raw, "connGen");
  const sessionId = readStr(raw, "sessionId");
  const nativeId = readStr(raw, "nativeId");
  const turnId = readStr(raw, "turnId");
  const batchSeq = readNum(raw, "batchSeq");
  const fromRemoteSeq = readNum(raw, "fromRemoteSeq");
  const toRemoteSeq = readNum(raw, "toRemoteSeq");
  const final = readBool(raw, "final");
  if (
    connGen === null ||
    sessionId === null ||
    nativeId === null ||
    turnId === null ||
    batchSeq === null ||
    fromRemoteSeq === null ||
    toRemoteSeq === null ||
    final === null
  ) {
    return null;
  }
  return {
    connGen,
    sessionId,
    nativeId,
    turnId,
    batchSeq,
    fromRemoteSeq,
    toRemoteSeq,
    commitCursorSeq: readNum(raw, "commitCursorSeq"),
    rows: decodeEntries(raw.rows, parseAgentMessage),
    usageDeltas: decodeEntries(raw.usageDeltas, parseUsageDelta),
    extraUsage: decodeEntries(raw.extraUsage, parseExtraUsage),
    chargedBaseline: parseChargedBaselineObj(raw.chargedBaseline),
    final,
    end: parseRunEnd(raw.end),
  };
}
