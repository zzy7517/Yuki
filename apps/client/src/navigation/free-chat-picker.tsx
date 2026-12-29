import { leaderName } from "../services/leader";
import { type ConversationSummary } from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { uiText, useText } from "../i18n";
import {
  SearchField,
  Button,
  colors,
  Compact,
  grow,
  Label,
  row,
  SmoothScroll,
  border,
  control,
  icon,
  space,
  Empty,
  weight,
} from "../ui";
import { GroupRow } from "./chat-list-rows";
import { GroupMenu } from "./group-actions";
import { SwarmNestedMembers } from "./swarm-members";
import type { ChatActions } from "./chat-actions";
import type { FreeChatsProps } from "./chat-list-props";
import type { FreeChatList } from "./free-chat-list";

/** Maximum height of the scrollable free-chat list inside a desktop or tablet popover. */
const popupListMaxHeight = space[64] * 5;
export function FreeChatPicker(input: {
  control: FreeChatsProps;
  list: FreeChatList;
  actions: ChatActions;
  show: (open: boolean) => void;
}): JSX.Element {
  const props = input.control;
  const { show } = input;
  const { menu, renaming, resetting, archive } = input.actions;
  const { phone, createLabel, running, recentAt, door, host } =
    input.list.catalog;
  const { drag, draggable, subtitleOf, chats, filtered, query, swarmChildren } =
    input.list;
  const c = colors();
  const text = useText();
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
        const renderGroupMenu = (target: ConversationSummary): JSX.Element => (
          <If when={menu()?.id === target.id ? menu() : undefined}>
            {(opened) => (
              <GroupMenu
                pinned={false}
                group={target}
                at={opened().at}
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
              />
            )}
          </If>
        );
        const nestedMembers = (): ReturnType<typeof swarmChildren> =>
          swarmChildren(chat().id);
        return (
          <>
            <GroupRow
              testID={`free-chat-${chat().id}`}
              group={chat()}
              subtitle={subtitleOf(chat())}
              layout={props.layout}
              running={!phone() && running(chat())}
              activityAt={recentAt(chat())}
              note={door() === chat().id ? leaderName(host) : undefined}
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
              {renderGroupMenu(chat())}
            </GroupRow>
            <If when={query().trim() === "" && nestedMembers().length > 0}>
              <SwarmNestedMembers
                coordinatorId={chat().id}
                children={nestedMembers()}
                selected={props.selected}
                layout={props.layout}
                onConversation={(id) => {
                  const found = chats().find((item) => item.id === id);
                  if (found !== undefined) {
                    openItem(found);
                  } else {
                    show(false);
                    props.onConversation(id);
                  }
                }}
                onMenu={(chatId, at) => {
                  menu.set({ id: chatId, at });
                }}
                renderMenu={renderGroupMenu}
              />
            </If>
          </>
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
            onChange={(value) => {
              query.set(value);
            }}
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

  return (
    <Compact when={!phone()}>
      {header()}
      {freeList()}
    </Compact>
  );
}
