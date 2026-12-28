import {
  sqlText,
  sqlNullableText,
  sqlNumber,
  rowOf,
  optionalRow,
  requiredRow,
} from "@yuki/host-core/store";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CodeReviewFinding,
  CodeReviewFindingSeverity,
  CodeReviewFindingStatus,
  CodeReviewReport,
  CodeReviewStep,
} from "@yuki/client-contracts";
import { reviewSteps } from "./guide";

const readReport = rowOf({
  id: sqlText,
  task_id: sqlText,
  directory_id: sqlText,
  base_ref: sqlText,
  head_sha: sqlText,
  reviewer_label: sqlText,
  reviewer_model: sqlNullableText,
  summary: sqlText,
  standards_used_json: sqlText,
  guide_json: sqlText,
  complete: sqlNumber,
  created_at: sqlNumber,
  updated_at: sqlNumber,
});
const readExistingReport = rowOf({
  id: sqlText,
  created_at: sqlNumber,
  complete: sqlNumber,
});
const readFinding = rowOf({
  id: sqlText,
  report_id: sqlText,
  file_path: sqlText,
  line_start: sqlNumber,
  line_end: sqlNumber,
  side: sqlText,
  severity: sqlText,
  category: sqlText,
  title: sqlText,
  body: sqlText,
  suggestion: sqlNullableText,
  rule_ref: sqlNullableText,
  status: sqlText,
  created_at: sqlNumber,
});

type ReportRow = ReturnType<typeof readReport>;

type FindingRow = ReturnType<typeof readFinding>;

export interface NewCodeReviewFinding {
  filePath: string;
  lineStart: number;
  lineEnd: number;
  side: "new" | "old";
  severity: CodeReviewFindingSeverity;
  category: string;
  title: string;
  body: string;
  suggestion?: string;
  ruleRef?: string;
}

function parseArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toFinding(row: FindingRow): CodeReviewFinding {
  return {
    id: row.id,
    reportId: row.report_id,
    filePath: row.file_path,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    side: row.side === "old" ? "old" : "new",
    severity:
      row.severity === "high" ||
      row.severity === "medium" ||
      row.severity === "low" ||
      row.severity === "info"
        ? row.severity
        : "info",
    category: row.category,
    title: row.title,
    body: row.body,
    ...(row.suggestion !== null && row.suggestion !== ""
      ? { suggestion: row.suggestion }
      : {}),
    ...(row.rule_ref !== null && row.rule_ref !== ""
      ? { ruleRef: row.rule_ref }
      : {}),
    status:
      row.status === "dismissed" || row.status === "applied"
        ? row.status
        : "open",
    createdAt: row.created_at,
  };
}

/**
 * Isolated SQLite store for `yuki.code-review`, keyed by `(taskId, directoryId, baseRef, headSha)`.
 */
