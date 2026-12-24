import type {
  DiffExplainFileEntry,
  DiffExplainLayer,
  DiffExplainLocalResult,
  WorkspaceChangeView,
} from "@yuki/client-contracts";
import type { PluginWorkspaceSnapshot } from "../types";

interface LayerBucketDef {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly match: (path: string) => boolean;
}

const LAYER_BUCKETS: readonly LayerBucketDef[] = [
  {
    id: "contracts",
    title: "Contracts & Schemas",
    summary:
      "Shared wire protocol types, database migrations, and public interfaces.",
    match: (path) =>
      path.startsWith("packages/") ||
      path.includes("/migrations/") ||
      path.endsWith(".sql") ||
      path.includes("/types.ts"),
  },
  {
    id: "host",
    title: "Host & Core Logic",
    summary:
      "Server-side state, plugins, workspace operations, and orchestration.",
    match: (path) =>
      (path.startsWith("apps/host/src/") ||
        path.startsWith("apps/remote/src/") ||
        path.startsWith("src/")) &&
      !isTestFile(path),
  },
  {
    id: "client",
    title: "Client UI & Interactions",
    summary:
      "UI views, interactive state, localization copy, and visual tokens.",
    match: (path) => path.startsWith("apps/client/src/") && !isTestFile(path),
  },
  {
    id: "tests",
    title: "Tests & Verification",
    summary: "Automated unit, contract, and UI regression coverage.",
    match: (path) => isTestFile(path),
  },
  {
    id: "docs",
    title: "Docs & Configuration",
    summary:
      "Architecture records, design references, and workspace configuration.",
    match: (path) =>
      path.startsWith("docs/") ||
      path.endsWith(".md") ||
      path.endsWith(".json") ||
      path.endsWith(".yml") ||
      path.endsWith(".yaml"),
  },
];

function isTestFile(path: string): boolean {
  return (
    path.includes("/test/") ||
    path.startsWith("test/") ||
    /\.test\.[cm]?[jt]sx?$/u.test(path) ||
    /\.spec\.[cm]?[jt]sx?$/u.test(path)
  );
}

function roleForChange(item: WorkspaceChangeView): string {
  const action =
    item.change === "added" || item.change === "untracked"
      ? "Added"
      : item.change === "deleted"
        ? "Deleted"
        : item.change === "renamed"
          ? `Renamed from ${item.from ?? "previous path"}`
          : "Updated";
  const stats =
    item.plus >= 0 && item.minus >= 0
      ? ` (+${String(item.plus)}/-${String(item.minus)})`
      : "";
  return `${action}${stats}`;
}

/** Deterministic architectural layer grouping used offline and as fallback. */
export function deterministicDiffLayers(
  changes: readonly WorkspaceChangeView[],
): { overview: string; layers: DiffExplainLayer[] } {
  const grouped = new Map<
    string,
    { def: LayerBucketDef; files: DiffExplainFileEntry[] }
  >();
  const other: DiffExplainFileEntry[] = [];

  for (const item of changes) {
    const entry: DiffExplainFileEntry = {
      path: item.path,
      role: roleForChange(item),
      plus: Math.max(0, item.plus),
      minus: Math.max(0, item.minus),
    };
    const bucket = LAYER_BUCKETS.find((def) => def.match(item.path));
    if (!bucket) {
      other.push(entry);
      continue;
    }
    const existing = grouped.get(bucket.id);
    if (existing) {
      existing.files.push(entry);
    } else {
      grouped.set(bucket.id, { def: bucket, files: [entry] });
    }
  }

  const layers: DiffExplainLayer[] = [];
  for (const def of LAYER_BUCKETS) {
    const bucket = grouped.get(def.id);
    if (!bucket || bucket.files.length === 0) continue;
    layers.push({
      id: def.id,
      title: def.title,
      summary: def.summary,
      files: bucket.files,
    });
  }
  if (other.length > 0) {
    layers.push({
      id: "other",
      title: "Other Changes",
      summary: "Supporting files outside standard layers.",
      files: other,
    });
  }

  const totalPlus = changes.reduce((sum, c) => sum + Math.max(0, c.plus), 0);
  const totalMinus = changes.reduce((sum, c) => sum + Math.max(0, c.minus), 0);
  const overview =
    changes.length === 0
      ? "No changed files to explain in the current diff."
      : `${String(changes.length)} file(s) grouped into ${String(layers.length)} logical layer(s) (+${String(totalPlus)}/-${String(totalMinus)}).`;

  return { overview, layers };
}

