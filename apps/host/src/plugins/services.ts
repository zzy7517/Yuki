import { createHash } from "node:crypto";
import {
  executorOf,
  parseComparisonSnapshot,
  type BoardTaskDetail,
  type BoardTaskView,
  type TaskWorkspaceDiffBatchItem,
  type TaskWorkspaceDiffBatchResult,
  type WorkspaceChangeView,
  type WorkspaceDiffView,
  type WorkspaceFileView,
  type WorkspaceStatusView,
  type WorkspaceView,
} from "@yuki/client-contracts";
import { diffBatchKey } from "@yuki/reposcan/workspace-ops";
import type { Agents, AgentSnapshot } from "../agents";
import type { Conversations } from "../conversations/store";
import type { Projects } from "../projects";
import type { Sessions } from "../sessions";
import { Refusal } from "@yuki/host-core/wire";
import type {
  PluginProjectDoc,
  PluginReviewSessionResult,
  PluginReviewSessionService,
  PluginWorkspaceService,
  PluginWorkspaceSnapshot,
} from "./types";

const PROJECT_CONVENTION_DOCS = [
  "AGENTS.md",
  "docs/code-standards.md",
  "LESSONS.md",
] as const;

const MAX_DOC_CHARS = 12_000;

export interface PluginWorkspaceServiceDeps {
  pullRequestDiff?: PluginWorkspaceService["readPullRequestDiff"];
  conversations: Pick<Conversations, "get">;
  listTasks: () => BoardTaskView[];
  getTask: (taskId: string) => BoardTaskDetail | undefined;
  listWorkspaces: () => WorkspaceView[];
  status: (
    taskId: string,
    directoryId?: string,
  ) => Promise<WorkspaceStatusView>;
  diff: (
    taskId: string,
    path: string,
    directoryId?: string,
    committed?: string,
    from?: string,
  ) => Promise<WorkspaceDiffView>;
  diffBatch: (
    taskId: string,
    items: readonly TaskWorkspaceDiffBatchItem[],
    directoryId?: string,
    committed?: string,
  ) => Promise<TaskWorkspaceDiffBatchResult>;
  file: (
    taskId: string,
    path: string,
    directoryId?: string,
  ) => Promise<WorkspaceFileView>;
}

function fingerprintWorkingChanges(
  changes: readonly WorkspaceChangeView[],
): string {
  const hash = createHash("sha256");
  for (const item of changes) {
    hash.update(
      `${item.path}\0${item.from ?? ""}\0${item.change}\0${item.plus}\0${item.minus}\0${item.staged ? "1" : "0"}\0${item.unstaged === true ? "1" : "0"}\n`,
    );
  }
  return hash.digest("hex").slice(0, 10);
}

/**
 * Create a strictly read-only workspace facade for host plugins.
 * Routes all reads through `TaskWorkspace` so both local and SSH worktrees work identically
 * without exposing write operations or arbitrary filesystem paths.
 */
