import type { BoardTaskView } from "@yuki/client-contracts";
import { computed, effect, signal, untracked } from "nsh";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";
import { singleLeader } from "../services/project-chats";
import {
  expandedContacts,
  foldedTasks,
  foldProjects,
  sidebarMode,
  taskSort,
} from "./group-sort-preference";
import type { ChatFolder } from "./project-tree";
import { expandedTasks, projectLabels, taskTree } from "./task-tree";

export interface WorkSection {
  key: string;
  folder?: ChatFolder;
  tasks: BoardTaskView[];
}

function fold(ids: string[], close: boolean): void {
  if (ids.length === 0) {
    return;
  }
  foldedTasks.update((current) => {
    const next = new Set(current);
    for (const id of ids) {
      if (close) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
    return next.size === current.length ? current : [...next];
  });
}

export function createWorkList(
  desktop: () => boolean,
  selected: () => string | undefined,
  folders: () => ChatFolder[],
  byProject: () => Map<string, BoardTaskView[]>,
) {
  const host = useHost();
  const features = useFeatures();
  const available = (): boolean =>
    desktop() && singleLeader(host) && features.tasks();
  const byTask = (): boolean => available() && sidebarMode.get() === "tasks";
  const history = signal(false);
  const backlog = signal(false);
  const labels = computed(() =>
    projectLabels(host.projects().filter((p) => p.kind !== "agent_home")),
  );
  const tree = computed(() =>
    taskTree(host.tasks(), {
      selected: selected(),
      history: history(),
      backlog: backlog(),
      sort: taskSort.get(),
      excluded: new Set(
        [
          ...host.deletedProjects(),
          ...host.projects().filter((p) => p.archived),
        ].map((p) => p.id),
      ),
    }),
  );
  const folded = computed(() => new Set(foldedTasks.get()));
  const canFold = (): boolean =>
    tree().branches.some((node) => !folded().has(node.task.id));
  const layout = computed(() =>
    byTask()
      ? {
          nodes: tree().nodes,
          folded: folded(),
          labels: labels(),
          toggle: (id: string): void => {
            fold([id], !folded().has(id));
          },
        }
      : undefined,
  );
  const sections = computed<WorkSection[]>(() => {
    if (byTask()) {
      return [{ key: "tasks", tasks: expandedTasks(tree().roots, folded()) }];
    }
    const tasks = byProject();
    return folders().map((folder) => ({
      key: `project:${folder.id}`,
      folder,
      tasks: tasks.get(folder.id) ?? [],
    }));
  });

  // Only follow a navigation or view switch. Updates to an in-flight run
  // must never undo a manual collapse.
  let last = "";
  effect(() => {
    const id = selected();
    if (!available() || id === undefined || id === "") {
      last = "";
      return;
    }
    const task = host.tasks().find((item) => item.id === id);
    if (!task) {
      return;
    }
    const mode = sidebarMode.get();
    const key = mode + id;
    if (key === last || !sidebarMode.loaded()) {
      return;
    }
    if (byTask() ? !foldedTasks.loaded() : !expandedContacts.loaded()) {
      return;
    }
    last = key;
    untracked(() => {
      if (byTask()) {
        const ancestors: string[] = [];
        let parent = tree().nodes.get(id)?.parent;
        while (parent) {
          ancestors.push(parent.task.id);
          parent = parent.parent;
        }
        fold(ancestors, false);
      } else if (
        task.projectId !== undefined &&
        task.projectId !== null &&
        task.projectId !== "" &&
        !expandedContacts.get().includes(task.projectId)
      ) {
        foldProjects([task.projectId], false, true);
      }
    });
  });
  return {
    available,
    byTask,
    sections,
    layout,
    history,
    backlog,
    hasBranches: (): boolean => tree().branches.length > 0,
    canFold,
    toggleAll: (): void => {
      fold(
        tree().branches.map((node) => node.task.id),
        canFold(),
      );
    },
  };
}
