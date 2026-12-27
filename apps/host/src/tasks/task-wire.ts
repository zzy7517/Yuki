import { sqlText, sqlNullableText, rowOf } from "@yuki/host-core/store";
import {
  type reviewResolver,
  usesDefaultReviewer,
  bugReviewSpec,
} from "./worker-runtime";
import {
  type BoardTaskDetail,
  type TaskActor,
  type TaskArchivedFilter,
  type TaskArgs,
  type TaskDraftEdits,
  type TaskFields,
  type TaskResults,
  type TaskWorkspaceMode,
  TASK_ARCHIVED_FILTERS,
} from "@yuki/client-contracts";

import { scopedModel } from "../agents";
import { attachmentBytes, type Attachments } from "../attachments";

import { type ProjectRecord } from "../projects";
import type { MutationDedup } from "../relay/devices";
import { Args, op, publish, Refusal } from "@yuki/host-core/wire";
import { computeTaskUsage, taskTreeIds } from "./usage";
import { type TaskBoard, type FieldsInput } from "./board";
import {
  boardSettings,
  saveBoardSettings,
  type TaskArchiver,
} from "./archiver";
import {
  confirmedModel,
  taskFromDraft,
  type DependencyInput,
  type NewTaskInput,
} from "./creation";
import { landingStatus } from "./drafts";
import { workable } from "./status";
import type { TaskQuestions } from "./questions";
import { executorOf } from "./store";
import { type TaskRunStore, viewOf as runViewOf } from "./runs";
import type { TaskRunner } from "./runner";
import type { TasksDeps, WorkspaceFor } from "./dependencies";

const USER: TaskActor = { kind: "user", agentId: null };

function unknownTask(id: string, message = `no task is ${id}`): Refusal {
  return new Refusal("unknown_task", message, { id });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `archived` as a call sends it: absent is the board without the archived tasks. */
function archivedFilterOf(value: unknown): TaskArchivedFilter | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!(TASK_ARCHIVED_FILTERS as readonly unknown[]).includes(value)) {
    throw new TypeError(
      `tasks.list: archived is ${TASK_ARCHIVED_FILTERS.join(" or ")}`,
    );
  }
  return value as TaskArchivedFilter;
}

/** The fields a call may carry, as strings: the board says which are valid. */
function fieldsOf(args: Args<TaskFields>): FieldsInput {
  // Absent `attachments` leaves the description's files as they are; `[]` clears them.
  const attachments = args.raw("attachments");
  return {
    title: args.optionalString("title"),
    description: args.optionalString("description"),
    ...(attachments === undefined
      ? {}
      : { attachments: args.strings("attachments") }),
    status: args.optionalString("status"),
    pinned: args.optionalBoolean("pinned"),
  };
}

/** Validate that a deprecated `workspace` wire argument is either absent or a known mode string. */
function requireValidWorkspaceArg(
  where: string,
  asked: string | undefined,
): TaskWorkspaceMode | undefined {
  if (asked === undefined) {
    return undefined;
  }
  if (asked !== "worktree" && asked !== "local") {
    throw new TypeError(
      `${where} is not configurable, got ${JSON.stringify(asked)}`,
    );
  }
  return asked;
}

/**
 * Enforce that callers cannot override the host-determined workspace mode: Git repositories always
 * use `"worktree"` (isolated worktree / LayerFS) and non-Git directories always use `"local"`.
 * Absent is the standard path; a legacy caller sending the exact matching mode stays compatible.
 */
function requireHostWorkspace(
  where: string,
  asked: string | undefined,
  resolved: TaskWorkspaceMode,
): void {
  const mode = requireValidWorkspaceArg(where, asked);
  if (mode === undefined || mode === resolved) {
    return;
  }
  throw new TypeError(
    resolved === "worktree"
      ? `${where} cannot be "local"; Git repositories always use an isolated worktree`
      : `${where} cannot be "worktree"; non-Git directories always use local`,
  );
}