export function buildDiffExplainPrompt(
  snapshot: PluginWorkspaceSnapshot,
): string {
  const fileLines = snapshot.changes
    .slice(0, 80)
    .map(
      (c) =>
        `- ${c.path} (${c.change}, +${String(Math.max(0, c.plus))}/-${String(Math.max(0, c.minus))})`,
    )
    .join("\n");
  return [
    "You are explaining a code diff by organizing changed files into clear logical reading layers.",
    "DO NOT modify any files. Return ONLY valid JSON matching the schema below.",
    `Task: #${String(snapshot.taskNumber)} ${snapshot.taskTitle}`,
    `Base: ${snapshot.baseRef} | Head: ${snapshot.headSha}`,
    "\n## Changed Files",
    fileLines,
    `
## Required JSON Output
{
  "overview": "1-2 sentence high-level summary of the change",
  "layers": [
    {
      "id": "layer-1",
      "title": "Short layer title",
      "summary": "1 sentence explaining why this layer changed",
      "files": [
        { "path": "exact path from Changed Files", "role": "Concise 1-line role of this file" }
      ]
    }
  ]
}`,
  ].join("\n");
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = (fenced ? fenced[1]! : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parse model layer output and guarantee every changed file appears exactly once
 * (appending any omitted changed files into an "Additional Files" layer).
 */
export function parseModelDiffExplain(
  text: string,
  changes: readonly WorkspaceChangeView[],
): { overview: string; layers: DiffExplainLayer[] } | null {
  const parsed = extractJsonObject(text);
  if (!parsed || !Array.isArray(parsed.layers)) return null;
  const byPath = new Map(changes.map((c) => [c.path, c]));
  const assigned = new Set<string>();
  const layers: DiffExplainLayer[] = [];

  for (let i = 0; i < parsed.layers.length; i += 1) {
    const raw = parsed.layers[i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    if (!title || !Array.isArray(obj.files)) continue;
    const files: DiffExplainFileEntry[] = [];
    for (const f of obj.files) {
      if (typeof f !== "object" || f === null || Array.isArray(f)) continue;
      const fo = f as Record<string, unknown>;
      const path = typeof fo.path === "string" ? fo.path.trim() : "";
      const change = byPath.get(path);
      if (!change || assigned.has(path)) continue;
      assigned.add(path);
      files.push({
        path,
        role:
          typeof fo.role === "string" && fo.role.trim() !== ""
            ? fo.role.trim()
            : roleForChange(change),
        plus: Math.max(0, change.plus),
        minus: Math.max(0, change.minus),
      });
    }
    if (files.length > 0) {
      layers.push({
        id:
          typeof obj.id === "string" && obj.id.trim() !== ""
            ? obj.id.trim()
            : `layer-${String(i + 1)}`,
        title,
        summary: summary || title,
        files,
      });
    }
  }

  if (layers.length === 0) return null;

  const leftover = changes.filter((c) => !assigned.has(c.path));
  if (leftover.length > 0) {
    layers.push({
      id: "remaining",
      title: "Remaining Changes",
      summary: "Additional modified files in this diff.",
      files: leftover.map((c) => ({
        path: c.path,
        role: roleForChange(c),
        plus: Math.max(0, c.plus),
        minus: Math.max(0, c.minus),
      })),
    });
  }

  const overview =
    typeof parsed.overview === "string" && parsed.overview.trim() !== ""
      ? parsed.overview.trim()
      : `${String(changes.length)} file(s) organized into ${String(layers.length)} logical layer(s).`;

  return { overview, layers };
}

export function buildLocalExplainPrompt(input: {
  path: string;
  lineRange?: string;
  snippet: string;
}): string {
  return [
    "Explain the following selected diff snippet concisely for a code reviewer.",
    'DO NOT modify any files. Return ONLY JSON: { "title": "...", "explanation": "...", "impact": "..." }',
    `File: ${input.path}${input.lineRange ? ` (${input.lineRange})` : ""}`,
    "```diff",
    input.snippet.slice(0, 6_000),
    "```",
  ].join("\n");
}

export function parseLocalExplainOutput(
  text: string,
  path: string,
  lineRange?: string,
): DiffExplainLocalResult | null {
  const parsed = extractJsonObject(text);
  if (!parsed) return null;
  const explanation =
    typeof parsed.explanation === "string" ? parsed.explanation.trim() : "";
  if (!explanation) return null;
  return {
    path,
    ...(lineRange ? { lineRange } : {}),
    title:
      typeof parsed.title === "string" && parsed.title.trim() !== ""
        ? parsed.title.trim()
        : `Explanation · ${path}`,
    explanation,
    ...(typeof parsed.impact === "string" && parsed.impact.trim() !== ""
      ? { impact: parsed.impact.trim() }
      : {}),
  };
}

export function deterministicLocalExplain(input: {
  path: string;
  lineRange?: string;
  snippet: string;
}): DiffExplainLocalResult {
  const lines = input.snippet.split("\n");
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (/^[>\s]*\d*\s*\d*\s*\+/u.test(line) || line.startsWith("+")) added += 1;
    else if (/^[>\s]*\d*\s*\d*\s*-/u.test(line) || line.startsWith("-"))
      removed += 1;
  }
  return {
    path: input.path,
    ...(input.lineRange ? { lineRange: input.lineRange } : {}),
    title: `${input.path}${input.lineRange ? ` · ${input.lineRange}` : ""}`,
    explanation: `Selected hunk modifies ${input.path} (+${String(added)} added / -${String(removed)} removed line(s) in selection). Review surrounding callers and test coverage for behavioral impact.`,
    impact:
      added > 0 && removed > 0
        ? "Replaces existing behavior in place."
        : added > 0
          ? "Introduces new logic or definitions."
          : "Removes existing lines.",
  };
}
