import type {
  ConversationSummary,
  SwarmSummaryMemberView,
} from "@yuki/client-contracts";
import { effect, signal, View, type JSX, type Point } from "nsh";
import { RuntimeMark } from "../components/runtime-mark";
import { SwarmMemberDot, swarmStateLabel } from "../components/swarm-dot";
import { uiText } from "../i18n";
import type { NestedSwarmMember } from "../services/swarms";
import { chatUnreadTotal, formatUnread } from "../services/unread";
import {
  border,
  colors,
  control,
  focusRing,
  foldNext,
  hint,
  hoverFade,
  Icon,
  icon,
  Label,
  opacity,
  radius,
  row,
  space,
  UnreadPill,
  weight,
  type Layout,
} from "../ui";
import { touchScreen } from "../ui/pointer";

const nestedRowHeight = control.md;
const toggleRowHeight = control.sm;

function childWeight(unread: number, selected: boolean): 400 | 500 | 600 {
  if (unread > 0) {
    return weight.strong;
  }
  return selected ? weight.medium : weight.regular;
}

export interface SwarmNestedMembersProps {
  coordinatorId: string;
  children: readonly NestedSwarmMember[];
  selected: string;
  layout: Layout;
  collapsed?: boolean;
  branch?: boolean;
  onConversation: (id: string) => void;
  onMenu?: ((chatId: string, at: Point) => void) | undefined;
  renderMenu?: ((conversation: ConversationSummary) => JSX.Element) | undefined;
}

/**
 * Renders swarm member conversations nested underneath their coordinator row in the sidebar,
 * tablet list, phone list, or unified Free Chats picker. Never imports from `pages/`.
 */
