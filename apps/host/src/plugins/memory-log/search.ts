import {
  sqlNumber,
  sqlText,
  sqlNullableText,
  rowOf,
} from "@yuki/host-core/store";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { MemorySearchHit } from "@yuki/client-contracts";

const readRankedEvent = rowOf({
  rank_bm25: sqlNumber,
  id: sqlNumber,
  session_id: sqlText,
  scope: sqlText,
  project_name: sqlNullableText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  content: sqlText,
  session_title: sqlText,
});
const readEvent = rowOf({
  id: sqlNumber,
  session_id: sqlText,
  scope: sqlText,
  project_name: sqlNullableText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  content: sqlText,
  session_title: sqlText,
});

export interface SearchOptions {
  limit?: number;
  role?: string;
  kind?: string;
  sessionId?: string;
}

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const MAX_OR_QUERY_TERMS = 12;

type RawEventSelect = ReturnType<typeof readEvent>;

type RawRankedEventSelect = ReturnType<typeof readRankedEvent>;

function buildFtsMatchTokens(query: string): string {
  const parts = query
    .trim()
    .split(/\s+/u)
    .map((part) => part.replaceAll('"', "").trim())
    .filter((part) => part.length > 0);
  return parts.map((part) => `"${part}"`).join(" ");
}

const SEARCH_OR_EN_STOPWORDS = new Set(
  "a an and are as at be been being but by can could did do does for from had has have help how if in into is it its may might not of on or our please should that the their them then there these they this those to was we were what when where which who whom why will with would you your".split(
    " ",
  ),
);

const SEARCH_OR_ZH_STOPWORDS = new Set(
  "的 了 吗 呢 啊 吧 呀 在 是 有 和 与 跟 或 把 被 给 让 从 到 对 向 于 我 你 他 她 它 我们 你们 他们 这个 那个 这些 那些 什么 怎么 怎么样 如何 为什么 哪里 哪儿 哪个 哪些 帮我 帮忙 请问 一下 看一下 查一下 找一下 看下 查下 找下 可以 能否 是不是 有没有".split(
    " ",
  ),
);

const SEARCH_OR_CJK_PARTICLE_SPLIT =
  /(?:帮我查一下|帮我看一下|帮我找一下|查一下|看一下|找一下|帮我|请问|为什么|怎么样|怎么|如何|什么|哪个|哪些|哪里|的|了|吗|呢|啊|吧|和|与|或|在|是|把|被)/gu;
