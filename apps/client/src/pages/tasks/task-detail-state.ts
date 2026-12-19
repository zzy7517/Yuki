import type { ConversationAccess } from "../chat/conversation-policy";
import { executorOf, isActiveRunStatus } from "@eta/client-contracts";
import type {
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  TaskResults,
  TaskVerificationSection,
} from "@eta/client-contracts";
import type { Layout } from "../../components";
import { cleanup, effect, signal } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";

export type TaskDetailState = ReturnType<typeof createTaskDetailState>;

export function createTaskDetailState(props: { id: string; layout: Layout }) {
  const host = useHost();
  const target = () => `tasks.${props.id}`;
  follow(target);
  const task = () => host.section<BoardTaskDetail>(target(), "task");
  const verificationSection = () =>
    host.section<TaskVerificationSection>(target(), "verification");
  const localVerification = signal<TaskVerificationSection | undefined>(
    undefined,
  );
  const verification = () => localVerification() ?? verificationSection();
  const verifyingChecks = signal(false);

  let alive = true;
  cleanup(() => {
    alive = false;
  });

  // Sync localVerification only when the host actually pushes a new verification section object.
  let lastPushed: TaskVerificationSection | undefined;
  effect(() => {
    const pushed = verificationSection();
    if (pushed && pushed !== lastPushed) {
      lastPushed = pushed;
      localVerification.set(undefined);
    }
  });

  function refreshVerification() {
    if (!host.can("tasks.verify")) return;
    void host
      .call<TaskResults["checkVerification"]>("tasks", "checkVerification", {
        taskId: props.id,
      })
      .then(
        (res) => {
          if (alive) localVerification.set(res.verification);
        },
        () => undefined,
      );
  }

  // Re-probe workspace state only when task identity, status, run status, updatedAt, or project check version changes.
  let lastProbeKey = "";
  effect(() => {
    const current = task();
    if (!current || !host.can("tasks.verify")) return;
    const checksVer = verificationSection()?.projectChecksVersion ?? -1;
    const key = `${props.id}:${current.status}:${current.runStatus ?? ""}:${String(current.updatedAt)}:${String(checksVer)}`;
    if (key === lastProbeKey) return;
    lastProbeKey = key;
    refreshVerification();
  });

  async function runVerification(checkIds?: string[]) {
    if (verifyingChecks() || !host.can("tasks.verify")) return;
    verifyingChecks.set(true);
    try {
      const res = await host.call<TaskResults["verify"]>("tasks", "verify", {
        taskId: props.id,
        ...(checkIds ? { checkIds } : {}),
      });
      if (alive) localVerification.set(res.verification);
    } catch (problem: unknown) {
      showToast({
        title: uiText("verificationFailedToast"),
        body: problemText(problem, host.names),
        tone: "red",
      });
    } finally {
      if (alive) verifyingChecks.set(false);
    }
  }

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
    verification,
    verifyingChecks,
    refreshVerification,
    runVerification,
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
