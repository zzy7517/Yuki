import {
  sqlText,
  rowOf,
  sqlNumber,
  sqlNullableText,
  sqlNullableNumber,
  requiredRow,
  optionalRow,
} from "@yuki/host-core/store";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { MemoryCacheEntry } from "@yuki/client-contracts";
import { formatIsoDate, parseJsonNumberArray } from "./values";
import { redactEventText } from "./redact";

const readScope = rowOf({ scope: sqlText, project_name: sqlText });
const readEvidence = rowOf({ id: sqlNumber, ts: sqlNumber });
const readCache = rowOf({
  id: sqlText,
  scope: sqlText,
  cache_key: sqlText,
  value: sqlText,
  source_event_ids: sqlText,
  hit_count: sqlNumber,
  status: sqlText,
  superseded_by: sqlNullableText,
  created_at: sqlNumber,
  updated_at: sqlNumber,
  expires_at: sqlNullableNumber,
});

export interface HotCacheInput {
  key: string;
  value: string;
  sourceEventIds?: readonly number[];
  expiresAt?: number | null;
  now?: number;
}

type RawCacheSelect = ReturnType<typeof readCache>;

function parseCacheRow(row: RawCacheSelect): MemoryCacheEntry {
  const status =
    row.status === "superseded" || row.status === "invalidated"
      ? row.status
      : "active";
  return {
    id: row.id,
    scope: row.scope,
    key: row.cache_key,
    value: row.value,
    sourceEventIds: parseJsonNumberArray(row.source_event_ids),
    hitCount: row.hit_count,
    status,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

/** L0 entries and their evidence references share the log's connection. */
export class HotCache {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #enrichHotCache(
    entries: readonly MemoryCacheEntry[],
    scopes: readonly string[],
  ): MemoryCacheEntry[] {
    if (entries.length === 0) {
      return [];
    }
    const projectNames = new Map<string, string>();
    const nonPersonal = scopes.filter((s) => s !== "personal");
    if (nonPersonal.length > 0) {
      const placeholders = nonPersonal.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT scope, project_name
           FROM sessions
           WHERE scope IN (${placeholders})
             AND archived = 0
             AND deleted = 0
             AND project_name IS NOT NULL
             AND project_name <> ''
           ORDER BY updated_at DESC`,
        )
        .all(...nonPersonal)
        .map((row) => readScope(row));
      for (const row of rows) {
        if (!projectNames.has(row.scope) && row.project_name.trim()) {
          projectNames.set(row.scope, row.project_name.trim());
        }
      }
    }
    const uniqueEventIds = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.sourceEventIds.filter(
            (id) => Number.isSafeInteger(id) && id >= 1,
          ),
        ),
      ),
    ];
    const eventTsById = new Map<number, number>();
    if (uniqueEventIds.length > 0 && scopes.length > 0) {
      const idPlaceholders = uniqueEventIds.map(() => "?").join(", ");
      const scopePlaceholders = scopes.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT e.id, e.ts
           FROM events e
           JOIN sessions s ON s.id = e.session_id
           WHERE e.id IN (${idPlaceholders})
             AND s.scope IN (${scopePlaceholders})
             AND s.archived = 0
             AND s.deleted = 0`,
        )
        .all(...uniqueEventIds, ...scopes)
        .map((row) => readEvidence(row));
      for (const row of rows) {
        eventTsById.set(row.id, row.ts);
      }
    }

    return entries.map((entry) => {
      const projectName =
        entry.scope !== "personal" ? projectNames.get(entry.scope) : undefined;
      const timestamps = entry.sourceEventIds
        .map((id) => eventTsById.get(id))
        .filter((ts): ts is number => ts !== undefined)
        .sort((a, b) => a - b);
      const uniqueDates = [...new Set(timestamps.map(formatIsoDate))];
      const sourceDate =
        uniqueDates.length === 1
          ? uniqueDates[0]
          : uniqueDates.length > 1
            ? `${uniqueDates[0]}..${uniqueDates[uniqueDates.length - 1]}`
            : undefined;
      if (
        (projectName === undefined || projectName === "") &&
        (sourceDate === undefined || sourceDate === "")
      ) {
        return entry;
      }
      return {
        ...entry,
        ...(projectName !== undefined && projectName !== ""
          ? { projectName }
          : {}),
        ...(sourceDate !== undefined && sourceDate !== ""
          ? { sourceDate }
          : {}),
      };
    });
  }

  listHotCache(
    scopes: readonly string[],
    options?: { includeInactive?: boolean; now?: number },
  ): MemoryCacheEntry[] {
    if (scopes.length === 0) {
      return [];
    }
    const now = options?.now ?? Date.now();
    const placeholders = scopes.map(() => "?").join(", ");
    const statusClause =
      options?.includeInactive === true
        ? ""
        : " AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)";
    const params: SQLInputValue[] =
      options?.includeInactive === true ? [...scopes] : [...scopes, now];
    const rows = this.#db
      .prepare(
        `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                status, superseded_by, created_at, updated_at, expires_at
         FROM hot_cache
         WHERE scope IN (${placeholders})${statusClause}
         ORDER BY hit_count DESC, updated_at DESC`,
      )
      .all(...params)
      .map((row) => readCache(row));
    return this.#enrichHotCache(rows.map(parseCacheRow), scopes);
  }

  setHotCache(scope: string, input: HotCacheInput): MemoryCacheEntry {
    const key = input.key.trim().slice(0, 120);
    const { text: value } = redactEventText(input.value.trim());
    if (!key) {
      throw new Error("Cache key is required");
    }
    if (!value) {
      throw new Error("Cache value is required");
    }
    const now = input.now ?? Date.now();
    const id = `hc_${randomUUID().slice(0, 12)}`;
    const sourceIds = (input.sourceEventIds ?? []).filter(
      (n) => Number.isSafeInteger(n) && n > 0,
    );

    this.#db.exec("BEGIN");
    try {
      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE scope = ? AND cache_key = ? AND status = 'active'`,
        )
        .run(id, now, scope, key);

      this.#db
        .prepare(
          `INSERT INTO hot_cache (
            id, scope, cache_key, value, source_event_ids,
            hit_count, status, superseded_by, created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, 0, 'active', NULL, ?, ?, ?)`,
        )
        .run(
          id,
          scope,
          key,
          value.slice(0, 2000),
          JSON.stringify(sourceIds),
          now,
          now,
          input.expiresAt ?? null,
        );
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    const row = requiredRow(
      this.#db
        .prepare(
          `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                status, superseded_by, created_at, updated_at, expires_at
         FROM hot_cache WHERE id = ?`,
        )
        .get(id),
      readCache,
    );
    const parsed = parseCacheRow(row);
    return this.#enrichHotCache([parsed], [scope])[0] ?? parsed;
  }

  invalidateHotCache(scopes: readonly string[], id: string): boolean {
    if (scopes.length === 0) {
      return false;
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const result = this.#db
      .prepare(
        `UPDATE hot_cache
         SET status = 'invalidated', updated_at = ?
         WHERE id = ? AND scope IN (${placeholders}) AND status = 'active'`,
      )
      .run(Date.now(), id, ...scopes);
    return Number(result.changes) > 0;
  }

  restoreHotCache(
    scopes: readonly string[],
    id: string,
    options?: { now?: number },
  ): MemoryCacheEntry | null {
    const cleanId = id.trim();
    if (scopes.length === 0 || !cleanId) {
      return null;
    }
    const now = options?.now ?? Date.now();
    const placeholders = scopes.map(() => "?").join(", ");

    this.#db.exec("BEGIN");
    try {
      const target = optionalRow(
        this.#db
          .prepare(
            `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                  status, superseded_by, created_at, updated_at, expires_at
           FROM hot_cache
           WHERE id = ? AND scope IN (${placeholders})`,
          )
          .get(cleanId, ...scopes),
        readCache,
      );

      if (
        !target ||
        (target.status !== "invalidated" && target.status !== "superseded")
      ) {
        this.#db.exec("ROLLBACK");
        return null;
      }

      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE scope = ? AND cache_key = ? AND status = 'active' AND id != ?`,
        )
        .run(target.id, now, target.scope, target.cache_key, target.id);

      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'active',
               superseded_by = NULL,
               expires_at = CASE
                 WHEN expires_at IS NOT NULL AND expires_at <= ? THEN NULL
                 ELSE expires_at
               END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, target.id);

      this.#db.exec("COMMIT");
      const updated = requiredRow(
        this.#db
          .prepare(
            `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                  status, superseded_by, created_at, updated_at, expires_at
           FROM hot_cache WHERE id = ?`,
          )
          .get(target.id),
        readCache,
      );
      return this.#enrichHotCache([parseCacheRow(updated)], scopes)[0] ?? null;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  recordHotCacheHits(ids: readonly string[]): void {
    if (ids.length === 0) {
      return;
    }
    const stmt = this.#db.prepare(
      "UPDATE hot_cache SET hit_count = hit_count + 1 WHERE id = ?",
    );
    for (const id of ids) {
      stmt.run(id);
    }
  }
}
