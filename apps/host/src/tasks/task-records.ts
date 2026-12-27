import type { TaskUsageBrief } from "@yuki/client-contracts";
import type { TasksDeps } from "./dependencies";
import type { TaskPlacement } from "./task-placement";
import { TaskStore } from "./store";
import { TaskRunStore } from "./runs";
import { TaskChats } from "./chats";
import { BugReviews } from "./bug-review";
import { TaskBoard } from "./board";
import { computeTaskUsageBrief } from "./usage";
import { onTaskCompleted } from "./board-reports";

export class TaskRecords {
  readonly tasks;
  readonly board;
  readonly runs;
  readonly chats;
  readonly reviews;

  constructor(
    deps: TasksDeps,
    placement: TaskPlacement,
    hasOpenQuestion: (taskId: string) => boolean,
  ) {
    const tasks = new TaskStore(deps.store, deps.warn);
    const runs = new TaskRunStore(deps.store);
    this.runs = runs;
    this.chats = new TaskChats(
      deps.store,
      tasks,
      deps.engine,
      deps.agents,
      deps.projects,
    );

    this.tasks = tasks;
    this.reviews = new BugReviews(deps.store);
    this.board = new TaskBoard({
      reviews: this.reviews,
      chats: this.chats,
      store: deps.store,
      usageBrief: (taskId, includeSubtasks): TaskUsageBrief | null =>
        computeTaskUsageBrief(
          deps.store,
          taskId,
          includeSubtasks,
          deps.pricing,
        ),
      tasks,
      runs,
      conversations: deps.conversations,
      agents: deps.agents,
      attachments: deps.attachments,
      artifacts: deps.artifacts,
      projects: deps.projects,
      primaryMachineId: deps.primary.id,
      // Whoever is to work in a project is to run on the machine it is on (`TaskPlacement.executorOn`).
      executorFits: (agentId, projectId): void => {
        placement.executorOn(agentId, projectId);
      },
      onCompleted: (task): void => {
        onTaskCompleted(deps, this.chats, task);
      },
      hasOpenQuestion,
    });
  }
}
