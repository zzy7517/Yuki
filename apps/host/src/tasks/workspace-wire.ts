import { type Args, op, publish, Refusal } from "@yuki/host-core/wire";
import {
  deliveryActions,
  deliveryMergeMethods,
  type WorkspaceDeliveryTarget,
  type WorkspaceCleanupSettings,
  MERGED_DAYS,
  IDLE_DAYS,
  type TaskResults,
  type WorkspaceSections,
  type WorkspacesScanResult,
  type WorkspacesSetSettingsResult,
  type WorkspacesRunNowResult,
  type WorkspacesRemoveResult,
  type WorkspacesUnmountFinishedResult,
  type TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { isOneOf } from "@yuki/json";
import type { TasksDeps } from "./dependencies";
import type { WorkspaceServices } from "./workspace-services";
import { directoryFor, workspaceOwner } from "./workspace-owner";
import { registerTerminalOps } from "./terminal-wire";
import { registerBrowserOps } from "../pipe/browser-ops";
import {
  rowOf,
  sqlLiteral,
  sqlText,
  sqlNullableText,
  sqlNumber,
} from "@yuki/host-core/store";

/**
 * What a `workspaces.setSettings` call changes, as sent: a field left out is one left as it is.
 * Whether a day count is one of the offered ones is `cleanup.ts`'s to say, since the same check
 * guards what a site sets.
 */
const workspaceSettingsOf = (args: Args): Partial<WorkspaceCleanupSettings> => {
  const patch: Partial<WorkspaceCleanupSettings> = {};
  const finished = args.optionalBoolean("finished");
  if (finished !== undefined) {
    patch.finished = finished;
  }
  const merged = args.nullableInteger("merged");
  if (merged !== undefined) {
    if (merged !== null && !isOneOf(merged, MERGED_DAYS)) {
      throw new TypeError(
        `workspaces.setSettings: merged is one of ${MERGED_DAYS.join(", ")} or null`,
      );
    }
    patch.merged = merged;
  }
  const idle = args.nullableInteger("idle");
  if (idle !== undefined) {
    if (idle !== null && !isOneOf(idle, IDLE_DAYS)) {
      throw new TypeError(
        `workspaces.setSettings: idle is one of ${IDLE_DAYS.join(", ")} or null`,
      );
    }
    patch.idle = idle;
  }
  const keepIgnoredFiles = args.optionalBoolean("keepIgnoredFiles");
  if (keepIgnoredFiles !== undefined) {
    patch.keepIgnoredFiles = keepIgnoredFiles;
  }
  const deleteMergedBranch = args.optionalBoolean("deleteMergedBranch");
  if (deleteMergedBranch !== undefined) {
    patch.deleteMergedBranch = deleteMergedBranch;
  }
  return patch;
};

function deliveryTarget(args: Args): WorkspaceDeliveryTarget {
  const directoryId = args.optionalString("directoryId");
  return {
    taskId: args.string("taskId"),
    branch: args.string("branch"),
    ...(directoryId !== undefined ? { directoryId } : {}),
  };
}

export function registerWorkspaceOps(
  offs: (() => void)[],
  deps: Pick<
    TasksDeps,
    "wire" | "projects" | "conversations" | "conversationDrafts" | "store"
  >,
  services: WorkspaceServices,
): void {
  const { wire } = deps;
  const { board } = services;
  const panelDirectory = directoryFor(deps, board);
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "delivery",
      async (args) => {
        const view = await services.delivery.check(deliveryTarget(args));
        return view;
      },
      { unordered: true },
    ),
    op(wire, "taskWorkspace", "requestDelivery", async (args) => {
      const action = args.string("action");
      const mergeMethod = args.optionalString("mergeMethod");
      if (
        !isOneOf(action, deliveryActions) ||
        (mergeMethod !== undefined &&
          !isOneOf(mergeMethod, deliveryMergeMethods))
      ) {
        throw new Refusal(
          "bad_args",
          "Unknown delivery action or merge method",
        );
      }
      const view = await services.delivery.check(deliveryTarget(args), {
        action,
        token: args.string("token"),
        fixCi: args.optionalBoolean("fixCi") === true,
        resolveConflicts: args.optionalBoolean("resolveConflicts") === true,
        merge: args.optionalBoolean("merge") === true,
        ...(mergeMethod !== undefined ? { mergeMethod } : {}),
      });
      return view;
    }),
  );
  offs.push(
    op(
      wire,
      "tasks",
      "workspaceFor",
      async (args): Promise<TaskResults["workspaceFor"]> => {
        const parent = args.optionalString("parent");
        if (parent !== undefined && parent.trim() !== "") {
          const task = board.find(parent);
          if (
            task?.projectId !== undefined &&
            task.projectId !== null &&
            task.projectId !== "" &&
            task.workspaces.length > 0
          ) {
            return {
              mode: await services.workspaceFor(
                task.projectId,
                task.workspaces.map((one) => one.directoryId),
              ),
            };
          }
          return { mode: board.workspaceOf(parent) };
        }
        const conversationId = args.optionalString("conversationId");
        if (conversationId === undefined) {
          throw new TypeError(
            "tasks.workspaceFor needs a parent or a conversationId",
          );
        }
        const conversation = deps.conversations.get(conversationId);
        if (conversation === undefined) {
          throw new Error("this conversation is gone");
        }
        return {
          mode: await services.workspaceFor(
            conversation.projectId,
            conversation.directoryIds,
          ),
        };
      },
    ),
  );

  // The worktrees of every machine and the rules that take them away (`cleanup.ts`). Eager, so
  // a page draws the list and the settings from `hello`; what a worktree holds is asked by a
  // scan (`workspaces.scan`), which pushes the list as each machine answers.
  offs.push(
    publish(
      wire,
      "workspaces",
      {
        list: (): WorkspaceSections["list"] => services.cleanup.list(),
        settings: (): WorkspaceSections["settings"] =>
          services.cleanup.settings(),
        report: (): WorkspaceSections["report"] => services.cleanup.report(),
      },
      { eager: true },
    ),
  );

  offs.push(
    op(
      wire,
      "workspaces",
      "scan",
      (): Promise<WorkspacesScanResult> => services.cleanup.scan(),
    ),
  );

  offs.push(
    op(
      wire,
      "workspaces",
      "setSettings",
      (args): WorkspacesSetSettingsResult => {
        const settings = services.cleanup.setSettings(
          workspaceSettingsOf(args),
        );
        wire.pushNow("workspaces");
        return { settings };
      },
    ),
  );

  offs.push(
    op(
      wire,
      "workspaces",
      "runNow",
      (): Promise<WorkspacesRunNowResult> => services.cleanup.runNow(),
    ),
  );

  // The worktrees the user picked out of the list: each is read again, and judged again,
  // before it goes (`cleanup.ts`).
  offs.push(
    op(
      wire,
      "workspaces",
      "remove",
      (args): Promise<WorkspacesRemoveResult> =>
        services.cleanup.remove(args.strings("keys"), {
          ...(args.optionalBoolean("discardChanges") === true
            ? { discardChanges: true }
            : {}),
          ...(args.optionalBoolean("discardIgnoredFiles") === true
            ? { discardIgnoredFiles: true }
            : {}),
          ...(args.optionalBoolean("deleteBranches") === true
            ? { deleteBranches: true }
            : {}),
        }),
    ),
  );

  // Safely checkpoint and unmount finished tasks' LayerFS mounts without deleting snapshots.
  offs.push(
    op(
      wire,
      "workspaces",
      "unmountFinished",
      (args): Promise<WorkspacesUnmountFinishedResult> =>
        services.cleanup.unmountFinished(args.optionalString("machineId")),
    ),
  );

  // A task's workspace as its chat's panel reads it (`task-workspace.ts`): the branch and
  // the changes, one file's diff, one file's words, the files walked, and a commit.
  // Read-only lookups are unordered so slow SSH reads never stall other calls on the socket.
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "status",
      (args): Promise<TaskWorkspaceResults["status"]> =>
        services.workspacePanel.status(
          workspaceOwner(args),
          panelDirectory(args),
          args.optionalBoolean("refreshRemote"),
        ),
      { unordered: true },
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "pullRequest",
      (args): Promise<TaskWorkspaceResults["pullRequest"]> => {
        const owner = workspaceOwner(args);
        const branch = args.optionalString("branch");
        const linkedUrl = args.optionalString("linkedUrl");
        if (
          linkedUrl !== undefined &&
          (branch !== undefined ||
            typeof owner !== "string" ||
            !deps.store.get(
              "SELECT 1 FROM task_pull_request WHERE task_id = ? AND url = ?",
              owner,
              linkedUrl,
            ))
        ) {
          throw new Refusal("bad_args", "Expected a saved link for this task.");
        }
        const refresh = args.optionalBoolean("refresh");
        return services.workspacePanel.pullRequest(
          owner,
          panelDirectory(args),
          {
            ...(branch !== undefined ? { branch } : {}),
            ...(linkedUrl !== undefined ? { linkedUrl } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
          },
        );
      },
      { unordered: true },
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "pullRequestDetails",
      (args): Promise<TaskWorkspaceResults["pullRequestDetails"]> =>
        services.workspacePanel.pullRequestDetails(
          workspaceOwner(args),
          args.string("branch"),
          panelDirectory(args),
        ),
      { unordered: true },
    ),
  );

  offs.push(
    op(wire, "taskWorkspace", "setComparison", (args) =>
      services.workspacePanel.setComparison(
        workspaceOwner(args),
        panelDirectory(args),
        args.optionalString("branch"),
      ),
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "diff",
      (args): Promise<TaskWorkspaceResults["diff"]> =>
        services.workspacePanel.diff(
          workspaceOwner(args),
          args.string("path"),
          args.optionalString("from"),
          panelDirectory(args),
          args.optionalString("committed"),
        ),
      { unordered: true },
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "diffBatch",
      (args): Promise<TaskWorkspaceResults["diffBatch"]> => {
        const rawValue = args.raw("items");
        if (!Array.isArray(rawValue)) {
          throw new Refusal("bad_args", "items must be an array");
        }
        const items = rawValue.flatMap((one: unknown) => {
          if (typeof one !== "object" || one === null) {
            return [];
          }
          const record = one as Record<string, unknown>;
          if (typeof record.path !== "string") {
            return [];
          }
          return [
            {
              path: record.path,
              ...(typeof record.from === "string" ? { from: record.from } : {}),
            },
          ];
        });
        return services.workspacePanel.diffBatch(
          workspaceOwner(args),
          items,
          panelDirectory(args),
          args.optionalString("committed"),
        );
      },
      { unordered: true },
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "file",
      (args): Promise<TaskWorkspaceResults["file"]> =>
        services.workspacePanel.file(
          workspaceOwner(args),
          args.string("path"),
          panelDirectory(args),
          args.optionalBoolean("image"),
        ),
      { unordered: true },
    ),
  );

  offs.push(
    op(
      wire,
      "taskWorkspace",
      "tree",
      (args): Promise<TaskWorkspaceResults["tree"]> =>
        services.workspacePanel.tree(
          workspaceOwner(args),
          panelDirectory(args),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "taskWorkspace",
      "search",
      async (args): Promise<TaskWorkspaceResults["search"]> => {
        const mode = args.string("mode");
        if (mode !== "text" && mode !== "definition" && mode !== "references") {
          throw new Refusal("bad_args", "Unknown search mode");
        }
        const result = await services.workspacePanel.search(
          workspaceOwner(args),
          { query: args.string("query"), mode },
          panelDirectory(args),
        );
        return result;
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "taskWorkspace", "save", (args) => {
      const text = args.optionalString("text");
      if (text === undefined) {
        throw new Refusal("bad_args", "Missing text");
      }
      return services.workspacePanel.save(
        workspaceOwner(args),
        args.string("path"),
        args.string("version"),
        text,
        panelDirectory(args),
      );
    }),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "commit",
      (args): Promise<TaskWorkspaceResults["commit"]> =>
        services.workspacePanel.commit(
          args.string("taskId"),
          args.string("message"),
          panelDirectory(args),
        ),
    ),
  );

  registerTerminalOps(offs, wire, services.terminals, panelDirectory);
  // Embedded workspace browser ops (`taskWorkspace.browser*` and `browserHost.*`).
  offs.push(registerBrowserOps(wire, services.browsers));

  // Independent temporary sessions in a task's real working directory.
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "sessionCreate",
      async (args): Promise<TaskWorkspaceResults["sessionCreate"]> => ({
        session: await services.createWorkspaceSession(
          args.string("taskId"),
          panelDirectory(args),
          args.optionalString("agentId"),
          args.optionalString("name"),
          args.optionalString("resumeId"),
        ),
      }),
    ),
  );
  offs.push(
    op(wire, "taskWorkspace", "sessionDiscard", (args) => ({
      discarded: deps.conversationDrafts.discard(
        args.string("conversationId"),
        { taskId: args.string("taskId") },
      ),
    })),
  );
  // Thin compatibility shim for older clients: reads persisted task-workspace free chats
  // via `workspace_directory_id` (no longer `conversation_directory`), excluding deleted rows.
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "sessionHistory",
      (): TaskWorkspaceResults["sessionHistory"] => ({
        sessions: deps.store.readAll(
          rowOf({
            nameSource: sqlLiteral(
              "agent",
              "derived",
              "session",
              "model",
              "user",
            ),
            conversationId: sqlText,
            taskId: sqlText,
            directoryId: sqlText,
            machineId: sqlText,
            agentId: sqlNullableText,
            name: sqlText,
            createdAt: sqlNumber,
            updatedAt: sqlNumber,
          }),
          `SELECT c.id AS conversationId, c.workspace_task_id AS taskId,
                  d.id AS directoryId, d.machine_id AS machineId, c.steward_id AS agentId,
                  c.name, c.name_source AS nameSource, c.created_at AS createdAt,
                  c.updated_at AS updatedAt
             FROM conversation c
             JOIN directory d ON d.id = c.workspace_directory_id
            WHERE c.workspace_task_id IS NOT NULL AND c.archived = 0 AND c.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = c.id AND m.author = 'user')
            ORDER BY c.updated_at DESC, c.rowid DESC`,
        ),
      }),
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "sessionList",
      (args): TaskWorkspaceResults["sessionList"] => ({
        sessions: services.listWorkspaceSessions(
          args.string("taskId"),
          panelDirectory(args),
        ),
      }),
    ),
  );
}
