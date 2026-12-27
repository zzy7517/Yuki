import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  isRenderUiTool,
  parseOpenUiLang,
  type OpenUiElement,
  type OpenUiEvalResult,
  type OpenUiProgram,
  type RunBlock,
  type WorkspaceDiffHunk,
  type WorkspaceDiffLine,
} from "@yuki/client-contracts";
import { diffWordsWithSpace } from "diff";

const MAX_CODE = 60_000;
const OPENUI_CACHE_MAX = 64;
const PATCH_CACHE_MAX = 64;
const INLINE_DIFF_CACHE_MAX = 512;

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) {
    return undefined;
  }
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, max: number): V {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  return value;
}

const parsedOpenUiCache = new Map<string, OpenUiProgram>();
const evaluatedOpenUiCache = new Map<string, OpenUiEvalResult>();
const patchHunksCache = new Map<
  string,
  { hunks: WorkspaceDiffHunk[]; plus: number; minus: number }
>();
const inlineTokensCache = new Map<
  string,
  ReturnType<typeof diffWordsWithSpace> | null
>();

/** Parse an OpenUI Lang program, reusing a bounded LRU cache for finalized (non-streaming) code. */
export function parseOpenUiCached(
  code: string,
  streaming = false,
): OpenUiProgram {
  if (streaming) {
    return parseOpenUiLang(code, { streaming: true });
  }
  const hit = lruGet(parsedOpenUiCache, code);
  if (hit !== undefined) {
    return hit;
  }
  return lruSet(
    parsedOpenUiCache,
    code,
    parseOpenUiLang(code, { streaming: false }),
    OPENUI_CACHE_MAX,
  );
}

/** Evaluate a finalized OpenUI program with default state, reusing a bounded LRU cache across reopenings. */
export function evaluateOpenUiCached(
  code: string,
  program: OpenUiProgram,
): OpenUiEvalResult {
  const hit = lruGet(evaluatedOpenUiCache, code);
  if (hit !== undefined) {
    return hit;
  }
  return lruSet(
    evaluatedOpenUiCache,
    code,
    evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY, { streaming: false }),
    OPENUI_CACHE_MAX,
  );
}

export interface OpenUiBlock {
  readonly id: string;
  readonly title: string;
  readonly code: string;
  readonly streaming: boolean;
}

export interface OpenUiDiffRow {
  readonly old: number | null;
  readonly new: number | null;
  readonly sign: "" | "+" | "-";
  readonly text: string;
  readonly compare?: string;
}

export interface OpenUiDiffAnnotation {
  readonly line: number;
  readonly label: string;
  readonly body: string;
  readonly tone: "neutral" | "info" | "success" | "warning" | "danger";
}

/** Extract a native OpenUI Lang block from a `render_ui` tool step. */
export function openUiFrom(
  block: RunBlock,
  fallbackTitle: string,
): OpenUiBlock | undefined {
  if (
    block.type !== "tool" ||
    !isRenderUiTool(block.name) ||
    block.status === "failed"
  ) {
    return undefined;
  }
  const details = block.details as
    | { code?: unknown; title?: unknown }
    | undefined;
  const input = block.input as { code?: unknown; title?: unknown } | undefined;
  const source =
    block.status === "completed" && typeof details?.code === "string"
      ? details
      : input;
  const code = source?.code;
  if (typeof code !== "string" || code.length > MAX_CODE || !code.trim()) {
    return undefined;
  }
  const title =
    typeof source?.title === "string" && source.title.trim()
      ? source.title.trim()
      : typeof input?.title === "string" && input.title.trim()
        ? input.title.trim()
        : fallbackTitle;
  return {
    id: block.id,
    title,
    code,
    streaming: block.status === "running",
  };
}

const HUNK_HEADER = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/u;

/**
 * Parse a unified diff string (`@@ -a,b +c,d @@` or plain `+/-` lines) into
 * `WorkspaceDiffHunk[]` so inline `DiffHunk` blocks render identically to real git diffs.
 */
