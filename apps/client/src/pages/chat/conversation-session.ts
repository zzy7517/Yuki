import { leaderName } from "../../services/leader";
import type { GlobalLeaderView, ProjectView } from "@yuki/client-contracts";
import { conversationProjects } from "../../services/bindings";
import { follow, useHost } from "../../services/host";
import { createConversationState } from "./conversation-state";
import { isProjectChat } from "../../services/conversation-kind";
import type { ConversationProps } from "./conversation-props";

/** Identity, subscriptions and project bindings shared by one mounted conversation. */
export interface ConversationSession {
  props: ConversationProps;
  host: ReturnType<typeof useHost>;
  state: ReturnType<typeof createConversationState>;
  phone: () => boolean;
  offline: () => boolean;
  door: () => boolean;
  globalHome: () => boolean;
  directAgent: () => string | undefined;
  title: () => string;
  group: () => boolean;
  project: () => ProjectView | undefined;
  projectNames: () => string[];
  projectChat: () => boolean;
  noFolder: () => boolean;
  isMain: () => boolean;
  manageProject: () => (() => void) | undefined;
}

export function createConversationSession(
  props: ConversationProps,
): ConversationSession {
  const host = useHost();
  const state = createConversationState(props);
  const { info, summary, draftSummary, historical, capabilities } = state;
  const phone = (): boolean => props.layout === "phone";
  const offline = (): boolean => phone() && host.disconnected();
  /** This chat is the global Leader's door, as the host has it (this version's host). */
  const door = (): boolean =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader")
      ?.conversationId === props.id;
  const globalHome = (): boolean =>
    door() && host.can("conversations.ensureGlobalLeader");
  const directAgent = (): string | undefined =>
    props.access
      ? undefined
      : (info() ?? summary() ?? draftSummary())?.directAgentId;
  const title = (): string =>
    props.taskSession?.title() ??
    (globalHome() ? leaderName(host) : undefined) ??
    info()?.name ??
    summary()?.name ??
    draftSummary()?.name ??
    (props.captain === true ? "Captain" : "Chat");
  const group = (): boolean => capabilities().group;
  const project = (): ProjectView | undefined =>
    host
      .projects()
      .find(
        (item) =>
          item.id ===
          (info()?.projectId ??
            summary()?.projectId ??
            draftSummary()?.projectId),
      );
  /** Every project the group works in, in its order: the one it says, or all of them. */
  const projects = (): ProjectView[] =>
    conversationProjects(
      info() ??
        summary() ??
        draftSummary() ?? { projectId: "", projectIds: [] },
      host.projects(),
    );
  /** A project's chat whose project lists no directory: nothing can be sent there yet. */
  const noFolder = (): boolean => {
    const one = project();
    return (
      projectChat() &&
      !historical() &&
      one?.directories !== undefined &&
      one.directories.length === 0
    );
  };
  const projectChat = (): boolean =>
    !props.access &&
    isProjectChat(
      info() ?? summary() ?? draftSummary() ?? { projectId: "" },
      new Map(host.projects().map((one) => [one.id, one])),
    );
  const isMain = (): boolean => (info()?.isMain ?? summary()?.isMain) === true;
  // The requests between agents a timeline row may be about, kept current while the chat is open.
  follow(() => (host.can("collaboration.list") ? "collaboration" : undefined));
  function projectNames(): string[] {
    return projects()
      .filter((one) => one.kind !== "agent_home")
      .map((one) => one.name);
  }
  function manageProject(): (() => void) | undefined {
    const current = project();
    const manage = props.onManageProject;
    return current && manage
      ? () => {
          manage(current.id);
        }
      : undefined;
  }
  return {
    props,
    host,
    state,
    phone,
    offline,
    door,
    globalHome,
    directAgent,
    title,
    group,
    project,
    projectNames,
    projectChat,
    noFolder,
    isMain,
    manageProject,
  };
}
