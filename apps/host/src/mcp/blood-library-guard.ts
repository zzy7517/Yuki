import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";

/** Fail-closed error raised whenever legacy TS attempts to write a library SQLite DB owned by Blood. */
export class BloodLibrarySingleWriterError extends Error {
  readonly dbPath: string;

  constructor(dbPath: string, detail?: string) {
    super(
      detail ??
        `Refusing dual writable state on library SQLite DB "${dbPath}": owned exclusively by Blood library-serve`,
    );
    this.name = "BloodLibrarySingleWriterError";
    this.dbPath = dbPath;
  }
}

const activeBloodLibraryWriters = new Map<string, object>();

/**
 * Resolve `dbPath` to a canonical real path even when intermediate directories (such as
 * `<symlinkedDataDir>/library/`) do not exist yet, walking up to the deepest existing
 * ancestor, applying `realpathSync`, and re-joining remaining path segments.
 */
export function canonicalLibraryDbPath(dbPath: string): string {
  let cur = resolvePath(dbPath);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) {
      break;
    }
    tail.push(basename(cur));
    cur = parent;
  }
  let resolvedAncestor = cur;
  if (existsSync(cur)) {
    try {
      resolvedAncestor = realpathSync(cur);
    } catch {
      resolvedAncestor = cur;
    }
  }
  return tail.length === 0
    ? resolvedAncestor
    : join(resolvedAncestor, ...tail.toReversed());
}

export function claimBloodLibraryWriter(dbKey: string, owner: object): void {
  const existing = activeBloodLibraryWriters.get(dbKey);
  if (existing !== undefined && existing !== owner) {
    throw new BloodLibrarySingleWriterError(
      dbKey,
      `Refusing second Blood library-serve writer on "${dbKey}": already owned by an active BloodLibraryClient`,
    );
  }
  activeBloodLibraryWriters.set(dbKey, owner);
}

export function releaseBloodLibraryWriter(dbKey: string, owner: object): void {
  if (activeBloodLibraryWriters.get(dbKey) === owner) {
    activeBloodLibraryWriters.delete(dbKey);
  }
}

/** Returns `true` when an active (or shutting-down) `BloodLibraryClient` holds exclusive ownership of `dbPath`. */
export function isBloodLibraryDbClaimed(dbPath: string): boolean {
  return activeBloodLibraryWriters.has(canonicalLibraryDbPath(dbPath));
}

/** Fail-closed guard for any legacy TS library write path targeting `dbPath`. */
export function assertTsLibraryWriteAllowed(dbPath: string): void {
  const key = canonicalLibraryDbPath(dbPath);
  if (activeBloodLibraryWriters.has(key)) {
    throw new BloodLibrarySingleWriterError(key);
  }
}

export interface LegacySqliteHandle {
  exec?: (...args: never[]) => unknown;
  prepare?: (...args: never[]) => unknown;
}

export interface LegacyWritableLibraryStore {
  run: (...args: never[]) => unknown;
  transaction: (...args: never[]) => unknown;
  value?: (...args: never[]) => unknown;
  get?: (...args: never[]) => unknown;
  all?: (...args: never[]) => unknown;
  readOne?: (...args: never[]) => unknown;
  readAll?: (...args: never[]) => unknown;
  readValue?: (...args: never[]) => unknown;
  iterate?: (...args: never[]) => unknown;
  exec?: (...args: never[]) => unknown;
  prepare?: (...args: never[]) => unknown;
  readonly db?: LegacySqliteHandle | undefined;
}

const GUARDED_STORE_METHODS = [
  "run",
  "transaction",
  "value",
  "get",
  "all",
  "readOne",
  "readAll",
  "readValue",
  "iterate",
  "exec",
  "prepare",
] as const;

const GUARDED_DB_METHODS = ["exec", "prepare"] as const;

function wrapMethod(
  target: object,
  key: string,
  check: () => void,
): (() => void) | null {
  const orig: unknown = Reflect.get(target, key);
  if (typeof orig !== "function") {
    return null;
  }
  const origFn = orig;
  function guardedMethod(this: unknown, ...args: unknown[]): unknown {
    check();
    return Reflect.apply(origFn, this, args);
  }
  Reflect.set(target, key, guardedMethod);
  return () => {
    if (Reflect.get(target, key) === guardedMethod) {
      Reflect.set(target, key, origFn);
    }
  };
}

/**
 * Hard-guards a legacy TS `Store` (and its underlying `DatabaseSync` handle `store.db`, if present)
 * against any SQLite execution while Blood `library-serve` owns `dbPath` (or while `isBlocked()`
 * returns `true`, such as between `createHostBloodLibrary()` and `start()`).
 * Returns a cleanup callback that restores every wrapped method.
 */
export function guardLegacyLibraryStore(
  store: LegacyWritableLibraryStore,
  dbPath: string,
  isBlocked?: () => boolean,
): () => void {
  const check = (): void => {
    if (isBlocked?.() === true) {
      throw new BloodLibrarySingleWriterError(canonicalLibraryDbPath(dbPath));
    }
    assertTsLibraryWriteAllowed(dbPath);
  };
  const restores: (() => void)[] = [];
  for (const method of GUARDED_STORE_METHODS) {
    const restore = wrapMethod(store, method, check);
    if (restore !== null) {
      restores.push(restore);
    }
  }
  if (store.db !== undefined && typeof store.db === "object") {
    for (const method of GUARDED_DB_METHODS) {
      const restore = wrapMethod(store.db, method, check);
      if (restore !== null) {
        restores.push(restore);
      }
    }
  }
  return () => {
    for (const restore of restores.toReversed()) {
      restore();
    }
  };
}
