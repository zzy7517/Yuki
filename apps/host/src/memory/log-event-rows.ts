import {
  type Store,
  type Row,
  rowOf,
  sqlNumber,
  sqlText,
} from "@yuki/host-core/store";

const readAnchor = rowOf({ row_id: sqlNumber, token: sqlText });
type Anchor = ReturnType<typeof readAnchor>;
interface EventQuery<T> {
  table: "session_entry" | "task_activity";
  identity: string;
  select: string;
  decode: (row: Row) => T;
  owner: string;
  include: string;
}

/** A fixed source of events. Cursor ownership, retries and rollback belong to the index. */
export class LogEventRows<T extends { row_id: number }> {
  readonly table: EventQuery<T>["table"];
  readonly #store: Store;
  readonly #anchor: string;
  readonly #query: EventQuery<T>;

  constructor(store: Store, query: EventQuery<T>) {
    this.#store = store;
    this.table = query.table;
    this.#query = query;
    this.#anchor = `SELECT rowid AS row_id, ${query.identity} AS token FROM ${query.table}`;
  }

  tail(): Anchor | undefined {
    return this.#store.readOne(
      readAnchor,
      `${this.#anchor} ORDER BY rowid DESC LIMIT 1`,
    );
  }

  tokenAt(id: number): string | undefined {
    return this.#store.readOne(
      readAnchor,
      `${this.#anchor} WHERE rowid = ?`,
      id,
    )?.token;
  }

  page(through: number, limit: number): T[] {
    const { select, decode } = this.#query;
    return this.#store.readAll(
      decode,
      `${select} WHERE e.rowid <= ? ORDER BY e.rowid DESC LIMIT ?`,
      through,
      limit,
    );
  }

  at(id: number): T | undefined {
    const { select, decode } = this.#query;
    return this.#store.readOne(decode, `${select} WHERE e.rowid = ?`, id);
  }

  *appends(after: number, through: number): IterableIterator<T> {
    const { select, decode } = this.#query;
    const rows = this.#store.iterate(
      `${select} WHERE e.rowid > ? AND e.rowid <= ? ORDER BY e.rowid`,
      after,
      through,
    );
    for (const row of rows) {
      yield decode(row);
    }
  }

  backfill(ids: readonly string[], through: number): T[] {
    const { select, decode, owner, include } = this.#query;
    return this.#store.readAll(
      decode,
      `${select} WHERE ${owner} IN (${ids.map(() => "?").join(", ")})
         AND e.rowid <= ? AND ${include} ORDER BY e.rowid`,
      ...ids,
      through,
    );
  }
}
