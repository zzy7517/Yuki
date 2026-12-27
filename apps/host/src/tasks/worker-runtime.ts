import type { HostTool } from "@botiverse/oar/mcp";
import type { HostRuntimesReader } from "./discovery";
import {
  configuredTiers,
  TASK_DISPATCH_TIERS,
  type DefaultBugReviewer,
  type TaskDispatch,
  type TaskDispatchTier,
  type TaskDispatchTiersConfig,
  isAgentRuntime,
  isThinkingLevel,
  type TaskBugReviewSpec,
  type AgentView,
} from "@yuki/client-contracts";

import { type AgentSnapshot, type Agents, scopedModel } from "../agents";
import { resolveAssignee } from "./assignee";

import type { Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";

type Input = Readonly<Record<string, unknown>>;
export interface WorkerSelection {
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
  customPrompt?: string,
): readonly HostTool[] {
  if (tiers.length === 0) {
    return tools;
  }
  const trimmed = customPrompt?.trim() ?? "";
  const guidance =
    trimmed.length > 0
      ? trimmed
      : tiers.map((key) => `${key}: ${tierHelp[key]}`).join(". ");
  const tier = {
    type: "string",
    enum: tiers,
    description: `Choose by task difficulty. Omit assignee, runtime, model and thinkingLevel. ${guidance}`,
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
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...properties,
          tier,
          bug_review: {
            ...bugReviewProperty,
            properties: { ...bugReviewProperty.properties, tier },
          },
        },
      },
    };
  });
}

export function dispatchText(dispatch: TaskDispatch): string {
  const runtime = `runtime=${dispatch.runtime}, model=${dispatch.model ?? "default"}, thinkingLevel=${dispatch.thinkingLevel ?? "default"}`;
  return dispatch.agentName !== undefined && dispatch.agentName !== ""
    ? `tier=${dispatch.tier} → agent=${dispatch.agentName} (${runtime})`
    : `tier=${dispatch.tier} → ${runtime}`;
}

export function withSkills(description: string, input: Input): string {
  const skills = input.skills;
  if (skills === undefined) {
    return description;
  }
  if (
    !Array.isArray(skills) ||
    !skills.every(
      (item) =>
        typeof item === "string" && item.trim() && !/[\r\n]/u.test(item),
    )
  ) {
    throw new Error("skills must be a list of skill names");
  }
  const names = [...new Set(skills.map((item) => item.trim()))];
  return names.length
    ? `${description}\n\nUse these skills for this task: ${names.join(", ")}`
    : description;
}

function invalidTier(config: TaskDispatchTiersConfig): Error {
  return new Error(
    `Invalid or unconfigured tier. Configured tiers: ${configuredTiers(config).join(", ") || "none"}`,
  );
}

function assertExclusiveTier(input: Input): void {
  if (
    ["assignee", "runtime", "model", "thinkingLevel"].some(
      (key) => input[key] !== undefined,
    )
  ) {
    throw new Error(
      "Choose only one of tier, assignee, or explicit runtime/model/thinkingLevel.",
    );
  }
}

