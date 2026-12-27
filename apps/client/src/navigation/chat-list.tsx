import {
  compareTaskPinned,
  type CaptainOperationView,
  type BoardTaskView,
  type ConversationSummary,
  type GlobalLeaderView,
  type ProjectView,
} from "@yuki/client-contracts";
import {
  type JSX,
  type Point,
  type ScrollRef,
  type ViewRef,
  computed,
  effect,
  keymap,
  signal,
  untracked,
  View,
} from "nsh";

import {
  type GroupSortMode,
  activityOf,
  arrangeAfterDrop,
  arrangeGroups,
  groupSortModes,
  moveGroupTo,
} from "./group-sort";
import {
  type GroupSectionName,
  groupAttention,
  memberWorking,
  openReplies,
  sectionGroups,
  shownWhenFolded,
} from "./group-sections";

import { EmptyState } from "../components/empty-state";
import { MenuRule } from "../ui/menu-frame";
import { canHover } from "../ui/pointer";

import { chromeBackdrop, chromeSurface } from "../ui/desktop-frame";
import { uiText, useText } from "../i18n";
import { follow, useHost } from "../services/host";
import { useLoadState } from "../services/load-status";
import {
  Disclosure,
  SearchField,
  Segmented,
  type Layout,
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
  border,
  control,
  icon,
  space,
} from "../ui";
import { shortcuts } from "../ui/behaviors";
import { codexLeaderCaption } from "../components/runtime-mark";
import { projectsOf } from "../services/bindings";
import {
  hasProjectChats,
  singleLeader,
  projectContacts,
  projectHistory,
  type ProjectContact,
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
import { FreeChatsControl } from "./free-chats";
import { ProjectWork, TaskL2Children, WorkingAgents } from "./project-work";
import type { TaskLinks } from "./task-links";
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
  expandedContacts,
  sidebarMode,
  taskSort,
  foldedProjects,
  foldProjects,
  projectOrder,
  groupsOrder,
  groupsSortMode,
  setGroupsOrder,
  setGroupsSortMode,
} from "./group-sort-preference";

import { createWorkList } from "./work-list";
import { RailButton } from "./rail-controls";

