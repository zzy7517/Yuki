import { signal, Storage, untracked } from "nsh";

export async function readStored(key: string): Promise<string | null> {
  return Storage.getItem(key);
}

export async function storedKeys(): Promise<string[]> {
  return Storage.keys();
}

export interface StoredSignal<T> {
  /** Read the current value (starts hydration once on first read when not eager). */
  get: () => T;
  /** Whether storage hydration has settled or a full replacement has been written. */
  loaded: () => boolean;
  /** Persist a full replacement value; prevents any in-flight initial read from overwriting it. */
  set: (next: T) => void;
  /**
   * Apply an incremental mutation to a composite stored value without losing other stored
   * fields when invoked before initial async hydration completes: applies immediately in memory
   * and replays onto the hydrated value before writing once.
   */
  update: (mutator: (current: T) => T) => void;
}

/**
 * A device-local preference backed by `Storage`:
 * - Guards against stale async reads overwriting a choice made before storage answered.
 * - Supports hydration-safe incremental `update()` for composite objects/lists so edits before
 *   async hydration completes never clobber sibling fields or entries on disk.
 * - Serializes writes so rapid updates never race out of order.
 * - Supports both eager (context/provider) and lazy (module preference) hydration.
 */
export function createStoredSignal<T>(options: {
  key: string;
  initial: T;
  parse: (raw: string) => T | undefined;
  serialize?: (value: T) => string;
  read?: () => Promise<string | null>;
  write?: (raw: string) => Promise<void>;
  eager?: boolean;
  onApply?: (value: T) => void;
  onError?: (operation: "read" | "write") => void;
}): StoredSignal<T> {
  const value = signal<T>(options.initial);
  const ready = signal(false);
  let requested = false;
  let settled = false;
  let replaced = false;
  const isReplaced = (): boolean => replaced;
  const pendingMutators: ((current: T) => T)[] = [];

  const readRaw =
    options.read ??
    (async (): Promise<string | null> => {
      const storedValue = await readStored(options.key);
      return storedValue;
    });
  const writeRaw =
    options.write ??
    (async (raw: string): Promise<void> => {
      await Storage.setItem(options.key, raw);
    });
  const serialize =
    options.serialize ??
    ((next: T): string =>
      typeof next === "string" ? next : JSON.stringify(next));

  const apply = (next: T): void => {
    value.set(next);
    options.onApply?.(next);
  };

  let writeInFlight = false;
  let queuedRaw: string | undefined = undefined;

  async function drainWrites(): Promise<void> {
    if (writeInFlight) {
      return;
    }
    writeInFlight = true;
    try {
      while (queuedRaw !== undefined) {
        const payload = queuedRaw;
        queuedRaw = undefined;
        try {
          await writeRaw(payload);
        } catch {
          options.onError?.("write");
        }
      }
    } finally {
      writeInFlight = false;
    }
  }

  function save(next: T): void {
    let raw = "";
    try {
      raw = serialize(next);
    } catch {
      options.onError?.("write");
      return;
    }
    queuedRaw = raw;
    void drainWrites();
  }

  async function load(): Promise<void> {
    try {
      const raw = await readRaw();
      // A full replacement made before storage answered supersedes what was on disk.
      if (replaced) {
        settled = true;
        ready.set(true);
        return;
      }
      const parsed =
        raw !== null && raw !== "" ? options.parse(raw) : undefined;
      // Drain buffered pre-hydration edits and mark settled BEFORE updating reactive
      // signals / invoking onApply so synchronous update() calls triggered by hydration
      // subscribers persist immediately instead of being stranded in pendingMutators.
      const queued = pendingMutators.splice(0);
      settled = true;
      if (queued.length > 0) {
        const base = parsed ?? options.initial;
        let merged = base;
        for (const mutate of queued) {
          merged = mutate(merged);
        }
        const prev = untracked(value);
        const valueChanged = !Object.is(merged, prev);
        if (valueChanged) {
          value.set(merged);
        }
        ready.set(true);
        if (valueChanged && Object.is(untracked(value), merged)) {
          options.onApply?.(merged);
        }
        if (
          !Object.is(merged, base) &&
          !isReplaced() &&
          Object.is(untracked(value), merged)
        ) {
          save(merged);
        }
        return;
      }
      if (parsed !== undefined) {
        value.set(parsed);
        ready.set(true);
        if (Object.is(untracked(value), parsed)) {
          options.onApply?.(parsed);
        }
        return;
      }
      ready.set(true);
    } catch {
      // Do not overwrite unreadable storage with partial pre-hydration edits.
      pendingMutators.length = 0;
      settled = true;
      ready.set(true);
      if (!replaced) {
        options.onError?.("read");
      }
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

  return {
    get(): T {
      hydrate();
      return value();
    },
    loaded(): boolean {
      hydrate();
      return ready();
    },
    set(next: T): void {
      hydrate();
      replaced = true;
      pendingMutators.length = 0;
      ready.set(true);
      apply(next);
      save(next);
    },
    update(mutator: (current: T) => T): void {
      hydrate();
      const current = untracked(value);
      const next = mutator(current);
      if (!settled && !replaced) {
        pendingMutators.push(mutator);
        if (!Object.is(next, current)) {
          apply(next);
        }
        return;
      }
      if (Object.is(next, current)) {
        return;
      }
      apply(next);
      save(next);
    },
  };
}
