import type { HostTool } from "@botiverse/oar/mcp";
import type { HostRuntimesReader } from "./discovery";
import {
  configuredTiers,
  type TaskDispatch,
  type TaskDispatchTier,
  type TaskDispatchTiersConfig,
  isAgentRuntime,
  isThinkingLevel,
} from "@yuki/client-contracts";
import { resolveAssignee } from "./assignee";
import { type Agents, scopedModel } from "../agents";
import type { Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";

type Input = Readonly<Record<string, unknown>>;
interface WorkerSelection {
  id: string;
  modelOverride?: string | undefined;
  dispatch?: TaskDispatch;
}

export type WorkerRuntime = (
  input: Input,
  projectId: string | null,
  proposer: string,
  leaderRole?: "global" | "cross_project" | undefined,
  parentMachineId?: string | undefined,
) => Promise<WorkerSelection | undefined>;

const tierHelp: Record<TaskDispatchTier, string> = {
  simple: "small edits, log checks or focused tests",
  normal: "routine features or bounded bug fixes",
  complex: "cross-module refactors or multi-step investigations",
  ultra: "critical architecture, concurrency or performance problems",
};

export const workerProperties = {
  machine: {
    type: "string",
    description:
      "Optional target machine id for a Git project. Subtasks in the same project inherit the parent machine.",
  },
  runtime: {
    type: "string",
    description:
      "Installed runtime on the project's machine (call list_host_runtimes to check). Do not combine with assignee.",
  },
  model: {
    type: "string",
    description: "Model id for this task, optionally prefixed by runtime:",
  },
  thinkingLevel: {
    type: "string",
    description: "Reasoning effort supported by that model",
  },
  skills: {
    type: "array",
    items: { type: "string" },
    description:
      "Names of installed skills for this task only. No installation or permission changes.",
  },
};

/** Apply a fresh schema to the original tools, preserving handlers and role checks. */
export function dispatchToolsFor(
  tools: readonly HostTool[],
  tiers: readonly TaskDispatchTier[],
): readonly HostTool[] {
  if (tiers.length === 0) {
    return tools;
  }
  const tier = {
    type: "string",
    enum: tiers,
    description: `Choose by task difficulty. Omit assignee, runtime, model and thinkingLevel. ${tiers.map((key) => `${key}: ${tierHelp[key]}`).join(". ")}`,
  };
  return tools.map((tool) => {
    if (tool.name !== "draft_task" && tool.name !== "create_subtask") {
      return tool;
    }
    const { properties } = tool.inputSchema;
    if (properties === null || typeof properties !== "object") {
      return tool;
    }
    return {
      ...tool,
      description: `${tool.description ?? ""} For automatic Worker selection, pass tier based on the difficulty of this task.`,
      inputSchema: { ...tool.inputSchema, properties: { ...properties, tier } },
    };
  });
}

export function dispatchText(dispatch: TaskDispatch): string {
  return `tier=${dispatch.tier} → runtime=${dispatch.runtime}, model=${dispatch.model ?? "default"}, thinkingLevel=${dispatch.thinkingLevel ?? "default"}`;
}

export function withSkills(description: string, input: Input): string {
  const skills = input.skills;
  if (skills === undefined) return description;
  if (
    !Array.isArray(skills) ||
    !skills.every(
      (item) => typeof item === "string" && item.trim() && !/[\r\n]/.test(item),
    )
  )
    throw new Error("skills must be a list of skill names");
  const names = [...new Set(skills.map((item) => item.trim()))];
  return names.length
    ? description + "\n\nUse these skills for this task: " + names.join(", ")
    : description;
}

function invalidTier(config: TaskDispatchTiersConfig): Error {
  return new Error(
    `Invalid or unconfigured tier. Configured tiers: ${configuredTiers(config).join(", ") || "none"}`,
  );
}

function requestedTier(
  input: Input,
  config: TaskDispatchTiersConfig,
): TaskDispatchTier {
  if (
    ["assignee", "runtime", "model", "thinkingLevel"].some(
      (key) => input[key] !== undefined,
    )
  ) {
    throw new Error(
      "Choose only one of tier, assignee, or explicit runtime/model/thinkingLevel.",
    );
  }
  const tier = configuredTiers(config).find((key) => key === input.tier);
  if (!tier) {
    throw invalidTier(config);
  }
  return tier;
}

function modelId(
  runtime: string,
  model: string | null | undefined,
): string | null {
  if (model === undefined || model === null) {
    return null;
  }
  return model.includes(":") ? model : `${runtime}:${model}`;
}

export function workerRuntime(
  bindings: Pick<RuntimeBindings, "has" | "resolve">,
  agents: Pick<Agents, "get" | "list" | "require">,
  projects: Pick<Projects, "get">,
  primaryMachineId?: string | undefined,
  routing?: {
    read: () => TaskDispatchTiersConfig;
    hostRuntimes: HostRuntimesReader;
    random?: () => number;
  },
): WorkerRuntime {
  const machineOf = (agent: { machineId: string | null }): string | null =>
    agent.machineId ?? primaryMachineId ?? null;
  return async (
    input,
    projectId,
    proposer,
    leaderRole,
    parentMachineId,
  ): Promise<WorkerSelection | undefined> => {
    const tier =
      input.tier === undefined
        ? undefined
        : requestedTier(input, routing?.read() ?? {});
    if (typeof input.assignee === "string" && input.assignee.trim()) {
      if (input.runtime !== undefined || input.thinkingLevel !== undefined)
        throw new Error("Use either a runtime configuration or an assignee.");
      if (input.model === undefined) {
        return undefined;
      }
      const id = resolveAssignee(input.assignee, agents);
      if (!id || bindings.has(id))
        throw new Error(
          "Use either a runtime or a named assignee to configure this model.",
        );
      const named = agents.require(id);
      const raw = typeof input.model === "string" ? input.model.trim() : "";
      if (!raw) throw new Error("Invalid model");
      return {
        id,
        modelOverride: scopedModel(named, modelId(named.runtime, raw)),
      };
    }
    const project = projectId ? projects.get(projectId) : undefined;
    const requestedMachine =
      typeof input.machine === "string" && input.machine.trim() !== ""
        ? input.machine.trim()
        : undefined;
    const targetMachineId =
      project?.mode === "git"
        ? (parentMachineId ??
          requestedMachine ??
          project.machineConfigs[0]?.machineId ??
          project.checkouts[0]?.machineId ??
          null)
        : (project?.machineId ?? null);
    const machineDefaultAgent =
      project?.mode === "git" && targetMachineId !== null
        ? (project.machineConfigs.find(
            (one) => one.machineId === targetMachineId,
          )?.defaultAgentId ?? null)
        : null;
    const base = machineDefaultAgent ?? proposer;
    const override = ["runtime", "model", "thinkingLevel", "machine"].some(
      (key) => input[key] !== undefined,
    );
    // Without a runtime override or runtime-binding proposer, a same-machine dispatch uses the
    // proposing agent (or machine default) directly; cross-machine dispatch requires an explicit
    // runtime or assignee.
    if (!tier && !override && !bindings.has(base)) {
      const defaults = agents.get(base);
      const defaultMachine = defaults ? machineOf(defaults) : null;
      if (
        project !== undefined &&
        targetMachineId === null &&
        project.mode === "git"
      )
        throw new Error(
          `Project "${project.name}" has no machine checkout bound yet. Bind or clone a directory on a machine in Yuki first.`,
        );
      if (
        project !== undefined &&
        defaultMachine !== null &&
        targetMachineId !== null &&
        defaultMachine !== targetMachineId
      )
        throw new Error(
          "Choose a runtime on the project's machine (call list_host_runtimes) or a named assignee before dispatching.",
        );
      return leaderRole ? { id: base } : undefined;
    }
    if (!project || project.kind !== "project" || project.archived)
      throw new Error("Choose an active project for the Worker.");
    if (targetMachineId === null)
      throw new Error(
        `Project "${project.name}" has no machine checkout bound yet. Bind or clone a directory on a machine in Yuki first.`,
      );
    const bind = async (
      runtime: TaskDispatch["runtime"],
      model: string | null,
      thinkingLevel: TaskDispatch["thinkingLevel"],
    ): Promise<WorkerSelection> => {
      const agent = await bindings.resolve({
        runtime,
        machineId: targetMachineId,
        model,
        thinkingLevel,
      });
      const latest = projects.get(project.id);
      if (!latest || latest.archived) {
        throw new Error("Project changed. Retry the task.");
      }
      return {
        id: agent.id,
        ...(tier ? { dispatch: { tier, runtime, model, thinkingLevel } } : {}),
      };
    };
    if (tier && routing) {
      const rows = await routing.hostRuntimes(targetMachineId);
      // Discovery may wait on SSH. Draw from the choices at the time of selection.
      const current = routing.read();
      const candidates = current[tier];
      if (!candidates || candidates.length === 0) {
        throw invalidTier(current);
      }
      const available = new Set(
        rows.filter((row) => row.status === "available").map((row) => row.id),
      );
      const usable = candidates.filter((candidate) =>
        available.has(candidate.runtime),
      );
      if (usable.length === 0) {
        throw new Error(
          `No usable Worker for tier ${tier} on machine ${targetMachineId}. Configured runtimes: ${[...new Set(candidates.map((candidate) => candidate.runtime))].join(", ")}. Available: ${[...available].join(", ") || "none"}.`,
        );
      }
      const picked =
        usable[Math.floor((routing.random ?? Math.random)() * usable.length)];
      if (!picked) {
        throw new Error("Could not select a Worker.");
      }
      const { runtime, model, thinkingLevel } = picked;
      return bind(runtime, modelId(runtime, model), thinkingLevel ?? null);
    }
    const defaults = agents.require(base);
    const defaultMachine = machineOf(defaults);
    if (
      defaultMachine !== null &&
      defaultMachine !== targetMachineId &&
      input.runtime === undefined
    )
      throw new Error(
        "Choose a runtime on the project's machine (call list_host_runtimes) or a named assignee before dispatching.",
      );
    const read = (key: string) => {
      const value = input[key];
      if (value === undefined) return;
      if (typeof value !== "string" || !value.trim())
        throw new Error("Invalid " + key);
      return value.trim();
    };
    const runtime = read("runtime") ?? defaults.runtime;
    if (!isAgentRuntime(runtime)) throw new Error("Unknown runtime");
    const useDefault =
      runtime === defaults.runtime && defaultMachine === targetMachineId;
    const model =
      modelId(runtime, read("model")) ?? (useDefault ? defaults.model : null);
    const thinkingLevel =
      read("thinkingLevel") ??
      (useDefault && model === defaults.model ? defaults.thinkingLevel : null);
    if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel))
      throw new Error("Unknown thinking level");
    return bind(runtime, model, thinkingLevel);
  };
}
