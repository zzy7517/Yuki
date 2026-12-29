import type { BoardTaskDetail, TaskActor } from "@yuki/client-contracts";
import type { TasksDeps } from "./dependencies";
import type { TaskPlacementChecks } from "./placement-checks";
import type { TaskBoard } from "./board";
import type { TaskRunner } from "./runner";
import type { TaskRunStore } from "./runs";
import type { TaskQuestions } from "./questions";
import type { Attachments } from "../attachments";
import type { MutationDedup } from "../relay/devices";
import type { TaskArchiver, saveBoardSettings } from "./archiver";

export interface TaskOperationServices extends TaskPlacementChecks {
  board: TaskBoard;
  runner: Pick<TaskRunner, "skipBugReview" | "interrupt" | "rerun">;
  runs: Pick<TaskRunStore, "openOf">;
  questions: Pick<TaskQuestions, "waiting" | "cancelPendingOf">;
  attachments: Attachments;
  dedup: MutationDedup;
  archiver: Pick<TaskArchiver, "sweep">;
  enableTaskSwarm(taskId: string, actor: TaskActor): Promise<BoardTaskDetail>;
  stopTaskAndSwarm(taskId: string): Promise<{
    task: BoardTaskDetail;
    stoppedWorkers: string[];
  }>;
  updateDispatch(settings: ReturnType<typeof saveBoardSettings>): void;
}

export type TaskWireDeps = Pick<
  TasksDeps,
  | "wire"
  | "engine"
  | "agents"
  | "conversations"
  | "drafts"
  | "now"
  | "pricing"
  | "primary"
  | "projects"
  | "sessions"
  | "settings"
  | "store"
  | "swarms"
>;
