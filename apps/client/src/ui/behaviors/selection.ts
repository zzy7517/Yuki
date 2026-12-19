import { signal } from "nsh";

interface SelectionOptions<T extends string = string> {
  mode?: "single" | "multiple";
  /** Controlled selection value(s). */
  value?: () => readonly T[];
  defaultValue?: readonly T[];
  onChange?: (next: readonly T[]) => void;
}

/**
 * Atomic single/multi selection state behavior for Tabs, Segmented, Select, List, and Checkbox groups.
 */
export function createSelection<T extends string = string>(
  options: SelectionOptions<T> = {},
): {
  selected: () => readonly T[];
  first: () => T;
  isSelected: (id: T) => boolean;
  select: (id: T) => void;
  toggle: (id: T) => void;
  clear: () => void;
} {
  const mode = options.mode ?? "single";
  const own = signal<readonly T[]>(options.defaultValue ?? []);

  const selected = (): readonly T[] =>
    options.value ? options.value() : own();

  function commit(next: readonly T[]): void {
    if (!options.value) {
      own.set(next);
    }
    options.onChange?.(next);
  }

  function isSelected(id: T): boolean {
    return selected().includes(id);
  }

  function select(id: T): void {
    if (mode === "single") {
      if (selected().length === 1 && selected()[0] === id) {
        return;
      }
      commit([id]);
      return;
    }
    if (isSelected(id)) {
      return;
    }
    commit([...selected(), id]);
  }

  function toggle(id: T): void {
    if (mode === "single") {
      commit(isSelected(id) ? [] : [id]);
      return;
    }
    commit(
      isSelected(id)
        ? selected().filter((entry) => entry !== id)
        : [...selected(), id],
    );
  }

  function clear(): void {
    if (selected().length === 0) {
      return;
    }
    commit([]);
  }

  return {
    selected,
    first: (): T => selected()[0],
    isSelected,
    select,
    toggle,
    clear,
  };
}