export function parseUnifiedPatchHunks(
  patch: string,
  defaultStartLine = 1,
): { hunks: WorkspaceDiffHunk[]; plus: number; minus: number } {
  const cacheKey = `${String(defaultStartLine)}\0${patch}`;
  const cached = lruGet(patchHunksCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const rawLines = patch.replaceAll(/\r\n?/gu, "\n").split("\n");
  const hunks: WorkspaceDiffHunk[] = [];
  let current: {
    oldStart: number;
    newStart: number;
    heading: string;
    lines: WorkspaceDiffLine[];
  } | null = null;
  let plus = 0;
  let minus = 0;

  const flush = (): void => {
    if (!current || current.lines.length === 0) {
      return;
    }
    let oldLines = 0;
    let newLines = 0;
    for (const line of current.lines) {
      if (line.kind !== "add") {
        oldLines += 1;
      }
      if (line.kind !== "del") {
        newLines += 1;
      }
    }
    hunks.push({
      oldStart: current.oldStart,
      oldLines,
      newStart: current.newStart,
      newLines,
      heading: current.heading,
      lines: current.lines,
    });
    current = null;
  };

  for (const raw of rawLines) {
    if (
      raw.startsWith("diff --git ") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw === String.raw`\ No newline at end of file`
    ) {
      continue;
    }
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      flush();
      const oldStart = Number.parseInt(header[1] ?? "1", 10);
      const newStart = Number.parseInt(header[3] ?? "1", 10);
      current = {
        oldStart: Number.isFinite(oldStart) ? oldStart : defaultStartLine,
        newStart: Number.isFinite(newStart) ? newStart : defaultStartLine,
        heading: (header[5] ?? "").trim(),
        lines: [],
      };
      continue;
    }
    if (!current) {
      if (raw === "") {
        continue;
      }
      const start = Math.max(1, Math.trunc(defaultStartLine));
      current = { oldStart: start, newStart: start, heading: "", lines: [] };
    }
    if (raw.startsWith("+")) {
      plus += 1;
      current.lines.push({ kind: "add", text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      minus += 1;
      current.lines.push({ kind: "del", text: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      current.lines.push({ kind: "context", text: raw.slice(1) });
    } else {
      current.lines.push({ kind: "context", text: raw });
    }
  }
  flush();
  return lruSet(
    patchHunksCache,
    cacheKey,
    { hunks, plus, minus },
    PATCH_CACHE_MAX,
  );
}

/** Convert a hunk into numbered rows with paired `-`/`+` lines for word-level highlighting. */
export function diffRowsOfHunk(hunk: WorkspaceDiffHunk): OpenUiDiffRow[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const rows: {
    old: number | null;
    new: number | null;
    sign: "" | "+" | "-";
    text: string;
    compare?: string;
  }[] = hunk.lines.map((line) => {
    const entry = {
      old: line.kind === "add" ? null : oldLine,
      new: line.kind === "del" ? null : newLine,
      sign: (line.kind === "context" ? "" : line.kind === "add" ? "+" : "-") as
        | ""
        | "+"
        | "-",
      text: line.text,
    };
    if (line.kind !== "add") {
      oldLine += 1;
    }
    if (line.kind !== "del") {
      newLine += 1;
    }
    return entry;
  });

  for (let i = 0; i < rows.length; ) {
    const first = rows[i];
    if (!first || first.sign === "") {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < rows.length && rows[end]?.sign) {
      end += 1;
    }
    const block = rows.slice(i, end);
    const dels = block.filter((r) => r.sign === "-");
    const adds = block.filter((r) => r.sign === "+");
    const pairs = Math.min(dels.length, adds.length);
    for (let j = 0; j < pairs; j += 1) {
      const d = dels[j];
      const a = adds[j];
      if (d && a) {
        d.compare = a.text;
        a.compare = d.text;
      }
    }
    i = end;
  }
  return rows;
}

/** Word-level diff tokens for a single paired diff row. */
export function diffInlineTokens(row: OpenUiDiffRow) {
  if (
    row.compare === undefined ||
    row.compare === "" ||
    row.text.length + row.compare.length > 1600
  ) {
    return undefined;
  }
  const cacheKey = `${row.sign}\0${row.text}\0${row.compare}`;
  const cached = lruGet(inlineTokensCache, cacheKey);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const removed = row.sign === "-";
  const changes = diffWordsWithSpace(
    removed ? row.text : row.compare,
    removed ? row.compare : row.text,
    { maxEditLength: 256 },
  );
  if (
    !changes ||
    !changes.some((part) => !part.added && !part.removed && part.value.trim())
  ) {
    lruSet(inlineTokensCache, cacheKey, null, INLINE_DIFF_CACHE_MAX);
    return undefined;
  }
  const filtered = changes.filter((part) =>
    removed ? !part.added : !part.removed,
  );
  lruSet(inlineTokensCache, cacheKey, filtered, INLINE_DIFF_CACHE_MAX);
  return filtered;
}

export function extractAnnotations(raw: unknown): OpenUiDiffAnnotation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: OpenUiDiffAnnotation[] = [];
  for (const item of raw) {
    if (
      typeof item !== "object" ||
      item === null ||
      (item as { kind?: unknown }).kind !== "element" ||
      (item as { type?: unknown }).type !== "Annotation"
    ) {
      continue;
    }
    const props = (item as OpenUiElement).props;
    const line = typeof props.line === "number" ? Math.trunc(props.line) : 0;
    const label = typeof props.label === "string" ? props.label.trim() : "";
    const body = typeof props.body === "string" ? props.body.trim() : "";
    if (!label && !body) {
      continue;
    }
    const rawTone = props.tone;
    const tone: OpenUiDiffAnnotation["tone"] =
      rawTone === "neutral" ||
      rawTone === "info" ||
      rawTone === "success" ||
      rawTone === "warning" ||
      rawTone === "danger"
        ? rawTone
        : "info";
    out.push({ line, label, body, tone });
  }
  return out;
}

/** Convert an evaluated OpenUI tree into clean Markdown for Artifact export. */
export function openUiToMarkdown(
  title: string,
  root: OpenUiElement | null,
  fallbackCode: string,
): string {
  if (!root) {
    return `# ${title}\n\n\`\`\`openui\n${fallbackCode.trim()}\n\`\`\`\n`;
  }
  const lines: string[] = [];
  const visit = (node: unknown, depth = 1): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth);
      }
      return;
    }
    if (
      typeof node !== "object" ||
      node === null ||
      (node as { kind?: unknown }).kind !== "element"
    ) {
      return;
    }
    const el = node as OpenUiElement;
    const p = el.props;
    switch (el.type) {
      case "Walkthrough": {
        const heading = typeof p.title === "string" ? p.title : title;
        lines.push(`# ${heading}`);
        if (typeof p.summary === "string" && p.summary.trim()) {
          lines.push("", p.summary.trim());
        }
        visit(p.children, depth + 1);
        break;
      }
      case "Section": {
        const heading = typeof p.title === "string" ? p.title : "";
        const prefix = "#".repeat(Math.min(6, Math.max(2, depth)));
        if (heading) {
          lines.push("", `${prefix} ${heading}`);
        }
        if (typeof p.description === "string" && p.description.trim()) {
          lines.push("", p.description.trim());
        }
        visit(p.children, depth + 1);
        break;
      }
      case "Tabs":
        visit(p.items, depth);
        break;
      case "Tab": {
        const label = typeof p.label === "string" ? p.label : "";
        if (label) {
          lines.push("", `### ${label}`);
        }
        visit(p.children, depth + 1);
        break;
      }
      case "Card":
      case "Stack":
        if (typeof p.title === "string" && p.title.trim()) {
          lines.push("", `### ${p.title.trim()}`);
        }
        visit(p.children, depth);
        break;
      case "DiffHunk": {
        const file = typeof p.file === "string" ? p.file : "diff";
        lines.push("", `**${file}**`);
        if (typeof p.summary === "string" && p.summary.trim()) {
          lines.push("", p.summary.trim());
        }
        if (typeof p.patch === "string" && p.patch.trim()) {
          lines.push("", "```diff", p.patch.trim(), "```");
        }
        for (const ann of extractAnnotations(p.annotations)) {
          const loc = ann.line > 0 ? `L${String(ann.line)} ` : "";
          lines.push(`- **${loc}${ann.label}**: ${ann.body}`);
        }
        break;
      }
      case "DiffRef": {
        const file = typeof p.file === "string" ? p.file : "diff";
        lines.push("", `**${file}** (workspace diff)`);
        if (typeof p.summary === "string" && p.summary.trim()) {
          lines.push("", p.summary.trim());
        }
        for (const ann of extractAnnotations(p.annotations)) {
          const loc = ann.line > 0 ? `L${String(ann.line)} ` : "";
          lines.push(`- **${loc}${ann.label}**: ${ann.body}`);
        }
        break;
      }
      case "CodeBlock": {
        const lang = typeof p.language === "string" ? p.language : "";
        const code = typeof p.code === "string" ? p.code : "";
        if (typeof p.title === "string" && p.title.trim()) {
          lines.push("", `**${p.title.trim()}**`);
        }
        lines.push("", `\`\`\`${lang}`, code.trimEnd(), "```");
        break;
      }
      case "Callout": {
        const t = typeof p.title === "string" ? p.title : "";
        const b = typeof p.body === "string" ? p.body : "";
        lines.push("", `> **${t}**${b ? `: ${b}` : ""}`);
        break;
      }
      case "Text":
        if (typeof p.content === "string" && p.content.trim()) {
          lines.push("", p.content.trim());
        }
        break;
      case "Metric":
        lines.push(
          `- **${String(p.label ?? "")}**: ${String(p.value ?? "")}${p.delta ? ` (${String(p.delta)})` : ""}`,
        );
        break;
      case "Table": {
        const cols = Array.isArray(p.columns) ? p.columns.map(String) : [];
        const rows = Array.isArray(p.rows) ? p.rows : [];
        if (cols.length > 0) {
          lines.push(
            "",
            `| ${cols.join(" | ")} |`,
            `| ${cols.map(() => "---").join(" | ")} |`,
          );
          for (const row of rows) {
            if (Array.isArray(row)) {
              lines.push(
                `| ${row.map((cell) => String(cell ?? "")).join(" | ")} |`,
              );
            }
          }
        }
        break;
      }
      case "Checklist": {
        const items = Array.isArray(p.items) ? p.items : [];
        if (typeof p.title === "string" && p.title.trim()) {
          lines.push("", `**${p.title.trim()}**`);
        }
        for (const item of items) {
          lines.push(`- [ ] ${String(item ?? "")}`);
        }
        break;
      }
      default:
        break;
    }
  };
  visit(root);
  return `${lines.join("\n").trim()}\n`;
}
