/*
 * The database as the host's modules read it: short typed queries over `node:sqlite`, and a
 * transaction that gives back what it was given.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

/** A row as SQLite returns it, before a module names its columns. */
export type Row = Record<string, unknown>;

export class Store {
  constructor(readonly db: DatabaseSync) {}

  all<T extends Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  /** Leave large rows in SQLite once the caller has filled its byte budget. */
  iterate(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).iterate(...params);
  }

  get<T extends Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  /** Run a statement; `changes` is how many rows it touched. */
  run(sql: string, ...params: SQLInputValue[]): { changes: number } {
    const result = this.db.prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  /** Run a statement and return the value it gave back (`RETURNING`), if it gave one. */
  value<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params) as Row | undefined;
    if (row === undefined) {
      return undefined;
    }
    return Object.values(row)[0] as T;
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
    if (this.#depth > 0) {
      this.#depth += 1;
      try {
        return work();
      } catch (error) {
        this.#broken = true;
        throw error;
      } finally {
        this.#depth -= 1;
      }
    }
    this.db.exec("BEGIN");
    this.#depth = 1;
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
      this.#depth = 0;
      this.#broken = false;
    }
  }

  #depth = 0;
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
