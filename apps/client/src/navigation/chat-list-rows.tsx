import type { ConversationSummary } from "@eta/client-contracts";
import type { JSX, PanEvent, Point, PressEvent, ViewRef } from "nsh";
import type { Layout } from "../components";
import { effect, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  RowChevron,
} from "../components";
import { AgentFace } from "../components/agent-face";
import { touchScreen } from "../components/menu";
import { hoverFade } from "../components/motion";
import {
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../components/tokens";
import { classic, classicEdge, Skin } from "../components/window-style";
import { uiText } from "../i18n";
import { relativeTime } from "../services/host";
import { formatUnread } from "../services/unread";
import { GlobalLeaderRow } from "./global-leader-row";
import { activityOf } from "./group-sort";
import { RunningChats } from "./project-folder";
import { hint, UnreadPill } from "../ui";
import { RailEntry } from "./rail-controls";

const groupRowHeight = { phone: 64, regular: space[32] } as const;
/** A phone's group row: its members' faces, overlapped. */
const facesWidth = 36;
const branchHeight = "50%";

export function GroupRow(props: {
  group: ConversationSummary;
  /** Only the pinned desktop row uses the sidebar's full width. */
  leaderWidth?: number;
  history?: boolean;
  /** A phone has no tree to show a topic's parent. */
  project?:
    | { topicOf: string; leader?: never }
    | { leader: string; topicOf?: never }
    | undefined;
  selected: boolean;
  layout: Layout;
  collapsed?: boolean;
  running?: boolean;
  activityAt?: number;
  linkedProjects?: string;
  locate?: { id: string };
  /** A row inside a project or archived section. */
  branch?: boolean;
  /** What the chat is besides its name (the global Leader's door), said quietly after it. */
  note?: string;
  /** A branch's guide goes on to a sibling under the same heading. */
  continues?: boolean;
  onPress: () => void;
  /**
   * An archived group's row: it opens nothing, its name is quiet, and "Restore group" stands at
   * its end (always, as that is what the row is for).
   */
  restore?: { label: string; onPress: () => void };
  /** A right click, or a long press on a touch screen, asked for its menu here (in the row). */
  onMenu?: (at: Point) => void;
  /** The row can be dragged up or down the list; the handlers come from `groupRowsDrag`. */
  drag?: {
    /** It is the row being held now. */
    active: () => boolean;
    /** Whether the list is arranged by hand now: a sorted list takes no drag. */
    enabled: () => boolean;
    /** Where the drop measures this row. */
    register: (view: ViewRef | null) => void;
    gesture: {
      onPressDown: (event: PressEvent) => void;
      onPanStart: () => void;
      onPanEnd: (event: PanEvent) => void;
    };
  };
  /** Drawn over the row, such as its menu. */
  children?: JSX.Element;
}): JSX.Element {
  // Reveal on navigation (including another notification for the same chat), never on a stream update.
  let node: ViewRef | null = null;
  let revealed = false;
  let lastJump: typeof props.locate;
  function reveal(): void {
    const jump = props.locate;
    if (!node || !props.selected || props.layout === "phone") {
      revealed = false;
      return;
    }
    if (!revealed || (jump !== lastJump && jump?.id === props.group.id)) {
      const target = node;
      void target.measure().then((box) => {
        if (box && node === target && props.selected) {
          target.reveal({ vertical: "nearest", animated: false });
        }
      });
    }
    revealed = true;
    lastJump = jump;
  }
  effect(reveal);
  const menu = {
    onContextMenu: (event: { position: Point }): void | undefined =>
      props.onMenu?.(event.position),
    onLongPress: touchScreen
      ? (event: { position: Point }): void | undefined =>
          props.onMenu?.(event.position)
      : undefined,
  };
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const skin = Skin();
  const preview = (): string =>
    [props.project?.topicOf, props.group.preview || props.project?.leader]
      .filter(Boolean)
      .join(" · ");
  const tree = (): boolean => !phone() && classic(skin());
  const branched = (): boolean => tree() && Boolean(props.branch);
  const current = (): boolean => props.selected && !archived();
  const archived = (): boolean => !!props.restore;
  const unread = (): string | undefined =>
    archived() ? undefined : formatUnread(props.group.unread);
  const titleWeight = (): 500 | 400 | 600 =>
    unread()
      ? weight.strong
      : current() || phone()
        ? weight.medium
        : weight.regular;
  const people = () =>
    props.history
      ? []
      : props.group.directAgentId
        ? [
            {
              agentId: props.group.directAgentId,
              status:
                props.group.participants.find(
                  (one) => one.agentId === props.group.directAgentId,
                )?.status ?? "idle",
            },
          ]
        : props.group.participants.slice(0, 3);
  const showTime = (): boolean =>
    !props.group.directAgentId || !!props.group.lastMessageAt;
  const time = (): string =>
    relativeTime(props.activityAt ?? activityOf(props.group));
  const restore = (): JSX.Element => (
    <Button
      label={props.restore!.label}
      tone="ghost"
      size={phone() ? control.touch : control.sm}
      labelTone="muted"
      hoverTone="ink"
      onPress={props.restore!.onPress}
    />
  );
  const detailed = (): JSX.Element => (
    <View
      role={archived() ? undefined : "button"}
      accessibilityLabel={archived() ? undefined : props.group.name}
      accessibilityState={archived() ? undefined : { selected: props.selected }}
      onPress={archived() ? undefined : (): void => props.onPress()}
      onPressDown={props.drag?.gesture.onPressDown}
      onPanStart={
        props.drag?.enabled() ? props.drag.gesture.onPanStart : undefined
      }
      onPanEnd={props.drag?.enabled() ? props.drag.gesture.onPanEnd : undefined}
      {...menu}
      hoverStyle={
        archived() || (tree() && current())
          ? undefined
          : {
              backgroundColor:
                current() || phone() || tree()
                  ? c().selected
                  : c().selectedSoft,
            }
      }
      focusVisibleStyle={
        archived() ? undefined : focusRing(c(), tree() ? "inset" : "ring")
      }
      style={{
        flexShrink: 0,
        cursor: archived()
          ? "default"
          : props.drag?.enabled()
            ? "grab"
            : "pointer",
        opacity: props.drag?.active() ? opacity.muted : undefined,
        ...hoverFade(),
        ...(tree()
          ? {
              marginLeft: branched() ? space[32] : space[8],
              marginRight: space[8],
              minHeight: space[40],
              paddingHorizontal: space[8],
              paddingVertical: space[2],
              borderWidth: border.hair,
              borderColor: "transparent",
              backgroundColor: current() ? c().input : "transparent",
              ...(current()
                ? {
                    ...classicEdge(true),
                    outlineStyle: "dotted",
                    outlineColor: c().ink,
                    outlineWidth: border.hair,
                    outlineOffset: -space[2],
                  }
                : {}),
            }
          : {
              minHeight: phone()
                ? groupRowHeight.phone
                : groupRowHeight.regular,
              justifyContent: phone() ? undefined : "center",
              paddingVertical: phone() ? 0 : space[4],
              gap: phone() ? space[12] : space[2],
              borderBottomWidth: phone() ? border.hair : 0,
              borderColor: c().border,
              backgroundColor: current() ? c().selected : "transparent",
              ...(phone()
                ? {
                    ...row,
                    paddingLeft: space[16],
                    paddingRight: space[12],
                  }
                : {
                    marginHorizontal: space[8],
                    marginVertical: space[1],
                    borderRadius: radius.md,
                    paddingRight: space[8],
                    paddingLeft: props.branch ? space[24] + space[4] : space[8],
                  }),
            }),
      }}
    >
      <If when={phone()}>
        <View
          style={{
            ...row,
            width: facesWidth,
            paddingLeft: space[2],
            flexShrink: 0,
          }}
        >
          <If
            when={props.project?.leader || (props.project && !people().length)}
            else={
              <Each of={people()}>
                {(person, index) => (
                  <View style={{ marginLeft: index() ? -space[4] : 0 }}>
                    <AgentFace id={person().agentId} size={avatar.sm} />
                  </View>
                )}
              </Each>
            }
          >
            <Icon
              name={props.project?.leader ? "folder" : "chat"}
              size={icon.lg}
              tone="mutedInk"
            />
          </If>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label
            lines={1}
            weight={titleWeight()}
            tone={archived() ? "muted" : "ink"}
          >
            {props.group.name}
          </Label>
          <If when={preview() || props.note}>
            <View style={{ ...row, gap: space[4] }}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1 }}
              >
                {preview()}
              </Label>
              <If when={props.note}>
                <Label variant="caption" tone="muted" lines={1}>
                  {props.note}
                </Label>
              </If>
            </View>
          </If>
        </View>
        <If
          when={archived()}
          else={
            <>
              <If when={unread()}>
                {(mark) => (
                  <UnreadPill
                    testID={`unread-${props.group.id}`}
                    count={props.group.unread}
                    roll
                    label={mark()}
                  />
                )}
              </If>
              <If
                when={
                  showTime() && (!props.project || props.group.lastMessageAt)
                }
              >
                <Label
                  variant="caption"
                  tone="muted"
                  lines={1}
                  style={{ textAlign: "right", flexShrink: 0 }}
                >
                  {time()}
                </Label>
              </If>
              <RowChevron />
            </>
          }
        >
          {restore()}
        </If>
      </If>
      <If when={!phone()}>
        <View style={{ ...row, gap: space[4] }}>
          <If when={!tree() || props.group.directAgentId}>
            <View style={row}>
              <Each of={people()}>
                {(person) => (
                  <AgentFace id={person().agentId} size={avatar.sm} />
                )}
              </Each>
            </View>
          </If>
          <Label
            variant="small"
            lines={1}
            weight={titleWeight()}
            tone={
              archived() ? "muted" : current() || unread() ? "ink" : "mutedInk"
            }
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.group.name}
          </Label>
          <If when={props.note}>
            <Label variant="caption" tone="muted" lines={1}>
              {props.note}
            </Label>
          </If>
          <If when={props.linkedProjects}>
            <View
              accessibilityLabel={uiText("chatLinkedProjects", {
                names: props.linkedProjects,
              })}
              tooltip={hint(
                uiText("chatLinkedProjects", { names: props.linkedProjects }),
                c,
              )}
            >
              <Icon name="link" size={icon.sm} tone="muted" />
            </View>
          </If>
          <If
            when={archived()}
            else={
              <If
                when={props.running}
                else={
                  <If when={!tree() && showTime()}>
                    <Label variant="caption" tone="muted">
                      {time()}
                    </Label>
                  </If>
                }
              >
                <RunningChats />
              </If>
            }
          >
            {restore()}
          </If>
          <If when={unread()}>
            {(mark) => (
              <UnreadPill
                testID={`unread-${props.group.id}`}
                count={props.group.unread}
                roll
                label={mark()}
              />
            )}
          </If>
        </View>
        <If when={tree() && showTime()}>
          <Label variant="caption" tone="muted" lines={1}>
            {uiText("explorerLastMessage", { time: time() })}
          </Label>
        </If>
      </If>
    </View>
  );
  return (
    <View
      ref={(view) => {
        node = view;
        props.drag?.register(view);
        reveal();
      }}
      style={{ flexShrink: 0 }}
    >
      <If when={branched() && !props.collapsed}>
        <View
          accessibilityElementsHidden
          style={{
            position: "absolute",
            left: space[16] + space[2],
            top: 0,
            bottom: props.continues ? 0 : branchHeight,
            borderLeftWidth: border.hair,
            borderStyle: "dotted",
            borderColor: c().strong,
            pointerEvents: "none",
          }}
        />
        <View
          accessibilityElementsHidden
          style={{
            position: "absolute",
            left: space[16] + space[2],
            top: branchHeight,
            width: space[12],
            borderTopWidth: border.hair,
            borderStyle: "dotted",
            borderColor: c().strong,
            pointerEvents: "none",
          }}
        />
      </If>
      <If
        when={props.leaderWidth}
        else={
          <If when={props.collapsed} else={detailed()}>
            <RailEntry
              {...menu}
              label={props.group.name}
              selected={props.selected}
              count={archived() ? 0 : props.group.unread}
              active={props.group.participants.some(
                (person) => person.status !== "idle",
              )}
              onPress={props.onPress}
            >
              <View style={{ ...row, height: avatar.sm }}>
                <Each of={people()} key={(person) => person.agentId}>
                  {(person, index) => (
                    <View style={{ marginLeft: index() ? -space[4] : 0 }}>
                      <AgentFace id={person().agentId} size={avatar.sm} />
                    </View>
                  )}
                </Each>
              </View>
            </RailEntry>
          </If>
        }
      >
        {(width) => (
          <GlobalLeaderRow
            width={width()}
            collapsed={props.collapsed}
            group={props.group}
            agent={props.note}
            selected={props.selected}
            running={props.running}
            onPress={props.onPress}
            onMenu={props.onMenu}
          />
        )}
      </If>
      <If when={props.branch && !phone() && !tree() && !props.collapsed}>
        <View
          accessibilityElementsHidden
          style={{
            position: "absolute",
            pointerEvents: "none",
            top: 0,
            bottom: 0,
            left: space[16] + space[2],
            borderLeftWidth: border.hair,
            borderColor: c().border,
          }}
        />
      </If>
      {props.children}
    </View>
  );
}
