import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export const PRECHECK_MAX_TERM_DF = 5;
export const PRECHECK_ULTRA_RARE_MAX_DF = 2;
export const PRECHECK_DEFAULT_EXCLUDE_RECENT = 10;
export const PRECHECK_DEFAULT_MAX_CLUES = 3;
export const PRECHECK_DEFAULT_MAX_TOKENS = 400;

const MAX_QUERY_SCAN_CHARS = 2000;
const MAX_CANDIDATE_TERMS = 16;
const MAX_SHORT_CJK_TERMS = 2;
const MAX_SNIPPET_CHARS = 180;
const MIN_SNIPPET_CHARS = 24;

const PRECHECK_HEADER =
  "Historical clues (call memory_read with session_id + around_seq to read full original text if relevant):";

export interface PrecheckOptions {
  /** Authorized scopes already resolved and enforced by the host. */
  scopes: readonly string[];
  /** Current user turn text. */
  query: string;
  /** Current active conversation session ID (`conv:<id>`), if any. */
  currentSessionId?: string | null;
  /** Current trigger host message ID (`events.source_id` for `source_table = 'message'`). */
  excludeMessageId?: string | null;
  /** Number of most recent events in `currentSessionId` to exclude (default 10). */
  excludeRecent?: number;
  /** Maximum number of clues to emit (default 3). */
  maxClues?: number;
  /** Approximate token budget for the formatted output (default 400). */
  maxTokens?: number;
}

export interface ExtractedTerm {
  /** Term text used for FTS5/LIKE lookup. */
  term: string;
  /** Lowercased normalized key used for deduplication. */
  normalized: string;
  /** Start offset in the scanned query string (inclusive). */
  start: number;
  /** End offset in the scanned query string (exclusive). */
  end: number;
  /** High-distinctiveness entity eligible for the ultra-rare (<= 2 events) threshold. */
  isEntity: boolean;
  /** Query lookup strategy. */
  mode: "u61" | "tri" | "like";
  /** Optional fallback sub-windows when a longer CJK phrase returns 0 hits. */
  subTerms?: readonly ExtractedTerm[];
}

export interface PrecheckClue {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  sessionTitle: string;
  snippet: string;
  originalLength: number;
  truncated: boolean;
  matchedTerms: readonly string[];
  focus?: string;
  score: number;
}

export interface PrecheckResult {
  clues: readonly PrecheckClue[];
  text: string;
  estimatedTokens: number;
  recallCueDetected: boolean;
}

const EMPTY_RESULT: PrecheckResult = {
  clues: [],
  text: "",
  estimatedTokens: 0,
  recallCueDetected: false,
};

const RECALL_CUE_ZH: readonly string[] = [
  "上次",
  "之前",
  "以前",
  "曾经",
  "早先",
  "先前",
  "早前",
  "当初",
  "当时",
  "那次",
  "那天",
  "上周",
  "上个月",
  "去年",
  "前几天",
  "前阵子",
  "记得",
  "忘了",
  "忘记",
  "回忆",
  "回想",
  "聊过",
  "提过",
  "说过",
  "讲过",
  "讨论过",
  "商量过",
  "定过",
  "约定过",
  "写过",
  "改过",
  "修过",
  "做过",
  "踩过",
  "遇到过",
  "碰过",
  "排查过",
  "测过",
  "跑过",
  "历史",
  "原话",
  "旧版",
  "老版本",
];

const RECALL_CUE_EN_PATTERN =
  /\b(?:remember|recall|earlier|previously|last\s+time|before|ago|used\s+to|back\s+when|we\s+(?:discussed|talked|agreed|decided)|mentioned|what\s+did\s+we|how\s+did\s+we|previous|history)\b/iu;

