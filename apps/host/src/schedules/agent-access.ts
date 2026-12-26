import type { ScheduleView } from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { ConversationRecord } from "../conversations/store";
import { effectiveDirectoriesOf, type ProjectRecord } from "../projects";
import { resolveCodeProject } from "../tasks/discovery";
import type { ScheduleGuardrailLimits } from "./agent-policy";
import type { SchedulePlans } from "./context";

export interface ScheduleToolsDeps {
  readonly schedules: SchedulePlans;
  readonly projects: {
    get(id: string): ProjectRecord | undefined;
    list(): ProjectRecord[];
  };
  readonly agents: Pick<Agents, "get" | "list">;
  readonly runtimeOnly?: ((id: string) => boolean) | undefined;
  readonly primaryId: string;
  readonly machineName: (machineId: string | null | undefined) => string;
  readonly machineOnline?: ((machineId: string) => boolean) | undefined;
  readonly now?: (() => number) | undefined;
  readonly limits?: ScheduleGuardrailLimits | undefined;
}

export interface ScheduleToolContext {
  readonly agentId: string;
  readonly place: () => {
    conversation: ConversationRecord | undefined;
    project: ProjectRecord | undefined;
  };
  readonly isGeneralChat: () => boolean;
  readonly ledProjects: () => ProjectRecord[] | undefined;
}

/** Scope is re-read for each request. A chat may have changed projects or leadership. */
export function scheduleAccess(
  deps: ScheduleToolsDeps,
  ctx: ScheduleToolContext,
) {
  const getScope = () => {
    const at = ctx.place();
    const led = ctx.ledProjects();
    if (!ctx.isGeneralChat()) {
      const bound = at.project;
      if (!bound || bound.kind === "agent_home") {
        throw new Error(
          "this chat is not bound to an active code project; pass a project from list_projects",
        );
      }
      if (bound.archived) {
        throw new Error(`project "${bound.name}" is archived`);
      }
      return { bound, led, conversation: at.conversation };
    }
    return { bound: undefined, led, conversation: at.conversation };
  };

  const inScope = (s: ScheduleView, scope: ReturnType<typeof getScope>) => {
    const p = deps.projects.get(s.projectId);
    if (!p || p.kind === "agent_home" || p.archived) return false;
    if (scope.bound) return s.projectId === scope.bound.id;
    return !scope.led || scope.led.some((one) => one.id === s.projectId);
  };

  const requireSchedule = (id: string): ScheduleView => {
    const scope = getScope();
    const trimmed = id.trim();
    if (!trimmed) throw new Error("id is required");
    const s = deps.schedules.getView(trimmed);
    const p = s ? deps.projects.get(s.projectId) : undefined;
    if (!s || !p || p.kind === "agent_home") {
      throw new Error(`Schedule '${trimmed}' not found`);
    }
    if (p.archived) {
      throw new Error(`Project "${p.name}" is archived`);
    }
    if (scope.bound && s.projectId !== scope.bound.id) {
      throw new Error(
        `In this project chat you can only manage schedules for "${scope.bound.name}", not "${p.name}".`,
      );
    }
    if (scope.led && !scope.led.some((one) => one.id === s.projectId)) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return s;
  };

  const resolveProject = (
    asked: string | undefined,
    scope: ReturnType<typeof getScope>,
  ): ProjectRecord => {
    const wanted = asked?.trim() ?? "";
    if (scope.bound) {
      if (!wanted) return scope.bound;
      const resolved = resolveCodeProject(
        deps.projects,
        wanted,
        deps.machineName,
      );
      if (resolved.id !== scope.bound.id) {
        throw new Error(
          `In this project chat you can only manage schedules for "${scope.bound.name}", not "${resolved.name}".`,
        );
      }
      return scope.bound;
    }
    if (!wanted) {
      throw new Error(
        "this chat is not bound to a project; call list_projects and pass `project`.",
      );
    }
    const resolved = resolveCodeProject(
      deps.projects,
      wanted,
      deps.machineName,
    );
    if (scope.led && !scope.led.some((one) => one.id === resolved.id)) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return resolved;
  };

  const resolveDirectory = (
    project: ProjectRecord,
    asked: string | undefined,
  ) => {
    const dirs = effectiveDirectoriesOf(project);
    const wanted = asked?.trim() ?? "";
    const dir = wanted
      ? dirs.find((d) => d.id === wanted || d.path === wanted)
      : project.mode === "git"
        ? dirs[0]
        : (project.primary ?? dirs[0]);
    if (!dir) {
      throw new Error(
        wanted
          ? `Directory "${wanted}" not in "${project.name}". Available: ${dirs.map((d) => d.path).join(", ")}`
          : `Project "${project.name}" has no bound working directory`,
      );
    }
    return dir;
  };

  const resolveAgent = (asked: string, targetMachineId: string): string => {
    const wanted = asked.trim();
    const regular = deps.agents.list().filter((a) => a.systemRole === null);
    let found = regular.find((a) => a.id === wanted);
    if (!found) {
      const lower = wanted.toLowerCase();
      const hits = regular.filter(
        (a) => !deps.runtimeOnly?.(a.id) && a.name.toLowerCase() === lower,
      );
      if (hits.length > 1) {
        throw new Error(
          `Agent "${wanted}" is ambiguous; pass its id: ${hits.map((a) => a.id).join(", ")}`,
        );
      }
      found = hits[0];
    }
    if (!found) {
      throw new Error(
        `No regular agent matches "${wanted}"; call list_agents.`,
      );
    }
    const m = found.machineId ?? deps.primaryId;
    if (m !== targetMachineId) {
      throw new Error(
        `Agent "${found.name}" runs on ${deps.machineName(m)}, not ${deps.machineName(targetMachineId)}.`,
      );
    }
    return found.id;
  };

  return {
    getScope,
    inScope,
    requireSchedule,
    resolveProject,
    resolveDirectory,
    resolveAgent,
  };
}
