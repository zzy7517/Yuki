import type { TaskWireDeps, TaskOperationServices } from "./task-operations";
import type { TaskResults, BoardTaskDetail } from "@yuki/client-contracts";
import {
  unknownTask,
  newTasksOf,
  requireValidWorkspaceArg,
  requireHostWorkspace,
  USER,
  draftEditsOf,
} from "./task-args";
import { op, Refusal } from "@yuki/host-core/wire";
import { workable } from "./status";
import { executorOf } from "./store";
import { confirmedModel, taskFromDraft } from "./creation";
import { usesDefaultReviewer } from "./worker-runtime";
import { landingStatus } from "./drafts";

export function registerTaskCreation(
  offs: (() => void)[],
  deps: TaskWireDeps,
  services: TaskOperationServices,
): void {
  const { wire } = deps;
  const { board } = services;
  offs.push(
    op(
      wire,
      "tasks",
      "create",
      async (args, context): Promise<TaskResults["create"]> => {
        const clientMutationId = args.optionalString("clientMutationId");
        const made = await services.dedup.runAsync(
          services.dedup.key(clientMutationId, context.deviceId),
          "tasks.create",
          {
            tasks: args.raw("tasks"),
            projectId: args.optionalString("projectId"),
            directoryIds: args.raw("directoryIds"),
            projectIds: args.raw("projectIds"),
            machineId: args.optionalString("machineId"),
            repoIds: args.raw("repoIds"),
            conversationId: args.optionalString("conversationId"),
            parent: args.optionalString("parent"),
            status: args.optionalString("status"),
            workspace: args.legacyString("workspace"),
          },
          async () => {
            const tasks = newTasksOf(args);
            const parent = args.optionalString("parent");
            const conversationId = args.optionalString("conversationId");
            const asked = requireValidWorkspaceArg(
              "tasks.create: workspace",
              args.legacyString("workspace"),
            );
            // A task made from a project's page belongs to the project it names; under a parent or
            // in a project chat the project is theirs. A free chat supplies only the source.
            const named = args.optionalString("projectId");
            const project =
              named === undefined ? undefined : deps.projects.require(named);
            const source =
              conversationId === undefined || conversationId === ""
                ? undefined
                : deps.conversations.get(conversationId);
            const free =
              source !== undefined &&
              deps.projects.get(source.projectId)?.kind === "agent_home";
            if (
              parent === undefined &&
              ((free && !project) ||
                project?.kind === "agent_home" ||
                project?.archived === true)
            ) {
              throw new Refusal(
                "project_required",
                "Choose an active code project on the agent's machine. The free chat stays the source.",
              );
            }
            const owns =
              project !== undefined &&
              parent === undefined &&
              (conversationId === undefined || free);
            const askedDirectories = args.strings("directoryIds");
            const legacy = args.strings("projectIds");
            const askedMachineId = args.optionalString("machineId");
            const askedRepoIds = args.strings("repoIds");
            const inferredMachineId =
              askedMachineId ?? services.machineForAgent(tasks[0]?.assignee);
            const places = board.whereTheyWork({
              parent,
              conversationId,
              projectId: owns ? named : undefined,
              directoryIds:
                askedDirectories.length > 0
                  ? askedDirectories
                  : deps.projects
                      .legacyDirectories(legacy)
                      .map((one) => one.id),
              machineId: inferredMachineId,
              ...(askedRepoIds.length > 0 ? { repoIds: askedRepoIds } : {}),
            });
            for (const task of tasks) {
              if (task.bugReview) {
                task.review = await services.resolveReview(
                  task.bugReview,
                  task.assignee,
                  task.modelOverride,
                );
              }
            }
            services.executorsOn(tasks, places.projectId, places.machineId);
            services.onThisMachine(
              deps.projects.get(places.projectId),
              places.machineId,
            );
            const workspace = await services.workspaceFor(
              places.projectId,
              places.directoryIds,
            );
            requireHostWorkspace("tasks.create: workspace", asked, workspace);
            return {
              tasks: board.make(
                {
                  tasks,
                  probed: places,
                  parent,
                  conversationId,
                  ...(owns ? { projectId: project.id } : {}),
                  directoryIds: places.directoryIds,
                  machineId: places.machineId,
                  ...(askedRepoIds.length > 0 ? { repoIds: askedRepoIds } : {}),
                  status: args.optionalString("status"),
                  workspace,
                },
                USER,
              ),
            };
          },
        );
        return made;
      },
    ),
  );

  function requireSubtaskParent(
    conversationId: string,
    expectedAgentId: string,
  ): BoardTaskDetail {
    const chat = deps.engine.conversations.require(conversationId);
    const task =
      chat.taskId === undefined ? undefined : board.detail(chat.taskId);
    const project = deps.projects.get(chat.projectId);
    if (
      !task ||
      board.isBugReviewTask(task.id) ||
      task.executionConversationId !== conversationId ||
      chat.archived ||
      (task.archivedAt !== null && task.archivedAt !== undefined) ||
      (!workable(task.status) && task.status !== "later") ||
      (Boolean(task.children?.length) && task.runsWithChildren !== true) ||
      project?.kind !== "project" ||
      project.archived ||
      task.projectId !== project.id
    ) {
      throw new Refusal("task_unavailable", "The parent task is unavailable.");
    }
    if (
      chat.stewardId !== expectedAgentId ||
      executorOf(task) !== expectedAgentId
    ) {
      throw new Refusal("leader_changed", "The executor changed.");
    }
    services.executorOn(
      expectedAgentId,
      project.id,
      task.machineId ?? undefined,
    );
    return task;
  }

  // A chat shortcut delegates work without turning the parent into a plan.
  offs.push(
    op(
      wire,
      "tasks",
      "createSubtask",
      async (args, context): Promise<TaskResults["createSubtask"]> => {
        const conversationId = args.string("conversationId");
        const expectedAgentId = args.string("expectedAgentId");
        const description = args.string("description").trim();
        const task = await services.dedup.runAsync(
          services.dedup.key(args.string("clientMutationId"), context.deviceId),
          "tasks.createSubtask",
          { conversationId, expectedAgentId, description },
          async () => {
            const requireParent = (): BoardTaskDetail =>
              requireSubtaskParent(conversationId, expectedAgentId);
            const places = board.whereTheyWork({ parent: requireParent().id });
            const workspace = await services.workspaceFor(
              places.projectId,
              places.directoryIds,
            );
            // The parent may have been closed or handed off during the directory check.
            const parent = requireParent();
            const firstLine = description.split(/[\r\n]/u, 1)[0] ?? description;
            const title = firstLine.trim().replace(/^(.{64}).+$/su, "$1…");
            const [child] = board.make(
              {
                parent: parent.id,
                probed: places,
                delegated: true,
                workspace,
                tasks: [
                  {
                    title,
                    description,
                    assignee: expectedAgentId,
                    modelOverride: parent.modelOverride,
                  },
                ],
              },
              USER,
            );
            if (!child) {
              throw new Error("The subtask was not created.");
            }
            return child;
          },
        );
        return { task };
      },
    ),
  );
  registerTaskDrafts(offs, deps, services);
}

