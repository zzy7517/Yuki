import {
  type CaptainOperationView,
  type ConversationSummary,
  type GlobalLeaderView,
  type ProjectView,
} from "@yuki/client-contracts";
import { computed } from "nsh";
import { activityOf } from "./group-sort";
import { groupAttention, memberWorking } from "./group-sections";
import { uiText, useText } from "../i18n";
import { useFeatures } from "../services/features";
import { follow, useHost } from "../services/host";
import { swarmWorkerConversationIds } from "../services/swarms";
import { type Layout } from "../ui";
import {
  hasProjectChats,
  singleLeader,
  projectHistory,
} from "../services/project-chats";
import { chatFolderId } from "./project-tree";

export interface ChatSelection {
  layout: Layout;
  selected: string;
}

export interface ChatCatalog {
  host: ReturnType<typeof useHost>;
  phone: () => boolean;
  projects: () => Map<string, ProjectView>;
  home: () => boolean;
  globalLeader: () => GlobalLeaderView | null | undefined;
  door: () => string | undefined;
  pinned: (id: string) => boolean;
  named: (id: string) => ConversationSummary | undefined;
  attention: () => ReturnType<typeof groupAttention>;
  recentAt: (chat: ConversationSummary) => number;
  running: (chat: ConversationSummary) => boolean;
  direct: () => boolean;
  single: () => boolean;
  historical: (chat: ConversationSummary) => boolean;
  createLabel: () => string;
  live: () => ConversationSummary[];
  freeChatChoices: () => ConversationSummary[];
}

/** Shared live data for the chat tree, phone list and free chat picker. */
export function useChatCatalog(props: ChatSelection): ChatCatalog {
  const text = useText();
  const host = useHost();
  const features = useFeatures();
  follow(() => (features.swarms() ? "swarms" : undefined));
  const phone = (): boolean => props.layout === "phone";
  const projects = computed(
    () => new Map(host.projects().map((project) => [project.id, project])),
  );
  const deletedProjectIds = computed(
    () => new Set(host.deletedProjects().map((project) => project.id)),
  );
  const home = (): boolean => host.can("conversations.ensureGlobalLeader");
  const globalLeader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const door = (): string | undefined => globalLeader()?.conversationId;
  const pinned = (id: string): boolean => home() && door() === id;

  const attention = computed(() =>
    groupAttention(
      host.pending(),
      host.tasks(),
      host.list<CaptainOperationView>("captain", "operations"),
    ),
  );
  const recentAt = (chat: ConversationSummary): number => {
    const info = phone() ? undefined : attention().get(chat.id);
    return Math.max(
      activityOf(chat),
      info?.lastRunAt ?? 0,
      info?.runs?.newest ?? 0,
    );
  };
  const running = (chat: ConversationSummary): boolean =>
    chat.participants.some((person) => memberWorking(person.status)) ||
    attention().get(chat.id)?.runs !== undefined;

  const named = (id: string): ConversationSummary | undefined =>
    host.conversations().find((group) => group.id === id);
  const createLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");
  /** A host with project chats lists them under the project, by agent. */
  const direct = (): boolean => hasProjectChats(host);
  const historical = (chat: ConversationSummary): boolean =>
    projectHistory(host, chat);
  const single = (): boolean => singleLeader(host);
  const hiddenSwarmWorkers = computed(() =>
    features.swarms()
      ? swarmWorkerConversationIds(host.list("swarms"))
      : new Set<string>(),
  );
  function visible(group: ConversationSummary): boolean {
    return (
      !group.archived &&
      group.kind === "group" &&
      !pinned(group.id) &&
      !hiddenSwarmWorkers().has(group.id)
    );
  }
  const availableProject = (chat: ConversationSummary): boolean =>
    !deletedProjectIds().has(chatFolderId(chat, projects()));
  const live = (): ConversationSummary[] =>
    host
      .conversations()
      .filter((chat) => visible(chat) && availableProject(chat));
  // A task workspace remains a picker destination even after its project is removed.
  const freeChatChoices = (): ConversationSummary[] =>
    host
      .conversations()
      .filter(
        (chat) =>
          visible(chat) &&
          (Boolean(chat.workspaceTask) || availableProject(chat)),
      );
  return {
    host,
    phone,
    projects,
    home,
    globalLeader,
    door,
    pinned,
    named,
    attention,
    recentAt,
    running,
    direct,
    single,
    historical,
    createLabel,
    live,
    freeChatChoices,
  };
}