const TRIM_TERM_PUNCT =
  /^[()[\]{}<>'`“”‘’?!？！.。:：]+|[()[\]{}<>'`“”‘’?!？！.。:：]+$/gu;

function extractSearchOrTerms(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of query
    .replaceAll('"', "")
    .trim()
    .split(/[\s,，、;；|]+/u)) {
    const chunks = hasCjk(raw)
      ? (raw.match(
          /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|[^\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/gu,
        ) ?? [raw])
      : [raw];
    for (const chunk of chunks) {
      const cleaned = chunk.replace(TRIM_TERM_PUNCT, "").trim();
      const parts = hasCjk(cleaned)
        ? cleaned.split(SEARCH_OR_CJK_PARTICLE_SPLIT)
        : [cleaned];
      for (const part of parts) {
        const term = part.trim();
        if (!term || !/[\p{L}\p{N}]/u.test(term)) {
          continue;
        }
        const lower = term.toLowerCase();
        if (
          hasCjk(term)
            ? [...term].length < 2 || SEARCH_OR_ZH_STOPWORDS.has(term)
            : term.length < 2 || SEARCH_OR_EN_STOPWORDS.has(lower)
        ) {
          continue;
        }
        if (!seen.has(lower)) {
          seen.add(lower);
          out.push(term);
          if (out.length >= MAX_OR_QUERY_TERMS) {
            return out;
          }
        }
      }
    }
  }
  return out;
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(text);
}

export function makeSnippet(
  content: string,
  query: string,
  maxLen = 240,
): string {
  const clean = content.replaceAll(/\s+/gu, " ").trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  const terms = query
    .trim()
    .toLowerCase()
    .split(/[\s,，、;；|]+/u)
    .filter((t) => t.length > 0);
  const lower = clean.toLowerCase();
  let hitIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) {
      hitIdx = idx;
    }
  }
  if (hitIdx < 0) {
    return `${clean.slice(0, maxLen)}…`;
  }
  const start = Math.max(0, hitIdx - 60);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

/**
 * Dual-index FTS5 search (`unicode61` for code/English tokens + `trigram` for Chinese/substrings,
 * with safe parameterized `LIKE` fallback for 1-2 character CJK queries).
 */
export function search(
  db: DatabaseSync,
  scopes: readonly string[],
  query: string,
  options?: SearchOptions,
): MemorySearchHit[] {
  const trimmed = query.trim();
  if (scopes.length === 0 || !trimmed) {
    return [];
  }
  const limit = Math.max(
    1,
    Math.min(options?.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT),
  );
  const scopePlaceholders = scopes.map(() => "?").join(", ");
  const extraFilters: string[] = [];
  const extraParams: SQLInputValue[] = [];
  if (options?.role !== undefined && options?.role !== "") {
    extraFilters.push("e.role = ?");
    extraParams.push(options.role);
  }
  if (options?.kind !== undefined && options?.kind !== "") {
    extraFilters.push("e.kind = ?");
    extraParams.push(options.kind);
  }
  if (options?.sessionId !== undefined && options?.sessionId !== "") {
    extraFilters.push("e.session_id = ?");
    extraParams.push(options.sessionId);
  }
  const extraSql =
    extraFilters.length > 0 ? ` AND ${extraFilters.join(" AND ")}` : "";

  const hits = new Map<number, MemorySearchHit>();
  const addRows = (rows: readonly RawEventSelect[]): void => {
    for (const row of rows) {
      if (hits.has(row.id)) {
        continue;
      }
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      hits.set(row.id, {
        eventId: row.id,
        sessionId: row.session_id,
        scope: row.scope,
        ...(projectName !== undefined && projectName !== ""
          ? { projectName }
          : {}),
        seq: row.seq,
        ts: row.ts,
        role: row.role,
        kind: row.kind,
        toolName: row.tool_name,
        sessionTitle: row.session_title,
        snippet: makeSnippet(row.content, trimmed),
      });
    }
  };

  const eventCols = `e.id, e.session_id, s.scope, s.project_name, e.seq, e.ts,
      e.role, e.kind, e.tool_name, e.content, s.title AS session_title`;
  const baseWhere = `s.scope IN (${scopePlaceholders}) AND s.archived = 0 AND s.deleted = 0${extraSql}`;

  const queryFts = (
    table: "events_fts_u61" | "events_fts_tri",
    matchExpr: string,
    rowLimit: number,
  ): RawRankedEventSelect[] => {
    if (!matchExpr) {
      return [];
    }
    try {
      return db
        .prepare(
          `SELECT ${eventCols}, bm25(${table}) AS rank_bm25
             FROM ${table} f
             JOIN events e ON e.id = f.rowid
             JOIN sessions s ON s.id = e.session_id
             WHERE ${table} MATCH ? AND ${baseWhere}
             ORDER BY rank_bm25 ASC, e.ts DESC
             LIMIT ?`,
        )
        .all(matchExpr, ...scopes, ...extraParams, rowLimit)
        .map((row) => readRankedEvent(row));
    } catch {
      return [];
    }
  };

  const queryLike = (
    terms: readonly string[],
    rowLimit: number,
  ): RawEventSelect[] => {
    if (terms.length === 0) {
      return [];
    }
    const clauses = terms
      .map(
        () =>
          String.raw`(e.content LIKE ? ESCAPE '\' OR COALESCE(e.tool_name, '') LIKE ? ESCAPE '\')`,
      )
      .join(" OR ");
    const likeParams = terms.flatMap((term) => {
      const pat = `%${term.replaceAll(/[%_\\]/gu, String.raw`\$&`)}%`;
      return [pat, pat];
    });
    return db
      .prepare(
        `SELECT ${eventCols}
           FROM events e
           JOIN sessions s ON s.id = e.session_id
           WHERE (${clauses}) AND ${baseWhere}
           ORDER BY e.ts DESC
           LIMIT ?`,
      )
      .all(...likeParams, ...scopes, ...extraParams, rowLimit)
      .map((row) => readEvent(row));
  };

  const ftsQuery = buildFtsMatchTokens(trimmed);
  addRows(queryFts("events_fts_u61", ftsQuery, limit));
  if (trimmed.length >= 3 && hits.size < limit) {
    addRows(queryFts("events_fts_tri", ftsQuery, limit));
  }

  // Multi-word FTS5 OR fallback when strict AND returns fewer than `limit` hits:
  // filter stopwords, run OR across u61 + trigram (+ bounded 2-char CJK LIKE), and re-rank.
  const orTerms = hits.size < limit ? extractSearchOrTerms(trimmed) : [];
  if (orTerms.length >= 2) {
    const candidateLimit = Math.min(Math.max(limit * 4, 40), 200);
    const orCandidates = new Map<
      number,
      { row: RawEventSelect; bestBm25: number }
    >();
    const collect = (
      rows: readonly (RawEventSelect & { rank_bm25?: number })[],
    ): void => {
      for (const row of rows) {
        if (hits.has(row.id)) {
          continue;
        }
        const bm25Value =
          typeof row.rank_bm25 === "number" && Number.isFinite(row.rank_bm25)
            ? row.rank_bm25
            : 0;
        const prev = orCandidates.get(row.id);
        if (!prev) {
          orCandidates.set(row.id, { row, bestBm25: bm25Value });
        } else if (bm25Value < prev.bestBm25) {
          prev.bestBm25 = bm25Value;
        }
      }
    };

    collect(
      queryFts(
        "events_fts_u61",
        orTerms.map((t) => `"${t}"`).join(" OR "),
        candidateLimit,
      ),
    );
    const triTerms = orTerms.filter((t) => [...t].length >= 3);
    if (triTerms.length > 0) {
      collect(
        queryFts(
          "events_fts_tri",
          triTerms.map((t) => `"${t}"`).join(" OR "),
          candidateLimit,
        ),
      );
    }
    collect(
      queryLike(
        orTerms.filter((t) => hasCjk(t) && [...t].length === 2).slice(0, 4),
        candidateLimit,
      ),
    );

    if (orCandidates.size > 0) {
      const lowerTerms = orTerms.map((t) => t.toLowerCase());
      let maxTs = 0;
      for (const { row } of orCandidates.values()) {
        if (row.ts > maxTs) {
          maxTs = row.ts;
        }
      }
      const scored: { row: RawEventSelect; score: number }[] = [];
      for (const { row, bestBm25 } of orCandidates.values()) {
        const haystack = `${row.content}\n${row.tool_name ?? ""}`.toLowerCase();
        let matched = 0;
        for (const term of lowerTerms) {
          if (haystack.includes(term)) {
            matched += 1;
          }
        }
        const rawBm25 = Math.max(0, -bestBm25);
        const bm25Norm = rawBm25 / (rawBm25 + 5);
        const ageDays = Math.max(0, (maxTs - row.ts) / 86_400_000);
        const freshnessNorm = 1 / (1 + ageDays / 30);
        scored.push({
          row,
          score:
            Math.max(1, matched) * 100 + bm25Norm * 30 + freshnessNorm * 15,
        });
      }
      scored.sort(
        (a, b) =>
          b.score - a.score || b.row.ts - a.row.ts || b.row.id - a.row.id,
      );
      addRows(
        scored.slice(0, Math.max(0, limit - hits.size)).map((item) => item.row),
      );
    }
  }

  // Short CJK queries (<3 chars) or partial identifier matches need LIKE fallback.
  if (hits.size < limit && (hasCjk(trimmed) || hits.size === 0)) {
    addRows(queryLike([trimmed], limit));
  }

  return [...hits.values()].slice(0, limit);
}
