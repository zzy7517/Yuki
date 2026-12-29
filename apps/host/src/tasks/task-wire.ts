import type { TaskWireDeps, TaskOperationServices } from "./task-operations";
import { unknownTask, fieldsOf, USER, archivedFilterOf } from "./task-args";
import { publish, op, Refusal } from "@yuki/host-core/wire";
import { boardSettings, saveBoardSettings } from "./archiver";
import { registerUsageRead, registerAgentSwitch } from "./task-read-wire";
import { registerTaskCreation } from "./task-create-wire";
import type { TaskResults } from "@yuki/client-contracts";
import { attachmentBytes } from "../attachments";
import { viewOf as runViewOf } from "./runs";

export function registerTaskOps(
  offs: (() => void)[],
  deps: TaskWireDeps,
  services: TaskOperationServices,
): void {
  const { wire } = deps;
  const { board } = services;
  const lookupTask = board.find.bind(board);
  /** A task a call names, before anything is read or written: a refusal when there is none. */
  function knownTask(taskId: string): void {
    if (lookupTask(taskId) === undefined) {
      throw unknownTask(taskId);
    }
  }

  offs.push(
    publish(
      wire,
      "tasks",
      {
        list: () => board.list({ timing: true }),
        archived: () => board.list({ archived: "only", timing: true }),
        settings: () => boardSettings(deps.settings),
      },
      { eager: true },
    ),
  );
  registerUsageRead(offs, deps, services);
  registerTaskCreation(offs, deps, services);
  registerAgentSwitch(offs, deps, services);
  offs.push(
    op(wire, "tasks", "update", (args): TaskResults["update"] => ({
      task: board.update(
        args.string("taskId"),
        {
          ...fieldsOf(args),
          initialAttachments: args.optionalBoolean("initialAttachments"),
          ...(args.raw("expectedCancelledIds") === undefined
            ? {}
            : { expectedCancelledIds: args.strings("expectedCancelledIds") }),
        },
        USER,
      ),
    })),
  );

  /*
   * A comment's files arrive a chunk at a time, as a message's do (`attachments.ts`): the task
   * is asked for first, so a file is never uploaded for a task that is not there.
   */
  offs.push(
    op(wire, "tasks", "attach", async (args) => {
      const taskId = args.string("taskId");
      knownTask(taskId);
      return {
        attachment: await services.attachments.put(
          { kind: "task", id: taskId },
          {
            uploadId: args.string("uploadId"),
            name: args.string("name"),
            contentType: args.optionalString("contentType"),
            index: args.integer("index"),
            last: args.optionalBoolean("last"),
            data: args.string("data"),
          },
        ),
      };
    }),
  );
  offs.push(
    op(wire, "tasks", "unattach", async (args) => {
      const taskId = args.string("taskId");
      knownTask(taskId);
      return {
        removed: await services.attachments.drop(
          { kind: "task", id: taskId },
          args.string("attachmentId"),
        ),
      };
    }),
  );
  offs.push(
    op(
      wire,
      "tasks",
      "attachment",
      async (args) => {
        knownTask(args.string("taskId"));
        const file = await services.attachments.read(
          args.string("attachmentId"),
        );
        if (file === undefined) {
          throw new Refusal("not_found", "there is no such file");
        }
        return {
          contentType: file.attachment.contentType,
          data: (await attachmentBytes(file.path)).toString("base64"),
        };
      },
      { unordered: true },
    ),
  );

  offs.push(
    op(wire, "tasks", "delete", (args): TaskResults["delete"] => {
      const taskId = args.string("taskId");
      board.remove(taskId);
      // The task's sessions went with it: what is still open for one is let go, and clients
      // stop following them.
      deps.sessions.forgetTask(taskId);
      return { taskId };
    }),
    op(
      wire,
      "tasks",
      "linkPullRequest",
      (args): TaskResults["linkPullRequest"] => ({
        url: board.linkPullRequest(
          args.string("taskId"),
          args.string("url"),
          args.optionalBoolean("remove"),
        ),
      }),
    ),
  );

  offs.push(
    op(wire, "tasks", "link", (args): TaskResults["link"] => {
      const conversationId = args.nullableString("conversationId");
      if (conversationId === undefined) {
        throw new Error("tasks.link needs conversationId (or null)");
      }
      return {
        task: board.link(args.string("taskId"), conversationId, USER),
      };
    }),
  );

  offs.push(
    op(wire, "tasks", "setParent", (args): TaskResults["setParent"] => {
      const parent = args.nullableString("parent");
      if (parent === undefined) {
        throw new Error("tasks.setParent needs parent (or null)");
      }
      return { task: board.setParent(args.string("taskId"), parent, USER) };
    }),
  );

  offs.push(
    op(wire, "tasks", "list", (args): TaskResults["list"] => ({
      tasks: board.list({
        archived: archivedFilterOf(args.raw("archived")),
        timing: true,
      }),
    })),
  );

  // A task with a run that has not ended is refused unless `stopRuns` is set, which stops
  // them first.
  offs.push(
    op(wire, "tasks", "archive", (args): TaskResults["archive"] => ({
      task: board.archive(args.string("taskId"), USER, {
        stopRuns: args.optionalBoolean("stopRuns"),
      }),
    })),
  );

  // Stop a run: one that waits never starts, and one that works is told to stop.
  offs.push(
    op(
      wire,
      "tasks",
      "skipBugReview",
      async (args): Promise<TaskResults["skipBugReview"]> => ({
        task: await services.runner.skipBugReview(args.string("taskId")),
      }),
    ),
  );
  offs.push(
    op(wire, "tasks", "interrupt", (args): TaskResults["interrupt"] => ({
      task: services.runner.interrupt(
        args.string("taskId"),
        args.string("runId"),
      ),
    })),
    op(wire, "tasks", "stop", async (args): Promise<TaskResults["stop"]> => {
      const result = await services.stopTaskAndSwarm(args.string("taskId"));
      return result;
    }),
    op(
      wire,
      "tasks",
      "enableSwarm",
      async (args): Promise<TaskResults["enableSwarm"]> => ({
        task: await services.enableTaskSwarm(args.string("taskId"), USER),
      }),
    ),
  );

  // A new run, in a session that remembers nothing, on the worktree the task already has.
  offs.push(
    op(wire, "tasks", "rerun", (args, context): TaskResults["rerun"] => {
      const taskId = args.string("taskId");
      return services.dedup.runSync(
        services.dedup.key(
          args.optionalString("clientMutationId"),
          context.deviceId,
        ),
        "tasks.rerun",
        { taskId },
        () => {
          const { task, run } = services.runner.rerun(taskId);
          // A fresh session does not keep waiting on the question the previous run asked.
          services.questions.cancelPendingOf(
            task.id,
            "the task was started over",
          );
          return { task, run: runViewOf(run) };
        },
      );
    }),
  );

  offs.push(
    op(wire, "tasks", "unarchive", (args): TaskResults["unarchive"] => {
      const one = args.optionalString("taskId");
      const ids = [
        ...(one === undefined ? [] : [one]),
        ...args.strings("taskIds"),
      ];
      if (ids.length === 0) {
        throw new Error("tasks.unarchive needs taskId or taskIds");
      }
      return { tasks: board.unarchive(ids, USER) };
    }),
  );

  offs.push(
    op(
      wire,
      "tasks",
      "addDependency",
      (args): TaskResults["addDependency"] => ({
        task: board.addDependency(
          args.string("taskId"),
          args.string("dependsOn"),
          { requireDone: args.optionalBoolean("requireDone") },
          USER,
        ),
      }),
    ),
  );

  offs.push(
    op(
      wire,
      "tasks",
      "removeDependency",
      (args): TaskResults["removeDependency"] => ({
        task: board.removeDependency(
          args.string("taskId"),
          args.string("dependsOn"),
          USER,
        ),
      }),
    ),
  );

  offs.push(
    op(wire, "tasks", "setSettings", (args): TaskResults["setSettings"] => {
      const settings = saveBoardSettings(
        deps.settings,
        deps.agents,
        {
          defaultBugReviewer: args.raw("defaultBugReviewer"),
          defaultBugReviewerByHost: args.raw("defaultBugReviewerByHost"),
          archiveAfterDays: args.raw("archiveAfterDays"),
          reactToResults: args.raw("reactToResults"),
          autoAnswerAsks: args.raw("autoAnswerAsks"),
          createTasksDirectly: args.raw("createTasksDirectly"),
          draftTimeout: args.raw("draftTimeout"),
          dispatchTiers: args.raw("dispatchTiers"),
          dispatchTiersByHost: args.raw("dispatchTiersByHost"),
          dispatchPrompt: args.raw("dispatchPrompt"),
          branchPrefix: args.raw("branchPrefix"),
        },
        deps.primary.id,
      );
      if (
        args.raw("dispatchTiers") !== undefined ||
        args.raw("dispatchTiersByHost") !== undefined ||
        args.raw("dispatchPrompt") !== undefined
      ) {
        services.updateDispatch(settings);
      }
      wire.pushNow("tasks");
      // What is due under the new setting is put away now, not at the next hour: the archive
      // says so itself on the board and on each timeline.
      services.archiver.sweep();
      return { settings };
    }),
  );
}
