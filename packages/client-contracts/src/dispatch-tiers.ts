import type { ThinkingLevel } from "./data";
import { type AgentRuntime, isAgentRuntime } from "./product";
import { isThinkingLevel } from "./thinking";

export const TASK_DISPATCH_TIERS = [
  "simple",
  "normal",
  "complex",
  "ultra",
] as const;
export type TaskDispatchTier = (typeof TASK_DISPATCH_TIERS)[number];

export interface TaskTierCandidate {
  readonly runtime: AgentRuntime;
  readonly model?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
}

export type TaskDispatchTiersConfig = Partial<
  Record<TaskDispatchTier, readonly TaskTierCandidate[]>
>;

/** The original draw. Later settings and manual changes never reroute a task. */
export interface TaskDispatch {
  readonly tier: TaskDispatchTier;
  readonly runtime: AgentRuntime;
  readonly model: string | null;
  readonly thinkingLevel: ThinkingLevel | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validCandidate(value: unknown): value is TaskTierCandidate {
  if (!record(value)) {
    return false;
  }
  const { runtime, model, thinkingLevel } = value;
  if (typeof runtime !== "string" || !isAgentRuntime(runtime)) {
    return false;
  }
  if (model !== undefined && model !== null) {
    if (typeof model !== "string" || /[\r\n\0]/u.test(model)) {
      return false;
    }
    const id = model.startsWith(`${runtime}:`)
      ? model.slice(runtime.length + 1)
      : model;
    if (
      !id.trim() ||
      id !== id.trim() ||
      (model.includes(":") && !model.startsWith(`${runtime}:`))
    ) {
      return false;
    }
  }
  return (
    thinkingLevel === undefined ||
    thinkingLevel === null ||
    (typeof thinkingLevel === "string" && isThinkingLevel(thinkingLevel))
  );
}

export function isTaskTierCandidate(
  entry: unknown,
): entry is TaskTierCandidate {
  return (
    validCandidate(entry) &&
    Object.keys(entry).every((field) =>
      ["runtime", "model", "thinkingLevel"].includes(field),
    )
  );
}

export function isTaskDispatch(value: unknown): value is TaskDispatch {
  return (
    record(value) &&
    TASK_DISPATCH_TIERS.some((tier) => tier === value.tier) &&
    value.model !== undefined &&
    value.thinkingLevel !== undefined &&
    validCandidate(value)
  );
}

export function isTaskDispatchTiers(
  value: unknown,
): value is TaskDispatchTiersConfig {
  return (
    record(value) &&
    Object.entries(value).every(
      ([key, entries]) =>
        TASK_DISPATCH_TIERS.some((tier) => tier === key) &&
        Array.isArray(entries) &&
        entries.every((entry: unknown) => isTaskTierCandidate(entry)),
    )
  );
}

export function configuredTiers(
  config: TaskDispatchTiersConfig,
): TaskDispatchTier[] {
  return TASK_DISPATCH_TIERS.filter((tier) => (config[tier]?.length ?? 0) > 0);
}
