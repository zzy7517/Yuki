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

const readTools = /^(?:read|readfile|view|cat|notebookread)$/;
const searchTools = /^(?:grep|glob|find|ls|list|search|codesearch|websearch)$/;
const fetchTools = /^(?:webfetch|fetch|httpget|curl)$/;

function keyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}

/** The last stretch of a path: what a reader knows a file by. */
export function fileName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const last = trimmed.split(/[\\/]/).at(-1) ?? trimmed;
  return last || trimmed;
}

const cut = (text: string) => {
  const squashed = text.trim().replace(/\s+/g, " ");
  return squashed.length <= objectLimit
    ? squashed
    : `${squashed.slice(0, objectLimit)}…`;
};

function field(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const fields = input as Record<string, unknown>;
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** A call as a verb and its object; a call nothing is known of keeps its own name as both. */
export function toolLine(tool: ToolBlock): { verb: string; object: string } {
  const shape = shapeOf(tool);
  const input = tool.input;
  const say = (verb: Verb, object: string) => ({
    verb: uiText(verb),
    object,
  });
  if (shape.kind === "command") return say("toolRan", cut(shape.command));
  if (shape.kind === "patch") {
    const first = shape.files[0]?.path ?? "";
    return say(
      "toolEdited",
      cut(fileName(first)) +
        (shape.files.length > 1 ? ` +${shape.files.length - 1}` : ""),
    );
  }
  if (shape.kind === "write")
    return say("toolWrote", cut(fileName(shape.path)));
  if (shape.kind === "plan") return say("toolPlanned", "");
  const key = keyOf(tool.name.split("__").at(-1) ?? tool.name);
  const path = field(input, ["file_path", "path", "file"]);
  if (readTools.test(key) && path !== undefined)
    return say("toolRead", cut(fileName(path)));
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
  )
    return say("toolEdited", cut(fileName(path)));
  if (path !== undefined) return say("toolRead", cut(fileName(path)));
  // The run inspector may summarize arbitrary arguments. A collapsed
  // timeline label must never echo a report, a comment or a private field.
  const detail =
    key === "esmrun"
      ? field(input, ["script"])
      : key === "askuser"
        ? field(input, ["question"])
        : undefined;
  return { verb: tool.name, object: detail ? cut(detail) : "" };
}

/** `Read config.json`: the verb and the object, or the verb alone. */
export function toolText(line: { verb: string; object: string }): string {
  return line.object ? `${line.verb} ${line.object}` : line.verb;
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
    if (block.type !== "tool") continue;
    const text = toolText(toolLine(block));
    if (lines.at(-1) === text) continue;
    if (lines.length >= spelledOut) more += 1;
    else lines.push(text);
  }
  if (!lines.length) return undefined;
  const parts = more ? [...lines, uiText("toolMore", { count: more })] : lines;
  return parts.join(uiText("stepSeparator"));
}
