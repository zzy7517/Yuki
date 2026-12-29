import type { Layout } from "../../ui";
import type { ConversationAccess } from "../chat/conversation-policy";
import {
  executorOf,
  isActiveRunStatus,
  isTaskSwarmSwitchable,
  type BoardTaskDetail,
  type BoardTaskStatus,
  type BoardTaskView,
  type SwarmSummaryView,
  type TaskActivityView,
  type AgentView,
} from "@yuki/client-contracts";

import { computed, effect, signal } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";
import { findSwarmForTask, hasActiveSwarmWork } from "../../services/swarms";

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

// Destructive actions follow explicit edges only, including through finished parents.
function descendants(id: string, tasks: BoardTaskView[]): BoardTaskView[] {
  const children = new Map<string, BoardTaskView[]>();
  for (const item of tasks) {
    if (
      item.parentId === undefined ||
      item.parentId === null ||
      item.parentId === ""
    ) {
      continue;
    }
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item);
    children.set(item.parentId, siblings);
  }
  const found: BoardTaskView[] = [];
  const pending = new Set([id]);
  for (const parent of pending) {
    for (const child of children.get(parent) ?? []) {
      if (pending.has(child.id)) {
        continue;
      }
      pending.add(child.id);
      found.push(child);
    }
  }
  return found;
}

