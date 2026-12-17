import type { BoardTaskStatus, InboxItemView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import {
  Button,
  chosenEdge,
  SmoothScroll,
  colors,
  focusRing,
  Label,
  row,
} from "../components";
import { AgentFace } from "../components/agent-face";
import { hoverFade } from "../components/motion";
import { StatusDot } from "../components/status-dot";
import { icon, radius, space, weight } from "../components/tokens";
import { classic, Skin } from "../components/window-style";
import { UnreadPill } from "../ui/badge";
import { DisclosureMark } from "../ui/disclosure";
import { NavIcon } from "./explorer";
import { uiText, useText } from "../i18n";
import { TaskGlyph } from "../pages/tasks/status";
import { rowFocus, openFromInbox } from "../services/inbox-trail";
import { inboxSecondLine } from "../services/inbox/detail";
import { selectOpenRows } from "../services/inbox/order";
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

/**
 * The inbox section in the expanded desktop sidebar: the rows of the inbox's open list. A row
 * opens the existing task page; the list stays here. The title folds and unfolds the section — it
 * is not a way to the page, which is reached by the palette and the collapsed sidebar's bell.
 * The title row has no "…", and a row here only opens: archive, snooze and mark read are on the
 * page's own rows.
 *
 * The section shares its column with the chat list, and is the one part of the sidebar that
 * gives way on a short window: its rows scroll inside what the column has for them once the chat
 * list keeps its own least (`chatListLeast` in `navigation/sidebar`). After "show more" they are
 * all there, in that same room.
 */
export function InboxSection(props: {
  selected: boolean;
  taskId: string;
  onLocate?: (id: string) => void;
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
  /** The rows of the open list, newest first. The count beside the title is of these. */
  const rows = () => selectOpenRows(items(), now());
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
    if (item.conversationId) props.onLocate?.(item.conversationId);
    if (item.unread && !item.archived)
      void host
        .call("inbox", "markRead", { ids: [item.id], unread: false })
        .catch(() => {});
    if (item.kind === "draft" && item.conversationId) {
      if (item.messageId)
        rowFocus.set({
          conversationId: item.conversationId,
          messageId: item.messageId,
        });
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
          folded() || (tree() && !items().length)
            ? headerHeight
            : headerHeight + rowHeight,
      }}
    >
      <View
        style={{
          ...row,
          flexDirection: tree() ? "row-reverse" : "row",
          flexShrink: 0,
          height: headerHeight,
          gap: space[4],
          backgroundColor: props.selected ? c().selected : "transparent",
          ...(tree()
            ? {
                paddingRight: space[8],
                ...chosenEdge(c(), props.selected, space[8]),
              }
            : {
                marginHorizontal: space[8],
                paddingLeft: space[8],
                paddingRight: 0,
                borderRadius: radius.md,
              }),
        }}
      >
        <View
          role="button"
          accessibilityLabel={text("pending")}
          accessibilityState={{ expanded: !folded() }}
          onPress={() => inboxSectionFolded.set(!folded())}
          hoverStyle={{
            backgroundColor: props.selected
              ? c().selected
              : tree()
                ? c().selected
                : c().selectedSoft,
          }}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            flex: 1,
            height: space[32],
            gap: tree() ? space[4] : space[8],
            borderRadius: tree() ? 0 : radius.md,
            cursor: "pointer",
            ...hoverFade(),
          }}
        >
          <NavIcon
            name="bell"
            size={icon.sm}
            tone={props.selected ? "ink" : "muted"}
            testID="sidebar-nav-icon-pending"
          />
          <Label
            variant="small"
            tone={props.selected ? "ink" : "mutedInk"}
            weight={props.selected ? weight.medium : weight.regular}
            style={{ flex: 1 }}
          >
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
                        hoverStyle={{
                          backgroundColor: current()
                            ? c().selected
                            : tree()
                              ? c().selected
                              : c().selectedSoft,
                        }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          height: rowHeight,
                          gap: space[8],
                          backgroundColor: current()
                            ? c().selected
                            : "transparent",
                          ...(tree()
                            ? {
                                paddingRight: space[8],
                                ...chosenEdge(c(), current(), space[32]),
                              }
                            : {
                                marginHorizontal: space[8],
                                marginVertical: space[1],
                                paddingHorizontal: space[8],
                                borderRadius: radius.md,
                              }),
                          cursor: "pointer",
                          ...hoverFade(),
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
              <If when={expanded() ? rows().length > limit() : hidden() > 0}>
                <InboxAction
                  label={
                    expanded()
                      ? uiText("inboxShowLess")
                      : uiText("inboxShowMore", { count: hidden() })
                  }
                  onPress={() => expanded.set(!expanded())}
                />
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
            <InboxAction
              label={uiText("inboxCouldNotLoad")}
              onPress={load.retry}
            />
          </If>
        </If>
      </If>
    </View>
  );
}

function InboxAction(props: { label: string; onPress: () => void }) {
  return (
    <Button
      label={props.label}
      onPress={props.onPress}
      tone="ghost"
      labelVariant="caption"
      labelTone="muted"
      size={headerHeight}
      focusRingKind="inset"
      style={{ justifyContent: "flex-start", paddingHorizontal: space[12] }}
    />
  );
}
