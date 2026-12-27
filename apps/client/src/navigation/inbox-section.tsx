import {
  Button,
  SmoothScroll,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  StatusDot,
  icon,
  radius,
  space,
  weight,
  DisclosureMark,
} from "../ui";
import type { BoardTaskStatus, InboxItemView } from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { AgentFace } from "../components/agent-face";

import { uiText, useText } from "../i18n";
import { TaskGlyph } from "../components/task-marks";
import { openInboxRow, inboxTaskId } from "../services/inbox-trail";
import { selectOpenRows } from "../services/inbox/order";
import { inboxSectionFolded } from "../services/inbox/view";
import { relativeTime, useHost } from "../services/host";
import { useLoadState } from "../services/load-status";
import { formatUnread } from "../services/unread";

/** The rows shown before "show more". The display setting will replace this. */
const previewCount = 2;
/** One line: the task's title. The note under it is not shown. */
const rowHeight = space[40];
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
  height?: number;
  selected: boolean;
  taskId: string;
  onLocate?: (id: string) => void;
  onOpenTask: (id: string) => void;
  onConversation: (id: string) => void;
}): JSX.Element {
  const titleHeight = (): number => props.height ?? headerHeight;
  const host = useHost();
  const c = colors();
  const text = useText();
  const expanded = signal(false);
  const load = useLoadState({ targets: () => ["inbox"] });
  const items = (): InboxItemView[] =>
    host.list<InboxItemView>("inbox", "items");
  const now = (): number => Date.now();
  /** The rows of the open list, newest first. The count beside the title is of these. */
  const rows = (): InboxItemView[] => selectOpenRows(items(), now());
  const unread = (): number => rows().filter((item) => item.unread).length;
  const label = (item: InboxItemView): string => {
    const title = item.report === true ? item.detail : item.title;
    return item.number === null ? title : `#${item.number} ${title}`;
  };
  const visible = (): InboxItemView[] => {
    const all = rows();
    if (expanded() || all.length <= previewCount) {
      return all;
    }
    const head = all.slice(0, previewCount);
    // The task being looked at stays in view when new rows push it past the count.
    const current = all.find((item) => inboxTaskId(item) === props.taskId);
    if (current && !head.some((item) => item.id === current.id)) {
      return [...head.slice(0, previewCount - 1), current];
    }
    return head;
  };
  const hidden = (): number => rows().length - visible().length;
  const folded = (): boolean => inboxSectionFolded();

  function openRow(item: InboxItemView): void {
    if (item.conversationId !== null && item.conversationId !== "") {
      props.onLocate?.(item.conversationId);
    }
    if (item.unread && !item.archived) {
      void host
        .call("inbox", "markRead", { ids: [item.id], unread: false })
        .catch(() => {});
    }
    openInboxRow(item, rows(), props.onOpenTask, props.onConversation);
  }

  return (
    // No line under it: it is one of the sidebar's sections, and their group has one line.
    <View
      testID="sidebar-inbox-section"
      style={{
        flexShrink: 1,
        minHeight: folded() ? titleHeight() : titleHeight() + rowHeight,
      }}
    >
      <View
        style={{
          ...row,
          flexShrink: 0,
          height: titleHeight(),
          gap: space[4],
          backgroundColor: props.selected ? c().selected : "transparent",
          marginHorizontal: space[8],
          paddingLeft: space[8],
          paddingRight: 0,
          borderRadius: radius.md,
        }}
      >
        <View
          role="button"
          accessibilityLabel={text("pending")}
          accessibilityState={{ expanded: !folded() }}
          onPress={() => {
            inboxSectionFolded.set(!folded());
          }}
          hoverStyle={{
            backgroundColor: props.selected ? c().selected : c().selectedSoft,
          }}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            flex: 1,
            height: titleHeight(),
            gap: space[8],
            borderRadius: radius.md,
            cursor: "pointer",
            ...hoverFade(),
          }}
        >
          <Icon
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
            <Label variant="small" tone="blue">
              {formatUnread(unread())}
            </Label>
          </If>
        </View>
        <View
          role="button"
          accessibilityLabel={uiText(folded() ? "inboxExpand" : "inboxFold")}
          accessibilityState={{ expanded: !folded() }}
          focusVisibleStyle={focusRing(c())}
          onPress={() => {
            inboxSectionFolded.set(!folded());
          }}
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
                    paddingHorizontal: space[12],
                    paddingVertical: space[8],
                  }}
                >
                  {uiText("inboxSectionEmpty")}
                </Label>
              }
            >
              <SmoothScroll style={{ flexShrink: 1, minHeight: rowHeight }}>
                <Each of={visible()} key={(item) => item.id}>
                  {(item) => {
                    const current = (): boolean =>
                      props.taskId !== "" &&
                      inboxTaskId(item()) === props.taskId;
                    return (
                      <View
                        role="button"
                        accessibilityLabel={label(item())}
                        accessibilityState={{ selected: current() }}
                        onPress={() => {
                          openRow(item());
                        }}
                        hoverStyle={{
                          backgroundColor: current()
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
                          marginHorizontal: space[8],
                          marginVertical: space[1],
                          paddingHorizontal: space[8],
                          borderRadius: radius.md,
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
                          <If when={item().kind === "schedule"}>
                            <Icon
                              name="routines"
                              size={icon.sm}
                              tone={
                                item().status === "failed" ? "red" : "muted"
                              }
                            />
                          </If>
                          <If
                            when={item().kind !== "schedule" && item().status}
                          >
                            <TaskGlyph
                              sidebar
                              status={item().status as BoardTaskStatus}
                              size={icon.sm}
                            />
                          </If>
                          <If
                            when={
                              item().kind !== "schedule" &&
                              (item().status ?? "") === "" &&
                              item().actorAgentId
                            }
                          >
                            <AgentFace
                              id={item().actorAgentId ?? undefined}
                              size={icon.md}
                            />
                          </If>
                        </View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Label
                            variant="small"
                            lines={1}
                            tone={item().unread ? "ink" : "mutedInk"}
                            weight={
                              item().unread ? weight.strong : weight.regular
                            }
                          >
                            {label(item())}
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
              <If
                when={expanded() ? rows().length > previewCount : hidden() > 0}
              >
                <InboxAction
                  label={
                    expanded()
                      ? uiText("inboxShowLess")
                      : uiText("inboxShowMore", { count: hidden() })
                  }
                  onPress={() => {
                    expanded.set(!expanded());
                  }}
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

function InboxAction(props: {
  label: string;
  onPress: () => void;
}): JSX.Element {
  return (
    <Button
      label={props.label}
      onPress={props.onPress}
      tone="ghost"
      labelVariant="caption"
      labelTone="muted"
      size={headerHeight}
      focusRingKind="inset"
      style={{ justifyContent: "flex-start", marginHorizontal: space[8] }}
    />
  );
}
