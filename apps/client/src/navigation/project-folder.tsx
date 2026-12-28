import type { BoardTaskView } from "@yuki/client-contracts";
import { ProjectWorkSummary } from "./project-work";
import { projectChatLocation } from "../services/project-chats";
import type { ChatFolder } from "./project-tree";
import type { groupRowsDrag } from "./group-drag";

import { canHover, touchScreen } from "../ui/pointer";

import { uiText } from "../i18n";
import {
  hint,
  UnreadPill,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  StatusDot,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../ui";
import { foldProjects } from "./group-sort-preference";
import { signal, View, type JSX } from "nsh";

/**
 * Making a chat. No project: a free chat with the default agent. With one: a topic of that
 * project, made at once (no members to pick: anyone on the project's machine can be named).
 */
export type CreateChat = (projectId?: string, onCancel?: () => void) => void;
export type ListDrag = ReturnType<typeof groupRowsDrag>;

export function RunningChats(props: { count?: number }): JSX.Element {
  const c = colors();
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
      <StatusDot color={c().activityBlue} running />
      <Label variant="caption" tone="blue">
        {props.count === undefined
          ? uiText("running")
          : uiText("chatRunningCount", { count: props.count })}
      </Label>
    </View>
  );
}

/** The arrow stays separate from the draggable name, and is the row's only way to fold. */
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
        width: props.phone === true ? control.touch : control.sm,
        height: props.phone === true ? control.touch : control.sm,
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

const draggable = (): boolean => canHover;

/** The project's name: a title, pressed for nothing. The arrow folds, the + makes a chat. */
export function ProjectHeading(props: {
  folder: ChatFolder;
  open: boolean;
  /** The project is folded while holding the active chat or task. */
  selected: boolean;
  hasTopics: boolean;
  work?: BoardTaskView[];
  direct?: boolean;
  phone?: boolean;
  /** How many of the folder's chats have someone at work. */
  running: number;
  /** What the row's pill counts: the folder's unread chats. */
  unread: number;
  drag: ListDrag;
  onCreate: CreateChat;
  onManageProject?: (projectId: string) => void;
}): JSX.Element {
  const c = colors();
  const id = (): string => props.folder.id;
  const held = props.drag.gesture(id());
  const topicLabel = (): string =>
    uiText("newTopicIn", {
      project: props.folder.name,
    });
  const fold = (): void => {
    foldProjects([id()], props.open, props.direct);
  };
  const location = (): string | undefined =>
    props.direct === true
      ? projectChatLocation(props.folder.project)
      : props.folder.project?.display;
  const titleWeight = (): 400 | 500 | 600 => {
    if (props.unread > 0) {
      return weight.strong;
    }
    return props.selected || props.work ? weight.medium : weight.regular;
  };
  const face = (): JSX.Element => (
    <View
      ref={(node) => {
        props.drag.register(id(), node);
      }}
      accessibilityLabel={props.folder.name}
      tooltip={hint(location(), c)}
      onPressDown={held.onPressDown}
      onPanStart={draggable() ? held.onPanStart : undefined}
      onPanEnd={draggable() ? held.onPanEnd : undefined}
      style={{
        ...row,
        gap: space[4],
        height: "100%",
        flex: 1,
        minWidth: 0,
        cursor: draggable() ? "grab" : "default",
        paddingRight: space[4],
        opacity:
          draggable() && props.drag.active() === id() ? opacity.muted : 1,
      }}
    >
      <If when={!props.work}>
        <Icon
          name="folder"
          size={icon.md}
          tone={props.selected ? "ink" : "muted"}
        />
      </If>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Label
          variant="small"
          weight={titleWeight()}
          tone={props.selected || props.unread > 0 ? "ink" : "mutedInk"}
          lines={1}
        >
          {props.folder.name}
        </Label>
      </View>
      <If when={!props.open && props.running > 0 && !props.work}>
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
    !canHover || touchScreen || props.selected || hovered() || focused();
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
      onPress={() => {
        props.onCreate(id());
      }}
    />
  );
  const resolveHeight = (): number => {
    if (props.phone === true) {
      return control.touch;
    }
    return props.work ? control.md : space[32];
  };
  return (
    <View
      testID={`project-heading-${id()}`}
      onMouseEnter={() => {
        hovered.set(true);
      }}
      onMouseLeave={() => {
        hovered.set(false);
      }}
      onFocusIn={() => {
        focused.set(true);
      }}
      onFocusOut={() => {
        focused.set(false);
      }}
      style={{
        ...row,
        height: resolveHeight(),
        flexShrink: 0,
        ...(props.phone === true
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
      <If when={(props.direct ?? false) || props.open}>{topic()}</If>
      <If when={props.onManageProject}>
        <ActionMenu
          label={uiText("projectActions")}
          noCaret
          icon="more"
          iconSize={icon.sm}
          triggerStyle={{
            minWidth: props.phone === true ? control.touch : control.sm,
            width: props.phone === true ? control.touch : control.sm,
            height: props.phone === true ? control.touch : control.sm,
            paddingHorizontal: 0,
            opacity: showCreate() ? 1 : 0,
          }}
        >
          <ActionItem
            label={uiText("newTopicIn", { project: props.folder.name })}
            onSelect={() => {
              props.onCreate(id());
            }}
          />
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
            folded={!props.open}
            runningChats={props.running}
          />
        )}
      </If>
    </View>
  );
}
