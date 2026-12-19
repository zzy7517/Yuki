import type {
  CaptainOperationView,
  BoardTaskView,
  ConversationSummary,
  GlobalLeaderView,
  ProjectView,
} from "@eta/client-contracts";
import type { JSX, Point, ViewRef } from "nsh";
import type { Layout } from "../components";
import type { GroupSortMode } from "./group-sort";
import type { GroupSectionName } from "./group-sections";
import { computed, effect, signal, untracked, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  Compact,
  Field,
  grow,
  Header,
  Icon,
  Label,
  row,
  sizes,
  SmoothScroll,
} from "../components";
import { EmptyState } from "../components/empty-state";
import { canHover, MenuRule } from "../components/menu";
import { control, icon, space, weight } from "../components/tokens";
import { classic, Skin } from "../components/window-style";
import { chromeBackdrop, chromeSurface } from "../ui/desktop-frame";
import { uiText, useText } from "../i18n";
import { follow, useHost } from "../services/host";
import { useLoadState } from "../services/load-status";
import { Disclosure } from "../ui";
import { projectsOf } from "../services/bindings";
import {
  hasLeader,
  mainChatIdOf,
  mainChatOf,
  pendingMainChat,
} from "../services/conversation-kind";
import {
  hasProjectChats,
  singleLeader,
  projectContacts,
  projectChatTitle,
  projectHistory,
} from "../services/project-chats";
import { chatUnreadTotal } from "../services/unread";
import {
  chatFolderId,
  chatFolders,
  freeChats,
  type ChatFolder,
} from "./project-tree";
import {
  type CreateChat,
  type ListDrag,
  ProjectHeading,
} from "./project-folder";
import { ProjectWork } from "./project-work";
import { GlobalLeaderRow } from "./global-leader-row";
import { GroupRow } from "./chat-list-rows";
import { groupRowsDrag } from "./group-drag";
import {
  ArchiveGroup,
  archiveGroupAhead,
  GroupMenu,
  RenameGroup,
  ResetGroupContext,
  restoreGroup,
} from "./group-actions";
import { sectionFolded, setSectionFolded } from "./group-fold";
import {
  activityOf,
  arrangeAfterDrop,
  arrangeGroups,
  groupSortModes,
  moveGroupTo,
} from "./group-sort";
import {
  expandedContacts,
  foldedProjects,
  foldProjects,
  projectOrder,
  groupsOrder,
  groupsSortMode,
  setGroupsOrder,
  setGroupsSortMode,
} from "./group-sort-preference";
import {
  groupAttention,
  memberWorking,
  openReplies,
  sectionGroups,
  shownWhenFolded,
} from "./group-sections";
import { RailButton } from "./rail-controls";
import { ExplorerStatus, NavIcon } from "./explorer";

/** A phone's section heading over the list ("Groups"), and a section's own heading there. */
const sectionHeight = 36;
/** A section's heading in the sidebar and the tablet's list. */
const headingHeight = space[32];
/** Negative right margin to align a centered icon-only button's glyph with `space[16]`. */
const newGroupButtonRightInset = -(control.sm - icon.sm) / 2;

const sectionLabels: Record<GroupSectionName, Parameters<typeof uiText>[0]> = {
  working: "groupSectionWorking",
  archived: "groupSectionArchived",
};

/**
 * A section's heading: the arrow before its name (pointing down while it is open, right while
 * it is folded), its name, and how many groups stand under it. The whole row folds the section.
 */
