import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TriageCandidate, TriageReport } from "@yuki/client-contracts";

interface TriageRow {
  id: string;
  scope_key: string;
  project_id: string | null;
  scanned_tasks: number;
  summary: string;
  candidates_json: string;
  created_at: number;
}

function parseCandidates(raw: string): TriageCandidate[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TriageCandidate[]) : [];
  } catch {
    return [];
  }
}

/** Isolated SQLite store for `yuki.triage` read-only triage reports. */
export class TriageStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS triage_reports (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL UNIQUE,
        project_id TEXT,
        scanned_tasks INTEGER NOT NULL,
        summary TEXT NOT NULL,
        candidates_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `);
  }

  latest(projectId?: string): TriageReport | null {
    const scopeKey = projectId ?? "*";
    const row = this.#db
      .prepare("SELECT * FROM triage_reports WHERE scope_key = ?")
      .get(scopeKey) as TriageRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      scannedTasks: row.scanned_tasks,
      summary: row.summary,
      candidates: parseCandidates(row.candidates_json),
      createdAt: row.created_at,
    };
  }

  save(input: {
    projectId: string | null;
    scannedTasks: number;
    summary: string;
    candidates: readonly TriageCandidate[];
    now?: number;
  }): TriageReport {
    const now = input.now ?? Date.now();
    const scopeKey = input.projectId ?? "*";
    const id = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO triage_reports (
           id, scope_key, project_id, scanned_tasks, summary, candidates_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           id = excluded.id,
           scanned_tasks = excluded.scanned_tasks,
           summary = excluded.summary,
           candidates_json = excluded.candidates_json,
           created_at = excluded.created_at`,
      )
      .run(
        id,
        scopeKey,
        input.projectId,
        input.scannedTasks,
        input.summary,
        JSON.stringify([...input.candidates]),
        now,
      );
    return {
      id,
      projectId: input.projectId,
      scannedTasks: input.scannedTasks,
      summary: input.summary,
      candidates: [...input.candidates],
      createdAt: now,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
