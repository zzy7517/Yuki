import type { ConversationSummary } from "@eta/client-contracts";
import type { JSX, PanEvent, Point, PressEvent, ViewRef } from "nsh";
import type { Layout } from "../components";
import { View } from "nsh";
import {
  Button,
  chosenEdge,
  colors,
  focusRing,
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
  opacity,
  space,
  weight,
} from "../components/tokens";
import { classic, classicEdge, Skin } from "../components/window-style";
import { uiText } from "../i18n";
import { relativeTime } from "../services/host";
import { formatUnread } from "../services/unread";
import { UnreadPill } from "../ui";
import { RailEntry } from "./rail-controls";

const groupRowHeight = { phone: 64, regular: space[40] } as const;
/** A phone's group row: its members' faces, overlapped. */
const facesWidth = 36;
const branchHeight = "50%";

export function GroupRow(props: {
  group: ConversationSummary;
  selected: boolean;
  layout: Layout;
  collapsed?: boolean;
  /**
   * The row stands under one of the list's headings (Working, Archived). In the classic skins
   * only, that is a branch of the tree: it hangs from the heading, indented, with the dotted
   * guide beside it. A row under no heading is at the tree's root, where it stands in every
   * skin: flush, with no guide (there is nothing above it to hang from).
   */
  branch?: boolean;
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
}) {
  const menu = {
    onContextMenu: (event: { position: Point }) =>
      props.onMenu?.(event.position),
    onLongPress: touchScreen
      ? (event: { position: Point }) => props.onMenu?.(event.position)
      : undefined,
  };
  const c = colors();
  const phone = () => props.layout === "phone";
  const skin = Skin();
  const tree = () => !phone() && classic(skin());
  const branched = () => tree() && Boolean(props.branch);
  const current = () => props.selected && !archived();
  const archived = () => !!props.restore;
  const unread = () =>
    archived() ? undefined : formatUnread(props.group.unread);
  const titleWeight = () =>
    unread() ? weight.strong : phone() ? weight.medium : weight.regular;
  const people = () => props.group.participants.slice(0, 3);
  const time = () =>
    relativeTime(
      Math.max(props.group.lastMessageAt ?? 0, props.group.updatedAt),
    );
  const restore = () => (
    <Button
      label={props.restore!.label}
      tone="ghost"
      size={phone() ? control.touch : control.sm}
      labelTone="muted"
      hoverTone="ink"
      onPress={props.restore!.onPress}
    />
  );
  const detailed = () => (
    <View
      role={archived() ? undefined : "button"}
      accessibilityLabel={archived() ? undefined : props.group.name}
      accessibilityState={archived() ? undefined : { selected: props.selected }}
      onPress={archived() ? undefined : () => props.onPress()}
      onPressDown={props.drag?.gesture.onPressDown}
      onPanStart={
        props.drag?.enabled() ? props.drag.gesture.onPanStart : undefined
      }
      onPanEnd={props.drag?.enabled() ? props.drag.gesture.onPanEnd : undefined}
      {...menu}
      hoverStyle={
        archived() || (tree() && current())
          ? undefined
          : { backgroundColor: c().selected }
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
              paddingRight: phone() ? space[12] : space[16],
              paddingVertical: phone() ? 0 : space[8],
              gap: phone() ? space[12] : space[2],
              borderBottomWidth: border.hair,
              borderColor: c().border,
              backgroundColor: current() ? c().selected : "transparent",
              ...(phone()
                ? { ...row, paddingLeft: space[16] }
                : chosenEdge(c(), current(), space[16])),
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
          <Each of={people()}>
            {(person, index) => (
              <View style={{ marginLeft: index() ? -space[4] : 0 }}>
                <AgentFace id={person().agentId} size={avatar.sm} />
              </View>
            )}
          </Each>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label
            lines={1}
            weight={titleWeight()}
            tone={archived() ? "muted" : "ink"}
          >
            {props.group.name}
          </Label>
          <Label variant="caption" tone="muted" lines={1}>
            {props.group.preview}
          </Label>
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
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ textAlign: "right", flexShrink: 0 }}
              >
                {time()}
              </Label>
              <RowChevron />
            </>
          }
        >
          {restore()}
        </If>
      </If>
      <If when={!phone()}>
        <View style={{ ...row, gap: space[4] }}>
          <If when={!tree()}>
            <View style={row}>
              <Each of={people()}>
                {(person) => (
                  <AgentFace id={person().agentId} size={avatar.sm} />
                )}
              </Each>
            </View>
          </If>
          <Label
            variant={tree() ? "small" : "subtitle"}
            lines={1}
            weight={titleWeight()}
            tone={archived() ? "muted" : "ink"}
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.group.name}
          </Label>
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
            when={archived()}
            else={
              <If when={!tree()}>
                <Label variant="caption" tone="muted">
                  {time()}
                </Label>
              </If>
            }
          >
            {restore()}
          </If>
        </View>
        <If when={tree()}>
          <Label variant="caption" tone="muted" lines={1}>
            {uiText("explorerLastMessage", { time: time() })}
          </Label>
        </If>
      </If>
    </View>
  );
  return (
    <View ref={props.drag?.register} style={{ flexShrink: 0 }}>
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
      {props.children}
    </View>
  );
}
