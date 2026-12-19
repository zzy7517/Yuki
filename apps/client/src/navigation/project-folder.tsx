import type { BoardTaskView } from "@eta/client-contracts";
import { ProjectWorkSummary } from "./project-work";
import { projectChatLocation } from "../services/project-chats";
import type { ChatFolder } from "./project-tree";
import type { groupRowsDrag } from "./group-drag";
import type { JSX } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
} from "../components";
import { canHover, touchScreen } from "../components/menu";
import { hoverFade } from "../components/motion";
import { StatusDot } from "../components/status-dot";
import {
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../components/tokens";
import { uiText } from "../i18n";
import { hint, UnreadPill } from "../ui";
import { NavIcon } from "./explorer";
import { foldProjects } from "./group-sort-preference";
import { freeChats } from "./project-tree";
import { signal, View } from "nsh";

/**
 * Making a chat. No project: a free chat with the default agent. With one: a topic of that
 * project, made at once (no members to pick: anyone on the project's machine can be named).
 */
export type CreateChat = (projectId?: string) => void;
export type ListDrag = ReturnType<typeof groupRowsDrag>;

export function RunningChats(props: { count?: number }): JSX.Element {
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

/** The fold's arrow, a target of its own: the name beside it opens the chat, not the fold. */
function FoldArrow(props: {
  phone?: boolean;
  open: boolean;
  name: string;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={uiText(
        props.open ? "chatFoldProject" : "chatExpandProject",
        {
          project: props.name,
        },
      )}
      accessibilityState={{ expanded: props.open }}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        width: props.phone ? control.touch : control.sm,
        height: props.phone ? control.touch : control.sm,
        borderRadius: radius.sm,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <Icon name={props.open ? "down" : "right"} size={icon.sm} tone="muted" />
    </View>
  );
}

/**
 * A project's row in the sidebar. On this host's version it is the project's main chat: the
 * fold's arrow, the name (which opens the chat), "+" (a new topic, made at once) and "…" (the
 * project) are each their own target, and the row carries the main chat's selected state and
 * unread. On an older host, and for the free chats' folder, the row is a heading that folds.
 */
export function ProjectHeading(props: {
  folder: ChatFolder;
  open: boolean;
  selected: string;
  /** The project whose main chat is open and has no chat yet (the Leader version). */
  project?: string;
  /** This host has the main chat: the row is it. */
  asChat: boolean;
  hasTopics: boolean;
  /** Modern desktop projects with a dedicated LEAD row. */
  work?: BoardTaskView[];
  direct?: boolean;
  phone?: boolean;
  /** The main chat's id, once the project has one: the row is selected while that chat is open,
   * or while the project's main chat is open before it has a chat (`project`). A topic of the
   * project open, the row is not: the topic's own row is. */
  main?: string;
  /** How many of the folder's chats have someone at work. */
  running: number;
  /** Whether the main chat itself has someone at work. */
  mainRunning?: boolean;
  /** What the row's pill counts: the main chat's unread, or the folder's while folded. */
  unread: number;
  drag: ListDrag;
  onCreate: CreateChat;
  onOpenProject?: (projectId: string) => void;
  onManageProject?: (projectId: string) => void;
}): JSX.Element {
  const c = colors();
  const id = (): string => props.folder.id;
  const free = (): boolean => id() === freeChats;
  const live = (): boolean => !free() && props.asChat;
  // The pending main chat's project (`project`; "" while none is, which is the free folder's id).
  const pending = (): boolean => !!props.project && props.project === id();
  const current = (): boolean =>
    live()
      ? pending() || (props.main !== undefined && props.selected === props.main)
      : props.folder.chats.some((chat) => chat.id === props.selected) ||
        pending();
  const draggable = (): boolean => canHover && !free();
  const held = props.drag.gesture(id());
  const topicLabel = (): string =>
    uiText(free() || !props.asChat ? "chatNewInProject" : "newTopicIn", {
      project: props.folder.name,
    });
  const fold = (): void => foldProjects([id()], props.open, props.direct);
  const face = (children?: JSX.Element): JSX.Element => (
    <View
      ref={(node) => props.drag.register(id(), node)}
      role="button"
      accessibilityLabel={props.folder.name}
      accessibilityState={
        live()
          ? { selected: current() }
          : { expanded: props.open, selected: current() }
      }
      tooltip={hint(
        props.direct
          ? projectChatLocation(props.folder.project)
          : props.folder.project?.display,
        c,
      )}
      onPress={
        live() ? (): void | undefined => props.onOpenProject?.(id()) : fold
      }
      onPressDown={held.onPressDown}
      onPanStart={draggable() ? held.onPanStart : undefined}
      onPanEnd={draggable() ? held.onPanEnd : undefined}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        gap: space[4],
        height: "100%",
        flex: 1,
        minWidth: 0,
        cursor: draggable() ? "grab" : "pointer",
        paddingRight: space[4],
        opacity:
          draggable() && props.drag.active() === id() ? opacity.muted : 1,
      }}
    >
      {children}
      <If when={!props.work}>
        <NavIcon
          name={free() ? "chat" : "folder"}
          size={icon.md}
          tone={current() ? "ink" : "muted"}
        />
      </If>
      <Label
        variant={props.work ? "body" : "small"}
        weight={
          props.work && (props.open || current() || props.work.length)
            ? weight.strong
            : current()
              ? weight.medium
              : weight.regular
        }
        tone={props.work || current() || props.unread > 0 ? "ink" : "mutedInk"}
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {props.folder.name}
      </Label>
      {/* In the desktop work tree the LEAD row shows main-chat activity. */}
      <If when={!props.work && live() && props.open && props.mainRunning}>
        <RunningChats />
      </If>
      <If when={(!live() || !props.open) && props.running > 0 && !props.work}>
        <RunningChats count={props.running} />
      </If>
      <If when={props.unread > 0}>
        <UnreadPill count={props.unread} roll />
      </If>
    </View>
  );
  const hovered = signal(false);
  const focused = signal(false);
  const showCreate = (): boolean =>
    !live() || !canHover || touchScreen || current() || hovered() || focused();
  const topic = (): JSX.Element => (
    <Button
      label={topicLabel()}
      tooltip={topicLabel()}
      icon="plus"
      iconOnly
      size={control.sm}
      iconSize={icon.sm}
      style={{ opacity: showCreate() ? 1 : 0 }}
      iconTestID={`sidebar-new-topic-${id()}`}
      tone="ghost"
      onPress={() => props.onCreate(free() ? undefined : id())}
    />
  );
  return (
    <View
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => focused.set(true)}
      onFocusOut={() => focused.set(false)}
      style={{
        ...row,
        height: props.phone
          ? control.touch
          : props.work
            ? space[32] + space[4]
            : space[32],
        flexShrink: 0,
        ...(props.phone
          ? {
              paddingLeft: space[12],
              paddingRight: space[16] - (control.sm - icon.sm) / 2,
            }
          : {
              marginHorizontal: space[8],
              marginTop: props.work ? space[4] : space[1],
              marginBottom: space[1],
              paddingLeft: space[4],
              paddingRight: props.work
                ? space[8]
                : space[8] - (control.sm - icon.sm) / 2,
              borderRadius: radius.md,
            }),
        backgroundColor: current()
          ? c().selected
          : canHover && hovered()
            ? c().selectedSoft
            : "transparent",
        ...hoverFade(),
      }}
    >
      <If
        when={live()}
        else={face(
          <Icon
            name={props.open ? "down" : "right"}
            size={icon.sm}
            tone="muted"
          />,
        )}
      >
        <If
          when={props.hasTopics}
          else={<View style={{ width: control.sm, flexShrink: 0 }} />}
        >
          <FoldArrow
            phone={props.phone}
            open={props.open}
            name={props.folder.name}
            onPress={fold}
          />
        </If>
        {face()}
      </If>
      {/* A project's row offers its topic folded or open; a heading that only folds, open. */}
      <If when={!props.direct && (props.open || live())}>{topic()}</If>
      <If when={!free() && props.onManageProject}>
        <ActionMenu
          label={uiText("projectActions")}
          noCaret
          icon="more"
          iconSize={icon.sm}
          triggerStyle={{
            minWidth: props.phone ? control.touch : control.sm,
            width: props.phone ? control.touch : control.sm,
            height: props.phone ? control.touch : control.sm,
            paddingHorizontal: 0,
            opacity: showCreate() ? 1 : 0,
          }}
        >
          <If when={!props.direct}>
            <ActionItem
              label={uiText("newTopicIn", { project: props.folder.name })}
              onSelect={() => props.onCreate(id())}
            />
          </If>
          <ActionItem
            label={uiText("manageProject")}
            onSelect={() => props.onManageProject?.(id())}
          />
        </ActionMenu>
      </If>
      <If when={props.work}>
        {(tasks) => (
          <ProjectWorkSummary
            projectId={id()}
            tasks={tasks()}
            runningChats={props.open ? 0 : props.running}
          />
        )}
      </If>
    </View>
  );
}
