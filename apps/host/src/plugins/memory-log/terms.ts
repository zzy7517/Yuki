export const MAX_QUERY_SCAN_CHARS = 2000;
export const MAX_CANDIDATE_TERMS = 16;
export const MAX_SHORT_CJK_TERMS = 2;

export interface ExtractedTerm {
  /** Term text used for FTS5/LIKE lookup. */
  term: string;
  /** Lowercased normalized key used for deduplication. */
  normalized: string;
  /**
   * Start offset in the prepared scan text returned by `preparePrecheckQuery`
   * (inclusive, in UTF-16 code units — NOT raw `query` offsets and NOT UTF-8 bytes).
   */
  start: number;
  /**
   * End offset in the prepared scan text returned by `preparePrecheckQuery`
   * (exclusive, in UTF-16 code units).
   */
  end: number;
  /** High-distinctiveness entity eligible for the ultra-rare (<= 2 events) threshold. */
  isEntity: boolean;
  /** Query lookup strategy. */
  mode: "u61" | "tri" | "like";
  /** Optional fallback sub-windows when a longer CJK phrase returns 0 hits. */
  subTerms?: readonly ExtractedTerm[];
}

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
 * Prepare the exact UTF-16 scan string that all `ExtractedTerm.start` / `end`
 * spans index into:
 * 1. Trim leading/trailing whitespace; reject strings < 2 UTF-16 code units or `/` commands.
 * 2. Cap to `MAX_QUERY_SCAN_CHARS` (2000) UTF-16 code units.
 * 3. When `globalLeader` is true, rewrite `http(s)://<host>[:port][/]` to `<host> `
 *    so links match historical mentions of bare hostnames.
 */
export function preparePrecheckQuery(
  query: string,
  globalLeader = false,
): string {
  const trimmed = query.trim();
  if (trimmed === "" || trimmed.length < 2 || trimmed.startsWith("/")) {
    return "";
  }
  const scanned = trimmed.slice(0, MAX_QUERY_SCAN_CHARS);
  // Match a link against a historical mention of its bare hostname.
  return globalLeader
    ? scanned.replaceAll(/https?:\/\/([a-z0-9.-]+)(?::\d+)?\/?/giu, "$1 ")
    : scanned;
}

/**
 * Extract high-distinctiveness entities and candidate rare terms from a user turn.
 * Filters stopwords, slash commands, and noisy tokens while preserving UTF-16 character spans
 * relative to `preparePrecheckQuery(query, globalLeader)` so overlapping substrings never
 * double-count toward the multi-term confidence gate.
 */
export function extractPrecheckTerms(
  query: string,
  globalLeader = false,
): ExtractedTerm[] {
  const text = preparePrecheckQuery(query, globalLeader);
  if (text === "") {
    return [];
  }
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
