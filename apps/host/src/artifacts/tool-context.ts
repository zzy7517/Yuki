/** Agent visibility, iteration permissions and the workspace bound to the current turn. */
import type { ArtifactDetail, ArtifactSummary } from "@yuki/client-contracts";
import type {
  ConversationRecord,
  Conversations,
  Timeline,
} from "../conversations/store";
import type { MachineOf } from "../machine-work";
import type { ProjectRecord } from "../projects";
import type { TaskBoard } from "../tasks/board";
import { resolveCodeProject, type DiscoveryProjects } from "../tasks/discovery";
import type { TaskRunner } from "../tasks/runner";
import type { TaskRecord } from "../tasks/store";
import type { ArtifactAccessFilter, Artifacts } from "./index";

export type ArtifactToolRole = "worker" | "reviewer" | "chat" | "global_leader";

export interface ArtifactToolContext {
  role: ArtifactToolRole;
  agentId: string;
  /** Task id when running inside a task Worker or Reviewer session. */
  taskId?: string | undefined;
  /** Resolve the active conversation id (dynamic for shared project contexts). */
  conversationId: () => string | null;
  /** Resolve the bound project for the current turn, if any. */
  project: () => ProjectRecord | undefined;
  /** Active reply message id being written right now, for attaching `message.data.artifacts`. */
  replyMessageId: () => string | undefined;
  /** Active task run id (Workers only). */
  runId?: (() => string | undefined) | undefined;
  /** Verify the current Worker run is still allowed to mutate state. */
  requireGoing?: (() => void) | undefined;
  /** Resolve the current workspace root and machine id for `source_path` ingestion. */
  workspace: () => Promise<{ root: string; machineId: string } | undefined>;
  /** Machine id where this agent executes (for materializing binary/image reads). */
  agentMachineId: () => string;
}

export interface ArtifactToolsDeps {
  artifacts: Artifacts;
  primaryId: string;
  machineOf: MachineOf;
  board: Pick<TaskBoard, "find"> & {
    recordArtifact?: TaskBoard["recordArtifact"] | undefined;
  };
  runner?: Pick<TaskRunner, "workingRunOf"> | undefined;
  projects: Pick<DiscoveryProjects, "get" | "list">;
  conversations: Pick<Conversations, "get"> & {
    taskChatId?: Conversations["taskChatId"] | undefined;
  };
  timeline: Pick<Timeline, "get" | "setData" | "hasArtifactCitation">;
  agentOf: (agentId: string) => { name: string } | undefined;
  machineName?: ((machineId: string | null | undefined) => string) | undefined;
  /** Push binary/image artifact bytes to an SSH machine's `~/.yuki-remote/artifacts-cache/`. */
  pushToRemoteCache?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
  /** Notify wire subscribers when a reply row receives `data.artifacts`. */
  conversationChanged?: ((conversationId: string) => void) | undefined;
}

function isActiveCodeProject(
  project: ProjectRecord | undefined,
): project is ProjectRecord & { kind: "project"; archived: false } {
  return (
    project !== undefined && project.kind === "project" && !project.archived
  );
}

function isExplicitlyCitedInConversation(
  timeline: Pick<Timeline, "hasArtifactCitation">,
  conversationId: string | null | undefined,
  artifactId: string,
): boolean {
  if (
    conversationId === undefined ||
    conversationId === null ||
    conversationId === ""
  ) {
    return false;
  }
  return timeline.hasArtifactCitation(conversationId, artifactId);
}

function isExplicitlyCitedInTask(
  deps: Pick<ArtifactToolsDeps, "board" | "conversations" | "timeline">,
  taskId: string,
  artifactId: string,
): boolean {
  const task = deps.board.find(taskId);
  if (task?.description.includes(artifactId) === true) {
    return true;
  }
  const chatId = deps.conversations.taskChatId?.(taskId);
  if (isExplicitlyCitedInConversation(deps.timeline, chatId, artifactId)) {
    return true;
  }
  return isExplicitlyCitedInConversation(
    deps.timeline,
    task?.originConversationId,
    artifactId,
  );
}

