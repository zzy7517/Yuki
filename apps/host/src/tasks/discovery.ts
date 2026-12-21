/*
 * Read-only discovery of active code projects, agents and runtimes shared by chat sessions
 * (`conversation-tools.ts`) and task Workers (`tools.ts`), so both name projects and agents
 * the same way and apply the same active-project checks.
 */
import type { Agents } from "../agents";
import type { Conversations } from "../conversations/store";
import type { ProjectRecord } from "../projects";

export interface DiscoveryProjects {
  get(id: string): ProjectRecord | undefined;
  list(): ProjectRecord[];
}

/** Active code projects on this host (non-`agent_home`, non-archived). */
export function activeCodeProjects(
  projects: Pick<DiscoveryProjects, "list">,
): ProjectRecord[] {
  return projects
    .list()
    .filter((one) => one.kind !== "agent_home" && !one.archived);
}

/**
 * Resolve a code project named by id or case-insensitive name. Refuses `agent_home`, archived
 * projects, missing projects, and ambiguous names (listing every candidate with its id).
 */
export function resolveCodeProject(
  projects: DiscoveryProjects,
  asked: string,
): ProjectRecord {
  const wanted = asked.trim();
  const byId =
    projects.get(wanted) ?? projects.list().find((one) => one.id === wanted);
  if (byId !== undefined) {
    if (byId.kind === "agent_home")
      throw new Error(
        "cannot create a task in an agent home directory; call list_projects and pass a code project",
      );
    if (byId.archived)
      throw new Error(
        `project "${byId.name}" (${byId.id}) is archived; call list_projects to choose an active project`,
      );
    return byId;
  }
  const lower = wanted.toLowerCase();
  const matches = activeCodeProjects(projects).filter(
    (one) => one.name.toLowerCase() === lower,
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const candidates = matches
      .map((one) => `${one.name} (${one.id}, ${one.primary?.path ?? ""})`)
      .join("; ");
    throw new Error(
      `project "${wanted}" is ambiguous; pass the project id instead: ${candidates}`,
    );
  }
  throw new Error(
    `no project is ${wanted}; call list_projects to see available projects`,
  );
}

/** Available Worker runtimes on one machine, formatted as a suffix or empty string. */
export function formatRuntimesSuffix(
  machineId: string,
  online: boolean,
  runtimeIds?: (machineId: string) => string[],
): string {
  if (!runtimeIds || !online) return "";
  try {
    return " Worker runtimes: " + runtimeIds(machineId).join(", ");
  } catch {
    return " Runtime list unavailable.";
  }
}

/** Format active code projects on this host as lines. */
export function formatProjectsList(options: {
  projects: Pick<DiscoveryProjects, "list">;
  machineName: (machineId: string | null | undefined) => string;
  isMachineOnline: (machineId: string) => boolean;
  nameOf: (agentId: string) => string;
  runtimeIds?: ((machineId: string) => string[]) | undefined;
  showDirectories?: ((project: ProjectRecord) => boolean) | undefined;
  showRuntimes?: ((project: ProjectRecord) => boolean) | undefined;
}): string {
  const all = activeCodeProjects(options.projects);
  if (all.length === 0) return "This host has no projects.";
  const lines = all.map((one) => {
    const online = options.isMachineOnline(one.machineId);
    const dirs = options.showDirectories?.(one)
      ? "; directories: " +
        one.directories.map((dir) => dir.id + " " + dir.path).join(", ")
      : "";
    const runtimes =
      options.showRuntimes === undefined || options.showRuntimes(one)
        ? formatRuntimesSuffix(one.machineId, online, options.runtimeIds)
        : "";
    return (
      `- ${one.name} (${one.id}), ${one.primary?.path ?? "no directory"}, ` +
      `on ${options.machineName(one.machineId)} (${online ? "online" : "offline"}), ` +
      `${
        one.leaderAgentId === null
          ? "no default runtime yet"
          : `default runtime ${options.nameOf(one.leaderAgentId)} (${one.leaderAgentId})`
      }${dirs}${runtimes}`
    );
  });
  return `Projects of this host:\n${lines.join("\n")}`;
}

/** Format named agents on this host as lines, with caller-supplied availability text. */
export function formatAgentsList(options: {
  agents: Pick<Agents, "list" | "statuses">;
  projects: Pick<DiscoveryProjects, "list">;
  conversations?: Pick<Conversations, "get"> | undefined;
  primaryId: string;
  machineName: (machineId: string | null | undefined) => string;
  runtimeOnly?: ((id: string) => boolean) | undefined;
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  occupied?:
    | (() => readonly {
        projectId: string;
        agentId: string;
        conversationId: string;
      }[])
    | undefined;
  availabilityOf: (
    agent: { id: string; machineId: string | null },
    machineId: string,
  ) => string;
}): string {
  const statuses = options.agents.statuses();
  const projects = options.projects.list();
  const door = options.globalLeader?.() ?? null;
  const atWork = new Map<string, string[]>();
  for (const one of options.occupied?.() ?? []) {
    const chat =
      options.conversations?.get(one.conversationId)?.name ?? "another chat";
    const project = projects.find((it) => it.id === one.projectId)?.name ?? "";
    const listed = atWork.get(one.agentId) ?? [];
    listed.push(
      `working in the chat "${chat}"${project === "" ? "" : ` of "${project}"`} now`,
    );
    atWork.set(one.agentId, listed);
  }
  const lines = options.agents
    .list()
    .filter(
      (agent) =>
        !options.runtimeOnly?.(agent.id) ||
        agent.id === door?.agentId ||
        atWork.has(agent.id) ||
        projects.some(
          (project) =>
            project.kind === "project" && project.leaderAgentId === agent.id,
        ),
    )
    .map((agent) => {
      const machine = agent.machineId ?? options.primaryId;
      const status = statuses.get(agent.id) ?? "idle";
      const configures = projects
        .filter(
          (one) => one.kind === "project" && one.leaderAgentId === agent.id,
        )
        .map((one) => `"${one.name}"`);
      const role = [
        ...(configures.length === 0
          ? []
          : [`default runtime of ${configures.join(", ")}`]),
        ...(door !== null && door.agentId === agent.id
          ? ["global Leader, in the free chat that is its door"]
          : []),
      ].join(" and ");
      const busy =
        status === "working"
          ? "working on something"
          : status === "waiting_for_input"
            ? "waiting for the user"
            : "idle";
      const availability = options.availabilityOf(agent, machine);
      return (
        `- ${agent.name} (${agent.id}), ${agent.runtime} on ${options.machineName(machine)}` +
        `${role === "" ? "" : `, ${role}`}, ${busy}${
          (atWork.get(agent.id) ?? []).length === 0
            ? ""
            : ` (${(atWork.get(agent.id) ?? []).join("; ")})`
        }: ${availability}`
      );
    });
  return lines.length === 0
    ? "This host has no agents."
    : `Agents of this host:\n${lines.join("\n")}`;
}
