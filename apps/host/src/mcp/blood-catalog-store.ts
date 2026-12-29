import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type Store, sqlText, rowOf } from "@yuki/host-core/store";
import {
  CatalogProjection,
  loadLibraryMigrations,
} from "@yuki/machine-library/migrations";
import { isRecord } from "@yuki/json";

const TABLES = [
  "mcp_server",
  "mcp_applied",
  "skill",
  "skill_kept",
  "skill_applied",
  "project_skill",
] as const;

interface CatalogChange {
  table: string;
  op: string;
  row: string;
}
type Commit = (revision: number, changes: CatalogChange[]) => Promise<number>;

function collectRollbackFailure(
  restore: () => void,
  failures: unknown[],
): void {
  try {
    restore();
  } catch (error) {
    failures.push(error);
  }
}

function value(input: unknown): SQLInputValue {
  if (
    input === null ||
    typeof input === "string" ||
    typeof input === "number"
  ) {
    return input;
  }
  throw new TypeError("invalid library column");
}

/**
 * Views and session startup need synchronous reads. Populate a disposable in-memory
 * projection from the machine's Blood database, never opening that file with Node.
 */
export class BloodCatalogStore extends CatalogProjection {
  #tail = Promise.resolve();
  #closed = false;
  readonly #undo = new Map<string, () => void>();
  #revision = 0;
  readonly #commit: Commit;

  constructor(commit: Commit) {
    super(new DatabaseSync(":memory:"));
    this.#commit = commit;
  }

