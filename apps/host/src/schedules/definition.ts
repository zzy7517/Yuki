import {
  computeNextCronRunAt,
  isAgentRuntime,
  isThinkingLevel,
  validateCronExpression,
  validateScheduleTimezone,
  type ScheduleIsolation,
  type ScheduleUpdateInput,
} from "@yuki/client-contracts";
import {
  effectiveDirectoriesOf,
  type DirectoryRecord,
  type Projects,
} from "../projects";
import { Refusal } from "@yuki/host-core/wire";
import type { ScheduleContext } from "./context";
import type { ScheduleRecord } from "./store";

type Target = Pick<ScheduleRecord, "projectId" | "directoryId" | "machineId">;
type Executor = Pick<
  ScheduleRecord,
  "agentId" | "runtimeId" | "model" | "thinkingLevel"
>;
type Bindings = Pick<
  ScheduleContext,
  "agents" | "bindings" | "localDaemon" | "primaryMachineId"
>;

export function parseIsolation(raw: unknown): ScheduleIsolation {
  if (raw === undefined || raw === null || raw === "local") {
    return "local";
  }
  if (raw === "worktree") {
    return "worktree";
  }
  throw new Refusal("bad_args", "isolation must be 'local' or 'worktree'");
}

export function parseMaxRuns(raw: unknown): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new Refusal("bad_args", "maxRuns must be a positive integer");
  }
  return raw;
}

export function scheduleText(
  prompt: string,
  cron: string,
  timezone: string,
): {
  prompt: string;
  cron: string;
  timezone: string;
} {
  const text = {
    prompt: prompt.trim(),
    cron: cron.trim(),
    timezone: timezone.trim(),
  };
  if (!text.prompt) {
    throw new Refusal("bad_args", "Schedule prompt is required");
  }
  const error =
    validateCronExpression(text.cron) ??
    validateScheduleTimezone(text.timezone);
  if (error !== null) {
    throw new Refusal("bad_args", error);
  }
  return text;
}

export function nextTrigger(
  { cron, timezone }: Pick<ScheduleRecord, "cron" | "timezone">,
  now: number,
): number {
  const next = computeNextCronRunAt(cron, timezone, now);
  if (next === null) {
    throw new Refusal(
      "bad_args",
      `Cron expression '${cron}' never matches in timezone '${timezone}'`,
    );
  }
  return next;
}

export function scheduleDirectory(
  projects: Projects,
  target: Target,
): DirectoryRecord | undefined {
  const project = projects.get(target.projectId);
  return effectiveDirectoriesOf(project).find(
    (entry) => entry.id === target.directoryId,
  );
}

export function scheduleTarget(
  projects: Projects,
  projectId: string,
  directoryId: string | undefined,
  previous?: Target,
): Target {
  const project = projects.require(projectId);
  if (project.archived) {
    throw new Refusal("bad_args", "Choose an active project");
  }
  const dirs = effectiveDirectoriesOf(project);
  const preferred =
    directoryId ??
    (previous?.projectId === projectId ? previous.directoryId : undefined);
  let directory = dirs.find((dir) => dir.id === preferred);
  if (!directory && directoryId === undefined) {
    directory =
      project.mode === "git" ? dirs[0] : projects.requirePrimary(project);
  }
  if (!directory) {
    throw new Refusal(
      "bad_args",
      project.mode === "git"
        ? "Git project has no bound checkout directory yet"
        : "Directory does not belong to the selected project",
    );
  }
  return {
    projectId: project.id,
    directoryId: directory.id,
    machineId: directory.machineId,
  };
}

/** Recheck after resolving the executor, immediately before writing the plan. */
export function verifyTarget(
  deps: Pick<ScheduleContext, "projects" | "agents" | "primaryMachineId">,
  target: Target,
  executor: Executor,
): void {
  const project = deps.projects.get(target.projectId);
  if (
    !project ||
    project.archived ||
    !effectiveDirectoriesOf(project).some(
      (dir) =>
        dir.id === target.directoryId && dir.machineId === target.machineId,
    )
  ) {
    throw new Refusal(
      "version_conflict",
      "Schedule target changed during setup",
    );
  }
  if (executor.agentId === null) {
    return;
  }
  const agent = deps.agents.get(executor.agentId);
  if (
    !agent ||
    agent.systemRole !== null ||
    (agent.machineId ?? deps.primaryMachineId) !== target.machineId ||
    agent.runtime !== executor.runtimeId
  ) {
    throw new Refusal(
      "version_conflict",
      "Schedule executor changed during setup",
    );
  }
}

