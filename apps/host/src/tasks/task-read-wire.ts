import type { TaskWireDeps, TaskOperationServices } from "./task-operations";
import { op, Refusal } from "@yuki/host-core/wire";
import type { TaskResults } from "@yuki/client-contracts";
import { unknownTask } from "./task-args";
import { taskTreeIds, computeTaskUsage } from "./usage";
import { rowOf, sqlText, sqlNullableText } from "@yuki/host-core/store";
import { executorOf } from "./store";
import { scopedModel } from "../agents";

export function registerUsageRead(
  offs: (() => void)[],
  deps: TaskWireDeps,
  services: TaskOperationServices,
): void {
  const { wire } = deps;
  const { board } = services;
  offs.push(
    op(wire, "tasks", "usage", async (args): Promise<TaskResults["usage"]> => {
      const taskId = args.string("taskId");
      const includeSubtasks = args.optionalBoolean("includeSubtasks") ?? false;
      if (board.detail(taskId) === undefined) {
        throw unknownTask(taskId);
      }
      // Explicit history requests may recover late native records. The board's
      // reactive reads remain synchronous and never initiate filesystem I/O.
      for (const id of taskTreeIds(deps.store, taskId, includeSubtasks)) {
        const sessions = deps.store.readAll(
          rowOf({ session_id: sqlText, machine_id: sqlNullableText }),
          "SELECT DISTINCT session_id,machine_id FROM task_run WHERE task_id=? AND session_id IS NOT NULL",
          id,
        );
        for (const run of sessions) {
          await deps.sessions.recoverUsage(
            run.session_id,
            null,
            run.machine_id,
          );
        }
      }
      return {
        usage: computeTaskUsage(
          deps.store,
          taskId,
          includeSubtasks,
          deps.pricing,
        ),
      };
    }),
  );
}
export function registerAgentSwitch(
  offs: (() => void)[],
  deps: TaskWireDeps,
  services: TaskOperationServices,
): void {
  const { wire } = deps;
  const { board } = services;
  const lookupTask = board.find.bind(board);
  offs.push(
    op(wire, "conversations", "switchTaskAgent", (args) => {
      const id = args.string("conversationId");
      const previous = args.string("previousAgentId");
      const next = args.string("agentId");
      const { engine, agents, projects, store } = deps;
      const chat = engine.conversations.require(id);
      const task =
        chat.taskId !== undefined && chat.taskId !== ""
          ? lookupTask(chat.taskId)
          : undefined;
      const project =
        task?.projectId !== undefined &&
        task.projectId !== null &&
        task.projectId !== ""
          ? projects.get(task.projectId)
          : undefined;
      if (
        !task ||
        !project ||
        project.kind !== "project" ||
        project.archived ||
        chat.archived ||
        (task.archivedAt !== undefined &&
          task.archivedAt !== null &&
          Boolean(task.archivedAt)) ||
        board.isPlan(task.id) ||
        project.id !== chat.projectId
      ) {
        throw new Refusal(
          "task_unavailable",
          "Choose a task with an executor.",
        );
      }
      if (executorOf(task) !== previous || chat.stewardId !== previous) {
        throw new Refusal(
          "leader_changed",
          "The executor changed. Select the agent again.",
        );
      }
      if (
        services.runs.openOf(task.id).length > 0 ||
        engine.timeline.active(id).length > 0 ||
        services.questions.waiting(task.id) ||
        engine.queue.inputs(id, null).length > 0
      ) {
        throw new Refusal(
          "leader_busy",
          "Finish the pending work before switching agents.",
        );
      }
      if (
        previous !== next &&
        (task.executionMode === "swarm" ||
          deps.swarms?.isSwarmConversation(id) === true)
      ) {
        throw new Refusal(
          "swarm_active",
          "Cannot switch executor agent while a Swarm is active on this task.",
        );
      }
      if (agents.require(next).systemRole) {
        throw new Refusal("unknown_agent", "Choose a project agent.");
      }
      const override = args.nullableString("modelOverride");
      if (previous !== next || override !== undefined) {
        const model = scopedModel(agents.require(next), override);
        services.executorOn(next, project.id, task.machineId ?? undefined);
        store.transaction(() => {
          store.run(
            "UPDATE task SET assignee_agent = ?, model_override = ?, updated_at = ? WHERE id = ?",
            next,
            model ?? null,
            deps.now?.() ?? Date.now(),
            task.id,
          );
          if (previous !== next) {
            engine.conversations.switchProjectAgent(id, next);
          }
        });
        if (previous === next && override !== undefined) {
          deps.swarms?.syncMemberModel(id, model ?? null);
        }
        wire.pushNow("tasks");
        wire.pushNow(`tasks.${task.id}`);
        wire.pushNow(`conversations.${id}`);
      }
      return { taskId: task.id };
    }),
  );
}
