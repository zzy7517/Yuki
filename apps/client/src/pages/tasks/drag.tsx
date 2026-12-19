import type { PanEvent, Point, PressEvent, ViewRef } from "nsh";
import { signal } from "nsh";
import { reflow } from "../../components/motion";

/**
 * A board's columns as drop targets: which card is held up (`active`), which column the pointer
 * has carried it over (`over`), and where a release drops it.
 *
 * `over` is what the column washes for while the card is held (`workspace-board.tsx`). nsh
 * reports a pan at its start and its end only, so the column under the pointer says so itself:
 * while a card is held, a mouse move over it is the pointer arriving (`pointerOver`). A drop makes
 * the other cards move, so `reflow()` runs just before it (motion.ts, `motion.reflow`).
 */
export function taskDropZones<T extends string>(
  drop: (source: string, target: T) => void,
) {
  const targets = new Map<T, ViewRef>();
  const active = signal("");
  const over = signal("");
  /** The card that was just dropped into another column: it comes to rest there over
   * `motion.lift.down` (a card that changed columns is drawn again in its new one). */
  const landed = signal("");
  const gesture = (
    id: string,
    own?: T,
  ): {
    onPressDown(event: PressEvent): void;
    onPanStart(): void;
    onPanEnd(event: PanEvent): Promise<void>;
  } => {
    let origin: Point | undefined;
    return {
      onPressDown(event: PressEvent): void {
        origin = event.pagePosition;
      },
      onPanStart(): void {
        over.set("");
        active.set(id);
      },
      async onPanEnd(event: PanEvent): Promise<void> {
        const start = origin;
        origin = undefined;
        active.set("");
        over.set("");
        if (
          !start ||
          event.cancelled ||
          Math.hypot(event.translation.x, event.translation.y) < 5
        ) {
          return;
        }
        const x = start.x + event.translation.x;
        const y = start.y + event.translation.y;
        const measured = await Promise.all(
          [...targets].map(async ([key, view]) => ({
            key,
            box: await view.measure(),
          })),
        );
        const target = measured.find(
          ({ box }) =>
            box &&
            x >= box.pagePosition.x &&
            x < box.pagePosition.x + box.bounds.size.width &&
            y >= box.pagePosition.y &&
            y < box.pagePosition.y + box.bounds.size.height,
        );
        if (target) {
          // The card leaves one column for another: the cards that stay make way over
          // `motion.reflow` (the dropped one lands by its own, `motion.lift.down`).
          reflow();
          if (own !== undefined && target.key !== own) {
            landed.set(id);
          }
          drop(id, target.key);
        }
      },
    };
  };
  return {
    active,
    over,
    landed,
    gesture,
    /** The pointer carried the held card over this column (`over` follows it there). */
    pointerOver(key: T): void {
      if (!active() || over() === key) {
        return;
      }
      over.set(key);
    },
    /** The card landed: it stops being the one coming to rest. */
    clearLanded(id: string): void {
      if (landed() === id) {
        landed.set("");
      }
    },
    register: (key: T, view: ViewRef): Map<T, ViewRef> =>
      targets.set(key, view),
  };
}
