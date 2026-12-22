import type { ConversationAccess } from "../chat/conversation-policy";
import { executorOf, isActiveRunStatus } from "@yuki/client-contracts";
import type {
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  TaskActivityView,
} from "@yuki/client-contracts";
import type { Layout } from "../../components";
import { computed, effect, signal } from "nsh";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";

export type TaskDetailState = ReturnType<typeof createTaskDetailState>;

/** An open executor run waiting to start, before the host opens its reply row. */
export interface PendingTaskRun {
  taskId: string;
  runId: string;
  agentId: string;
  status: "queued" | "starting";
  createdAt: number;
}

function isPendingRunStatus(status: string): status is "queued" | "starting" {
  return status === "queued" || status === "starting";
}

export function createTaskDetailState(props: { id: string; layout: Layout }) {
  const host = useHost();
  const target = () => `tasks.${props.id}`;
  follow(target);
  const task = () => host.section<BoardTaskDetail>(target(), "task");

  // Historical databases may have replies reserved at `run_queued`; `run_started`
  // supplies their true execution start time for display compatibility.
  const activity = computed(() =>
    host.section<TaskActivityView[]>(target(), "activity"),
  );
  const runStarts = computed(() => {
    const starts = new Map<string, number>();
    for (const event of activity() ?? []) {
      if (event.kind === "run_started" && event.runId)
        starts.set(event.runId, event.createdAt);
    }
    return starts;
  });
  const pendingRun = computed((): PendingTaskRun | undefined => {
    const item = task();
    if (!item) return undefined;
    const agentId = executorOf(item);
    if (!agentId) return undefined;
    const open = item.runs.findLast(
      (run) => run.agentId === null && isPendingRunStatus(run.status),
    );
    if (!open || !isPendingRunStatus(open.status)) return undefined;
    return {
      taskId: item.id,
      runId: open.id,
      agentId,
      status: open.status,
      createdAt: open.createdAt,
    };
  });

  const load = useLoadState({
    targets: () => [target()],
    ready: () => task() !== undefined,
  });
  const listed = () =>
    host.tasks().some((item) => item.id === props.id) ||
    host
      .list<{ id: string }>("tasks", "archived")
      .some((item) => item.id === props.id);
  // Seen on the board once: one just made, not listed yet, is not taken for deleted.
  const seen = signal(false);
  effect(() => {
    if (listed()) seen.set(true);
  });
  /** Deleted, here or elsewhere (the board had it and has it no more), or not on this host. */
  const gone = () =>
    (seen() && !!host.state().targets.tasks && !listed()) ||
    load.failure() === "missing";

  const archive = signal(false);
  const submitting = signal(false);
  let lastStatusTarget: BoardTaskStatus | undefined;
  const phone = () => props.layout === "phone";
  const status = signal(false);
  /** The status a change is on its way to, until the host answers. */
  const changing = signal<BoardTaskStatus | undefined>(undefined);
  /** Why the last status change failed, under the status until the menu opens again. */
  const statusError = signal("");
  const executor = () => {
    const item = task();
    return item && host.agent(executorOf(item));
  };
  const access = (): ConversationAccess => {
    const item = task();
    if (!item?.executionConversationId)
      return { kind: "snapshot", target: target() };
    return {
      kind: "task",
      writable:
        !!executor() &&
        !item.archivedAt &&
        (!item.children?.length || !!item.runsWithChildren) &&
        item.status !== "done" &&
        item.status !== "cancelled" &&
        item.status !== "backlog",
    };
  };
  const activeArchiveTargets = () => {
    const current = task();
    if (!current) return [];
    const byId = new Map(host.tasks().map((item) => [item.id, item]));
    return [...byId.values()].filter((item) => {
      if (!isActiveRunStatus(item.runStatus)) return false;
      let next: BoardTaskView | undefined = item;
      while (next) {
        if (next.id === current.id) return true;
        next = next.parentId ? byId.get(next.parentId) : undefined;
      }
      return false;
    });
  };
  async function mutate(work: () => Promise<void>) {
    if (submitting()) return;
    submitting.set(true);
    await host.action(work);
    submitting.set(false);
  }
  function retryStatus() {
    if (lastStatusTarget) change(lastStatusTarget);
  }
  /**
   * Changes the status ahead of the host (#380): every place that shows the task shows the new
   * status at once, and the menu, the sheet or the dialog that asked closes. If the host refuses
   * it, the old status comes back and why is said under the status, where it was changed (not in
   * the app's error strip too).
   */
  function change(next: BoardTaskStatus) {
    if (submitting()) return;
    // The current status again changes nothing: no call, as on the web.
    if (next === task()?.status) {
      status.set(false);
      return;
    }
    lastStatusTarget = next;
    statusError.set("");
    changing.set(next);
    status.set(false);

    void host
      .optimistic(props.id, { status: next }, () =>
        host.call("tasks", "update", { taskId: props.id, status: next }),
      )
      .catch((problem: unknown) => {
        statusError.set(
          uiText("statusChangeFailed", {
            message: problemText(problem),
          }),
        );
      })
      .finally(() => {
        if (changing() === next) changing.set(undefined);
      });
  }
  return {
    task,
    runStarts,
    pendingRun,
    load,
    gone,
    retryStatus,
    archive,
    status,
    changing,
    statusError,
    submitting,
    executor,
    access,
    activeArchiveTargets,
    phone,
    mutate,
    change,
  };
}
