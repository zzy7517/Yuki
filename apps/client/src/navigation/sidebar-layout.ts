import { type ViewRef, signal, windowSize } from "nsh";
import { leaderBlockHeight } from "./global-leader-row";
import { type ChatListProps } from "./chat-list-props";
import { type Navigation } from "./routes";
import { useFocusArea } from "../app/focus-areas";
import { paneWidth } from "../app/pane-width";
import { useHost } from "../services/host";
import { control, space } from "../ui";
import { WindowChrome as useWindowChrome } from "../ui/desktop-frame";

const sidebarWidth = (): number => paneWidth("sidebar");

/**
 * Reserve the toolbar and at least two rows of the chat list. What is above it gives way
 * first: the navigation's own items are fixed, and the inbox section among them is the one
 * part that shrinks (`InboxSection`), its rows scrolling inside what is left.
 */
const listReserve = space[32] + space[48] * 2 + space[24];

export type DesktopSidebarProps = Navigation &
  Omit<ChatListProps, "layout"> & {
    collapsed: boolean;
    onToggle: () => void;
    /** The task open on the task page, so its inbox row stays highlighted. */
    taskId: string;
    /** Opens that task on the existing task page. */
    onOpenInboxTask: (id: string) => void;
    /** Opens a conversation referenced by an inbox row (draft, schedule, or report). */
    onOpenInboxConversation?: (id: string) => void;
  };

export interface SidebarLayout {
  chrome: ReturnType<typeof useWindowChrome>;
  chatListLeast: () => number;
  extra: () => number;
  navigationHeight: () => number;
  sidebarWidth: () => number;
  attachSidebar: (node: ViewRef | null) => void;
  holdsFocus: ReturnType<typeof signal<boolean>>;
  toggleSidebar: () => void;
  attachToggle: (node: ViewRef | null) => void;
}

export function useSidebarLayout(props: DesktopSidebarProps): SidebarLayout {
  const host = useHost();
  const chrome = useWindowChrome();
  const leader = (): boolean => host.can("conversations.ensureGlobalLeader");
  // Let short windows compress the header. Extra height belongs to the work list
  // in the expanded sidebar, while the icon rail keeps its variable spacing.
  const extra = (): number => {
    if (!leader()) {
      return 0;
    }
    const available = windowSize().height - chrome().topInset;
    return Math.max(
      -space[4],
      Math.min(
        props.collapsed ? space[12] : 0,
        Math.round((available - 768) / 32),
      ),
    );
  };
  const navigationHeight = (): number => (leader() ? control.md : space[32]);
  let focusToggle = false;
  let sidebarNode: ViewRef | null = null;
  const holdsFocus = signal(false);
  // F6 stops here too (DESIGN §12): the region takes the keys without a tab
  // stop of its own.
  useFocusArea({
    id: "sidebar",
    focus: () => sidebarNode?.focus(),
    focused: () => holdsFocus(),
  });
  function toggleSidebar(): void {
    focusToggle = true;
    props.onToggle();
  }
  function attachToggle(node: ViewRef | null): void {
    if (!node || !focusToggle) {
      return;
    }
    focusToggle = false;
    node.focus();
  }
  const attachSidebar = (node: ViewRef | null): void => {
    sidebarNode = node;
  };
  return {
    chrome,
    chatListLeast: () => listReserve + (leader() ? leaderBlockHeight : 0),
    extra,
    navigationHeight,
    sidebarWidth,
    attachSidebar,
    holdsFocus,
    toggleSidebar,
    attachToggle,
  };
}
