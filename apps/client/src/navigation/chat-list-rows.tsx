import type {
  ConversationSummary,
  MemberView,
  MemberStatus,
} from "@yuki/client-contracts";
import {
  type JSX,
  type PanEvent,
  type Point,
  type PressEvent,
  type ViewRef,
  effect,
  View,
} from "nsh";

import { AgentFace } from "../components/agent-face";
import { touchScreen } from "../ui/pointer";
import { RuntimeMark } from "../components/runtime-mark";

import { uiText } from "../i18n";
import { relativeTime } from "../services/host";
import { formatUnread } from "../services/unread";
import { GlobalLeaderRow } from "./global-leader-row";
import { activityOf } from "./group-sort";
import { RunningChats } from "./project-folder";
import {
  hint,
  RowChevron,
  UnreadPill,
  type Layout,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../ui";

const groupRowHeight = { phone: 64, regular: space[32] } as const;
/** A phone's group row: its members' faces, overlapped. */
const facesWidth = 36;

export function GroupRow(props: {
  testID?: string;
  group: ConversationSummary;
  /** Optional second-line context shown inside unified pickers (project name or #N task title). */
  subtitle?: { text: string; badge?: string | undefined } | undefined;
  /** Only the pinned desktop row uses the sidebar's full width. */
  leaderWidth?: number;
  history?: boolean;
  /** A phone has no tree to show a topic's parent. */
  project?:
    | { topicOf: string; folder?: never }
    | { folder: true; topicOf?: never }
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
  /** Codex runtime configuration on the pinned Leader row: the mark replaces the runtime word. */
  leaderMark?: string;
  leaderText?: string;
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
    onContextMenu: (event: { position: Point }) =>
      props.onMenu?.(event.position),
    onLongPress: touchScreen
      ? (event: { position: Point }): void => props.onMenu?.(event.position)
      : undefined,
  };
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const preview = (): string =>
    [props.project?.topicOf, props.group.preview].filter(Boolean).join(" · ");

  const current = (): boolean => props.selected && !archived();
  const archived = (): boolean => !!props.restore;
  const unread = (): string | undefined =>
    archived() ? undefined : formatUnread(props.group.unread);
  const titleWeight = (): 500 | 400 | 600 =>
    (unread() ?? "") !== ""
      ? weight.strong
      : current() || phone()
        ? weight.medium
        : weight.regular;
  const people = ():
    | MemberView[]
    | { agentId: string; status: MemberStatus }[] =>
    props.history === true
      ? []
      : props.group.directAgentId !== undefined &&
          props.group.directAgentId !== ""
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
    props.group.directAgentId === undefined ||
    props.group.directAgentId === "" ||
    (props.group.lastMessageAt !== null && Boolean(props.group.lastMessageAt));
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
      testID={props.testID}
      role={archived() ? undefined : "button"}
      accessibilityLabel={
        archived()
          ? undefined
          : props.leaderMark !== undefined &&
              props.leaderMark !== "" &&
              props.note !== undefined &&
              props.note !== ""
            ? `${props.group.name} · ${props.note}`
            : props.group.name
      }
      accessibilityHint={
        archived() ||
        (props.leaderMark !== undefined && props.leaderMark !== "")
          ? undefined
          : props.subtitle
            ? [props.subtitle.text, props.subtitle.badge]
                .filter(Boolean)
                .join(" · ")
            : props.note
      }
      accessibilityState={archived() ? undefined : { selected: props.selected }}
      onPress={
        archived()
          ? undefined
          : (): void => {
              props.onPress();
            }
      }
      onPressDown={props.drag?.gesture.onPressDown}
      onPanStart={
        props.drag?.enabled() === true
          ? props.drag.gesture.onPanStart
          : undefined
      }
      onPanEnd={
        props.drag?.enabled() === true ? props.drag.gesture.onPanEnd : undefined
      }
      {...menu}
      hoverStyle={
        archived()
          ? undefined
          : {
              backgroundColor:
                current() || phone() ? c().selected : c().selectedSoft,
            }
      }
      focusVisibleStyle={archived() ? undefined : focusRing(c())}
      style={{
        flexShrink: 0,
        cursor: archived()
          ? "default"
          : props.drag?.enabled() === true
            ? "grab"
            : "pointer",
        opacity: props.drag?.active() === true ? opacity.muted : undefined,
        ...hoverFade(),
        minHeight: phone() ? groupRowHeight.phone : groupRowHeight.regular,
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
              paddingLeft:
                props.branch === true ? space[24] + space[4] : space[8],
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
            when={props.project?.folder || (props.project && !people().length)}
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
              name={props.project?.folder ? "folder" : "chat"}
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
          <If when={props.subtitle}>
            {(sub) => (
              <View style={{ ...row, gap: space[8] }}>
                <Label
                  variant="caption"
                  tone="muted"
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {sub().text}
                </Label>
                <If when={sub().badge}>
                  {(badge) => (
                    <Label variant="caption" tone="muted">
                      {badge()}
                    </Label>
                  )}
                </If>
              </View>
            )}
          </If>
          <If when={!props.subtitle && (preview() || props.note)}>
            <View style={{ ...row, gap: space[4] }}>
              <If when={preview()}>
                <Label
                  variant="caption"
                  tone="muted"
                  lines={1}
                  style={{ flex: 1 }}
                >
                  {preview()}
                </Label>
              </If>
              <If when={props.leaderMark}>
                {(runtime) => (
                  <RuntimeMark
                    runtime={runtime()}
                    size={avatar.sm}
                    testID="global-leader-runtime-mark"
                  />
                )}
              </If>
              <If
                when={
                  props.leaderMark !== undefined && props.leaderMark !== ""
                    ? props.leaderText
                    : props.note
                }
              >
                <Label variant="caption" tone="muted" lines={1}>
                  {props.leaderMark !== undefined && props.leaderMark !== ""
                    ? props.leaderText
                    : props.note}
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
          <View style={row}>
            <Each of={people()}>
              {(person) => <AgentFace id={person().agentId} size={avatar.sm} />}
            </Each>
          </View>
          <Label
            variant="small"
            lines={1}
            weight={titleWeight()}
            tone={
              archived()
                ? "muted"
                : current() || (unread() ?? "") !== ""
                  ? "ink"
                  : "mutedInk"
            }
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.group.name}
          </Label>
          <If when={props.leaderMark}>
            {(runtime) => (
              <RuntimeMark
                runtime={runtime()}
                size={avatar.sm}
                testID="global-leader-runtime-mark"
              />
            )}
          </If>
          <If
            when={
              props.leaderMark !== undefined && props.leaderMark !== ""
                ? props.leaderText
                : props.note
            }
          >
            <Label variant="caption" tone="muted" lines={1}>
              {props.leaderMark !== undefined && props.leaderMark !== ""
                ? props.leaderText
                : props.note}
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
                  <If when={showTime()}>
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
        <If when={props.subtitle}>
          {(sub) => (
            <View
              style={{
                ...row,
                gap: space[8],
                paddingLeft: people().length ? avatar.sm + space[4] : 0,
              }}
            >
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {sub().text}
              </Label>
              <If when={sub().badge}>
                {(badge) => (
                  <Label
                    variant="caption"
                    tone="muted"
                    style={{ flexShrink: 0 }}
                  >
                    {badge()}
                  </Label>
                )}
              </If>
            </View>
          )}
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
      <If when={props.leaderWidth} else={detailed()}>
        {(width) => (
          <GlobalLeaderRow
            width={width()}
            collapsed={props.collapsed}
            group={props.group}
            agent={props.note}
            agentMark={props.leaderMark}
            agentText={props.leaderText}
            selected={props.selected}
            running={props.running}
            onPress={props.onPress}
            onMenu={props.onMenu}
          />
        )}
      </If>
      <If when={props.branch && !phone() && props.collapsed !== true}>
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
