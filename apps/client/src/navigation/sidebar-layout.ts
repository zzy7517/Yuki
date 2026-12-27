import { type ViewRef, signal, windowSize } from "nsh";
import { type ChatListProps } from "./chat-list-props";
import { type Navigation } from "./routes";
import { useFocusArea } from "../app/focus-areas";
import { paneWidth } from "../app/pane-width";
import { useHost } from "../services/host";
import { space } from "../ui";
import { WindowChrome as useWindowChrome } from "../ui/desktop-frame";

const sidebarWidth = (): number => paneWidth("sidebar");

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
  leader: () => boolean;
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
  // Keep the pinned chat near the upper third by varying the real controls,
  // never by leaving a blank spacer above it. The native title bar already
  // provides part of that height on macOS.
  const extra = (): number => {
    if (!leader()) {
      return 0;
    }
    const available = windowSize().height - chrome().topInset;
    return Math.max(
      -space[4],
      Math.min(space[12], Math.round((available - 768) / 32)),
    );
  };
  const navigationHeight = (): number => space[32] + extra();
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
    leader,
    extra,
    navigationHeight,
    sidebarWidth,
    attachSidebar,
    holdsFocus,
    toggleSidebar,
    attachToggle,
  };
}
