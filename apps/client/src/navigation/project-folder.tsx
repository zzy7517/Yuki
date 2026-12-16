import type { ChatListKind } from "./chat-list-tab";
import type { ChatFolder } from "./project-tree";
import type { groupRowsDrag } from "./group-drag";
import { View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  chosenEdge,
  colors,
  focusRing,
  Icon,
  Label,
  row,
} from "../components";
import { canHover } from "../components/menu";
import { control, icon, opacity, space, weight } from "../components/tokens";
import { StatusDot } from "../components/status-dot";
import { uiText, useText } from "../i18n";
import { chatUnreadTotal } from "../services/unread";
import { hint, UnreadPill } from "../ui";
import { NavIcon } from "./explorer";
import { foldProjects } from "./group-sort-preference";
import { freeChats } from "./project-tree";

export type CreateChat = (kind: ChatListKind, projectId?: string) => void;
export type ListDrag = ReturnType<typeof groupRowsDrag>;

export function NewChatMenu(props: {
  label: string;
  projectId?: string;
  onCreate: CreateChat;
  header?: boolean;
}) {
  const text = useText();
  return (
    <ActionMenu
      label={props.label}
      sheetTitle={props.label}
      noCaret
      leading={
        <Icon
          name="plus"
          size={icon.sm}
          testID={props.header ? "sidebar-new-group-icon" : undefined}
        />
      }
      triggerStyle={{
        minWidth: control.sm,
        width: control.sm,
        height: control.sm,
        paddingHorizontal: 0,
        marginRight: props.header ? -(control.sm - icon.sm) / 2 : 0,
      }}
    >
      <ActionItem
        label={uiText("chatNewDirect")}
        onSelect={() => props.onCreate("chat", props.projectId)}
      />
      <ActionItem
        label={text("newGroupChat")}
        onSelect={() => props.onCreate("group", props.projectId)}
      />
    </ActionMenu>
  );
}

export function RunningChats(props: { count?: number }) {
  const c = colors();
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
      <StatusDot color={c().blue} running />
      <Label variant="caption" tone="blue">
        {props.count === undefined
          ? uiText("running")
          : uiText("chatRunningCount", { count: props.count })}
      </Label>
    </View>
  );
}

export function ProjectHeading(props: {
  folder: ChatFolder;
  open: boolean;
  selected: string;
  running: number;
  drag: ListDrag;
  onCreate: CreateChat;
}) {
  const c = colors();
  const id = () => props.folder.id;
  const free = () => id() === freeChats;
  const current = () =>
    !props.open &&
    props.folder.chats.some((chat) => chat.id === props.selected);
  const unread = () => chatUnreadTotal(props.folder.chats);
  const draggable = () => canHover && !free();
  const held = props.drag.gesture(id());
  const label = () =>
    uiText("chatNewInProject", { project: props.folder.name });
  return (
    <View
      style={{
        ...row,
        height: space[32],
        flexShrink: 0,
        paddingRight: space[16] - (control.sm - icon.sm) / 2,
        backgroundColor: current() ? c().selected : "transparent",
        ...chosenEdge(c(), current(), space[12]),
      }}
    >
      <View
        ref={(node) => props.drag.register(id(), node)}
        role="button"
        accessibilityLabel={props.folder.name}
        accessibilityState={{ expanded: props.open, selected: current() }}
        tooltip={hint(props.folder.project?.display, c)}
        onPress={() => foldProjects([id()], props.open)}
        onPressDown={held.onPressDown}
        onPanStart={draggable() ? held.onPanStart : undefined}
        onPanEnd={draggable() ? held.onPanEnd : undefined}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          gap: space[4],
          height: "100%",
          flex: 1,
          minWidth: 0,
          cursor: draggable() ? "grab" : "pointer",
          paddingRight: props.open ? 0 : (control.sm - icon.sm) / 2,
          opacity:
            draggable() && props.drag.active() === id() ? opacity.muted : 1,
        }}
      >
        <Icon
          name={props.open ? "down" : "right"}
          size={icon.sm}
          tone="muted"
        />
        <NavIcon name={free() ? "chat" : "folder"} size={icon.md} />
        <Label
          variant="small"
          weight={weight.strong}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.folder.name}
        </Label>
        <If when={!props.open && props.running > 0}>
          <RunningChats count={props.running} />
        </If>
        <If when={!props.open && unread() > 0}>
          <UnreadPill count={unread()} roll />
        </If>
      </View>
      <If when={props.open && free()}>
        <Button
          label={label()}
          icon="plus"
          iconOnly
          size={control.sm}
          iconSize={icon.sm}
          tone="ghost"
          onPress={() => props.onCreate("chat")}
        />
      </If>
      <If
        when={
          props.open && props.folder.project && !props.folder.project.archived
        }
      >
        <NewChatMenu
          label={label()}
          projectId={id()}
          onCreate={props.onCreate}
        />
      </If>
    </View>
  );
}
