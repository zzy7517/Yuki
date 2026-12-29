import type { TaskChats } from "./chats";
import type { Store } from "@yuki/host-core/store";
import type { TaskUsageBrief, TaskArtifactRef } from "@yuki/client-contracts";
import type { TaskStore, TaskRecord } from "./store";
import type { BugReviews } from "./bug-review";
import type { Attachments } from "../attachments";
import type { TaskRunStore } from "./runs";
import type { Conversations } from "../conversations/store";
import type { Projects } from "../projects";
import type { Agents } from "../agents";

export type { MessageRecord } from "../conversations/store";

export interface TaskBoardDeps {
  chats: Pick<
    TaskChats,
    "report" | "append" | "runEvent" | "id" | "updateRequest"
  >;
  /** The transaction the rows are written in: a task and the activity it leaves are one write. */
  store: Pick<Store, "transaction" | "afterCommit">;
  usageBrief?:
    | ((taskId: string, includeSubtasks: boolean) => TaskUsageBrief | null)
    | undefined;
  tasks: TaskStore;
  reviews?: BugReviews;
  /** The files a comment carries: the ones it claims, and the ones it has already. */
  attachments: Attachments;
  /** Persistent artifacts published for tasks, projected into `BoardTaskDetail.artifacts`. */
  artifacts?: { ofTask: (taskId: string) => TaskArtifactRef[] } | undefined;
  /** The runs of tasks (`runs.ts`): what a page lists, and whether one is still going. */
  runs: Pick<TaskRunStore, "ofTask" | "openOf" | "get">;
  conversations: Pick<Conversations, "get" | "participants">;
  /** The project a task belongs to, and the directories it may work in. */
  projects: Pick<
    Projects,
    | "get"
    | "require"
    | "directory"
    | "resolveGitWorkspaces"
    | "touchMachineUsed"
  >;
  /** Primary machine id (for resolving agents without explicit machineId). */
  primaryMachineId?: string | undefined;
  /** Who an assignee is: the caller names it, the task keeps the agent's id. */
  agents: Pick<Agents, "get" | "list">;
  /**
   * Whether an agent may execute a task in a project: throws (a `Refusal`) where it runs on
   * another machine than the project does, or the project's SSH host is not linked. Asked of every
   * executor as the user makes tasks, before anything is written.
   */
  executorFits?: ((agentId: string, projectId: string) => void) | undefined;
  /** Called once a task transitions to `done`. */
  onCompleted?: ((task: TaskRecord) => void) | undefined;
  /** Whether the task currently has an unanswered user question. */
  hasOpenQuestion?: ((taskId: string) => boolean) | undefined;
}
