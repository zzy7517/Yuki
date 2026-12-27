import type { ThinkingLevel } from "./data";
import { type AgentRuntime, isAgentRuntime } from "./agent-runtime";
import { isThinkingLevel } from "./thinking";

export const TASK_DISPATCH_TIERS = [
  "simple",
  "normal",
  "complex",
  "ultra",
] as const;
export type TaskDispatchTier = (typeof TASK_DISPATCH_TIERS)[number];

/** Upper bound on the optional custom tier-selection prompt shown to dispatchers. */
export const TASK_DISPATCH_PROMPT_MAX_LENGTH = 2000;

export function isTaskDispatchPrompt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= TASK_DISPATCH_PROMPT_MAX_LENGTH &&
    !/\0/u.test(value)
  );
}

export interface TaskTierRuntimeCandidate {
  readonly runtime: AgentRuntime;
  readonly model?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  /** Optional isolated account profile id on the target machine; null/absent uses host default. */
  readonly profileId?: string | null;
}

export interface TaskTierAgentCandidate {
  readonly agentId: string;
}

export type TaskTierCandidate =
  | TaskTierRuntimeCandidate
  | TaskTierAgentCandidate;

export type TaskDispatchTiersConfig = Partial<
  Record<TaskDispatchTier, readonly TaskTierCandidate[]>
>;

/** Per-machine dispatch routing tables keyed by `machineId`. */
export type TaskDispatchTiersByHost = Record<string, TaskDispatchTiersConfig>;

/** A saved agent or immutable runtime binding on its machine, or a dispatch tier. */
export type DefaultBugReviewer =
  | { agentId: string }
  | { tier: TaskDispatchTier };

/** Per-machine default bug reviewer keyed by `machineId`. `null` means automatic selection. */
export type DefaultBugReviewerByHost = Record<
  string,
  DefaultBugReviewer | null
>;

/** The original draw. Later settings and manual changes never reroute a task. */
export interface TaskDispatch {
  readonly tier: TaskDispatchTier;
  readonly runtime: AgentRuntime;
  readonly model: string | null;
  readonly thinkingLevel: ThinkingLevel | null;
  /** Optional isolated account profile id selected at draw time. */
  readonly profileId?: string | null;
  /** Present when the draw selected a named agent candidate. */
  readonly agentId?: string;
  /** Snapshot of the named agent's display name at draw time. */
  readonly agentName?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value === value.trim() &&
    !/[\r\n\0]/u.test(value)
  );
}

