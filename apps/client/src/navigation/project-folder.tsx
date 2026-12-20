import type { BoardTaskView } from "@eta/client-contracts";
import { ProjectTaskToggle, ProjectWorkSummary } from "./project-work";
import {
  type ProjectLeaderCaption,
  ProjectLeaderCaptionView,
} from "./project-leader-caption";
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
import { foldProjects } from "./group-sort-preference";
import { freeChats } from "./project-tree";
import { signal, View } from "nsh";

/**
 * Making a chat. No project: a free chat with the default agent. With one: a topic of that
 * project, made at once (no members to pick: anyone on the project's machine can be named).
 */
export type CreateChat = (projectId?: string) => void;
export type ListDrag = ReturnType<typeof groupRowsDrag>;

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

/** The arrow stays separate from the draggable name. */
function FoldArrow(props: {
  phone?: boolean;
  open: boolean;
  name: string;
  onPress: () => void;
}) {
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

/** The name opens the main chat. The arrows control the project and its tasks. */
export function ProjectHeading(props: {
  folder: ChatFolder;
  open: boolean;
  selected: boolean;
  asChat: boolean;
  hasTopics: boolean;
  work?: BoardTaskView[];
  leader?: ProjectLeaderCaption;
  tasksFolded: boolean;
  onToggleTasks: () => void;
  direct?: boolean;
  phone?: boolean;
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
}) {
  const c = colors();
  const id = () => props.folder.id;
  const free = () => id() === freeChats;
  const live = () => !free() && props.asChat;
  const draggable = () => canHover && !free();
  const held = props.drag.gesture(id());
  const topicLabel = () =>
    uiText(free() || !props.asChat ? "chatNewInProject" : "newTopicIn", {
      project: props.folder.name,
    });
  const fold = () => foldProjects([id()], props.open, props.direct);
  const location = () =>
    props.direct
      ? projectChatLocation(props.folder.project)
      : props.folder.project?.display;
  const face = (children?: JSX.Element) => (
    <View
      ref={(node) => props.drag.register(id(), node)}
      role="button"
      accessibilityLabel={props.folder.name}
      testID={live() ? `project-chat-${id()}` : undefined}
      accessibilityHint={
        live()
          ? [props.leader?.spoken, uiText("openMainChat")]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
      accessibilityState={
        live()
          ? { selected: props.selected }
          : { expanded: props.open, selected: props.selected }
      }
      tooltip={hint(
        props.leader
          ? [props.folder.name, props.leader.spoken, location()]
              .filter(Boolean)
              .join("\n")
          : location(),
        c,
      )}
      onPress={live() ? () => props.onOpenProject?.(id()) : fold}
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
        <Icon
          name={free() ? "chat" : "folder"}
          size={icon.md}
          tone={props.selected ? "ink" : "muted"}
        />
      </If>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Label
          variant={props.work ? "body" : "small"}
          weight={
            props.work && (props.open || props.selected || props.work.length)
              ? weight.strong
              : props.selected
                ? weight.medium
                : weight.regular
          }
          tone={
            props.work || props.selected || props.unread > 0
              ? "ink"
              : "mutedInk"
          }
          lines={1}
        >
          {props.folder.name}
        </Label>
        <If when={props.leader}>
          {(leader) => (
            <View style={{ ...row, gap: space[8] }}>
              <ProjectLeaderCaptionView
                caption={leader()}
                testID={`project-leader-runtime-${id()}`}
              />
              <If when={live() && props.open && props.mainRunning}>
                <RunningChats />
              </If>
            </View>
          )}
        </If>
      </View>
      <If when={!props.leader && live() && props.open && props.mainRunning}>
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
  const showCreate = () =>
    !live() ||
    !canHover ||
    touchScreen ||
    props.selected ||
    hovered() ||
    focused();
  const topic = () => (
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
            ? space[48]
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
        backgroundColor: props.selected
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
      <If when={props.open && props.work?.length}>
        <ProjectTaskToggle
          project={props.folder.name}
          count={props.work?.length ?? 0}
          folded={props.tasksFolded}
          onToggle={props.onToggleTasks}
        />
      </If>
      <If when={props.work}>
        {(tasks) => (
          <ProjectWorkSummary
            projectId={id()}
            tasks={tasks()}
            folded={!props.open}
            runningChats={props.running}
          />
        )}
      </If>
    </View>
  );
}
