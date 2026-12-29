/**
 * Blood Session Engine consumer (Contract A.2 / A.5):
 * Connects Host `SessionStore` and read-only `SessionViews` directly to a `session.engineV1` +
 * `session.commitBatchV1` Blood Broker without instantiating a second writable TS `Fold` or
 * turn state machine.
 */
import { randomUUID } from "node:crypto";
import type {
  AgentMessage,
  AssistantMessage,
  ChatAsk,
  NativeChildStep,
  NativeChildTruncationReason,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@yuki/client-contracts";
import type {
  AnswerQuestionOutcome,
  CommandEntry,
  InputImage,
  TokenTotals,
  UserQuestionAnswer,
} from "@botiverse/oar";
import type { ChargedBaseline } from "../usage/counters";
import {
  ErrorCode,
  type ControlCommand,
  type RemoteProfileRef,
} from "@yuki/remote-protocol";
import { RemoteRefusal, type RemoteProgram } from "../ssh/remote";
import {
  executeGoalCommand,
  parseBloodCommands,
  parseGoalObjective,
} from "./commands";
import {
  Unavailable as UnavailableError,
  type HeldLanding,
  type HeldTurn,
  type RunOutcome,
  type SteerAttempt,
} from "./live";
import type { PersistedNativeChild } from "./native-children";
import type {
  BloodCommitAck,
  BloodCommitBatch,
  BloodExtraUsage,
  BloodUsageDelta,
  SessionRecord,
  SessionStore,
} from "./store";

type RunEnd = NonNullable<BloodCommitBatch["end"]>;
type ContextSaved = NonNullable<SessionRecord["context"]>;

export const BLOOD_ENGINE_CAPABILITY = "session.engineV1";
const ACP_CONTROL_TIMEOUT_MS = 15_000;
const BLOOD_DRIVER_CONFIG = "session.driverConfigV1";
export const BLOOD_COMMIT_BATCH_CAPABILITY = "session.commitBatchV1";

export interface BloodApprovalRequest {
  readonly connGen: number;
  readonly sessionId: string;
  readonly nativeId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly kind: string;
  readonly callId: string;
  readonly title: string;
  readonly form?: ChatAsk | undefined;
}

export interface BloodSessionStartOptions {
  readonly driverProtocol?: "acp" | "oar" | undefined;
  readonly acpCommand?: string | undefined;
  readonly acpArgs?: readonly string[] | undefined;
  readonly oarCommand?: string | undefined;
  readonly oarArgs?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly modelOverride?: string | null;
  readonly effort?: string | undefined;
  readonly resumeNativeId?: string | undefined;
  readonly restricted?: boolean | undefined;
  readonly profile?: RemoteProfileRef | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodSessionStartResult {
  readonly nativeId: string;
  readonly lastSeq: number;
  readonly driverKind: string;
  readonly childPid: number | null;
  readonly oarAdapterPid: number | null;
}

export interface BloodTurnResult {
  readonly detached?: boolean;
  readonly turnId: string;
  readonly end: RunEnd;
  readonly committedRemoteSeq: number | null;
  readonly committedEntrySeq: number;
}

export interface BloodPromptOptions {
  readonly turnId?: string | undefined;
  readonly goalAction?: string | undefined;
  readonly taskRunId?: string | null | undefined;
  readonly onApproval?:
    | ((req: BloodApprovalRequest) => void | Promise<void>)
    | undefined;
}

export interface BloodGoalState {
  readonly objective: string;
  readonly status?: string | undefined;
  readonly tokenBudget?: number | undefined;
}

export interface BloodSessionCapabilities {
  readonly features?: Readonly<Record<string, unknown>>;
  readonly steer: boolean;
  readonly queue: boolean;
  readonly withdraw: boolean;
  readonly stopTask: boolean;
  readonly compact: boolean;
  readonly goal: boolean;
  readonly resume: boolean;
}

export type BloodRecoveryPlan =
  | {
      readonly kind: "reattach_live";
      readonly fromSeq: number;
      readonly replayEvents: number;
      readonly respawn: boolean;
      readonly canRecoverLog: true;
      readonly canResumeRun: true;
    }
  | {
      readonly kind: "resync_after_gap";
      readonly afterSeq: number;
      readonly earliestSeq: number;
      readonly lastSeq: number;
      readonly canRecoverLog: true;
      readonly canResumeRun: false;
    }
  | {
      readonly kind: "resume_run";
      readonly nativeId: string;
      readonly canRecoverLog: true;
      readonly canResumeRun: true;
    }
  | {
      readonly kind: "log_recovered_interrupted";
      readonly canRecoverLog: true;
      readonly canResumeRun: false;
      readonly reason: string;
    };

export interface BloodHostProjections {
  readonly onNativeChildren?:
    | ((sessionId: string, children: readonly PersistedNativeChild[]) => void)
    | undefined;
  readonly onContext?:
    | ((sessionId: string, saved: ContextSaved) => void)
    | undefined;
  readonly onTitle?: ((sessionId: string, title: string) => void) | undefined;
}

interface TaskBridge {
  readonly endpoint: string;
  close(): Promise<void>;
}

export interface BloodSessionClientDeps {
  readonly acquireTaskBridge?: (
    record: SessionRecord,
    restricted: boolean,
  ) => Promise<TaskBridge | undefined>;
  readonly records: SessionStore;
  readonly onCommitted?:
    | ((sessionId: string, batch: BloodCommitBatch) => void)
    | undefined;
  readonly onStateChange?: ((sessionId: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNum(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function readStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" ? val : null;
}

function readBool(obj: Record<string, unknown>, key: string): boolean | null {
  const val = obj[key];
  return typeof val === "boolean" ? val : null;
}

type JsonVal = ToolCall["arguments"][string];

function toJsonValue(value: unknown): JsonVal {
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
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (isPlainRecord(value)) {
    return toJsonRecord(value);
  }
  return null;
}

function toJsonRecord(obj: Record<string, unknown>): Record<string, JsonVal> {
  const out: Record<string, JsonVal> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = toJsonValue(value);
    }
  }
  return out;
}

function parseUsage(raw: unknown): Usage | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const input = readNum(raw, "input") ?? 0;
  const output = readNum(raw, "output") ?? 0;
  const cacheRead = readNum(raw, "cacheRead") ?? 0;
  const cacheWrite = readNum(raw, "cacheWrite") ?? 0;
  const totalTokens =
    readNum(raw, "totalTokens") ?? input + output + cacheRead + cacheWrite;
  const reasoning = readNum(raw, "reasoning");
  const costRaw = isPlainRecord(raw.cost) ? raw.cost : null;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(reasoning === null ? {} : { reasoning }),
    cost: {
      input: costRaw === null ? 0 : (readNum(costRaw, "input") ?? 0),
      output: costRaw === null ? 0 : (readNum(costRaw, "output") ?? 0),
      cacheRead: costRaw === null ? 0 : (readNum(costRaw, "cacheRead") ?? 0),
      cacheWrite: costRaw === null ? 0 : (readNum(costRaw, "cacheWrite") ?? 0),
      total: costRaw === null ? 0 : (readNum(costRaw, "total") ?? 0),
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
  let children: Record<string, TokenTotals> | undefined = undefined;
  if (isPlainRecord(raw.children)) {
    const parsed: Record<string, TokenTotals> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.children)) {
      const t = parseTokenTotals(v);
      if (t !== null) {
        parsed[k] = t;
        count += 1;
      }
    }
    if (count > 0) {
      children = parsed;
    }
  }
  if (root === null && total === null && children === undefined) {
    return null;
  }
  return {
    ...(root === null ? {} : { root }),
    ...(total === null ? {} : { total }),
    ...(children === undefined ? {} : { children }),
  };
}

function parseRunEnd(raw: unknown): RunEnd | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const status = readStr(raw, "status");
  if (status === "completed") {
    return { status: "completed" };
  }
  if (status === "aborted") {
    return { status: "aborted" };
  }
  if (status === "failed") {
    return {
      status: "failed",
      error: readStr(raw, "error") ?? "turn failed",
    };
  }
  return null;
}

function parseAssistantContent(
  raw: unknown,
): (TextContent | ThinkingContent | ToolCall)[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: (TextContent | ThinkingContent | ToolCall)[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const kind = readStr(item, "type");
    if (kind === "text") {
      out.push({ type: "text", text: readStr(item, "text") ?? "" });
    } else if (kind === "thinking") {
      const redacted = readBool(item, "redacted") === true;
      out.push({
        type: "thinking",
        thinking: readStr(item, "thinking") ?? "",
        ...(redacted ? { redacted: true } : {}),
      });
    } else if (kind === "toolCall") {
      const args = isPlainRecord(item.arguments)
        ? toJsonRecord(item.arguments)
        : {};
      out.push({
        type: "toolCall",
        id: readStr(item, "id") ?? "",
        name: readStr(item, "name") ?? "tool",
        arguments: args,
      });
    }
  }
  return out;
}

function parseTextBlocks(raw: unknown): TextContent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: TextContent[] = [];
  for (const item of raw) {
    if (isPlainRecord(item) && readStr(item, "type") === "text") {
      out.push({ type: "text", text: readStr(item, "text") ?? "" });
    }
  }
  return out;
}

function parseStopReason(raw: string | null): AssistantMessage["stopReason"] {
  if (
    raw === "stop" ||
    raw === "length" ||
    raw === "toolUse" ||
    raw === "error" ||
    raw === "aborted"
  ) {
    return raw;
  }
  return "stop";
}

function parseAgentMessage(raw: unknown): AgentMessage | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const role = readStr(raw, "role");
  const timestamp = readNum(raw, "timestamp") ?? Date.now();
  if (role === "user") {
    const msg: UserMessage = {
      role: "user",
      content: parseTextBlocks(raw.content),
      timestamp,
    };
    return msg;
  }
  if (role === "assistant") {
    const usage = parseUsage(raw.usage) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const errorMessage = readStr(raw, "errorMessage");
    const msg: AssistantMessage = {
      role: "assistant",
      content: parseAssistantContent(raw.content),
      api: readStr(raw, "api") ?? "blood-acp",
      provider: readStr(raw, "provider") ?? "acp",
      model: readStr(raw, "model") ?? "default",
      usage,
      stopReason: parseStopReason(readStr(raw, "stopReason")),
      ...(errorMessage === null ? {} : { errorMessage }),
      timestamp,
    };
    return msg;
  }
  if (role === "toolResult") {
    const details = isPlainRecord(raw.details)
      ? toJsonRecord(raw.details)
      : undefined;
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: readStr(raw, "toolCallId") ?? "",
      toolName: readStr(raw, "toolName") ?? "tool",
      content: parseTextBlocks(raw.content),
      isError: readBool(raw, "isError") === true,
      ...(details === undefined ? {} : { details }),
      timestamp,
    };
    return msg;
  }
  return null;
}

function parseUsageDelta(raw: unknown): BloodUsageDelta | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const idempotencyKey = readStr(raw, "idempotencyKey");
  const turnId = readStr(raw, "turnId");
  const seq = readNum(raw, "seq");
  const index = readNum(raw, "index");
  const model = readStr(raw, "model");
  const usage = parseUsage(raw.usage);
  const thread = readStr(raw, "thread");
  const at = readNum(raw, "at");
  if (
    idempotencyKey === null ||
    turnId === null ||
    seq === null ||
    index === null ||
    model === null ||
    usage === null ||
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
    usage,
    cacheReported: readBool(raw, "cacheReported") === true,
    cacheWrite1h: readNum(raw, "cacheWrite1h"),
    aggregate: readBool(raw, "aggregate") === true,
    thread,
    parent: readStr(raw, "parent"),
    spanId: readStr(raw, "spanId"),
    at,
  };
}

