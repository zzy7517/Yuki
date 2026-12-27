/*
 * What a reply keeps once its run is over: its answer, what it thought, the steps it took and the
 * tool calls it made, read from the rows the run committed. The rules are the clients'
 * the reply is drawn from these while it runs, and from what is kept here after, and the two must
 * read the same.
 *
 * - The text at the end, after the last thought or tool call, is the reply's answer; everything
 *   before it is the process, in the order it happened.
 * - A call is one entry of `activity`, named by its call id; the process steps point at it.
 */
import {
  type AgentMessage,
  type JsonValue,
  type ProcessStep,
  type RunBlock,
  type ToolActivity,
  isGenerativeUiTool,
  isRenderUiTool,
  isShowWidgetTool,
  splitReply,
} from "@yuki/client-contracts";

/** A tool result's text: its text parts joined. */
const MAX_OUTPUT = 4000;
/** How much of one string in a call's arguments is kept. */
const MAX_VALUE = 600;
/** How many items of one list in a call's arguments are kept. */
const MAX_ITEMS = 100;
/** A call's arguments, kept whole, up to this; past it only their shape is said. */
const MAX_INPUT = 8000;

/** A reply as it is kept on its row: `text`, `thinking`, `data.process`, `data.activity`. */
interface ReplyText {
  text: string;
  thinking: string;
  process: ProcessStep[];
  activity: ToolActivity[];
}

type Block = RunBlock;

/** The text parts of a tool result, as one text. */
function resultText(
  row: Extract<AgentMessage, { role: "toolResult" }>,
): string {
  return row.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

/** The exit status a result carries, when it carries one. */
function exitCodeOf(details: JsonValue | undefined): number | undefined {
  if (
    typeof details !== "object" ||
    details === null ||
    Array.isArray(details)
  ) {
    return undefined;
  }
  const code = (details as Record<string, JsonValue | undefined>).exitCode;
  return typeof code === "number" ? code : undefined;
}

/** Preserve `show_widget` HTML or `render_ui` OpenUI Lang code and title for replay & Artifact export. */
function widgetDetailsOf(
  name: string,
  details: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
  if (
    typeof details !== "object" ||
    details === null ||
    Array.isArray(details)
  ) {
    return undefined;
  }
  const rec = details as Record<string, JsonValue | undefined>;
  const out: Record<string, JsonValue> = {};
  if (isShowWidgetTool(name) && typeof rec.widget_code === "string") {
    out.widget_code = rec.widget_code;
  }
  if (isRenderUiTool(name) && typeof rec.code === "string") {
    out.code = rec.code;
  }
  if (typeof rec.title === "string") {
    out.title = rec.title;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Read a finished run's rows. The run's first user row is the briefing it began with and is not
 * a step; one after that is words the user put into the run, drawn as a `steer`.
 */
export function replyOf(rows: readonly AgentMessage[]): ReplyText {
  const blocks: Block[] = [];
  const activity: ToolActivity[] = [];
  const calls = new Map<string, ToolActivity>();
  const widgetInputs = new Map<string, Record<string, JsonValue>>();
  let briefing = true;
  let at = 0;
  for (const row of rows) {
    if (row.role === "user") {
      if (briefing) {
        briefing = false;
        continue;
      }
      blocks.push({ type: "steer", id: `step${at++}` });
      continue;
    }
    briefing = false;
    if (row.role === "assistant") {
      for (const part of row.content) {
        if (part.type === "thinking") {
          blocks.push({
            type: "thinking",
            id: `step${at++}`,
            text: part.thinking,
          });
        } else if (part.type === "text") {
          if (part.text !== "") {
            blocks.push({ type: "text", id: `step${at++}`, text: part.text });
          }
        } else {
          // A call the run ended before the result of stays failed (see `fold.ts`).
          if (isGenerativeUiTool(part.name)) {
            const rawWidget = widgetDetailsOf(
              part.name,
              part.arguments as JsonValue,
            );
            if (rawWidget !== undefined) {
              widgetInputs.set(part.id, rawWidget);
            }
          }
          const call: ToolActivity = {
            id: part.id,
            name: part.name,
            input: shown(part.arguments),
            status: "failed",
          };
          activity.push(call);
          calls.set(part.id, call);
          blocks.push({
            type: "tool",
            ...call,
            input: call.input ?? {},
            output: call.output,
          });
        }
      }
      continue;
    }
    if (row.role !== "toolResult") {
      continue;
    }
    const call = calls.get(row.toolCallId);
    if (call === undefined) {
      continue;
    }
    const output = resultText(row);
    if (output !== "") {
      call.output = output.slice(0, MAX_OUTPUT);
    }
    call.status = row.isError ? "failed" : "completed";
    const exitCode = exitCodeOf(row.details);
    const widgetDetails = isGenerativeUiTool(call.name)
      ? (widgetDetailsOf(call.name, row.details) ??
        (row.isError ? undefined : widgetInputs.get(call.id)))
      : undefined;
    if (exitCode !== undefined || widgetDetails !== undefined) {
      call.details = {
        ...(widgetDetails ?? {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
    }
    const index = blocks.findIndex(
      (block) => block.type === "tool" && block.id === call.id,
    );
    if (index >= 0) {
      blocks[index] = {
        type: "tool",
        ...call,
        input: call.input ?? {},
        output: call.output,
      };
    }
  }
  const { steps: process, answer } = splitReply(blocks);
  return {
    text: answer
      .flatMap((step) => (step.type === "text" ? [step.text] : []))
      .join("\n\n"),
    thinking: blocks
      .flatMap((step) => (step.type === "thinking" ? [step.text] : []))
      .join("\n\n"),
    // The process keeps the order; the calls themselves are read from `activity` by id.
    process: process.map((step) =>
      step.type === "tool"
        ? { type: "tool" as const, id: step.id }
        : step.type === "steer"
          ? { type: "steer" as const }
          : { type: step.type, text: step.text },
    ),
    activity,
  };
}

/** A call's arguments with long values cut; a set still too large to keep is said by its size alone. */
function shown(arguments_: Record<string, unknown>): unknown {
  const cut = compact(arguments_);
  return JSON.stringify(cut).length > MAX_INPUT
    ? { tooLargeToKeep: true }
    : cut;
}

/** A call's arguments with long values cut: enough to see what it asked for. */
function compact(value: unknown, depth = 0): unknown {
  if (depth > 12) {
    return "…";
  }
  if (typeof value === "string") {
    return value.length > MAX_VALUE
      ? `${value.slice(0, MAX_VALUE)}… (${value.length} characters)`
      : value;
  }
  if (Array.isArray(value)) {
    const kept = value
      .slice(0, MAX_ITEMS)
      .map((item) => compact(item, depth + 1));
    return value.length > MAX_ITEMS
      ? [...kept, `… (${value.length - MAX_ITEMS} more)`]
      : kept;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        compact(item, depth + 1),
      ]),
    );
  }
  return value;
}