export function createTaskDetailState(props: { id: string; layout: Layout }) {
  const host = useHost();
  const target = (): string => `tasks.${props.id}`;
  follow(target);
  follow(() => (host.can("swarms.get") ? "swarms" : undefined));
  const task = (): BoardTaskDetail | undefined =>
    host.section<BoardTaskDetail>(target(), "task");
  const taskSwarm = computed((): SwarmSummaryView | undefined => {
    const item = task();
    if (!host.can("swarms.get") || item?.executionMode !== "swarm") {
      return undefined;
    }
    return findSwarmForTask(
      host.list("swarms"),
      props.id,
      item.executionConversationId,
    );
  });

  // Historical databases may have replies reserved at `run_queued`; `run_started`
  // supplies their true execution start time for display compatibility.
  const runStarts = computed(() => {
    const times = host.section<Record<string, number>>(target(), "runStarts");
    if (times !== undefined) {
      return new Map(Object.entries(times));
    }
    // Older hosts send all task activity, even on compact subscriptions.
    const activity = host.section<TaskActivityView[]>(target(), "activity");
    const starts = new Map<string, number>();
    for (const event of activity ?? []) {
      if (event.kind === "run_started" && event.runId !== null) {
        starts.set(event.runId, event.createdAt);
      }
    }
    return starts;
  });
  const pendingRun = computed((): PendingTaskRun | undefined => {
    const item = task();
    if (!item) {
      return undefined;
    }
    const agentId = executorOf(item);
    if (agentId === null || agentId === "") {
      return undefined;
    }
    const open = item.runs.findLast(
      (run) => run.agentId === null && isPendingRunStatus(run.status),
    );
    if (!open || !isPendingRunStatus(open.status)) {
      return undefined;
    }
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
  const listed = (): boolean =>
    host.tasks().some((item) => item.id === props.id) ||
    host
      .list<{ id: string }>("tasks", "archived")
      .some((item) => item.id === props.id);
  // Seen on the board once: one just made, not listed yet, is not taken for deleted.
  const seen = signal(false);
  effect(() => {
    if (listed()) {
      seen.set(true);
    }
  });
  /** Deleted, here or elsewhere (the board had it and has it no more), or not on this host. */
  const gone = (): boolean =>
    (seen() && !!host.state().targets.tasks && !listed()) ||
    load.failure() === "missing";

  const archive = signal(false);
  const enableSwarmConfirm = signal(false);
  const enablingSwarm = signal(false);
  const enableSwarmError = signal("");
  const submitting = signal(false);
  const canEnableSwarm = (): boolean => {
    const item = task();
    if (
      !item ||
      !host.can("tasks.enableSwarm") ||
      !isTaskSwarmSwitchable(item)
    ) {
      return false;
    }
    const project = host.projects().find((p) => p.id === item.projectId);
    return project?.archived !== true;
  };
  async function enableSwarmNow(): Promise<void> {
    if (enablingSwarm() || host.status() !== "open" || !canEnableSwarm()) {
      return;
    }
    enablingSwarm.set(true);
    enableSwarmError.set("");
    try {
      await host.call("tasks", "enableSwarm", { taskId: props.id });
      enableSwarmConfirm.set(false);
      showToast({ title: uiText("taskSwarmEnabledToast") });
    } catch (error) {
      enableSwarmError.set(problemText(error));
    } finally {
      enablingSwarm.set(false);
    }
  }
  let lastStatusTarget: BoardTaskStatus | undefined;
  const phone = (): boolean => props.layout === "phone";
  const status = signal(false);
  /** Locks the trigger until the request settles. The displayed value comes from host.optimistic. */
  const changing = signal(false);
  /** Why the last status change failed, under the status until the menu opens again. */
  const statusError = signal("");
  const executor = (): AgentView | undefined => {
    const item = task();
    return item && host.agent(executorOf(item));
  };
  const access = (): ConversationAccess => {
    const item = task();
    if (
      item?.executionConversationId === undefined ||
      item.executionConversationId === ""
    ) {
      return { kind: "snapshot", target: target() };
    }
    return {
      kind: "task",
      writable:
        !!executor() &&
        item.bugReviewTarget === undefined &&
        (item.archivedAt === undefined ||
          item.archivedAt === null ||
          (item.archivedAt ?? 0) === 0) &&
        ((item.children?.length ?? 0) === 0 ||
          item.runsWithChildren === true) &&
        item.status !== "done" &&
        item.status !== "cancelled" &&
        item.status !== "backlog",
    };
  };
  const below = computed(() =>
    descendants(props.id, [
      ...host.tasks(),
      ...host.list<BoardTaskView>("tasks", "archived"),
    ]),
  );
  const archiveChildren = (): BoardTaskView[] =>
    below().filter((item) => item.archivedAt == null);
  const activeArchiveTargets = (): BoardTaskView[] => {
    const item = task();
    if (!item) {
      return [];
    }
    return [item, ...archiveChildren()].filter(
      (t) =>
        isActiveRunStatus(t.runStatus) ||
        (t.id === item.id && hasActiveSwarmWork(taskSwarm())),
    );
  };
  const cancellation = signal<
    { id: string; children: BoardTaskView[] } | undefined
  >();
  const dismissCancel = (): void => {
    cancellation.set(undefined);
  };
  function confirmCancel(): void {
    const pending = cancellation();
    dismissCancel();
    if (pending?.id === props.id && task()?.id === props.id && !submitting()) {
      applyStatus(
        "cancelled",
        pending.children.map((t) => t.id),
      );
    }
  }
  async function mutate(work: () => Promise<void>): Promise<void> {
    if (submitting()) {
      return;
    }
    submitting.set(true);
    await host.action(work);
    submitting.set(false);
  }
  function retryStatus(): void {
    if (lastStatusTarget) {
      change(lastStatusTarget);
    }
  }
  /**
   * Changes the status ahead of the host (#380): every place that shows the task shows the new
   * status at once, and the menu, the sheet or the dialog that asked closes. If the host refuses
   * it, the old status comes back and why is said under the status, where it was changed (not in
   * the app's error strip too).
   */
  function change(next: BoardTaskStatus): void {
    if (submitting() || changing()) {
      return;
    }
    // The current status again changes nothing: no call, as on the web.
    if (next === task()?.status) {
      status.set(false);
      return;
    }
    if (next === "cancelled") {
      const children = below().filter(
        (item) => item.status !== "done" && item.status !== "cancelled",
      );
      if (children.length) {
        status.set(false);
        cancellation.set({ id: props.id, children });
        return;
      }
      applyStatus(next, []);
      return;
    }
    applyStatus(next);
  }
  function applyStatus(
    next: BoardTaskStatus,
    expectedCancelledIds?: string[],
  ): void {
    lastStatusTarget = next;
    statusError.set("");
    changing.set(true);
    status.set(false);

    void host
      .optimistic(props.id, { status: next }, () =>
        host.call("tasks", "update", {
          taskId: props.id,
          status: next,
          ...(expectedCancelledIds ? { expectedCancelledIds } : {}),
        }),
      )
      .catch((problem: unknown) => {
        statusError.set(
          uiText("statusChangeFailed", {
            message: problemText(problem),
          }),
        );
      })
      .finally(() => {
        changing.set(false);
      });
  }
  return {
    task,
    taskSwarm,
    canEnableSwarm,
    enableSwarmConfirm,
    enablingSwarm,
    enableSwarmError,
    enableSwarmNow,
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
    archiveChildren,
    cancellation,
    dismissCancel,
    confirmCancel,
    phone,
    mutate,
    change,
  };
}