const ENGLISH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "have",
  "been",
  "will",
  "would",
  "could",
  "should",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "why",
  "how",
  "about",
  "into",
  "onto",
  "over",
  "under",
  "your",
  "yours",
  "their",
  "theirs",
  "there",
  "here",
  "then",
  "than",
  "also",
  "just",
  "only",
  "very",
  "more",
  "most",
  "some",
  "many",
  "much",
  "other",
  "others",
  "such",
  "even",
  "still",
  "well",
  "good",
  "make",
  "made",
  "take",
  "took",
  "give",
  "gave",
  "find",
  "found",
  "know",
  "knew",
  "think",
  "thought",
  "want",
  "need",
  "look",
  "help",
  "please",
  "thanks",
  "thank",
  "hello",
  "sure",
  "okay",
  "yeah",
  "check",
  "show",
  "list",
  "read",
  "write",
  "edit",
  "update",
  "create",
  "delete",
  "remove",
  "start",
  "stop",
  "open",
  "close",
  "send",
  "test",
  "tests",
  "build",
  "run",
  "fix",
  "add",
  "use",
  "using",
  "used",
  "work",
  "working",
  "file",
  "files",
  "code",
  "line",
  "lines",
  "text",
  "data",
  "info",
  "item",
  "items",
  "part",
  "step",
  "turn",
  "same",
  "next",
  "last",
  "first",
  "second",
  "third",
  "follow",
  "project",
  "projects",
  "session",
  "sessions",
  "message",
  "messages",
  "chat",
  "task",
  "tasks",
  "agent",
  "model",
  "memory",
  "error",
  "errors",
  "issue",
  "issues",
  "problem",
  "question",
  "answer",
  "result",
  "output",
  "input",
  "status",
  "value",
  "name",
  "type",
  "time",
  "today",
  "yesterday",
  "tomorrow",
  "now",
  "true",
  "false",
  "null",
  "undefined",
  "const",
  "return",
  "function",
  "import",
  "export",
  "async",
  "await",
  "class",
  "interface",
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "void",
  "continue",
  "again",
  "preferences",
  "conventions",
  "decisions",
  "remember",
  "recall",
  "earlier",
  "previously",
  "before",
  "mentioned",
  "discussed",
  "talked",
  "agreed",
  "decided",
  "previous",
  "history",
  "does",
  "did",
  "doing",
  "done",
  "can",
  "cannot",
  "cant",
  "wont",
  "dont",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "has",
  "had",
  "was",
  "were",
  "are",
  "not",
  "but",
  "all",
  "any",
  "both",
  "each",
  "few",
  "our",
  "ours",
  "its",
  "his",
  "her",
  "she",
  "him",
  "you",
  "they",
  "them",
  "out",
  "off",
  "too",
  "try",
  "get",
  "got",
  "set",
  "put",
  "let",
  "see",
  "say",
  "said",
  "tell",
  "told",
  "ask",
  "asked",
  "keep",
  "kept",
  "still",
  "already",
  "always",
  "never",
  "maybe",
  "really",
  "actually",
  "currently",
  "recently",
]);

const CHINESE_STOPWORDS = new Set([
  ...RECALL_CUE_ZH,
  "我们",
  "你们",
  "他们",
  "它们",
  "自己",
  "大家",
  "什么",
  "怎么",
  "怎么样",
  "如何",
  "为什么",
  "哪里",
  "哪儿",
  "哪个",
  "哪些",
  "多少",
  "几个",
  "这个",
  "那个",
  "这些",
  "那些",
  "这里",
  "那里",
  "这边",
  "那边",
  "一下",
  "一个",
  "一些",
  "一点",
  "一种",
  "一起",
  "一样",
  "一直",
  "已经",
  "可以",
  "可能",
  "应该",
  "需要",
  "必须",
  "希望",
  "觉得",
  "认为",
  "知道",
  "明白",
  "理解",
  "确认",
  "检查",
  "看看",
  "看一下",
  "查一下",
  "找一下",
  "帮我",
  "帮忙",
  "请问",
  "谢谢",
  "好的",
  "可以吗",
  "行不行",
  "是不是",
  "有没有",
  "能不能",
  "要不要",
  "会不会",
  "没有",
  "不是",
  "不要",
  "不能",
  "不会",
  "不用",
  "没问题",
  "问题",
  "情况",
  "东西",
  "事情",
  "内容",
  "信息",
  "结果",
  "原因",
  "方案",
  "方法",
  "方式",
  "时候",
  "时间",
  "今天",
  "明天",
  "昨天",
  "现在",
  "目前",
  "刚才",
  "刚刚",
  "马上",
  "立刻",
  "然后",
  "接着",
  "另外",
  "此外",
  "或者",
  "以及",
  "因为",
  "所以",
  "如果",
  "但是",
  "不过",
  "虽然",
  "而且",
  "并且",
  "同时",
  "关于",
  "针对",
  "通过",
  "使用",
  "进行",
  "处理",
  "实现",
  "支持",
  "添加",
  "增加",
  "修改",
  "更新",
  "删除",
  "去掉",
  "保留",
  "继续",
  "开始",
  "结束",
  "完成",
  "测试",
  "运行",
  "执行",
  "查看",
  "搜索",
  "查询",
  "分析",
  "总结",
  "解释",
  "说明",
  "讨论",
  "聊聊",
  "说说",
  "告诉",
  "项目",
  "任务",
  "对话",
  "会话",
  "消息",
  "代码",
  "文件",
  "功能",
  "系统",
  "配置",
  "数据",
  "报错",
  "错误",
  "异常",
  "修复",
  "排查",
  "定位",
  "优化",
  "重构",
  "提交",
  "合并",
  "记录",
  "偏好",
  "规则",
  "约定",
  "部署",
  "文档",
  "命令",
  "进度",
  "状态",
  "细节",
  "结论",
]);

