/**
 * Tool names on the one entry a session sees: `<server>__<tool>`. A runtime that searches its
 * own tools is given every schema; one this host cannot tell that of is given `find_tools` and
 * `call_tool` once the list is past ten, so the schemas are not on every request.
 */

/** Past this many tools, a runtime that does not search for itself is given the two meta-tools. */
export const ON_DEMAND_OVER = 10;

/**
 * Runtimes whose client always searches MCP tools, told from the session's runtime id alone.
 * Claude Code and Codex search only when a setting says so, and those files are not read here,
 * so they are given tools on demand past the threshold.
 */
const SEARCHES = new Set(["pi", "antigravity"]);

export function runtimeSearchesTools(runtime: string): boolean {
  const id = runtime.split("@")[0]?.split("#")[0] ?? runtime;
  return SEARCHES.has(id);
}

const RESERVED_ROUTER = new Set(["find_tools", "call_tool"]);

export function sanitize(value: string): string {
  const cleaned = value.replaceAll(/[^A-Za-z0-9_-]/gu, "_");
  return cleaned === "" ? "tool" : cleaned;
}

function cut(value: string): string {
  return value.length <= 64 ? value : value.slice(0, 64);
}

/** Router names for one agent's tools, stable for the order they are given, with no two alike. */
export function routerNames(
  entries: readonly { server: string; tool: string }[],
): Map<string, string> {
  const used = new Set(RESERVED_ROUTER);
  const out = new Map<string, string>();
  for (const entry of entries) {
    const base = cut(`${sanitize(entry.server)}__${sanitize(entry.tool)}`);
    let name = base;
    let n = 2;
    while (used.has(name)) {
      const suffix = `_${n}`;
      name = cut(`${base.slice(0, 64 - suffix.length)}${suffix}`);
      n += 1;
    }
    used.add(name);
    out.set(`${entry.server}\u0000${entry.tool}`, name);
  }
  return out;
}

export interface ListedTool {
  server: string;
  tool: string;
  router: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const STOP = new Set([
  "a",
  "an",
  "the",
  "to",
  "my",
  "of",
  "for",
  "and",
  "or",
  "in",
  "on",
  "with",
  "me",
  "is",
  "it",
  "请",
  "帮",
  "我",
  "一下",
  "个",
]);

function wordsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .map((word) => word.trim())
    .filter((word) => word.length > 1 && !STOP.has(word));
}

/**
 * Tools whose name or description matches the query. An empty query is every tool. A query that
 * is a tool's router name is that tool. Otherwise at least two thirds of the words must occur,
 * and one of them in the name, unless every word occurs.
 */
export function matchTools(
  tools: readonly ListedTool[],
  query: string,
): ListedTool[] {
  const trimmed = query.trim();
  if (trimmed === "") {
    return [...tools];
  }
  const exact = tools.find(
    (tool) => tool.router === trimmed || tool.tool === trimmed,
  );
  if (exact !== undefined) {
    return [exact];
  }
  const words = wordsOf(trimmed);
  if (words.length === 0) {
    const raw = trimmed.toLowerCase();
    return tools.filter((tool) =>
      `${tool.router} ${tool.tool} ${tool.description}`
        .toLowerCase()
        .includes(raw),
    );
  }
  const scored = tools.flatMap((tool) => {
    const name = `${tool.router} ${tool.tool} ${tool.server}`.toLowerCase();
    const description = tool.description.toLowerCase();
    let hits = 0;
    let inName = 0;
    for (const word of words) {
      const named = name.includes(word);
      const described = description.includes(word);
      if (named || described) {
        hits += 1;
      }
      if (named) {
        inName += 1;
      }
    }
    if (hits / words.length < 2 / 3) {
      return [];
    }
    if (inName === 0 && hits !== words.length) {
      return [];
    }
    return [{ tool, score: inName * 3 + hits }];
  });
  scored.sort((left, right) => right.score - left.score);
  return scored.map((one) => one.tool);
}

export function schemaOf(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { type: "object" };
}