export function SwarmNestedMembers(
  props: SwarmNestedMembersProps,
): JSX.Element {
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const folded = signal(false);

  // Auto-expand when the user navigates directly to one of the nested worker chats.
  effect(() => {
    const activeId = props.selected;
    if (
      activeId !== "" &&
      props.children.some((entry) => entry.conversation.id === activeId)
    ) {
      folded.set(false);
    }
  });

  const open = (): boolean => !folded();
  const visible = (): boolean =>
    props.collapsed !== true && props.children.length > 0;
  const swarmTitle = (): string => {
    const first = props.children[0]?.swarmTitle.trim() ?? "";
    return first !== "" ? first : uiText("swarmUntitled");
  };
  const rolledUnread = (): number =>
    chatUnreadTotal(props.children.map((entry) => entry.conversation));
  const rolledWorking = (): boolean =>
    props.children.some(
      (entry) => !entry.member.killed && entry.member.state === "working",
    );

  const toggleLabel = (): string =>
    uiText(open() ? "swarmFoldMembers" : "swarmExpandMembers", {
      count: props.children.length,
    });

  const baseIndent = (): number => {
    if (phone()) {
      return space[24];
    }
    return props.branch === true ? space[32] + space[8] : space[24];
  };

  const rowHeight = (): number => (phone() ? control.touch : nestedRowHeight);

  function toggle(): void {
    foldNext();
    folded.set(!folded());
  }

  return (
    <If when={visible()}>
      <View
        testID={`swarm-nested-${props.coordinatorId}`}
        style={{
          marginLeft: baseIndent(),
          marginRight: space[8],
          paddingLeft: space[8],
          borderLeftWidth: border.hair,
          borderColor: c().border,
          gap: space[1],
          flexShrink: 0,
        }}
      >
        <View
          testID={`swarm-fold-${props.coordinatorId}`}
          role="button"
          accessibilityLabel={toggleLabel()}
          accessibilityState={{ expanded: open() }}
          onPress={toggle}
          focusVisibleStyle={focusRing(c(), "inset")}
          hoverStyle={{ backgroundColor: c().selectedSoft }}
          style={{
            ...row,
            ...hoverFade(),
            height: phone() ? control.touch : toggleRowHeight,
            paddingHorizontal: space[8],
            gap: space[4],
            borderRadius: radius.md,
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          <Icon name={open() ? "down" : "right"} size={icon.sm} tone="muted" />
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {uiText("swarmMemberSubtitle", { title: swarmTitle() })}
          </Label>
          <If when={!open() && rolledWorking()}>
            <SwarmMemberDot state="working" />
          </If>
          <If when={!open() && rolledUnread() > 0}>
            <UnreadPill
              testID={`swarm-folded-unread-${props.coordinatorId}`}
              count={rolledUnread()}
              roll
              label={formatUnread(rolledUnread())}
            />
          </If>
          <If when={open() || rolledUnread() === 0}>
            <Label variant="caption" tone="muted">
              {props.children.length}
            </Label>
          </If>
        </View>
        <If when={open()}>
          <Each of={props.children} key={(entry) => entry.conversation.id}>
            {(entry, index) => {
              const cid = (): string => entry().conversation.id;
              const member = (): SwarmSummaryMemberView => entry().member;
              const killed = (): boolean =>
                member().killed || member().state === "killed";
              const selected = (): boolean => props.selected === cid();
              const displayName = (): string =>
                member().name !== ""
                  ? member().name
                  : entry().conversation.name;
              const statusText = (): string =>
                swarmStateLabel(member().state, member().done);
              const unreadCount = (): number => entry().conversation.unread;
              const unreadMark = (): string | undefined =>
                formatUnread(unreadCount());
              const description = (): string =>
                [statusText(), unreadMark()].filter(Boolean).join(" · ");
              const extraIndent = (): number =>
                entry().depth >= 2 ? space[16] : space[8];

              return (
                <View style={{ flexShrink: 0 }}>
                  <View
                    testID={`swarm-member-chat-${cid()}`}
                    role="button"
                    accessibilityLabel={displayName()}
                    accessibilityHint={description()}
                    accessibilityState={{ selected: selected() }}
                    tooltip={
                      phone()
                        ? undefined
                        : hint(`${displayName()} · ${statusText()}`, c)
                    }
                    onPress={() => {
                      props.onConversation(cid());
                    }}
                    onContextMenu={
                      props.onMenu
                        ? (event: { position: Point }): void => {
                            props.onMenu?.(cid(), event.position);
                          }
                        : undefined
                    }
                    onLongPress={
                      props.onMenu && touchScreen
                        ? (event: { position: Point }): void => {
                            props.onMenu?.(cid(), event.position);
                          }
                        : undefined
                    }
                    focusVisibleStyle={focusRing(c(), "inset")}
                    hoverStyle={{
                      backgroundColor: selected()
                        ? c().selected
                        : c().selectedSoft,
                    }}
                    style={{
                      ...row,
                      ...hoverFade(),
                      height: rowHeight(),
                      paddingLeft: extraIndent(),
                      paddingRight: space[8],
                      gap: space[8],
                      borderRadius: radius.md,
                      backgroundColor: selected()
                        ? c().selected
                        : "transparent",
                      opacity: killed() ? opacity.disabled : 1,
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    <SwarmMemberDot
                      state={member().state}
                      done={member().done}
                      phaseIndex={index()}
                      testID={`swarm-member-dot-${member().name}`}
                    />
                    <If when={member().runtime !== ""}>
                      <RuntimeMark
                        runtime={member().runtime}
                        size={icon.sm}
                        monochrome
                      />
                    </If>
                    <Label
                      variant="caption"
                      tone={
                        selected() || unreadCount() > 0 ? "ink" : "mutedInk"
                      }
                      weight={childWeight(unreadCount(), selected())}
                      lines={1}
                      style={{ flex: 1, minWidth: 0 }}
                    >
                      {displayName()}
                    </Label>
                    <If when={!killed() && member().state === "blocked"}>
                      <Label
                        variant="caption"
                        tone="warningInk"
                        lines={1}
                        style={{ flexShrink: 0 }}
                      >
                        {statusText()}
                      </Label>
                    </If>
                    <If when={unreadMark()}>
                      {(mark) => (
                        <UnreadPill
                          testID={`unread-${cid()}`}
                          count={unreadCount()}
                          roll
                          label={mark()}
                        />
                      )}
                    </If>
                  </View>
                  {props.renderMenu?.(entry().conversation)}
                </View>
              );
            }}
          </Each>
        </If>
      </View>
    </If>
  );
}
