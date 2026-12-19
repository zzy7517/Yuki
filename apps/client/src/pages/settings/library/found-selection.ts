import { effect, signal, untracked } from "nsh";

export function createFoundSelection<T extends { key: string }>(
  found: () => readonly T[],
  foundShown: () => readonly T[],
  bringMany: (rows: readonly T[]) => Promise<void>,
) {
  // Some of the found rows picked, to be brought in together.
  const picking = signal(false);
  const picked = signal(new Set<string>());
  const bringing = signal(false);
  const toggle = (key: string): void =>
    picked.update((now) => {
      const next = new Set(now);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const allShownPicked = () => {
    const shown = foundShown();
    return shown.length > 0 && shown.every((one) => picked().has(one.key));
  };
  const pickAll = (on: boolean): void => {
    const next = new Set(picked());
    for (const { key } of foundShown()) {
      if (on) next.add(key);
      else next.delete(key);
    }
    picked.set(next);
  };
  const endPicking = (): void => {
    picking.set(false);
    picked.set(new Set());
  };
  const bringPicked = async (): Promise<void> => {
    bringing.set(true);
    try {
      await bringMany(found().filter((one) => picked().has(one.key)));
    } finally {
      bringing.set(false);
      picked.set(new Set());
    }
  };
  // What is no longer found is no longer picked. With no row left to pick in (none found, or
  // the agent whose rows are shown has none), picking is over and nothing stays picked.
  effect(() => {
    const keys = new Set(found().map((one) => one.key));
    const now = picked();
    const left = [...now].filter((key) => keys.has(key));
    if (left.length !== now.size) untracked(() => picked.set(new Set(left)));
    if (picking() && foundShown().length === 0) {
      untracked(endPicking);
    }
  });

  return {
    picking,
    picked,
    bringing,
    toggle,
    pickAll,
    endPicking,
    bringPicked,
    allShownPicked,
  };
}
