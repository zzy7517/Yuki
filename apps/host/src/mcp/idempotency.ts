import { type Store, sqlText, rowOf } from "@yuki/host-core/store";

export interface McpIdempotency {
  get(key: string, ttlMs?: number): string | undefined;
  set(key: string, response: string): void;
  sweep(ttlMs?: number): number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60_000;

/** SQLite-backed idempotency cache for bridged MCP `tools/call` responses across host restarts. */
export class SqliteMcpIdempotency implements McpIdempotency {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(
    store: Store,
    now: () => number = Date.now,
    ttlMs = DEFAULT_TTL_MS,
  ) {
    this.#store = store;
    this.#now = now;
    this.#ttlMs = Math.max(0, ttlMs);
  }

  get(key: string, ttlMs = this.#ttlMs): string | undefined {
    const cutoff = this.#now() - Math.max(0, ttlMs);
    const row = this.#store.readOne(
      rowOf({ response: sqlText }),
      "SELECT response FROM mcp_tool_idempotency WHERE key = ? AND created_at >= ?",
      key,
      cutoff,
    );
    return row?.response;
  }

  set(key: string, response: string): void {
    this.#store.run(
      "INSERT OR REPLACE INTO mcp_tool_idempotency (key, response, created_at) VALUES (?, ?, ?)",
      key,
      response,
      this.#now(),
    );
  }

  sweep(ttlMs = DEFAULT_TTL_MS): number {
    const cutoff = this.#now() - Math.max(0, ttlMs);
    return this.#store.run(
      "DELETE FROM mcp_tool_idempotency WHERE created_at < ?",
      cutoff,
    ).changes;
  }
}
