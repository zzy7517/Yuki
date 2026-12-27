import { Store } from "@yuki/host-core/store";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";

/** A test may close and reopen the same file to exercise restart paths. */
export function hostDatabase(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  function open(name = "test.sqlite") {
    const db = openDatabase(name === ":memory:" ? name : join(dir, name));
    try {
      applyMigrations(
        db,
        loadMigrations(join(import.meta.dirname, "../src/migrations")),
      );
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
