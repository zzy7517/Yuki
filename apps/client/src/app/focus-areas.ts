import { cleanup, context, signal } from "nsh";

/**
 * The areas of the shell the keyboard moves between with F6 (DESIGN §12): the sidebar's list,
 * the timeline, the composer and the panel. Each area on screen registers itself with a way to
 * focus it and whether it holds the focus now; F6 goes round them in `areaOrder`, Shift+F6 the
 * other way, and an area that is not on screen (not registered) is skipped.
 */
interface FocusArea {
  id: string;
  focus: () => void;
  /** Whether the focus is in it now, or in something inside it. */
  focused: () => boolean;
}

/** The order F6 goes round in. */
const areaOrder = ["sidebar", "timeline", "composer", "panel"] as const;

export function createFocusAreas() {
  const areas = signal<FocusArea[]>([]);
  const register = (area: FocusArea) => {
    areas.set([...areas().filter((one) => one.id !== area.id), area]);
    return (): void => {
      areas.set(areas().filter((one) => one !== area));
    };
  };
  const next = (backward = false): void => {
    const list = areaOrder
      .map((id) => areas().find((area) => area.id === id))
      .filter((area): area is FocusArea => area !== undefined);
    if (list.length === 0) {
      return;
    }
    const current = list.findIndex((area) => area.focused());
    const at =
      current === -1
        ? backward
          ? list.length - 1
          : 0
        : (current + (backward ? -1 : 1) + list.length) % list.length;
    list[at]!.focus();
  };
  const focusComposer = (): void =>
    areas()
      .find((area) => area.id === "composer")
      ?.focus();
  return { areas, register, next, focusComposer };
}

export type FocusAreas = ReturnType<typeof createFocusAreas>;

export const FocusAreas = context<FocusAreas | undefined>(undefined);

/** Registers an area for as long as the component that calls this is drawn. */
export function useFocusArea(area: FocusArea): void {
  const areas = FocusAreas();
  if (!areas) {
    return;
  }
  cleanup(areas.register(area));
}