function parseExtraUsage(raw: unknown): BloodExtraUsage | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const model = readStr(raw, "model");
  const usage = parseUsage(raw.usage);
  const at = readNum(raw, "at");
  const statusRaw = readStr(raw, "status");
  if (model === null || usage === null || at === null) {
    return null;
  }
  const status: BloodExtraUsage["status"] =
    statusRaw === "error" || statusRaw === "aborted" ? statusRaw : "ok";
  return {
    model,
    usage,
    cacheReported: readBool(raw, "cacheReported") === true,
    cacheWrite1h: readNum(raw, "cacheWrite1h"),
    status,
    error: readStr(raw, "error"),
    at,
  };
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
  const rows: AgentMessage[] = [];
  if (Array.isArray(raw.rows)) {
    for (const item of raw.rows) {
      const msg = parseAgentMessage(item);
      if (msg !== null) {
        rows.push(msg);
      }
    }
  }
  const usageDeltas: BloodUsageDelta[] = [];
  if (Array.isArray(raw.usageDeltas)) {
    for (const item of raw.usageDeltas) {
      const delta = parseUsageDelta(item);
      if (delta !== null) {
        usageDeltas.push(delta);
      }
    }
  }
  const extraUsage: BloodExtraUsage[] = [];
  if (Array.isArray(raw.extraUsage)) {
    for (const item of raw.extraUsage) {
      const eu = parseExtraUsage(item);
      if (eu !== null) {
        extraUsage.push(eu);
      }
    }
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
    rows,
    usageDeltas,
    extraUsage,
    chargedBaseline: parseChargedBaselineObj(raw.chargedBaseline),
    final,
    end: parseRunEnd(raw.end),
  };
}

function parseBloodApprovalRequest(
  raw: Record<string, unknown>,
): BloodApprovalRequest | null {
  const connGen = readNum(raw, "connGen");
  const sessionId = readStr(raw, "sessionId");
  const nativeId = readStr(raw, "nativeId");
  const turnId = readStr(raw, "turnId");
  const requestId = readStr(raw, "requestId");
  if (
    connGen === null ||
    sessionId === null ||
    nativeId === null ||
    turnId === null ||
    requestId === null
  ) {
    return null;
  }
  return {
    connGen,
    sessionId,
    nativeId,
    turnId,
    requestId,
    kind: readStr(raw, "kind") ?? "approval",
    form: inputForm(requestId, raw.form),
    callId: readStr(raw, "callId") ?? "",
    title: readStr(raw, "title") ?? "approval",
  };
}

function ackToParams(ack: BloodCommitAck): Record<string, unknown> {
  return {
    connGen: ack.connGen,
    sessionId: ack.sessionId,
    nativeId: ack.nativeId,
    turnId: ack.turnId,
    batchSeq: ack.batchSeq,
    ok: ack.ok,
    committedRemoteSeq: ack.committedRemoteSeq,
    committedEntrySeq: ack.committedEntrySeq,
    error: ack.error,
  };
}

function helloConnGenOf(program: RemoteProgram): number {
  const raw: unknown = Reflect.get(program.hello, "connGen");
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : 0;
}

/** True iff the connected broker advertises `session.engineV1` and `session.commitBatchV1`. */
export function supportsBloodSessionEngine(
  program: RemoteProgram | null | undefined,
): boolean {
  if (program === null || program === undefined) {
    return false;
  }
  const caps = program.hello.capabilities;
  return (
    caps.includes(BLOOD_ENGINE_CAPABILITY) &&
    caps.includes(BLOOD_COMMIT_BATCH_CAPABILITY)
  );
}

function parseBloodCapabilities(raw: unknown): BloodSessionCapabilities {
  if (!isPlainRecord(raw)) {
    return {
      steer: false,
      queue: true,
      withdraw: true,
      stopTask: false,
      compact: false,
      goal: false,
      resume: false,
    };
  }
  return {
    ...(isPlainRecord(raw.features) ? { features: raw.features } : {}),
    steer: readBool(raw, "steer") === true,
    queue: readBool(raw, "queue") !== false,
    withdraw: readBool(raw, "withdraw") !== false,
    stopTask: readBool(raw, "stopTask") === true,
    compact: readBool(raw, "compact") === true,
    goal: readBool(raw, "goal") === true,
    resume: readBool(raw, "resume") === true,
  };
}

function parseBloodGoal(raw: unknown): BloodGoalState | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const objective = readStr(raw, "objective");
  if (objective === null || objective.trim() === "") {
    return null;
  }
  const status = readStr(raw, "status");
  const tokenBudget = readNum(raw, "tokenBudget");
  return {
    objective,
    ...(status === null ? {} : { status }),
    ...(tokenBudget === null ? {} : { tokenBudget }),
  };
}

function parseBloodContextSaved(raw: unknown): ContextSaved | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const model = readStr(raw, "model");
  const observedAt = readNum(raw, "observedAt");
  if (model === null || observedAt === null) {
    return null;
  }
  const reasonRaw = readStr(raw, "reason");
  const reason: ContextSaved["reason"] =
    reasonRaw === "missing" ||
    reasonRaw === "compacted" ||
    reasonRaw === "model" ||
    reasonRaw === "inconsistent" ||
    reasonRaw === "unverified"
      ? reasonRaw
      : null;
  return {
    model,
    used: readNum(raw, "used"),
    window: readNum(raw, "window"),
    observedAt,
    compactedAt: readNum(raw, "compactedAt"),
    reason,
  };
}

function childStatus(
  raw: unknown,
): "completed" | "failed" | "stopped" | "running" | null {
  return raw === "completed" ||
    raw === "failed" ||
    raw === "stopped" ||
    raw === "running"
    ? raw
    : null;
}

function parseBloodChildStep(raw: unknown): NativeChildStep | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const seq = readNum(raw, "seq");
  const round = readNum(raw, "round");
  const at = readNum(raw, "at");
  const kind = readStr(raw, "kind");
  if (seq === null || round === null || at === null || kind === null) {
    return null;
  }
  if (kind === "text") {
    const text = readStr(raw, "text");
    if (text === null) {
      return null;
    }
    const truncated = readBool(raw, "truncated") === true;
    return {
      seq,
      round,
      at,
      kind: "text",
      text,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  if (kind === "status") {
    const status = childStatus(raw.status);
    if (status === null) {
      return null;
    }
    const summary = readStr(raw, "summary");
    const model = readStr(raw, "model");
    return {
      seq,
      round,
      at,
      kind: "status",
      status,
      ...(summary === null ? {} : { summary }),
      ...(model === null ? {} : { model }),
    };
  }
  if (kind === "tool") {
    const status = childStatus(raw.status);
    const callId = readStr(raw, "callId");
    const name = readStr(raw, "name");
    if (
      status === null ||
      status === "stopped" ||
      callId === null ||
      name === null
    ) {
      return null;
    }
    const input = raw.input;
    const output = readStr(raw, "output");
    const outputTruncated = readBool(raw, "outputTruncated") === true;
    const exitCode = readNum(raw, "exitCode");
    return {
      seq,
      round,
      at,
      kind: "tool",
      callId,
      name,
      ...(input === undefined ? {} : { input }),
      status,
      ...(output === null ? {} : { output }),
      ...(outputTruncated ? { outputTruncated: true } : {}),
      ...(exitCode === null ? {} : { exitCode }),
    };
  }
  return null;
}

function parseBloodNativeChildren(raw: unknown): PersistedNativeChild[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: PersistedNativeChild[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      return null;
    }
    const childKey = readStr(item, "childKey");
    const name = readStr(item, "name");
    const status = childStatus(item.status);
    if (
      childKey === null ||
      name === null ||
      status === null ||
      !Array.isArray(item.truncationReasons) ||
      !Array.isArray(item.steps) ||
      readNum(item, "stepCount") !== item.steps.length
    ) {
      return null;
    }
    const reasons: NativeChildTruncationReason[] = [];
    const rawReasons: unknown[] = item.truncationReasons;
    for (const r of rawReasons) {
      if (
        r !== "prefix_evicted" &&
        r !== "session_gap" &&
        r !== "step_limit" &&
        r !== "size_limit"
      ) {
        return null;
      }
      reasons.push(r);
    }
    const steps: NativeChildStep[] = [];
    for (const s of item.steps) {
      const parsed = parseBloodChildStep(s);
      if (parsed === null) {
        return null;
      }
      steps.push(parsed);
    }
    const model = readStr(item, "model");
    const runtime = readStr(item, "runtime");
    const summary = readStr(item, "summary");
    const output = readStr(item, "output");
    const background = readBool(item, "background");
    out.push({
      childKey,
      parentKey: readStr(item, "parentKey"),
      depth: readNum(item, "depth") ?? 0,
      name,
      status,
      ...(background === null ? {} : { background }),
      ...(model === null ? {} : { model }),
      ...(runtime === null ? {} : { runtime }),
      capability:
        readStr(item, "capability") === "summary_only"
          ? "summary_only"
          : "live_stream",
      noTerminalEvent: readBool(item, "noTerminalEvent") === true,
      ...(summary === null ? {} : { summary }),
      ...(output === null ? {} : { output }),
      rounds: readNum(item, "rounds") ?? 1,
      stepCount: steps.length,
      seq: readNum(item, "seq") ?? 0,
      sourceSeq: readNum(item, "sourceSeq") ?? -1,
      truncated: readBool(item, "truncated") === true || reasons.length > 0,
      truncationReasons: reasons,
      steps,
      address: readStr(item, "address") ?? "",
      startedAt: readNum(item, "startedAt") ?? 0,
      updatedAt: readNum(item, "updatedAt") ?? 0,
    });
  }
  return out;
}

function parseBloodRecoveryPlan(raw: unknown): BloodRecoveryPlan {
  if (!isPlainRecord(raw)) {
    return {
      kind: "log_recovered_interrupted",
      canRecoverLog: true,
      canResumeRun: false,
      reason: "invalid recovery plan response from Blood broker",
    };
  }
  const kind = readStr(raw, "kind");
  if (kind === "reattach_live") {
    return {
      kind: "reattach_live",
      fromSeq: readNum(raw, "fromSeq") ?? -1,
      replayEvents: readNum(raw, "replayEvents") ?? 0,
      respawn: readBool(raw, "respawn") === true,
      canRecoverLog: true,
      canResumeRun: true,
    };
  }
  if (kind === "resync_after_gap") {
    return {
      kind: "resync_after_gap",
      afterSeq: readNum(raw, "afterSeq") ?? -1,
      earliestSeq: readNum(raw, "earliestSeq") ?? 0,
      lastSeq: readNum(raw, "lastSeq") ?? 0,
      canRecoverLog: true,
      canResumeRun: false,
    };
  }
  if (kind === "resume_run") {
    return {
      kind: "resume_run",
      nativeId: readStr(raw, "nativeId") ?? "",
      canRecoverLog: true,
      canResumeRun: true,
    };
  }
  return {
    kind: "log_recovered_interrupted",
    canRecoverLog: true,
    canResumeRun: false,
    reason: readStr(raw, "reason") ?? "session interrupted",
  };
}

interface TurnWaiter {
  readonly turnId: string | null;
  readonly resolve: (result: BloodTurnResult) => void;
  readonly reject: (error: Error) => void;
}

/** The driver supplies a normalized form. Each field keeps its own answer key. */
function inputForm(requestId: string, value: unknown): ChatAsk | undefined {
  if (!isPlainRecord(value) || !isPlainRecord(value.requestedSchema)) {
    return undefined;
  }
  const { properties: fields, required } = value.requestedSchema;
  if (!isPlainRecord(fields)) {
    return undefined;
  }
  const questions: ChatAsk["questions"] = [];
  for (const [id, field] of Object.entries(fields)) {
    if (!isPlainRecord(field)) {
      return undefined;
    }
    const multiSelect = field.type === "array";
    const choices =
      multiSelect && isPlainRecord(field.items)
        ? (field.items.anyOf ?? field.items.oneOf ?? field.items.enum)
        : (field.oneOf ?? field.enum);
    const options = [];
    if (Array.isArray(choices)) {
      for (const entry of choices) {
        if (typeof entry === "string") {
          options.push({ label: entry });
        } else if (isPlainRecord(entry) && typeof entry.const === "string") {
          const description = readStr(entry, "description");
          options.push({
            label: entry.const,
            ...(description === null ? {} : { description }),
          });
        }
      }
    }
    const optional = Array.isArray(required)
      ? !required.includes(id)
      : isPlainRecord(field.elicitation) &&
        typeof field.elicitation.noteFor === "string";
    questions.push({
      id,
      ...(optional ? { optional: true } : {}),
      header: readStr(field, "title") ?? id,
      question:
        readStr(field, "description") ?? readStr(value, "message") ?? id,
      multiSelect,
      options,
      allowOther: options.length === 0,
      secret:
        (isPlainRecord(field.elicitation) &&
          field.elicitation.secret === true) ||
        field.format === "password",
    });
  }
  return { requestId, questions };
}

