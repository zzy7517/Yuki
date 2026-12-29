import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";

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

export function canonicalLibraryDbPath(dbPath: string): string {
  const abs = resolvePath(dbPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (existsSync(parent)) {
    try {
      return join(realpathSync(parent), abs.slice(parent.length + 1));
    } catch {
      return abs;
    }
  }
  return abs;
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

export interface LegacyWritableLibraryStore {
  run: (...args: never[]) => unknown;
  transaction: (...args: never[]) => unknown;
}

/**
 * Hard-guards a legacy TS `Store` instance against any dual write (`run` / `transaction`)
 * while Blood `library-serve` holds exclusive ownership of `dbPath`.
 * Returns a cleanup callback that restores the original methods.
 */
export function guardLegacyLibraryStore(
  store: LegacyWritableLibraryStore,
  dbPath: string,
): () => void {
  const origRun = store.run;
  const origTransaction = store.transaction;
  function guardedRun(
    this: LegacyWritableLibraryStore,
    ...args: never[]
  ): unknown {
    assertTsLibraryWriteAllowed(dbPath);
    return Reflect.apply(origRun, this, args);
  }
  function guardedTransaction(
    this: LegacyWritableLibraryStore,
    ...args: never[]
  ): unknown {
    assertTsLibraryWriteAllowed(dbPath);
    return Reflect.apply(origTransaction, this, args);
  }
  store.run = guardedRun;
  store.transaction = guardedTransaction;
  return () => {
    if (store.run === guardedRun) {
      store.run = origRun;
    }
    if (store.transaction === guardedTransaction) {
      store.transaction = origTransaction;
    }
  };
}
