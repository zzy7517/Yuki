import type { BoardTaskStatus, InboxItemView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import {
  ActionMenu,
  chosenEdge,
  SmoothScroll,
  colors,
  focusRing,
  Label,
  row,
} from "../components";
import { AgentFace } from "../components/agent-face";
import { StatusDot } from "../components/status-dot";
import { icon, space, weight } from "../components/tokens";
import { classic, Skin } from "../components/window-style";
import { UnreadPill } from "../ui/badge";
import { DisclosureMark } from "../ui/disclosure";
import { NavIcon } from "./explorer";
import { uiText, useText } from "../i18n";
import { InboxOptionItems } from "./inbox-options";
import { TaskGlyph } from "../pages/tasks/status";
import { rowFocus, openFromInbox } from "../services/inbox-trail";
import { inboxSecondLine } from "../services/inbox/detail";
import { selectRows } from "../services/inbox/order";
import { inboxSectionFolded } from "../services/inbox/view";
import { relativeTime, useHost } from "../services/host";
import { useLoadState } from "../services/load-status";
import { formatUnread } from "../services/unread";

/** The most rows the section shows before "show more". The display setting will replace this. */
const previewCount = 5;
/** A two-line row in the sidebar. */
const rowHeight = space[48];
/** The section's header, and the row of "show more" under its rows. */
const headerHeight = space[32];
const menuWidth = 220;

/**
 * The inbox section in the expanded desktop sidebar: the rows of the inbox's open view. A row
 * opens the existing task page; the list stays here. The title folds and unfolds the section — it
 * is not a way to the page, whose list is this section's while it is open; the "…" at the right
 * of the title row is (`navigation/inbox-options.tsx`), and so are the collapsed sidebar's bell
 * and the palette.
 *
 * The section shares its column with the chat list, and is the one part of the sidebar that
 * gives way on a short window: its rows scroll inside what the column has for them once the chat
 * list keeps its own least (`chatListLeast` in `navigation/sidebar`). After "show more" they are
 * all there, in that same room.
 */
export function InboxSection(props: {
  selected: boolean;
  taskId: string;
  onNavigate: () => void;
  onOpenTask: (id: string) => void;
  onConversation: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const expanded = signal(false);
  const skin = Skin();
  const tree = () => classic(skin());
  const limit = () => (tree() ? 3 : previewCount);
  const load = useLoadState({ targets: () => ["inbox"] });
  const items = () => host.list<InboxItemView>("inbox", "items");
  const now = () => Date.now();
  /** The rows of the open view, newest first. The count beside the title is of these. */
  const rows = () => selectRows({ items: items(), view: "open", now: now() });
  const unread = () => rows().filter((item) => item.unread).length;
  const visible = () => {
    const all = rows();
    if (expanded() || all.length <= limit()) return all;
    const head = all.slice(0, limit());
    // The task being looked at stays in view when new rows push it past the count.
    const current = all.find((item) => item.taskId === props.taskId);
    if (current && !head.some((item) => item.id === current.id))
      return [...head.slice(0, limit() - 1), current];
    return head;
  };
  const hidden = () => rows().length - visible().length;
  const secondLine = (item: InboxItemView) =>
    inboxSecondLine(
      item,
      host.agent(item.actorAgentId)?.name ?? "",
      host.conversation(item.conversationId)?.name ?? "",
    );
  const folded = () => inboxSectionFolded();

  function openRow(item: InboxItemView) {
    if (item.unread && !item.archived)
      void host.call("inbox", "markRead", { ids: [item.id], unread: false });
    if (item.kind === "draft" && item.conversationId) {
      rowFocus.set(item.messageId);
      props.onConversation(item.conversationId);
      return;
    }
    if (item.taskId) {
      openFromInbox(
        rows()
          .map((row) => row.taskId)
          .filter((id): id is string => id !== null),
        item.taskId,
        props.onOpenTask,
      );
    }
  }

  return (
    // No line under it: it is one of the sidebar's sections, and their group has one line.
    <View
      style={{
        flexShrink: 1,
        minHeight:
          tree() && (folded() || !items().length)
            ? headerHeight
            : headerHeight + rowHeight,
      }}
    >
      <View
        style={{
          ...row,
          flexShrink: 0,
          height: headerHeight,
          paddingRight: space[8],
          gap: space[4],
          backgroundColor: props.selected ? c().selected : "transparent",
          ...chosenEdge(c(), props.selected, tree() ? space[8] : space[12]),
        }}
      >
        <View
          style={{
            ...row,
            flex: 1,
            height: headerHeight,
            gap: space[4],
            flexDirection: tree() ? "row-reverse" : "row",
          }}
        >
          <View
            role="button"
            accessibilityLabel={text("pending")}
            accessibilityState={{ expanded: !folded() }}
            onPress={() => inboxSectionFolded.set(!folded())}
            hoverStyle={{ backgroundColor: c().selected }}
            focusVisibleStyle={focusRing(c())}
            style={{
              ...row,
              flex: 1,
              height: space[32],
              gap: space[4],
              cursor: "pointer",
            }}
          >
            <NavIcon
              name="bell"
              size={icon.sm}
              tone="ink"
              testID="sidebar-nav-icon-pending"
            />
            <Label variant="small" tone="ink" style={{ flex: 1 }}>
              {text("pending")}
            </Label>
            <If when={unread() > 0}>
              <If
                when={tree()}
                else={
                  <Label variant="small" tone="blue">
                    {formatUnread(unread())}
                  </Label>
                }
              >
                <UnreadPill
                  count={unread()}
                  label={formatUnread(unread())}
                  roll
                />
              </If>
            </If>
          </View>
          <View
            role="button"
            accessibilityLabel={uiText(folded() ? "inboxExpand" : "inboxFold")}
            accessibilityState={{ expanded: !folded() }}
            focusVisibleStyle={focusRing(c())}
            onPress={() => inboxSectionFolded.set(!folded())}
            style={{
              width: icon.lg,
              height: icon.lg,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <DisclosureMark open={!folded()} />
          </View>
        </View>
        <ActionMenu
          label={uiText("inboxOptions")}
          icon="more"
          iconSize={icon.md}
          popupWidth={menuWidth}
          triggerStyle={{ height: headerHeight, minWidth: headerHeight }}
        >
          <InboxOptionItems onViewChange={props.onNavigate} />
        </ActionMenu>
      </View>
      <If when={!folded()}>
        <If
          when={load.status() !== "ready"}
          else={
            <If
              when={visible().length > 0}
              else={
                <Label
                  variant="caption"
                  tone="muted"
                  style={{
                    flexShrink: 0,
                    paddingHorizontal: tree() ? space[32] : space[12],
                    paddingVertical: tree() ? space[4] : space[8],
                  }}
                >
                  {uiText("inboxSectionEmpty")}
                </Label>
              }
            >
              <SmoothScroll style={{ flexShrink: 1, minHeight: rowHeight }}>
                <Each of={visible()} key={(item) => item.id}>
                  {(item) => {
                    const line = () => secondLine(item());
                    const current = () =>
                      props.taskId !== "" && item().taskId === props.taskId;
                    return (
                      <View
                        role="button"
                        accessibilityLabel={
                          item().number == null
                            ? item().title
                            : `#${item().number} ${item().title}`
                        }
                        accessibilityState={{ selected: current() }}
                        onPress={() => openRow(item())}
                        hoverStyle={{ backgroundColor: c().selected }}
                        focusVisibleStyle={focusRing(c())}
                        style={{
                          ...row,
                          height: rowHeight,
                          paddingRight: space[8],
                          gap: space[8],
                          backgroundColor: current()
                            ? c().selected
                            : "transparent",
                          ...chosenEdge(
                            c(),
                            current(),
                            tree() ? space[32] : space[12],
                          ),
                          cursor: "pointer",
                        }}
                      >
                        <View
                          style={{
                            width: icon.md,
                            alignItems: "center",
                            flexShrink: 0,
                          }}
                        >
                          <If when={item().status}>
                            <TaskGlyph
                              status={item().status as BoardTaskStatus}
                              size={icon.sm}
                            />
                          </If>
                          <If when={!item().status && item().actorAgentId}>
                            <AgentFace
                              id={item().actorAgentId ?? undefined}
                              size={icon.md}
                            />
                          </If>
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                          <Label
                            variant="small"
                            lines={1}
                            weight={
                              item().unread ? weight.strong : weight.regular
                            }
                          >
                            {item().number == null
                              ? item().title
                              : `#${item().number} ${item().title}`}
                          </Label>
                          <Label
                            variant="caption"
                            lines={1}
                            tone={line().woke ? "blue" : "muted"}
                          >
                            {line().text}
                          </Label>
                        </View>
                        <If when={item().unread}>
                          <StatusDot color={c().blue} />
                        </If>
                        <Label variant="caption" tone="muted" lines={1}>
                          {relativeTime(item().at)}
                        </Label>
                      </View>
                    );
                  }}
                </Each>
              </SmoothScroll>
              <If when={!expanded() && hidden() > 0}>
                <View
                  role="button"
                  onPress={() => expanded.set(true)}
                  style={{
                    flexShrink: 0,
                    height: headerHeight,
                    justifyContent: "center",
                    paddingHorizontal: space[12],
                    cursor: "pointer",
                  }}
                >
                  <Label variant="caption" tone="muted">
                    {uiText("inboxShowMore", { count: hidden() })}
                  </Label>
                </View>
              </If>
              <If when={expanded() && rows().length > limit()}>
                <View
                  role="button"
                  onPress={() => expanded.set(false)}
                  style={{
                    flexShrink: 0,
                    height: headerHeight,
                    justifyContent: "center",
                    paddingHorizontal: space[12],
                    cursor: "pointer",
                  }}
                >
                  <Label variant="caption" tone="muted">
                    {uiText("inboxShowLess")}
                  </Label>
                </View>
              </If>
            </If>
          }
        >
          <If
            when={load.status() === "error"}
            else={
              <Label
                variant="caption"
                tone="muted"
                style={{
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                }}
              >
                {uiText("loadingPending")}
              </Label>
            }
          >
            <View
              role="button"
              onPress={load.retry}
              style={{
                paddingHorizontal: space[12],
                paddingVertical: space[8],
              }}
            >
              <Label variant="caption" tone="muted">
                {uiText("inboxCouldNotLoad")}
              </Label>
            </View>
          </If>
        </If>
      </If>
    </View>
  );
}
