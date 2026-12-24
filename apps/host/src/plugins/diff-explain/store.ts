import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DiffExplainLayer,
  DiffExplainReport,
} from "@yuki/client-contracts";

interface ExplainRow {
  id: string;
  task_id: string;
  directory_id: string;
  base_ref: string;
  head_sha: string;
  overview: string;
  layers_json: string;
  created_at: number;
  updated_at: number;
}

function parseLayers(raw: string): DiffExplainLayer[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: DiffExplainLayer[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item))
        continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.id !== "string" ||
        typeof obj.title !== "string" ||
        typeof obj.summary !== "string" ||
        !Array.isArray(obj.files)
      )
        continue;
      const files = obj.files
        .filter(
          (f): f is Record<string, unknown> =>
            typeof f === "object" && f !== null && !Array.isArray(f),
        )
        .filter((f) => typeof f.path === "string")
        .map((f) => ({
          path: String(f.path),
          role: typeof f.role === "string" ? f.role : "",
          plus: typeof f.plus === "number" ? f.plus : 0,
          minus: typeof f.minus === "number" ? f.minus : 0,
        }));
      out.push({
        id: obj.id,
        title: obj.title,
        summary: obj.summary,
        files,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Isolated SQLite store for `yuki.diff-explain`, caching logical layers and per-file
 * viewed status keyed by `(taskId, directoryId, baseRef, headSha)`.
 */
export class DiffExplainStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS diff_explain_reports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        overview TEXT NOT NULL,
        layers_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(task_id, directory_id, base_ref, head_sha)
      );
      CREATE INDEX IF NOT EXISTS idx_diff_explain_reports_task
        ON diff_explain_reports(task_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS diff_explain_viewed (
        task_id TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        file_path TEXT NOT NULL,
        viewed_at INTEGER NOT NULL,
        PRIMARY KEY(task_id, directory_id, base_ref, head_sha, file_path)
      );
    `);
  }

  getViewedFiles(
    taskId: string,
    directoryId: string,
    baseRef: string,
    headSha: string,
  ): string[] {
    const rows = this.#db
      .prepare(
        `SELECT file_path FROM diff_explain_viewed
          WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ?
          ORDER BY file_path ASC`,
      )
      .all(taskId, directoryId, baseRef, headSha) as unknown as {
      file_path: string;
    }[];
    return rows.map((r) => r.file_path);
  }

  setFileViewed(input: {
    taskId: string;
    directoryId: string;
    baseRef: string;
    headSha: string;
    path: string;
    viewed: boolean;
    now?: number;
  }): string[] {
    if (input.viewed) {
      this.#db
        .prepare(
          `INSERT INTO diff_explain_viewed (
             task_id, directory_id, base_ref, head_sha, file_path, viewed_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id, directory_id, base_ref, head_sha, file_path)
           DO UPDATE SET viewed_at = excluded.viewed_at`,
        )
        .run(
          input.taskId,
          input.directoryId,
          input.baseRef,
          input.headSha,
          input.path,
          input.now ?? Date.now(),
        );
    } else {
      this.#db
        .prepare(
          `DELETE FROM diff_explain_viewed
            WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ? AND file_path = ?`,
        )
        .run(
          input.taskId,
          input.directoryId,
          input.baseRef,
          input.headSha,
          input.path,
        );
    }
    return this.getViewedFiles(
      input.taskId,
      input.directoryId,
      input.baseRef,
      input.headSha,
    );
  }

  findReport(
    taskId: string,
    directoryId: string,
    baseRef: string,
    headSha: string,
  ): DiffExplainReport | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM diff_explain_reports
          WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ?`,
      )
      .get(taskId, directoryId, baseRef, headSha) as ExplainRow | undefined;
    return row ? this.#hydrate(row, true) : null;
  }

  latestReport(taskId: string, directoryId?: string): DiffExplainReport | null {
    const row = (
      directoryId
        ? this.#db
            .prepare(
              `SELECT * FROM diff_explain_reports
                WHERE task_id = ? AND directory_id = ?
                ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(taskId, directoryId)
        : this.#db
            .prepare(
              `SELECT * FROM diff_explain_reports
                WHERE task_id = ?
                ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(taskId)
    ) as ExplainRow | undefined;
    return row ? this.#hydrate(row, true) : null;
  }

  saveReport(input: {
    taskId: string;
    directoryId: string;
    baseRef: string;
    headSha: string;
    overview: string;
    layers: readonly DiffExplainLayer[];
    now?: number;
  }): DiffExplainReport {
    const now = input.now ?? Date.now();
    const existing = this.#db
      .prepare(
        `SELECT id, created_at FROM diff_explain_reports
          WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ?`,
      )
      .get(input.taskId, input.directoryId, input.baseRef, input.headSha) as
      | { id: string; created_at: number }
      | undefined;
    const id = existing?.id ?? randomUUID();
    const createdAt = existing?.created_at ?? now;

    this.#db
      .prepare(
        `INSERT INTO diff_explain_reports (
           id, task_id, directory_id, base_ref, head_sha, overview, layers_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, directory_id, base_ref, head_sha) DO UPDATE SET
           overview = excluded.overview,
           layers_json = excluded.layers_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.taskId,
        input.directoryId,
        input.baseRef,
        input.headSha,
        input.overview,
        JSON.stringify([...input.layers]),
        createdAt,
        now,
      );

    const row = this.#db
      .prepare("SELECT * FROM diff_explain_reports WHERE id = ?")
      .get(id) as unknown as ExplainRow;
    return this.#hydrate(row, false);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #hydrate(row: ExplainRow, cached: boolean): DiffExplainReport {
    return {
      id: row.id,
      taskId: row.task_id,
      directoryId: row.directory_id,
      baseRef: row.base_ref,
      headSha: row.head_sha,
      overview: row.overview,
      layers: parseLayers(row.layers_json),
      viewedFiles: this.getViewedFiles(
        row.task_id,
        row.directory_id,
        row.base_ref,
        row.head_sha,
      ),
      cached,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