  async hydrate(legacy: Store, snapshot: unknown): Promise<void> {
    if (
      !isRecord(snapshot) ||
      !isRecord(snapshot.tables) ||
      typeof snapshot.revision !== "number"
    ) {
      throw new TypeError("invalid library snapshot");
    }
    this.#revision = snapshot.revision;
    for (const migration of loadLibraryMigrations()) {
      this.db.exec(migration.sql);
    }
    const seed: CatalogChange[] = [];
    let hasNativeRows = false;
    for (const table of TABLES) {
      const rows: unknown = snapshot.tables[table];
      if (!Array.isArray(rows)) {
        throw new TypeError(`missing library table ${table}`);
      }
      hasNativeRows ||= rows.length > 0;
      const columns = this.readAll(
        rowOf({ name: sqlText }),
        `PRAGMA table_info(${table})`,
      ).map(({ name }) => name);
      const insert = this.db.prepare(
        `INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`,
      );
      const restore = (row: unknown): void => {
        if (!isRecord(row)) {
          throw new TypeError(`invalid library row in ${table}`);
        }
        insert.run(...columns.map((column) => value(row[column])));
      };
      for (const row of rows) {
        restore(row);
      }
      if (this.#revision === 0) {
        for (const row of legacy.all(`SELECT * FROM ${table}`)) {
          seed.push({ table, op: "put", row: JSON.stringify(row) });
          restore(row);
        }
      }
    }
    if (this.#revision === 0) {
      if (hasNativeRows && seed.length > 0) {
        throw new Error("cannot merge two existing machine libraries");
      }
      this.#revision = await this.#commit(0, seed);
    }
    this.db.exec("CREATE TEMP TABLE delta (domain TEXT, op TEXT, row TEXT)");
    for (const table of TABLES) {
      const columns = this.readAll(
        rowOf({ name: sqlText }),
        `PRAGMA table_info(${table})`,
      ).map(({ name }) => name);
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const source = event === "DELETE" ? "old" : "new";
        const fields = columns
          .map((key) => `'${key}',${source}.${key}`)
          .join(",");
        this.db.exec(`CREATE TEMP TRIGGER ${table}_${event} AFTER ${event} ON ${table}
          BEGIN INSERT INTO delta VALUES ('${table}','${event === "DELETE" ? "delete" : "put"}',json_object(${fields})); END`);
      }
    }
    this.db.exec("PRAGMA query_only=ON");
  }

  onCatalogRollback(file: string, restore: () => void): void {
    this.#undo.set(file, restore);
  }

  async commitCatalog<T>(change: () => T): Promise<T> {
    if (this.#closed) {
      throw new Error("machine library stopped");
    }
    const previous = this.#tail;
    const release = Promise.withResolvers<void>();
    this.#tail = release.promise;
    await previous;
    try {
      const staged = this.#stage(change);
      if (staged.changes.length > 0) {
        const rev = await this.#commit(this.#revision, staged.changes);
        if (rev !== this.#revision + 1) {
          throw new Error("invalid library revision");
        }
        this.#undo.clear();
        this.db.exec("PRAGMA query_only=OFF");
        try {
          if (!this.db.applyChangeset(staged.patch)) {
            throw new Error("machine library projection diverged");
          }
          this.db.exec("DELETE FROM delta");
          this.#revision = rev;
        } finally {
          this.db.exec("PRAGMA query_only=ON");
        }
      }
      return staged.result;
    } catch (error) {
      const failures = [error];
      for (const restore of this.#undo.values()) {
        collectRollbackFailure(restore, failures);
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "catalog rollback failed", {
          cause: error,
        });
      }
      throw error;
    } finally {
      this.#undo.clear();
      release.resolve();
    }
  }

  // Collect only changed rows. Roll back before yielding so concurrent readers
  // see the previous revision while the native transaction is still in flight.
  #stage<T>(change: () => T): {
    result: T;
    changes: CatalogChange[];
    patch: Uint8Array;
  } {
    this.db.exec("PRAGMA query_only=OFF");
    const session = this.db.createSession();
    try {
      return this.transaction(() => {
        this.db.exec("SAVEPOINT projection");
        const result = change();
        const changes = this.readAll(
          rowOf({ table: sqlText, op: sqlText, row: sqlText }),
          'SELECT domain AS "table", op, row FROM delta ORDER BY rowid',
        );
        const patch = session.changeset();
        this.db.exec("ROLLBACK TO projection; RELEASE projection");
        return { result, changes, patch };
      });
    } finally {
      session.close();
      this.db.exec("PRAGMA query_only=ON");
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#tail;
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}

type CatalogRpc = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

function chunks(changes: CatalogChange[], cap: number): CatalogChange[][] {
  const parts: CatalogChange[][] = [];
  let part: CatalogChange[] = [];
  let used = 0;
  for (const change of changes) {
    const bytes = Buffer.byteLength(JSON.stringify(change)) + 1;
    if (bytes > cap) {
      throw new Error("library row exceeds line cap");
    }
    if (bytes + used > cap) {
      parts.push(part);
      part = [];
      used = 0;
    }
    part.push(change);
    used += bytes;
  }
  parts.push(part);
  return parts;
}

export async function openBloodCatalog(
  legacy: Store,
  rpc: CatalogRpc,
  maxLine: number,
  migrated = false,
): Promise<BloodCatalogStore> {
  const head = await rpc("catalog.head", {});
  if (!isRecord(head) || typeof head.revision !== "number") {
    throw new Error("invalid library revision");
  }
  if (migrated && head.revision === 0) {
    throw new Error("Previously migrated machine library has no revision");
  }
  const tables: Record<string, unknown[]> = {};
  for (const table of TABLES) {
    const rows: unknown[] = [];
    for (;;) {
      const page = await rpc("catalog.read", { table, offset: rows.length });
      if (
        !isRecord(page) ||
        page.revision !== head.revision ||
        !Array.isArray(page.rows) ||
        typeof page.more !== "boolean" ||
        (page.more && page.rows.length === 0)
      ) {
        throw new Error("invalid library snapshot page");
      }
      for (const row of page.rows) {
        rows.push(row);
      }
      if (!page.more) {
        break;
      }
    }
    tables[table] = rows;
  }
  const projection = new BloodCatalogStore(async (revision, changes) => {
    const parts = chunks(changes, maxLine - 1024);
    const commitId = randomUUID();
    try {
      for (const [part, batch] of parts.entries()) {
        const more = part + 1 < parts.length;
        const receipt = await rpc("catalog.commit", {
          revision,
          commitId,
          part,
          more,
          changes: batch,
        });
        if (
          !isRecord(receipt) ||
          receipt.revision !== (more ? revision : revision + 1)
        ) {
          throw new Error("invalid library commit receipt");
        }
      }
    } catch (error) {
      // A timeout can follow a successful COMMIT. Never resend a file mutation.
      const actual = await rpc("catalog.head", {});
      if (
        !isRecord(actual) ||
        actual.revision !== revision + 1 ||
        actual.commitId !== commitId
      ) {
        throw error;
      }
    }
    return revision + 1;
  });
  try {
    await projection.hydrate(legacy, { tables, revision: head.revision });
    return projection;
  } catch (error) {
    await projection.close();
    throw error;
  }
}
