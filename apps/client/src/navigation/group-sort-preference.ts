import { signal, Storage } from "nsh";
import { groupSortModes } from "./group-sort";
import type { GroupSortMode } from "./group-sort";
import { readStored } from "../services/stored";

/**
 * How the sidebar's groups are put in order, and the arrangement manual mode keeps.
 *
 * Both are kept on this device and shared by every project: how a list is read is a habit of a
 * screen, not of a group. The mode starts at `recent`, which is the order the list had before it
 * could be arranged.
 */
const modeKey = "yuki.groups-sort.v1";

const orderKey = "yuki.groups-order.v1";

const mode = signal<GroupSortMode>("recent");

const order = signal<readonly string[]>([]);

let loaded = false;
let modeChosen = false;
let orderChosen = false;

function load() {
  if (loaded) return;
  loaded = true;
  void readStored(modeKey)
    .then((raw) => {
      // A choice made before storage answered is newer than what it held.
      if (modeChosen) return;
      const held = groupSortModes.find((candidate) => candidate === raw);
      if (held) mode.set(held);
    })
    .catch(() => {});
  void readStored(orderKey)
    .then((raw) => {
      if (orderChosen || !raw) return;
      order.set(idsIn(raw));
    })
    .catch(() => {});
}

/** The ids of a stored arrangement, or none when what was stored is not one. */
function idsIn(raw: string): string[] {
  try {
    const saved: unknown = JSON.parse(raw);
    if (!Array.isArray(saved)) return [];
    return saved.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function groupsSortMode(): GroupSortMode {
  load();
  return mode();
}

export function setGroupsSortMode(next: GroupSortMode): void {
  load();
  modeChosen = true;
  mode.set(next);
  void Storage.setItem(modeKey, next).catch(() => {});
}

/** The arrangement manual mode keeps, first first; empty until a row is dragged. */
export function groupsOrder(): readonly string[] {
  load();
  return order();
}

export function setGroupsOrder(ids: readonly string[]): void {
  load();
  orderChosen = true;
  order.set([...ids]);
  void Storage.setItem(orderKey, JSON.stringify(ids)).catch(() => {});
}

/** Folder order and folds are independent of the ordering of chats inside a folder. */
function projectPreference(key: string) {
  const ids = signal<readonly string[]>([]);
  const ready = signal(false);
  let requested = false;
  function read() {
    if (requested) return;
    requested = true;
    void readStored(key)
      .then((raw) => {
        if (!ready() && raw) ids.set(idsIn(raw));
      })
      .catch(() => {})
      .finally(() => ready.set(true));
  }
  return {
    get() {
      read();
      return ids();
    },
    loaded() {
      read();
      return ready();
    },
    set(next: readonly string[]) {
      ready.set(true);
      ids.set(next);
      void Storage.setItem(key, JSON.stringify(next)).catch(() => {});
    },
  };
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
) {
  const update = (
    preference: typeof foldedProjects,
    selected: readonly string[],
    add: boolean,
  ) => {
    if (!selected.length) return;
    const next = new Set(preference.get());
    for (const id of selected) {
      if (add) next.add(id);
      else next.delete(id);
    }
    if (next.size !== preference.get().length) preference.set([...next]);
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
