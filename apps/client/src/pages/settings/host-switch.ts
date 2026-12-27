import { cleanup, context, effect, type Signal, untracked } from "nsh";

// Host tabs can sit outside the panel doing the work.
// Each mounted writer releases its own hold, including on forced removal.
export const HostSwitchLocks = context<Signal<number> | undefined>(undefined);

export function holdHostWhile(busy: () => boolean): void {
  const locks = HostSwitchLocks();
  if (!locks) {
    return;
  }
  effect(() => {
    if (!busy()) {
      return;
    }
    untracked(() => {
      locks.update((count) => count + 1);
    });
    cleanup(() => {
      untracked(() => {
        locks.update((count) => count - 1);
      });
    });
  });
}
