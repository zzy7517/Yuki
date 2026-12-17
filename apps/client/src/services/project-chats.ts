import type {
  AgentView,
  ConversationSummary,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import { mentionLabel } from "@eta/client-contracts/composer-target";
import { uiText } from "../i18n";
import { byAgentName } from "./agent-machine";
import { addressableAgents } from "./conversation-kind";
import type { useHost } from "./host";

type Host = ReturnType<typeof useHost>;
export const singleLeader = (host: Pick<Host, "section">) =>
  host.section<boolean>("projects", "singleLeader") === true;
export function coordinationMachines(host: Host, project?: ProjectView) {
  if (!singleLeader(host) || !project?.leaderAgentId || !project.machineId)
    return;
  const leader = host.agent(project.leaderAgentId);
  if (!leader) return;
  const machines = host.list<MachineView>("machines");
  const source =
    leader.machineId ??
    machines.find((machine) => machine.kind === "primary")?.id;
  if (!source || source === project.machineId) return;
  const nameOf = (id: string) =>
    machines.find((machine) => machine.id === id)?.name ?? id;
  return { leader: nameOf(source), project: nameOf(project.machineId) };
}
export const hasProjectChats = (host: Pick<Host, "can">) =>
  host.can("conversations.openProjectChat");

/** A person can be listed before a conversation exists. These entries are never
 * stored in the conversation cache or subscribed to as conversations. */
export interface ProjectContact {
  agentId: string;
  name: string;
  chat?: ConversationSummary;
}

export function projectContacts(
  host: Host,
  project: ProjectView,
  chats: ConversationSummary[],
): ProjectContact[] {
  if (
    singleLeader(host) ||
    !hasProjectChats(host) ||
    project.archived ||
    project.kind === "agent_home" ||
    project.directories?.length === 0
  )
    return [];
  const primary = host
    .list<MachineView>("machines")
    .find((machine) => machine.kind === "primary")?.id;
  const agents = addressableAgents(host.people(), project.machineId, primary);
  const byAgent = new Map(
    chats
      .filter((chat) => chat.directAgentId)
      .map((chat) => [chat.directAgentId, chat]),
  );
  return agents
    .filter((agent) => agent.id !== project.leaderAgentId)
    .map((agent) => ({
      agentId: agent.id,
      name: mentionLabel(agent, agents),
      chat: byAgent.get(agent.id),
    }));
}

export function projectChatTitle(host: Host, chat: ConversationSummary) {
  if (!chat.directAgentId) return chat.name;
  if (chat.isMain)
    return (
      host.projects().find((project) => project.id === chat.projectId)?.name ??
      chat.name
    );
  return host.agent(chat.directAgentId)?.name ?? chat.name;
}

/**
 * Who a project chat can switch to: agents on the project's machine, plus the current
 * recipient and the project Leader when either coordinates from another machine.
 */
export function projectSwitchAgents(
  host: Host,
  project: ProjectView,
  currentId?: string | null,
): AgentView[] {
  const primary = host
    .list<MachineView>("machines")
    .find((machine) => machine.kind === "primary")?.id;
  const listed = addressableAgents(host.people(), project.machineId, primary);
  const seen = new Set(listed.map((agent) => agent.id));
  const extra: AgentView[] = [];
  for (const id of [project.leaderAgentId, currentId]) {
    if (!id || seen.has(id)) continue;
    const agent = host.agent(id);
    if (!agent || agent.systemRole) continue;
    seen.add(agent.id);
    extra.push(agent);
  }
  return [...listed, ...extra].sort(byAgentName);
}

/** A chat with no bound agent, or whose agent is gone, keeps its timeline and takes no new messages.
 * A Leader or Worker chat stays open, including after the home Leader changes. */
export function projectHistory(
  host: Host,
  chat:
    | Pick<
        ConversationSummary,
        "type" | "directAgentId" | "isMain" | "projectId"
      >
    | undefined,
) {
  return (
    hasProjectChats(host) &&
    chat?.type === "project" &&
    (!chat.directAgentId ||
      (!!host.state().targets.agents && !host.agent(chat.directAgentId)))
  );
}

/** A single cwd does not describe a multi-repository project's scope. */
export function projectChatLocation(project?: ProjectView) {
  if (!project || project.directories?.length === 0) return undefined;
  const count = project.directories?.length ?? 1;
  return count > 1 ? uiText("projectChatLocation", { count }) : project.display;
}
