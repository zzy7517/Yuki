import type {
  ConversationSummary,
  ConversationType,
  MachineView,
  OccupancyView,
  ProjectView,
  AgentView,
} from "@yuki/client-contracts";

import type { useHost } from "./host";
import { agentsOnMachine, compareByName } from "./agent-machine";
import { projectsOf } from "./bindings";

/*
 * How a chat is placed, and who answers it, read from what the host says: `ConversationSummary.type`,
 * `leaderId`, `isMain` and `ConversationInfo.abilities` on this version's host. A host older than
 * those says nothing of them, and the pages read the same by where the chat sits (an agent's own
 * directory is a free chat; anywhere else is a project's) and by `stewardId`: kept for that host
 * only, and marked `legacy` where it is.
 */

type Placed = Pick<ConversationSummary, "type" | "projectId" | "projectIds">;

/** Whether a chat is a free chat: one with a single agent in that agent's own directory. */
export function isFreeChat(
  chat: Placed,
  projects: ReadonlyMap<string, ProjectView>,
): boolean {
  if (chat.type !== undefined) {
    return chat.type === "free";
  }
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

/** The project's historical main chat's id, when it has one (drafts of the entry page move there). */
export function mainChatIdOf(
  project: Pick<ProjectView, "id" | "mainConversationId">,
  chats: readonly ConversationSummary[],
): string | undefined {
  return project.mainConversationId ?? mainChatOf(project, chats)?.id;
}

/** A project's historical main chat among the chats' rows: the one the project names, else the one marked `isMain`. */
export function mainChatOf(
  project: { id: string; mainConversationId?: string | null },
  chats: readonly ConversationSummary[],
): ConversationSummary | undefined {
  if (
    project.mainConversationId !== undefined &&
    project.mainConversationId !== null &&
    project.mainConversationId !== ""
  ) {
    return chats.find((chat) => chat.id === project.mainConversationId);
  }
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
  ).sort(compareByName);
}

/** Occupation is project-wide. A hidden topic still counts, without exposing a link. */
export function occupiedElsewhere(
  host: ReturnType<typeof useHost>,
  projectId: string | undefined,
  current?: string,
): Map<string, ConversationSummary | null> {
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
  return addressableAgents(
    host.people(),
    project.machineId ?? undefined,
    primary,
  ).map(({ id, name }) => {
    const topic = busy.get(id);
    if (topic === undefined) {
      return { id, name };
    }
    return { id, name, busyIn: topic?.name ?? "", busyTopic: topic?.id };
  });
}

/**
 * The name the Leader version gave a project's main chat before its first message
 * (`project:<projectId>`). No page opens on it any more: it is read to find the drafts the old
 * page kept, which move to the chat the project names, and to resolve an address that still
 * says it.
 */
const pendingMain = "project:";
export const pendingMainChat = (projectId: string): string =>
  pendingMain + projectId;
export const isPendingMainChat = (id: string): boolean =>
  id.startsWith(pendingMain);
/** The project a pending main chat's id names. */
export const pendingProjectId = (id: string): string =>
  id.slice(pendingMain.length);