function requestedTier(
  input: Input,
  config: TaskDispatchTiersConfig,
): TaskDispatchTier {
  assertExclusiveTier(input);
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

interface Routing {
  read: (machineId?: string) => TaskDispatchTiersConfig;
  hostRuntimes: HostRuntimesReader;
  random?: () => number;
}

interface ResolvedTierChoice {
  readonly runtime: TaskDispatch["runtime"];
  readonly model: string | null;
  readonly thinkingLevel: TaskDispatch["thinkingLevel"];
  readonly profileId?: string | null;
  readonly agentId?: string;
  readonly agentName?: string;
}

async function drawTier(
  routing: Routing,
  agents: Pick<Agents, "get">,
  bindings: Pick<RuntimeBindings, "has">,
  primaryMachineId: string | undefined,
  targetMachineId: string,
  tier: TaskDispatchTier,
  main?: Pick<AgentSnapshot, "id" | "runtime" | "model">,
): Promise<TaskDispatch> {
  const rows = await routing.hostRuntimes(targetMachineId);
  // Discovery may wait on SSH. Draw from the choices at the time of selection.
  const current = routing.read(targetMachineId);
  const candidates = current[tier];
  if (!candidates || candidates.length === 0) {
    throw invalidTier(current);
  }
  const available = new Set(
    rows.filter((row) => row.status === "available").map((row) => row.id),
  );
  const installed = new Set(
    rows
      .filter(
        (row) => row.status === "available" || row.status === "unauthenticated",
      )
      .map((row) => row.id),
  );
  const availableChoices: ResolvedTierChoice[] = [];
  const configuredDescriptions = new Set<string>();
  for (const candidate of candidates) {
    if ("agentId" in candidate) {
      const agent = agents.get(candidate.agentId);
      if (!agent) {
        configuredDescriptions.add(`agent:${candidate.agentId}(deleted)`);
        continue;
      }
      configuredDescriptions.add(`${agent.name}(${agent.runtime})`);
      const agentMachine = agent.machineId ?? primaryMachineId ?? null;
      if (
        agent.systemRole ||
        (agentMachine !== null && agentMachine !== targetMachineId) ||
        !isAgentRuntime(agent.runtime)
      ) {
        continue;
      }
      const runtimeUsable =
        available.has(agent.runtime) ||
        (Boolean(agent.profileId) && installed.has(agent.runtime));
      if (!runtimeUsable) {
        continue;
      }
      const isNamed = !bindings.has(agent.id);
      availableChoices.push({
        runtime: agent.runtime,
        model: agent.model,
        thinkingLevel:
          agent.thinkingLevel !== null && isThinkingLevel(agent.thinkingLevel)
            ? agent.thinkingLevel
            : null,
        ...(!isNamed &&
        agent.profileId !== undefined &&
        agent.profileId !== null &&
        agent.profileId !== ""
          ? { profileId: agent.profileId }
          : {}),
        ...(isNamed ? { agentId: agent.id, agentName: agent.name } : {}),
      });
    } else {
      configuredDescriptions.add(candidate.runtime);
      const runtimeUsable =
        available.has(candidate.runtime) ||
        (Boolean(candidate.profileId) && installed.has(candidate.runtime));
      if (!runtimeUsable) {
        continue;
      }
      availableChoices.push({
        runtime: candidate.runtime,
        model: modelId(candidate.runtime, candidate.model),
        thinkingLevel: candidate.thinkingLevel ?? null,
        ...(candidate.profileId !== undefined &&
        candidate.profileId !== null &&
        candidate.profileId !== ""
          ? { profileId: candidate.profileId }
          : {}),
      });
    }
  }
  const usable = main
    ? heterogeneousCandidates(availableChoices, main)
    : availableChoices;
  if (usable.length === 0) {
    throw new Error(
      `No usable Worker for tier ${tier} on machine ${targetMachineId}. Configured runtimes: ${[...configuredDescriptions].join(", ")}. Available: ${[...available].join(", ") || "none"}.`,
    );
  }
  const picked =
    usable[Math.floor((routing.random ?? Math.random)() * usable.length)];
  if (!picked) {
    throw new Error("Could not select a Worker.");
  }
  return {
    tier,
    runtime: picked.runtime,
    model: picked.model,
    thinkingLevel: picked.thinkingLevel,
    ...(picked.profileId !== undefined &&
    picked.profileId !== null &&
    picked.profileId !== ""
      ? { profileId: picked.profileId }
      : {}),
    ...(picked.agentId !== undefined && picked.agentId !== ""
      ? { agentId: picked.agentId }
      : {}),
    ...(picked.agentName !== undefined && picked.agentName !== ""
      ? { agentName: picked.agentName }
      : {}),
  };
}

function bindDispatch(
  bindings: Pick<RuntimeBindings, "resolve">,
  dispatch: TaskDispatch,
  machineId: string,
): Promise<AgentView> {
  const { runtime, model, thinkingLevel, profileId } = dispatch;
  return bindings.resolve({
    runtime,
    model,
    thinkingLevel,
    machineId,
    ...(profileId !== undefined && profileId !== null && profileId !== ""
      ? { profileId }
      : {}),
  });
}

export function workerRuntime(
  bindings: Pick<RuntimeBindings, "has" | "resolve">,
  agents: Pick<Agents, "get" | "list" | "require">,
  projects: Pick<Projects, "get">,
  primaryMachineId?: string | undefined,
  routing?: Routing,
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
    const hasTier = input.tier !== undefined;
    if (hasTier) {
      assertExclusiveTier(input);
    }
    if (typeof input.assignee === "string" && input.assignee.trim()) {
      if (input.runtime !== undefined || input.thinkingLevel !== undefined) {
        throw new Error("Use either a runtime configuration or an assignee.");
      }
      if (input.model === undefined) {
        return undefined;
      }
      const id = resolveAssignee(input.assignee, agents);
      if (id === undefined || id === "" || bindings.has(id)) {
        throw new Error(
          "Use either a runtime or a named assignee to configure this model.",
        );
      }
      const named = agents.require(id);
      const raw = typeof input.model === "string" ? input.model.trim() : "";
      if (!raw) {
        throw new Error("Invalid model");
      }
      return {
        id,
        modelOverride: scopedModel(named, modelId(named.runtime, raw)),
      };
    }
    const project =
      projectId !== null && projectId !== ""
        ? projects.get(projectId)
        : undefined;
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
    if (!hasTier && !override && !bindings.has(base)) {
      const defaults = agents.get(base);
      const defaultMachine = defaults ? machineOf(defaults) : null;
      if (
        project !== undefined &&
        targetMachineId === null &&
        project.mode === "git"
      ) {
        throw new Error(
          `Project "${project.name}" has no machine checkout bound yet. Bind or clone a directory on a machine in Yuki first.`,
        );
      }
      if (
        project !== undefined &&
        defaultMachine !== null &&
        targetMachineId !== null &&
        defaultMachine !== targetMachineId
      ) {
        throw new Error(
          "Choose a runtime on the project's machine (call list_host_runtimes) or a named assignee before dispatching.",
        );
      }
      return leaderRole ? { id: base } : undefined;
    }
    if (!project || project.kind !== "project" || project.archived) {
      if (hasTier) {
        requestedTier(input, routing?.read() ?? {});
      }
      throw new Error("Choose an active project for the Worker.");
    }
    if (targetMachineId === null) {
      if (hasTier) {
        requestedTier(input, routing?.read() ?? {});
      }
      throw new Error(
        `Project "${project.name}" has no machine checkout bound yet. Bind or clone a directory on a machine in Yuki first.`,
      );
    }
    if (hasTier) {
      const tier = requestedTier(input, routing?.read(targetMachineId) ?? {});
      if (!routing) {
        throw invalidTier({});
      }
      const dispatch = await drawTier(
        routing,
        agents,
        bindings,
        primaryMachineId,
        targetMachineId,
        tier,
      );
      let agentId = dispatch.agentId;
      if (agentId === undefined || agentId === "") {
        const selected = await bindDispatch(
          bindings,
          dispatch,
          targetMachineId,
        );
        agentId = selected.id;
      }
      const latest = projects.get(project.id);
      if (!latest || latest.archived) {
        throw new Error("Project changed. Retry the task.");
      }
      return { id: agentId, dispatch };
    }
    const defaults = agents.require(base);
    const defaultMachine = machineOf(defaults);
    if (
      defaultMachine !== null &&
      defaultMachine !== targetMachineId &&
      input.runtime === undefined
    ) {
      throw new Error(
        "Choose a runtime on the project's machine (call list_host_runtimes) or a named assignee before dispatching.",
      );
    }
    const agent = await resolveExecutorSpec(
      bindings,
      input,
      defaults,
      targetMachineId,
      defaultMachine === targetMachineId,
    );
    const latest = projects.get(project.id);
    if (!latest || latest.archived) {
      throw new Error("Project changed. Retry the task.");
    }
    return { id: agent.id };
  };
}