function bloodApprovalToChatAsk(req: BloodApprovalRequest): ChatAsk {
  if (req.form !== undefined) {
    return req.form;
  }
  return {
    requestId: req.requestId,
    questions: [
      {
        id: "decision",
        header: req.kind,
        question: req.title,
        multiSelect: false,
        allowOther: false,
        secret: false,
        options: [
          { label: "allow_once", description: "Allow this tool call once" },
          { label: "reject_once", description: "Reject this tool call" },
        ],
      },
    ],
  };
}

function parseExplicitApprovalDecision(
  answer: UserQuestionAnswer,
): "allow_once" | "reject_once" | "cancel" | null {
  if (answer.kind === "declined") {
    return "reject_once";
  }
  const entry = answer.answers.decision;
  const candidate = entry?.selected?.[0] ?? entry?.text ?? "";
  if (
    candidate === "allow_once" ||
    candidate === "reject_once" ||
    candidate === "cancel"
  ) {
    return candidate;
  }
  return null;
}

async function callExtensionRpc(
  program: RemoteProgram,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
): Promise<unknown> {
  const fn: unknown = Reflect.get(program, "request");
  if (typeof fn !== "function") {
    throw new TypeError("RemoteProgram missing request method");
  }
  const result: unknown = await Promise.resolve(
    Reflect.apply(fn, program, [method, params, timeoutMs]),
  );
  return result;
}

interface HeldWaiter {
  readonly holdId: string;
  readonly sessionId: string;
  turnId: string | null;
  runFrom: number;
  readonly onStart?:
    | ((start: { runFrom: number; sessionId: string }) => void)
    | undefined;
  readonly onAsk?: ((ask: ChatAsk | null) => void) | undefined;
  offAsk?: (() => void) | undefined;
  readonly resolve: (outcome: RunOutcome) => void;
  readonly promise: Promise<RunOutcome>;
}

export interface BloodManagedSession {
  readonly sessionId: string;
  readonly nativeId: string;
  readonly agentId: string;
  readonly runtime: string;
  readonly purpose: SessionRecord["purpose"];
  readonly projectId: string | null;
  readonly conversationId: string | null;
  readonly taskId: string | null;
  readonly profileId: string | null;
  readonly model: string | null;
  readonly restricted: boolean;
}

/**
 * Host-side consumer for Blood `yuki-server broker` (`session.engineV1` + `session.commitBatchV1`).
 * Never runs TS `Fold` or turn-folding state machines; commits Blood `session.commitBatch`
 * envelopes atomically through `SessionStore.applyCommitBatch` and sends `session.commitAck`
 * ONLY after SQLite `COMMIT` succeeds.
 */
