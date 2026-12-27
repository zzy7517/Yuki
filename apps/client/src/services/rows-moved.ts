import type { WireState } from "@yuki/client-transport";

/**
 * A target that is a collection of its own (`tasks`, `inbox`, `conversations`): what a screen
 * lists as rows. A name with a dot in it is one thing's own detail instead.
 */
const collectionTarget = /^[^.]+$/u;

/**
 * Whether the rows a screen lists changed between two states of the host: a list gained or lost
 * a row, or the same rows are in another order.
 *
 * Only a collection's own target counts. A thing's detail is not a list that makes way (§12, a
 * timeline keeps what is being read where it is): `tasks.<id>` publishes its `activity`, which
 * grows with every event of a running task, `conversations.<id>` its messages and `sessions.<id>`
 * its own. Left in, each of those would set a layout animation going for every line that
 * arrived, and for whatever else changed its layout in the same update.
 */
export function rowsMoved(previous: WireState, next: WireState): boolean {
  const before = previous.targets ?? {};
  const after = next.targets ?? {};
  for (const name of Object.keys(after)) {
    if (!collectionTarget.test(name)) {
      continue;
    }
    const was = before[name]?.sections ?? {};
    const now = after[name]?.sections ?? {};
    for (const key of Object.keys(now)) {
      const rows = now[key];
      if (!Array.isArray(rows)) {
        continue;
      }
      const older = was[key];
      if (older === rows) {
        continue;
      }
      if (!Array.isArray(older) || older.length !== rows.length) {
        return true;
      }
      for (let index = 0; index < rows.length; index++) {
        if (rowId(older[index]) !== rowId(rows[index])) {
          return true;
        }
      }
    }
  }
  return false;
}

/** What a listed row is called, for `rowsMoved`. */
export function rowId(row: unknown): unknown {
  return (row as { id?: unknown } | null)?.id;
}

/** A patch to an unrelated target keeps the same task list reference. */
export function noteDone(
  previous: WireState,
  next: WireState,
  notify: (id: string) => void,
): void {
  const before = previous.targets?.tasks?.sections?.list;
  const after = next.targets?.tasks?.sections?.list;
  if (before === after || !Array.isArray(before) || !Array.isArray(after)) {
    return;
  }
  const done = new Set<string>();
  for (const task of before) {
    if (task?.status === "done") {
      done.add(task.id);
    }
  }
  for (const task of after) {
    if (task?.status !== "done" || task.archivedAt) {
      continue;
    }
    const id = task.id;
    if (typeof id === "string" && !done.has(id)) {
      notify(id);
    }
  }
}
