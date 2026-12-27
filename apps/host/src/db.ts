/*
 * The product's database: one SQLite file, and the migrations that make it.
 *
 * Everything the host keeps is in one data directory. The database is not the contract — the
 * wire protocol is — so the schema can change as long as there is a migration.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadLibraryMigrations } from "@yuki/machine-library/migrations";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DB = DatabaseSync;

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

interface Migration {
  /** `0001-init`: the file's name without `.sql`. */
  id: string;
  sql: string;
}

/** Earlier PR builds shipped identical SQL under these exact names. */
const previewMigrations = new Map([
  ["0036-project-directories", "0035-project-directories"], // #94
  ["0068-task-bug-review", "0066-task-bug-review"], // #343
  ["0074-interactive-artifacts", "0073-interactive-artifacts"], // #383
  ["0075-message-history-revisions", "0074-message-history-revisions"], // #384
]);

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
  if (resolve(dir) === resolve(import.meta.dirname, "migrations")) {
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
  return migrations.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Apply what is not applied yet, each in its own transaction, and record it with a checksum of
 * its SQL: a migration that changed after it was applied is refused, because what the database
 * holds was made by the old one.
 *
 * A migration whose first line is `-- rebuild: foreign keys off` rebuilds a table (SQLite cannot
 * drop a constraint in place). Such a migration runs with the foreign keys off, since dropping a
 * table whose rows other tables point at would otherwise take those rows with it, and it is held
 * to `PRAGMA foreign_key_check` before it commits: a rebuild that leaves a row pointing at
 * nothing is rolled back, not applied.
 */
export function applyMigrations(
  db: DB,
  migrations: readonly Migration[],
): string[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)",
  );
  const applied = new Map(
    db
      .prepare("SELECT id, checksum FROM schema_migration")
      .all()
      .map((row) => [
        (row as { id: string }).id,
        (row as { checksum: string }).checksum,
      ]),
  );
  const done: string[] = [];
  for (const migration of migrations) {
    const checksum = createHash("sha256").update(migration.sql).digest("hex");
    // Require the same checksum before skipping an already-applied migration.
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
    // A migration that rebuilds a table says so on its first line: the pragma cannot be changed
    // inside a transaction, so it is set before this one begins.
    const rebuild = migration.sql.startsWith(REBUILD);
    if (rebuild) {
      db.exec("PRAGMA foreign_keys = OFF");
    }
    db.exec("BEGIN");
    try {
      db.exec(migration.sql);
      if (rebuild) {
        held(db);
      }
      db.prepare(
        "INSERT INTO schema_migration (id, checksum, applied_at) VALUES (?, ?, ?)",
      ).run(migration.id, checksum, Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `migration ${migration.id}: ${error instanceof Error ? error.message : String(error)}`,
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

/** The first line of a migration that rebuilds a table (`0036-project-directories.sql`). */
const REBUILD = "-- rebuild: foreign keys off";

/**
 * Refuse a rebuild that left a row pointing at nothing: the foreign keys were off while it ran, so
 * this is where they are held. Thrown before the commit, so nothing of it is kept.
 */
function held(db: DB): void {
  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length === 0) {
    return;
  }
  const named = broken
    .slice(0, 5)
    .map((row) => {
      const one = row as { table: string; rowid: number; parent: string };
      return `${one.table}#${one.rowid} -> ${one.parent}`;
    })
    .join(", ");
  throw new Error(
    `the rebuild left ${broken.length} row(s) pointing at nothing: ${named}`,
  );
}
