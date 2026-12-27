import type { Layout } from "../ui";

import type { Page } from "../navigation/routes";

export type TaskAction =
  | { type: "current" | "inbox" | "transcript" | "related"; id: string }
  | { type: "back" }
  | { type: "clear" };

interface TaskLocation {
  stack: readonly string[];
  trail: string[] | null;
  page: Page;
  layout: Layout;
  collapsed: boolean;
  tasksAvailable: boolean;
  /** Whether `page === "projects"` currently displays a project detail (which hosts TaskWorkspace). */
  projectDetailOpen?: boolean;
  /** Whether Settings is currently covering the workspace. */
  settingsOpen?: boolean;
}

interface TaskRoute {
  stack: readonly string[];
  trail: string[] | null;
  show?: "pending" | "tasks";
}

export function ownsTasks(page: Page): boolean {
  return page === "tasks" || page === "projects";
}

function canShowTaskInPage(
  page: Page,
  layout: Layout,
  projectDetailOpen: boolean,
): boolean {
  if (page === "tasks") {
    return true;
  }
  if (page === "projects") {
    return projectDetailOpen;
  }
  if (page === "pending" && layout === "tablet") {
    return true;
  }
  return false;
}

// Only a related task preserves the task under it. The inbox trail follows its
// own rows, and Back uses the layout currently showing them, even after resize.
export function taskRoute(
  location: TaskLocation,
  action: TaskAction,
): TaskRoute {
  const {
    stack,
    trail,
    page,
    layout,
    collapsed,
    tasksAvailable,
    projectDetailOpen = true,
    settingsOpen = false,
  } = location;
  const current = stack.at(-1);
  if (action.type === "clear") {
    return { stack: [], trail: null };
  }
  if (action.type === "back") {
    if (
      stack.length === 1 &&
      current !== undefined &&
      current !== "" &&
      trail?.includes(current) === true &&
      ownsTasks(page) &&
      (layout !== "desktop" || collapsed)
    ) {
      return { stack: [], trail: null, show: "pending" };
    }
    return { stack: stack.slice(0, -1), trail };
  }

  const id = action.id;
  const keep = trail?.includes(id) === true ? trail : null;
  if (action.type === "related") {
    return { stack: current === id ? stack : [...stack, id], trail: keep };
  }

  const route: TaskRoute = { stack: [id], trail: keep };
  if (!tasksAvailable) {
    return route;
  }
  if (action.type === "transcript") {
    route.show = "tasks";
  } else if (action.type === "inbox") {
    route.show = layout === "tablet" ? "pending" : "tasks";
  } else if (
    settingsOpen ||
    !canShowTaskInPage(page, layout, projectDetailOpen)
  ) {
    route.show = "tasks";
  }
  return route;
}