export class CodeReviewStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS code_review_reports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        reviewer_label TEXT NOT NULL,
        reviewer_model TEXT,
        summary TEXT NOT NULL,
        standards_used_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(task_id, directory_id, base_ref, head_sha)
      );
      CREATE INDEX IF NOT EXISTS idx_code_review_reports_task
        ON code_review_reports(task_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS code_review_findings (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL REFERENCES code_review_reports(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        side TEXT NOT NULL DEFAULT 'new',
        severity TEXT NOT NULL DEFAULT 'info',
        category TEXT NOT NULL DEFAULT 'general',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        suggestion TEXT,
        rule_ref TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_code_review_findings_report
        ON code_review_findings(report_id, file_path, line_start);
    `);
    // Existing reports may cover just one file. Keep them readable, but
    // require a fresh full review before reusing them.
    if (
      !this.#db
        .prepare(
          "SELECT 1 FROM pragma_table_info('code_review_reports') WHERE name = 'complete'",
        )
        .get()
    ) {
      this.#db.exec(
        "ALTER TABLE code_review_reports ADD COLUMN complete INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (
      !this.#db
        .prepare(
          "SELECT 1 FROM pragma_table_info('code_review_reports') WHERE name = 'guide_json'",
        )
        .get()
    ) {
      this.#db.exec(
        "ALTER TABLE code_review_reports ADD COLUMN guide_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
  }

  findReport(
    taskId: string,
    directoryId: string,
    baseRef: string,
    headSha: string,
    requireComplete = false,
  ): CodeReviewReport | null {
    const row = optionalRow(
      this.#db
        .prepare(
          `SELECT * FROM code_review_reports
          WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ?`,
        )
        .get(taskId, directoryId, baseRef, headSha),
      readReport,
    );
    if (requireComplete && row?.complete !== 1) {
      return null;
    }
    return row ? this.#hydrate(row, true) : null;
  }

  /** A task banner or local diff must never load a report over external PRs.
   * The colon in the reserved prefix is not valid in a Git ref. */
  latestReport(taskId: string, directoryId?: string): CodeReviewReport | null {
    const row = optionalRow(
      directoryId !== undefined && directoryId !== ""
        ? this.#db
            .prepare(
              `SELECT * FROM code_review_reports
                WHERE task_id = ? AND directory_id = ? AND base_ref NOT LIKE 'linked-pr:%'
                ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(taskId, directoryId)
        : this.#db
            .prepare(
              `SELECT * FROM code_review_reports
                WHERE task_id = ? AND base_ref NOT LIKE 'linked-pr:%'
                ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(taskId),
      readReport,
    );
    return row ? this.#hydrate(row, true) : null;
  }

  saveReport(input: {
    taskId: string;
    directoryId: string;
    baseRef: string;
    headSha: string;
    reviewerLabel: string;
    reviewerModel: string | null;
    summary: string;
    standardsUsed: readonly string[];
    guide?: readonly CodeReviewStep[];
    findings: readonly NewCodeReviewFinding[];
    complete: boolean;
    /** When reviewing a single file, replace only findings for this path and keep other files intact. */
    replaceFilePath?: string;
    now?: number;
  }): CodeReviewReport {
    const now = input.now ?? Date.now();
    const existing = optionalRow(
      this.#db
        .prepare(
          `SELECT id, created_at, complete FROM code_review_reports
          WHERE task_id = ? AND directory_id = ? AND base_ref = ? AND head_sha = ?`,
        )
        .get(input.taskId, input.directoryId, input.baseRef, input.headSha),
      readExistingReport,
    );

    const reportId = existing?.id ?? randomUUID();
    const createdAt = existing?.created_at ?? now;

    this.#db.exec("BEGIN");
    try {
      if (input.replaceFilePath !== undefined && existing?.complete === 1) {
        // A focused refresh replaces its findings, not the overall assessment.
        this.#db
          .prepare("UPDATE code_review_reports SET updated_at = ? WHERE id = ?")
          .run(now, reportId);
      } else {
        this.#db
          .prepare(
            `INSERT INTO code_review_reports (
             id, task_id, directory_id, base_ref, head_sha,
             reviewer_label, reviewer_model, summary, standards_used_json,
             created_at, updated_at, complete, guide_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id, directory_id, base_ref, head_sha) DO UPDATE SET
             complete = excluded.complete,
             reviewer_label = excluded.reviewer_label,
             reviewer_model = excluded.reviewer_model,
             summary = excluded.summary,
             standards_used_json = excluded.standards_used_json,
             guide_json = excluded.guide_json,
             updated_at = excluded.updated_at`,
          )
          .run(
            reportId,
            input.taskId,
            input.directoryId,
            input.baseRef,
            input.headSha,
            input.reviewerLabel,
            input.reviewerModel,
            input.summary,
            JSON.stringify([...input.standardsUsed]),
            createdAt,
            now,
            input.complete ? 1 : 0,
            JSON.stringify(input.guide ?? []),
          );
      }

      if (input.replaceFilePath !== undefined) {
        this.#db
          .prepare(
            "DELETE FROM code_review_findings WHERE report_id = ? AND file_path = ?",
          )
          .run(reportId, input.replaceFilePath);
      } else {
        this.#db
          .prepare("DELETE FROM code_review_findings WHERE report_id = ?")
          .run(reportId);
      }

      const insertFinding = this.#db.prepare(
        `INSERT INTO code_review_findings (
           id, report_id, file_path, line_start, line_end, side,
           severity, category, title, body, suggestion, rule_ref, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      );
      for (const finding of input.findings) {
        insertFinding.run(
          randomUUID(),
          reportId,
          finding.filePath,
          finding.lineStart,
          finding.lineEnd,
          finding.side,
          finding.severity,
          finding.category,
          finding.title,
          finding.body,
          finding.suggestion ?? null,
          finding.ruleRef ?? null,
          now,
        );
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    const saved = requiredRow(
      this.#db
        .prepare("SELECT * FROM code_review_reports WHERE id = ?")
        .get(reportId),
      readReport,
    );
    return this.#hydrate(saved, false);
  }

  setFindingStatus(
    findingId: string,
    status: CodeReviewFindingStatus,
  ): CodeReviewFinding | null {
    const result = this.#db
      .prepare("UPDATE code_review_findings SET status = ? WHERE id = ?")
      .run(status, findingId);
    if (result.changes === 0) {
      return null;
    }
    const row = optionalRow(
      this.#db
        .prepare("SELECT * FROM code_review_findings WHERE id = ?")
        .get(findingId),
      readFinding,
    );
    return row ? toFinding(row) : null;
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#db.close();
  }

  #hydrate(row: ReportRow, cached: boolean): CodeReviewReport {
    const findings = this.#db
      .prepare(
        `SELECT * FROM code_review_findings
            WHERE report_id = ?
            ORDER BY file_path ASC, line_start ASC, rowid ASC`,
      )
      .all(row.id)
      .map((finding) => readFinding(finding))
      .map((item) => toFinding(item));
    return {
      id: row.id,
      taskId: row.task_id,
      directoryId: row.directory_id,
      baseRef: row.base_ref,
      headSha: row.head_sha,
      reviewerLabel: row.reviewer_label,
      reviewerModel: row.reviewer_model,
      summary: row.summary,
      standardsUsed: parseArray(row.standards_used_json).filter(
        (item): item is string => typeof item === "string",
      ),
      guide: reviewSteps(parseArray(row.guide_json)),
      complete: row.complete === 1,
      findings,
      cached,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
