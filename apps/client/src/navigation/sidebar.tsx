import type { Point, ViewRef } from "nsh";
import type { Layout } from "../components";
import type { ChatListProps } from "./chat-list";
import type { Destination, Navigation } from "./routes";
import { sectionsOf } from "./routes";
import { signal, View, windowSize } from "nsh";
import { useFocusArea } from "../app/focus-areas";
import { paneWidth } from "../app/pane-width";
import {
  ActionItem,
  colors,
  focusRing,
  Label,
  PaneHandle,
  row,
  sizes,
} from "../components";
import { pickerTarget } from "../components/element-picker";
import { MenuFrame } from "../components/menu";
import { hoverFade } from "../components/motion";
import {
  border,
  control,
  icon,
  radius,
  shadow,
  space,
  weight,
} from "../components/tokens";
import { uiText, useText } from "../i18n";
import { CornerMark } from "../components/corner-mark";
import { PRODUCT } from "../product";
import { RollingNumber } from "../components/rolling-number";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";
import type { InboxItemView } from "@eta/client-contracts";
import { showToast, undoMs } from "../components/toast";
import { inboxOpenUnread, inboxTrail } from "../services/inbox-trail";
import { chatUnreadTotal, formatUnread, unreadCap } from "../services/unread";
import { UnreadPill } from "../ui";
import {
  chromeBackdrop,
  chromeSurface,
  WindowChrome,
} from "../ui/desktop-frame";
import { InboxSection } from "./inbox-section";
import { TasksSection } from "./tasks-section";
import { ChatList } from "./chat-list";
import { classic, classicEdge, Skin } from "../components/window-style";
import { NavIcon } from "./explorer";
import { RailButton } from "./rail-controls";
import { YukiMark } from "./yuki-mark";

/** A destination: a row in the wide sidebar, a cell in the tablet rail, a tab on a phone (the
 * tab bar's height inside its top border). */
const itemHeight = {
  wide: 28,
  /** A section edge to edge in the sidebar, as tall as its header. */
  flush: space[40],
  rail: 48,
  phone: sizes.phoneNav - border.hair,
} as const;
/** Five tabs across a phone. */
const phoneItemWidth = "20%";
const footerHeight = 36;
/** Negative right margin to align a centered icon-only button's glyph with `space[16]`. */
const collapseButtonRightInset = -(control.md - icon.md) / 2;
/** The portrait beside the name. A face does not read at the old ring's 12px. */
const markSize = space[24];
/**
 * Reserve the toolbar and project rows even when the inbox expands. What is
 * above it gives way first: the navigation's own items are fixed, and the inbox section among
 * them is the one part that shrinks (`InboxSection`), its rows scrolling inside what is left.
 */
const chatListLeast = space[32] * 2 + space[48] * 2;