export class BloodSessionClient {
  readonly #records: SessionStore;
  readonly #onCommitted:
    | ((sessionId: string, batch: BloodCommitBatch) => void)
    | undefined;
  readonly #onStateChange: ((sessionId: string) => void) | undefined;
  readonly #warn: ((message: string) => void) | undefined;
  #projections: BloodHostProjections = {};
  #program: RemoteProgram | null = null;
  #connGen = 0;
  readonly #offs: (() => void)[] = [];
  readonly #running = new Map<string, string>();
  readonly #acquireTaskBridge: BloodSessionClientDeps["acquireTaskBridge"];
  readonly #closingBridges = new Set<Promise<void>>();
  readonly #managed = new Map<
    string,
    {
      nativeId: string;
      agentId: string;
      runtime: string;
      purpose: SessionRecord["purpose"];
      projectId: string | null;
      conversationId: string | null;
      taskId: string | null;
      profileId: string | null;
      model: string | null;
      modelOverride: string | null;
      bridge: TaskBridge | undefined;
      restricted: boolean;
      capabilities: BloodSessionCapabilities;
    }
  >();
  readonly #disposing = new Map<string, Promise<Record<string, unknown>>>();
  readonly #goals = new Map<string, BloodGoalState | null>();
  readonly #titles = new Map<string, string>();
  readonly #contexts = new Map<string, ContextSaved>();
  readonly #observedCommands = new Map<
    string,
    { readonly commands: readonly CommandEntry[]; readonly observedAt: string }
  >();
  readonly #commandCache = new Map<
    string,
    { readonly commands: readonly CommandEntry[]; readonly observedAt: string }
  >();
  readonly #heldWaiters = new Map<string, Map<string, HeldWaiter>>();
  readonly #starting = new Map<string, { stopped: boolean }>();
  readonly #failedSessions = new Map<
    string,
    {
      readonly nativeId: string;
      readonly turnId: string;
      readonly timer: NodeJS.Timeout;
      flush?: PromiseWithResolvers<void>;
    }
  >();
  readonly #nativeToHost = new Map<string, string>();
  readonly #turnTaskRuns = new Map<string, string | null>();
  readonly #reattachTaskRuns = new Map<string, string | null>();
  readonly #approvalHandlers = new Map<
    string,
    ((req: BloodApprovalRequest) => void | Promise<void>)[]
  >();
  readonly #pendingApprovals = new Map<
    string,
    Map<string, BloodApprovalRequest>
  >();
  readonly #waiters = new Map<string, TurnWaiter[]>();
  readonly #controls = new Set<{
    readonly sessionId: string;
    readonly turnId: string | undefined;
    readonly end: () => void;
  }>();
  readonly #commitLog: {
    readonly batch: BloodCommitBatch;
    readonly ack: BloodCommitAck;
  }[] = [];

  constructor(deps: BloodSessionClientDeps) {
    this.#acquireTaskBridge = deps.acquireTaskBridge;
    this.#records = deps.records;
    this.#onCommitted = deps.onCommitted;
    this.#onStateChange = deps.onStateChange;
    this.#warn = deps.warn;
  }

  get program(): RemoteProgram | null {
    return this.#program;
  }

  get connGen(): number {
    return this.#connGen;
  }

  get ready(): boolean {
    return this.#program !== null && supportsBloodSessionEngine(this.#program);
  }

  /** Read-only history of applied commit batches and their SQLite acks (for diagnostics). */
  get commits(): readonly {
    readonly batch: BloodCommitBatch;
    readonly ack: BloodCommitAck;
  }[] {
    return this.#commitLog;
  }

  /** Read-only projection of whether Blood reports a turn currently running for `sessionId`. */
  isRunning(sessionId: string): boolean {
    return this.#running.has(sessionId);
  }

  /** Whether `sessionId` is actively hosted on the Blood `session.engineV1` broker. */
  isManaged(sessionId: string): boolean {
    return this.#managed.has(sessionId);
  }

  /** Session IDs currently hosted on the Blood `session.engineV1` broker. */
  managedSessionIds(): readonly string[] {
    return [...this.#managed.keys()];
  }

  /** Snapshot of all currently managed Blood sessions and their scope metadata (cascade-safe). */
  managedSessions(): readonly BloodManagedSession[] {
    const out: BloodManagedSession[] = [];
    for (const [sessionId, entry] of this.#managed) {
      out.push({
        sessionId,
        nativeId: entry.nativeId,
        agentId: entry.agentId,
        runtime: entry.runtime,
        purpose: entry.purpose,
        projectId: entry.projectId,
        conversationId: entry.conversationId,
        taskId: entry.taskId,
        profileId: entry.profileId,
        model: entry.model,
        restricted: entry.restricted,
      });
    }
    return out;
  }

  /** Whether a managed Blood session was opened in restricted/Leader mode. */
  isRestricted(sessionId: string): boolean {
    return this.#managed.get(sessionId)?.restricted === true;
  }

  /** Read-only projection of negotiated Blood session capabilities. */
  capabilitiesOf(sessionId: string): BloodSessionCapabilities | undefined {
    return this.#managed.get(sessionId)?.capabilities;
  }

  /** Read-only projection of current Blood native goal. */
  goalOf(sessionId: string): BloodGoalState | null {
    return this.#goals.get(sessionId) ?? null;
  }

  /** Read-only projection of Blood-observed native session title. */
  titleOf(sessionId: string): string | undefined {
    return this.#titles.get(sessionId);
  }

  /** Read-only projection of Blood `SessionContextState` reading. */
  contextOf(sessionId: string): ContextSaved | undefined {
    return this.#contexts.get(sessionId);
  }

  /** Bind Host store/view projection callbacks for Blood native children, context, and titles. */
  bindHostProjections(projections: BloodHostProjections): void {
    this.#projections = projections;
  }

  /** Read-only projection of Blood-observed slash commands (authoritative live session or 128-entry LRU cache). */
  observedCommands(options: {
    readonly sessionId?: string | null | undefined;
    readonly machineId?: string | undefined;
    readonly runtime: string;
    readonly cwd: string;
  }):
    | {
        readonly commands: readonly CommandEntry[];
        readonly observedAt: string;
        readonly live: boolean;
      }
    | undefined {
    if (options.sessionId !== undefined && options.sessionId !== null) {
      const live = this.#observedCommands.get(options.sessionId);
      if (live !== undefined) {
        return {
          commands: live.commands,
          observedAt: live.observedAt,
          live: true,
        };
      }
    }
    const key = `${options.machineId ?? "local"}\u0000${options.runtime}\u0000${options.cwd}`;
    const cached = this.#commandCache.get(key);
    if (cached === undefined) {
      return undefined;
    }
    return {
      commands: cached.commands,
      observedAt: cached.observedAt,
      live: false,
    };
  }

  /** Whether `sessionId` is currently inside async `startSession`. */
  isStarting(sessionId: string): boolean {
    return this.#starting.has(sessionId);
  }

  /** Record a stop request arriving while `startSession` is still in flight. */
  markStopRequested(sessionId: string): void {
    const start = this.#starting.get(sessionId);
    if (start) {
      start.stopped = true;
    }
  }

  /** Read-only projection of currently pending interactive approvals for `sessionId`. */
  pendingApprovals(sessionId: string): readonly BloodApprovalRequest[] {
    const map = this.#pendingApprovals.get(sessionId);
    return map === undefined ? [] : [...map.values()];
  }

  /** Attach this consumer to a `session.engineV1` Blood Broker connection. */
  attachProgram(program: RemoteProgram): void {
    if (this.#program === program) {
      return;
    }
    this.detachProgram();
    if (!supportsBloodSessionEngine(program)) {
      return;
    }
    this.#program = program;
    this.#connGen = helloConnGenOf(program);
    this.#offs.push(
      program.on("session.commitBatch", (params) => {
        if (this.#program !== program) {
          return;
        }
        const batch = parseBloodCommitBatch(params);
        if (batch === null) {
          return;
        }
        // Strict Postmortem 083 connGen fencing: drop stale-generation batches immediately.
        if (this.#connGen > 0 && batch.connGen !== this.#connGen) {
          this.#warn?.(
            `[blood-engine] dropped stale commitBatch connGen=${String(batch.connGen)} live=${String(this.#connGen)}`,
          );
          return;
        }
        this.#nativeToHost.set(batch.nativeId, batch.sessionId);
        const turnKey = `${batch.sessionId}\u0000${batch.turnId}`;
        const taskRunId =
          this.#turnTaskRuns.get(turnKey) ??
          this.#reattachTaskRuns.get(batch.sessionId) ??
          null;
        const ack = this.#records.applyCommitBatch(batch, taskRunId);
        this.#commitLog.push({ batch, ack });
        // Send commitAck ONLY after SQLite COMMIT returned (or rolled back with ok: false).
        program.notify("session.commitAck", ackToParams(ack));
        if (ack.ok) {
          const live = this.#managed.get(batch.sessionId);
          const committedModel = this.#records.get(batch.sessionId)?.model;
          if (live !== undefined && committedModel !== undefined) {
            live.model = committedModel;
          }
        }
        if (!ack.ok) {
          const error = new Error(ack.error ?? "SQLite commit failed");
          this.#warn?.(
            `[blood-engine] SQLite commit failed for ${batch.sessionId}: ${error.message}`,
          );
          if (batch.final) {
            this.#retryFinal(batch, error);
          }
          return;
        }
        if (batch.final) {
          this.#endControls(batch.sessionId, batch.turnId);
          this.#finishRecovery(batch.sessionId);
          this.#turnTaskRuns.delete(turnKey);
          this.#running.delete(batch.sessionId);
          this.#pendingApprovals.delete(batch.sessionId);
        }
        this.#onCommitted?.(batch.sessionId, batch);
        this.#onStateChange?.(batch.sessionId);
        if (batch.final) {
          this.#resolveHeldWaiter(batch.sessionId, batch.turnId, {
            end: batch.end ?? { status: "completed" },
            rows: [],
          });
          this.#resolveTurnWaiters(batch.sessionId, {
            turnId: batch.turnId,
            end: batch.end ?? { status: "completed" },
            committedRemoteSeq: ack.committedRemoteSeq,
            committedEntrySeq: ack.committedEntrySeq,
          });
        }
      }),
      program.on("session.heldStarted", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        const holdId = readStr(params, "holdId");
        const turnId = readStr(params, "turnId");
        if (sessionId === null || holdId === null || turnId === null) {
          return;
        }
        this.#running.set(sessionId, turnId);
        const hold = this.#heldWaiters.get(sessionId)?.get(holdId);
        if (hold !== undefined) {
          hold.turnId = turnId;
          hold.runFrom = this.#records.get(sessionId)?.lastSeq ?? 0;
          if (hold.onAsk !== undefined && hold.offAsk === undefined) {
            const onAsk = hold.onAsk;
            hold.offAsk = this.onApproval(sessionId, (req) => {
              onAsk(bloodApprovalToChatAsk(req));
            });
          }
          hold.onStart?.({ runFrom: hold.runFrom, sessionId });
        }
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.commandsUpdated", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        const runtime = readStr(params, "runtime") ?? "";
        const cwd = readStr(params, "cwd") ?? "";
        const commands = parseBloodCommands(params.commands);
        if (sessionId === null || commands === undefined) {
          return;
        }
        const observedAt = new Date(
          readNum(params, "observedAt") ?? Date.now(),
        ).toISOString();
        this.#rememberCommands(
          sessionId,
          "local",
          runtime,
          cwd,
          commands,
          observedAt,
        );
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.titleUpdated", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        const title = readStr(params, "title");
        if (sessionId === null || title === null || title.trim() === "") {
          return;
        }
        this.#titles.set(sessionId, title.trim());
        this.#projections.onTitle?.(sessionId, title.trim());
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.contextUpdated", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        const saved = parseBloodContextSaved(params.context);
        if (sessionId === null || saved === null) {
          return;
        }
        this.#contexts.set(sessionId, saved);
        this.#projections.onContext?.(sessionId, saved);
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.nativeChildrenUpdated", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        if (sessionId === null) {
          return;
        }
        this.#projectNativeChildren(sessionId, params.children);
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.heldFailed", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        const holdId = readStr(params, "holdId");
        if (sessionId === null || holdId === null) {
          return;
        }
        const error = readStr(params, "error") ?? "failed to dispatch hold";
        this.#dropHeldWaiter(sessionId, holdId, {
          end: { status: "failed", error },
          rows: [],
        });
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.goalUpdated", (params) => {
        if (this.#program !== program) {
          return;
        }
        const connGen = readNum(params, "connGen");
        if (
          connGen !== null &&
          this.#connGen > 0 &&
          connGen !== this.#connGen
        ) {
          return;
        }
        const sessionId = readStr(params, "sessionId");
        if (sessionId === null) {
          return;
        }
        this.#goals.set(sessionId, parseBloodGoal(params.goal));
        this.#onStateChange?.(sessionId);
      }),
      program.on("session.approvalRequest", (params) => {
        if (this.#program !== program) {
          return;
        }
        const req = parseBloodApprovalRequest(params);
        if (req === null) {
          return;
        }
        if (this.#connGen > 0 && req.connGen !== this.#connGen) {
          return;
        }
        let map = this.#pendingApprovals.get(req.sessionId);
        if (map === undefined) {
          map = new Map();
          this.#pendingApprovals.set(req.sessionId, map);
        }
        map.set(req.requestId, req);
        this.#onStateChange?.(req.sessionId);
        const handlers = this.#approvalHandlers.get(req.sessionId);
        const handler = handlers?.at(-1);
        if (handler !== undefined) {
          void this.#invokeApprovalHandler(handler, req);
        }
      }),
      program.on("session.closed", (params) => {
        if (this.#program !== program) {
          return;
        }
        const nativeId = readStr(params, "sessionId");
        if (nativeId === null) {
          return;
        }
        const hostId = this.#nativeToHost.get(nativeId);
        if (hostId === undefined) {
          return;
        }
        const reason = readStr(params, "reason") ?? "closed";
        this.#endControls(hostId);
        this.#running.delete(hostId);
        this.#nativeToHost.delete(nativeId);
        void this.#releaseManaged(hostId);
        this.#finishRecovery(hostId, new Error(reason));
        this.#pendingApprovals.delete(hostId);
        this.#settleAllHeldWaiters(hostId, {
          end: { status: "failed", error: `session closed: ${reason}` },
          rows: [],
        });
        this.#onStateChange?.(hostId);
        this.#resolveTurnWaiters(hostId, {
          turnId: "",
          end: { status: "failed", error: `session closed: ${reason}` },
          committedRemoteSeq: this.#records.get(hostId)?.remoteSeq ?? null,
          committedEntrySeq: this.#records.get(hostId)?.lastSeq ?? 0,
        });
      }),
      program.onEnd(() => {
        if (this.#program === program) {
          this.detachProgram();
        }
      }),
    );
  }

  detachProgram(options?: { hostStopping: boolean }): void {
    for (const off of this.#offs.splice(0)) {
      off();
    }
    this.#program = null;
    this.#endControls();
    this.#connGen = 0;
    const disconnectError = new Error("Blood broker disconnected");
    for (const id of this.#managed.keys()) {
      void this.#releaseManaged(id);
    }
    this.#running.clear();
    this.#pendingApprovals.clear();
    this.#nativeToHost.clear();
    for (const [id, list] of this.#waiters) {
      const record =
        options?.hostStopping === true ? this.#records.get(id) : undefined;
      for (const waiter of list) {
        if (record?.purpose === "chat") {
          waiter.resolve({
            turnId: waiter.turnId ?? "",
            end: { status: "aborted" },
            detached: true,
            committedRemoteSeq: record.remoteSeq,
            committedEntrySeq: record.lastSeq,
          });
        } else {
          waiter.reject(disconnectError);
        }
      }
    }
    this.#waiters.clear();
    for (const [id, map] of this.#heldWaiters) {
      for (const hold of map.values()) {
        hold.offAsk?.();
        hold.onAsk?.(null);
        hold.resolve({
          end: { status: "aborted" },
          detached: options?.hostStopping === true,
          rows: [],
        });
      }
      this.#heldWaiters.delete(id);
    }
    for (const id of this.#failedSessions.keys()) {
      this.#finishRecovery(id, disconnectError);
    }
  }

  /** Register an interactive approval callback for a session (stacked so prompt-scoped handlers restore prior handlers). */
  onApproval(
    sessionId: string,
    handler: (req: BloodApprovalRequest) => void | Promise<void>,
  ): () => void {
    const stack = this.#approvalHandlers.get(sessionId) ?? [];
    stack.push(handler);
    this.#approvalHandlers.set(sessionId, stack);
    return () => {
      const current = this.#approvalHandlers.get(sessionId);
      if (current === undefined) {
        return;
      }
      const idx = current.lastIndexOf(handler);
      if (idx !== -1) {
        current.splice(idx, 1);
      }
      if (current.length === 0) {
        this.#approvalHandlers.delete(sessionId);
      }
    };
  }

  async #releaseManaged(id: string): Promise<void> {
    const session = this.#managed.get(id);
    this.#managed.delete(id);
    if (session?.bridge !== undefined) {
      const closing = session.bridge.close();
      this.#closingBridges.add(closing);
      try {
        await closing;
      } finally {
        this.#closingBridges.delete(closing);
      }
    }
  }

  async drainTaskBridges(): Promise<void> {
    await Promise.allSettled(this.#closingBridges);
  }

  /** The task may already have been deleted from SQLite. */
  async releaseTaskSession(id: string): Promise<void> {
    const live = this.#managed.get(id);
    if (live?.bridge === undefined) {
      return;
    }
    const { bridge } = live;
    live.bridge = undefined;
    try {
      if (
        (this.#records.get(id)?.nativeId ?? live.nativeId) === live.nativeId
      ) {
        await this.dispose({ id, nativeId: live.nativeId });
      }
    } finally {
      await bridge.close();
    }
  }

  #canReuse(record: SessionRecord, launch: BloodSessionStartOptions): boolean {
    const live = this.#managed.get(record.id);
    return (
      live !== undefined &&
      live.nativeId === record.nativeId &&
      // Production supplies the override snapshot, including null for a cleared
      // choice. A model reported by the runtime is not a configuration change.
      (launch.modelOverride !== undefined ||
        live.model === (launch.model ?? null)) &&
      live.modelOverride === (launch.modelOverride ?? null) &&
      (record.taskId === null ||
        launch.driverProtocol !== "oar" ||
        this.#acquireTaskBridge === undefined ||
        live.bridge !== undefined) &&
      live.profileId === (launch.profile?.id ?? null) &&
      live.restricted === (launch.restricted === true)
    );
  }

  async #disposeDeadBestEffort(
    sessionId: string,
    nativeId: string | null,
  ): Promise<void> {
    if (this.#program === null) {
      return;
    }
    try {
      await this.disposeById(sessionId, nativeId);
    } catch {
      // Best-effort release of dead session hostId reservation on broker.
    }
  }

  /** A native context belongs to the account and role which opened it. */
  async ensureSession(
    record: SessionRecord,
    launch: BloodSessionStartOptions,
  ): Promise<void> {
    const program = this.#requireProgram();
    let resumeNativeId: string | undefined = undefined;
    // A restarted Host may have no local handle while the old driver is still alive.
    if (
      !this.isManaged(record.id) &&
      record.nativeId !== null &&
      record.nativeId !== ""
    ) {
      let needsResumeCheck = false;
      try {
        const reattached = await this.reattach(record, { waitForFinal: true });
        if (reattached.attached.dead !== false) {
          if (reattached.finalResult !== null) {
            await reattached.finalResult;
          }
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
          needsResumeCheck = true;
        }
      } catch (error) {
        if (
          !(
            error instanceof RemoteRefusal &&
            error.remoteCode === ErrorCode.unknown_session
          ) ||
          this.#program !== program ||
          this.#records.get(record.id)?.nativeId !== record.nativeId
        ) {
          throw error;
        }
        if (isPlainRecord(error.data) && error.data.dead === true) {
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
        }
        needsResumeCheck = true;
      }
      if (needsResumeCheck) {
        const saved = this.#records.readPersistedContext(record.id).sources
          ?.launch;
        if (
          saved?.profileId === (launch.profile?.id ?? null) &&
          (saved.restriction === "leader") === (launch.restricted === true) &&
          saved.supportsResume === true
        ) {
          resumeNativeId = record.nativeId;
        }
      }
    }
    if (this.#canReuse(record, launch)) {
      return;
    }
    if (this.isManaged(record.id)) {
      if (this.isRunning(record.id) || this.#failedSessions.has(record.id)) {
        throw new Error(
          "Cannot change account, role or model during a pending turn",
        );
      }
      const live = this.#managed.get(record.id);
      if (
        live?.profileId === (launch.profile?.id ?? null) &&
        live.restricted === (launch.restricted === true) &&
        live.capabilities.resume
      ) {
        resumeNativeId = live.nativeId;
      }
      await this.dispose(record);
      if (this.isManaged(record.id)) {
        throw new Error("Previous session configuration is still active");
      }
    }
    await this.startSession(record, { ...launch, resumeNativeId });
  }

  /** Start a Blood-backed ACP or on-demand OAR session and persist its launch metadata. */
  async startSession(
    record: SessionRecord,
    options: BloodSessionStartOptions,
  ): Promise<BloodSessionStartResult> {
    const program = this.#requireProgram();
    if (
      (options.profile !== undefined || options.restricted === true) &&
      !program.hello.capabilities.includes(BLOOD_DRIVER_CONFIG)
    ) {
      throw new Error("Blood broker cannot enforce account or Leader options");
    }
    const bridge =
      options.driverProtocol === "oar"
        ? await this.#acquireTaskBridge?.(record, options.restricted === true)
        : undefined;
    try {
      if (
        bridge !== undefined &&
        !program.hello.capabilities.includes("session.taskMcpV1")
      ) {
        throw new Error("Blood broker cannot provide task tools");
      }
      if (program !== this.#program) {
        throw new Error("Connection changed while preparing task tools");
      }
      const rawStarted: unknown = await program.request("session.start", {
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        hostId: record.id,
        runtimeId: record.runtime,
        installation: null,
        options: {
          cwd: record.cwd,
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.effort === undefined ? {} : { effort: options.effort }),
        },
        blood: {
          ...(bridge === undefined ? {} : { taskMcpSocket: bridge.endpoint }),
          purpose: record.purpose,
          ...(options.driverProtocol === undefined
            ? {}
            : { driverProtocol: options.driverProtocol }),
          ...(options.acpCommand === undefined
            ? {}
            : { acpCommand: options.acpCommand }),
          ...(options.acpArgs === undefined
            ? {}
            : { acpArgs: options.acpArgs }),
          ...(options.oarCommand === undefined
            ? {}
            : { oarCommand: options.oarCommand }),
          ...(options.oarArgs === undefined
            ? {}
            : { oarArgs: options.oarArgs }),
          ...(options.resumeNativeId === undefined
            ? {}
            : { resumeNativeId: options.resumeNativeId }),
          ...(options.restricted === true ? { restricted: true } : {}),
          // Resuming OAR opens a new stream whose ring starts at zero.
          ...(options.driverProtocol === "oar" ||
          record.remoteSeq === null ||
          options.resumeNativeId === undefined
            ? {}
            : { persistedRemoteSeq: record.remoteSeq }),
          ...(options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs }),
        },
      });
      if (program !== this.#program) {
        throw new Error("Connection changed during session.start");
      }
      if (!isPlainRecord(rawStarted)) {
        throw new Error("Blood broker returned invalid session.start response");
      }
      const nativeId = readStr(rawStarted, "sessionId");
      const lastSeq = readNum(rawStarted, "lastSeq") ?? 0;
      if (nativeId === null || nativeId === "") {
        throw new Error("Blood broker session.start missing sessionId");
      }
      const caps = parseBloodCapabilities(rawStarted.capabilities);
      this.#records.saveLaunch(
        record,
        nativeId,
        lastSeq,
        {
          profileId: options.profile?.id ?? null,
          runtime: record.runtime,
          supportsResume: caps.resume,
          ...(bridge === undefined ? {} : { mcpServers: ["yuki"] }),
          additionalDirectories: [],
          disallowedTools: [],
          ...(options.restricted === true ? { restriction: "leader" } : {}),
        },
        options.modelOverride === undefined
          ? undefined
          : {
              model: options.model ?? null,
              modelOverride: options.modelOverride,
            },
      );
      this.#nativeToHost.set(nativeId, record.id);
      this.#managed.set(record.id, {
        nativeId,
        agentId: record.agentId,
        runtime: record.runtime,
        purpose: record.purpose,
        projectId: record.projectId,
        conversationId: record.conversationId,
        taskId: record.taskId,
        bridge,
        model: options.model ?? null,
        modelOverride: options.modelOverride ?? null,
        profileId: options.profile?.id ?? null,
        restricted: options.restricted === true,
        capabilities: caps,
      });
      return {
        nativeId,
        lastSeq,
        driverKind: readStr(rawStarted, "driverKind") ?? "acp",
        childPid: readNum(rawStarted, "childPid"),
        oarAdapterPid: readNum(rawStarted, "oarAdapterPid"),
      };
    } catch (error) {
      await bridge?.close();
      throw error;
    }
  }

  /**
   * Production turn entry point for `Sessions.run()` when routed to a `session.engineV1`
   * Blood Broker: opens the Blood-backed ACP/OAR session if not yet managed, runs the turn
   * inside Blood `SessionEngine`, and returns the committed SQLite rows without ever touching
   * legacy TS `Live` or `Fold`.
   */
  async runTurn(
    record: SessionRecord,
    textOrPrepare:
      | string
      | (() => Promise<{
          readonly prompt: string;
          readonly contextSources?: unknown;
        }>),
    launch: BloodSessionStartOptions,
    hooks?: {
      readonly turnId?: string | undefined;
      readonly goalAction?: string | undefined;
      readonly taskRunId?: string | null | undefined;
      readonly go?: (() => boolean) | undefined;
      readonly onAsk?: ((ask: ChatAsk | null) => void) | undefined;
      readonly onStart?:
        | ((start: {
            readonly runFrom: number;
            readonly sessionId: string;
            readonly contextSources?: unknown;
          }) => void)
        | undefined;
      readonly onApproval?:
        | ((req: BloodApprovalRequest) => void | Promise<void>)
        | undefined;
    },
  ): Promise<{
    readonly end: RunEnd;
    readonly detached?: boolean;
    readonly rows: AgentMessage[];
    readonly record: SessionRecord;
  }> {
    let active = this.#records.get(record.id) ?? record;
    if (hooks?.go?.() === false) {
      return { end: { status: "aborted" }, rows: [], record: active };
    }
    if (!this.#canReuse(active, launch)) {
      const start = { stopped: false };
      this.#starting.set(active.id, start);
      try {
        await this.ensureSession(active, launch);
      } finally {
        if (this.#starting.get(active.id) === start) {
          this.#starting.delete(active.id);
        }
      }
      active = this.#records.get(record.id) ?? active;
      if (start.stopped || hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    }
    let promptText = "";
    let preparedSources: unknown = undefined;
    if (typeof textOrPrepare === "function") {
      const prepared = await textOrPrepare();
      promptText = prepared.prompt;
      preparedSources = prepared.contextSources;
      if (hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    } else {
      promptText = textOrPrepare;
    }
    if (!this.#canReuse(active, launch)) {
      throw new Error("Blood session changed while preparing input");
    }
    const beforeSeq = active.lastSeq;
    hooks?.onStart?.({
      runFrom: beforeSeq,
      sessionId: active.id,
      ...(preparedSources === undefined
        ? {}
        : { contextSources: preparedSources }),
    });
    let offAsk: (() => void) | undefined = undefined;
    if (hooks?.onAsk !== undefined && hooks.onApproval === undefined) {
      const onAsk = hooks.onAsk;
      offAsk = this.onApproval(active.id, (req) => {
        onAsk(bloodApprovalToChatAsk(req));
      });
    }
    try {
      const result = await this.prompt(active, promptText, {
        turnId: hooks?.turnId,
        goalAction: hooks?.goalAction,
        taskRunId: hooks?.taskRunId,
        onApproval: hooks?.onApproval,
      });
      const updated = this.#records.get(record.id) ?? active;
      if (result.detached === true) {
        return { end: result.end, detached: true, rows: [], record: updated };
      }
      const rows = this.#records
        .transcript(updated)
        .messages.filter((entry) => entry.seq > beforeSeq)
        .map((entry) => entry.message);
      return {
        end: result.end,
        rows,
        record: updated,
      };
    } finally {
      offAsk?.();
      hooks?.onAsk?.(null);
    }
  }

  /** Run a prompt turn inside Blood `SessionEngine`, resolving once the final batch commits in SQLite. */
  async prompt(
    record: SessionRecord,
    text: string,
    options: BloodPromptOptions = {},
  ): Promise<BloodTurnResult> {
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(record);
    if (nativeId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    // If a prior turn's final batch rolled back in SQLite, recover and commit it BEFORE
    // starting a new turn so zero rows or billing deltas are ever overwritten (Contract A.5 / R2).
    if (this.#failedSessions.has(record.id)) {
      await this.#recover(record.id);
      if (this.#program !== program || this.#nativeIdOf(record) !== nativeId) {
        throw new Error("Session changed during commit recovery");
      }
    }
    this.#nativeToHost.set(nativeId, record.id);
    const turnId =
      options.turnId !== undefined && options.turnId !== ""
        ? options.turnId
        : `blood-turn-${randomUUID()}`;
    const turnKey = `${record.id}\u0000${turnId}`;
    this.#turnTaskRuns.set(turnKey, options.taskRunId ?? null);
    let offApproval: (() => void) | undefined = undefined;
    if (options.onApproval !== undefined) {
      offApproval = this.onApproval(record.id, options.onApproval);
    }
    const { promise: turnDone, cancel: cancelWaiter } =
      this.#registerTurnWaiter(record.id, turnId);
    if (!this.#running.has(record.id)) {
      this.#running.set(record.id, turnId);
    }
    this.#onStateChange?.(record.id);
    try {
      const promptOpts: Record<string, unknown> = { turnId };
      const args = {
        input: text,
        options: promptOpts,
        ...(options.goalAction !== undefined
          ? { goal: { action: options.goalAction, objective: text } }
          : {}),
      };
      const reply = await program.control({
        sessionId: nativeId,
        op: "prompt",
        args,
      });
      if (reply.kind !== "accepted") {
        throw new Error(
          `Prompt refused: ${reply.code ?? reply.reason ?? reply.kind}`,
        );
      }
      return await turnDone;
    } catch (error) {
      cancelWaiter();
      this.#turnTaskRuns.delete(turnKey);
      if (
        this.#program === program &&
        this.#running.get(record.id) === turnId
      ) {
        this.#running.delete(record.id);
        this.#onStateChange?.(record.id);
      }
      throw error;
    } finally {
      offApproval?.();
    }
  }

  /** Answer an interactive tool/permission approval scoped to `(sessionId, turnId, requestId)`. */
  async answerApproval(
    record: SessionRecord,
    requestId: string,
    turnId: string,
    decision: "allow_once" | "reject_once" | "cancel",
  ): Promise<Record<string, unknown>> {
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(record);
    if (nativeId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "answerQuestion",
      args: {
        requestId,
        answer: {
          kind: "answered",
          answers: {
            decision: { text: decision },
            turnId: { text: turnId },
          },
        },
      },
    });
    const parsed = isPlainRecord(reply) ? reply : { raw: reply };
    if (readStr(parsed, "kind") !== "rejected") {
      this.#pendingApprovals.get(record.id)?.delete(requestId);
      this.#onStateChange?.(record.id);
    }
    return parsed;
  }

  /** Answer a user question/approval arriving through `Conversations` -> `SessionControls.answerQuestion`. */
  async answerQuestion(
    record: SessionRecord,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome> {
    const pending = this.#pendingApprovals.get(record.id)?.get(requestId);
    if (pending === undefined) {
      return {
        kind: "rejected",
        requestId,
        code: "unknown_request",
        reason: `approval '${requestId}' is not pending`,
      };
    }
    let reply: Record<string, unknown> = { kind: "rejected" };
    if (pending.kind === "input" && pending.form !== undefined) {
      const program = this.#requireProgram();
      const sessionId = this.#nativeIdOf(record);
      if (sessionId === null || sessionId === "") {
        throw new Error("Missing native session for input");
      }
      const content = new Map<string, string | readonly string[]>();
      if (answer.kind === "answered") {
        for (const field of pending.form.questions) {
          const given = answer.answers[field.id];
          const value = field.multiSelect
            ? given?.selected
            : (given?.selected?.[0] ?? given?.text);
          if (value !== undefined) {
            content.set(field.id, value);
          }
        }
      }
      const args = {
        requestId,
        answer,
        turnId: pending.turnId,
        action: answer.kind === "answered" ? "accept" : "decline",
        content: Object.fromEntries(content),
      };
      const result: unknown = await program.control({
        sessionId,
        op: "answerQuestion",
        args,
      });
      reply = isPlainRecord(result) ? result : { kind: "rejected" };
      if (
        reply.kind === "answered" &&
        this.#pendingApprovals.get(record.id)?.get(requestId) === pending
      ) {
        this.#pendingApprovals.get(record.id)?.delete(requestId);
        this.#onStateChange?.(record.id);
      }
    } else {
      const decision = parseExplicitApprovalDecision(answer);
      if (decision === null) {
        return {
          kind: "rejected",
          requestId,
          code: "error",
          reason:
            "explicit decision (allow_once, reject_once, or cancel) is required",
        };
      }
      reply = await this.answerApproval(
        record,
        requestId,
        pending.turnId,
        decision,
      );
    }
    if (readStr(reply, "kind") === "rejected") {
      const code = readStr(reply, "code");
      return {
        kind: "rejected",
        requestId,
        code:
          code === "already_resolved" || code === "unknown_request"
            ? code
            : "already_resolved",
        reason: readStr(reply, "reason") ?? "approval rejected",
      };
    }
    return {
      kind: "answered",
      requestId,
      seq: readNum(reply, "seq") ?? 0,
      response: {
        sessionId: record.id,
        agentPath: [],
        seq: readNum(reply, "seq") ?? 0,
        receivedAt: Date.now(),
        kind: "response",
        requestId,
        body: { kind: "accepted" },
      },
    };
  }

  /** Cancel the active turn on Blood Broker (or dispose & reap the child process group). */
  async cancel(
    record: SessionRecord,
    options?: { readonly killProcessGroup?: boolean },
  ): Promise<Record<string, unknown>> {
    if (options?.killProcessGroup === true) {
      return this.dispose(record);
    }
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(record);
    if (nativeId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    const turnId =
      this.#running.get(record.id) ??
      this.pendingApprovals(record.id)[0]?.turnId;
    if (turnId === undefined) {
      return { kind: "rejected", code: "no_active_turn" };
    }
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "abort",
      args: { turnId },
    });
    const parsed = isPlainRecord(reply) ? reply : { raw: reply };
    if (
      readStr(parsed, "kind") !== "rejected" &&
      this.#program === program &&
      this.#running.get(record.id) === turnId
    ) {
      this.#pendingApprovals.delete(record.id);
      this.#onStateChange?.(record.id);
    }
    return parsed;
  }

  /** Dispose the session on Blood Broker (reaping ACP process group / OAR session). */
  async dispose(
    record: Pick<SessionRecord, "id" | "nativeId">,
  ): Promise<Record<string, unknown>> {
    const result = await this.disposeById(record.id, record.nativeId);
    return result;
  }

  /**
   * Dispose a Blood-managed session by `sessionId` (deduplicated and cascade-safe even when
   * the SQLite `session` row has already been deleted by `ON DELETE CASCADE`).
   */
  async disposeById(
    sessionId: string,
    fallbackNativeId?: string | null,
  ): Promise<Record<string, unknown>> {
    const inFlight = this.#disposing.get(sessionId);
    if (inFlight !== undefined) {
      const result = await inFlight;
      return result;
    }
    const task = this.#runDisposeById(sessionId, fallbackNativeId);
    this.#disposing.set(sessionId, task);
    const result = await task;
    return result;
  }

  async #runDisposeById(
    sessionId: string,
    fallbackNativeId?: string | null,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.#disposeByIdInner(sessionId, fallbackNativeId);
    } finally {
      this.#disposing.delete(sessionId);
    }
  }

  async #disposeByIdInner(
    sessionId: string,
    fallbackNativeId?: string | null,
  ): Promise<Record<string, unknown>> {
    const program = this.#requireProgram();
    const managed = this.#managed.get(sessionId);
    const persistedNativeId = this.#records.get(sessionId)?.nativeId ?? null;
    const rawNativeId =
      managed?.nativeId ?? persistedNativeId ?? fallbackNativeId ?? null;
    const nativeId =
      rawNativeId === null || rawNativeId === "" ? null : rawNativeId;
    if (nativeId === null) {
      const released = this.#releaseManaged(sessionId);
      this.#endControls(sessionId);
      await released;
      return { kind: "already_disposed" };
    }
    let reply: unknown = undefined;
    try {
      reply = await program.control({
        sessionId: nativeId,
        op: "dispose",
      });
    } catch (error) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.unknown_session
      ) {
        reply = { kind: "already_disposed" };
      } else {
        throw error;
      }
    }
    const parsed = isPlainRecord(reply) ? reply : { raw: reply };
    const currentNative =
      this.#managed.get(sessionId)?.nativeId ??
      this.#records.get(sessionId)?.nativeId ??
      nativeId;
    if (
      readStr(parsed, "kind") !== "rejected" &&
      this.#program === program &&
      currentNative === nativeId
    ) {
      const released = this.#releaseManaged(sessionId);
      this.#endControls(sessionId);
      this.#nativeToHost.delete(nativeId);
      this.#finishRecovery(sessionId, new Error("Session disposed"));
      this.#reattachTaskRuns.delete(sessionId);
      this.#running.delete(sessionId);
      this.#pendingApprovals.delete(sessionId);
      this.#settleAllHeldWaiters(sessionId, {
        end: { status: "aborted" },
        rows: [],
      });
      this.#onStateChange?.(sessionId);
      await released;
    }
    return parsed;
  }

  #endControls(sessionId?: string, turnId?: string): void {
    for (const control of this.#controls) {
      if (
        (sessionId === undefined || sessionId === control.sessionId) &&
        (turnId === undefined || turnId === control.turnId)
      ) {
        control.end();
      }
    }
  }

  /** ACP accepts a pipe write first. Only the matching adapter decision confirms delivery. */
  async #acpControl(
    program: RemoteProgram,
    sessionId: string,
    nativeId: string,
    op: "steer" | "cancelSubagent",
    args: Record<string, unknown> & { turnId: string | undefined },
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    const connGen = this.#connGen;
    const receipt = Promise.withResolvers<string>();
    let ended = false;
    const end = (): void => {
      ended = true;
      receipt.resolve("unknown");
    };
    const pending = { sessionId, turnId: args.turnId, end };
    this.#controls.add(pending);
    const timer = setTimeout(end, ACP_CONTROL_TIMEOUT_MS);
    // The RPC response and notification can arrive in the same socket read.
    const early = new Map<string, string>();
    let requestId: string | null = null;
    const off = program.on("session.controlResult", (params) => {
      if (
        ended ||
        this.#program !== program ||
        readNum(params, "connGen") !== connGen ||
        readStr(params, "sessionId") !== sessionId ||
        readStr(params, "nativeId") !== nativeId ||
        readStr(params, "operation") !== op ||
        params.turnId !== args.turnId
      ) {
        return;
      }
      const id = readStr(params, "requestId");
      const outcome = readStr(params, "outcome");
      if (id === null || outcome === null) {
        return;
      }
      if (requestId === null) {
        early.set(id, outcome);
      } else if (id === requestId) {
        receipt.resolve(outcome);
      }
    });
    try {
      const reply = await callExtensionRpc(
        program,
        "session.control",
        {
          sessionId: nativeId,
          op,
          args,
        },
        ACP_CONTROL_TIMEOUT_MS,
      );
      if (!isPlainRecord(reply)) {
        throw new Error("Invalid ACP control acknowledgement");
      }
      requestId = readStr(reply, "requestId");
      if (reply.kind === "rejected") {
        if (requestId !== null) {
          attempt?.receipt(requestId, "rejected");
        }
        return false;
      }
      if (reply.kind !== "accepted" || requestId === null) {
        throw new Error("Missing ACP control acknowledgement");
      }
      const outcome = early.get(requestId) ?? (await receipt.promise);
      if (outcome !== "applied" && outcome !== "failed") {
        // ReplySteering reconciles an in-flight attempt without a receipt as delivery_unknown.
        throw new Error("ACP control delivery is uncertain");
      }
      const applied = outcome === "applied";
      attempt?.receipt(requestId, applied ? "accepted" : "rejected");
      return applied;
    } catch (error) {
      if (
        error instanceof RemoteRefusal &&
        (error.remoteCode === ErrorCode.bad_request ||
          error.remoteCode === ErrorCode.busy ||
          error.remoteCode === ErrorCode.unknown_session)
      ) {
        return false;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      off();
      this.#controls.delete(pending);
    }
  }

  /** Mid-turn steer into Blood `SessionEngine` (ADR-0001). Returns false when unsupported so caller falls back to queue. */
  async steer(
    record: SessionRecord,
    text: string,
    images: readonly InputImage[] = [],
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    if (images.length > 0 || text === "") {
      return false;
    }
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      return false;
    }
    const args = {
      input: text,
      turnId: this.#running.get(record.id),
      ...(attempt === undefined
        ? {}
        : { options: { inputId: attempt.inputId } }),
    };
    if (this.capabilitiesOf(record.id)?.features?.steering === true) {
      return this.#acpControl(
        program,
        record.id,
        nativeId,
        "steer",
        args,
        attempt,
      );
    }
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "steer",
      args,
    });
    const parsed = isPlainRecord(reply) ? reply : {};
    const kind = readStr(parsed, "kind");
    const reqId = readStr(parsed, "requestId");
    if (attempt !== undefined && reqId !== null) {
      attempt.receipt(reqId, kind === "accepted" ? "accepted" : "rejected");
    }
    return kind === "accepted";
  }

  /** Enqueue a held input inside Blood `SessionEngine.holds` (zero writable TS queue state). */
  async enqueue(
    record: SessionRecord,
    text: string,
    holdId: string,
    hooks: {
      readonly holdOnly?: boolean | undefined;
      readonly onStart?:
        | ((start: { runFrom: number; sessionId: string }) => void)
        | undefined;
      readonly onAsk?: ((ask: ChatAsk | null) => void) | undefined;
    } = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    if (images.length > 0 || text.trim() === "") {
      return undefined;
    }
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      return undefined;
    }
    let map = this.#heldWaiters.get(record.id);
    const existing = map?.get(holdId);
    if (existing !== undefined) {
      return { done: existing.promise };
    }
    const deferred = Promise.withResolvers<RunOutcome>();
    const waiter: HeldWaiter = {
      holdId,
      sessionId: record.id,
      turnId: null,
      runFrom: this.#records.get(record.id)?.lastSeq ?? record.lastSeq,
      onStart: hooks.onStart,
      onAsk: hooks.onAsk,
      resolve: deferred.resolve,
      promise: deferred.promise,
    };
    if (map === undefined) {
      map = new Map();
      this.#heldWaiters.set(record.id, map);
    }
    map.set(holdId, waiter);
    try {
      const reply: unknown = await callExtensionRpc(
        program,
        "session.control",
        {
          sessionId: nativeId,
          op: "queue",
          args: {
            input: text,
            options: {
              inputId: holdId,
              ...(hooks.holdOnly === true ? { holdOnly: true } : {}),
            },
          },
        },
      );
      const parsed = isPlainRecord(reply) ? reply : {};
      if (readStr(parsed, "kind") !== "accepted") {
        this.#dropHeldWaiter(record.id, holdId, {
          end: { status: "aborted" },
          rows: [],
        });
        return undefined;
      }
      const startedTurn = readStr(parsed, "turnId");
      if (readBool(parsed, "started") === true && startedTurn !== null) {
        waiter.turnId = startedTurn;
        waiter.runFrom =
          this.#records.get(record.id)?.lastSeq ?? record.lastSeq;
        this.#running.set(record.id, startedTurn);
        if (waiter.onAsk !== undefined && waiter.offAsk === undefined) {
          const onAsk = waiter.onAsk;
          waiter.offAsk = this.onApproval(record.id, (req) => {
            onAsk(bloodApprovalToChatAsk(req));
          });
        }
        waiter.onStart?.({ runFrom: waiter.runFrom, sessionId: record.id });
      }
      return { done: waiter.promise };
    } catch {
      this.#dropHeldWaiter(record.id, holdId, {
        end: { status: "aborted" },
        rows: [],
      });
      return undefined;
    }
  }

  /** Withdraw an unstarted hold from Blood `SessionEngine.holds`. */
  async withdrawHold(record: SessionRecord, holdId: string): Promise<boolean> {
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      return false;
    }
    try {
      const reply: unknown = await program.control({
        sessionId: nativeId,
        op: "withdraw",
        args: { value: holdId },
      });
      const parsed = isPlainRecord(reply) ? reply : {};
      if (readStr(parsed, "kind") !== "accepted") {
        return false;
      }
      this.#dropHeldWaiter(record.id, holdId, {
        end: { status: "aborted" },
        rows: [],
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Attempt immediate delivery of a held input on Blood `SessionEngine`. */
  async sendHeld(record: SessionRecord, holdId: string): Promise<HeldLanding> {
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      return "rejected";
    }
    try {
      const reply: unknown = await callExtensionRpc(
        program,
        "session.control",
        {
          sessionId: nativeId,
          op: "sendHeld",
          args: { value: holdId },
        },
      );
      const parsed = isPlainRecord(reply) ? reply : {};
      const landed = readStr(parsed, "landed");
      if (landed === "steered") {
        this.#dropHeldWaiter(record.id, holdId, {
          end: { status: "aborted" },
          rows: [],
        });
        return "steered";
      }
      if (landed === "prompted" || landed === "queued") {
        return landed;
      }
      return "rejected";
    } catch {
      return "rejected";
    }
  }

  /** Run compaction through Blood `SessionEngine` (`SessionContextState.compact_now`). */
  async compact(
    record: SessionRecord,
    text: string,
    launch: BloodSessionStartOptions,
    hooks?: {
      readonly go?: (() => boolean) | undefined;
      readonly onStart?:
        | ((start: { runFrom: number; sessionId: string }) => void)
        | undefined;
    },
  ): Promise<RunOutcome & { record: SessionRecord }> {
    let active = this.#records.get(record.id) ?? record;
    if (hooks?.go?.() === false) {
      return { end: { status: "aborted" }, rows: [], record: active };
    }
    if (!this.#canReuse(active, launch)) {
      await this.ensureSession(active, launch);
      active = this.#records.get(record.id) ?? active;
      if (hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    }
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(active);
    if (nativeId === null) {
      throw new Error(`Session ${active.id} has no nativeId`);
    }
    const runFrom = active.lastSeq;
    hooks?.onStart?.({ runFrom, sessionId: active.id });
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "compact",
    });
    void text;
    const parsed = isPlainRecord(reply) ? reply : {};
    const kind = readStr(parsed, "kind");
    const saved = parseBloodContextSaved(parsed.context);
    if (saved !== null) {
      this.#contexts.set(active.id, saved);
      this.#projections.onContext?.(active.id, saved);
    }
    this.#onStateChange?.(active.id);
    const updated = this.#records.get(record.id) ?? active;
    if (kind === "compacted" || kind === "accepted") {
      return { end: { status: "completed" }, rows: [], record: updated };
    }
    return {
      end: {
        status: "failed",
        error: readStr(parsed, "reason") ?? "compact rejected",
      },
      rows: [],
      record: updated,
    };
  }

  async #controlGoal(
    record: SessionRecord,
    command: ControlCommand<"goalRead" | "goalSet" | "goalClear">,
  ): Promise<BloodGoalState | null> {
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      throw new UnavailableError("Blood session engine unavailable");
    }
    const reply: unknown = await program.control({
      sessionId: nativeId,
      ...command,
    });
    const parsed = isPlainRecord(reply) ? reply : {};
    if (readStr(parsed, "kind") !== "accepted") {
      throw new UnavailableError(
        readStr(parsed, "reason") ?? "Goal command rejected",
      );
    }
    const goal = parseBloodGoal(parsed.goal);
    if ((parsed.goal !== null || command.op === "goalSet") && goal === null) {
      throw new UnavailableError("Missing native goal snapshot");
    }
    if (
      this.#program !== program ||
      this.#nativeIdOf(record) !== nativeId ||
      !this.isManaged(record.id)
    ) {
      throw new UnavailableError("Session changed during goal command");
    }
    this.#goals.set(record.id, goal);
    this.#onStateChange?.(record.id);
    return goal;
  }

  /** Set the Blood session's native goal (`goalSet`). */
  async setGoal(
    record: SessionRecord,
    options: {
      readonly objective: string;
      readonly status?: string | undefined;
      readonly tokenBudget?: number | undefined;
    },
  ): Promise<boolean> {
    const objective = options.objective.trim();
    if (objective === "") {
      return false;
    }
    const status = (options.status?.trim() ?? "") || undefined;
    const budget = options.tokenBudget;
    const tokenBudget =
      typeof budget === "number" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    try {
      await this.#controlGoal(record, {
        op: "goalSet",
        args: {
          options: {
            objective,
            ...(status === undefined ? {} : { status }),
            ...(tokenBudget === undefined ? {} : { tokenBudget }),
          },
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Read the Blood session's current native goal (`goalRead`). */
  async readGoal(record: SessionRecord): Promise<BloodGoalState | null> {
    const goal = await this.#controlGoal(record, { op: "goalRead" });
    return goal;
  }

  /** Clear the Blood session's native goal (`goalClear`). */
  async clearGoal(record: SessionRecord): Promise<boolean> {
    try {
      await this.#controlGoal(record, { op: "goalClear" });
      return true;
    } catch {
      return false;
    }
  }

  async goalCommand(
    record: SessionRecord,
    rest: string,
  ): Promise<
    { controlText: string } | { objective: string; goalAction?: string }
  > {
    const trimmed = rest.trim();
    const features = this.capabilitiesOf(record.id)?.features;
    if (
      trimmed !== "" &&
      (features?.goal === true || features?.goalSnapshots === true)
    ) {
      const word = trimmed.toLowerCase();
      const action = ["pause", "resume", "clear"].includes(word) ? word : "set";
      if (
        action === "set" &&
        parseGoalObjective(trimmed).tokenBudget !== undefined
      ) {
        throw new UnavailableError(
          "ACP goal actions do not support token budgets",
        );
      }
      if (features[`promptActions.${action}`] === true) {
        return { objective: trimmed, goalAction: action };
      }
      if (features[`controlActions.${action}`] === true && this.#program) {
        const reply = await callExtensionRpc(this.#program, "session.control", {
          sessionId: this.#nativeIdOf(record),
          op: "goal",
          args: {
            action,
            objective: trimmed,
            turnId: this.#running.get(record.id),
          },
        });
        if (isPlainRecord(reply) && reply.kind === "accepted") {
          return { controlText: "Goal change requested." };
        }
      }
      return { controlText: "Unsupported goal action." };
    }
    const result = await executeGoalCommand(
      trimmed,
      {
        read: async () => {
          const goal = await this.readGoal(record);
          return goal;
        },
        set: async (options) => {
          await this.#controlGoal(record, { op: "goalSet", args: { options } });
        },
        clear: async () => {
          await this.#controlGoal(record, { op: "goalClear" });
        },
      },
      "No active goal.",
    );
    return result;
  }

  /** Stop one running native child task on Blood `SessionChildren`. */
  async stopTask(record: SessionRecord, taskId: string): Promise<boolean> {
    const program = this.#program;
    const nativeId = this.#nativeIdOf(record);
    if (program === null || nativeId === null || !this.isManaged(record.id)) {
      return false;
    }
    try {
      if (
        this.capabilitiesOf(record.id)?.features?.["subagents.cancel"] === true
      ) {
        return await this.#acpControl(
          program,
          record.id,
          nativeId,
          "cancelSubagent",
          {
            taskId,
            turnId: this.#running.get(record.id),
          },
        );
      }
      const reply: unknown = await program.control({
        sessionId: nativeId,
        op: "stopTask",
        args: { value: taskId },
      });
      const parsed = isPlainRecord(reply) ? reply : {};
      return readStr(parsed, "kind") === "accepted";
    } catch {
      return false;
    }
  }

  /** Query Blood Broker `session.commands` directly (live session authoritative, else Blood 128-entry LRU cache). */
  async queryCommands(options: {
    readonly sessionId?: string | null | undefined;
    readonly nativeId?: string | null | undefined;
    readonly machineId?: string | undefined;
    readonly runtimeId: string;
    readonly cwd: string;
  }): Promise<{
    readonly commands: readonly CommandEntry[] | undefined;
    readonly live: boolean;
  }> {
    const program = this.#requireProgram();
    const nativeId =
      options.nativeId ??
      (options.sessionId !== undefined && options.sessionId !== null
        ? (this.#records.get(options.sessionId)?.nativeId ?? null)
        : null);
    const raw: unknown = await callExtensionRpc(program, "session.commands", {
      ...(nativeId === null ? {} : { sessionId: nativeId }),
      machineId: options.machineId ?? "local",
      runtimeId: options.runtimeId,
      cwd: options.cwd,
    });
    if (!isPlainRecord(raw)) {
      return { commands: undefined, live: false };
    }
    return {
      commands: parseBloodCommands(raw.commands),
      live: readBool(raw, "live") === true,
    };
  }

  /** Ask Blood `session_plan_recovery` to classify live reattach, replay gap, run resumption, or log-only interrupted state. */
  async planRecovery(
    record: SessionRecord,
    options?: {
      readonly runtimeSupportsResume?: boolean | undefined;
      readonly persistedRemoteSeq?: number | null | undefined;
    },
  ): Promise<BloodRecoveryPlan> {
    const program = this.#requireProgram();
    const persisted = this.#records.get(record.id);
    const saved = this.#records.readPersistedContext(record.id).sources?.launch;
    const supportsResume =
      options?.runtimeSupportsResume ?? saved?.supportsResume === true;
    const nativeId = record.nativeId;
    const remoteSeq =
      options?.persistedRemoteSeq !== undefined
        ? options.persistedRemoteSeq
        : (record.remoteSeq ?? persisted?.remoteSeq ?? null);
    const raw: unknown = await callExtensionRpc(
      program,
      "session.planRecovery",
      {
        ...(nativeId === null ? {} : { nativeId }),
        ...(remoteSeq === null ? {} : { persistedRemoteSeq: remoteSeq }),
        runtimeSupportsResume: supportsResume,
      },
    );
    return parseBloodRecoveryPlan(raw);
  }

  /**
   * Reattach to an existing live or completed Blood Broker session after Host restart/disconnect,
   * starting strictly from the persisted SQLite `session.remote_seq`.
   */
  async reattach(
    record: SessionRecord,
    options?: {
      readonly taskRunId?: string | null | undefined;
      readonly waitForFinal?: boolean | undefined;
    },
  ): Promise<{
    readonly attached: Record<string, unknown>;
    readonly finalResult: Promise<BloodTurnResult> | null;
  }> {
    const program = this.#requireProgram();
    const persisted = this.#records.get(record.id) ?? record;
    const nativeId = persisted.nativeId;
    if (nativeId === null || nativeId === "") {
      throw new Error(`Session ${record.id} has no persisted nativeId`);
    }
    const saved = this.#records.readPersistedContext(persisted.id).sources
      ?.launch;
    if (
      saved?.profileId === undefined ||
      !program.hello.capabilities.includes(BLOOD_DRIVER_CONFIG)
    ) {
      throw new Error("Cannot verify Blood session launch identity");
    }
    const previous = this.#managed.get(persisted.id);
    const bridge =
      saved.mcpServers?.includes("yuki") === true
        ? (previous?.bridge ??
          (await this.#acquireTaskBridge?.(
            persisted,
            saved.restriction === "leader",
          )))
        : undefined;
    const waiter =
      options?.waitForFinal === true
        ? this.#registerTurnWaiter(persisted.id, null)
        : null;
    if (options?.taskRunId !== undefined) {
      this.#reattachTaskRuns.set(persisted.id, options.taskRunId);
    }
    let attached: Record<string, unknown> = {};
    try {
      const reply: unknown = await program.request("session.attach", {
        ...(bridge === undefined ? {} : { taskMcpSocket: bridge.endpoint }),
        sessionId: nativeId,
        hostId: persisted.id,
        runtimeId: persisted.runtime,
        afterSeq: persisted.remoteSeq ?? -1,
        expectedLaunch: {
          restricted: saved.restriction === "leader",
          ...(saved.profileId === null ? {} : { profileId: saved.profileId }),
        },
      });
      if (
        this.#program !== program ||
        this.#records.get(record.id)?.nativeId !== nativeId ||
        !isPlainRecord(reply) ||
        reply.hostId !== persisted.id ||
        reply.sessionId !== nativeId ||
        reply.runtimeId !== persisted.runtime
      ) {
        throw new Error("Session changed or closed during session.attach");
      }
      if (reply.dead !== false && reply.pendingFinal !== true) {
        throw new RemoteRefusal(
          ErrorCode.unknown_session,
          "Session is dead on broker",
          { dead: true },
        );
      }
      attached = reply;
    } catch (error) {
      waiter?.cancel();
      if (previous?.bridge !== bridge) {
        await bridge?.close();
      }
      throw error;
    }
    // A completed or crashed turn can still owe a final commit (`pendingFinal === true`).
    // A fully settled session has no more batches to send, so waiting would block its queue.
    const isDead = attached.dead !== false;
    const idle = attached.running === false && attached.pendingFinal === false;
    if (idle) {
      waiter?.cancel();
    }
    const finalResult = idle ? null : (waiter?.promise ?? null);
    this.#nativeToHost.set(nativeId, persisted.id);
    if (isDead) {
      await this.#releaseManaged(persisted.id);
      if (previous?.bridge !== bridge) {
        await bridge?.close();
      }
    } else {
      this.#managed.set(persisted.id, {
        nativeId,
        agentId: persisted.agentId,
        runtime: persisted.runtime,
        purpose: persisted.purpose,
        projectId: persisted.projectId,
        conversationId: persisted.conversationId,
        taskId: persisted.taskId,
        bridge,
        profileId: saved.profileId,
        model: persisted.model,
        modelOverride: persisted.modelOverride ?? null,
        restricted: saved.restriction === "leader",
        capabilities: parseBloodCapabilities(attached.capabilities),
      });
    }
    this.#goals.set(persisted.id, parseBloodGoal(attached.goal));
    const attachedTitle = readStr(attached, "title");
    if (attachedTitle !== null && attachedTitle.trim() !== "") {
      this.#titles.set(persisted.id, attachedTitle.trim());
      this.#projections.onTitle?.(persisted.id, attachedTitle.trim());
    }
    const attachedCommands = parseBloodCommands(attached.commands);
    if (attachedCommands !== undefined) {
      this.#rememberCommands(
        persisted.id,
        "local",
        persisted.runtime,
        persisted.cwd,
        attachedCommands,
        new Date().toISOString(),
      );
    }
    const attachedContext = parseBloodContextSaved(attached.context);
    if (attachedContext !== null) {
      this.#contexts.set(persisted.id, attachedContext);
      this.#projections.onContext?.(persisted.id, attachedContext);
    }
    if (attached.nativeChildren !== undefined) {
      this.#projectNativeChildren(persisted.id, attached.nativeChildren);
    }
    const turnId = readStr(attached, "turnId");
    if (turnId !== null && attached.running === true) {
      this.#running.set(persisted.id, turnId);
    } else {
      this.#running.delete(persisted.id);
    }
    const rawApprovals = attached.pendingApprovals;
    if (Array.isArray(rawApprovals)) {
      const map = new Map<string, BloodApprovalRequest>();
      for (const item of rawApprovals) {
        if (!isPlainRecord(item)) {
          continue;
        }
        const parsed = parseBloodApprovalRequest(item);
        if (parsed !== null) {
          map.set(parsed.requestId, parsed);
        }
      }
      if (map.size > 0) {
        this.#pendingApprovals.set(persisted.id, map);
      } else {
        this.#pendingApprovals.delete(persisted.id);
      }
    }
    this.#onStateChange?.(persisted.id);
    return { attached, finalResult };
  }

  #projectNativeChildren(sessionId: string, raw: unknown): void {
    const children = parseBloodNativeChildren(raw);
    if (children === null) {
      this.#warn?.(
        `[blood-engine] invalid native child snapshot for ${sessionId}, keeping previous steps`,
      );
    } else if (children.length > 0) {
      this.#projections.onNativeChildren?.(sessionId, children);
    }
  }

  async resumeTask(
    record: SessionRecord,
    taskRunId: string,
    onAsk?: (ask: ChatAsk | null) => void,
  ): Promise<
    { outcome: Promise<RunOutcome> | null } | { gone: true; why: string }
  > {
    let attached: Awaited<ReturnType<BloodSessionClient["reattach"]>> | null =
      null;
    try {
      attached = await this.reattach(record, {
        taskRunId,
        waitForFinal: true,
      });
    } catch (error: unknown) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.unknown_session
      ) {
        if (isPlainRecord(error.data) && error.data.dead === true) {
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
        }
        return { gone: true, why: "The broker no longer has this task." };
      }
      throw error;
    }
    if (!attached.finalResult) {
      return { outcome: null };
    }
    return {
      outcome: this.#resumeReply(
        record.id,
        attached.finalResult,
        onAsk,
        attached.attached.dead !== false,
        record.nativeId,
      ),
    };
  }

  async resumeChat(
    record: SessionRecord,
    onAsk?: (ask: ChatAsk | null) => void,
  ): Promise<
    { outcome: Promise<RunOutcome> | null } | { gone: true; why: string }
  > {
    let attached: Awaited<ReturnType<BloodSessionClient["reattach"]>> | null =
      null;
    try {
      attached = await this.reattach(record, { waitForFinal: true });
    } catch (error: unknown) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.unknown_session
      ) {
        if (isPlainRecord(error.data) && error.data.dead === true) {
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
        }
        return { gone: true, why: "The broker no longer has this chat." };
      }
      throw error;
    }
    if (!attached.finalResult) {
      return { outcome: null };
    }
    return {
      outcome: this.#resumeReply(
        record.id,
        attached.finalResult,
        onAsk,
        attached.attached.dead !== false,
        record.nativeId,
      ),
    };
  }

  async #resumeReply(
    id: string,
    result: Promise<BloodTurnResult>,
    onAsk?: (ask: ChatAsk | null) => void,
    disposeOnSettle = false,
    nativeId: string | null = null,
  ): Promise<RunOutcome> {
    const show = (req: BloodApprovalRequest): void =>
      onAsk?.(bloodApprovalToChatAsk(req));
    const off = this.onApproval(id, show);
    try {
      for (const req of this.pendingApprovals(id)) {
        show(req);
      }
      const { end, detached } = await result;
      // ReplyRuns.resume rebuilds the full transcript from the original runFrom.
      return { end, rows: [], detached: detached === true };
    } finally {
      off();
      onAsk?.(null);
      if (disposeOnSettle) {
        await this.#disposeDeadBestEffort(id, nativeId);
      }
    }
  }

  // A serial chat cannot submit the next prompt to unstick a failed final commit.
  // Retry the broker's frozen batch once. Never resubmit the driver's input.
  #retryFinal(batch: BloodCommitBatch, commitError: Error): void {
    const { sessionId, nativeId, turnId } = batch;
    const previous = this.#failedSessions.get(sessionId);
    if (previous) {
      previous.flush?.reject(commitError);
      return;
    }
    const retry = async (): Promise<void> => {
      try {
        await this.#recover(sessionId);
      } catch (error) {
        if (this.#failedSessions.get(sessionId)?.turnId !== turnId) {
          return;
        }
        this.#running.delete(sessionId);
        this.#onStateChange?.(sessionId);
        const row = this.#records.get(sessionId);
        this.#resolveTurnWaiters(sessionId, {
          turnId,
          end: { status: "failed", error: String(error) },
          committedRemoteSeq: row?.remoteSeq ?? null,
          committedEntrySeq: row?.lastSeq ?? 0,
        });
      }
    };
    const timer = setTimeout(() => {
      void retry();
    }, 250);
    this.#failedSessions.set(sessionId, { nativeId, turnId, timer });
  }

  async #recover(sessionId: string): Promise<void> {
    const pending = this.#failedSessions.get(sessionId);
    if (!pending) {
      return;
    }
    if (pending.flush) {
      return pending.flush.promise;
    }
    const flush = Promise.withResolvers<void>();
    pending.flush = flush;
    const timeout = setTimeout(() => {
      flush.reject(new Error("Commit retry timed out"));
    }, 5000);
    try {
      this.#requireProgram().notify("session.flushCommit", {
        sessionId: pending.nativeId,
      });
      await flush.promise;
    } finally {
      clearTimeout(timeout);
      delete pending.flush;
    }
  }

  #finishRecovery(sessionId: string, error?: Error): void {
    const pending = this.#failedSessions.get(sessionId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.#failedSessions.delete(sessionId);
    if (error) {
      pending.flush?.reject(error);
    } else {
      pending.flush?.resolve();
    }
  }

  #nativeIdOf(record: Pick<SessionRecord, "id" | "nativeId">): string | null {
    const id = this.#records.get(record.id)?.nativeId ?? record.nativeId;
    return id === null || id === "" ? null : id;
  }

  #requireProgram(): RemoteProgram {
    const p = this.#program;
    if (p === null) {
      throw new Error("Blood session engine broker is not connected");
    }
    return p;
  }

  async #invokeApprovalHandler(
    handler: (req: BloodApprovalRequest) => void | Promise<void>,
    req: BloodApprovalRequest,
  ): Promise<void> {
    try {
      await handler(req);
    } catch (error: unknown) {
      this.#warn?.(
        `[blood-engine] approval handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #registerTurnWaiter(
    sessionId: string,
    turnId: string | null,
  ): {
    readonly promise: Promise<BloodTurnResult>;
    readonly cancel: () => void;
  } {
    const deferred = Promise.withResolvers<BloodTurnResult>();
    const waiter: TurnWaiter = {
      turnId,
      resolve: deferred.resolve,
      reject: deferred.reject,
    };
    const list = this.#waiters.get(sessionId) ?? [];
    list.push(waiter);
    this.#waiters.set(sessionId, list);
    return {
      promise: deferred.promise,
      cancel: () => {
        const cur = this.#waiters.get(sessionId);
        if (cur === undefined) {
          return;
        }
        const idx = cur.indexOf(waiter);
        if (idx !== -1) {
          cur.splice(idx, 1);
        }
        if (cur.length === 0) {
          this.#waiters.delete(sessionId);
        }
      },
    };
  }

  #rememberCommands(
    sessionId: string,
    machineId: string,
    runtime: string,
    cwd: string,
    commands: readonly CommandEntry[],
    observedAt: string,
  ): void {
    this.#observedCommands.set(sessionId, { commands, observedAt });
    const key = `${machineId}\u0000${runtime}\u0000${cwd}`;
    this.#commandCache.delete(key);
    this.#commandCache.set(key, { commands, observedAt });
    while (this.#commandCache.size > 128) {
      const oldest = this.#commandCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#commandCache.delete(oldest);
    }
  }

  #dropHeldWaiter(
    sessionId: string,
    holdId: string,
    outcome: RunOutcome,
  ): void {
    const map = this.#heldWaiters.get(sessionId);
    const hold = map?.get(holdId);
    if (hold === undefined || map === undefined) {
      return;
    }
    map.delete(holdId);
    if (map.size === 0) {
      this.#heldWaiters.delete(sessionId);
    }
    hold.offAsk?.();
    hold.onAsk?.(null);
    hold.resolve(outcome);
  }

  #resolveHeldWaiter(
    sessionId: string,
    turnId: string,
    base: RunOutcome,
  ): void {
    const map = this.#heldWaiters.get(sessionId);
    if (map === undefined) {
      return;
    }
    for (const [holdId, hold] of map) {
      if (hold.turnId === turnId) {
        map.delete(holdId);
        if (map.size === 0) {
          this.#heldWaiters.delete(sessionId);
        }
        hold.offAsk?.();
        hold.onAsk?.(null);
        const updated = this.#records.get(sessionId);
        const rows =
          updated === undefined
            ? base.rows
            : this.#records
                .transcript(updated)
                .messages.filter((entry) => entry.seq > hold.runFrom)
                .map((entry) => entry.message);
        hold.resolve({ ...base, rows });
        return;
      }
    }
  }

  #settleAllHeldWaiters(sessionId: string, outcome: RunOutcome): void {
    const map = this.#heldWaiters.get(sessionId);
    if (map === undefined) {
      return;
    }
    this.#heldWaiters.delete(sessionId);
    for (const hold of map.values()) {
      hold.offAsk?.();
      hold.onAsk?.(null);
      hold.resolve(outcome);
    }
  }

  #resolveTurnWaiters(sessionId: string, result: BloodTurnResult): void {
    const list = this.#waiters.get(sessionId);
    if (list === undefined || list.length === 0) {
      return;
    }
    const remaining: TurnWaiter[] = [];
    for (const waiter of list) {
      if (
        waiter.turnId === null ||
        result.turnId === "" ||
        waiter.turnId === result.turnId
      ) {
        waiter.resolve(result);
      } else {
        remaining.push(waiter);
      }
    }
    if (remaining.length === 0) {
      this.#waiters.delete(sessionId);
    } else {
      this.#waiters.set(sessionId, remaining);
    }
  }
}
