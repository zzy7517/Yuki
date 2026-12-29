import type { RawEvent } from "../sessions/runtime-contracts";
import { isRecord, isStringArray } from "@yuki/json";

/** Check the record envelope before advancing the transport cursor. The
 * record's own sessionId can name a native child of the subscribed stream. */
export function isSessionRecord(value: unknown): value is RawEvent {
  if (
    !isRecord(value) ||
    !isRecord(value.body) ||
    typeof value.sessionId !== "string" ||
    value.sessionId === "" ||
    !isStringArray(value.agentPath) ||
    (value.spanId !== undefined && typeof value.spanId !== "string") ||
    typeof value.receivedAt !== "number" ||
    !Number.isFinite(value.receivedAt) ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 0
  ) {
    return false;
  }
  switch (value.kind) {
    case "frame":
      return (
        typeof value.body.type === "string" && Array.isArray(value.body.events)
      );
    case "request":
      return (
        typeof value.id === "string" &&
        typeof value.body.kind === "string" &&
        (value.direction === "toApp" || value.direction === "toRuntime")
      );
    case "response":
      return (
        typeof value.requestId === "string" &&
        typeof value.body.kind === "string"
      );
    default:
      return false;
  }
}

/** The daemon no longer has the records after `afterSeq`: the host must open the conversation again, not resume. */
export class GapError extends Error {
  constructor(
    readonly sessionId: string,
    readonly afterSeq: number,
    readonly earliestSeq: number | null,
  ) {
    super(
      `records after seq ${afterSeq} of session ${sessionId} are gone on the machine${earliestSeq === null ? "" : ` (earliest kept: ${earliestSeq})`}`,
    );
    this.name = "GapError";
  }
}