function validRuntimeCandidate(
  value: unknown,
): value is TaskTierRuntimeCandidate {
  if (!record(value)) {
    return false;
  }
  const { runtime, model, thinkingLevel, profileId } = value;
  if (typeof runtime !== "string" || !isAgentRuntime(runtime)) {
    return false;
  }
  if (profileId !== undefined && profileId !== null && !validId(profileId)) {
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

export function isTaskTierRuntimeCandidate(
  entry: unknown,
): entry is TaskTierRuntimeCandidate {
  return (
    validRuntimeCandidate(entry) &&
    Object.keys(entry).every((field) =>
      ["runtime", "model", "thinkingLevel", "profileId"].includes(field),
    )
  );
}

export function isTaskTierAgentCandidate(
  entry: unknown,
): entry is TaskTierAgentCandidate {
  return (
    record(entry) && Object.keys(entry).length === 1 && validId(entry.agentId)
  );
}

export function isTaskTierCandidate(
  entry: unknown,
): entry is TaskTierCandidate {
  return isTaskTierRuntimeCandidate(entry) || isTaskTierAgentCandidate(entry);
}

export function isTaskDispatch(value: unknown): value is TaskDispatch {
  if (
    !record(value) ||
    !TASK_DISPATCH_TIERS.some((tier) => tier === value.tier) ||
    value.model === undefined ||
    value.thinkingLevel === undefined ||
    !validRuntimeCandidate(value)
  ) {
    return false;
  }
  if (value.agentId !== undefined && !validId(value.agentId)) {
    return false;
  }
  if (
    value.agentName !== undefined &&
    (typeof value.agentName !== "string" ||
      !value.agentName.trim() ||
      /[\r\n\0]/u.test(value.agentName))
  ) {
    return false;
  }
  return Object.keys(value).every((field) =>
    [
      "tier",
      "runtime",
      "model",
      "thinkingLevel",
      "profileId",
      "agentId",
      "agentName",
    ].includes(field),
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

export function isTaskDispatchTiersByHost(
  value: unknown,
): value is TaskDispatchTiersByHost {
  return (
    record(value) &&
    Object.entries(value).every(
      ([machineId, config]) =>
        validId(machineId) && isTaskDispatchTiers(config),
    )
  );
}

export function isDefaultBugReviewer(
  value: unknown,
): value is DefaultBugReviewer {
  if (!record(value) || Object.keys(value).length !== 1) {
    return false;
  }
  if ("agentId" in value) {
    return validId(value.agentId);
  }
  return (
    "tier" in value && TASK_DISPATCH_TIERS.some((tier) => tier === value.tier)
  );
}

export function isDefaultBugReviewerByHost(
  value: unknown,
): value is DefaultBugReviewerByHost {
  return (
    record(value) &&
    Object.entries(value).every(
      ([machineId, choice]) =>
        validId(machineId) && (choice === null || isDefaultBugReviewer(choice)),
    )
  );
}

export function configuredTiers(
  config: TaskDispatchTiersConfig,
): TaskDispatchTier[] {
  return TASK_DISPATCH_TIERS.filter((tier) => (config[tier]?.length ?? 0) > 0);
}

/**
 * Resolve the effective dispatch tiers for a given machine.
 * An explicit per-host entry (even `{}`) wins; otherwise falls back to legacy global `dispatchTiers`.
 */
export function dispatchTiersForMachine(
  settings:
    | {
        readonly dispatchTiers?: TaskDispatchTiersConfig | undefined;
        readonly dispatchTiersByHost?: TaskDispatchTiersByHost | undefined;
      }
    | undefined,
  machineId: string | undefined,
): TaskDispatchTiersConfig {
  if (!settings) {
    return {};
  }
  if (
    machineId !== undefined &&
    machineId !== "" &&
    settings.dispatchTiersByHost &&
    Object.hasOwn(settings.dispatchTiersByHost, machineId)
  ) {
    return settings.dispatchTiersByHost[machineId] ?? {};
  }
  return settings.dispatchTiers ?? {};
}

/**
 * Resolve the effective default Bug Review preference for a given machine.
 * An explicit per-host entry (including `null` for Automatic) wins; otherwise falls back to legacy
 * global `defaultBugReviewer`, filtering cross-machine agents and tiers not configured on this machine.
 */
export function defaultBugReviewerForMachine(
  settings:
    | {
        readonly dispatchTiers?: TaskDispatchTiersConfig | undefined;
        readonly dispatchTiersByHost?: TaskDispatchTiersByHost | undefined;
        readonly defaultBugReviewer?: DefaultBugReviewer | null | undefined;
        readonly defaultBugReviewerByHost?:
          | DefaultBugReviewerByHost
          | undefined;
      }
    | undefined,
  machineId: string | undefined,
  agentMachineId?: (agentId: string) => string | undefined,
): DefaultBugReviewer | null {
  if (!settings) {
    return null;
  }
  if (
    machineId !== undefined &&
    machineId !== "" &&
    settings.defaultBugReviewerByHost &&
    Object.hasOwn(settings.defaultBugReviewerByHost, machineId)
  ) {
    return settings.defaultBugReviewerByHost[machineId] ?? null;
  }
  const legacy = settings.defaultBugReviewer ?? null;
  if (!legacy) {
    return null;
  }
  if (machineId === undefined || machineId === "") {
    return legacy;
  }
  if ("tier" in legacy) {
    const tiers = dispatchTiersForMachine(settings, machineId);
    return (tiers[legacy.tier]?.length ?? 0) > 0 ? legacy : null;
  }
  if (!agentMachineId) {
    return legacy;
  }
  return agentMachineId(legacy.agentId) === machineId ? legacy : null;
}
