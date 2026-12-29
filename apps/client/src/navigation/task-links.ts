import type {
  ConversationSummary,
  NativeChildView,
} from "@yuki/client-contracts";

export type TaskTab =
  | "main"
  | { kind: "session"; chat: ConversationSummary }
  | { kind: "subagent"; sessionId: string; child: NativeChildView }
  | { kind: "swarmWorker"; conversationId: string; memberName: string };

export interface TaskLinks {
  /** The working-agents list returns to the task without changing its tab. */
  open: (taskId: string, tab?: TaskTab) => void;
  active: (taskId: string, tab: TaskTab) => boolean;
}