export function createPluginWorkspaceService(
  deps: PluginWorkspaceServiceDeps,
): PluginWorkspaceService {
  return {
    async readPullRequestDiff(taskId, url, directoryId) {
      if (deps.getTask(taskId)?.pullRequestLinks?.includes(url) !== true) {
        return { error: "unlinked" };
      }
      if (!deps.pullRequestDiff) {
        return { error: "unsupported" };
      }
      const result = await deps.pullRequestDiff(taskId, url, directoryId);
      if (deps.getTask(taskId)?.pullRequestLinks?.includes(url) !== true) {
        return { error: "unlinked" };
      }
      return result;
    },
    resolveTaskId(input): string | undefined {
      if (
        input.taskId !== undefined &&
        input.taskId !== "" &&
        input.taskId.trim() !== ""
      ) {
        return input.taskId.trim();
      }
      if (input.conversationId !== undefined && input.conversationId !== "") {
        const chat = deps.conversations.get(input.conversationId);
        if (chat?.taskId !== undefined && chat.taskId !== "") {
          return chat.taskId;
        }
        if (
          chat?.workspaceTaskId !== undefined &&
          chat.workspaceTaskId !== ""
        ) {
          return chat.workspaceTaskId;
        }
      }
      return undefined;
    },

    listTasks(): readonly BoardTaskView[] {
      return deps.listTasks();
    },

    getTask(taskId: string): BoardTaskDetail | undefined {
      return deps.getTask(taskId);
    },

    listWorkspaces(): readonly WorkspaceView[] {
      return deps.listWorkspaces();
    },

    async readSnapshot(input): Promise<PluginWorkspaceSnapshot> {
      const detail = deps.getTask(input.taskId);
      if (!detail) {
        throw new Refusal("unknown_task", `Unknown task: ${input.taskId}`);
      }
      const directoryId =
        input.directoryId ??
        detail.directoryIds?.[0] ??
        detail.projectId ??
        "default";
      const status = await deps.status(input.taskId, input.directoryId);
      const committedAvailable = status.comparison?.committed;
      if (
        input.committed !== undefined &&
        input.committed !== "" &&
        input.committed !== committedAvailable?.snapshot
      ) {
        throw new Refusal("stale_comparison", "Refresh the comparison");
      }
      const useCommitted =
        Boolean(input.committed) ||
        (status.changes.length === 0 &&
          (committedAvailable?.changes.length ?? 0) > 0);
      const effectiveCommitted = useCommitted
        ? committedAvailable?.snapshot
        : undefined;
      const changes = useCommitted
        ? (committedAvailable?.changes ?? [])
        : status.changes;

      const parsed = parseComparisonSnapshot(
        effectiveCommitted ?? committedAvailable?.snapshot,
      );
      const baseRef =
        parsed?.target ??
        status.comparison?.target ??
        detail.workspace?.base ??
        "HEAD";
      const rawHead = parsed?.head ?? status.branch ?? "HEAD";
      const headSha =
        !useCommitted && changes.length > 0
          ? `${rawHead}+wt:${fingerprintWorkingChanges(changes)}`
          : rawHead;

      const snapshot: PluginWorkspaceSnapshot = {
        taskId: detail.id,
        taskNumber: detail.number,
        taskTitle: detail.title,
        taskStatus: detail.status,
        executorAgentId: executorOf(detail),
        projectId: detail.projectId,
        directoryId,
        repoPath: status.path,
        branch: status.branch,
        baseRef,
        headSha,
        ...(effectiveCommitted === undefined
          ? {}
          : { committedSnapshot: effectiveCommitted }),
        changes,
        status,
        readDiff: (path, from) =>
          deps.diff(
            input.taskId,
            path,
            input.directoryId,
            effectiveCommitted,
            from ?? undefined,
          ),
        async readDiffs(batch) {
          const items = batch.map(({ path, from }) =>
            from === null ? { path } : { path, from },
          );
          const { results } = await deps.diffBatch(
            input.taskId,
            items,
            input.directoryId,
            effectiveCommitted,
          );
          const diffs: WorkspaceDiffView[] = [];
          for (const { path, from } of batch) {
            const entry = results[diffBatchKey(path, from)];
            if (entry && !entry.ok) {
              throw new Refusal(entry.code, entry.message);
            }
            // The checkout may cap a reply by bytes before the final file.
            diffs.push(entry?.diff ?? (await snapshot.readDiff(path, from)));
          }
          return diffs;
        },
        readProjectDocs: async (): Promise<readonly PluginProjectDoc[]> => {
          const docs: PluginProjectDoc[] = [];
          for (const docPath of PROJECT_CONVENTION_DOCS) {
            try {
              const file = await deps.file(
                input.taskId,
                docPath,
                input.directoryId,
              );
              if (file.kind === "text" && file.lines.length > 0) {
                const content = file.lines.join("\n");
                if (content.trim() !== "") {
                  docs.push({
                    path: docPath,
                    content:
                      content.length > MAX_DOC_CHARS
                        ? `${content.slice(0, MAX_DOC_CHARS)}\n…(truncated)`
                        : content,
                  });
                }
              }
            } catch {
              // Optional convention file not present or unreadable; skip cleanly.
            }
          }
          return docs;
        },
      };
      return snapshot;
    },
  };
}

