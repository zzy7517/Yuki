import type {
  ConversationSummary,
  ConversationType,
  MachineView,
  OccupancyView,
  ProjectView,
} from "@eta/client-contracts";
import type { AgentView } from "@eta/client-contracts";
import type { useHost } from "./host";
import { agentsOnMachine } from "./agent-machine";
import { projectsOf } from "./bindings";

/*
 * How a chat is placed, and who answers it, read from what the host says: `ConversationSummary.type`,
 * `leaderId`, `isMain` and `ConversationInfo.abilities` on this version's host. A host older than
 * those says nothing of them, and the pages read the same by where the chat sits (an agent's own
 * directory is a free chat; anywhere else is a project's) and by `stewardId`: kept for that host
 * only, and marked `legacy` where it is.
 */

/** Whether the host has the Leader: `projects.setLeader` is what it serves. */
export function hasLeader(host: { can(op: string): boolean }): boolean {
  return host.can("projects.setLeader");
}

type Placed = Pick<ConversationSummary, "type" | "projectId" | "projectIds">;

/** Whether a chat is a free chat: one with a single agent in that agent's own directory. */
export function isFreeChat(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): boolean {
  if (chat.type !== undefined) return chat.type === "free";
  // legacy: a host that says nothing of `type` places a free chat in an `agent_home`.
  const id = projectsOf(chat)[0];
  return id === undefined || projects.get(id)?.kind === "agent_home";
}

/** How a chat is placed: as the host says, else (legacy) by where it sits. */
export function chatType(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): ConversationType {
  return isFreeChat(chat, projects) ? "free" : "project";
}

/** Whether a chat is one of a project's: its main chat or a topic. */
export function isProjectChat(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): boolean {
  return !isFreeChat(chat, projects);
}

/** A chat's project, as its row says; none for a free chat. */
export function chatProjectId(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): string | undefined {
  const id = projectsOf(chat)[0];
  return id === undefined || projects.get(id)?.kind === "agent_home"
    ? undefined
    : id;
}

/** Who a message that names nobody goes to: the Leader (`leaderId`), else `stewardId` which says the same. */
export function leaderOf(chat: {
  leaderId?: string | null;
  stewardId: string | null;
}): string | null {
  return chat.leaderId !== undefined ? chat.leaderId : chat.stewardId;
}

/** The project's link still identifies an archived chat when its summary isn't subscribed. */
export function mainChatIdOf(
  project: Pick<ProjectView, "id" | "mainConversationId">,
  chats: readonly ConversationSummary[],
): string | undefined {
  return project.mainConversationId ?? mainChatOf(project, chats)?.id;
}

/** A project's main chat among the chats' rows: the one the project names, else the one marked `isMain`. */
export function mainChatOf(
  project: { id: string; mainConversationId?: string | null },
  chats: readonly ConversationSummary[],
): ConversationSummary | undefined {
  if (project.mainConversationId)
    return chats.find((chat) => chat.id === project.mainConversationId);
  return chats.find(
    (chat) => chat.isMain && projectsOf(chat)[0] === project.id,
  );
}

/**
 * The agents that can work in a project on `machineId`: those on the same machine as the project,
 * and no other. Any of them can be named in a chat of the project without being a "member".
 */
export function addressableAgents(
  agents: readonly AgentView[],
  machineId: string | undefined,
  primaryId: string | undefined,
): AgentView[] {
  return agentsOnMachine(
    agents.filter((agent) => !agent.systemRole),
    machineId,
    primaryId,
  ).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Occupation is project-wide. A hidden topic still counts, without exposing a link. */
export function occupiedElsewhere(
  host: ReturnType<typeof useHost>,
  projectId: string | undefined,
  current?: string,
) {
  return new Map(
    (host.section<OccupancyView[]>("conversations", "occupied") ?? [])
      .filter(
        (at) => at.projectId === projectId && at.conversationId !== current,
      )
      .map(
        (at) =>
          [at.agentId, host.conversation(at.conversationId) ?? null] as const,
      ),
  );
}

/** The same project has the same possible recipients before and after
 * its first message. Only work in the current topic permits steering. */
export function projectRecipients(
  host: ReturnType<typeof useHost>,
  project: ProjectView,
  current?: string,
) {
  const busy = occupiedElsewhere(host, project.id, current);
  const primary = host
    .list<MachineView>("machines")
    .find((item) => item.kind === "primary")?.id;
  return addressableAgents(host.people(), project.machineId, primary).map(
    ({ id, name }) => {
      const topic = busy.get(id);
      if (topic === undefined) return { id, name };
      return { id, name, busyIn: topic?.name ?? "", busyTopic: topic?.id };
    },
  );
}

/**
 * A project's main chat before its first message: there is no chat yet, so the page that opens
 * on it, and the draft kept for it, go by this name (`project:<projectId>`; the address bar says
 * it as `?conversation=project%3A<id>`). The first message sent from it is addressed to the
 * project and makes the chat (`conversations.send` with `projectId` and `main`).
 */
const pendingMain = "project:";
export const pendingMainChat = (projectId: string) => pendingMain + projectId;
export const isPendingMainChat = (id: string) => id.startsWith(pendingMain);
/** The project a pending main chat's id names. */
export const pendingProjectId = (id: string) => id.slice(pendingMain.length);

/** Where a draft's messages go: its chat, or, for one of those, the project's main chat. */
export function sendAddressOf(
  id: string,
): { conversationId: string } | { projectId: string; main: true } {
  return isPendingMainChat(id)
    ? { projectId: pendingProjectId(id), main: true }
    : { conversationId: id };
}

/**
 * Where a chat works, for an agent that answers in it: the machine of its first project, or this
 * computer (`primaryId`) for a free chat, where each agent's own directory is.
 */
export function machineOfChat(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): string | undefined {
  const project = projects.get(projectsOf(chat)[0] ?? "");
  return project && project.kind !== "agent_home"
    ? project.machineId
    : undefined;
}
