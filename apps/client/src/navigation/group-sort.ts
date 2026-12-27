import type { ConversationSummary } from "@yuki/client-contracts";

/**
 * The order the sidebar's groups are in: raft's three ways (its channels sort the same), one list
 * and one choice at a time.
 *
 * `manual` is the arrangement a person dragged into place, which `./group-sort-preference` keeps;
 * `recent` is the last group to say anything first; `az` is by name. The rules live here, apart
 * from the storage, so they can be read and tested without a device.
 */
export type GroupSortMode = "manual" | "recent" | "az";

/** The ways, in the order the menu offers them. */
export const groupSortModes: readonly GroupSortMode[] = [
  "manual",
  "recent",
  "az",
];

/**
 * Whether this runtime collates names rather than comparing their code points. A browser does;
 * the headless test engine does not, and there "Zebra" would come before "apple" and "Room 10"
 * before "Room 9". A probe settles it once, so both read as a person reads them.
 */
const collates = probeCollation();

function probeCollation(): boolean {
  try {
    return (
      "apple".localeCompare("Zebra", undefined, { sensitivity: "base" }) < 0
    );
  } catch {
    return false;
  }
}

/** A name with case and letter width taken out: what collation would not count either. */
function folded(value: string): string {
  const even =
    typeof value.normalize === "function" ? value.normalize("NFKC") : value;
  return even.toLowerCase();
}

/** Two folded names, a run of digits as its number: "Room 9" before "Room 10". */
function compareFolded(a: string, b: string): number {
  const left = a.match(/\d+|\D+/gu) ?? [];
  const right = b.match(/\d+|\D+/gu) ?? [];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const one = left[index];
    const other = right[index];
    if (one === other) {
      continue;
    }
    if (/^\d+$/u.test(one) && /^\d+$/u.test(other)) {
      const difference = Number(one) - Number(other);
      if (difference !== 0) {
        return difference;
      }
    }
    return one < other ? -1 : 1;
  }
  return left.length - right.length;
}

/** Names compare as a person reads them: case and letter width do not count, digits do. */
export function compareGroupNames(a: string, b: string): number {
  if (collates) {
    return a.localeCompare(b, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  }
  return compareFolded(folded(a), folded(b)) || a.localeCompare(b);
}

/** When a group last said anything: its newest message, else when it was last changed. */
export function activityOf(group: ConversationSummary): number {
  return Math.max(group.lastMessageAt ?? 0, group.updatedAt);
}

/**
 * The groups in the order `mode` says. `order` is the arrangement manual mode keeps, its ids first
 * first; a group it does not name (made since, or of a project this device has not seen) comes
 * after the ones it does, newest first, so the arrangement stays and nothing new is lost in it.
 */
export function arrangeGroups(
  groups: readonly ConversationSummary[],
  mode: GroupSortMode,
  order: readonly string[],
  recentAt: (group: ConversationSummary) => number = activityOf,
): ConversationSummary[] {
  const recent = (a: ConversationSummary, b: ConversationSummary): number =>
    recentAt(b) - recentAt(a) ||
    compareGroupNames(a.name, b.name) ||
    a.id.localeCompare(b.id);
  if (mode === "recent") {
    return groups.toSorted(recent);
  }
  if (mode === "az") {
    return groups.toSorted(
      (a, b) => compareGroupNames(a.name, b.name) || a.id.localeCompare(b.id),
    );
  }
  const placed = new Map(order.map((id, index) => [id, index]));
  const kept = groups.filter((group) => placed.has(group.id));
  const rest = groups.filter((group) => !placed.has(group.id));
  return [
    ...kept.toSorted(
      (a, b) => (placed.get(a.id) ?? 0) - (placed.get(b.id) ?? 0),
    ),
    ...rest.toSorted(recent),
  ];
}

/**
 * `ids` with `id` standing at `to`, 0 first: the id leaves where it was and the rows around it
 * close up, so `to` counts the places of the rows that stay. They are the rows of `among` when it
 * is given, as a drop counts only the rows the list shows: the other ids keep their places, and
 * `id` goes just before the `to`-th of them, or last.
 */
export function moveGroupTo(
  ids: readonly string[],
  id: string,
  to: number,
  among: readonly string[] = ids,
): string[] {
  const without = ids.filter((each) => each !== id);
  const counted = new Set(among);
  const staying = without.filter((each) => counted.has(each));
  const next = staying.at(Math.max(0, Math.min(to, staying.length)));
  const at = next === undefined ? without.length : without.indexOf(next);
  return [...without.slice(0, at), id, ...without.slice(at)];
}

/**
 * The arrangement to keep after `id`, one of `listed` (the list as it was drawn), was dropped at
 * `to`. An id the list does not show now (an archived group, one whose machine is away) keeps the
 * place it had, so it is still there when it comes back; a listed id the arrangement does not name
 * yet (a group made since) is kept where the list shows it.
 */
export function arrangeAfterDrop(
  order: readonly string[],
  listed: readonly string[],
  id: string,
  to: number,
): string[] {
  const named = new Set(order);
  return moveGroupTo(
    [...order, ...listed.filter((each) => !named.has(each))],
    id,
    to,
    listed,
  );
}

/** A row as the drop reads it: the row's id, and its box down the list. */
export interface DrawnRow {
  id: string;
  top: number;
  height: number;
}

/**
 * Where a row dropped at `y` stands: how many of the rows that stay have their middle above it,
 * which is the place it takes among them. 0 is above them all, the count is below them all.
 */
export function dropIndexAt(
  rows: readonly DrawnRow[],
  dragged: string,
  y: number,
): number {
  return rows.filter(
    (row) => row.id !== dragged && y > row.top + row.height / 2,
  ).length;
}
