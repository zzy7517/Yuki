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
  ProjectView,
  ProjectWorkspace,
  TaskWorkspace,
} from "@eta/client-contracts";

/** What a group needs said of it: its one project, or every project it works in. */
type Bindings = Pick<ConversationSummary, "projectId" | "projectIds">;

/** Every project a group works in, the first the one its members' sessions start in. */
export function projectsOf(conversation: Bindings): string[] {
  const all = conversation.projectIds;
  if (all !== undefined && all.length > 0) {
    return all;
  }
  return conversation.projectId ? [conversation.projectId] : [];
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
): string | null {
  const list = conversationProjects(conversation, projects);
  if (list.some((one) => one.kind === "agent_home")) {
    return null;
  }
  return list.map((one) => one.name).join(" · ");
}

/** What a task needs said of it: where it works, in brief. */
type TaskBindings = Pick<BoardTaskView, "projectId" | "projectIds">;

/** Every project a task works in, the first the one its runs start in. */
export function taskProjectsOf(task: TaskBindings): string[] {
  const all = task.projectIds;
  if (all !== undefined && all.length > 0) {
    return all;
  }
  return task.projectId ? [task.projectId] : [];
}

/** Whether a task works in a project, in any position. */
export function taskInProject(task: TaskBindings, projectId: string): boolean {
  return taskProjectsOf(task).includes(projectId);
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
