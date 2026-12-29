import type { GoalSetOptions, InputImage } from "@yuki/runtimes";
import { ErrorCode, type ControlCommand } from "@yuki/remote-protocol";
import { RemoteRefusal, type RemoteProgram } from "../../ssh/remote";
import { executeGoalCommand, parseGoalObjective } from "../commands";
import { Unavailable, type SteerAttempt } from "../live";
import type { SessionRecord } from "../store";
import {
  type BloodSessionCapabilities,
  isPlainRecord,
  readNum,
  readStr,
} from "./wire";

const ACP_CONTROL_TIMEOUT_MS = 15_000;

export interface DriverTarget {
  program: RemoteProgram;
  connGen: number;
  nativeId: string;
  turnId: string | undefined;
}

interface ControlHost {
  target(record: SessionRecord): DriverTarget | null;
  capabilitiesOf(sessionId: string): BloodSessionCapabilities | undefined;
  onStateChange?: ((sessionId: string) => void) | undefined;
}

export interface BloodGoalState {
  readonly objective: string;
  readonly status?: string | undefined;
  readonly tokenBudget?: number | undefined;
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

function goalRoute(
  features: Readonly<Record<string, unknown>>,
  action: string,
): unknown {
  if (isPlainRecord(features.goalRoutes)) {
    return features.goalRoutes[action];
  }
  // A running broker may predate goalRoutes. Its negotiated flags are per transport.
  if (features[`promptActions.${action}`] === true) {
    return "prompt";
  }
  return features[`controlActions.${action}`] === true ? "control" : undefined;
}

/** Owns only outstanding Host calls and the last goal snapshot confirmed by the broker. */
export class BloodControls {
  readonly #goals = new Map<string, BloodGoalState | null>();
  readonly #pending = new Set<{
    sessionId: string;
    turnId: string | undefined;
    end(): void;
  }>();

  constructor(private readonly host: ControlHost) {}

  goalOf(sessionId: string): BloodGoalState | null {
    return this.#goals.get(sessionId) ?? null;
  }

  observeGoal(sessionId: string, raw: unknown): void {
    this.#goals.set(sessionId, parseBloodGoal(raw));
  }

  end(sessionId?: string, turnId?: string): void {
    if (sessionId === undefined) {
      this.#goals.clear();
    } else if (turnId === undefined) {
      this.#goals.delete(sessionId);
    }
    for (const control of this.#pending) {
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
    target: DriverTarget,
    sessionId: string,
    op: "steer" | "cancelSubagent",
    args: Record<string, unknown> & { turnId: string | undefined },
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    const { program, nativeId, connGen } = target;
    const receipt = Promise.withResolvers<string>();
    let ended = false;
    const end = (): void => {
      ended = true;
      receipt.resolve("unknown");
    };
    const pending = { sessionId, turnId: args.turnId, end };
    this.#pending.add(pending);
    const timer = setTimeout(end, ACP_CONTROL_TIMEOUT_MS);
    // The RPC response and notification can arrive in the same socket read.
    const early = new Map<string, string>();
    let requestId: string | null = null;
    const off = program.on("session.controlResult", (params) => {
      if (
        ended ||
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
      const reply = await program.requestBlood(
        "session.control",
        { sessionId: nativeId, op, args },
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
      this.#pending.delete(pending);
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
    const target = this.host.target(record);
    if (target === null) {
      return false;
    }
    const args = {
      input: text,
      turnId: target.turnId,
      ...(attempt === undefined
        ? {}
        : { options: { inputId: attempt.inputId } }),
    };
    if (this.host.capabilitiesOf(record.id)?.features?.steering === true) {
      return this.#acpControl(target, record.id, "steer", args, attempt);
    }
    const reply: unknown = await target.program.control({
      sessionId: target.nativeId,
      op: "steer",
      args,
    });
    if (!isPlainRecord(reply)) {
      return false;
    }
    const accepted = reply.kind === "accepted";
    if (typeof reply.requestId === "string") {
      attempt?.receipt(reply.requestId, accepted ? "accepted" : "rejected");
    }
    return accepted;
  }

  async #controlGoal(
    record: SessionRecord,
    command: ControlCommand<"goalRead" | "goalSet" | "goalClear">,
  ): Promise<BloodGoalState | null> {
    const target = this.host.target(record);
    if (target === null) {
      throw new Unavailable("Blood session engine unavailable");
    }
    const reply: unknown = await target.program.control({
      sessionId: target.nativeId,
      ...command,
    });
    const parsed = isPlainRecord(reply) ? reply : {};
    if (readStr(parsed, "kind") !== "accepted") {
      throw new Unavailable(
        readStr(parsed, "reason") ?? "Goal command rejected",
      );
    }
    const goal = parseBloodGoal(parsed.goal);
    if ((parsed.goal !== null || command.op === "goalSet") && goal === null) {
      throw new Unavailable("Missing native goal snapshot");
    }
    const live = this.host.target(record);
    if (
      live?.program !== target.program ||
      live.nativeId !== target.nativeId ||
      live.connGen !== target.connGen
    ) {
      throw new Unavailable("Session changed during goal command");
    }
    this.#goals.set(record.id, goal);
    this.host.onStateChange?.(record.id);
    return goal;
  }

  async setGoal(
    record: SessionRecord,
    options: GoalSetOptions,
  ): Promise<boolean> {
    try {
      await this.#controlGoal(record, { op: "goalSet", args: { options } });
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
    const features = this.host.capabilitiesOf(record.id)?.features;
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
        throw new Unavailable("ACP goal actions do not support token budgets");
      }
      const route = goalRoute(features, action);
      if (route === "prompt") {
        return { objective: trimmed, goalAction: action };
      }
      const target = route === "control" ? this.host.target(record) : null;
      if (target !== null) {
        const reply = await target.program.requestBlood("session.control", {
          sessionId: target.nativeId,
          op: "goal",
          args: {
            action,
            objective: trimmed,
            turnId: target.turnId,
          },
        });
        if (isPlainRecord(reply) && reply.kind === "accepted") {
          return { controlText: "Goal change requested." };
        }
      }
      return { controlText: "Unsupported goal action." };
    }
    return executeGoalCommand(
      trimmed,
      {
        read: this.readGoal.bind(this, record),
        set: async (options) => {
          await this.#controlGoal(record, { op: "goalSet", args: { options } });
        },
        clear: async () => {
          await this.#controlGoal(record, { op: "goalClear" });
        },
      },
      "No active goal.",
    );
  }

  /** Stop one running native child task on Blood `SessionChildren`. */
  async stopTask(record: SessionRecord, taskId: string): Promise<boolean> {
    const target = this.host.target(record);
    if (target === null) {
      return false;
    }
    try {
      if (
        this.host.capabilitiesOf(record.id)?.features?.["subagents.cancel"] ===
        true
      ) {
        return await this.#acpControl(target, record.id, "cancelSubagent", {
          taskId,
          turnId: target.turnId,
        });
      }
      const reply: unknown = await target.program.control({
        sessionId: target.nativeId,
        op: "stopTask",
        args: { value: taskId },
      });
      return isPlainRecord(reply) && reply.kind === "accepted";
    } catch {
      return false;
    }
  }
}