export interface PluginReviewSessionServiceDeps {
  agents: Pick<Agents, "get" | "list" | "ensureHome">;
  projects: Pick<Projects, "requirePrimary">;
  sessions: Pick<Sessions, "oneshot">;
  primaryMachineId: string;
  isMachineOnline: (machineId: string) => boolean;
}

function chooseIndependentReviewer(
  candidates: readonly AgentSnapshot[],
  preferredAgentId: string | undefined,
  exclude: AgentSnapshot | undefined,
): AgentSnapshot | undefined {
  if (candidates.length === 0) {
    return undefined;
  }
  if (preferredAgentId !== undefined && preferredAgentId !== "") {
    const preferred = candidates.find((a) => a.id === preferredAgentId);
    if (preferred) {
      return preferred;
    }
  }
  if (exclude) {
    // Prefer heterogeneous runtime first, then heterogeneous model, then any different agent.
    const diffRuntime = candidates.find(
      (a) => a.id !== exclude.id && a.runtime !== exclude.runtime,
    );
    if (diffRuntime) {
      return diffRuntime;
    }
    const diffModel = candidates.find(
      (a) =>
        a.id !== exclude.id &&
        (a.model ?? a.runtime) !== (exclude.model ?? exclude.runtime),
    );
    if (diffModel) {
      return diffModel;
    }
    const diffAgent = candidates.find((a) => a.id !== exclude.id);
    if (diffAgent) {
      return diffAgent;
    }
  }
  return candidates[0];
}

/**
 * Create an isolated read-only review session runner (`sessions.oneshot` with `conversationId: null`
 * and `restricted: true`) that never pollutes the main Worker's session or conversation history.
 */
export function createPluginReviewSessionService(
  deps: PluginReviewSessionServiceDeps,
): PluginReviewSessionService {
  return {
    async runReadOnly(input): Promise<PluginReviewSessionResult> {
      input.signal?.throwIfAborted();
      const onlineAgents = deps.agents.list().filter((agent) => {
        if (agent.systemRole !== null) {
          return false;
        }
        const machineId = agent.machineId ?? deps.primaryMachineId;
        if (
          machineId !== deps.primaryMachineId &&
          !deps.isMachineOnline(machineId)
        ) {
          return false;
        }
        return true;
      });
      const excluded =
        input.excludeAgentId !== undefined && input.excludeAgentId !== ""
          ? deps.agents.get(input.excludeAgentId)
          : undefined;
      const reviewer = chooseIndependentReviewer(
        onlineAgents,
        input.preferredAgentId,
        excluded,
      );
      if (!reviewer) {
        return {
          available: false,
          reviewerLabel: "Static analyzer",
          reviewerModel: null,
          reason: "No online reviewer agent available.",
        };
      }
      const cwd = deps.projects.requirePrimary(
        deps.agents.ensureHome(reviewer.id),
      ).path;
      try {
        const answer = await deps.sessions.oneshot(reviewer, {
          cwd,
          conversationId: null,
          prompt: input.prompt,
          name: input.name,
          timeoutMs: input.timeoutMs ?? 60_000,
          ...(input.signal ? { signal: input.signal } : {}),
          restricted: true,
        });
        if (
          answer.timedOut ||
          answer.end.status !== "completed" ||
          answer.text.trim() === ""
        ) {
          return {
            available: false,
            reviewerLabel: reviewer.name,
            reviewerModel: reviewer.model ?? reviewer.runtime,
            reason: answer.timedOut
              ? "Review session timed out."
              : "Review session returned empty output.",
          };
        }
        return {
          available: true,
          reviewerLabel: reviewer.name,
          reviewerModel: reviewer.model ?? reviewer.runtime,
          text: answer.text,
        };
      } catch (error) {
        return {
          available: false,
          reviewerLabel: reviewer.name,
          reviewerModel: reviewer.model ?? reviewer.runtime,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
