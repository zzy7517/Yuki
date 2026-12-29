import type { Layout } from "../../ui";
import type { ConversationAccess } from "./conversation-policy";
import type {
  NativeChildView,
  TaskExecutionMode,
} from "@yuki/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { PendingTaskRun } from "../tasks/task-detail-state";
import type { OpenArtifactInput } from "../../services/artifacts";
import type { OpenReference } from "./workspace-links";
import type { WorkspaceReviewDraft } from "./workspace-review-draft";

export interface ConversationCenter {
  tabBar: () => JSX.Element;
  tabBody: (onArtifactDraftPrompt?: (text: string) => void) => JSX.Element;
  hasTabs: () => boolean;
  active: () => boolean;
  reviewDraft: WorkspaceReviewDraft;
  openSubagent: (child: NativeChildView, sessionId: string) => void;
}

export interface ConversationProps {
  id: string;
  layout: Layout;
  access?: ConversationAccess;
  focusComposer?: boolean;
  /** Execution chats and historical task notes share the same header and run state. */
  taskSession?: {
    taskId: () => string;
    executionMode?: (() => TaskExecutionMode | undefined) | undefined;
    header: () => JSX.Element;
    title: () => string;
    runStarts: () => ReadonlyMap<string, number>;
    pendingRun: () => PendingTaskRun | undefined;
    questionRuns: () => readonly { sessionId: string | null }[];
    modelOverride: () => string | undefined;
    composerStatusStrip?: ((narrow?: () => boolean) => JSX.Element) | undefined;
    readOnlyFooter?: (() => JSX.Element) | undefined;
  };
  contextHeader?: () => JSX.Element;
  /** A central temporary-session or Swarm worker tab shows its context strip instead of a page header. */
  embedded?: {
    directory: string | undefined;
    swarmWorker?:
      | {
          memberName: string;
          onBackToCoordinator: () => void;
        }
      | undefined;
  };
  /** Task layouts supply the complete tab set together. Ordinary chats own their tabs. */
  center?: ConversationCenter;
  /** A parent-owned workspace can disable links without falling back to the chat dock. */
  fileOpener?: () => OpenReference | undefined;
  /** Direct center-tab opener for file references mentioned in chat replies. */
  fileOpenerInCenter?: () => OpenReference | undefined;
  /** Opens a persistent artifact in a central tab (delegated from parent task/layout when present). */
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  captain?: boolean;
  phoneStatus?: (() => JSX.Element) | undefined;
  onBack?: () => void;
  /** A tablet's group list is folded away: the button that brings it back, before the title. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  onNeedConversation?: ((id: string) => void) | undefined;
  onTask: (id: string) => void;
  /** Opens the global Tasks overview page from the Leader panel. */
  onOpenTasksOverview?: (() => void) | undefined;
  /** The shell can keep the chat mounted behind Settings. */
  covered?: boolean;
  /** A task linked in the transcript opens on the board, independently of the panel. */
  onTaskPage?: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onReadDraft?: () => void;
  onAccessLost: () => void;
  /** Opens the global Leader's Needs you panel from a Captain review. */
  onPending?: () => void;
  taskId?: string;
  onCloseTask: () => void;
  /** Opens a project's settings: where its Leader and its folders are changed. */
  onManageProject?: ((projectId: string) => void) | undefined;
}
