import type { TaskRuntime } from "./task-runtime";
import { messageOf } from "@yuki/host-core/store";
import { DRAFT_ATTACHMENT_TTL } from "../attachments";
import { anyRuleOn } from "./cleanup-policy";

export function startMaintenance(runtime: TaskRuntime): void {
  const { offs } = runtime;
  const { wire } = runtime.deps;
  const { board } = runtime.records;
  // A parent's status is a copy of what its subtasks make: one the last process left stale is
  // made again now, before anything is shown.
  const corrected = board.reconcile();
  if (corrected.length > 0) {
    runtime.deps.warn(
      `[tasks] corrected the status of ${corrected.length} parent task(s) from their subtasks`,
    );
  }
  // What the process before left going cannot be going: it ended with it. Said before anything
  // starts.
  runtime.execution.runner.recover();
  // Done and cancelled tasks left quiet are put away, now and every hour.
  runtime.execution.archiver.start();
  // The worktrees are looked at once at startup, and every hour after, as orca does: a host with
  // every rule off keeps no timer, and one told not to (`timer: false`, a test) never looks on
  // its own. (A machine's link asks for a look too, and the runner asks it — once, after the
  // last of the link's moves.) A look that fails is a line in the log: nothing here is needed
  // to run.
  if (runtime.deps.timer !== false) {
    const observe = async (
      pending: Promise<unknown>,
      name: string,
    ): Promise<void> => {
      try {
        await pending;
      } catch (error) {
        runtime.deps.warn(
          `[workspaces] the ${name} failed: ${messageOf(error)}`,
        );
      }
    };
    void observe(runtime.workspaces.cleanup.run("startup"), "startup look");
    void observe(
      runtime.workspaces.cleanup.refreshLayerSlots(),
      "startup LayerFS slot probe",
    );
    const hourly = setInterval(
      () => {
        runtime.dedup.sweep();
        // A crashed client cannot release its in-memory draft targets.
        const cutoff =
          (runtime.deps.now?.() ?? Date.now()) - DRAFT_ATTACHMENT_TTL;
        runtime.deps.conversationDrafts.sweep(
          cutoff,
          (id) => wire.watcherCount(`conversations.${id}`) > 0,
        );
        if (!anyRuleOn(runtime.workspaces.cleanup.settings())) {
          return;
        }
        void observe(runtime.workspaces.cleanup.run("hourly"), "hourly look");
      },
      60 * 60 * 1000,
    );
    hourly.unref();
    offs.push(() => {
      clearInterval(hourly);
    });
    const taskClock = setInterval(() => {
      runtime.execution.inbox.wakeDue();
      if (runtime.deps.runs !== false) {
        void observe(runtime.workspaces.delivery.poll(), "PR delivery");
      }
    }, 30_000);
    taskClock.unref();
    offs.push(() => {
      clearInterval(taskClock);
    });
  }
}
