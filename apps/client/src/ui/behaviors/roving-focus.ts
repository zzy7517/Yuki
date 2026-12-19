import type { KeyEvent, ViewRef } from "nsh";
import { signal } from "nsh";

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
): {
  activeId: () => T | undefined;
  focusId: (id: T) => void;
  move: (delta: 1 | -1) => T | undefined;
  focusEdge: (edge: "first" | "last") => T | undefined;
  onKeyDown: (event: KeyEvent) => boolean;
  captureKeys: readonly string[];
  register(id: T, node: ViewRef | null | undefined): void;
  isTabStop(id: T): boolean;
} {
  const orientation = options.orientation ?? "horizontal";
  const loop = options.loop ?? true;
  const moveFocus = options.moveFocus ?? true;
  const refs = new Map<T, ViewRef>();
  const internal = signal<T | undefined>(undefined);

  const enabledItems = (): { id: T; disabled?: boolean }[] =>
    options.items().filter((item): boolean => !item.disabled);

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
    const target = list[nextIndex]?.id;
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
