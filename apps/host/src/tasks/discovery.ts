/*
 * Read-only discovery of active code projects, agents, hosts and available runtimes shared by
 * chat sessions (`conversation-tools.ts`) and task Workers (`tools.ts`), so both name projects,
 * hosts and agents the same way and apply the same active-project checks.
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { AgentRuntimeInfo } from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Conversations } from "../conversations/store";
import type { ProjectRecord } from "../projects";

export interface DiscoveryProjects {
  get(id: string): ProjectRecord | undefined;
  list(): ProjectRecord[];
}

export interface HostInfo {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
}

export type HostRuntimesReader = (
  machineId: string,
) => Promise<readonly AgentRuntimeInfo[]>;

const MAX_DISPLAYED_MODELS = 10;

/** Active code projects on this host (non-`agent_home`, non-archived). */
export function activeCodeProjects(
  projects: Pick<DiscoveryProjects, "list">,
): ProjectRecord[] {
  return projects
    .list()
    .filter((one) => one.kind !== "agent_home" && !one.archived);
}

/**
 * Resolve a code project named by id, primary directory path, `name@host`, or unique
 * case-insensitive name. Refuses `agent_home`, archived projects, missing projects, and
 * ambiguous names (listing every candidate with its host and path).
 */
export function resolveCodeProject(
  projects: DiscoveryProjects,
  asked: string,
  machineName?: (machineId: string | null | undefined) => string,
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
  const active = activeCodeProjects(projects);
  const byPath = active.filter((one) =>
    one.mode === "git"
      ? (one.checkouts ?? []).some((c) => c.directory.path === wanted)
      : one.primary?.path === wanted,
  );
  if (byPath.length === 1) return byPath[0]!;

  const atIndex = wanted.lastIndexOf("@");
  if (atIndex > 0 && atIndex < wanted.length - 1) {
    const projectPart = wanted.slice(0, atIndex).trim().toLowerCase();
    const hostPart = wanted
      .slice(atIndex + 1)
      .trim()
      .toLowerCase();
    const matchesHost = (machineId: string | null): boolean =>
      machineId !== null &&
      (machineId.toLowerCase() === hostPart ||
        (machineName !== undefined &&
          machineName(machineId).toLowerCase() === hostPart));
    const byNameAndHost = active.filter(
      (one) =>
        one.name.toLowerCase() === projectPart &&
        (one.mode === "git"
          ? (one.checkouts ?? []).some((c) => matchesHost(c.machineId))
          : matchesHost(one.machineId)),
    );
    if (byNameAndHost.length === 1) return byNameAndHost[0]!;
    if (byNameAndHost.length > 1) {
      const candidates = byNameAndHost
        .map((one) => one.primary?.path ?? `${one.name} (${one.id})`)
        .join("; ");
      throw new Error(
        `project "${wanted}" is ambiguous; pass its path instead: ${candidates}`,
      );
    }
  }

  const lower = wanted.toLowerCase();
  const matches = active.filter((one) => one.name.toLowerCase() === lower);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const candidates = matches
      .map((one) => {
        const host = machineName?.(one.machineId);
        const label = host ? `${one.name}@${host}` : one.name;
        const detail = one.primary?.path ?? one.id;
        return `${label} (${detail})`;
      })
      .join("; ");
    throw new Error(
      `project "${wanted}" is ambiguous; pass "name@host" or its path instead: ${candidates}`,
    );
  }
  throw new Error(
    `no project is ${wanted}; call list_projects to see available projects`,
  );
}

/** Format active code projects concisely: name, path, host, and (when multi-directory) paths. */
export function formatProjectsList(options: {
  projects: Pick<DiscoveryProjects, "list">;
  machineName: (machineId: string | null | undefined) => string;
  isMachineOnline: (machineId: string) => boolean;
  showDirectories?: ((project: ProjectRecord) => boolean) | undefined;
}): string {
  const all = activeCodeProjects(options.projects);
  if (all.length === 0) return "This host has no projects.";
  const lines = all.map((one) => {
    if (one.mode === "git") {
      const reposSummary = one.repos.map((r) => r.canonicalKey).join(", ");
      const byMachine = new Map<string, string[]>();
      for (const c of one.checkouts) {
        const list = byMachine.get(c.machineId) ?? [];
        list.push(c.directory.path);
        byMachine.set(c.machineId, list);
      }
      const boundSummary =
        byMachine.size === 0
          ? "no machine bound yet"
          : [...byMachine.entries()]
              .map(
                ([m, dirs]) =>
                  `${options.machineName(m)} (${options.isMachineOnline(m) ? "online" : "offline"}: ${dirs.join(", ")})`,
              )
              .join("; ");
      return `- ${one.name} [git: ${reposSummary}], checkouts: ${boundSummary}`;
    }
    const online =
      one.machineId !== null && options.isMachineOnline(one.machineId);
    const dirs =
      options.showDirectories?.(one) && one.directories.length > 1
        ? "; directories: " + one.directories.map((dir) => dir.path).join(", ")
        : "";
    return (
      `- ${one.name}, ${one.primary?.path ?? "no directory"}, ` +
      `on ${options.machineName(one.machineId)} (${online ? "online" : "offline"})${dirs}`
    );
  });
  return `Projects of this host:\n${lines.join("\n")}`;
}