/**
 * What a call edits on its way to the board: the fields a draft's user may change, and who does the
 * work and which project it targets (`TaskDraftEdits`). Older clients may still send
 * `edits.workspace`; it is checked against the host-determined mode for the target directory.
 */
function draftEditsOf(args: Args): FieldsInput & {
  branchSlug?: string | undefined;
  assignee?: string | undefined;
  modelOverride?: string | null | undefined;
  bugReview?: TaskDraftEdits["bugReview"];
  requestedWorkspace?: TaskWorkspaceMode | undefined;
  projectId?: string | undefined;
} {
  const raw = args.raw("edits");
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isObject(raw)) {
    throw new TypeError("tasks.confirmDraft: edits must be an object");
  }
  const edits = new Args<TaskDraftEdits>({
    op: "call",
    target: "tasks",
    action: "confirmDraft",
    args: raw,
  });
  const requestedWorkspace = requireValidWorkspaceArg(
    "tasks.confirmDraft: edits.workspace",
    edits.legacyString("workspace"),
  );
  const projectId = edits.optionalString("projectId");
  return {
    ...fieldsOf(edits),
    branchSlug: edits.optionalString("branchSlug"),
    bugReview: raw.bugReview === null ? null : bugReviewSpec(raw.bugReview),
    assignee: edits.optionalString("assignee"),
    modelOverride: edits.nullableString("modelOverride"),
    ...(requestedWorkspace === undefined ? {} : { requestedWorkspace }),
    ...(projectId === undefined ? {} : { projectId }),
  };
}

/** A string of `tasks.create`: `tasks.create: <what> must be a string`. */
function stringOf(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`tasks.create: ${what} must be a string`);
  }
  return value;
}

/** `create`'s `tasks`: what each one is, as the board reads it (`NewTaskInput`). */
function newTasksOf(args: Args<TaskArgs["create"]>): NewTaskInput[] {
  const raw = args.raw("tasks");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError("tasks.create: tasks must be a list of at least one");
  }
  return raw.map((entry, i) => {
    if (!isObject(entry)) {
      throw new TypeError(`tasks.create: tasks[${i}] must be an object`);
    }
    const one = new Args<NewTaskInput>({
      op: "call",
      target: "tasks",
      action: "create",
      args: entry,
    });
    const dependsOn = entry.dependsOn ?? [];
    if (!Array.isArray(dependsOn)) {
      throw new TypeError(`tasks.create: tasks[${i}].dependsOn must be a list`);
    }
    return {
      bugReview: bugReviewSpec(entry.bugReview),
      title: one.string("title"),
      branchSlug: one.optionalString("branchSlug"),
      description: one.optionalString("description"),
      assignee: one.string("assignee"),
      modelOverride: one.optionalString("modelOverride"),
      dependsOn: dependsOn.map((edge, j): DependencyInput => {
        if (!isObject(edge) || typeof edge.task !== "string") {
          throw new TypeError(
            `tasks.create: tasks[${i}].dependsOn[${j}] needs a task`,
          );
        }
        return { task: edge.task, requireDone: edge.requireDone === true };
      }),
      after: indexesOf(entry.after, `tasks[${i}].after`),
      under: one.optionalInteger("under"),
      base:
        entry.base === undefined || entry.base === null
          ? undefined
          : stringOf(entry.base, `tasks[${i}].base`),
    };
  });
}

/** A list of batch indexes; absent is none. */
function indexesOf(value: unknown, what: string): number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    !value.every((n) => typeof n === "number" && Number.isInteger(n))
  ) {
    throw new TypeError(`tasks.create: ${what} must be a list of integers`);
  }
  return value as number[];
}

interface TaskServices {
  board: TaskBoard;
  runner: Pick<TaskRunner, "skipBugReview" | "interrupt" | "rerun">;
  runs: Pick<TaskRunStore, "openOf">;
  questions: Pick<TaskQuestions, "waiting" | "cancelPendingOf">;
  attachments: Attachments;
  dedup: MutationDedup;
  archiver: Pick<TaskArchiver, "sweep">;
  workspaceFor: WorkspaceFor;
  resolveReview: ReturnType<typeof reviewResolver>;
  machineForAgent(agentId: string | undefined): string | undefined;
  executorOn(agentId: string, projectId: string, target?: string): void;
  executorsOn(
    tasks: readonly NewTaskInput[],
    projectId: string,
    target?: string,
  ): void;
  onThisMachine(
    project: ProjectRecord | undefined,
    target?: string | null,
  ): void;
  updateDispatch(settings: ReturnType<typeof saveBoardSettings>): void;
}

