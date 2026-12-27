import type { RunBlock, ToolBlock } from "@yuki/client-contracts";
import { shapeOf } from "@yuki/client-contracts/tool-shape";
import { uiText } from "../../../i18n";

/*
 * What a call was, in a reader's words: a verb and its object ("Read config.json", "Ran pnpm
 * test"), read from the shape of what the call was made with rather than from its name, as the
 * run's log reads it (tool-shape.ts). The one gray line a finished reply's calls fold under is
 * made of these (docs/DESIGN.md §2, the conversation page).
 */

/** How long an object runs before it is cut: a path or a command, as a row can hold. */
const objectLimit = 60;
/** How many calls the line spells out before it says how many more there are. */
const spelledOut = 4;

type Verb =
  | "toolRead"
  | "toolSearched"
  | "toolFetched"
  | "toolEdited"
  | "toolWrote"
  | "toolRan"
  | "toolPlanned";

const readTools = /^(?:read|readfile|view|cat|notebookread)$/u;
const searchTools = /^(?:grep|glob|find|ls|list|search|codesearch|websearch)$/u;
const fetchTools = /^(?:webfetch|fetch|httpget|curl)$/u;

function keyOf(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z]/gu, "");
}

/** The last stretch of a path: what a reader knows a file by. */
export function fileName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/u, "");
  const last = trimmed.split(/[\\/]/u).at(-1) ?? trimmed;
  return last || trimmed;
}

const cut = (text: string): string => {
  const squashed = text.trim().replaceAll(/\s+/gu, " ");
  return squashed.length <= objectLimit
    ? squashed
    : `${squashed.slice(0, objectLimit)}…`;
};

function field(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }
  const fields = input as Record<string, unknown>;
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

/** A call as a verb and its object; a call nothing is known of keeps its own name as both. */
export function toolLine(tool: ToolBlock): { verb: string; object: string } {
  const shape = shapeOf(tool);
  const input = tool.input;
  const say = (
    verb: Verb,
    object: string,
  ): { verb: string; object: string } => ({
    verb: uiText(verb),
    object,
  });
  if (shape.kind === "command") {
    return say("toolRan", cut(shape.command));
  }
  if (shape.kind === "patch") {
    const first = shape.files[0]?.path ?? "";
    return say(
      "toolEdited",
      cut(fileName(first)) +
        (shape.files.length > 1 ? ` +${shape.files.length - 1}` : ""),
    );
  }
  if (shape.kind === "write") {
    return say("toolWrote", cut(fileName(shape.path)));
  }
  if (shape.kind === "plan") {
    return say("toolPlanned", "");
  }
  const key = keyOf(tool.name.split("__").at(-1) ?? tool.name);
  const path = field(input, ["file_path", "path", "file"]);
  if (readTools.test(key) && path !== undefined) {
    return say("toolRead", cut(fileName(path)));
  }
  if (searchTools.test(key)) {
    const what =
      field(input, ["pattern", "query", "glob"]) ??
      field(input, ["path", "file_path"]);
    return say("toolSearched", what === undefined ? "" : cut(what));
  }
  if (fetchTools.test(key)) {
    const url = field(input, ["url"]);
    return say("toolFetched", url === undefined ? "" : cut(url));
  }
  // A call that is a read, an edit or a search by any other name: said by what it was given.
  if (
    path !== undefined &&
    field(input, ["old_string", "oldText", "content"]) !== undefined
  ) {
    return say("toolEdited", cut(fileName(path)));
  }
  if (path !== undefined) {
    return say("toolRead", cut(fileName(path)));
  }
  // The run inspector may summarize arbitrary arguments. A collapsed
  // timeline label must never echo a report, a comment or a private field.
  const detail =
    key === "esmrun"
      ? field(input, ["script"])
      : key === "askuser"
        ? field(input, ["question"])
        : undefined;
  return {
    verb: tool.name,
    object: detail !== undefined && detail !== "" ? cut(detail) : "",
  };
}

/** `Read config.json`: the verb and the object, or the verb alone. */
export function toolText(line: { verb: string; object: string }): string {
  return line.object ? `${line.verb} ${line.object}` : line.verb;
}

export type ToolCategory =
  | "read"
  | "search"
  | "fetch"
  | "edit"
  | "command"
  | "plan"
  | "other";

/** Classify a tool call into a semantic bucket for process summary lines. */
export function toolCategory(tool: ToolBlock): ToolCategory {
  const shape = shapeOf(tool);
  if (shape.kind === "command") {
    return "command";
  }
  if (shape.kind === "patch" || shape.kind === "write") {
    return "edit";
  }
  if (shape.kind === "plan") {
    return "plan";
  }
  const key = keyOf(tool.name.split("__").at(-1) ?? tool.name);
  const path = field(tool.input, ["file_path", "path", "file"]);
  if (readTools.test(key) && path !== undefined) {
    return "read";
  }
  if (searchTools.test(key)) {
    return "search";
  }
  if (fetchTools.test(key)) {
    return "fetch";
  }
  if (
    path !== undefined &&
    field(tool.input, ["old_string", "oldText", "content"]) !== undefined
  ) {
    return "edit";
  }
  if (path !== undefined) {
    return "read";
  }
  return "other";
}