/** Resolve one host by id or case-insensitive name. */
export function resolveHost(
  hosts: readonly HostInfo[],
  asked: string,
): HostInfo {
  const wanted = asked.trim();
  const byId = hosts.find((host) => host.id === wanted);
  if (byId !== undefined) return byId;
  const lower = wanted.toLowerCase();
  const matches = hosts.filter((host) => host.name.toLowerCase() === lower);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const candidates = matches
      .map((host) => `${host.name} (${host.id})`)
      .join("; ");
    throw new Error(
      `host "${wanted}" is ambiguous; pass the host id instead: ${candidates}`,
    );
  }
  const known = hosts
    .map((host) => `${host.name} (${host.online ? "online" : "offline"})`)
    .join(", ");
  throw new Error(
    known === ""
      ? `no host is ${wanted}`
      : `no host is ${wanted}; known hosts: ${known}`,
  );
}

function formatRuntimeLine(info: AgentRuntimeInfo): string {
  const label =
    info.label && info.label.toLowerCase() !== info.id.toLowerCase()
      ? ` (${info.label})`
      : "";
  if (info.models.length === 0) return `- ${info.id}${label}`;
  const ordered = [
    ...info.models.filter((model) => model.default),
    ...info.models.filter((model) => !model.default),
  ];
  const shown = ordered.slice(0, MAX_DISPLAYED_MODELS).map((model) => {
    const meta: string[] = [];
    if (model.default) meta.push("default");
    if (!model.effortsUnknown && model.efforts.length > 0)
      meta.push(`efforts: ${model.efforts.join(", ")}`);
    return meta.length === 0 ? model.id : `${model.id} (${meta.join("; ")})`;
  });
  const extra =
    ordered.length > MAX_DISPLAYED_MODELS
      ? `, +${ordered.length - MAX_DISPLAYED_MODELS} more`
      : "";
  return `- ${info.id}${label}: ${shown.join(", ")}${extra}`;
}

/** Format actually available runtimes on one host, omitting uninstalled (`missing`) ones. */
export function formatHostRuntimes(
  host: HostInfo,
  runtimes: readonly AgentRuntimeInfo[],
): string {
  const available = runtimes.filter((info) => info.status === "available");
  const unauthenticated = runtimes.filter(
    (info) => info.status === "unauthenticated",
  );
  const footer =
    unauthenticated.length === 0
      ? ""
      : `\nUnauthenticated: ${unauthenticated.map((info) => info.id).join(", ")}`;
  if (available.length === 0)
    return `No available runtimes on ${host.name} (online).${footer}`;
  return (
    `Available runtimes on ${host.name} (online):\n` +
    available.map(formatRuntimeLine).join("\n") +
    footer
  );
}

/** Derive known hosts from primary, projects and agents when an explicit host list is absent. */
export function collectKnownHosts(options: {
  primary?: { id: string; name: string } | undefined;
  projects?: Pick<DiscoveryProjects, "list"> | undefined;
  agents?: Pick<Agents, "list"> | undefined;
  machineName: (machineId: string | null | undefined) => string;
  isMachineOnline: (machineId: string) => boolean;
}): HostInfo[] {
  const byId = new Map<string, HostInfo>();
  const add = (id: string, name?: string) => {
    if (!id || byId.has(id)) return;
    byId.set(id, {
      id,
      name: name ?? options.machineName(id),
      online: options.isMachineOnline(id),
    });
  };
  if (options.primary) add(options.primary.id, options.primary.name);
  for (const project of options.projects?.list() ?? []) {
    if (project.machineId) add(project.machineId);
    for (const c of project.checkouts ?? []) add(c.machineId);
  }
  for (const agent of options.agents?.list() ?? [])
    if (agent.machineId) add(agent.machineId);
  return [...byId.values()];
}

