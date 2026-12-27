import { signal, Storage } from "nsh";

export async function readStored(key: string): Promise<string | null> {
  return Storage.getItem(key);
}

export async function storedKeys(): Promise<string[]> {
  return Storage.keys();
}

export interface StoredSignal<T> {
  /** Read the current value (starts hydration once on first read when not eager). */
  get: () => T;
  /** Whether storage hydration has settled or a user choice has been written. */
  loaded: () => boolean;
  /** Persist a new value; prevents any in-flight initial read from overwriting it. */
  set: (next: T) => void;
}

/**
 * A device-local preference backed by `Storage`:
 * - Guards against stale async reads overwriting a choice made before storage answered.
 * - Supports both eager (context/provider) and lazy (module preference) hydration.
 */
export function createStoredSignal<T>(options: {
  key: string;
  initial: T;
  parse: (raw: string) => T | undefined;
  serialize?: (value: T) => string;
  eager?: boolean;
  onApply?: (value: T) => void;
  onError?: (operation: "read" | "write") => void;
}): StoredSignal<T> {
  const value = signal<T>(options.initial);
  const ready = signal(false);
  let requested = false;
  let dirty = false;

  const apply = (next: T): void => {
    value.set(next);
    options.onApply?.(next);
  };

  async function load(): Promise<void> {
    try {
      const raw = await readStored(options.key);
      // A choice made before storage answered is newer than what it held.
      if (dirty || raw === null || raw === "") {
        return;
      }
      const parsed = options.parse(raw);
      if (parsed !== undefined) {
        apply(parsed);
      }
    } catch {
      if (!dirty) {
        options.onError?.("read");
      }
    } finally {
      ready.set(true);
    }
  }

  const hydrate = (): void => {
    if (requested) {
      return;
    }
    requested = true;
    void load();
  };

  if (options.eager === true) {
    hydrate();
  }

  const serialize =
    options.serialize ??
    ((next: T): string =>
      typeof next === "string" ? next : JSON.stringify(next));

  async function save(next: T): Promise<void> {
    try {
      await Storage.setItem(options.key, serialize(next));
    } catch {
      options.onError?.("write");
    }
  }

  return {
    get() {
      hydrate();
      return value();
    },
    loaded() {
      hydrate();
      return ready();
    },
    set(next: T) {
      hydrate();
      dirty = true;
      ready.set(true);
      apply(next);
      void save(next);
    },
  };
}
