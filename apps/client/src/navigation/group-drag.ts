import type { PanEvent, Point, PressEvent, ViewRef } from "nsh";
import { signal } from "nsh";
import { dropIndexAt } from "./group-sort";
import type { DrawnRow } from "./group-sort";

/**
 * Dragging a group's row up or down the sidebar.
 *
 * nsh reports a pan where it starts and where it ends and nowhere between, so the rows are
 * measured on release and the drop's place is decided then, as the task board's cards are: the row
 * dims while it is held, and the list takes its new order when it is dropped.
 *
 * `ids` is the list as drawn (the drop counts the places of the rows that stay), `drop` is given
 * the id and the place it lands in.
 */
export function groupRowsDrag(
  ids: () => readonly string[],
  drop: (id: string, to: number) => void,
) {
  const rows = new Map<string, ViewRef>();
  const active = signal("");
  /**
   * The places the drop counts, measured now. A row the layout has not measured is left out: the
   * pointer is on screen, so the places it is between are the ones that were.
   */
  async function drawn(): Promise<DrawnRow[]> {
    const boxes = await Promise.all(
      ids().map(async (id) => ({
        id,
        box: await rows.get(id)?.measure(),
      })),
    );
    return boxes.flatMap(({ id, box }) =>
      box === undefined || box === null
        ? []
        : [
            {
              id,
              top: box.pagePosition.y,
              height: box.bounds.size.height,
            },
          ],
    );
  }
  const gesture = (
    id: string,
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
        active.set(id);
      },
      async onPanEnd(event: PanEvent): Promise<void> {
        const start = origin;
        origin = undefined;
        active.set("");
        if (!start || event.cancelled) {
          return;
        }
        // A press that moved a point or two is a press: it goes through as one.
        if (Math.abs(event.translation.y) < 4) {
          return;
        }
        const y = start.y + event.translation.y;
        drop(id, dropIndexAt(await drawn(), id, y));
      },
    };
  };
  return {
    active,
    gesture,
    register: (id: string, view: ViewRef | null): void => {
      if (view) {
        rows.set(id, view);
      } else {
        rows.delete(id);
      }
    },
  };
}
