import { type KeyEvent, type ViewRef, effect, keymap, signal } from "nsh";

type Orientation = "horizontal" | "vertical";

interface RovingFocusOptions<T extends string = string> {
  orientation?: Orientation;
  loop?: boolean;
  /** Controlled active/focused item id; falls back to internal state when omitted. */
  activeId?: () => T | undefined;
  items: () => readonly { id: T; disabled?: boolean }[];
  onFocusChange?: (id: T) => void;
  /**
   * Whether the active item takes the focus itself. False keeps the focus where it is and only
   * reports the change, for a list driven from a field that must keep the caret (a combobox).
   */
  moveFocus?: boolean;
}

/**
 * Roving-tabindex keyboard navigation for lists, tablists, segmented controls, and menus.
 * Keeps one Tab stop on the active item while Arrow / Home / End keys move focus across enabled items.
 */
export function createRovingFocus<T extends string = string>(
  options: RovingFocusOptions<T>,
) {
  const orientation = options.orientation ?? "horizontal";
  const loop = options.loop ?? true;
  const moveFocus = options.moveFocus ?? true;
  const refs = new Map<T, ViewRef>();
  const internal = signal<T | undefined>();

  const enabledItems = (): { id: T; disabled?: boolean }[] =>
    options.items().filter((item) => item.disabled !== true);

  const activeId = (): T | undefined => {
    const controlled = options.activeId?.();
    if (controlled !== undefined) {
      return controlled;
    }
    const current = internal();
    const list = enabledItems();
    if (current !== undefined && list.some((item) => item.id === current)) {
      return current;
    }
    return list[0]?.id;
  };

  function focusId(id: T): void {
    internal.set(id);
    options.onFocusChange?.(id);
    if (moveFocus) {
      refs.get(id)?.focus();
    }
  }

  function move(delta: 1 | -1): T | undefined {
    const list = enabledItems();
    if (list.length === 0) {
      return undefined;
    }
    const current = activeId();
    const index = list.findIndex((item) => item.id === current);
    const start = index === -1 ? (delta > 0 ? -1 : list.length) : index;
    const raw = start + delta;
    const nextIndex = loop
      ? (raw + list.length) % list.length
      : Math.max(0, Math.min(list.length - 1, raw));
    const target = list.at(nextIndex)?.id;
    if (target !== undefined) {
      focusId(target);
    }
    return target;
  }

  function focusEdge(edge: "first" | "last"): T | undefined {
    const list = enabledItems();
    const target = edge === "first" ? list[0]?.id : list.at(-1)?.id;
    if (target !== undefined) {
      focusId(target);
    }
    return target;
  }

  const prevKey = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";
  const nextKey = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";
  const prevStroke = orientation === "horizontal" ? "left" : "up";
  const nextStroke = orientation === "horizontal" ? "right" : "down";

  function onKeyDown(event: KeyEvent): boolean {
    if (event.key === nextKey) {
      move(1);
      return true;
    }
    if (event.key === prevKey) {
      move(-1);
      return true;
    }
    if (event.key === "Home") {
      focusEdge("first");
      return true;
    }
    if (event.key === "End") {
      focusEdge("last");
      return true;
    }
    return false;
  }

  return {
    activeId,
    focusId,
    move,
    focusEdge,
    onKeyDown,
    captureKeys: [prevStroke, nextStroke, "home", "end"] as readonly string[],
    register(id: T, node: ViewRef | null | undefined): void {
      if (node) {
        refs.set(id, node);
      } else {
        refs.delete(id);
      }
    },
    isTabStop(id: T): boolean {
      return activeId() === id;
    },
  };
}

type RovingFocus<T extends string = string> = ReturnType<
  typeof createRovingFocus<T>
>;

/**
 * The keys of a list whose field keeps the caret (a combobox: `createRovingFocus` with
 * `moveFocus: false`). A native input keeps its own arrows, so they reach the list as app
 * shortcuts, bound for as long as `active` says the list takes them: not while it is closed, nor
 * while an input method composes in the field. A list that may show rows with none highlighted
 * says so with `highlighted`: down then takes the first and up the last.
 */
export function bindListKeys<T extends string>(
  roving: RovingFocus<T>,
  options: {
    active: () => boolean;
    highlighted?: () => T | undefined;
  },
): void {
  const highlighted = options.highlighted;
  const step = (delta: 1 | -1): T | undefined => {
    if (highlighted !== undefined && highlighted() === undefined) {
      return roving.focusEdge(delta > 0 ? "first" : "last");
    }
    return roving.move(delta);
  };
  effect(() => {
    if (!options.active()) {
      return;
    }
    return keymap.bind(
      {
        down: () => {
          step(1);
        },
        up: () => {
          step(-1);
        },
        home: () => {
          roving.focusEdge("first");
        },
        end: () => {
          roving.focusEdge("last");
        },
      },
      { when: "always" },
    );
  });
}
