import type { Page } from "../navigation/routes";

export type TaskAction =
  | { type: "current" | "transcript" | "related"; id: string }
  | { type: "back" }
  | { type: "clear" };

interface TaskLocation {
  stack: readonly string[];
  page: Page;
  tasksAvailable: boolean;
  /** Whether `page === "projects"` currently displays a project detail (which hosts TaskWorkspace). */
  projectDetailOpen?: boolean;
  /** Whether Settings is currently covering the workspace. */
  settingsOpen?: boolean;
}

interface TaskRoute {
  stack: readonly string[];
  show?: "tasks";
}

export function ownsTasks(page: Page): boolean {
  return page === "tasks" || page === "projects";
}

export function taskRoute(
  location: TaskLocation,
  action: TaskAction,
): TaskRoute {
  const {
    stack,
    page,
    tasksAvailable,
    projectDetailOpen = true,
    settingsOpen = false,
  } = location;
  if (action.type === "clear") {
    return { stack: [] };
  }
  if (action.type === "back") {
    return { stack: stack.slice(0, -1) };
  }
  const { id } = action;
  if (action.type === "related") {
    return { stack: stack.at(-1) === id ? stack : [...stack, id] };
  }
  const route: TaskRoute = { stack: [id] };
  const inWorkspace =
    page === "tasks" || (page === "projects" && projectDetailOpen);
  if (
    tasksAvailable &&
    (action.type === "transcript" || settingsOpen || !inWorkspace)
  ) {
    route.show = "tasks";
  }
  return route;
}
