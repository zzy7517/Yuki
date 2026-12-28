import { compareTaskPinned, type BoardTaskView } from "@yuki/client-contracts";
import { computed } from "nsh";
import { uiText } from "../i18n";
import { follow } from "../services/host";
import { type ChatFolder } from "./project-tree";
import { foldProjects } from "./group-sort-preference";
import { createWorkList } from "./work-list";
import type { ChatCatalog } from "./chat-catalog";
import type { ChatPanelProps } from "./chat-list-props";
import type { ChatFolders } from "./chat-folders";

export interface ChatWork {
  work: ReturnType<typeof createWorkList>;
  showProjectWork: (folder: ChatFolder) => boolean;
  hasWork: (folder: ChatFolder) => boolean;
  foldable: () => ChatFolder[];
  canFold: () => boolean;
  foldLabel: () => string;
  toggleFolders: () => void;
}

export function useChatWork(
  props: ChatPanelProps,
  catalog: ChatCatalog,
  tree: ChatFolders,
): ChatWork {
  const { direct, host, single } = catalog;
  const { folders, contacts, folderOpen } = tree;
  const projectTasks = computed(() => {
    const result = new Map<string, BoardTaskView[]>();
    if (single() && props.taskLinks) {
      for (const task of host.tasks()) {
        if (
          task.projectId === undefined ||
          task.projectId === null ||
          task.projectId === "" ||
          typeof task.archivedAt === "number" ||
          task.status === "done" ||
          task.status === "cancelled" ||
          task.status === "backlog"
        ) {
          continue;
        }
        const tasks = result.get(task.projectId) ?? [];
        tasks.push(task);
        result.set(task.projectId, tasks);
      }
      for (const [id, tasks] of result) {
        result.set(id, tasks.toSorted(compareTaskPinned));
      }
    }
    return result;
  });
  const work = createWorkList(
    () =>
      props.layout === "desktop" && direct() && props.taskLinks !== undefined,
    () => props.selectedTask,
    folders,
    projectTasks,
  );
  follow(() =>
    work.available() &&
    host.hasTarget("taskChats") &&
    !host.missing("taskChats")
      ? "taskChats"
      : undefined,
  );
  const showProjectWork = (folder: ChatFolder): boolean =>
    props.layout === "desktop" &&
    direct() &&
    single() &&
    folder.project !== undefined;
  const hasWork = (folder: ChatFolder): boolean =>
    projectTasks().has(folder.id);
  const foldable = computed(() =>
    folders().filter(
      (folder) =>
        folder.chats.length > 0 ||
        contacts(folder).length > 0 ||
        hasWork(folder),
    ),
  );
  const canFold = (): boolean =>
    work.byTask()
      ? work.canFold()
      : foldable().some((folder) => folderOpen(folder.id));
  const foldLabel = (): string =>
    work.byTask()
      ? uiText(canFold() ? "sidebarFoldTasks" : "sidebarExpandTasks")
      : uiText(canFold() ? "chatFoldProjects" : "chatExpandProjects");
  const toggleFolders = (): void => {
    if (work.byTask()) {
      work.toggleAll();
      return;
    }
    foldProjects(
      foldable().map((folder) => folder.id),
      canFold(),
      direct(),
    );
  };
  return {
    work,
    showProjectWork,
    hasWork,
    foldable,
    canFold,
    foldLabel,
    toggleFolders,
  };
}
