/**
 * Which thinking levels an agent can be set to: one rule for every picker (desktop client, phone,
 * TUI) and for the host when it saves an agent.
 *
 * Levels come from the machine's model list in the runtime's spelling.
 * What is not known (no declaration, a machine that is offline, a list that has not come back) is
 * not "none": the picker offers the five levels every model has been offered so far, and the level
 * is passed on as it is.
 */
import type { ThinkingLevel } from "./data";
import type {
  AgentRuntime,
  AgentRuntimeInfo,
  AgentRuntimeModel,
} from "./agent-runtime";

/** Every thinking level an agent can be set to, lowest first. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const satisfies readonly ThinkingLevel[];

/**
 * What a picker offers for a model whose levels are not known: the five levels every model has
 * been offered so far, and no more — a level beyond them is one most models refuse.
 */
export const FALLBACK_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
] as const satisfies readonly ThinkingLevel[];

/** Whether a string is a thinking level. */
export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

/** No setting means only the default. An unknown setting still allows the fallback levels. */
type ThinkingBasis = "declared" | "none" | "unknown";

export interface ModelThinking {
  basis: ThinkingBasis;
  /** What a picker offers besides the model's default, lowest first. */
  levels: readonly ThinkingLevel[];
}

const UNKNOWN: ModelThinking = { basis: "unknown", levels: FALLBACK_LEVELS };

/**
 * An external runtime's model's levels: the ones it lists, `off` where it lists `none` (or `off`),
 * which is what the runtime is sent for it (`effortFor` in the runtime packages). A model
 * the list does not hold, or one whose levels the runtime could not say, is unknown.
 */
function runtimeModelThinking(
  model: Pick<AgentRuntimeModel, "efforts" | "effortsUnknown"> | undefined,
): ModelThinking {
  if (model === undefined || model.effortsUnknown === true) {
    return UNKNOWN;
  }
  if (model.efforts.length === 0) {
    return { basis: "none", levels: [] };
  }
  const levels = THINKING_LEVELS.filter((level) =>
    level === "off"
      ? model.efforts.includes("none") || model.efforts.includes("off")
      : model.efforts.includes(level),
  );
  // A runtime whose words are unrecognized: its levels cannot be named here, so nothing is known.
  return levels.length === 0 ? UNKNOWN : { basis: "declared", levels };
}

/** What the levels of an agent's model are looked up in. Absent parts are not known. */
export interface ThinkingCatalog {
  /** The external runtimes of the agent's machine: undefined or null while not known. */
  runtimes?:
    | readonly Pick<AgentRuntimeInfo, "id" | "status" | "models">[]
    | null
    | undefined;
}

/** The model is stored as `runtime:id` or null for the runtime's default. */
export function agentThinking(
  runtime: AgentRuntime,
  model: string | null | undefined,
  catalog: ThinkingCatalog,
): ModelThinking {
  const value = model?.trim() ?? "";
  const info = catalog.runtimes?.find((entry) => entry.id === runtime);
  if (info === undefined || info.status !== "available") {
    return UNKNOWN;
  }
  const id = value.startsWith(`${runtime}:`)
    ? value.slice(runtime.length + 1)
    : value;
  return runtimeModelThinking(
    id === ""
      ? info.models.find((entry) => entry.default)
      : info.models.find((entry) => entry.id === id),
  );
}

/**
 * Whether a model takes a level: `supported`, `unsupported` (its levels are known and this is not
 * one), or `unknown` (they are not; the level is passed on as it is and the model decides).
 */
type LevelSupport = "supported" | "unsupported" | "unknown";

export function levelSupport(
  thinking: ModelThinking,
  level: ThinkingLevel,
): LevelSupport {
  if (thinking.levels.includes(level)) {
    return "supported";
  }
  return thinking.basis === "unknown" ? "unknown" : "unsupported";
}

/**
 * The level to keep when the model changes: the old one when the new model takes it (or its
 * levels are not known), else the model's default (`null`).
 */
export function keptLevel(
  thinking: ModelThinking,
  level: ThinkingLevel | null,
): ThinkingLevel | null {
  if (level === null) {
    return null;
  }
  return levelSupport(thinking, level) === "unsupported" ? null : level;
}