/**
 * Determine whether the caller can read (`forEnum === false`) or enumerate (`forEnum === true`)
 * a given artifact under §3.3 permission boundaries.
 */
export function canAccessArtifact(
  deps: ArtifactToolsDeps,
  ctx: ArtifactToolContext,
  artifact: Pick<
    ArtifactSummary,
    "id" | "projectId" | "taskId" | "conversationId"
  >,
  forEnum: boolean,
): boolean {
  const artifactProject =
    artifact.projectId === null
      ? undefined
      : deps.projects.get(artifact.projectId);

  // Archived projects are never accessible to agents.
  if (artifactProject !== undefined && artifactProject.archived) {
    return false;
  }

  if (ctx.role === "global_leader") {
    if (artifact.projectId === null) {
      const convId = ctx.conversationId();
      if (convId !== null && artifact.conversationId === convId) {
        return true;
      }
      if (forEnum) {
        return false;
      }
      return isExplicitlyCitedInConversation(
        deps.timeline,
        convId,
        artifact.id,
      );
    }
    return isActiveCodeProject(artifactProject);
  }

  if (ctx.role === "worker" || ctx.role === "reviewer") {
    const taskId = ctx.taskId;
    if (taskId !== undefined && artifact.taskId === taskId) {
      return true;
    }
    const ownProject = ctx.project();
    if (
      ownProject !== undefined &&
      artifact.projectId !== null &&
      artifact.projectId === ownProject.id &&
      !ownProject.archived
    ) {
      return true;
    }
    if (isActiveCodeProject(artifactProject)) {
      return true;
    }
    // Global free-chat artifacts (`projectId === null` or `agent_home`) are NEVER enumerated
    // by Workers/Reviewers, and are readable ONLY when explicitly cited on the task.
    if (forEnum) {
      return false;
    }
    return (
      taskId !== undefined && isExplicitlyCitedInTask(deps, taskId, artifact.id)
    );
  }

  // `chat` role (project chat or free chat agent)
  const convId = ctx.conversationId();
  if (convId !== null && artifact.conversationId === convId) {
    return true;
  }
  const boundProject = ctx.project();
  if (
    isActiveCodeProject(boundProject) &&
    artifact.projectId === boundProject.id
  ) {
    return true;
  }
  if (forEnum) {
    return false;
  }
  return isExplicitlyCitedInConversation(deps.timeline, convId, artifact.id);
}

/**
 * Verify write permission when iterating an existing `artifact_id` under §3.3.
 * Throws a clear Error when forbidden.
 */
export function checkIteratePermission(
  deps: ArtifactToolsDeps,
  ctx: ArtifactToolContext,
  existing: ArtifactDetail,
): void {
  if (ctx.role === "worker") {
    if (existing.taskId !== ctx.taskId) {
      throw new Error(
        `Permission denied: Workers can only iterate artifacts owned by their own task. Omit artifact_id to create a new artifact instead.`,
      );
    }
    return;
  }

  if (ctx.role === "reviewer") {
    if (
      existing.taskId !== ctx.taskId ||
      existing.createdBy.kind !== "agent" ||
      existing.createdBy.agentId !== ctx.agentId
    ) {
      throw new Error(
        `Permission denied: Reviewers cannot overwrite the executor's or another author's artifact. Omit artifact_id to publish a separate review report artifact.`,
      );
    }
    return;
  }

  if (ctx.role === "global_leader") {
    if (existing.taskId !== null) {
      const running = deps.runner?.workingRunOf(existing.taskId);
      if (running !== undefined) {
        throw new Error(
          `Permission denied: cannot overwrite an artifact owned by an actively running Worker task. Use comment_task to instruct the Worker to iterate it.`,
        );
      }
      throw new Error(
        `Permission denied: the global Leader cannot directly overwrite task artifacts. Use comment_task to ask the task Worker to publish a new version, or omit artifact_id to create a new artifact.`,
      );
    }
    const convId = ctx.conversationId();
    if (existing.conversationId !== convId) {
      throw new Error(
        `Permission denied: the global Leader can only iterate artifacts created in its own conversation. Omit artifact_id to create a new artifact.`,
      );
    }
    return;
  }

  // `chat` role
  const convId = ctx.conversationId();
  if (existing.conversationId === convId && existing.taskId === null) {
    return;
  }
  const boundProject = ctx.project();
  if (
    isActiveCodeProject(boundProject) &&
    existing.projectId === boundProject.id
  ) {
    if (existing.taskId !== null) {
      const running = deps.runner?.workingRunOf(existing.taskId);
      if (running !== undefined) {
        throw new Error(
          `Permission denied: cannot overwrite an artifact owned by an active task. Omit artifact_id to create a new artifact.`,
        );
      }
      const task = deps.board.find(existing.taskId);
      if (
        task !== undefined &&
        task.status !== "done" &&
        task.status !== "cancelled"
      ) {
        throw new Error(
          `Permission denied: cannot overwrite an artifact owned by an open task (#${task.number}). Use comment_task or create a new artifact.`,
        );
      }
    }
    return;
  }

  throw new Error(
    `Permission denied: you can only iterate artifacts belonging to this conversation or non-exclusive artifacts in this project.`,
  );
}