/** Common Chinese structural particles & multi-char filler phrases used to segment continuous CJK spans. */
const CJK_SPLIT_PATTERN =
  /(?:帮我|帮忙|请问|查一下|看一下|找一下|问一下|说一下|看下|查下|找下|问下|说下|告诉我|有没有|是不是|能不能|要不要|会不会|怎么样|为什么|怎么|如何|什么|哪些|哪个|哪里|这个|那个|这些|那些|我们|你们|他们|一下|讨论过|商量过|排查过|遇到过|约定过|上次|之前|以前|曾经|当时|那次|记得|忘记|忘了|聊过|提过|说过|讲过|写过|改过|修过|做过|讨论|看看|查看|检查|确认|告诉|关于|针对|通过|使用|进行|继续|开始|已经|可以|需要|应该|没有|不是|不要|不能|不会|但是|因为|所以|如果|然后|以及|或者|现在|目前|今天|昨天|明天|刚才|方案|方法|方式|问题|配置|报错|错误|命令|进度|状态|细节|结论|记录|历史|文档|部署|测试|修复|排查|的|了|吗|呢|啊|吧|呀|嘛|哦|把|被|给|让|和|与|跟|或|但|而|就|都|也|还|很|太|最|更|请)/gu;

const CJK_CHAR_PATTERN = /[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/u;

/** Detect whether the user query contains explicit historical recall cues. */
export function hasRecallCue(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) {
    return false;
  }
  for (const cue of RECALL_CUE_ZH) {
    if (trimmed.includes(cue)) {
      return true;
    }
  }
  return RECALL_CUE_EN_PATTERN.test(trimmed);
}

/** Conservative local token estimator for mixed CJK and ASCII text (0 model calls). */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_CHAR_PATTERN.test(ch)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.2 + other / 3.5);
}

function classifyAsciiEntity(
  raw: string,
  start: number,
  text: string,
  queryHasCjk: boolean,
): boolean {
  // Explicit structured symbols: issue/PR numbers, paths, snake/kebab/dot/colon identifiers.
  if (raw.startsWith("#") && /^#[0-9a-zA-Z_-]{2,}$/u.test(raw)) {
    return true;
  }
  if (/[_/:.-]/u.test(raw) && /[a-zA-Z0-9]/u.test(raw) && raw.length >= 3) {
    return true;
  }
  // CamelCase / PascalCase / internal uppercase (e.g. MemoryLogStore, iOS, LayerFS).
  if (/[a-z][A-Z]/u.test(raw) || /^[A-Z][a-z]+[A-Z]/u.test(raw)) {
    return true;
  }
  // ALL_CAPS acronyms/constants (length >= 3, e.g. FTS5, WAL, SQL, ADR, SSH).
  if (/^[A-Z][A-Z0-9]{2,}$/u.test(raw)) {
    return true;
  }
  // Mixed letters + digits or hex SHAs (e.g. v2, sha256, k8s, task404, 3ffcf808).
  if (
    (/[a-zA-Z]/u.test(raw) && /[0-9]/u.test(raw) && raw.length >= 3) ||
    /^[0-9a-f]{7,40}$/iu.test(raw)
  ) {
    return true;
  }
  // Capitalized proper noun (length >= 4): only when mid-sentence or embedded in CJK text,
  // avoiding false positives on ordinary English sentence-initial verbs/nouns (e.g. "Deploy ...").
  if (/^[A-Z][a-z]{3,}$/u.test(raw)) {
    const prev = text.slice(0, start).trimEnd();
    if (prev.length > 0 && !/[.!?。！？\n]$/u.test(prev)) {
      return true;
    }
    if (queryHasCjk && raw.length >= 4) {
      return true;
    }
  }
  return false;
}

function lookupModeFor(term: string): "u61" | "tri" | "like" {
  if (CJK_CHAR_PATTERN.test(term)) {
    return term.length >= 3 ? "tri" : "like";
  }
  if (term.startsWith("#") && term.length >= 3) {
    return "tri";
  }
  return "u61";
}

function buildCjkSubTerms(chunk: string, chunkStart: number): ExtractedTerm[] {
  const subs: ExtractedTerm[] = [];
  const seen = new Set<string>();
  const addSub = (sub: string, relStart: number): void => {
    if (sub.length < 3 || CHINESE_STOPWORDS.has(sub) || seen.has(sub)) {
      return;
    }
    seen.add(sub);
    subs.push({
      term: sub,
      normalized: sub,
      start: chunkStart + relStart,
      end: chunkStart + relStart + sub.length,
      isEntity: false,
      mode: "tri",
    });
  };
  // Prefer 4-char windows, then 3-char edge/sliding windows (bounded for latency).
  if (chunk.length >= 5) {
    for (let i = 0; i <= chunk.length - 4 && subs.length < 6; i += 2) {
      addSub(chunk.slice(i, i + 4), i);
    }
    addSub(chunk.slice(-4), chunk.length - 4);
  }
  if (chunk.length >= 4) {
    addSub(chunk.slice(0, 3), 0);
    addSub(chunk.slice(-3), chunk.length - 3);
  }
  return subs;
}

/**
 * Extract high-distinctiveness entities and candidate rare terms from a user turn.
 * Filters stopwords, slash commands, and noisy tokens while preserving character spans
 * so overlapping substrings never double-count toward the multi-term confidence gate.
 */