function registerTaskDrafts(
  offs: (() => void)[],
  deps: TaskWireDeps,
  services: TaskOperationServices,
): void {
  const { wire } = deps;
  const { board } = services;
  /** Return the existing confirmation result when a draft row has already been turned into a card. */
  function confirmedDraftResult(
    conversationId: string,
    messageId: string,
  ): TaskResults["confirmDraft"] | undefined {
    const already = deps.drafts.madeBy(conversationId, messageId);
    if (already === undefined) {
      return undefined;
    }
    const made = board.detail(already.taskId);
    if (made === undefined) {
      throw unknownTask(
        already.taskId,
        `the task this draft made is gone: ${already.taskId}`,
      );
    }
    return { task: made, message: already.row };
  }

  offs.push(
    // An agent's proposal becomes a task: the call is the user pressing "Confirm", and the
    // board still makes it as the user's (`board.make`), in the proposing agent's name. A
    // second confirm of the same row returns the same task, since a second click must not make
    // a second one; a row already discarded is refused (`drafts.ts`).
    op(
      wire,
      "tasks",
      "confirmDraft",
      async (args): Promise<TaskResults["confirmDraft"]> => {
        const conversationId = args.string("conversationId");
        const messageId = args.string("messageId");
        const edits = draftEditsOf(args);
        // A click that arrived twice confirms the same row again: it returns the task the first
        // one made, rather than a second task from one proposal.
        const already = confirmedDraftResult(conversationId, messageId);
        if (already !== undefined) {
          return already;
        }
        const { row, data } = deps.drafts.require(conversationId, messageId);
        // Who does it: the user's own choice in the form, else the draft's, else the agent that
        // proposed it, which does the work itself.
        const assignee = edits.assignee ?? data.assignee ?? row.agentId ?? "";
        if (assignee === "") {
          throw new Refusal(
            "draft_no_executor",
            "this draft names no executor",
            {
              id: messageId,
            },
          );
        }
        const targetProjectId = edits.projectId ?? data.projectId;
        const checkTargetProject = (parentId: string | undefined): void => {
          if (targetProjectId !== undefined) {
            const targetProject = deps.projects.require(targetProjectId);
            if (targetProject.kind === "agent_home" || targetProject.archived) {
              throw new Refusal(
                "invalid_project",
                "Choose an active code project outside the agent home directory.",
                { id: targetProjectId },
              );
            }
          } else if (parentId === undefined) {
            const conv = deps.conversations.get(conversationId);
            const first =
              conv === undefined
                ? undefined
                : deps.projects.get(conv.projectId);
            if (first?.kind === "agent_home") {
              throw new Refusal(
                "project_required",
                "this chat is not bound to a project; choose a target project before creating a task",
                { id: messageId },
              );
            }
          }
        };
        checkTargetProject(data.parentId);
        const inferredMachineId = services.machineForAgent(assignee);
        const places = board.whereTheyWork({
          ...(data.parentId === undefined ? {} : { parent: data.parentId }),
          conversationId,
          ...(targetProjectId === undefined
            ? {}
            : { projectId: targetProjectId }),
          machineId: inferredMachineId,
        });
        const workspace = await services.workspaceFor(
          places.projectId,
          places.directoryIds,
        );
        requireHostWorkspace(
          "tasks.confirmDraft: edits.workspace",
          edits.requestedWorkspace,
          workspace,
        );
        // Re-check after awaiting directory probing so concurrent clicks never duplicate the task
        // and a project archived in the meantime cannot accept a new task.
        const spec =
          edits.bugReview === undefined ? data.bugReview : edits.bugReview;
        const review = spec
          ? await services.resolveReview(
              spec,
              assignee,
              confirmedModel(data, assignee, edits.modelOverride),
              {
                frozen: data.bugReviewDispatch,
                taskTier: data.dispatch?.tier,
                keepChoice:
                  data.bugReview !== undefined &&
                  usesDefaultReviewer(data.bugReview),
              },
            )
          : undefined;
        const raceMade = confirmedDraftResult(conversationId, messageId);
        if (raceMade !== undefined) {
          return raceMade;
        }
        const latest = deps.drafts.require(conversationId, messageId);
        checkTargetProject(latest.data.parentId);
        const [task] = board.make(
          {
            tasks: [{ ...taskFromDraft(latest.data, assignee, edits), review }],
            probed: places,
            conversationId,
            ...(latest.data.parentId === undefined
              ? {}
              : {
                  parent: latest.data.parentId,
                  delegated: latest.data.delegated,
                }),
            ...(targetProjectId === undefined
              ? {}
              : { projectId: targetProjectId }),
            status: landingStatus(latest.data, edits.status),
            workspace,
            ...(latest.row.agentId === null
              ? {}
              : { madeBy: latest.row.agentId }),
          },
          USER,
        );
        if (task === undefined) {
          throw new Refusal("draft_no_task", "the draft made no task", {
            id: messageId,
          });
        }
        const message = deps.drafts.confirmed(latest.row, task);
        wire.pushNow(`conversations.${conversationId}`);
        return { task, message };
      },
    ),
    // The user said no: the row stays on the timeline, saying it makes no task.
    op(wire, "tasks", "discardDraft", (args): TaskResults["discardDraft"] => {
      const conversationId = args.string("conversationId");
      const messageId = args.string("messageId");
      const { row } = deps.drafts.require(conversationId, messageId);
      const message = deps.drafts.discarded(row);
      wire.pushNow(`conversations.${conversationId}`);
      return { message };
    }),
  );
}
