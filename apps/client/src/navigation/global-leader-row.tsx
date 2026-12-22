import type { ConversationSummary } from "@yuki/client-contracts";
import type { Point } from "nsh";
import { View } from "nsh";
import { colors, focusRing, Label, row, sizes } from "../components";
import { touchScreen } from "../components/menu";
import { hoverFade } from "../components/motion";
import { RuntimeMark } from "../components/runtime-mark";
import { StatusDot } from "../components/status-dot";
import { avatar, border, radius, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { clock, relativeTime } from "../services/host";
import { formatUnread } from "../services/unread";
import { hint, UnreadPill } from "../ui";
import { RunningChats } from "./project-folder";
import { YukiMark } from "./yuki-mark";

const rowHeight = 76;
const portrait = 52;
const railPortrait = 36;

/** One desktop target, both before setup and when returning to the pinned chat. */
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
}) {
  const c = colors();
  const narrow = () => props.width < sizes.sidebar;
  const captionMark = () => (narrow() ? undefined : props.agentMark);
  const captionText = () =>
    narrow() ? undefined : props.agentMark ? props.agentText : props.agent;
  const face = () =>
    props.collapsed ? railPortrait : narrow() ? space[48] : portrait;
  const count = () => props.group?.unread ?? 0;
  const preview = () =>
    props.group?.preview?.trim().replace(/\s+/g, " ") ||
    uiText("noMessagesYet");
  const time = () => {
    const at = props.group?.lastMessageAt;
    if (!at) return "";
    return new Date(at).toDateString() === new Date().toDateString()
      ? clock(at)
      : relativeTime(at);
  };
  const description = () =>
    [
      props.agent,
      props.running ? uiText("running") : time(),
      preview(),
      formatUnread(count()),
    ]
      .filter(Boolean)
      .join(" · ");
  const menu = (event: { position: Point }) => props.onMenu?.(event.position);
  return (
    <View
      testID="global-leader-row"
      role="button"
      accessibilityLabel={uiText("globalLeader")}
      accessibilityHint={description()}
      accessibilityState={{ selected: !!props.selected }}
      tooltip={
        props.collapsed
          ? hint(uiText("globalLeader") + " · " + description(), c)
          : undefined
      }
      onPress={() => props.onPress()}
      onContextMenu={props.onMenu ? menu : undefined}
      onLongPress={props.onMenu && touchScreen ? menu : undefined}
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{
        backgroundColor: props.selected ? c().selected : c().selectedSoft,
      }}
      style={{
        ...row,
        ...hoverFade(),
        flexShrink: 0,
        height: props.collapsed ? portrait : rowHeight,
        marginHorizontal: space[8],
        marginVertical: space[8] + space[2],
        paddingHorizontal: props.collapsed ? 0 : space[8],
        gap: narrow() ? space[8] : space[12],
        justifyContent: "center",
        borderRadius: radius.lg,
        backgroundColor: props.selected ? c().selected : "transparent",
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
        <YukiMark size={face()} testID="global-leader-avatar" />
        <If when={count() > 0}>
          <UnreadPill
            testID={`unread-${props.group?.id}`}
            count={count()}
            label={formatUnread(count())}
            roll
            style={{ position: "absolute", top: 0, right: -space[4] }}
          />
        </If>
        <If when={props.collapsed && props.running}>
          <View style={{ position: "absolute", bottom: 0, right: 0 }}>
            <StatusDot color={c().blue} running />
          </View>
        </If>
      </View>
      <If when={!props.collapsed}>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View style={{ ...row, gap: space[8] }}>
            <Label
              variant="subtitle"
              weight={weight.strong}
              lines={1}
              style={{ flexShrink: 0 }}
            >
              {uiText("globalLeader")}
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
                    size={avatar.sm}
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
            variant="small"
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