export function accessFilterFor(
  deps: ArtifactToolsDeps,
  ctx: ArtifactToolContext,
): ArtifactAccessFilter {
  const allProjects = deps.projects.list();
  const activeCodeIds = allProjects
    .filter((p) => p.kind === "project" && !p.archived)
    .map((p) => p.id);
  const archivedIds = allProjects.filter((p) => p.archived).map((p) => p.id);

  if (ctx.role === "global_leader") {
    const convId = ctx.conversationId();
    return {
      projectIds: activeCodeIds,
      ...(convId === null ? {} : { nullProjectConversationIds: [convId] }),
      excludeProjectIds: archivedIds,
    };
  }

  if (ctx.role === "worker" || ctx.role === "reviewer") {
    const projectIds = new Set(activeCodeIds);
    const ownProject = ctx.project();
    if (ownProject !== undefined && !ownProject.archived) {
      projectIds.add(ownProject.id);
    }
    return {
      projectIds: [...projectIds],
      ...(ctx.taskId === undefined ? {} : { taskIds: [ctx.taskId] }),
      excludeProjectIds: archivedIds,
    };
  }

  const convId = ctx.conversationId();
  const boundProject = ctx.project();
  const projectIds = isActiveCodeProject(boundProject) ? [boundProject.id] : [];
  return {
    projectIds,
    ...(convId === null ? {} : { conversationIds: [convId] }),
    excludeProjectIds: archivedIds,
  };
}

export function requireReadableArtifact(
  deps: ArtifactToolsDeps,
  ctx: ArtifactToolContext,
  id: string,
): ArtifactDetail {
  const artifact = deps.artifacts.get(id);
  if (!artifact) {
    throw new Error(`No such artifact: ${id}`);
  }
  if (!canAccessArtifact(deps, ctx, artifact, false)) {
    throw new Error(
      `Permission denied: artifact ${id} is outside your accessible scope.`,
    );
  }
  return artifact;
}

/** Resolve the primary directory `{ root, machineId }` of a conversation for `source_path` ingestion. */
export function conversationWorkspaceOf(
  conversation: ConversationRecord | undefined,
  projects: Pick<DiscoveryProjects, "get"> & {
    directory?: (id: string) => { path: string; machineId: string } | undefined;
  },
): { root: string; machineId: string } | undefined {
  if (conversation === undefined) {
    return undefined;
  }
  const firstDirId = conversation.directoryIds[0];
  if (firstDirId !== undefined && projects.directory !== undefined) {
    const dir = projects.directory(firstDirId);
    if (dir !== undefined) {
      return { root: dir.path, machineId: dir.machineId };
    }
  }
  const project = projects.get(conversation.projectId);
  const firstDir = project?.directories[0];
  if (firstDir !== undefined) {
    return { root: firstDir.path, machineId: firstDir.machineId };
  }
  return undefined;
}

