import { type JSX, type ViewRef, type ViewStyle } from "nsh";
import { type Layout } from "../ui";
import { type CreateChat } from "./project-folder";
import { type TaskLinks } from "./task-links";

export interface ChatListProps {
  layout: Layout;
  selected: string;
  onConversation: (id: string) => void;
  onGlobalLeader?: () => void;
  onOpenContact?: (projectId: string, agentId: string) => void;
  taskLinks?: TaskLinks | undefined;
  onCreate: CreateChat;
  /** A repeated jump to the same conversation still reveals its folder. */
  locate?: { id: string };
  /** A group was archived from its menu: it left the list. */
  onArchived: (id: string) => void;
  /** The search and command palette, opened from the list's header (DESIGN §12). */
  onPalette: () => void;
  /** The project's settings, from its row's menu. */
  onManageProject?: (projectId: string) => void;
  /** A project's chat's working directories are to be changed (asked of its row's menu). */
  onTopicDirectories?: (conversationId: string) => void;
}

export interface ChatPanelProps extends ChatListProps {
  phoneStatus?: () => JSX.Element;
  width?: number;
  selectedTask?: string;
  collapsed?: boolean;
  /** Mounted inside `DesktopSidebar`, whose top bar already renders the Free chats button. */
  inSidebar?: boolean;
  /** A tablet's list folds away: the button that does it, in the list's header. */
  onFold?: () => void;
  attachFold?: (node: ViewRef | null) => void;
}

export interface FreeChatsProps {
  layout: Layout;
  collapsed?: boolean;
  selected: string;
  align?: "start" | "center" | "end";
  style?: ViewStyle;
  onConversation: (id: string) => void;
  taskLinks?: TaskLinks | undefined;
  onCreate: CreateChat;
  onArchived: (id: string) => void;
}
