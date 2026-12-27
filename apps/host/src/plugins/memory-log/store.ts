import { DatabaseSync } from "node:sqlite";
import { MemoryLogHistory } from "./history";
import { HostLogSync } from "./host-sync";
import { HotCache } from "./hot-cache";
import { MemoryJournal } from "./journal";
import { MemoryDirectory } from "./directory";
import { initializeMemoryLog } from "./schema";
import type { MemoryLogSource } from "../../memory/log-source";
import type { HostSyncResolvers } from "./types";
import { probeMemoryDatabase } from "./sqlite-probe";

export type * from "./types";

/**
 * Dedicated SQLite store for Yuki's three-tier memory log plugin:
 * - L2: immutable raw event log (`sessions`, `events`) with dual FTS5 (`unicode61` + `trigram`)
 * - L1: high-scent session directory and topic pointers (`session_index`, `topic_pointers`)
 * - L0: zero-hop hot cache with source event traceability and superseding history (`hot_cache`)
 */
export class MemoryLogStore {
  readonly #path: string;
  readonly #db: DatabaseSync;
  readonly history: MemoryLogHistory;
  readonly #sync: HostLogSync;
  readonly cache: HotCache;
  readonly journal: MemoryJournal;
  readonly directory: MemoryDirectory;
  #closed = false;

  constructor(path: string) {
    this.#path = path;
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    initializeMemoryLog(this.#db);
    this.history = new MemoryLogHistory(this.#db, this.#path);
    this.journal = new MemoryJournal(this.#db);
    this.#sync = new HostLogSync(this.#db, this.journal);
    this.cache = new HotCache(this.#db);
    this.directory = new MemoryDirectory(
      this.#db,
      this.cache,
      () => this.#closed,
    );
  }

  get path(): string {
    return this.#path;
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#db.close();
  }

  repairPending(): boolean {
    return this.#sync.repairPending();
  }
  /**
   * Incrementally sync Yuki's host database (`message`, `session_entry`, `task_activity`) into L2
   * using rowid cursors persisted in `meta`, and refresh L1 indexes for touched sessions.
   */
  syncFromHost(
    source: MemoryLogSource,
    resolvers: HostSyncResolvers,
  ): {
    syncedEvents: number;
    touchedSessions: string[];
  } {
    return this.#sync.syncFromHost(source, resolvers);
  }
  selfTest(): boolean {
    return probeMemoryDatabase();
  }
}