/** Resolve the primary workspace `{ root, machineId }` of a task, falling back to its project's first directory. */
export function taskWorkspaceOf(
  task: TaskRecord | undefined,
  projects: Pick<DiscoveryProjects, "get">,
  fallbackMachineId: string,
): { root: string; machineId: string } | undefined {
  if (task === undefined) {
    return undefined;
  }
  const first = task.workspaces[0];
  const root = first?.path ?? task.worktreePath;
  const machineId = task.machineId ?? fallbackMachineId;
  if (typeof root === "string" && root !== "") {
    return { root, machineId };
  }
  const project =
    task.projectId !== null && task.projectId !== ""
      ? projects.get(task.projectId)
      : undefined;
  const fallbackDir = project?.directories[0];
  if (fallbackDir !== undefined) {
    return { root: fallbackDir.path, machineId: fallbackDir.machineId };
  }
  return undefined;
}

export interface SessionArtifactToolsDeps {
  artifacts?: Artifacts | undefined;
  primary?: { id: string } | undefined;
  machineOf?: MachineOf | undefined;
  board: ArtifactToolsDeps["board"];
  runner?: ArtifactToolsDeps["runner"];
  projects?:
    | (ArtifactToolsDeps["projects"] & {
        directory?: (
          id: string,
        ) => { path: string; machineId: string } | undefined;
      })
    | undefined;
  conversations?: ArtifactToolsDeps["conversations"] | undefined;
  timeline?: ArtifactToolsDeps["timeline"] | undefined;
  agents?:
    | { get(id: string): { machineId: string | null } | undefined }
    | undefined;
  agentOf: ArtifactToolsDeps["agentOf"];
  machineName?: ArtifactToolsDeps["machineName"];
  pushArtifactToRemote?: ArtifactToolsDeps["pushToRemoteCache"];
  conversationChanged?: ArtifactToolsDeps["conversationChanged"];
}

export type SessionArtifactToolsTarget =
  | {
      role: "worker" | "reviewer";
      agentId: string;
      taskId: string;
      replyMessageOf?:
        | ((agentId: string, conversationId: string) => string | undefined)
        | undefined;
      runId?: (() => string | undefined) | undefined;
      requireGoing?: (() => void) | undefined;
    }
  | {
      role: "chat" | "global_leader";
      agentId: string;
      conversation: () => ConversationRecord | undefined;
      project: () => ProjectRecord | undefined;
      replyMessageOf?:
        | ((agentId: string, conversationId: string) => string | undefined)
        | undefined;
    };

interface ListingScope {
  taskId?: string;
  conversationId?: string;
  projectId?: string;
}

export function listingScope(
  deps: ArtifactToolsDeps,
  ctx: ArtifactToolContext,
  scope: "current" | "task" | "project" | "all",
  task?: string,
  project?: string,
): ListingScope {
  if (scope === "all") {
    return {};
  }
  if (scope === "current") {
    if (ctx.taskId !== undefined) {
      return { taskId: ctx.taskId };
    }
    const conversationId = ctx.conversationId();
    if (conversationId !== null) {
      return { conversationId };
    }
    const current = ctx.project();
    return current?.kind === "project" ? { projectId: current.id } : {};
  }
  if (scope === "task") {
    const asked = task?.trim() ?? "";
    const id = asked === "" ? ctx.taskId : asked;
    if (id === undefined) {
      throw new Error("Specify `task` (#N or id) when scope='task'.");
    }
    const found = deps.board.find(id);
    if (found === undefined) {
      throw new Error(
        asked === ""
          ? "Specify `task` (#N or id) when scope='task'."
          : `No such task: ${asked}`,
      );
    }
    return { taskId: found.id };
  }
  const asked = project?.trim() ?? "";
  if (asked !== "") {
    const found = resolveCodeProject(
      deps.projects,
      asked,
      (id) => deps.machineName?.(id) ?? id ?? "this machine",
    );
    return { projectId: found.id };
  }
  const own = ctx.project();
  if (own?.kind !== "project") {
    throw new Error(
      "This conversation is not bound to a code project; pass `project` explicitly or use scope='current' / 'all'.",
    );
  }
  return { projectId: own.id };
}