export function extractPrecheckTerms(
  query: string,
  globalLeader = false,
): ExtractedTerm[] {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.startsWith("/")) {
    return [];
  }
  const scanned = trimmed.slice(0, MAX_QUERY_SCAN_CHARS);
  // Match a link against a historical mention of its bare hostname.
  const text = globalLeader
    ? scanned.replaceAll(/https?:\/\/([a-z0-9.-]+)(?::\d+)?\/?/giu, "$1 ")
    : scanned;
  const queryHasCjk = CJK_CHAR_PATTERN.test(text);
  const terms: ExtractedTerm[] = [];
  const seen = new Set<string>();
  const quotedRanges: [number, number][] = [];

  const insideQuoted = (start: number, end: number): boolean =>
    quotedRanges.some(([qs, qe]) => start >= qs && end <= qe);

  const pushTerm = (candidate: ExtractedTerm): void => {
    if (terms.length >= MAX_CANDIDATE_TERMS) {
      return;
    }
    if (!candidate.term || !/[\p{L}\p{N}]/u.test(candidate.term)) {
      return;
    }
    if (seen.has(candidate.normalized)) {
      return;
    }
    seen.add(candidate.normalized);
    terms.push(candidate);
  };

  // 1. Explicitly quoted or backticked spans -> strong entities.
  const quotedPattern =
    /`([^`\r\n]{2,48})`|「([^」\r\n]{2,32})」|《([^》\r\n]{2,32})》|『([^』\r\n]{2,32})』|"([^"\r\n]{2,48})"/gu;
  for (const match of text.matchAll(quotedPattern)) {
    const raw = (
      match[1] ??
      match[2] ??
      match[3] ??
      match[4] ??
      match[5] ??
      ""
    ).trim();
    if (!raw) {
      continue;
    }
    const normalized = raw.toLowerCase();
    if (ENGLISH_STOPWORDS.has(normalized) || CHINESE_STOPWORDS.has(raw)) {
      continue;
    }
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    quotedRanges.push([matchStart, matchEnd]);
    const start = matchStart + 1;
    pushTerm({
      term: raw,
      normalized,
      start,
      end: start + raw.length,
      isEntity: true,
      mode: lookupModeFor(raw),
    });
  }

  // 2. ASCII / code / identifier / issue-number tokens.
  const asciiPattern =
    /(?:#[0-9a-zA-Z_-]{2,32}|#\d|[a-zA-Z0-9][a-zA-Z0-9_./:-]{1,63})/gu;
  for (const match of text.matchAll(asciiPattern)) {
    const rawMatched = match[0];
    const start = match.index;
    // Strip trailing sentence punctuation like `.` or `:` or `-`.
    const raw = rawMatched.replace(/[.:/-]+$/u, "");
    if (raw.length < 2) {
      continue;
    }
    if (insideQuoted(start, start + raw.length)) {
      continue;
    }
    // Ignore pure short numbers (e.g. "10", "2026") unless `#`-prefixed or >= 7 hex chars.
    if (/^\d+$/u.test(raw)) {
      continue;
    }
    const normalized = raw.toLowerCase();
    if (ENGLISH_STOPWORDS.has(normalized)) {
      continue;
    }
    const isEntity =
      (globalLeader && /^#\d$/u.test(raw)) ||
      classifyAsciiEntity(raw, start, text, queryHasCjk);
    // Short 2-char lowercase ASCII words are too noisy unless they are structured entities.
    if (raw.length < 3 && !isEntity) {
      continue;
    }
    pushTerm({
      term: raw,
      normalized,
      start,
      end: start + raw.length,
      isEntity,
      mode: lookupModeFor(raw),
    });
  }

  // 3. Chinese / CJK runs segmented on common particles and filler words.
  const cjkRunPattern = /[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]{2,}/gu;
  let shortCjkCount = 0;
  for (const runMatch of text.matchAll(cjkRunPattern)) {
    if (terms.length >= MAX_CANDIDATE_TERMS) {
      break;
    }
    const run = runMatch[0];
    const runStart = runMatch.index;
    if (insideQuoted(runStart, runStart + run.length)) {
      continue;
    }

    // Split the run by common particles/fillers while tracking exact offsets.
    let cursor = 0;
    const segments: { text: string; start: number }[] = [];
    for (const splitMatch of run.matchAll(CJK_SPLIT_PATTERN)) {
      const splitIndex = splitMatch.index;
      if (splitIndex > cursor) {
        segments.push({
          text: run.slice(cursor, splitIndex),
          start: runStart + cursor,
        });
      }
      cursor = splitIndex + splitMatch[0].length;
    }
    if (cursor < run.length) {
      segments.push({
        text: run.slice(cursor),
        start: runStart + cursor,
      });
    }

    for (const seg of segments) {
      if (terms.length >= MAX_CANDIDATE_TERMS) {
        break;
      }
      const chunk = seg.text;
      if (chunk.length < 2 || CHINESE_STOPWORDS.has(chunk)) {
        continue;
      }
      if (chunk.length === 2) {
        if (shortCjkCount >= MAX_SHORT_CJK_TERMS) {
          continue;
        }
        shortCjkCount += 1;
        pushTerm({
          term: chunk,
          normalized: chunk,
          start: seg.start,
          end: seg.start + chunk.length,
          isEntity: false,
          mode: "like",
        });
        continue;
      }
      const capped = chunk.slice(0, 12);
      const subTerms =
        capped.length > 4 ? buildCjkSubTerms(capped, seg.start) : undefined;
      pushTerm({
        term: capped,
        normalized: capped,
        start: seg.start,
        end: seg.start + capped.length,
        isEntity: false,
        mode: "tri",
        ...(subTerms && subTerms.length > 0 ? { subTerms } : {}),
      });
    }
  }

  return terms;
}

