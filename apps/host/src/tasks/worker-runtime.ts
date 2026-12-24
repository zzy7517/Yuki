import { isAgentRuntime, isThinkingLevel } from "@yuki/client-contracts";
import { resolveAssignee } from "./assignee";
import { type Agents, scopedModel } from "../agents";
import type { Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";

type Input = Readonly<Record<string, unknown>>;
export type WorkerRuntime = (
  input: Input,
  projectId: string | null,
  proposer: string,
  leaderRole?: "global" | "cross_project" | undefined,
  parentMachineId?: string | undefined,
) => Promise<{ id: string; modelOverride?: string | undefined } | undefined>;
export const workerProperties = {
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

export function workerRuntime(
  bindings: RuntimeBindings,
  agents: Agents,
  projects: Pick<Projects, "get">,
  primaryMachineId?: string | undefined,
): WorkerRuntime {
  const machineOf = (agent: { machineId: string | null }): string | null =>
    agent.machineId ?? primaryMachineId ?? null;
  return async (input, projectId, proposer, leaderRole, parentMachineId) => {
    const override = ["runtime", "model", "thinkingLevel", "machine"].some(
      (key) => input[key] !== undefined,
    );
    if (typeof input.assignee === "string" && input.assignee.trim()) {
      if (input.runtime !== undefined || input.thinkingLevel !== undefined)
        throw new Error("Use either a runtime configuration or an assignee.");
      if (input.model === undefined) return;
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
        modelOverride: scopedModel(
          named,
          raw.includes(":") ? raw : named.runtime + ":" + raw,
        ),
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
    // Without a runtime override or runtime-binding proposer, a same-machine dispatch uses the
    // proposing agent (or machine default) directly; cross-machine dispatch requires an explicit
    // runtime or assignee.
    if (!override && !bindings.has(base)) {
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
    const raw = read("model");
    const model = raw
      ? raw.includes(":")
        ? raw
        : runtime + ":" + raw
      : useDefault
        ? defaults.model
        : null;
    const thinkingLevel =
      read("thinkingLevel") ??
      (useDefault && model === defaults.model ? defaults.thinkingLevel : null);
    if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel))
      throw new Error("Unknown thinking level");
    const agent = await bindings.resolve({
      runtime,
      machineId: targetMachineId,
      model,
      thinkingLevel,
    });
    const latest = projects.get(project.id);
    if (!latest || latest.archived)
      throw new Error("Project changed. Retry the task.");
    return { id: agent.id };
  };
}