export function registerTaskOps(
  offs: (() => void)[],
  deps: Pick<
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
  >,
  services: TaskServices,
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

  /** A task a call names, before anything is read or written: a refusal when there is none. */
  function knownTask(taskId: string): void {
    if (board.find(taskId) === undefined) {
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
          await deps.sessions.recoverUsage?.(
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

  offs.push(
    op(
      wire,
      "tasks",
      "create",
      async (args): Promise<TaskResults["create"]> => {
        const clientMutationId = args.optionalString("clientMutationId");
        return services.dedup.runAsync(
          clientMutationId,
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
              conversationId && deps.conversations.get(conversationId);
            const free =
              source &&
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
              directoryIds: askedDirectories.length
                ? askedDirectories
                : deps.projects.legacyDirectories(legacy).map((one) => one.id),
              machineId: inferredMachineId,
              ...(askedRepoIds.length > 0 ? { repoIds: askedRepoIds } : {}),
            });
            for (const task of tasks) {
              if (task.bugReview)
                task.review = await services.resolveReview(
                  task.bugReview,
                  task.assignee,
                  task.modelOverride,
                );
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
      async (args): Promise<TaskResults["createSubtask"]> => {
        const conversationId = args.string("conversationId");
        const expectedAgentId = args.string("expectedAgentId");
        const description = args.string("description").trim();
        const task = await services.dedup.runAsync(
          args.string("clientMutationId"),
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

  // An agent's proposal becomes a task: the call is the user pressing "Confirm", and the
  // board still makes it as the user's (`board.make`), in the proposing agent's name. A
  // second confirm of the same row returns the same task, since a second click must not make
  // a second one; a row already discarded is refused (`drafts.ts`).
  offs.push(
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
                  !!data.bugReview && usesDefaultReviewer(data.bugReview),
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
  );

  // The user said no: the row stays on the timeline, saying it makes no task.
  offs.push(
    op(wire, "tasks", "discardDraft", (args): TaskResults["discardDraft"] => {
      const conversationId = args.string("conversationId");
      const messageId = args.string("messageId");
      const { row } = deps.drafts.require(conversationId, messageId);
      const message = deps.drafts.discarded(row);
      wire.pushNow(`conversations.${conversationId}`);
      return { message };
    }),
  );

  offs.push(
    op(wire, "conversations", "switchTaskAgent", (args) => {
      const id = args.string("conversationId");
      const previous = args.string("previousAgentId");
      const next = args.string("agentId");
      const { engine, agents, projects, store } = deps;
      const chat = engine.conversations.require(id);
      const task =
        chat.taskId !== undefined && chat.taskId !== ""
          ? board.find(chat.taskId)
          : undefined;
      const project =
        task?.projectId !== undefined &&
        task?.projectId !== null &&
        task?.projectId !== ""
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
        services.runs.openOf(task.id).length ||
        engine.timeline.active(id).length ||
        services.questions.waiting(task.id) ||
        engine.queue.inputs(id, null).length
      ) {
        throw new Refusal(
          "leader_busy",
          "Finish the pending work before switching agents.",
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
        wire.pushNow("tasks");
        wire.pushNow(`tasks.${task.id}`);
        wire.pushNow(`conversations.${id}`);
      }
      return { taskId: task.id };
    }),
  );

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
  );

  // A new run, in a session that remembers nothing, on the worktree the task already has.
  offs.push(
    op(wire, "tasks", "rerun", (args): TaskResults["rerun"] => {
      const taskId = args.string("taskId");
      return services.dedup.runSync(
        args.optionalString("clientMutationId"),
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
