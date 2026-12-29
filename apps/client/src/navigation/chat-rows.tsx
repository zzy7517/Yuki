import { leaderName } from "../services/leader";
import { type JSX, View, computed } from "nsh";
import { uiText } from "../i18n";
import { Button, colors, control } from "../ui";
import { GlobalLeaderRow } from "./global-leader-row";
import { type ChatListState } from "./chat-list-state";
import { type ConversationSummary } from "@yuki/client-contracts";
import { projectsOf } from "../services/bindings";
import { chatFolderId, type ChatFolder } from "./project-tree";
import { GroupRow } from "./chat-list-rows";
import { GroupMenu } from "./group-actions";
import { SwarmNestedMembers } from "./swarm-members";

type ListDrag = ChatListState["sections"]["flatDrag"];

export interface ChatRows {
  rowOf: (
    group: () => ConversationSummary,
    dragged: boolean,
    branch?: boolean,
    drag?: ListDrag,
  ) => JSX.Element;
  projectRows: (folder: () => ChatFolder) => JSX.Element;
}

export function createChatRows(state: ChatListState): ChatRows {
  const { props, leaderCaption, leaderWidth } = state;
  const {
    projects,
    phone,
    direct,
    host,
    pinned,
    door,
    historical,
    globalLeader,
    running,
    recentAt,
    swarmChildren,
  } = state.catalog;
  const { menu, archive, resetting, renaming } = state.actions;
  const { contacts } = state.tree;
  const { draggable, flatDrag, searchingNow } = state.sections;
  /** A project's chat on an older host works in folders of its own: they are changed from its row's menu. */
  const hasFolders = (chat: ConversationSummary): boolean =>
    chat.type === "project" && !direct() && host.can("conversations.update");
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
  ): JSX.Element => {
    const held = drag.gesture(group().id);
    const enabled = (): boolean => draggable() && dragged;
    const choose = (then: () => void) => (): void => {
      menu.set(undefined);
      then();
    };
    const projectId = (): string => chatFolderId(group(), projects());
    const note = (): string | undefined => {
      if (pinned(group().id)) {
        return host.agent(globalLeader()?.agentId)?.name;
      }
      return door() === group().id ? leaderName(host) : undefined;
    };
    const context = (): { folder: true } | undefined => {
      if (!phone() || (direct() && !searchingNow())) {
        return undefined;
      }
      const project = projects().get(projectId());
      return project ? { folder: true as const } : undefined;
    };
    const renderGroupMenu = (target: ConversationSummary): JSX.Element => (
      <If when={menu()?.id === target.id ? menu() : undefined}>
        {(open) => (
          <GroupMenu
            pinned={pinned(target.id)}
            history={historical(target)}
            group={target}
            at={open().at}
            onClose={() => {
              menu.set(undefined);
            }}
            onRename={choose(() => {
              renaming.set(target.id);
            })}
            onArchive={choose(() => {
              archive(target);
            })}
            onResetContext={choose(() => {
              resetting.set(target.id);
            })}
            onDirectories={
              hasFolders(target)
                ? choose(() => props.onTopicDirectories?.(target.id))
                : undefined
            }
          />
        )}
      </If>
    );
    const nestedMembers = (): ReturnType<typeof swarmChildren> =>
      swarmChildren(group().id);
    return (
      <>
        <GroupRow
          leaderWidth={pinned(group().id) ? leaderWidth() : undefined}
          group={
            pinned(group().id)
              ? { ...group(), name: leaderName(host) }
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
            .map(
              (id) => projects().get(id)?.name ?? uiText("chatUnknownFolder"),
            )
            .join(" · ")}
          branch={branch}
          note={note()}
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
          {renderGroupMenu(group())}
        </GroupRow>
        <If when={!searchingNow() && nestedMembers().length > 0}>
          <SwarmNestedMembers
            coordinatorId={group().id}
            children={nestedMembers()}
            selected={props.selected}
            layout={props.layout}
            collapsed={props.collapsed}
            branch={branch}
            onConversation={props.onConversation}
            onMenu={(chatId, at) => {
              menu.set({ id: chatId, at });
            }}
            renderMenu={renderGroupMenu}
          />
        </If>
      </>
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
  return { rowOf, projectRows };
}

export function ChatLeader(input: {
  state: ChatListState;
  rows: ChatRows;
}): JSX.Element {
  const c = colors();
  const { props, catalog, leaderWidth } = input.state;
  const { home, host, phone, door } = catalog;
  const { rowOf } = input.rows;
  return (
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
                  label={leaderName(host)}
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
  );
}
