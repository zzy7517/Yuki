import { type JSX, keymap, View } from "nsh";
import { type GroupSortMode, groupSortModes } from "./group-sort";
import { MenuRule } from "../ui/menu-frame";
import { uiText, useText } from "../i18n";
import {
  SearchField,
  Segmented,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Header,
  Icon,
  row,
  border,
  control,
  icon,
  space,
} from "../ui";
import { shortcuts } from "../ui/behaviors";
import { FreeChatsControl } from "./free-chats";
import {
  sidebarMode,
  taskSort,
  groupsSortMode,
  setGroupsSortMode,
} from "./group-sort-preference";
import { RailButton } from "./rail-controls";
import type { ChatListState } from "./chat-list-state";

/** Negative right margin to align a centered icon-only button's glyph with `space[16]`. */
const toolbarButtonRightInset = -(control.sm - icon.sm) / 2;
const sortLabels: Record<GroupSortMode, Parameters<typeof uiText>[0]> = {
  manual: "groupsSortManual",
  recent: "groupsSortRecent",
  az: "groupsSortAz",
};
/** The list's heading: its tools stand at the right, on the 16px guide. */
const listHeader = {
  ...row,
  justifyContent: "flex-end",
  height: space[32],
  paddingHorizontal: space[16],
  borderBottomWidth: 1,
  flexShrink: 0,
} as const;
export function ChatToolbar(input: { state: ChatListState }): JSX.Element {
  const { props, searching, query, create, switchMode, catalog, tasks } =
    input.state;
  const { phone, direct, createLabel } = catalog;
  const { work, foldLabel, canFold, toggleFolders, foldable } = tasks;
  const c = colors();
  const text = useText();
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
  return (
    <>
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
          onChange={(value) => {
            query.set(value);
          }}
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
            ? { paddingLeft: space[8], borderBottomWidth: 0 }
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
                  when={props.layout === "desktop" && props.inSidebar !== true}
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
                      { value: "classic", label: text("projects") },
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
                      work.byTask() ? work.hasBranches() : foldable().length > 0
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
    </>
  );
}
