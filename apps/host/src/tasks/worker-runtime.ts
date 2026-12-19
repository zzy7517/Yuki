import { isAgentRuntime, isThinkingLevel } from "@eta/client-contracts";
import type { Agents } from "../agents";
import type { Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";

type Input = Readonly<Record<string, unknown>>;
export type WorkerRuntime = (
  input: Input,
  projectId: string | null,
  proposer: string,
) => Promise<string | undefined>;
export const workerProperties = {
  runtime: {
    type: "string",
    description:
      "Optional installed runtime on the project's machine. Omit for the project default. Do not combine with assignee.",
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
): WorkerRuntime {
  return async (input, projectId, proposer) => {
    const override = ["runtime", "model", "thinkingLevel"].some(
      (key) => input[key] !== undefined,
    );
    if (typeof input.assignee === "string" && input.assignee.trim()) {
      if (override)
        throw new Error(
          "Use either a runtime configuration or a legacy assignee.",
        );
      return;
    }
    const project = projectId ? projects.get(projectId) : undefined;
    const base = project?.leaderAgentId ?? proposer;
    // An existing named chat can still dispatch to its previous executor.
    if (!override && !bindings.has(base) && !bindings.has(proposer)) return;
    if (!project || project.kind !== "project" || project.archived)
      throw new Error("Choose an active project for the Worker.");
    const defaults = agents.require(base);
    if (
      defaults.machineId &&
      defaults.machineId !== project.machineId &&
      input.runtime === undefined
    )
      throw new Error(
        "Choose a runtime on the project's machine before dispatching.",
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
      runtime === defaults.runtime && defaults.machineId === project.machineId;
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
      machineId: project.machineId,
      model,
      thinkingLevel,
    });
    const latest = projects.get(project.id);
    if (
      !latest ||
      latest.archived ||
      latest.leaderAgentId !== project.leaderAgentId
    )
      throw new Error("Project changed. Retry the task.");
    return agent.id;
  };
}