export function changedBinding(
  current: ScheduleRecord,
  latest: ScheduleRecord,
): boolean {
  return (
    current.machineId !== latest.machineId ||
    current.projectId !== latest.projectId ||
    current.directoryId !== latest.directoryId ||
    current.agentId !== latest.agentId ||
    current.runtimeId !== latest.runtimeId ||
    current.model !== latest.model ||
    current.thinkingLevel !== latest.thinkingLevel
  );
}

/** An omitted field keeps the current binding. Clearing the agent also clears
 * its runtime unless the caller explicitly chooses a replacement. */
export function executorChange(
  current: ScheduleRecord,
  input: ScheduleUpdateInput,
  target: Target,
): Executor | undefined {
  if (
    input.agentId === undefined &&
    input.runtimeId === undefined &&
    input.model === undefined &&
    input.thinkingLevel === undefined &&
    current.machineId === target.machineId
  ) {
    return undefined;
  }
  const previousRuntime = input.agentId === null ? null : current.runtimeId;
  return {
    agentId: input.agentId === undefined ? current.agentId : input.agentId,
    runtimeId:
      input.runtimeId === undefined ? previousRuntime : input.runtimeId,
    model: input.model === undefined ? current.model : input.model,
    thinkingLevel:
      input.thinkingLevel === undefined
        ? current.thinkingLevel
        : input.thinkingLevel,
  };
}

function option(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

export async function resolveExecutor(
  deps: Bindings,
  machineId: string,
  input: Executor,
): Promise<Executor> {
  const agentId = option(input.agentId);
  const runtime = option(input.runtimeId);
  const model = option(input.model);
  const thinkingLevel = option(input.thinkingLevel);
  if (agentId !== null) {
    const agent = deps.agents.require(agentId);
    if (agent.systemRole !== null) {
      throw new Refusal("bad_args", "Choose a regular agent for this schedule");
    }
    if ((agent.machineId ?? deps.primaryMachineId) !== machineId) {
      throw new Refusal(
        "agent_other_machine",
        "Choose an agent on the project's machine",
      );
    }
    return {
      agentId: agent.id,
      runtimeId: agent.runtime,
      model: model ?? agent.model ?? null,
      thinkingLevel: thinkingLevel ?? agent.thinkingLevel ?? null,
    };
  }

  if (runtime !== null) {
    const supportedBloodRuntime =
      machineId === deps.primaryMachineId &&
      deps.localDaemon?.supportsBloodRuntime(runtime) === true;
    if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel)) {
      throw new Refusal(
        "bad_args",
        `Invalid thinking level '${thinkingLevel}'`,
      );
    }
    const scopedModel =
      model !== null && !model.includes(":") ? `${runtime}:${model}` : model;
    if (isAgentRuntime(runtime)) {
      const resolvedAgent = await deps.bindings.resolve({
        runtime,
        machineId,
        ...(scopedModel !== null ? { model: scopedModel } : {}),
        ...(thinkingLevel !== null ? { thinkingLevel } : {}),
      });
      return {
        agentId: resolvedAgent.id,
        runtimeId: runtime,
        model: scopedModel ?? resolvedAgent.model ?? null,
        thinkingLevel: thinkingLevel ?? resolvedAgent.thinkingLevel ?? null,
      };
    }
    if (!supportedBloodRuntime) {
      throw new Refusal("bad_args", `Unknown runtime '${runtime}'`);
    }
    const bloodAgent = deps.agents
      .list()
      .find(
        (entry) =>
          entry.systemRole === null &&
          (entry.machineId ?? deps.primaryMachineId) === machineId &&
          entry.runtime === runtime,
      );
    if (!bloodAgent) {
      throw new Refusal(
        "bad_args",
        `Choose an agent for runtime '${runtime}' on the project's machine`,
      );
    }
    return {
      agentId: bloodAgent.id,
      runtimeId: runtime,
      model: scopedModel ?? option(bloodAgent.model),
      thinkingLevel: thinkingLevel ?? option(bloodAgent.thinkingLevel),
    };
  }

  // Fallback to the first available agent on the same machine.
  const fallback = deps.agents
    .list()
    .find(
      (entry) =>
        entry.systemRole === null &&
        (entry.machineId ?? deps.primaryMachineId) === machineId,
    );
  if (!fallback) {
    throw new Refusal(
      "bad_args",
      "Choose an agent or runtime on the project's machine",
    );
  }
  return {
    agentId: fallback.id,
    runtimeId: fallback.runtime,
    model: model ?? option(fallback.model),
    thinkingLevel: thinkingLevel ?? option(fallback.thinkingLevel),
  };
}