export const bugReviewProperty = {
  type: "object",
  additionalProperties: false,
  required: ["enabled"],
  description:
    "Optional read-only review before human acceptance. Set enabled to true for the default reviewer, or specify an executor. For related subtasks review only the integrated checkout, once.",
  properties: {
    enabled: { type: "boolean", enum: [true] },
    assignee: { type: "string" },
    runtime: workerProperties.runtime,
    model: workerProperties.model,
    thinkingLevel: workerProperties.thinkingLevel,
    max_rounds: { type: "integer", minimum: 1, maximum: 2 },
  },
};

export function bugReviewSpec(raw: unknown): TaskBugReviewSpec | undefined {
  if (raw === undefined) {
    return;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid bug_review");
  }
  const input: Record<string, unknown> = Object.fromEntries(
    Object.entries(raw),
  );
  if (
    input.enabled !== true ||
    Object.keys(input).some(
      (key) =>
        key !== "maxRounds" &&
        key !== "tier" &&
        !Object.hasOwn(bugReviewProperty.properties, key),
    )
  ) {
    throw new Error(
      "Expected bug_review with enabled: true and an optional executor",
    );
  }
  const { assignee, tier, runtime, model, thinkingLevel } = input;
  if (input.maxRounds !== undefined && input.max_rounds !== undefined) {
    throw new Error("Specify the round limit once");
  }
  const { max_rounds: rounds = 2, maxRounds = rounds } = input;
  if (maxRounds !== 1 && maxRounds !== 2) {
    throw new Error("Choose one or two review rounds");
  }
  const spec: TaskBugReviewSpec = { enabled: true, maxRounds };
  if (assignee !== undefined) {
    if (
      typeof assignee !== "string" ||
      !assignee.trim() ||
      [tier, runtime, model, thinkingLevel].some((x) => x !== undefined)
    ) {
      throw new Error("Choose only one Bug Review executor");
    }
    spec.assignee = assignee.trim();
  }
  if (tier !== undefined) {
    const selected = TASK_DISPATCH_TIERS.find((key) => key === tier);
    if (
      !selected ||
      runtime !== undefined ||
      model !== undefined ||
      thinkingLevel !== undefined
    ) {
      throw new Error(
        "Choose a review tier without runtime, model or thinkingLevel",
      );
    }
    spec.tier = selected;
  }
  if (
    runtime !== undefined ||
    model !== undefined ||
    thinkingLevel !== undefined
  ) {
    if (typeof runtime !== "string" || !isAgentRuntime(runtime)) {
      throw new Error("Choose a review runtime");
    }
    spec.runtime = runtime;
    if (model !== undefined) {
      if (
        typeof model !== "string" ||
        !model.trim() ||
        (model.includes(":") && !model.startsWith(`${runtime}:`))
      ) {
        throw new Error("Invalid review model");
      }
      spec.model = model.trim();
    }
    if (thinkingLevel !== undefined) {
      if (
        typeof thinkingLevel !== "string" ||
        !isThinkingLevel(thinkingLevel)
      ) {
        throw new Error("Invalid review thinking level");
      }
      spec.thinkingLevel = thinkingLevel;
    }
  }
  return spec;
}