function runningToolText(tool: ToolBlock): string {
  const category = toolCategory(tool);
  const { object } = toolLine(tool);
  switch (category) {
    case "read":
      return object
        ? uiText("toolReadingObject", { object })
        : uiText("toolReading");
    case "search":
      return object
        ? uiText("toolSearchingObject", { object })
        : uiText("toolSearching");
    case "fetch":
      return object
        ? uiText("toolFetchingObject", { object })
        : uiText("toolFetching");
    case "edit":
      return object
        ? uiText("toolEditingObject", { object })
        : uiText("toolEditing");
    case "command":
      return object
        ? uiText("toolRunningObject", { object })
        : uiText("toolRunning");
    case "plan":
      return uiText("toolPlanning");
    case "other":
      return uiText("toolCallingObject", {
        object: object ? `${tool.name} ${object}` : tool.name,
      });
  }
}

function categorySummaryText(category: ToolCategory, count: number): string {
  switch (category) {
    case "read":
      return count === 1
        ? uiText("processReadOne")
        : uiText("processReadMany", { count });
    case "edit":
      return count === 1
        ? uiText("processEditOne")
        : uiText("processEditMany", { count });
    case "command":
      return count === 1
        ? uiText("processCommandOne")
        : uiText("processCommandMany", { count });
    case "search":
      return count === 1
        ? uiText("processSearchOne")
        : uiText("processSearchMany", { count });
    case "fetch":
      return count === 1
        ? uiText("processFetchOne")
        : uiText("processFetchMany", { count });
    case "plan":
      return uiText("toolPlanned");
    case "other":
      return count === 1
        ? uiText("processToolOne")
        : uiText("processToolMany", { count });
  }
}

/** Count failed tool calls in a process segment. */
export function processFailureCount(blocks: readonly RunBlock[]): number {
  let count = 0;
  for (const block of blocks) {
    if (block.type === "tool" && block.status === "failed") {
      count += 1;
    }
  }
  return count;
}

/**
 * Semantic single-line summary for a process segment:
 * - No steps yet: shows `options.status` (e.g. Working… / Queued).
 * - Live with a running tool: shows the current active action ("Reading config.json…").
 * - Thinking only: "Thinking…" while live, "Thinking" once settled.
 * - Single tool call: specific verb + object ("Read config.json").
 * - Multiple tool calls: grouped by tool category in order of appearance
 *   ("Read 3 files · Ran 2 commands").
 */
export function processSummary(
  blocks: readonly RunBlock[],
  options?: { live?: boolean; status?: string },
): string {
  const live = options?.live === true;
  if (blocks.length === 0) {
    return (
      options?.status ?? (live ? uiText("working") : uiText("runThinking"))
    );
  }
  const tools = blocks.filter(
    (block): block is ToolBlock => block.type === "tool",
  );
  if (live) {
    for (let index = tools.length - 1; index >= 0; index--) {
      const tool = tools[index]!;
      if (tool.status === "running") {
        return runningToolText(tool);
      }
    }
  }
  if (tools.length === 0) {
    return live ? uiText("processThinkingLive") : uiText("runThinking");
  }
  if (tools.length === 1) {
    return toolText(toolLine(tools[0]!));
  }
  const counts = new Map<ToolCategory, number>();
  for (const tool of tools) {
    const category = toolCategory(tool);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [category, count] of counts) {
    parts.push(categorySummaryText(category, count));
  }
  return parts.join(uiText("stepSeparator"));
}

/**
 * The line a reply's calls fold under: each call as its verb and object, in order, a call that
 * repeats the one before it said once; past four it says how many more there are. Undefined for
 * a reply that called nothing (its thoughts are the log's to show, not a line's).
 */
export function callsLine(blocks: readonly RunBlock[]): string | undefined {
  const lines: string[] = [];
  let more = 0;
  for (const block of blocks) {
    if (block.type !== "tool") {
      continue;
    }
    const text = toolText(toolLine(block));
    if (lines.at(-1) === text) {
      continue;
    }
    if (lines.length >= spelledOut) {
      more += 1;
    } else {
      lines.push(text);
    }
  }
  if (!lines.length) {
    return undefined;
  }
  const parts = more ? [...lines, uiText("toolMore", { count: more })] : lines;
  return parts.join(uiText("stepSeparator"));
}
