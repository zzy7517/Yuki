import { isRecord as isPlainRecord } from "@yuki/json";
import type { RemoteProgram } from "../../ssh/remote";

export { isRecord as isPlainRecord } from "@yuki/json";

export const BLOOD_ENGINE_CAPABILITY = "session.engineV1";
export const BLOOD_ACP_ENV_CAPABILITY = "session.acpEnvV1";
export const BLOOD_COMMIT_BATCH_CAPABILITY = "session.commitBatchV1";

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

export function readNum(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function readStr(
  obj: Record<string, unknown>,
  key: string,
): string | null {
  const val = obj[key];
  return typeof val === "string" ? val : null;
}

export function readBool(
  obj: Record<string, unknown>,
  key: string,
): boolean | null {
  const val = obj[key];
  return typeof val === "boolean" ? val : null;
}

export function helloConnGenOf(program: RemoteProgram): number {
  const raw: unknown = program.hello.connGen;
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

export function parseBloodCapabilities(
  wire: unknown,
): BloodSessionCapabilities {
  const raw = isPlainRecord(wire) ? wire : {};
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

export function parseBloodRecoveryPlan(raw: unknown): BloodRecoveryPlan {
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