export interface ReviewAssignment {
  spec: TaskBugReviewSpec;
  agentId: string;
  label: string;
  dispatch?: TaskDispatch | undefined;
}
export type ResolveReview = (
  spec: TaskBugReviewSpec,
  executor: string,
  modelOverride?: string,
  options?: {
    frozen?: TaskDispatch | undefined;
    taskTier?: TaskDispatchTier | undefined;
    keepChoice?: boolean;
  },
) => Promise<ReviewAssignment>;

/** Dispatch tiers supply already available, same-machine candidates. */
export function heterogeneousCandidates<
  T extends { runtime: string; model?: string | null; agentId?: string },
>(
  usable: readonly T[],
  main: { id?: string; runtime: string; model?: string | null },
): readonly T[] {
  const runtimes = usable.filter((c) => c.runtime !== main.runtime);
  if (runtimes.length > 0) {
    return runtimes;
  }
  const models = usable.filter(
    (c) => modelId(c.runtime, c.model) !== modelId(main.runtime, main.model),
  );
  if (models.length > 0) {
    return models;
  }
  if (main.id !== undefined && main.id !== "") {
    const others = usable.filter((c) => c.agentId !== main.id);
    if (others.length > 0) {
      return others;
    }
  }
  return usable;
}

export function usesDefaultReviewer(spec: TaskBugReviewSpec): boolean {
  return (
    (spec.assignee === undefined || spec.assignee === "") &&
    spec.runtime === undefined &&
    !spec.tier
  );
}