function SectionHeading(props: {
  section: GroupSectionName;
  count: number;
  layout: Layout;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  const tree = (): boolean => props.layout !== "phone" && classic(skin());
  const label = uiText(sectionLabels[props.section]);
  return (
    <Disclosure.Root
      open={() => !sectionFolded(props.section)}
      onOpenChange={(open) => setSectionFolded(props.section, !open)}
    >
      <Disclosure.Trigger
        label={`${label} ${props.count}`}
        style={{
          height: props.layout === "phone" ? sectionHeight : headingHeight,
          marginTop: tree() || props.layout === "phone" ? 0 : space[4],
          paddingHorizontal: tree() ? space[12] : space[16],
          flexShrink: 0,
          borderBottomWidth: props.layout === "phone" ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <If when={tree()} else={<Caption text={label} style={grow} />}>
          <NavIcon name="folder" size={icon.md} />
          <Label variant="small" weight={weight.strong} style={grow}>
            {label}
          </Label>
        </If>
        <Label variant="caption" tone="muted">
          {props.count}
        </Label>
      </Disclosure.Trigger>
    </Disclosure.Root>
  );
}

export interface ChatListProps {
  layout: Layout;
  selected: string;
  onConversation: (id: string) => void;
  onGlobalLeader?: () => void;
  onOpenContact?: (projectId: string, agentId: string) => void;
  onOpenTask?: ((id: string) => void) | undefined;
  onCreate: CreateChat;
  /** A repeated jump to the same conversation still reveals its folder. */
  locate?: { id: string };
  /** A group was archived from its menu: it left the list. */
  onArchived: (id: string) => void;
  /** The search and command palette, opened from the list's header (DESIGN §12). */
  onPalette: () => void;
  /** The project whose main chat is open and has no chat yet (the Leader version). */
  project?: string;
  /** A project's name pressed: its main chat opens (the Leader version's host). */
  onOpenProject?: (projectId: string) => void;
  /** The project's settings, from its row's menu. */
  onManageProject?: (projectId: string) => void;
  /** A project's chat's working directories are to be changed (asked of its row's menu). */
  onTopicDirectories?: (conversationId: string) => void;
}

export function ChatList(
  props: ChatListProps & {
    phoneStatus?: () => JSX.Element;
    width?: number;
    selectedTask?: string;
    collapsed?: boolean;
    /** A tablet's list folds away: the button that does it, in the list's header. */
    onFold?: () => void;
    attachFold?: (node: ViewRef | null) => void;
  },
): JSX.Element {
  const text = useText();
  const c = colors();
  const host = useHost();
  const searching = signal(false);
  const query = signal("");
  const load = useLoadState({ targets: () => ["conversations"] });
  // The group whose menu is open, and where in its row; then the dialog it chose.
  const menu = signal<{ id: string; at: Point } | undefined>(undefined);
  const renaming = signal("");
  const archiving = signal("");
  const resetting = signal("");
  const named = (id: string): ConversationSummary | undefined =>
    host.conversations().find((group) => group.id === id);
  const phone = (): boolean => props.layout === "phone";
  const skin = Skin();
  const explorer = (): boolean => !phone() && classic(skin());
  const captionTools = (): boolean => props.layout === "desktop" && explorer();
  const projects = computed(
    () => new Map(host.projects().map((project) => [project.id, project])),
  );
  /**
   * This host has the Leader: a project's row is its main chat, and the chats under it are the
   * other topics. An older host lists every chat under its project, as before.
   */
  const asChat = (): boolean => hasLeader(host);
  const direct = (): boolean => hasProjectChats(host);
  const historical = (chat: ConversationSummary): boolean =>
    projectHistory(host, chat);
  const home = (): boolean => host.can("conversations.ensureGlobalLeader");
  const leaderWidth = (): number | undefined =>
    props.layout === "desktop" ? (props.width ?? sizes.sidebar) : undefined;
  const globalLeader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const door = (): string | undefined => globalLeader()?.conversationId;
  const pinned = (id: string): boolean => home() && door() === id;
  // Only a navigation event can undo a manual fold or change a user's filter.
  let followed = "";
  let lastJump: ChatListProps["locate"];
  effect(() => {
    const id = props.selected;
    const jump = props.locate?.id === id ? props.locate : undefined;
    if (!id || pinned(id)) {
      followed = "";
      return;
    }
    const item = named(id);
    if (item && (item.kind !== "group" || item.archived)) {
      return;
    }
    // The project's main chat, open before it has a chat: its folder is shown open too.
    const pending = !item ? props.project : undefined;
    if (!item && !pending) {
      return;
    }
    if (direct() && !expandedContacts.loaded()) {
      return;
    }
    if ((!phone() || direct()) && !foldedProjects.loaded()) {
      return;
    }
    const folder =
      phone() && !direct()
        ? ""
        : item
          ? chatFolderId(item, projects())
          : pending;
    const mark = JSON.stringify([id, folder]);
    if (mark === followed && lastJump === jump) {
      return;
    }
    followed = mark;
    lastJump = jump;
    untracked(() => {
      if (direct() && (item?.isMain || pending)) {
        return;
      }
      if (!phone() || direct()) {
        foldProjects([folder ?? ""], false, direct());
      }
    });
  });
  /** New chat: a free chat with the default agent; a topic, where a project is named. */
  const create = (): void => props.onCreate();
  const createLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");
  const headerCreateLabel = (): string => createLabel();
  const listCreateLabel = (): string => createLabel();
  /** The live groups (`kind` is `group`: Captain's own row is elsewhere). */
  const live = (): ConversationSummary[] =>
    host
      .conversations()
      .filter(
        (group) =>
          !group.archived && group.kind === "group" && !pinned(group.id),
      );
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
  /**
   * A chat as the phone's one run of rows names it: on this host's version a project's main chat
   * reads under the project's name, the row being the project's.
   */
  const titled = (chat: ConversationSummary): ConversationSummary => {
    if (!asChat()) {
      return chat;
    }
    if (chat.directAgentId) {
      return { ...chat, name: projectChatTitle(host, chat) };
    }
    const project = projects().get(chatFolderId(chat, projects()));
    return project && mainChatOf(project, [chat])
      ? { ...chat, name: project.name }
      : chat;
  };
  /** What the search leaves of them: a few rows by name, not the list's places. */
  const matches = (): ConversationSummary[] => {
    const wanted = query().trim().toLowerCase();
    return arrangeGroups(
      live()
        .map(titled)
        .filter((group) => group.name.toLowerCase().includes(wanted)),
      groupsSortMode(),
      groupsOrder(),
      recentAt,
    );
  };
  const running = (chat: ConversationSummary): boolean =>
    chat.participants.some((p) => memberWorking(p.status)) ||
    !!attention().get(chat.id)?.runs;
  /** The projects with no chat yet: their row is the main chat, open before it has one. */
  const quiet = (): ProjectView[] =>
    asChat()
      ? host
          .projects()
          .filter(
            (project) => !project.archived && project.kind !== "agent_home",
          )
      : [];
  /**
   * Whether a project's page before the first message stands for it: so until its main chat
   * exists. One whose main chat is put away is not that page any more (its first message would
   * go into the chat that is put away): the chat is brought back from Archived instead.
   */
  const awaiting = (project: ProjectView): boolean =>
    !mainChatIdOf(project, host.conversations());
  const folders = computed(() => {
    const mode = groupsSortMode();
    return chatFolders(
      arrangeGroups(live(), mode, groupsOrder(), recentAt),
      projects(),
      mode,
      projectOrder.get(),
      uiText("chatFreeFolder"),
      uiText("chatUnknownFolder"),
      quiet(),
      mode === "recent" && props.layout === "desktop" && singleLeader(host)
        ? host.tasks()
        : undefined,
    );
  });
  const projectIds = (): string[] =>
    folders()
      .map((folder) => folder.id)
      .filter((id) => id !== freeChats);
  const projectDrag = groupRowsDrag(projectIds, (id, to) => {
    const listed = projectIds();
    if (listed.indexOf(id) === to) {
      return;
    }
    // Start from the order on screen, leaving filtered-out projects in their saved slots.
    const moved = moveGroupTo(listed, id, to);
    const visible = new Set(listed);
    let index = 0;
    const saved = projectOrder
      .get()
      .map((key) => (visible.has(key) ? moved[index++]! : key));
    projectOrder.set([...saved, ...moved.slice(index)]);
    setGroupsSortMode("manual");
  });
  const folded = computed(() => new Set(foldedProjects.get()));
  const expanded = computed(() => new Set(expandedContacts.get()));
  const folderOpen = (id: string): boolean =>
    direct() && id ? expanded().has(id) : !folded().has(id);
  const mainOf = (folder: ChatFolder): ConversationSummary | undefined =>
    asChat() && folder.project
      ? mainChatOf(folder.project, folder.chats)
      : undefined;
  const contacts = (folder: ChatFolder) =>
    folder.project ? projectContacts(host, folder.project, folder.chats) : [];
  const projectTasks = computed(() => {
    const result = new Map<string, BoardTaskView[]>();
    if (singleLeader(host) && props.onOpenTask) {
      for (const task of host.tasks()) {
        if (
          !task.projectId ||
          task.archivedAt != null ||
          task.status === "done" ||
          task.status === "cancelled" ||
          task.status === "backlog"
        ) {
          continue;
        }
        const tasks = result.get(task.projectId) ?? [];
        tasks.push(task);
        result.set(task.projectId, tasks);
      }
    }
    return result;
  });
  const showProjectWork = (folder: ChatFolder): boolean =>
    props.layout === "desktop" &&
    !explorer() &&
    direct() &&
    singleLeader(host) &&
    !!folder.project;
  const hasWork = (folder: ChatFolder): boolean =>
    showProjectWork(folder) || projectTasks().has(folder.id);
  const foldable = computed(() =>
    folders().filter(
      (folder) =>
        folder.chats.length > (mainOf(folder) ? 1 : 0) ||
        contacts(folder).length > 0 ||
        hasWork(folder),
    ),
  );
  const canFold = (): boolean =>
    foldable().some((folder): boolean => folderOpen(folder.id));
  const foldLabel = (): string =>
    uiText(canFold() ? "chatFoldProjects" : "chatExpandProjects");
  const toggleFolders = (): void =>
    foldProjects(
      foldable().map((folder) => folder.id),
      canFold(),
      direct(),
    );
  /** The phone retains its working section. */
  const placed = computed(() =>
    sectionGroups(
      live().map(titled),
      groupsSortMode(),
      groupsOrder(),
      attention(),
    ),
  );
  /** The projects with no chat, each a row of its own in the phone's run: it opens the chat. */
  const waiting = (): ProjectView[] =>
    phone() && props.onOpenProject
      ? quiet().filter(
          (project) =>
            awaiting(project) &&
            !live().some(
              (chat) => chatFolderId(chat, projects()) === project.id,
            ),
        )
      : [];
  const waitingRow = (project: ProjectView): ConversationSummary => ({
    id: pendingMainChat(project.id),
    projectId: project.id,
    kind: "group",
    name: project.name,
    archived: false,
    stewardId: project.leaderAgentId ?? null,
    type: "project",
    participants: [],
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
    preview: "",
    lastMessageAt: null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  });
  const phoneProject = (
    project: ProjectView,
    chat?: ConversationSummary,
  ):
    | { topicOf: string; leader?: undefined }
    | { leader: string; topicOf?: undefined } => {
    if (chat && !mainChatOf(project, [chat])) {
      return { topicOf: project.name };
    }
    const leader =
      project.leaderAgentId &&
      (host.agent(project.leaderAgentId)?.name ?? project.leaderAgentId);
    return {
      leader: leader
        ? `${uiText("leader")} · ${leader}`
        : uiText("leaderUnset"),
    };
  };
  const working = (): ConversationSummary[] => placed().working;
  const shownWorking = computed(() =>
    sectionFolded("working")
      ? working().filter((group) => shownWhenFolded(group, props.selected))
      : working(),
  );
  /** The live groups that are not at work, under no heading. */
  const rest = (): ConversationSummary[] => placed().rest;
  /** The archived groups, the foot of the list, in the order the live ones read. */
  const archived = computed(() =>
    arrangeGroups(
      host
        .conversations()
        .filter((group) => group.archived && group.kind === "group"),
      groupsSortMode(),
      groupsOrder(),
    ),
  );
  const archivedCount = (): number => {
    const counts = host.archiveCounts();
    if (!counts) {
      return archived().length;
    }
    return counts.chat + counts.group;
  };
  follow(() =>
    host.archiveCounts() &&
    archivedCount() &&
    !sectionFolded("archived") &&
    !props.collapsed
      ? "archivedConversations"
      : undefined,
  );
  const searchingNow = (): boolean => !!query().trim();
  /** A project's chat on this host works in folders of its own: they are changed from its row's menu. */
  const hasFolders = (chat: ConversationSummary): boolean =>
    asChat() &&
    chat.type === "project" &&
    !direct() &&
    host.can("conversations.update");
  /** Chat drag stays inside its project and is available only in manual order. */
  const draggable = (): boolean =>
    groupsSortMode() === "manual" && canHover && !searchingNow();
  const restIds = (): string[] => rest().map((group): string => group.id);
  const flatDrag = groupRowsDrag(restIds, (id, to) =>
    setGroupsOrder(arrangeAfterDrop(groupsOrder(), restIds(), id, to)),
  );
  /** Archives a group its menu named: at once unless a reply of a member stands open, which is
   * asked about first (`ArchiveGroup`), as stopping it cannot be taken back quietly. */
  const archive = (group: ConversationSummary): void => {
    if (openReplies(group) > 0) {
      archiving.set(group.id);
      return;
    }
    archiveGroupAhead(host, group);
    props.onArchived(group.id);
  };
  const sortLabels: Record<GroupSortMode, Parameters<typeof uiText>[0]> = {
    manual: "groupsSortManual",
    recent: "groupsSortRecent",
    az: "groupsSortAz",
  };
  /** The sort control: a popup off phones, the titled sheet on one (see `ActionMenu`). */
  const sortMenu = (): JSX.Element => (
    <ActionMenu
      label={uiText("groupsSortMenu")}
      sheetTitle={uiText("groupsSortMenu")}
      noCaret
      leading={<Icon name="sort" size={icon.sm} tone="muted" />}
      triggerStyle={{
        minWidth: space[24],
        width: space[24],
        height: space[24],
        paddingHorizontal: 0,
      }}
    >
      <Each of={[...groupSortModes]}>
        {(mode) => (
          <ActionItem
            label={uiText(sortLabels[mode()])}
            checked={groupsSortMode() === mode()}
            onSelect={() => setGroupsSortMode(mode())}
          />
        )}
      </Each>
    </ActionMenu>
  );
  /** The list's heading: its tools stand at the right, on the 16px guide. */
  const listHeader = {
    ...row,
    justifyContent: "flex-end",
    height: space[32],
    paddingHorizontal: space[16],
    borderBottomWidth: 1,
    flexShrink: 0,
  } as const;
  /**
   * One group's row, with its menu where it was asked for; `dragged` says its section takes a
   * drag. A choice closes the menu before it acts (`choose`): the menu's own closing waits on
   * its animation, and the row may be gone before that (archived at once), and come back.
   */
  const rowOf = (
    group: () => ConversationSummary,
    dragged: boolean,
    branch?: { continues: () => boolean },
    drag: ListDrag = flatDrag,
    /** A project's row in the rail (its main chat, under the project's name): the project's own choices stand first in the menu. */
    ofProject = false,
  ) => {
    const held = drag.gesture(group().id);
    const enabled = (): boolean => draggable() && dragged;
    const choose =
      (then: () => void): (() => void) =>
      (): void => {
        menu.set(undefined);
        then();
      };
    const projectId = (): string => chatFolderId(group(), projects());
    const projectName = (): string =>
      projects().get(projectId())?.name ?? group().name;
    const context = ():
      | { topicOf: string; leader?: undefined }
      | { leader: string; topicOf?: undefined }
      | undefined => {
      if (!phone() || !asChat() || (direct() && !searchingNow())) {
        return;
      }
      const project = projects().get(projectId());
      return project ? phoneProject(project, group()) : undefined;
    };
    return (
      <GroupRow
        leaderWidth={pinned(group().id) ? leaderWidth() : undefined}
        group={
          pinned(group().id)
            ? { ...group(), name: uiText("globalLeader") }
            : group()
        }
        history={historical(group())}
        project={context()}
        layout={props.layout}
        collapsed={props.collapsed}
        running={!phone() && running(group())}
        activityAt={recentAt(group())}
        linkedProjects={projectsOf(group())
          .slice(1)
          .map((id) => projects().get(id)?.name ?? uiText("chatUnknownFolder"))
          .join(" · ")}
        locate={props.locate}
        branch={Boolean(branch)}
        continues={branch?.continues()}
        note={
          pinned(group().id)
            ? host.agent(globalLeader()?.agentId)?.name
            : door() === group().id
              ? uiText("globalLeader")
              : undefined
        }
        selected={props.selected === group().id}
        onPress={() => props.onConversation(group().id)}
        onMenu={(at) => menu.set({ id: group().id, at })}
        drag={{
          active: () => drag.active() === group().id,
          enabled,
          register: (view) => drag.register(group().id, view),
          gesture: held,
        }}
      >
        <If when={menu()?.id === group().id ? menu() : undefined}>
          {(open) => (
            <GroupMenu
              pinned={pinned(group().id)}
              history={historical(group())}
              group={group()}
              at={open().at}
              onClose={() => menu.set(undefined)}
              onRename={choose(() => renaming.set(group().id))}
              onArchive={choose(() => archive(group()))}
              onResetContext={choose(() => resetting.set(group().id))}
              onDirectories={
                hasFolders(group())
                  ? choose(() => props.onTopicDirectories?.(group().id))
                  : undefined
              }
              project={
                ofProject ? (
                  <>
                    <If when={!direct()}>
                      <ActionItem
                        label={uiText("newTopicIn", { project: projectName() })}
                        onSelect={choose(() => props.onCreate(projectId()))}
                      />
                    </If>
                    <If when={props.onManageProject}>
                      <ActionItem
                        label={uiText("manageProject")}
                        onSelect={choose(() =>
                          props.onManageProject?.(projectId()),
                        )}
                      />
                    </If>
                    <MenuRule
                      style={{ height: 1, backgroundColor: c().border }}
                    />
                  </>
                ) : undefined
              }
            />
          )}
        </If>
      </GroupRow>
    );
  };
  /** Contacts without a chat are just navigation. Only an explicit press asks
   * the host to open one. Old transcripts sit directly under the project. */
  const projectRows = (folder: () => ChatFolder): JSX.Element => {
    const people = computed(() => contacts(folder()));
    const other = computed(() => {
      const shown = new Set(people().map((person) => person.chat?.id));
      return folder().chats.filter((one) => !one.isMain && !shown.has(one.id));
    });
    return (
      <>
        <Each of={people()} key={(person) => person.agentId}>
          {(person) => (
            <If
              when={person().chat}
              else={
                <GroupRow
                  group={{
                    ...waitingRow(folder().project!),
                    id: `contact:${folder().id}:${person().agentId}`,
                    name: person().name,
                    directAgentId: person().agentId,
                    stewardId: person().agentId,
                  }}
                  layout={props.layout}
                  collapsed={props.collapsed}
                  branch
                  selected={false}
                  onPress={() =>
                    props.onOpenContact?.(folder().id, person().agentId)
                  }
                />
              }
            >
              {(chat) =>
                rowOf(() => ({ ...chat(), name: person().name }), false, {
                  continues: () => false,
                })
              }
            </If>
          )}
        </Each>
        <Each of={other()} key={(chat) => chat.id}>
          {(chat, index) =>
            rowOf(() => (historical(chat()) ? chat() : titled(chat())), false, {
              continues: () => index() + 1 < other().length,
            })
          }
        </Each>
      </>
    );
  };
  /**
   * The projects, each a row with the other topics of it under it. On this host's version the
   * row is the project's main chat (its selected state and unread are the main chat's) and the
   * main chat is not listed again under it; an older host lists every chat of the project.
   */
  const projectTree = (): JSX.Element => (
    <Each of={folders()} key={(folder) => folder.id}>
      {(folder) => {
        const chats = (): ConversationSummary[] => folder().chats;
        const main = (): ConversationSummary | undefined => mainOf(folder());
        const byAgent = (): boolean => direct() && !!folder().project;
        const tasks = (): BoardTaskView[] =>
          projectTasks().get(folder().id) ?? [];
        const topics = (): ConversationSummary[] =>
          main() ? chats().filter((chat) => chat.id !== main()!.id) : chats();
        const ids = (): string[] => topics().map((chat): string => chat.id);
        const drag = groupRowsDrag(ids, (id, to) =>
          setGroupsOrder(arrangeAfterDrop(groupsOrder(), ids(), id, to)),
        );
        /** The row's pill: the main chat's own while the topics show, the folder's while folded. */
        const unread = (): number =>
          main() && folderOpen(folder().id)
            ? main()!.unread
            : chatUnreadTotal(chats());
        const working = (): number => chats().filter(running).length;
        return (
          <>
            <ProjectHeading
              folder={folder()}
              open={folderOpen(folder().id)}
              selected={props.selected}
              project={props.project}
              asChat={asChat()}
              direct={byAgent()}
              work={showProjectWork(folder()) ? tasks() : undefined}
              phone={phone()}
              hasTopics={
                topics().length > 0 ||
                contacts(folder()).length > 0 ||
                hasWork(folder())
              }
              main={main()?.id}
              running={working()}
              mainRunning={main() ? running(main()!) : false}
              unread={unread()}
              drag={projectDrag}
              onCreate={props.onCreate}
              onOpenProject={props.onOpenProject}
              onManageProject={props.onManageProject}
            />
            <If when={folderOpen(folder().id) && byAgent()}>
              <If when={showProjectWork(folder())}>
                <ProjectWork
                  project={folder().project!}
                  tasks={tasks()}
                  mainRunning={
                    !!main()?.participants.some((person) =>
                      memberWorking(person.status),
                    )
                  }
                  selectedTask={props.selectedTask}
                  onOpenTask={(id) => props.onOpenTask?.(id)}
                />
              </If>
              <If when={singleLeader(host) && !showProjectWork(folder())}>
                <Each of={tasks()} key={(task) => task.id}>
                  {(task) => (
                    <View
                      style={{
                        ...row,
                        paddingLeft: space[24],
                        paddingRight: space[8],
                      }}
                    >
                      <Button
                        label={`#${task().number} ${task().title}`}
                        tone="ghost"
                        icon="tasks"
                        size={phone() ? control.touch : control.md}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          justifyContent: "flex-start",
                        }}
                        onPress={() => props.onOpenTask?.(task().id)}
                      />
                    </View>
                  )}
                </Each>
              </If>
              {projectRows(folder)}
            </If>
            <If when={folderOpen(folder().id) && !byAgent()}>
              <Each of={topics()} key={(chat) => chat.id}>
                {(chat, index) =>
                  rowOf(
                    chat,
                    true,
                    {
                      continues: () => index() + 1 < topics().length,
                    },
                    drag,
                  )
                }
              </Each>
            </If>
          </>
        );
      }}
    </Each>
  );
  /**
   * A folder's rows in the rail (the sidebar folded, and a classic skin's narrow tree), read as
   * the expanded tree is: the project's own row first, then the topics under it. The project's
   * row is its main chat under the project's name, or, for a project that has no chat yet, the
   * page before the first message; so a project is reached, a topic of it is made and its menu
   * is had from the rail too.
   */
  const railFolder = (folder: ChatFolder): JSX.Element => {
    const chats = (): ConversationSummary[] =>
      folders().find((one) => one.id === folder.id)?.chats ?? [];
    const main = (): ConversationSummary | undefined =>
      asChat() && folder.project
        ? mainChatOf(folder.project, chats())
        : undefined;
    const topics = (): ConversationSummary[] =>
      main() ? chats().filter((chat) => chat.id !== main()!.id) : chats();
    /** The main chat as the project's row: selected while it is open, named as the project is. */
    const row = () => (main() ? { ...main()!, name: folder.name } : undefined);
    return (
      <>
        <If when={row()}>
          {(project) => rowOf(project, false, undefined, flatDrag, true)}
        </If>
        <If
          when={
            !row() && folder.project && asChat() && awaiting(folder.project)
          }
        >
          <GroupRow
            group={waitingRow(folder.project!)}
            layout={props.layout}
            collapsed
            selected={props.project === folder.id}
            onPress={() => props.onOpenProject?.(folder.id)}
          />
        </If>
        <Each of={topics()} key={(chat) => chat.id}>
          {(chat) => rowOf(() => titled(chat()), false)}
        </Each>
      </>
    );
  };
  const sectionsView = (): JSX.Element => (
    <>
      <If when={phone() && !direct()} else={projectTree()}>
        <If when={working().length}>
          <SectionHeading
            section="working"
            count={working().length}
            layout={props.layout}
          />
          <Each of={shownWorking()} key={(group) => group.id}>
            {(group, index) =>
              rowOf(group, false, {
                continues: () => index() + 1 < shownWorking().length,
              })
            }
          </Each>
        </If>
        <Each of={rest()} key={(group) => group.id}>
          {(group) => rowOf(group, true)}
        </Each>
        <If when={waiting().length}>
          <Each of={waiting()} key={(project) => project.id}>
            {(project) => (
              <GroupRow
                group={waitingRow(project())}
                project={phoneProject(project())}
                layout={props.layout}
                selected={props.project === project().id}
                onPress={() => props.onOpenProject?.(project().id)}
              />
            )}
          </Each>
        </If>
      </If>
      <If when={archivedCount()}>
        <SectionHeading
          section="archived"
          count={archivedCount()}
          layout={props.layout}
        />
        <If when={!sectionFolded("archived")}>
          <Each of={archived()} key={(group) => group.id}>
            {(group, index) => (
              <GroupRow
                group={titled(group())}
                history={historical(group())}
                layout={props.layout}
                branch
                continues={index() + 1 < archived().length}
                selected={false}
                onPress={() => {}}
                restore={{
                  label: uiText("restoreGroup"),
                  onPress: () => restoreGroup(host, group()),
                }}
              />
            )}
          </Each>
        </If>
      </If>
    </>
  );
  return (
    <Compact when={!phone()}>
      <View
        {...chromeBackdrop(skin(), props.layout === "tablet")}
        style={{
          ...(phone() || props.layout === "desktop"
            ? grow
            : {
                width: props.width ?? sizes.tabletList,
                height: "100%",
                flexShrink: 0,
              }),
          backgroundColor: phone()
            ? c().canvas
            : props.layout === "desktop"
              ? "transparent"
              : chromeSurface(skin(), c()),
          borderRightWidth: props.layout === "tablet" ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <If when={props.layout !== "desktop"}>
          <Header
            title={text("chat")}
            layout={props.layout}
            background={phone() ? "canvas" : "none"}
            inset={phone() ? space[16] : space[12]}
            end={phone() ? space[4] : undefined}
          >
            <View style={{ flex: 1 }} />
            <If when={phone()}>
              <Button
                label={text("searchConversations")}
                icon="search"
                iconOnly
                tone="ghost"
                size={control.touch}
                iconSize={icon.md}
                style={{ marginRight: -space[8] }}
                onPress={() => searching.set(!searching())}
              />
            </If>
            <If when={phone()}>
              <View>{sortMenu()}</View>
            </If>
            <Button
              label={headerCreateLabel()}
              tooltip={phone() ? undefined : headerCreateLabel()}
              icon="plus"
              iconOnly
              tone={phone() ? "ghost" : "plain"}
              size={phone() ? control.touch : undefined}
              iconSize={phone() ? icon.md : undefined}
              onPress={create}
            />
            <If when={props.onFold}>
              <RailButton
                label={text("collapseSidebar")}
                icon="sidebar"
                size={control.md}
                iconSize={icon.md}
                expanded
                attach={props.attachFold}
                onPress={() => props.onFold?.()}
              />
            </If>
          </Header>
        </If>
        {props.phoneStatus?.()}
        <If when={searching()}>
          <Field
            label={text("searchConversations")}
            value={query()}
            onChange={query.set}
          />
        </If>
        {/* A classic skin's collapsed rail has no tool of its own here: the window's caption has
            them (palette, new chat), and the heading is not drawn. */}
        <If when={!props.collapsed || !captionTools()}>
          <View
            testID="chat-list-head"
            style={{
              ...(phone() ? { flexShrink: 0 } : listHeader),
              ...(!phone() ? { borderColor: c().border } : {}),
              ...(props.collapsed
                ? { justifyContent: "center", paddingHorizontal: 0 }
                : {}),
            }}
          >
            <If when={!phone()}>
              <If
                when={props.collapsed}
                else={
                  <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                    <If when={foldable().length > 0}>
                      <Button
                        label={foldLabel()}
                        tooltip={foldLabel()}
                        icon={canFold() ? "collapseAll" : "expandAll"}
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        iconSize={icon.sm}
                        onPress={toggleFolders}
                      />
                    </If>
                    {sortMenu()}
                    <If when={!captionTools()}>
                      <Button
                        label={uiText("paletteOpen")}
                        icon="search"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        iconSize={icon.sm}
                        iconTestID="sidebar-palette-icon"
                        onPress={() => props.onPalette()}
                      />
                      <If when={props.layout === "desktop"}>
                        <Button
                          label={listCreateLabel()}
                          tooltip={listCreateLabel()}
                          icon="plus"
                          iconOnly
                          tone="ghost"
                          size={control.sm}
                          iconSize={icon.sm}
                          iconTestID="sidebar-new-group-icon"
                          onPress={create}
                          style={{
                            backgroundColor: "transparent",
                            marginRight: newGroupButtonRightInset,
                          }}
                        />
                      </If>
                    </If>
                  </View>
                }
              >
                <RailButton
                  label={listCreateLabel()}
                  icon="plus"
                  onPress={create}
                />
              </If>
            </If>
          </View>
        </If>
        <If when={home()}>
          <View
            style={{
              flexShrink: 0,
              borderBottomWidth: phone() ? 0 : 1,
              borderColor: c().border,
            }}
          >
            <If
              when={host.conversation(door())}
              else={
                <If
                  when={leaderWidth()}
                  else={
                    <Button
                      label={uiText("globalLeader")}
                      icon="chat"
                      iconOnly={props.collapsed}
                      tone="ghost"
                      size={phone() ? control.touch : control.md}
                      onPress={() => props.onGlobalLeader?.()}
                    />
                  }
                >
                  {(width) => (
                    <GlobalLeaderRow
                      width={width()}
                      collapsed={props.collapsed}
                      onPress={() => props.onGlobalLeader?.()}
                    />
                  )}
                </If>
              }
            >
              {(chat) => rowOf(chat, false)}
            </If>
          </View>
        </If>
        <SmoothScroll style={grow} scrollbar={false}>
          {/* Phone search and the collapsed rail read flat. The full list includes archived chats. */}
          <If when={searchingNow()}>
            <Each of={matches()} key={(group) => group.id}>
              {(group) => rowOf(group, false)}
            </Each>
            <If when={matches().length === 0}>
              <EmptyState
                size="row"
                status="empty"
                loading={null}
                error={null}
                empty={{
                  title: uiText("noGroupsMatch", { query: query() }),
                  actions: [
                    {
                      label: uiText("clearSearch"),
                      onPress: (): void => query.set(""),
                    },
                  ],
                }}
                announce
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                }}
              />
            </If>
          </If>
          <If when={!searchingNow() && props.collapsed}>
            <Each of={folders()} key={(folder) => folder.id}>
              {(folder) => railFolder(folder())}
            </Each>
          </If>
          <If when={!searchingNow() && !props.collapsed}>
            {sectionsView()}
            <If when={live().length === 0 && !home()}>
              <EmptyState
                size="row"
                status={load.shown()}
                loading={uiText("loadingConversations")}
                error={{
                  title: uiText("conversationsDidNotLoad"),
                  retry: load.retry,
                  retrying: load.retrying(),
                }}
                empty={{
                  title: text("noConversations"),
                  actions: [{ label: listCreateLabel(), onPress: create }],
                }}
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                }}
              />
            </If>
          </If>
        </SmoothScroll>
        <If when={explorer() && !props.collapsed}>
          <ExplorerStatus />
        </If>
        <If when={named(renaming())}>
          {(group) => (
            <RenameGroup
              group={group()}
              phone={phone()}
              onClose={() => renaming.set("")}
            />
          )}
        </If>
        <If when={named(resetting())}>
          {(group) => (
            <ResetGroupContext
              group={group()}
              phone={phone()}
              onClose={() => resetting.set("")}
            />
          )}
        </If>
        <If when={named(archiving())}>
          {(group) => (
            <ArchiveGroup
              group={group()}
              phone={phone()}
              onClose={() => archiving.set("")}
              onArchived={props.onArchived}
            />
          )}
        </If>
      </View>
    </Compact>
  );
}
