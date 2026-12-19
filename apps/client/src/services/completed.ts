import { reduceMotion, signal } from "nsh";
import { motion } from "../components/motion";

// A task that just became done: its row or card washes once, then goes quiet (#388's completion
// moment, the reference's checkmark that lands on its line before the line leaves). A reading of
// what just changed, not a state a screen keeps: the wash is over within `motion.reflow`.

const lit = signal<Record<string, boolean>>({});
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** `id` just came to be done: its row lights for a moment. */
export function completed(id: string): void {
  if (reduceMotion()) {
    return;
  }
  lit.update((ids) => ({ ...ids, [id]: true }));
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      lit.update(({ [id]: _, ...rest }) => rest);
    }, motion.reflow),
  );
}

/** Whether it is in that moment now. */
export function justCompleted(id: string): boolean {
  return lit()[id] === true;
}
