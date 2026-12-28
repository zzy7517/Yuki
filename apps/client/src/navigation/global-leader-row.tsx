import { leaderDisplay } from "../services/leader";
import type { ConversationSummary } from "@yuki/client-contracts";
import { computed, type Point, View, type JSX } from "nsh";

import { touchScreen } from "../ui/pointer";

import { RuntimeMark } from "../components/runtime-mark";

import { uiText } from "../i18n";
import { clock, relativeTime, useHost } from "../services/host";
import {
  LeaderInbox as useLeaderInbox,
  hasNeeds,
  hasLeaderInbox,
} from "../services/needs-you";
import { formatUnread } from "../services/unread";
import {
  hint,
  UnreadPill,
  colors,
  focusRing,
  Label,
  row,
  sizes,
  hoverFade,
  StatusDot,
  icon,
  border,
  radius,
  space,
  weight,
} from "../ui";
import { RunningChats } from "./project-folder";
import { LeaderAvatar } from "../components/leader-avatar";

const rowHeight = space[64];
const rowInset = space[4];
const portrait = 52;
const railPortrait = 36;

/** One Leader target, both before setup and when returning to the pinned chat. */
export function GlobalLeaderRow(props: {
  width: number;
  collapsed?: boolean;
  group?: ConversationSummary;
  agent?: string;
  /** Codex runtime configuration: draw the mark and `agentText` instead of the runtime word. */
  agentMark?: string;
  agentText?: string;
  selected?: boolean;
  running?: boolean;
  onPress: () => void;
  onMenu?: (at: Point) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const profile = computed(() => leaderDisplay(host));
  const inbox = useLeaderInbox();
  const narrow = (): boolean => props.width < sizes.sidebar;
  const captionMark = (): string | undefined =>
    narrow() ? undefined : props.agentMark;
  const captionText = (): string | undefined => {
    if (narrow()) {
      return undefined;
    }
    return props.agentMark !== undefined && props.agentMark !== ""
      ? props.agentText
      : props.agent;
  };
  const face = (): 48 | 36 | 52 => {
    if (props.collapsed === true) {
      return railPortrait;
    }
    return narrow() ? space[48] : portrait;
  };
  const count = (): number => props.group?.unread ?? 0;
  const preview = (): string =>
    (props.group?.preview.trim().replaceAll(/\s+/gu, " ") ?? "") ||
    uiText("noMessagesYet");
  const time = (): string => {
    const at = props.group?.lastMessageAt;
    if (at === undefined || at === null || at === 0) {
      return "";
    }
    return new Date(at).toDateString() === new Date().toDateString()
      ? clock(at)
      : relativeTime(at);
  };
  const description = (): string =>
    [
      props.agent,
      props.running === true ? uiText("running") : time(),
      preview(),
      formatUnread(count()),
    ]
      .filter(Boolean)
      .join(" · ");
  const menu = (event: { position: Point }): void =>
    props.onMenu?.(event.position);
  return (
    <View
      testID="global-leader-row"
      role="button"
      accessibilityLabel={profile().name}
      accessibilityHint={description()}
      accessibilityState={{ selected: props.selected === true }}
      tooltip={
        props.collapsed === true
          ? hint(`${profile().name} · ${description()}`, c)
          : undefined
      }
      onPress={() => {
        props.onPress();
      }}
      onContextMenu={props.onMenu ? menu : undefined}
      onLongPress={props.onMenu && touchScreen ? menu : undefined}
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{
        backgroundColor:
          props.selected === true ? c().selected : c().selectedSoft,
      }}
      style={{
        ...row,
        ...hoverFade(),
        flexShrink: 0,
        height: props.collapsed === true ? portrait : rowHeight,
        marginHorizontal: space[8],
        marginVertical:
          props.collapsed === true ? space[8] + space[2] : rowInset,
        paddingHorizontal: props.collapsed === true ? 0 : space[8],
        gap: narrow() ? space[8] : space[12],
        justifyContent: "center",
        borderRadius: radius.lg,
        backgroundColor: props.selected === true ? c().selected : "transparent",
        cursor: "pointer",
      }}
    >
      <If when={props.selected}>
        <View
          style={{
            position: "absolute",
            left: 0,
            width: border.thick,
            height: space[32],
            borderRadius: radius.pill,
            backgroundColor: c().brand,
            pointerEvents: "none",
          }}
        />
      </If>
      <View style={{ flexShrink: 0 }}>
        <LeaderAvatar
          seed={profile().avatarSeed}
          activity={props.running === true ? "think" : "idle"}
          size={face()}
          testID="global-leader-avatar"
        />
        <If when={count() > 0}>
          <UnreadPill
            testID={`unread-${props.group?.id}`}
            count={count()}
            label={formatUnread(count())}
            roll
            style={{ position: "absolute", top: 0, right: -space[4] }}
          />
        </If>
        <If when={inbox && hasLeaderInbox(host) && hasNeeds(inbox.items())}>
          <View
            testID="global-leader-needs"
            role="button"
            accessibilityLabel={uiText("leaderTasksGroupAttention")}
            tooltip={hint(uiText("leaderTasksGroupAttention"), c)}
            onPress={() => inbox?.open()}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              position: "absolute",
              top: -space[4],
              ...(count() ? { left: -space[4] } : { right: -space[4] }),
              width: space[24],
              height: space[24],
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <View
              style={{
                width: space[12],
                height: space[12],
                borderRadius: radius.pill,
                borderWidth: border.thick,
                borderColor: c().canvas,
                backgroundColor: c().brand,
              }}
            />
          </View>
        </If>
        <If when={props.collapsed && props.running}>
          <View style={{ position: "absolute", bottom: 0, right: 0 }}>
            <StatusDot color={c().blue} running />
          </View>
        </If>
      </View>
      <If when={props.collapsed !== true}>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View style={{ ...row, gap: space[8] }}>
            <Label
              variant="body"
              weight={weight.strong}
              tone="ink"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {profile().name}
            </Label>
            <View
              style={{
                ...row,
                flex: 1,
                minWidth: 0,
                gap: space[4],
              }}
            >
              <If when={captionMark()}>
                {(runtime) => (
                  <RuntimeMark
                    runtime={runtime()}
                    size={icon.sm}
                    testID="global-leader-runtime-mark"
                  />
                )}
              </If>
              <If when={captionText()}>
                <Label
                  variant="caption"
                  tone="muted"
                  lines={1}
                  style={{ flexShrink: 1, minWidth: 0 }}
                >
                  {captionText()}
                </Label>
              </If>
            </View>
            <If
              when={props.running}
              else={
                <Label
                  variant="caption"
                  tone="muted"
                  lines={1}
                  style={{ flexShrink: 0 }}
                >
                  {time()}
                </Label>
              }
            >
              <RunningChats />
            </If>
          </View>
          <Label
            variant="caption"
            tone={count() ? "mutedInk" : "muted"}
            lines={1}
          >
            {preview()}
          </Label>
        </View>
      </If>
    </View>
  );
}
