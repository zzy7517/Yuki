/*
 * The host's settings: what it remembers that is not a row of anything. A key and a JSON value.
 *
 * Ported from eta's `SettingStore` (`apps/eta/src/settings/store.ts`, MIT; see `scripts/vendor/`): this
 * only keeps a value; what a setting means is the feature's business. The recent places
 * (`places.ts`) are kept in the same table, the same way. Changed: several settings can be kept
 * as one write (`transaction`), which the task board's settings need.
 */
import type { Row, Store } from "./store";

export class Settings {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  /** The value under `key`, or `undefined` when it was never set (or what is there is unreadable). */
  get(key: string): unknown {
    const row = this.#store.get<Row>(
      "SELECT value FROM setting WHERE key = ?",
      key,
    );
    if (row === undefined) return undefined;
    try {
      return JSON.parse(String(row.value));
    } catch {
      return undefined;
    }
  }

  /**
   * Whether something is kept under `key`, whatever it reads as now. A choice that cannot be read
   * is kept too: it is not a key nothing was ever set under, which is what `get` alone cannot say.
   */
  has(key: string): boolean {
    return (
      this.#store.get("SELECT 1 FROM setting WHERE key = ?", key) !== undefined
    );
  }

  set(key: string, value: unknown): void {
    this.#store.run(
      "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      key,
      JSON.stringify(value),
      Date.now(),
    );
  }

  /** Several settings kept as one write: what it throws takes back every write in it. */
  transaction<T>(work: () => T): T {
    return this.#store.transaction(work);
  }
}