/** A phone's section heading over the list ("Groups"), and a section's own heading there. */
const sectionHeight = 36;
/** A section's heading in the sidebar and the tablet's list. */
const headingHeight = space[32];
/** Negative right margin to align a centered icon-only button's glyph with `space[16]`. */
const toolbarButtonRightInset = -(control.sm - icon.sm) / 2;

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
  const label = uiText(sectionLabels[props.section]);
  return (
    <Disclosure.Root
      open={() => !sectionFolded(props.section)}
      onOpenChange={(open) => {
        setSectionFolded(props.section, !open);
      }}
    >
      <Disclosure.Trigger
        label={`${label} ${props.count}`}
        style={{
          height: props.layout === "phone" ? sectionHeight : headingHeight,
          marginTop: props.layout === "phone" ? 0 : space[4],
          paddingHorizontal: space[16],
          flexShrink: 0,
          borderBottomWidth: props.layout === "phone" ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <Caption text={label} style={grow} />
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
  taskLinks?: TaskLinks | undefined;
  onCreate: CreateChat;
  /** A repeated jump to the same conversation still reveals its folder. */
  locate?: { id: string };
  /** A group was archived from its menu: it left the list. */
  onArchived: (id: string) => void;
  /** The search and command palette, opened from the list's header (DESIGN §12). */
  onPalette: () => void;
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
    /** Mounted inside `DesktopSidebar`, whose top bar already renders the Free chats button. */
    inSidebar?: boolean;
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
  const menu = signal<{ id: string; at: Point } | undefined>();
  const renaming = signal("");
  const archiving = signal("");
  const resetting = signal("");
  const named = (id: string): ConversationSummary | undefined =>
    host.conversations().find((group) => group.id === id);
  const phone = (): boolean => props.layout === "phone";
  const projects = computed(
    () => new Map(host.projects().map((project) => [project.id, project])),
  );
  /** A host with project chats lists them under the project, by agent. */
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
  const leaderCaption = ():
    | { mark: "codex" | undefined; text: string }
    | undefined => {
    const one = host.agent(globalLeader()?.agentId);
    return one ? codexLeaderCaption(one) : undefined;
  };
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
    if (!item) {
      return;
    }
    if (direct() && !expandedContacts.loaded()) {
      return;
    }
    if ((!phone() || direct()) && !foldedProjects.loaded()) {
      return;
    }
    const folder = chatFolderId(item, projects());
    if (folder === freeChats) {
      return;
    }
    const mark = JSON.stringify([id, folder]);
    if (mark === followed && lastJump === jump) {
      return;
    }
    followed = mark;
    lastJump = jump;
    untracked(() => {
      if (!phone() || direct()) {
        foldProjects([folder ?? ""], false, direct());
      }
    });
  });
  /** New chat: a free chat with the default agent; a topic, where a project is named. */
  const create = (): void => {
    props.onCreate();
  };
  const createLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");
  const deletedProjectIds = computed(
    () => new Set(host.deletedProjects().map((project) => project.id)),
  );
  /** The live groups (`kind` is `group`: Captain's own row is elsewhere). */
  const live = (): ConversationSummary[] =>
    host
      .conversations()
      .filter(
        (group) =>
          !group.archived &&
          group.kind === "group" &&
          !pinned(group.id) &&
          !deletedProjectIds().has(chatFolderId(group, projects())),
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
  /** What the search leaves of them: a few rows by name, not the list's places. */
  const matches = (): ConversationSummary[] => {
    const wanted = query().trim().toLowerCase();
    return arrangeGroups(
      live().filter((group) => group.name.toLowerCase().includes(wanted)),
      groupsSortMode(),
      groupsOrder(),
      recentAt,
    );
  };
  const running = (chat: ConversationSummary): boolean =>
    chat.participants.some((p) => memberWorking(p.status)) ||
    !!attention().get(chat.id)?.runs;
  /** The projects with no chat yet: their row is a title with a “+”, which starts one. */
  const quiet = (): ProjectView[] =>
    hasProjectChats(host)
      ? host
          .projects()
          .filter(
            (project) => !project.archived && project.kind !== "agent_home",
          )
      : [];
  const tree = computed(() => {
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
  const folders = (): ChatFolder[] => tree().projects;
  const projectIds = (): string[] => folders().map((folder) => folder.id);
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
  const contacts = (folder: ChatFolder): ProjectContact[] =>
    folder.project ? projectContacts(host, folder.project, folder.chats) : [];
  const projectTasks = computed(() => {
    const result = new Map<string, BoardTaskView[]>();
    if (singleLeader(host) && props.taskLinks) {
      for (const task of host.tasks()) {
        if (
          task.projectId === undefined ||
          task.projectId === null ||
          task.projectId === "" ||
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
      for (const tasks of result.values()) {
        tasks.sort(compareTaskPinned);
      }
    }
    return result;
  });
  const work = createWorkList(
    () =>
      props.layout === "desktop" && direct() && props.taskLinks !== undefined,
    () => props.selectedTask,
    folders,
    projectTasks,
  );
  let scroll: ScrollRef | undefined;
  const offsets = { classic: 0, tasks: 0 };
  function switchMode(mode: "classic" | "tasks"): void {
    if (sidebarMode.get() === mode) {
      return;
    }
    const y = offsets[mode];
    queueMicrotask(() => scroll?.scrollTo({ y, animated: false }));
    sidebarMode.set(mode);
  }
  const showProjectWork = (folder: ChatFolder): boolean =>
    props.layout === "desktop" &&
    direct() &&
    singleLeader(host) &&
    !!folder.project;
  const hasWork = (folder: ChatFolder): boolean =>
    projectTasks().has(folder.id);
  const foldable = computed(() =>
    folders().filter(
      (folder) =>
        folder.chats.length > 0 ||
        contacts(folder).length > 0 ||
        hasWork(folder),
    ),
  );
  const canFold = (): boolean =>
    work.byTask()
      ? work.canFold()
      : foldable().some((folder) => folderOpen(folder.id));
  const foldLabel = (): string =>
    work.byTask()
      ? uiText(canFold() ? "sidebarFoldTasks" : "sidebarExpandTasks")
      : uiText(canFold() ? "chatFoldProjects" : "chatExpandProjects");
  const toggleFolders = (): void => {
    work.byTask()
      ? work.toggleAll()
      : foldProjects(
          foldable().map((folder) => folder.id),
          canFold(),
          direct(),
        );
  };
  /** The phone retains its working section. */
  const placed = computed(() =>
    sectionGroups(live(), groupsSortMode(), groupsOrder(), attention()),
  );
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
    !work.byTask() &&
    host.archiveCounts() &&
    archivedCount() &&
    !sectionFolded("archived") &&
    props.collapsed !== true
      ? "archivedConversations"
      : undefined,
  );
  const searchingNow = (): boolean => !!query().trim();
  /** A project's chat on an older host works in folders of its own: they are changed from its row's menu. */
  const hasFolders = (chat: ConversationSummary): boolean =>
    chat.type === "project" && !direct() && host.can("conversations.update");
  /** Chat drag stays inside its project and is available only in manual order. */
  const draggable = (): boolean =>
    groupsSortMode() === "manual" && canHover && !searchingNow();
  const restIds = (): string[] => rest().map((group) => group.id);
  const flatDrag = groupRowsDrag(restIds, (id, to) => {
    setGroupsOrder(arrangeAfterDrop(groupsOrder(), restIds(), id, to));
  });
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
  const sortTitle = (): string =>
    uiText(work.byTask() ? "sidebarTaskOptions" : "groupsSortMenu");
  const sortMenu = (): JSX.Element => (
    <ActionMenu
      label={sortTitle()}
      sheetTitle={sortTitle()}
      noCaret
      leading={<Icon name="sort" size={icon.sm} tone="muted" />}
      triggerStyle={{
        minWidth: space[24],
        width: space[24],
        height: space[24],
        paddingHorizontal: 0,
      }}
    >
      <If
        when={work.byTask()}
        else={
          <Each of={[...groupSortModes]}>
            {(mode) => (
              <ActionItem
                label={uiText(sortLabels[mode()])}
                checked={groupsSortMode() === mode()}
                onSelect={() => {
                  setGroupsSortMode(mode());
                }}
              />
            )}
          </Each>
        }
      >
        <Each of={["recent", "az"] as const}>
          {(mode) => (
            <ActionItem
              label={uiText(sortLabels[mode()])}
              checked={taskSort.get() === mode()}
              onSelect={() => {
                taskSort.set(mode());
              }}
            />
          )}
        </Each>
        <MenuRule style={{ height: 1, backgroundColor: c().border }} />
        <ActionItem
          label={uiText("sidebarBacklog")}
          checked={work.backlog()}
          onSelect={() => {
            work.backlog.set(!work.backlog());
          }}
        />
        <ActionItem
          label={uiText("sidebarHistory")}
          checked={work.history()}
          onSelect={() => {
            work.history.set(!work.history());
          }}
        />
      </If>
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
    branch = false,
    drag: ListDrag = flatDrag,
    /** A project's row in the rail (its main chat, under the project's name): the project's own choices stand first in the menu. */
    ofProject = false,
  ): JSX.Element => {
    const held = drag.gesture(group().id);
    const enabled = (): boolean => draggable() && dragged;
    const choose = (then: () => void) => (): void => {
      menu.set(undefined);
      then();
    };
    const projectId = (): string => chatFolderId(group(), projects());
    const projectName = (): string =>
      projects().get(projectId())?.name ?? group().name;
    const context = (): { folder: true } | undefined => {
      if (!phone() || (direct() && !searchingNow())) {
        return undefined;
      }
      const project = projects().get(projectId());
      return project ? { folder: true as const } : undefined;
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
        branch={branch}
        note={
          pinned(group().id)
            ? host.agent(globalLeader()?.agentId)?.name
            : door() === group().id
              ? uiText("globalLeader")
              : undefined
        }
        leaderMark={pinned(group().id) ? leaderCaption()?.mark : undefined}
        leaderText={
          pinned(group().id) && leaderCaption()?.mark
            ? leaderCaption()?.text
            : undefined
        }
        selected={props.selected === group().id}
        onPress={() => {
          props.onConversation(group().id);
        }}
        onMenu={(at) => {
          menu.set({ id: group().id, at });
        }}
        drag={{
          active: () => drag.active() === group().id,
          enabled,
          register: (view) => {
            drag.register(group().id, view);
          },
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
              onClose={() => {
                menu.set(undefined);
              }}
              onRename={choose(() => {
                renaming.set(group().id);
              })}
              onArchive={choose(() => {
                archive(group());
              })}
              onResetContext={choose(() => {
                resetting.set(group().id);
              })}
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
                        onSelect={choose(() => {
                          props.onCreate(projectId());
                        })}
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
   * the host to open one. Old transcripts, and the historical main chat, sit directly under
   * the project. */
  const projectRows = (folder: () => ChatFolder): JSX.Element => {
    const people = computed(() => contacts(folder()));
    const other = computed(() => {
      const shown = new Set(people().map((person) => person.chat?.id));
      return folder().chats.filter((one) => !shown.has(one.id));
    });
    const contact = (person: {
      agentId: string;
      name: string;
    }): ConversationSummary => ({
      id: `contact:${folder().id}:${person.agentId}`,
      projectId: folder().id,
      kind: "group",
      name: person.name,
      archived: false,
      directAgentId: person.agentId,
      stewardId: person.agentId,
      participants: [],
      lastSeq: 0,
      readSeq: 0,
      unread: 0,
      preview: "",
      lastMessageAt: null,
      createdAt: folder().project?.createdAt ?? 0,
      updatedAt: folder().project?.updatedAt ?? 0,
    });
    return (
      <>
        <Each of={people()} key={(person) => person.agentId}>
          {(person) => (
            <If
              when={person().chat}
              else={
                <GroupRow
                  group={contact(person())}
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
                rowOf(() => ({ ...chat(), name: person().name }), false, true)
              }
            </If>
          )}
        </Each>
        <Each of={other()} key={(chat) => chat.id}>
          {(chat) => rowOf(chat, false, true)}
        </Each>
      </>
    );
  };
  /** Both layouts use the same rows and selection. Only classic sections own a folder. */
  const workTree = (): JSX.Element => (
    <Each of={work.sections()} key={(section) => section.key}>
      {(section) => {
        const folder = (): ChatFolder | undefined => section().folder;
        const chats = (): ConversationSummary[] => folder()?.chats ?? [];
        const open = (): boolean => {
          const current = folder();
          return !current || folderOpen(current.id);
        };
        const byAgent = (): boolean =>
          !folder() || (direct() && !!folder()?.project);
        const tasks = (): BoardTaskView[] => section().tasks;
        const fullRows = (): boolean => {
          const current = folder();
          return !current || showProjectWork(current);
        };
        const hasSelectedTask = (): boolean =>
          props.selectedTask !== undefined &&
          props.selectedTask !== "" &&
          tasks().some((task) => task.id === props.selectedTask);
        const hasSelectedChat = (): boolean =>
          (props.selectedTask === undefined ||
            props.selectedTask === "" ||
            !singleLeader(host)) &&
          chats().some((chat) => chat.id === props.selected);
        // Only a folded project carries the selected highlight; expanded, the active child row does.
        const headingSelected = (): boolean =>
          !open() && (hasSelectedTask() || hasSelectedChat());
        const ids = (): string[] => chats().map((chat) => chat.id);
        const drag = groupRowsDrag(ids, (id, to) => {
          setGroupsOrder(arrangeAfterDrop(groupsOrder(), ids(), id, to));
        });
        const taskChatList = (): ConversationSummary[] => {
          const ids = new Set(tasks().map((task) => task.id));
          if (!ids.size) {
            return [];
          }
          return live().filter(
            (chat) =>
              chat.workspaceTask !== undefined &&
              ids.has(chat.workspaceTask.taskId),
          );
        };
        /** The row's pill: the folder's unread chats (including L2 task free chats), theirs to show once it is open. */
        const unread = (): number =>
          chatUnreadTotal([...chats(), ...taskChatList()]);
        const working = (): number =>
          [...chats(), ...taskChatList()].filter(running).length;
        return (
          <>
            <If when={folder()}>
              {(group) => (
                <ProjectHeading
                  folder={group()}
                  open={open()}
                  selected={headingSelected()}
                  direct={byAgent()}
                  work={fullRows() ? tasks() : undefined}
                  phone={phone()}
                  hasTopics={
                    chats().length > 0 ||
                    contacts(group()).length > 0 ||
                    hasWork(group())
                  }
                  running={working()}
                  unread={unread()}
                  drag={projectDrag}
                  onCreate={props.onCreate}
                  onManageProject={props.onManageProject}
                />
              )}
            </If>
            <If when={open() && byAgent()}>
              <If when={fullRows()}>
                <ProjectWork
                  layout={work.layout()}
                  tasks={tasks()}
                  selectedTask={props.selectedTask}
                  taskLinks={props.taskLinks}
                  onChatMenu={(chatId, at) => {
                    menu.set({ id: chatId, at });
                  }}
                />
              </If>
              <If when={singleLeader(host) && !fullRows()}>
                <Each of={tasks()} key={(task) => task.id}>
                  {(task) => (
                    <>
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
                          onPress={() => {
                            props.taskLinks?.open(task().id, "main");
                          }}
                        />
                      </View>
                      <TaskL2Children
                        task={task()}
                        selectedTask={props.selectedTask}
                        phone={phone()}
                        indent={space[32] + space[8]}
                        taskLinks={props.taskLinks}
                        onChatMenu={(chatId, at) => {
                          menu.set({ id: chatId, at });
                        }}
                      />
                    </>
                  )}
                </Each>
              </If>
              <If when={folder()}>{(group) => projectRows(group)}</If>
            </If>
            <If when={open() && !byAgent()}>
              <Each of={chats()} key={(chat) => chat.id}>
                {(chat) => rowOf(chat, true, true, drag)}
              </Each>
            </If>
          </>
        );
      }}
    </Each>
  );
  const sectionsView = (): JSX.Element => (
    <>
      <If when={phone() && !direct()} else={workTree()}>
        <If when={working().length}>
          <SectionHeading
            section="working"
            count={working().length}
            layout={props.layout}
          />
          <Each of={shownWorking()} key={(group) => group.id}>
            {(group) => rowOf(group, false, true)}
          </Each>
        </If>
        <Each of={rest()} key={(group) => group.id}>
          {(group) => rowOf(group, true)}
        </Each>
      </If>
      <If when={!work.byTask() && archivedCount()}>
        <SectionHeading
          section="archived"
          count={archivedCount()}
          layout={props.layout}
        />
        <If when={!sectionFolded("archived")}>
          <Each of={archived()} key={(group) => group.id}>
            {(group) => (
              <GroupRow
                group={group()}
                history={historical(group())}
                layout={props.layout}
                branch
                selected={false}
                onPress={() => {}}
                restore={{
                  label: uiText("restoreGroup"),
                  onPress: () => {
                    restoreGroup(host, group());
                  },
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
        {...chromeBackdrop(props.layout === "tablet")}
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
              : chromeSurface(c()),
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
            gap={space[4]}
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
                onPress={() => {
                  searching.set(!searching());
                }}
              />
              <View>{sortMenu()}</View>
              <If
                when={direct()}
                else={
                  <Button
                    label={createLabel()}
                    icon="plus"
                    iconOnly
                    tone="ghost"
                    size={control.touch}
                    iconSize={icon.md}
                    onPress={create}
                  />
                }
              >
                <FreeChatsControl
                  taskLinks={props.taskLinks}
                  layout="phone"
                  selected={props.selected}
                  onConversation={props.onConversation}
                  onCreate={props.onCreate}
                  onArchived={props.onArchived}
                />
              </If>
            </If>
            <If when={!phone()}>
              <FreeChatsControl
                taskLinks={props.taskLinks}
                layout="tablet"
                selected={props.selected}
                onConversation={props.onConversation}
                onCreate={props.onCreate}
                onArchived={props.onArchived}
              />
            </If>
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
          <SearchField
            label={text("searchConversations")}
            value={query()}
            onChange={query.set}
          />
        </If>

        <View
          testID="chat-list-head"
          style={{
            ...(phone() ? { flexShrink: 0 } : listHeader),
            ...(!phone() ? { borderColor: c().border } : {}),
            // Match the inset rows: the capsule starts at 8px, its label at 16px.
            ...(props.inSidebar === true &&
            work.available() &&
            props.collapsed !== true
              ? { paddingLeft: space[8] }
              : {}),
            ...(props.collapsed === true
              ? { justifyContent: "center", paddingHorizontal: 0 }
              : {}),
          }}
        >
          <If when={!phone()}>
            <If
              when={props.collapsed}
              else={
                <>
                  <If
                    when={
                      props.layout === "desktop" && props.inSidebar !== true
                    }
                  >
                    <FreeChatsControl
                      taskLinks={props.taskLinks}
                      layout="desktop"
                      align="start"
                      selected={props.selected}
                      onConversation={props.onConversation}
                      onCreate={props.onCreate}
                      onArchived={props.onArchived}
                    />
                    <View style={grow} />
                  </If>
                  <If when={work.available()}>
                    <Segmented<"classic" | "tasks">
                      options={[
                        { value: "classic", label: uiText("sidebarClassic") },
                        { value: "tasks", label: uiText("sidebarTasks") },
                      ]}
                      subtle
                      labelVariant="caption"
                      paddingHorizontal={
                        props.inSidebar === true
                          ? space[8] - border.hair
                          : space[8]
                      }
                      value={sidebarMode.get()}
                      onChange={switchMode}
                    />
                    <View style={grow} />
                  </If>
                  <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                    <If
                      when={
                        work.byTask()
                          ? work.hasBranches()
                          : foldable().length > 0
                      }
                    >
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
                    <Button
                      label={uiText("paletteOpen")}
                      tooltip={uiText("paletteOpenShortcut", {
                        key: keymap.label(shortcuts.palette),
                      })}
                      icon="search"
                      iconOnly
                      tone="ghost"
                      size={control.sm}
                      iconSize={icon.sm}
                      iconTestID="sidebar-palette-icon"
                      onPress={() => {
                        props.onPalette();
                      }}
                      style={{ marginRight: toolbarButtonRightInset }}
                    />
                  </View>
                </>
              }
            >
              <FreeChatsControl
                taskLinks={props.taskLinks}
                layout="desktop"
                collapsed
                selected={props.selected}
                onConversation={props.onConversation}
                onCreate={props.onCreate}
                onArchived={props.onArchived}
              />
            </If>
          </If>
        </View>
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
        <View style={grow}>
          <SmoothScroll
            ref={(node) => {
              scroll = node;
            }}
            onScroll={(event) => {
              offsets[work.byTask() ? "tasks" : "classic"] = event.offset.y;
            }}
            style={grow}
            scrollbar={false}
          >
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
                        onPress: () => {
                          query.set("");
                        },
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
              <WorkingAgents
                projects={projects()}
                chats={live()}
                selected={props.selected}
                selectedTask={props.selectedTask}
                onOpenTask={props.taskLinks?.open}
                onConversation={props.onConversation}
              />
            </If>
            <If when={!searchingNow() && props.collapsed !== true}>
              {sectionsView()}
              <If when={work.byTask() && !work.sections()[0]?.tasks.length}>
                <Label
                  variant="small"
                  tone="muted"
                  style={{ padding: space[16] }}
                >
                  {uiText("noTasksMatchTheFilters")}
                </Label>
              </If>
              <If
                when={
                  !work.byTask() &&
                  (phone() && !direct()
                    ? live().length === 0
                    : folders().length === 0 && archivedCount() === 0) &&
                  !home()
                }
              >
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
                    actions:
                      phone() && !direct()
                        ? [{ label: createLabel(), onPress: create }]
                        : [],
                  }}
                  style={{
                    paddingHorizontal: space[16],
                    paddingVertical: space[12],
                  }}
                />
              </If>
            </If>
          </SmoothScroll>
        </View>
        <If when={named(renaming())}>
          {(group) => (
            <RenameGroup
              group={group()}
              phone={phone()}
              onClose={() => {
                renaming.set("");
              }}
            />
          )}
        </If>
        <If
          when={((): { at: Point; group: ConversationSummary } | undefined => {
            const opened = menu();
            const group = opened ? named(opened.id) : undefined;
            return opened && group?.workspaceTask
              ? { at: opened.at, group }
              : undefined;
          })()}
        >
          {(opened) => (
            <GroupMenu
              pinned={false}
              group={opened().group}
              at={opened().at}
              onClose={() => {
                menu.set(undefined);
              }}
              onRename={() => {
                const id = opened().group.id;
                menu.set(undefined);
                renaming.set(id);
              }}
              onArchive={() => {
                const group = opened().group;
                menu.set(undefined);
                archive(group);
              }}
              onResetContext={() => {
                const id = opened().group.id;
                menu.set(undefined);
                resetting.set(id);
              }}
            />
          )}
        </If>
        <If when={named(resetting())}>
          {(group) => (
            <ResetGroupContext
              group={group()}
              phone={phone()}
              onClose={() => {
                resetting.set("");
              }}
            />
          )}
        </If>
        <If when={named(archiving())}>
          {(group) => (
            <ArchiveGroup
              group={group()}
              phone={phone()}
              onClose={() => {
                archiving.set("");
              }}
              onArchived={props.onArchived}
            />
          )}
        </If>
      </View>
    </Compact>
  );
}
