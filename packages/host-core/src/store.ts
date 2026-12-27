/*
 * The database as the host's modules read it: short typed queries over `node:sqlite`, and a
 * transaction that gives back what it was given.
 */
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { isOneOf } from "@yuki/json";

/** A row as SQLite returns it, before a module names its columns. */
export type Row = Record<string, unknown>;

/** Query decoders check SQLite's runtime values before exposing a typed result. */
export type ColumnCheck<T> = (value: unknown) => value is T;

export const sqlText = (value: unknown): value is string =>
  typeof value === "string";
export const sqlNumber = (value: unknown): value is number =>
  typeof value === "number";
export const sqlNullableText = (value: unknown): value is string | null =>
  value === null || sqlText(value);
export const sqlNullableNumber = (value: unknown): value is number | null =>
  value === null || sqlNumber(value);

export function sqlLiteral<const T extends string | number | null>(
  ...choices: readonly T[]
): ColumnCheck<T> {
  return (value): value is T => isOneOf(value, choices);
}

export function readColumn<T>(value: unknown, check: ColumnCheck<T>): T {
  if (!check(value)) {
    throw new TypeError("Unexpected SQLite column type");
  }
  return value;
}

/** Decode an already prepared SELECT, preserving the distinction between no row and NULL. */
export function optionalRow<T>(
  row: Row | undefined,
  decode: (row: Row) => T,
): T | undefined {
  return row === undefined ? undefined : decode(row);
}

/** For aggregates and rows just inserted by the same transaction. */
export function requiredRow<T>(
  row: Row | undefined,
  decode: (row: Row) => T,
): T {
  if (row === undefined) {
    throw new Error("Expected a SQLite row");
  }
  return decode(row);
}

/**
 * A missing column fails even if NULL would be valid. Keep unselected extra
 * columns untyped so migrations can add columns without invalidating readers.
 */
export function rowOf<T extends Row>(
  checks: { [Key in keyof T]-?: ColumnCheck<T[Key]> },
): (row: Row) => T & Row {
  function validate(row: Row): asserts row is T & Row {
    for (const key in checks) {
      if (!Object.hasOwn(row, key) || !checks[key](row[key])) {
        throw new TypeError(`Unexpected SQLite column: ${key}`);
      }
    }
  }
  return (row) => {
    validate(row);
    return row;
  };
}

export class Store {
  constructor(readonly db: DatabaseSync) {}

  all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params);
  }

  readAll<T>(
    decode: (row: Row) => T,
    sql: string,
    ...params: SQLInputValue[]
  ): T[] {
    return this.all(sql, ...params).map((row) => decode(row));
  }

  /** Leave large rows in SQLite once the caller has filled its byte budget. */
  iterate(
    sql: string,
    ...params: SQLInputValue[]
  ): NodeJS.Iterator<Record<string, SQLOutputValue>> {
    return this.db.prepare(sql).iterate(...params);
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params);
  }

  readOne<T>(
    decode: (row: Row) => T,
    sql: string,
    ...params: SQLInputValue[]
  ): T | undefined {
    return optionalRow(this.get(sql, ...params), decode);
  }

  /** Run a statement; `changes` is how many rows it touched. */
  run(sql: string, ...params: SQLInputValue[]): { changes: number } {
    const result = this.db.prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  /** Run a statement and return the value it gave back (`RETURNING`), if it gave one. */
  value(sql: string, ...params: SQLInputValue[]): SQLOutputValue | undefined {
    const row = this.db.prepare(sql).get(...params);
    if (row === undefined) {
      return undefined;
    }
    return Object.values(row)[0];
  }

  readValue<T>(
    check: ColumnCheck<T>,
    sql: string,
    ...params: SQLInputValue[]
  ): T | undefined {
    const value = this.value(sql, ...params);
    return value === undefined ? undefined : readColumn(value, check);
  }

  /** Publish effects only once the outermost transaction has committed. */
  afterCommit(effect: () => void): void {
    if (this.#pending) {
      this.#pending.push(effect);
    } else {
      effect();
    }
  }

  /**
   * `work` runs between BEGIN and COMMIT; what it throws rolls everything back. The writes a
   * client is told about happen after this returns, never inside: a reader is never shown half
   * of a change.
   *
   * A transaction opened inside another joins it: it commits with the outer one, and if it throws,
   * the outer one rolls back too when it ends, so no caller can catch a failure and commit half
   * of it.
   */
  transaction<T>(work: () => T): T {
    if (this.#pending) {
      try {
        return work();
      } catch (error) {
        this.#broken = true;
        throw error;
      }
    }
    this.db.exec("BEGIN");
    const pending: (() => void)[] = [];
    this.#pending = pending;
    const out = this.#commit(work);
    // A listener can start another transaction. Its effects belong to that write.
    for (const effect of pending) {
      effect();
    }
    return out;
  }

  #commit<T>(work: () => T): T {
    try {
      const out = work();
      if (this.#broken) {
        throw new Error("a transaction inside this one failed");
      }
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#pending = undefined;
      this.#broken = false;
    }
  }

  #pending: (() => void)[] | undefined;
  #broken = false;
}

export const newId = (): string => crypto.randomUUID();

/** A key for "(conversation, agent)" lanes: a separator no id can hold. */
export const laneKey = (conversationId: string, agentId: string): string =>
  `${conversationId}\u0000${agentId}`;

/** The words of an error, for a log or a row. */
export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const cause =
      "cause" in error && error.cause instanceof Error
        ? `: ${error.cause.message}`
        : "";
    return error.message + cause;
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}