export function NavItem(props: {
  item: Destination;
  selected: boolean;
  layout: Layout;
  count?: number;
  onContextMenu?: (event: { position: Point }) => void;
  /** Edge to edge in the sidebar. A section's row (`"row"`) has no line of its own: the
   * sections are one group, and the sidebar draws the one line that ends it. Settings, at
   * the foot, has its line over it (`"top"`). */
  flush?: "row" | "top";
  /** One step down: the section rows under the wordmark, not Settings. */
  compact?: boolean;
  compactHeight?: number;
  /** Something waits behind this destination (an update to bring): a mark on the icon, named for a reader. */
  dot?: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const text = useText();
  const picker = pickerTarget(
    "NavItem",
    "apps/client/src/navigation/sidebar.tsx",
  );
  const skin = Skin();
  const tree = () => wide() && classic(skin());
  const wide = () => props.layout === "desktop";
  const phone = () => props.layout === "phone";
  /** How many are unread behind this destination, past the cap the way the badge writes it
   * (`99+`); the count's digits roll to a new one in place (`RollingNumber`). */
  const counting = () => props.count ?? 0;
  /** What the row keeps to the left of its content, the chosen row's edge taken out of it
   * (`chosenEdge`). */
  const inset = () =>
    tree()
      ? space[8]
      : props.flush
        ? space[16]
        : props.compact
          ? space[12]
          : space[8];
  const modernWide = () => wide() && !tree();
  return (
    <View
      {...picker}
      role="button"
      accessibilityLabel={
        props.dot
          ? `${text(props.item[1])}, ${uiText("updateAvailable")}`
          : text(props.item[1])
      }
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onPress()}
      onContextMenu={props.onContextMenu}
      hoverStyle={{
        backgroundColor:
          props.selected && !phone()
            ? c().selected
            : modernWide()
              ? c().selectedSoft
              : c().selected,
      }}
      focusVisibleStyle={focusRing(c(), modernWide() ? "inset" : "ring")}
      style={{
        ...(wide() ? row : { alignItems: "center", justifyContent: "center" }),
        height: tree()
          ? itemHeight.wide
          : wide()
            ? props.compact
              ? (props.compactHeight ?? space[32])
              : props.flush
                ? space[32]
                : itemHeight.wide
            : phone()
              ? itemHeight.phone
              : itemHeight.rail,
        width:
          tree() || modernWide()
            ? undefined
            : phone()
              ? phoneItemWidth
              : "100%",
        flexShrink: 0,
        // Modern desktop sidebar uses Tone UI inset rounded rows (`marginHorizontal: 8` +
        // `paddingHorizontal: 8` = 16px left & right guides). Classic tree and mobile keep theirs.
        ...(modernWide()
          ? {
              marginHorizontal: space[8],
              paddingHorizontal: space[8],
              borderRadius: radius.md,
              ...hoverFade(),
            }
          : wide()
            ? { paddingRight: inset(), paddingLeft: inset() }
            : { paddingHorizontal: 0 }),
        ...(tree()
          ? {
              marginHorizontal: space[8],
              ...(props.selected
                ? classicEdge(true)
                : { borderWidth: border.hair, borderColor: "transparent" }),
            }
          : {}),
        gap: tree() ? space[8] : wide() ? space[8] : space[4],
        backgroundColor:
          props.selected && !phone() ? c().selected : "transparent",
        cursor: "pointer",
      }}
    >
      <If
        when={props.dot}
        else={
          <NavIcon
            name={props.item[2]}
            size={
              wide()
                ? props.compact
                  ? icon.sm
                  : icon.md
                : phone()
                  ? icon.lg
                  : icon.md
            }
            tone={props.selected ? "ink" : "muted"}
            testID={wide() ? `sidebar-nav-icon-${props.item[0]}` : undefined}
          />
        }
      >
        <View
          style={{ position: "relative" }}
          testID={`sidebar-nav-dot-${props.item[0]}`}
        >
          <NavIcon
            name={props.item[2]}
            size={
              wide()
                ? props.compact
                  ? icon.sm
                  : icon.md
                : phone()
                  ? icon.lg
                  : icon.md
            }
            tone={props.selected ? "ink" : "muted"}
            testID={wide() ? `sidebar-nav-icon-${props.item[0]}` : undefined}
          />
          <CornerMark
            color={c().warning}
            testID={`sidebar-nav-mark-${props.item[0]}`}
          />
        </View>
      </If>
      <Label
        variant={wide() ? (props.compact ? "small" : "body") : "caption"}
        tone={props.selected ? "ink" : wide() ? "mutedInk" : "muted"}
        weight={
          props.selected
            ? tree() || phone()
              ? weight.strong
              : weight.medium
            : weight.regular
        }
        style={wide() ? { flex: 1 } : undefined}
      >
        {text(props.item[1])}
      </Label>
      {/* In a row the count is a number at the row's end; over an icon it is the unread pill,
          on the brand (`ui/badge.tsx`). */}
      <If when={counting() > 0}>
        <If
          when={wide() && !tree()}
          else={
            <UnreadPill
              testID={`sidebar-nav-count-${props.item[0]}`}
              count={counting()}
              roll
              style={
                tree()
                  ? undefined
                  : {
                      position: "absolute",
                      top: phone() ? space[8] : space[4],
                      left: phone() ? "56%" : "62%",
                    }
              }
            />
          }
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <If
              when={counting() > unreadCap}
              else={
                <RollingNumber
                  value={counting()}
                  variant="small"
                  tone={props.selected ? "ink" : "muted"}
                />
              }
            >
              {/* Past the cap the count is written, not counted (`99+`): the digits roll up to
                  it, and the cap itself is one word. */}
              <Label variant="small" tone={props.selected ? "ink" : "muted"}>
                {formatUnread(counting())}
              </Label>
            </If>
          </View>
        </If>
      </If>
    </View>
  );
}

