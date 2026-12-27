import {
  executorOf,
  type BoardTaskStatus,
  type BoardTaskView,
} from "@yuki/client-contracts";
import { uiText } from "../i18n";

const statusKeys = {
  backlog: "backlog",
  todo: "taskToDo",
  in_progress: "taskInProgress",
  in_review: "taskInReview",
  later: "taskLater",
  done: "taskCompleted",
  blocked: "taskBlocked",
  cancelled: "taskCancelled",
} as const satisfies Record<BoardTaskStatus, Parameters<typeof uiText>[0]>;

export function statusName(status: BoardTaskStatus): string {
  return uiText(statusKeys[status]);
}

export function taskNeedsAttention(task: BoardTaskView): boolean {
  if ((task.archivedAt ?? 0) !== 0) {
    return false;
  }
  if (task.status === "in_review") {
    return (task.subtasks?.total ?? 0) === 0 || task.runsWithChildren === true;
  }
  return (
    task.status === "blocked" &&
    task.waitingOn?.some((edge) => edge.state === "cancelled") === true
  );
}

/**
 * The runtime the task's executor actually runs. Named agents and runtime-only bindings both
 * carry it on the agent record. A `runtime:` id is the library's direct runtime choice. Leader,
 * model and the executor's name are not used: they can name a different brand.
 */
export function taskExecutorRuntime(
  task: Pick<BoardTaskView, "assigneeAgentId" | "createdBy">,
  agent: (id: string) => { runtime: string } | undefined,
): string | undefined {
  const id = executorOf(task);
  if (id === null || id === "") {
    return undefined;
  }
  const known = agent(id)?.runtime;
  if (known !== undefined && known !== "") {
    return known;
  }
  if (!id.startsWith("runtime:")) {
    return undefined;
  }
  const runtime = id.slice("runtime:".length);
  return runtime === "" ? undefined : runtime;
}