export function reviewResolver(
  bindings: Pick<RuntimeBindings, "resolve" | "has">,
  agents: Agents,
  primary: string,
  routing: Routing,
  readDefault: (machineId: string) => DefaultBugReviewer | null,
): ResolveReview {
  return async (
    spec,
    executor,
    modelOverride,
    { frozen, taskTier, keepChoice } = {},
  ) => {
    const main = agents.require(resolveAssignee(executor, agents) ?? executor);
    const target = main.machineId ?? primary;
    // A preference cannot enable a review. Explicit assignments and existing drafts win.
    let savedBinding: ReturnType<Agents["get"]>;
    if (keepChoice !== true && usesDefaultReviewer(spec)) {
      const saved = readDefault(target);
      const agent =
        saved && "agentId" in saved ? agents.get(saved.agentId) : undefined;
      if (
        agent &&
        !agent.systemRole &&
        (agent.machineId ?? primary) === target
      ) {
        if (bindings.has(agent.id)) {
          savedBinding = agent;
        } else {
          spec = { ...spec, assignee: agent.id };
        }
      } else {
        const tier = saved && "tier" in saved ? saved.tier : taskTier;
        if (tier && Boolean(routing.read(target)[tier]?.length)) {
          spec = { ...spec, tier };
        }
      }
    }
    const named = resolveAssignee(spec.assignee, agents);
    if (named !== undefined && named !== "" && bindings.has(named)) {
      throw new Error("Choose a named agent or an explicit review runtime");
    }
    const defaults = { ...main, model: modelOverride ?? main.model };
    const dispatch = spec.tier
      ? frozen?.tier === spec.tier
        ? frozen
        : await drawTier(
            routing,
            agents,
            bindings,
            primary,
            target,
            requestedTier({ ...spec }, routing.read(target)),
            defaults,
          )
      : undefined;
    // A named worker on SSH can use a runtime outside the client's vocabulary.
    // Reuse that registered identity in a separate review session. This grants
    // no authority to name an arbitrary runtime in a tool argument.
    const registered =
      named !== undefined && named !== ""
        ? agents.require(named)
        : (savedBinding ??
          (usesDefaultReviewer(spec) && !isAgentRuntime(main.runtime)
            ? main
            : undefined));
    const pickedAgent =
      dispatch?.agentId !== undefined
        ? agents.get(dispatch.agentId)
        : undefined;
    const reusablePicked =
      pickedAgent &&
      !pickedAgent.systemRole &&
      (pickedAgent.machineId ?? primary) === target
        ? pickedAgent
        : undefined;
    const reviewer =
      registered ??
      (dispatch
        ? (reusablePicked ?? (await bindDispatch(bindings, dispatch, target)))
        : await resolveExecutorSpec(
            bindings,
            { ...spec },
            defaults,
            target,
            // An explicit runtime uses its own defaults, even when it matches the Worker.
            spec.runtime === undefined,
          ));
    if (reviewer.systemRole || (reviewer.machineId ?? primary) !== target) {
      throw new Error("Choose an ordinary reviewer on the task's machine");
    }
    return {
      spec:
        named !== undefined && named !== ""
          ? { ...spec, assignee: named }
          : spec,
      agentId: reviewer.id,
      label: dispatch ? dispatchText(dispatch) : reviewer.name,
      dispatch,
    };
  };
}

/** Shared launch defaults for a Worker and its optional Bug Review. */
export async function resolveExecutorSpec(
  bindings: Pick<RuntimeBindings, "resolve" | "has">,
  input: Input,
  defaults: Pick<
    AgentSnapshot,
    "runtime" | "model" | "thinkingLevel" | "profileId"
  >,
  targetMachineId: string,
  inheritDefaults: boolean,
): Promise<AgentView> {
  const read = (key: string): string | undefined => {
    const value = input[key];
    if (value === undefined) {
      return;
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("Invalid " + key);
    }
    return value.trim();
  };
  const runtime = read("runtime") ?? defaults.runtime;
  if (!isAgentRuntime(runtime)) {
    throw new Error("Unknown runtime");
  }
  const useDefault = runtime === defaults.runtime && inheritDefaults;
  const model =
    modelId(runtime, read("model")) ?? (useDefault ? defaults.model : null);
  const thinkingLevel =
    read("thinkingLevel") ??
    (useDefault && model === defaults.model ? defaults.thinkingLevel : null);
  const profileId = useDefault ? (defaults.profileId ?? null) : null;
  if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel)) {
    throw new Error("Unknown thinking level");
  }
  return bindings.resolve({
    runtime,
    machineId: targetMachineId,
    model,
    thinkingLevel,
    ...(profileId === null ? {} : { profileId }),
  });
}