export function DesktopSidebar(
  props: Navigation &
    Omit<ChatListProps, "layout"> & {
      collapsed: boolean;
      /** A small window should not inherit a much wider desktop's saved width. */
      fixedWidth?: number;
      onToggle: () => void;
      /** The task open on the task page, so its inbox row stays highlighted. */
      taskId: string;
      /** Opens that task on the existing task page. */
      onOpenInboxTask: (id: string) => void;
    },
) {
  const text = useText();
  const c = colors();
  const host = useHost();
  /** An update to bring, as the last check said: the mark on the way to Settings. */
  const updateWaiting = () => host.upgradeCheck()?.available === true;
  const skin = Skin();
  const chrome = WindowChrome();
  const sidebarWidth = () => props.fixedWidth ?? paneWidth("sidebar");
  const leader = () => host.can("conversations.ensureGlobalLeader");
  // Keep the pinned chat near the upper third by varying the real controls,
  // never by leaving a blank spacer above it. The native title bar already
  // provides part of that height on macOS.
  const extra = () => {
    if (!leader() || classic(skin())) return 0;
    const available = windowSize().height - chrome().topInset;
    return Math.max(
      -space[4],
      Math.min(space[12], Math.round((available - 768) / 32)),
    );
  };
  const navigationHeight = () => space[32] + extra();
  const features = useFeatures();
  // The pinned Leader is already the chat. A second Chat row only repeats it,
  // and an empty slot where that row was is the same. A host without the
  // Leader keeps the row: that is still how its chats are opened.
  const destinations = () =>
    sectionsOf(features).filter(([page]) => page !== "chat" || !leader());
  const locate = signal<{ id: string } | undefined>(undefined);
  const selectedChat = () => {
    if (props.selected) return props.selected;
    if (!props.taskId || !inboxTrail()?.includes(props.taskId)) return "";
    return (
      host.tasks().find((task) => task.id === props.taskId)?.conversationId ??
      host
        .list<InboxItemView>("inbox", "items")
        .find((item) => item.taskId === props.taskId)?.conversationId ??
      ""
    );
  };
  const navCount = (page: string) =>
    page === "chat"
      ? chatUnreadTotal(host.conversations())
      : page === "pending"
        ? inboxOpenUnread(host.list<InboxItemView>("inbox", "items"))
        : 0;
  const inboxMenu = signal<Point | undefined>(undefined);
  let focusToggle = false;
  let sidebarNode: ViewRef | undefined;
  const holdsFocus = signal(false);
  // F6 stops here too (DESIGN §12): the region takes the keys without a tab
  // stop of its own.
  useFocusArea({
    id: "sidebar",
    focus: () => sidebarNode?.focus(),
    focused: () => holdsFocus(),
  });
  function toggleSidebar() {
    focusToggle = true;
    props.onToggle();
  }
  function attachToggle(node: ViewRef | null) {
    if (!node || !focusToggle) return;
    focusToggle = false;
    node.focus();
  }
  return (
    <View
      testID="desktop-sidebar"
      role="region"
      focusable
      accessibilityLabel={uiText("sidebarLabel")}
      {...chromeBackdrop(skin())}
      ref={(node) => {
        sidebarNode = node;
      }}
      onFocusIn={() => holdsFocus.set(true)}
      onFocusOut={() => holdsFocus.set(false)}
      style={{
        width: props.collapsed ? sizes.rail : sidebarWidth(),
        height: "100%",
        flexShrink: 0,
        borderRightWidth: 1,
        borderColor: c().border,
        backgroundColor: chromeSurface(skin(), c()),
      }}
    >
      <If when={!classic(skin())}>
        <If when={chrome().topInset > 0}>
          <View
            testID="sidebar-traffic-lights"
            desktop={{ windowDrag: true }}
            style={{ height: chrome().topInset, flexShrink: 0 }}
          />
        </If>
        <View
          desktop={chrome().drag ? { windowDrag: true } : undefined}
          style={{
            ...row,
            justifyContent: props.collapsed ? "center" : "space-between",
            height: space[40] + extra(),
            paddingHorizontal: props.collapsed ? space[4] : space[16],
            flexShrink: 0,
          }}
        >
          <If when={props.collapsed}>
            <RailButton
              label={text("expandSidebar")}
              icon="sidebar"
              size={control.md}
              iconSize={icon.md}
              expanded={false}
              attach={attachToggle}
              onPress={toggleSidebar}
            />
          </If>
          <If when={!props.collapsed}>
            <View
              style={{
                ...row,
                width: "100%",
                justifyContent: "space-between",
              }}
            >
              {/* Yuki's own wordmark (DESIGN §17): its mark and the name as it is written, not a
                small-caps shout. */}
              <View
                accessibilityLabel={PRODUCT}
                style={{ ...row, alignItems: "center", gap: space[8] }}
              >
                <YukiMark size={markSize} testID="sidebar-mark" />
                <Label variant="subtitle" weight={weight.strong} tone="ink">
                  {PRODUCT}
                </Label>
              </View>
              <RailButton
                label={text("collapseSidebar")}
                icon="sidebar"
                size={control.md}
                iconSize={icon.md}
                iconTestID="sidebar-collapse-icon"
                expanded
                style={{ marginRight: collapseButtonRightInset }}
                attach={attachToggle}
                onPress={toggleSidebar}
              />
            </View>
          </If>
        </View>
      </If>
      <View
        web={{ element: "nav" }}
        style={{
          // Expanded, the navigation may be squeezed by a short window: only the inbox section
          // in it has anything to give (`chatListLeast`).
          flexShrink: props.collapsed ? 0 : 1,
          // The sections are one group with one line under it, over the chat list: no line
          // between one section and the next (DESIGN §11). A classic window's tree has none.
          borderBottomWidth: props.collapsed || !classic(skin()) ? 1 : 0,
          borderColor: c().border,
          ...(props.collapsed
            ? { alignItems: "center", paddingVertical: space[8], gap: space[4] }
            : {
                minHeight: 0,
                paddingVertical: space[4],
                gap: classic(skin()) ? 0 : space[2],
              }),
        }}
      >
        <Each of={destinations()}>
          {(item) => (
            <If
              when={props.collapsed}
              else={
                <If
                  when={item()[0] === "pending"}
                  else={
                    <If
                      when={item()[0] === "tasks"}
                      else={
                        <NavItem
                          item={item()}
                          layout="desktop"
                          flush="row"
                          compact
                          compactHeight={navigationHeight()}
                          selected={props.page === item()[0]}
                          count={navCount(item()[0])}
                          onPress={() => props.onNavigate(item()[0])}
                        />
                      }
                    >
                      <TasksSection
                        height={navigationHeight()}
                        selected={props.page === "tasks"}
                        taskId={props.taskId}
                        onOpenList={() => props.onNavigate("tasks")}
                        onOpenTask={(id) => props.onOpenTask?.(id)}
                      />
                    </If>
                  }
                >
                  <InboxSection
                    height={navigationHeight()}
                    selected={props.page === "pending"}
                    taskId={props.taskId}
                    onLocate={(id) => locate.set({ id })}
                    onOpenTask={props.onOpenInboxTask}
                    onConversation={props.onConversation}
                  />
                </If>
              }
            >
              <RailButton
                size={control.md + Math.max(0, extra())}
                label={text(item()[1])}
                icon={item()[2]}
                selected={props.page === item()[0]}
                count={navCount(item()[0])}
                onPress={() => props.onNavigate(item()[0])}
                onContextMenu={
                  item()[0] === "pending"
                    ? (event) => inboxMenu.set(event.position)
                    : undefined
                }
              />
            </If>
          )}
        </Each>
      </View>
      {/* The chat list takes what is left, and never less than `chatListLeast` while expanded:
          the box is the column's item, so that floor is its, not the list's own. */}
      <View
        style={{
          flexGrow: 1,
          flexShrink: props.collapsed ? 1 : 0,
          flexBasis: props.collapsed
            ? 0
            : chatListLeast + (leader() ? space[64] : 0),
          minHeight: 0,
        }}
      >
        <ChatList
          layout="desktop"
          width={sidebarWidth()}
          collapsed={props.collapsed}
          selected={selectedChat()}
          selectedTask={props.page === "tasks" ? props.taskId : undefined}
          locate={locate()}
          onConversation={props.onConversation}
          onOpenContact={props.onOpenContact}
          onGlobalLeader={props.onGlobalLeader}
          onOpenTask={props.onOpenTask}
          onCreate={props.onCreate}
          onArchived={props.onArchived}
          onPalette={props.onPalette}
          project={props.project}
          onOpenProject={props.onOpenProject}
          onManageProject={props.onManageProject}
          onTopicDirectories={props.onTopicDirectories}
        />
      </View>
      <If
        when={props.collapsed}
        else={
          <View
            style={
              classic(skin())
                ? { flexShrink: 0 }
                : {
                    flexShrink: 0,
                    paddingVertical: space[4],
                    borderTopWidth: 1,
                    borderColor: c().border,
                  }
            }
          >
            <NavItem
              item={["settings", "settings", "settings"]}
              layout="desktop"
              flush="top"
              dot={updateWaiting()}
              selected={props.page === "settings"}
              onPress={() => props.onNavigate("settings")}
            />
          </View>
        }
      >
        <View
          style={{
            height: footerHeight,
            justifyContent: "center",
            alignItems: "center",
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <RailButton
            label={text("settings")}
            icon="settings"
            dot={updateWaiting()}
            selected={props.page === "settings"}
            onPress={() => props.onNavigate("settings")}
          />
        </View>
      </If>
      <If when={!props.collapsed && !props.fixedWidth}>
        <PaneHandle pane="sidebar" />
      </If>
      <If when={inboxMenu()}>
        {(at) => (
          <InboxReadMenu
            at={at()}
            onClose={() => inboxMenu.set(undefined)}
            onRead={async () => {
              const result = await host.action(() =>
                host.call<{ ids: string[] }>("inbox", "markAllRead", {}),
              );
              const ids = result?.ids ?? [];
              if (ids.length === 0) return;
              showToast({
                title: uiText("inboxReadToast"),
                duration: undoMs,
                action: {
                  label: uiText("undo"),
                  onPress: () => {
                    void host
                      .call("inbox", "markRead", { ids, unread: true })
                      .catch(() => {});
                  },
                },
              });
            }}
          />
        )}
      </If>
    </View>
  );
}

/** The sidebar row's menu: mark every open inbox row read. */
const inboxMenuWidth = 220;

export function InboxReadMenu(props: {
  at: Point;
  onClose: () => void;
  onRead: () => void;
}) {
  const c = colors();
  return (
    <View
      style={{
        position: "absolute",
        left: props.at.x,
        top: props.at.y,
        width: 1,
        height: 1,
      }}
    >
      <MenuFrame
        open
        offset={0}
        onOpenChange={(open) => {
          if (!open) props.onClose();
        }}
        popupStyle={{
          width: inboxMenuWidth,
          paddingVertical: space[4],
          borderWidth: 1,
          borderColor: c().strong,
          backgroundColor: c().canvas,
          boxShadow: shadow().popover,
        }}
        trigger={<View style={{ width: 1, height: 1 }} />}
      >
        <ActionItem
          label={uiText("inboxMarkAllRead")}
          onSelect={() => {
            props.onClose();
            props.onRead();
          }}
        />
      </MenuFrame>
    </View>
  );
}
