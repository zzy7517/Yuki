import type { NativeChildStep } from "@yuki/client-contracts";
import { isList, isOneOf } from "@yuki/json";
import type { ContextSaved } from "../context";
import type { PersistedNativeChild } from "../native-children";
import { isPlainRecord, readBool, readNum, readStr } from "./wire";

export interface BloodHostProjections {
  readonly onNativeChildren?:
    | ((sessionId: string, children: readonly PersistedNativeChild[]) => void)
    | undefined;
  readonly onContext?:
    | ((sessionId: string, saved: ContextSaved) => void)
    | undefined;
  readonly onTitle?: ((sessionId: string, title: string) => void) | undefined;
}

export function parseBloodContextSaved(raw: unknown): ContextSaved | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const model = readStr(raw, "model");
  const observedAt = readNum(raw, "observedAt");
  if (model === null || observedAt === null) {
    return null;
  }
  const { reason } = raw;
  return {
    model,
    used: readNum(raw, "used"),
    window: readNum(raw, "window"),
    observedAt,
    compactedAt: readNum(raw, "compactedAt"),
    reason: isOneOf(reason, [
      "missing",
      "compacted",
      "model",
      "inconsistent",
      "unverified",
    ])
      ? reason
      : null,
  };
}

const childStatuses = [
  "completed",
  "failed",
  "stopped",
  "running",
] satisfies PersistedNativeChild["status"][];

function parseBloodChildStep(raw: unknown): NativeChildStep | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const seq = readNum(raw, "seq");
  const round = readNum(raw, "round");
  const at = readNum(raw, "at");
  if (seq === null || round === null || at === null) {
    return null;
  }
  const { kind, status } = raw;
  if (kind === "text" && typeof raw.text === "string") {
    return {
      seq,
      round,
      at,
      kind,
      text: raw.text,
      ...(raw.truncated === true ? { truncated: true } : {}),
    };
  }
  if (!isOneOf(status, childStatuses)) {
    return null;
  }
  if (kind === "status") {
    const summary = readStr(raw, "summary");
    const model = readStr(raw, "model");
    return {
      seq,
      round,
      at,
      kind,
      status,
      ...(summary === null ? {} : { summary }),
      ...(model === null ? {} : { model }),
    };
  }
  const { callId, name, input } = raw;
  if (
    kind !== "tool" ||
    status === "stopped" ||
    typeof callId !== "string" ||
    typeof name !== "string"
  ) {
    return null;
  }
  const output = readStr(raw, "output");
  const exitCode = readNum(raw, "exitCode");
  return {
    seq,
    round,
    at,
    kind,
    callId,
    name,
    ...(input === undefined ? {} : { input }),
    status,
    ...(output === null ? {} : { output }),
    ...(raw.outputTruncated === true ? { outputTruncated: true } : {}),
    ...(exitCode === null ? {} : { exitCode }),
  };
}

/** The store replaces complete snapshots. Never let a broken step erase previously committed history (167). */
export function parseBloodNativeChildren(
  raw: unknown,
): PersistedNativeChild[] | null {
  if (!isList(raw)) {
    return null;
  }
  const out: PersistedNativeChild[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      return null;
    }
    const childKey = readStr(item, "childKey");
    const name = readStr(item, "name");
    const { status, truncationReasons: reasons } = item;
    if (
      childKey === null ||
      name === null ||
      !isOneOf(status, childStatuses) ||
      !isList(reasons) ||
      !reasons.every((reason) =>
        isOneOf(reason, [
          "prefix_evicted",
          "session_gap",
          "step_limit",
          "size_limit",
        ]),
      ) ||
      !isList(item.steps) ||
      item.stepCount !== item.steps.length
    ) {
      return null;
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
      truncationReasons: [...reasons],
      steps,
      address: readStr(item, "address") ?? "",
      startedAt: readNum(item, "startedAt") ?? 0,
      updatedAt: readNum(item, "updatedAt") ?? 0,
    });
  }
  return out;
}
