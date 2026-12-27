import type {
  CaptainOperationView,
  ConversationSummary,
  GlobalLeaderView,
} from "@yuki/client-contracts";
import {
  type Point,
  type ViewStyle,
  computed,
  effect,
  safeArea,
  signal,
  View,
  type JSX,
} from "nsh";

import type { CreateChat } from "./project-folder";

import { Sheet } from "nsh/base";

import { canHover, touchSlop } from "../ui/pointer";

import { uiText, useText } from "../i18n";
import type { TaskLinks } from "./task-links";
import { projectsOf } from "../services/bindings";
import { useHost } from "../services/host";
import { singleLeader } from "../services/project-chats";
import { chatUnreadTotal, formatUnread } from "../services/unread";
import {
  Empty,
  hint,
  Popover,
  SearchField,
  UnreadPill,
  type Layout,
  Button,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  sizes,
  SmoothScroll,
  hoverFade,
  screenInsets,
  dotSize,
  StatusDot,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../ui";
import { createDismissable } from "../ui/behaviors";
import { GroupRow } from "./chat-list-rows";
import {
  ArchiveGroup,
  archiveGroupAhead,
  GroupMenu,
  RenameGroup,
  ResetGroupContext,
} from "./group-actions";
import { groupRowsDrag } from "./group-drag";
import { groupAttention, memberWorking, openReplies } from "./group-sections";
import { activityOf, arrangeAfterDrop, arrangeGroups } from "./group-sort";
import {
  groupsOrder,
  groupsSortMode,
  setGroupsOrder,
} from "./group-sort-preference";
import { chatFolderId, freeChats } from "./project-tree";

/** Maximum height of the scrollable free-chat list inside a desktop or tablet popover. */
const popupListMaxHeight = space[64] * 5;
/** How much of the screen a phone's free-chat sheet may take. */
const sheetMaxHeight = "80%";
/** Grabber width atop the phone sheet, matching `ui/dialog.tsx` and `ui/menu-frame.tsx`. */
const grabberWidth = space[40] - space[4];

export function FreeChatsControl(props: {
  layout: Layout;
  collapsed?: boolean;
  selected: string;
  align?: "start" | "center" | "end";
  style?: ViewStyle;
  onConversation: (id: string) => void;
  taskLinks?: TaskLinks | undefined;
  onCreate: CreateChat;
  onArchived: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const text = useText();
  const host = useHost();
  const open = signal(false);
  const query = signal("");
  const menu = signal<{ id: string; at: Point } | undefined>();
  const renaming = signal("");
  const resetting = signal("");
  const archiving = signal("");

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
    !!attention().get(chat.id)?.runs;

  /** Unified list of all unarchived free chats: unbound, project-scoped, and task-workspace. */
  const chats = computed(() => {
    const items = host.conversations().filter((group) => {
      if (group.archived || group.kind !== "group" || pinned(group.id)) {
        return false;
      }
      if (group.workspaceTask) {
        return true;
      }
      return !deletedProjectIds().has(chatFolderId(group, projects()));
    });
    return arrangeGroups(items, groupsSortMode(), groupsOrder(), recentAt);
  });

  const subtitleOf = (
    chat: ConversationSummary,
  ): { text: string; badge?: string | undefined } | undefined => {
    if (chat.workspaceTask) {
      const wt = chat.workspaceTask;
      const taskLabel = `#${wt.number} ${wt.title}`.trim();
      return {
        text: taskLabel,
        badge: wt.archived ? text("archived") : undefined,
      };
    }
    const folderId = chatFolderId(chat, projects());
    if (folderId !== freeChats) {
      const name = projects().get(folderId)?.name;
      if (name !== undefined && name !== "") {
        return { text: name };
      }
    }
    return undefined;
  };

  const searchMatches = (chat: ConversationSummary, key: string): boolean => {
    if (chat.name.toLowerCase().includes(key)) {
      return true;
    }
    const wt = chat.workspaceTask;
    if (wt) {
      if (
        `#${wt.number}`.toLowerCase().includes(key) ||
        String(wt.number).includes(key) ||
        wt.title.toLowerCase().includes(key)
      ) {
        return true;
      }
    }
    const folderId = chatFolderId(chat, projects());
    if (folderId !== freeChats) {
      const folderName = projects().get(folderId)?.name;
      if (folderName?.toLowerCase().includes(key) === true) {
        return true;
      }
    }
    for (const id of projectsOf(chat)) {
      const project = projects().get(id);
      if (
        project &&
        project.kind !== "agent_home" &&
        project.name.toLowerCase().includes(key)
      ) {
        return true;
      }
    }
    return false;
  };

  const filtered = computed(() => {
    const key = query().trim().toLowerCase();
    return key ? chats().filter((chat) => searchMatches(chat, key)) : chats();
  });

  const named = (id: string): ConversationSummary | undefined =>
    host.conversations().find((group) => group.id === id);
  const unread = (): number => chatUnreadTotal(chats());
  const runningCount = (): number => chats().filter(running).length;
  const active = (): boolean =>
    chats().some((chat) => chat.id === props.selected);
  const createLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");

  const ids = (): string[] => filtered().map((chat) => chat.id);
  const draggable = (): boolean =>
    groupsSortMode() === "manual" && canHover && !query().trim();
  const drag = groupRowsDrag(ids, (id, to) => {
    setGroupsOrder(arrangeAfterDrop(groupsOrder(), ids(), id, to));
  });

  function show(next: boolean): void {
    if (!next) {
      menu.set(undefined);
      query.set("");
    }
    open.set(next);
  }

  // A disabled stack entry still blocks Escape in the editor underneath it.
  effect(() => {
    if (!open()) {
      return;
    }
    createDismissable({
      onDismiss: () => {
        show(false);
      },
      enabled: () => !menu() && !renaming() && !resetting() && !archiving(),
    });
  });

  function archive(group: ConversationSummary): void {
    if (openReplies(group) > 0) {
      archiving.set(group.id);
      return;
    }
    archiveGroupAhead(host, group);
    props.onArchived(group.id);
  }

  function startNew(): void {
    const previous = query();
    show(false);
    props.onCreate(undefined, () => {
      query.set(previous);
      show(true);
    });
  }

  function openItem(chat: ConversationSummary): void {
    show(false);
    const wt = chat.workspaceTask;
    if (wt && props.taskLinks) {
      props.taskLinks.open(wt.taskId, { kind: "session", chat });
      return;
    }
    props.onConversation(chat.id);
  }

  const statusNote = (): string | undefined => {
    if (unread() > 0) {
      return formatUnread(unread());
    }
    if (runningCount() > 0) {
      return uiText("chatRunningCount", { count: runningCount() });
    }
    return undefined;
  };

  const buttonSize = (): 28 | 44 => (phone() ? control.touch : control.md);
  const highlighted = (): boolean => active() || open();
  const slop = (): number | undefined => touchSlop(buttonSize());

  const triggerLabel = (): string => uiText("chatFreeFolder");
  const trigger = (): JSX.Element => (
    <View
      testID="free-chats-trigger"
      role="button"
      accessibilityLabel={triggerLabel()}
      accessibilityHint={statusNote()}
      accessibilityState={{
        selected: active(),
        expanded: open(),
      }}
      hitSlop={slop()}
      tooltip={
        !phone() && !open()
          ? hint([triggerLabel(), statusNote()].filter(Boolean).join(" · "), c)
          : undefined
      }
      onPress={() => {
        show(!open());
      }}
      hoverStyle={{
        backgroundColor: highlighted() ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c())}
      style={{
        width: buttonSize(),
        height: buttonSize(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        borderRadius: radius.md,
        backgroundColor: highlighted() ? c().selected : "transparent",
        cursor: "pointer",
        ...hoverFade(),
        ...props.style,
      }}
    >
      <View
        style={{
          width: icon.md,
          height: icon.md,
          position: "relative",
        }}
      >
        <Icon
          name="chat"
          size={icon.md}
          tone={highlighted() ? "ink" : "muted"}
          testID="free-chats-icon"
        />
        <If
          when={unread() > 0}
          else={
            <If when={runningCount() > 0}>
              <View
                testID="free-chats-running"
                style={{
                  position: "absolute",
                  top: -space[4],
                  right: -space[4],
                  width: dotSize,
                  height: dotSize,
                  borderRadius: radius.pill,
                  backgroundColor: c().canvas,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <StatusDot color={c().activityBlue} running />
              </View>
            </If>
          }
        >
          <UnreadPill
            testID="free-chats-unread"
            count={unread()}
            roll
            style={{
              position: "absolute",
              right: -space[4],
              top: -space[2],
              borderWidth: border.hair,
              borderColor: c().border,
            }}
          />
        </If>
      </View>
    </View>
  );

  const header = (): JSX.Element => (
    <View
      style={{
        ...row,
        height: phone() ? space[40] : space[32] + space[4],
        paddingLeft: space[16],
        paddingRight: space[8],
        gap: space[8],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        flexShrink: 0,
      }}
    >
      <Label
        variant={phone() ? "body" : "small"}
        weight={weight.strong}
        lines={1}
        style={grow}
      >
        {uiText("chatFreeFolder")}
      </Label>
      <Button
        iconTestID="free-chats-new"
        label={createLabel()}
        tooltip={phone() ? undefined : createLabel()}
        icon="plus"
        iconOnly
        tone="ghost"
        size={phone() ? control.touch : control.sm}
        iconSize={phone() ? icon.md : icon.sm}
        onPress={startNew}
      />
    </View>
  );

  const rows = (): JSX.Element => (
    <Each of={filtered()} key={(chat) => chat.id}>
      {(chat) => {
        const held = drag.gesture(chat().id);
        const choose = (then: () => void) => (): void => {
          menu.set(undefined);
          show(false);
          then();
        };
        return (
          <GroupRow
            testID={`free-chat-${chat().id}`}
            group={chat()}
            subtitle={subtitleOf(chat())}
            layout={props.layout}
            running={!phone() && running(chat())}
            activityAt={recentAt(chat())}
            note={door() === chat().id ? uiText("globalLeader") : undefined}
            selected={props.selected === chat().id}
            onPress={() => {
              openItem(chat());
            }}
            onMenu={(at) => {
              menu.set({ id: chat().id, at });
            }}
            drag={{
              active: () => drag.active() === chat().id,
              enabled: draggable,
              register: (view) => {
                drag.register(chat().id, view);
              },
              gesture: held,
            }}
          >
            <If when={menu()?.id === chat().id ? menu() : undefined}>
              {(opened) => (
                <GroupMenu
                  pinned={false}
                  group={chat()}
                  at={opened().at}
                  onClose={() => {
                    menu.set(undefined);
                  }}
                  onRename={choose(() => {
                    renaming.set(chat().id);
                  })}
                  onArchive={choose(() => {
                    archive(chat());
                  })}
                  onResetContext={choose(() => {
                    resetting.set(chat().id);
                  })}
                />
              )}
            </If>
          </GroupRow>
        );
      }}
    </Each>
  );

  const freeList = (): JSX.Element => (
    <>
      <If when={chats().length > 0}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingTop: space[8],
            paddingBottom: space[4],
          }}
        >
          <SearchField
            compact
            label={uiText("searchFreeChats")}
            placeholder={uiText("searchFreeChats")}
            value={query()}
            onChange={query.set}
          />
        </View>
      </If>
      <If
        when={filtered().length > 0}
        else={
          <If
            when={chats().length > 0}
            else={
              <Empty
                testID="free-chats-empty"
                title={text("noConversations")}
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[24],
                }}
              >
                <Button
                  label={createLabel()}
                  icon="plus"
                  tone="plain"
                  size={phone() ? control.touch : control.sm}
                  onPress={startNew}
                />
              </Empty>
            }
          >
            <Empty
              testID="free-chats-no-match"
              title={uiText("noGroupsMatch", { query: query().trim() })}
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[24],
              }}
            />
          </If>
        }
      >
        <SmoothScroll
          testID="free-chats-list"
          style={{
            flexShrink: 1,
            maxHeight: phone() ? undefined : popupListMaxHeight,
            paddingVertical: phone() ? 0 : space[4],
          }}
          scrollbar={false}
        >
          {rows()}
        </SmoothScroll>
      </If>
    </>
  );

  const body = (): JSX.Element => (
    <Compact when={!phone()}>
      {header()}
      {freeList()}
    </Compact>
  );

  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);

  return (
    <>
      <If
        when={phone()}
        else={
          <Popover
            open={open()}
            placement={props.collapsed === true ? "right" : "bottom"}
            align={props.collapsed === true ? "start" : (props.align ?? "end")}
            offset={space[4]}
            margin={space[8]}
            elevation="popover"
            onOpenChange={show}
            popupStyle={{
              width: sizes.sidebar,
              overflow: "hidden",
              borderColor: c().strong,
            }}
            trigger={trigger()}
          >
            <View testID="free-chats-popover">{body()}</View>
          </Popover>
        }
      >
        <View style={{ minWidth: 0, alignSelf: "center" }}>{trigger()}</View>
        <Sheet
          side="bottom"
          open={open()}
          onOpenChange={(event) => {
            show(event.open);
          }}
          popupStyle={{
            width: "100%",
            borderTopWidth: border.hair,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            maxHeight: sheetMaxHeight,
            paddingBottom: space[8] + bottomInset(),
          }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <View testID="free-chats-sheet" style={{ flexShrink: 1 }}>
            <View
              style={{
                alignItems: "center",
                paddingTop: space[8],
                paddingBottom: space[4],
              }}
            >
              <View
                style={{
                  width: grabberWidth,
                  height: space[4],
                  borderRadius: radius.pill,
                  backgroundColor: c().strong,
                }}
              />
            </View>
            {body()}
          </View>
        </Sheet>
      </If>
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
    </>
  );
}
