import { groupSortModes, type GroupSortMode } from "./group-sort";

import { createStoredSignal, type StoredSignal } from "../services/stored";

/**
 * How the sidebar's groups are put in order, and the arrangement manual mode keeps.
 *
 * Both are kept on this device and shared by every project: how a list is read is a habit of a
 * screen, not of a group. The mode starts at `recent`, which is the order the list had before it
 * could be arranged.
 */
const modeKey = "yuki.groups-sort.v1";

const orderKey = "yuki.groups-order.v1";

/** The ids of a stored arrangement, or none when what was stored is not one. */
function idsIn(raw: string): string[] {
  try {
    const saved: unknown = JSON.parse(raw);
    if (!Array.isArray(saved)) {
      return [];
    }
    return saved.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

const mode = createStoredSignal<GroupSortMode>({
  key: modeKey,
  initial: "recent",
  parse: (raw) => groupSortModes.find((candidate) => candidate === raw),
});

const order = createStoredSignal<readonly string[]>({
  key: orderKey,
  initial: [],
  parse: idsIn,
});

export function groupsSortMode(): GroupSortMode {
  return mode.get();
}

export function setGroupsSortMode(next: GroupSortMode): void {
  mode.set(next);
}

/** The arrangement manual mode keeps, first first; empty until a row is dragged. */
export function groupsOrder(): readonly string[] {
  return order.get();
}

export function setGroupsOrder(ids: readonly string[]): void {
  order.set([...ids]);
}

/** Folder order and folds are independent of the ordering of chats inside a folder. */
function projectPreference(key: string): StoredSignal<readonly string[]> {
  return createStoredSignal<readonly string[]>({
    key,
    initial: [],
    parse: idsIn,
  });
}

export const projectOrder = projectPreference("yuki.sidebar.project-order.v1");
export const foldedProjects = projectPreference(
  "yuki.sidebar.folded-projects.v1",
);

// Projects can list every compatible agent. Start with only the Leader visible.
export const expandedContacts = projectPreference(
  "yuki.sidebar.expanded-contacts.v1",
);

export function foldProjects(
  ids: readonly string[],
  fold: boolean,
  direct = false,
): void {
  const update = (
    preference: typeof foldedProjects,
    selected: readonly string[],
    add: boolean,
  ): void => {
    if (selected.length === 0) {
      return;
    }
    preference.update((current) => {
      const next = new Set(current);
      for (const id of selected) {
        if (add) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next.size === current.length ? current : [...next];
    });
  };
  if (!direct) {
    update(foldedProjects, ids, fold);
    return;
  }
  // In direct mode, named projects store open state in `expandedContacts` (inverted from `fold`),
  // while the unnamed `freeChats` folder (`""`) still stores folded state in `foldedProjects`.
  const projectIds = ids.filter((id) => id !== "");
  const freeChatIds = ids.filter((id) => id === "");
  update(expandedContacts, projectIds, !fold);
  update(foldedProjects, freeChatIds, fold);
}

export const sidebarMode = createStoredSignal<"classic" | "tasks">({
  key: "yuki.sidebar.mode.v1",
  initial: "classic",
  parse: (raw) => (raw === "tasks" ? "tasks" : "classic"),
});
export const foldedTasks = projectPreference("yuki.sidebar.folded-tasks.v1");
export const taskSort = createStoredSignal<"recent" | "az">({
  key: "yuki.sidebar.task-sort.v1",
  initial: "recent",
  parse: (raw) => (raw === "az" ? "az" : "recent"),
});