interface RawCandidateRow {
  id: number;
  session_id: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  content: string;
  has_full_text: number;
  session_title: string;
}

interface TermHit {
  term: ExtractedTerm;
  df: number;
}

function readNumberColumn(row: unknown, key: string): number | undefined {
  if (typeof row !== "object" || row === null || !(key in row)) {
    return undefined;
  }
  const value: unknown = Reflect.get(row, key);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseCandidateRow(row: unknown): RawCandidateRow | null {
  if (typeof row !== "object" || row === null) {
    return null;
  }
  const id: unknown = Reflect.get(row, "id");
  const sessionId: unknown = Reflect.get(row, "session_id");
  const scope: unknown = Reflect.get(row, "scope");
  const seq: unknown = Reflect.get(row, "seq");
  const ts: unknown = Reflect.get(row, "ts");
  const role: unknown = Reflect.get(row, "role");
  const kind: unknown = Reflect.get(row, "kind");
  const content: unknown = Reflect.get(row, "content");
  const hasFullText: unknown = Reflect.get(row, "has_full_text");
  const sessionTitle: unknown = Reflect.get(row, "session_title");
  if (
    typeof id !== "number" ||
    typeof sessionId !== "string" ||
    typeof scope !== "string" ||
    typeof seq !== "number" ||
    typeof ts !== "number" ||
    typeof role !== "string" ||
    typeof kind !== "string" ||
    typeof content !== "string" ||
    typeof hasFullText !== "number" ||
    typeof sessionTitle !== "string"
  ) {
    return null;
  }
  return {
    id,
    session_id: sessionId,
    scope,
    seq,
    ts,
    role,
    kind,
    content,
    has_full_text: hasFullText,
    session_title: sessionTitle,
  };
}

function parseCandidateRows(rows: readonly unknown[]): RawCandidateRow[] {
  const parsed: RawCandidateRow[] = [];
  for (const row of rows) {
    const item = parseCandidateRow(row);
    if (item !== null) {
      parsed.push(item);
    }
  }
  return parsed;
}

function buildFtsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function resolveSessionExclusion(
  db: DatabaseSync,
  currentSessionId: string | null,
  excludeMessageId: string | null,
  excludeRecent: number,
): { sql: string; params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (excludeMessageId !== null) {
    // Null-safe inequality so events with NULL source_table/source_id are preserved.
    clauses.push("(e.source_table IS NOT 'message' OR e.source_id IS NOT ?)");
    params.push(excludeMessageId);
  }

  if (currentSessionId !== null && excludeRecent > 0) {
    const offset = excludeRecent - 1;
    const triggerClause =
      excludeMessageId !== null
        ? " AND (source_table IS NOT 'message' OR source_id IS NOT ?)"
        : "";
    const baseParams: SQLInputValue[] =
      excludeMessageId !== null
        ? [currentSessionId, excludeMessageId]
        : [currentSessionId];

    // Prefer counting recent chat messages (`user_msg`/`assistant_msg`) so tool bursts
    // within recent turns never push the previous turn's messages outside the exclusion window.
    const hasChatMessages =
      db
        .prepare(
          `SELECT 1 AS ok
           FROM events
           WHERE session_id = ?
             AND kind IN ('user_msg', 'assistant_msg')${triggerClause}
           LIMIT 1`,
        )
        .get(...baseParams) !== undefined;

    const kindClause = hasChatMessages
      ? " AND kind IN ('user_msg', 'assistant_msg')"
      : "";

    const cutoffRow: unknown = db
      .prepare(
        `SELECT seq
         FROM events
         WHERE session_id = ?${kindClause}${triggerClause}
         ORDER BY seq DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(...baseParams, offset);
    const cutoffSeq = readNumberColumn(cutoffRow, "seq");

    if (cutoffSeq === undefined) {
      clauses.push("e.session_id != ?");
      params.push(currentSessionId);
    } else {
      clauses.push("NOT (e.session_id = ? AND e.seq >= ?)");
      params.push(currentSessionId, cutoffSeq);
    }
  }

  return {
    sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "",
    params,
  };
}

function lookupTermRows(
  db: DatabaseSync,
  term: ExtractedTerm,
  scopes: readonly string[],
  scopePlaceholders: string,
  exclusionSql: string,
  exclusionParams: readonly SQLInputValue[],
  limit: number,
): RawCandidateRow[] {
  // Intentionally omit ORDER BY so SQLite short-circuits immediately at LIMIT (df > 5);
  // terms passing the df <= 5 gate return all matching rows and are ranked in memory.
  if (term.mode === "like") {
    const pattern = `%${term.term.replaceAll(/[%_\\]/gu, String.raw`\$&`)}%`;
    const rows = db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.content,
          e.has_full_text,
          s.title AS session_title
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.content LIKE ? ESCAPE '\\'
          AND s.scope IN (${scopePlaceholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${exclusionSql}
        LIMIT ?`,
      )
      .all(pattern, ...scopes, ...exclusionParams, limit);
    return parseCandidateRows(rows);
  }

  const table = term.mode === "tri" ? "events_fts_tri" : "events_fts_u61";
  const matchExpr = buildFtsLiteral(term.term);
  try {
    const rows = db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.content,
          e.has_full_text,
          s.title AS session_title
        FROM ${table} f
        JOIN events e ON e.id = f.rowid
        JOIN sessions s ON s.id = e.session_id
        WHERE ${table} MATCH ?
          AND s.scope IN (${scopePlaceholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${exclusionSql}
        LIMIT ?`,
      )
      .all(matchExpr, ...scopes, ...exclusionParams, limit);
    return parseCandidateRows(rows);
  } catch {
    return [];
  }
}

/** Count maximum number of non-overlapping query spans among matched rare terms. */
function countIndependentHits(hits: readonly TermHit[]): number {
  if (hits.length <= 1) {
    return hits.length;
  }
  const uniqueByNorm = new Map<string, TermHit>();
  for (const hit of hits) {
    const prev = uniqueByNorm.get(hit.term.normalized);
    if (!prev || hit.df < prev.df) {
      uniqueByNorm.set(hit.term.normalized, hit);
    }
  }
  const sorted = [...uniqueByNorm.values()].toSorted(
    (a, b) => a.term.end - b.term.end || a.term.start - b.term.start,
  );
  let count = 0;
  let lastEnd = -1;
  for (const hit of sorted) {
    if (hit.term.start >= lastEnd) {
      count += 1;
      lastEnd = hit.term.end;
    }
  }
  return count;
}

function formatUtcTimestamp(ts: number): string {
  const date = new Date(Number.isFinite(ts) ? ts : 0);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}Z`;
}

// Keep punctuation literal and allow adjacent CJK prose, but do not match
// "p1.cn2" or "#4500" for a query about "p1.cn" or "#450".
function identifierIndex(lower: string, term: string): number {
  let index = lower.indexOf(term);
  while (index !== -1) {
    if (
      (term.startsWith("#") || !/[a-z0-9_.-]/u.test(lower.charAt(index - 1))) &&
      !/^(?:[a-z0-9_-]|\.[a-z0-9-])/u.test(
        lower.slice(index + term.length, index + term.length + 2),
      )
    )
      return index;
    index = lower.indexOf(term, index + 1);
  }
  return -1;
}

function buildSnippet(
  content: string,
  originalLength: number,
  hasFullText: boolean,
  matchedTerms: readonly string[],
  maxChars: number,
  focus?: string,
): { snippet: string; truncated: boolean } {
  const clean = content.replaceAll(/\s+/gu, " ").trim();
  const cappedMax = Math.max(MIN_SNIPPET_CHARS, maxChars);
  if (clean.length <= cappedMax && !hasFullText) {
    return { snippet: clean, truncated: false };
  }
  const lower = clean.toLowerCase();
  let hitIdx = focus ? identifierIndex(lower, focus) : -1;
  if (hitIdx === -1) {
    for (const term of matchedTerms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1 && (hitIdx === -1 || idx < hitIdx)) hitIdx = idx;
    }
  }
  const lead = Math.min(
    Math.floor(cappedMax / 3),
    Math.max(0, cappedMax - (focus?.length ?? 0)),
  );
  const start =
    hitIdx === -1
      ? 0
      : Math.max(
          0,
          Math.min(hitIdx - lead, Math.max(0, clean.length - cappedMax)),
        );
  const end = Math.min(clean.length, start + cappedMax);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length || hasFullText ? "…" : "";
  const snippet = `${prefix}${clean.slice(start, end).trim()}${suffix}`;
  const truncated =
    hasFullText ||
    start > 0 ||
    end < clean.length ||
    originalLength > clean.length;
  return { snippet, truncated };
}

function formatClueLine(
  clue: PrecheckClue,
  snippet: string,
  truncated: boolean,
): string {
  const time = formatUtcTimestamp(clue.ts);
  const tail = truncated ? `（原文 ${clue.originalLength} 字）` : "";
  return `- ${clue.sessionId} (${time}, seq ${clue.seq}): ${snippet}${tail}`;
}

/**
 * Format ranked precheck clues within the strict approximate token budget (`maxTokens`).
 * Appends `（原文 N 字）` whenever a clue snippet is truncated relative to its full text.
 */
export function formatPrecheckClues(
  clues: readonly PrecheckClue[],
  maxTokens = PRECHECK_DEFAULT_MAX_TOKENS,
): { text: string; clues: PrecheckClue[]; estimatedTokens: number } {
  if (clues.length === 0 || maxTokens <= 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }
  const headerTokens = estimateTokens(PRECHECK_HEADER);
  if (headerTokens >= maxTokens) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }

  const lines: string[] = [PRECHECK_HEADER];
  const kept: PrecheckClue[] = [];
  let currentText = PRECHECK_HEADER;

  for (const clue of clues) {
    let snippet = clue.snippet;
    let truncated = clue.truncated;
    let line = formatClueLine(clue, snippet, truncated);
    let candidate = `${currentText}\n${line}`;
    let tokens = estimateTokens(candidate);

    if (tokens > maxTokens) {
      // Shrink snippet to fit remaining token budget; if it cannot fit a minimal snippet, stop.
      const baseLine = formatClueLine(clue, "", true);
      const overheadTokens = estimateTokens(`${currentText}\n${baseLine}`);
      const remainingTokens = maxTokens - overheadTokens;
      if (remainingTokens < 16) {
        break;
      }
      let targetChars = Math.min(
        snippet.length,
        Math.max(MIN_SNIPPET_CHARS, Math.floor(remainingTokens * 1.4)),
      );
      let fitted = false;
      while (targetChars >= MIN_SNIPPET_CHARS) {
        if (clue.focus && targetChars < clue.focus.length) break;
        const shortened = buildSnippet(
          clue.snippet.replaceAll(/^…|…$/gu, ""),
          clue.originalLength,
          true,
          clue.matchedTerms,
          targetChars,
          clue.focus,
        );
        line = formatClueLine(clue, shortened.snippet, true);
        candidate = `${currentText}\n${line}`;
        tokens = estimateTokens(candidate);
        if (tokens <= maxTokens) {
          snippet = shortened.snippet;
          truncated = true;
          fitted = true;
          break;
        }
        targetChars = Math.floor(targetChars * 0.75);
      }
      if (!fitted) {
        break;
      }
    }

    lines.push(line);
    currentText = candidate;
    kept.push(
      snippet === clue.snippet && truncated === clue.truncated
        ? clue
        : { ...clue, snippet, truncated },
    );
  }

  if (kept.length === 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }
  const text = lines.join("\n");
  return {
    text,
    clues: kept,
    estimatedTokens: estimateTokens(text),
  };
}

/**
 * Local 0-token rare-word historical precheck over `memory-log.db` FTS5 indexes.
 * Silently returns an empty result on any error or when no candidate passes the high-confidence gate.
 */
export function runPrecheck(
  db: DatabaseSync,
  options: PrecheckOptions,
): PrecheckResult {
  try {
    const scopes = options.scopes;
    if (scopes.length === 0) {
      return EMPTY_RESULT;
    }
    const query = options.query.trim();
    if (!query || query.length < 2 || query.startsWith("/")) {
      return EMPTY_RESULT;
    }

    const recallCueDetected = hasRecallCue(query);
    // Only the global Leader searches personal and project history together.
    const globalLeader = scopes.includes("personal");
    const extracted = extractPrecheckTerms(query, globalLeader);
    if (extracted.length === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const maxClues = Math.max(
      1,
      Math.min(Math.floor(options.maxClues ?? PRECHECK_DEFAULT_MAX_CLUES), 10),
    );
    const maxTokens = Math.max(
      1,
      Math.floor(options.maxTokens ?? PRECHECK_DEFAULT_MAX_TOKENS),
    );
    const rawExcludeRecent =
      options.excludeRecent ?? PRECHECK_DEFAULT_EXCLUDE_RECENT;
    const excludeRecent = Number.isFinite(rawExcludeRecent)
      ? Math.max(0, Math.floor(rawExcludeRecent))
      : PRECHECK_DEFAULT_EXCLUDE_RECENT;
    const trimmedSessionId = options.currentSessionId?.trim() ?? "";
    const currentSessionId = trimmedSessionId !== "" ? trimmedSessionId : null;
    const trimmedMessageId = options.excludeMessageId?.trim() ?? "";
    const excludeMessageId = trimmedMessageId !== "" ? trimmedMessageId : null;

    const scopePlaceholders = scopes.map(() => "?").join(", ");
    const exclusion = resolveSessionExclusion(
      db,
      currentSessionId,
      excludeMessageId,
      excludeRecent,
    );
    const probeLimit = PRECHECK_MAX_TERM_DF + 1;

    const candidates = new Map<
      number,
      { row: RawCandidateRow; hits: TermHit[] }
    >();

    const recordTerm = (term: ExtractedTerm): boolean => {
      const rows = lookupTermRows(
        db,
        term,
        scopes,
        scopePlaceholders,
        exclusion.sql,
        exclusion.params,
        probeLimit,
      );
      if (rows.length === 0) {
        return false;
      }
      // High-frequency filter: discard terms occurring in more than 5 eligible historical events.
      if (rows.length > PRECHECK_MAX_TERM_DF) {
        return true;
      }
      const df = rows.length;
      for (const row of rows) {
        const existing = candidates.get(row.id);
        if (existing) {
          existing.hits.push({ term, df });
        } else {
          candidates.set(row.id, { row, hits: [{ term, df }] });
        }
      }
      return true;
    };

    for (const term of extracted) {
      const matchedAny = recordTerm(term);
      if (!matchedAny && term.subTerms && term.subTerms.length > 0) {
        for (const sub of term.subTerms) {
          recordTerm(sub);
        }
      }
    }

    if (candidates.size === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    // A phrase like “以前的 p1.cn” describes a concrete target. Even a recall
    // cue should not surface a row matching only a generic word such as “bot”.
    // Accept explicit task references, dotted names and file paths. Times,
    // version numbers and arbitrary punctuation are not mandatory matches.
    const identifiers = globalLeader
      ? extracted.filter(({ normalized }) =>
          /^(?:#\d+|task-\d+|[a-z0-9_./-]+\.[a-z][a-z0-9]*)$/u.test(normalized),
        )
      : [];
    const qualified: {
      row: RawCandidateRow;
      matchedTerms: string[];
      focus?: string;
      score: number;
    }[] = [];
    for (const { row, hits } of candidates.values()) {
      const hasUltraRareEntity = hits.some(
        (h) => h.term.isEntity && h.df <= PRECHECK_ULTRA_RARE_MAX_DF,
      );
      const independentCount = countIndependentHits(hits);
      const passes =
        hasUltraRareEntity ||
        independentCount >= 2 ||
        (recallCueDetected && independentCount >= 1);
      if (!passes) {
        continue;
      }

      // A frequent identifier cannot retrieve or score a row on its own,
      // but it can still confirm a candidate found by another, rarer term.
      const lower = identifiers.length > 0 ? row.content.toLowerCase() : "";
      const focus = identifiers.find(
        (term) => identifierIndex(lower, term.normalized) !== -1,
      );
      if (identifiers.length > 0 && !focus) continue;
      const matchedTerms = [
        ...new Set(
          hits
            .toSorted(
              (a, b) => a.df - b.df || b.term.term.length - a.term.term.length,
            )
            .map((h) => h.term.term),
        ),
      ];
      let score = independentCount * 10;
      for (const hit of hits) {
        score +=
          (PRECHECK_MAX_TERM_DF + 1 - hit.df) * (hit.term.isEntity ? 4 : 2);
      }
      if (hasUltraRareEntity) {
        score += 12;
      }
      if (row.kind === "user_msg" || row.kind === "assistant_msg") {
        score += 2;
      } else if (row.kind === "task_activity") {
        score += 1;
      }

      qualified.push({
        row,
        matchedTerms,
        score,
        ...(focus ? { focus: focus.normalized } : {}),
      });
    }

    if (qualified.length === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const sortedQualified = qualified.toSorted(
      (a, b) => b.score - a.score || b.row.ts - a.row.ts || b.row.id - a.row.id,
    );
    const blobLenStmt = db.prepare(
      "SELECT char_length FROM event_blobs WHERE event_id = ?",
    );
    const top: PrecheckClue[] = sortedQualified
      .slice(0, maxClues)
      .map(({ row, matchedTerms, score, focus }) => {
        let originalLength = row.content.length;
        if (row.has_full_text === 1) {
          const blobLen = readNumberColumn(
            blobLenStmt.get(row.id),
            "char_length",
          );
          if (blobLen !== undefined) {
            originalLength = blobLen;
          }
        }
        const { snippet, truncated } = buildSnippet(
          row.content,
          originalLength,
          row.has_full_text === 1,
          matchedTerms,
          MAX_SNIPPET_CHARS,
          focus,
        );
        return {
          eventId: row.id,
          sessionId: row.session_id,
          scope: row.scope,
          seq: row.seq,
          ts: row.ts,
          role: row.role,
          kind: row.kind,
          sessionTitle: row.session_title,
          snippet,
          originalLength,
          truncated,
          matchedTerms,
          ...(focus ? { focus } : {}),
          score,
        };
      });
    const formatted = formatPrecheckClues(top, maxTokens);
    return {
      clues: formatted.clues,
      text: formatted.text,
      estimatedTokens: formatted.estimatedTokens,
      recallCueDetected,
    };
  } catch {
    return EMPTY_RESULT;
  }
}