/** MCP tool to query actually available runtimes on a given host. */
export function listHostRuntimesTool(options: {
  hosts: () => readonly HostInfo[];
  hostRuntimes?: HostRuntimesReader | undefined;
  before?: (() => void) | undefined;
}): HostTool {
  const fail = (error: unknown): HostToolResult => ({
    content: [
      {
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  });
  return {
    name: "list_host_runtimes",
    description:
      "List installed and available Worker runtimes (and their models) on a specific host. " +
      "Pass `host` (name or id as shown by list_projects) to inspect that host, or omit `host` " +
      "to list known hosts and their online status.",
    inputSchema: {
      type: "object",
      properties: {
        host: {
          type: "string",
          description:
            "Host name or id as shown by list_projects (for example, dev). Omit to list known hosts.",
        },
      },
      additionalProperties: false,
    },
    async handler(input) {
      try {
        options.before?.();
        const known = options.hosts();
        if (known.length === 0) return "This host has no machines.";
        const raw = input.host;
        const asked = typeof raw === "string" ? raw.trim() : "";
        let target: HostInfo;
        if (asked === "") {
          if (known.length === 1) {
            target = known[0]!;
          } else {
            return (
              "Hosts:\n" +
              known
                .map(
                  (host) =>
                    `- ${host.name} (${host.online ? "online" : "offline"})`,
                )
                .join("\n") +
              "\nPass `host` to query available runtimes on a specific host."
            );
          }
        } else {
          target = resolveHost(known, asked);
        }
        if (!target.online)
          return `Host "${target.name}" is offline; available runtimes cannot be checked while it is offline.`;
        if (!options.hostRuntimes)
          return `Runtime list unavailable for ${target.name}.`;
        const rows = await options.hostRuntimes(target.id);
        return formatHostRuntimes(target, rows);
      } catch (error) {
        return fail(error);
      }
    },
  };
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
        atWork.has(agent.id),
    )
    .map((agent) => {
      const machine = agent.machineId ?? options.primaryId;
      const status = statuses.get(agent.id) ?? "idle";
      const role =
        door !== null && door.agentId === agent.id
          ? "global Leader, in the free chat that is its door"
          : "";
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

/**
 * Shared agent-to-project eligibility check across chat tools (`conversation-tools.ts`) and Worker
 * tools (`tools.ts`), supporting both local-mode projects and cross-machine Git projects.
 */
export function whyAgentIneligibleForProject(options: {
  project: ProjectRecord | undefined;
  agentMachineId: string;
  machineName: (machineId: string | null | undefined) => string;
  isMachineOnline: (machineId: string) => boolean;
  chatContext?: boolean | undefined;
}): string | undefined {
  const { project, agentMachineId, machineName, isMachineOnline } = options;
  if (project !== undefined && project.kind !== "agent_home") {
    if (project.mode === "git") {
      if (
        !(project.checkouts ?? []).some((c) => c.machineId === agentMachineId)
      ) {
        return options.chatContext
          ? `${machineName(agentMachineId)} has no bound checkout for Git project ${project.name}`
          : `has no bound checkout on ${machineName(agentMachineId)}`;
      }
    } else if (project.machineId !== agentMachineId) {
      return options.chatContext
        ? `${machineName(agentMachineId)} is where it runs, and this chat works in ${project.name} on ${machineName(project.machineId)}`
        : `runs on ${machineName(agentMachineId)} instead of ${machineName(project.machineId)}`;
    }
  }
  if (!isMachineOnline(agentMachineId)) {
    return `${machineName(agentMachineId)} is offline`;
  }
  return undefined;
}

/** Effective execution machine id for a task in a local or cross-machine Git project. */
export function effectiveTaskMachineId(
  taskMachineId: string | null | undefined,
  project: ProjectRecord | undefined,
): string | null {
  if (taskMachineId !== null && taskMachineId !== undefined) {
    return taskMachineId;
  }
  if (project === undefined) return null;
  if (project.mode === "git") {
    const machines = [
      ...new Set((project.checkouts ?? []).map((c) => c.machineId)),
    ];
    return machines.length === 1 ? machines[0]! : null;
  }
  return project.machineId;
}

/** Human-readable machine phrase (`on <host>` / `on <h1>, <h2>`) for a project or task on it. */
export function formatProjectMachineWhere(
  project: ProjectRecord,
  taskMachineId: string | null | undefined,
  machineName: (machineId: string | null | undefined) => string,
): string {
  if (taskMachineId !== null && taskMachineId !== undefined) {
    return `on ${machineName(taskMachineId)}`;
  }
  if (project.mode === "git") {
    const machines = [
      ...new Set((project.checkouts ?? []).map((c) => c.machineId)),
    ];
    if (machines.length === 0) return "with no machine bound yet";
    return `on ${machines.map((id) => machineName(id)).join(", ")}`;
  }
  return `on ${machineName(project.machineId)}`;
}
