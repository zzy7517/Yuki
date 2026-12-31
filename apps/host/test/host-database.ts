/*
 * Test-only SQLite helper for Blood host & migration regression suites.
 * Uses `node:sqlite` and the SQLite migrations SSOT under `apps/host/src/migrations/`.
 */
import { Store } from "@yuki/host-core/store";
import { loadLibraryMigrations } from "@yuki/machine-library/migrations";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DB = DatabaseSync;

export interface Migration {
  /** `0001-init`: the file's name without `.sql`. */
  id: string;
  sql: string;
}

const HOST_MIGRATIONS_DIR = resolve(import.meta.dirname, "../src/migrations");

/** Earlier PR builds shipped identical SQL under these exact names. */
const previewMigrations = new Map([
  ["0036-project-directories", "0035-project-directories"], // #94
  ["0068-task-bug-review", "0066-task-bug-review"], // #343
  ["0074-interactive-artifacts", "0073-interactive-artifacts"], // #383
  ["0075-message-history-revisions", "0074-message-history-revisions"], // #384
]);

/** The first line of a migration that rebuilds a table (`0036-project-directories.sql`). */
const REBUILD = "-- rebuild: foreign keys off";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Open the database: WAL, so reads and one writer do not lock each other out; foreign keys on. */
export function openDatabase(path: string): DB {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The migrations in a directory, in numeric order. A malformed name is an error, never skipped. */
export function loadMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir)) {
    const match = /^(\d{4})-([a-z0-9-]+)\.sql$/u.exec(file);
    if (match === null) {
      throw new Error(`${dir}: not a migration: ${file}`);
    }
    migrations.push({
      id: `${match[1]}-${match[2]}`,
      sql: readFileSync(join(dir, file), "utf8"),
    });
  }
  // The shared migrations keep their original numbers and checksums in the host ledger.
  if (resolve(dir) === HOST_MIGRATIONS_DIR) {
    for (const { name: id, sql } of loadLibraryMigrations()) {
      migrations.push({ id, sql });
    }
  }
  const numbers = new Map<string, string>();
  for (const migration of migrations) {
    const number = migration.id.slice(0, 4);
    const also = numbers.get(number);
    if (also !== undefined) {
      throw new Error(`${dir}: ${also} and ${migration.id} claim one number`);
    }
    numbers.set(number, migration.id);
  }
  return migrations.toSorted((left, right) => left.id.localeCompare(right.id));
}

function assertForeignKeysHeld(db: DB): void {
  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length === 0) {
    return;
  }
  const named = broken
    .slice(0, 5)
    .map((row) => {
      if (!isRecord(row)) {
        return "unknown#? -> ?";
      }
      const table = typeof row.table === "string" ? row.table : "unknown";
      const rowid = typeof row.rowid === "number" ? String(row.rowid) : "?";
      const parent = typeof row.parent === "string" ? row.parent : "?";
      return `${table}#${rowid} -> ${parent}`;
    })
    .join(", ");
  throw new Error(
    `the rebuild left ${String(broken.length)} row(s) pointing at nothing: ${named}`,
  );
}

/** Apply unapplied migrations in transactions and record SHA-256 checksums. */
export function applyMigrations(
  db: DB,
  migrations: readonly Migration[],
): string[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)",
  );
  const applied = new Map<string, string>();
  for (const row of db
    .prepare("SELECT id, checksum FROM schema_migration")
    .all()) {
    if (
      isRecord(row) &&
      typeof row.id === "string" &&
      typeof row.checksum === "string"
    ) {
      applied.set(row.id, row.checksum);
    }
  }
  const done: string[] = [];
  for (const migration of migrations) {
    const checksum = createHash("sha256").update(migration.sql).digest("hex");
    const preview = previewMigrations.get(migration.id);
    const known =
      applied.get(migration.id) ??
      (preview === undefined ? undefined : applied.get(preview));
    if (known !== undefined) {
      if (known !== checksum) {
        throw new Error(
          `migration ${migration.id} changed after it was applied`,
        );
      }
      continue;
    }
    const rebuild = migration.sql.startsWith(REBUILD);
    if (rebuild) {
      db.exec("PRAGMA foreign_keys = OFF");
    }
    db.exec("BEGIN");
    try {
      db.exec(migration.sql);
      if (rebuild) {
        assertForeignKeysHeld(db);
      }
      db.prepare(
        "INSERT INTO schema_migration (id, checksum, applied_at) VALUES (?, ?, ?)",
      ).run(migration.id, checksum, Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `migration ${migration.id}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      if (rebuild) {
        db.exec("PRAGMA foreign_keys = ON");
      }
    }
    done.push(migration.id);
  }
  return done;
}

/** A test may close and reopen the same file to exercise restart paths. */
export function hostDatabase(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  function open(name = "test.sqlite") {
    const db = openDatabase(name === ":memory:" ? name : join(dir, name));
    try {
      applyMigrations(db, loadMigrations(HOST_MIGRATIONS_DIR));
      return { db, store: new Store(db) };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return {
    dir,
    open,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
