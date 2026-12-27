/*
 * What a host older than several projects says, read the way the pages read it.
 *
 * A group works in one project, or in several (the first is the one its members' sessions start
 * in); a task works in the projects of its group, with a worktree of its own in each. A host that
 * predates this says only the one, and the pages take that as the whole of it: nothing here or
 * there has to write `??` of its own.
 */
import type {
  BoardTaskDetail,
  BoardTaskView,
  ConversationSummary,
  DeletedProjectView,
  ProjectView,
  ProjectWorkspace,
  TaskWorkspace,
} from "@yuki/client-contracts";

/** What a group needs said of it: its one project, or every project it works in. */
type Bindings = Pick<ConversationSummary, "projectId" | "projectIds">;

/** What a task needs said of it: where it works, in brief. */
type TaskBindings = Pick<BoardTaskView, "projectId" | "projectIds">;

/** Every project a conversation or a task works in, the first the one its sessions or runs start in. */
export function projectsOf(item: Bindings | TaskBindings): string[] {
  const all = item.projectIds;
  if (all !== undefined && all.length > 0) {
    return all;
  }
  return item.projectId !== undefined &&
    item.projectId !== null &&
    item.projectId !== ""
    ? [item.projectId]
    : [];
}

/** Whether a group works in a project, in any position. */
export function groupInProject(
  conversation: Bindings,
  projectId: string,
): boolean {
  return projectsOf(conversation).includes(projectId);
}

/** Resolved projects a conversation works in, in order. */
export function conversationProjects(
  conversation: Bindings,
  projects: readonly ProjectView[],
): ProjectView[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  return projectsOf(conversation)
    .map((id) => byId.get(id))
    .filter((one): one is ProjectView => one !== undefined);
}

/**
 * A conversation's project names joined for subtitles and headers.
 * Returns `null` when the conversation is a general chat (`agent_home`).
 */
export function conversationProjectNames(
  conversation: Bindings,
  projects: readonly ProjectView[],
  deleted: readonly DeletedProjectView[] = [],
): string | null {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const deletedById = new Map(deleted.map((project) => [project.id, project]));
  const ids = projectsOf(conversation);
  if (ids.some((id) => byId.get(id)?.kind === "agent_home")) {
    return null;
  }
  return ids
    .map((id) => byId.get(id)?.name ?? deletedById.get(id)?.name)
    .filter((name): name is string => name !== undefined)
    .join(" · ");
}

/** Whether a task works in a project, in any position. */
export function taskInProject(task: TaskBindings, projectId: string): boolean {
  return projectsOf(task).includes(projectId);
}

/** Where a task's runs work, a project at a time: `workspace` alone for an older host. */
export function workspacesOf(
  task: Pick<BoardTaskDetail, "projectId" | "workspace" | "workspaces">,
): ProjectWorkspace[] {
  const all = task.workspaces;
  if (all !== undefined && all.length > 0) {
    return all;
  }
  const one: TaskWorkspace = task.workspace;
  return task.projectId === null ? [] : [{ projectId: task.projectId, ...one }];
}
