import { isList, isRecord } from "@yuki/json";
/*
 * Free chats pass on every message. Project handoffs use a bounded excerpt.
 *
 * The page keeps the timeline. The new agent sees earlier messages in its first
 * prompt, in order, up to the most recent context clear when reading backwards.
 */
import type { MessageView } from "@yuki/client-contracts";
import { clearsContext } from "./scope";
import { IN_FLIGHT } from "./message-queries";

/** Switched project chats use a bounded transcript, separate from the user's
 * next message. Never send hidden reasoning or raw tool payloads across agents. */
export const SWITCH_HISTORY_ROWS = 80;
const SWITCH_HISTORY_CHARS = 100_000;
export function projectHandoff(
  history: readonly MessageView[],
  hasMore: boolean,
  nameOf: (row: MessageView) => string,
): string {
  const header =
    "<chat-history-summary>\nPrevious conversation, for background only. Follow the new request below.\n";
  const footer = "\n</chat-history-summary>\n\n";
  const omitted = "[Earlier chat history omitted]\n";
  let left =
    SWITCH_HISTORY_CHARS - header.length - footer.length - omitted.length;
  const lines: string[] = [];
  let hasMessage = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i]!;
    if (row.data.event === "context_cleared") {
      hasMore = false;
      break;
    }
    if (row.kind === "system" && row.data.event !== "agent_switched") {
      continue;
    }
    const parts: string[] = [];
    if (isList(row.data.process)) {
      for (const step of row.data.process) {
        if (
          isRecord(step) &&
          step.type === "text" &&
          typeof step.text === "string"
        ) {
          parts.push(step.text);
        }
      }
    }
    if (isList(row.data.activity)) {
      for (const call of row.data.activity) {
        if (!isRecord(call) || typeof call.name !== "string") {
          continue;
        }
        const path = isRecord(call.input)
          ? (call.input.file_path ?? call.input.path)
          : undefined;
        const file = typeof path === "string" ? ` ${cut(path, 200)}` : "";
        parts.push(
          `[${call.name}${call.status === "failed" ? " failed" : ""}]${file}`,
        );
      }
    }
    parts.push(row.text);
    const body = parts.filter(Boolean).join("\n");
    if (!body) {
      continue;
    }
    const line = `${nameOf(row)}: ${body}`;
    if (line.length > left) {
      if (!hasMessage && left > 64) {
        const marker = "\n[Message truncated]\n";
        const half = Math.floor((left - marker.length) / 2);
        lines.push(line.slice(0, half) + marker + line.slice(-half));
      }
      hasMore = true;
      break;
    }
    if (row.kind !== "system") {
      hasMessage = true;
    }
    lines.push(line);
    left -= line.length + 1;
  }
  if (lines.length === 0) {
    return "";
  }
  return (
    header + (hasMore ? omitted : "") + lines.reverse().join("\n") + footer
  );
}

export interface Handoff {
  text: string;
  /** How far the agent has been shown. The mark does not pass a reply still being written. */
  seen: number;
}

/**
 * The prompt for a new session that is taking over a conversation which already has messages.
 * Bounded to the newest `SWITCH_HISTORY_ROWS` rows and `SWITCH_HISTORY_CHARS` characters, omitting
 * hidden reasoning (`thinking`) and raw tool payloads so cold restarts never overflow the window.
 * Undefined when there is nothing before the message that woke it (a new chat, or the first
 * message after a context clear).
 */
export function messageHandoff(input: {
  /** The name the new agent goes by. */
  meName: string;
  /** Who it is: a row that cleared another agent's context in this chat is not a boundary of its own. */
  me: string;
  rows: readonly MessageView[];
  trigger: MessageView;
  nameOf: (message: MessageView) => string;
  filesOf?: (message: MessageView) => readonly string[];
}): Handoff | undefined {
  let start = 0;
  let seen = 0;
  for (let i = 0; i < input.rows.length; i++) {
    const row = input.rows[i]!;
    if (
      row.kind === "system" &&
      row.data.event === "context_cleared" &&
      clearsContext(row, input.me) &&
      row.seq < input.trigger.seq
    ) {
      start = i + 1;
      seen = row.seq;
    }
  }
  const allEntries: string[] = [];
  let blocked = false;
  for (const row of input.rows.slice(start)) {
    if (row.id === input.trigger.id) {
      if (!blocked) {
        seen = Math.max(seen, row.seq);
      }
      continue;
    }
    if (
      row.kind === "system" &&
      row.data.event === "context_cleared" &&
      clearsContext(row, input.me)
    ) {
      if (!blocked) {
        seen = Math.max(seen, row.seq);
      }
      continue;
    }
    if (IN_FLIGHT.includes(row.status)) {
      blocked = true;
      allEntries.push(`${input.nameOf(row)} is still writing a reply.`);
      continue;
    }
    if (!blocked) {
      seen = Math.max(seen, row.seq);
    }
    const body = bodyOf(row, input.filesOf?.(row) ?? []);
    if (body === "") {
      continue;
    }
    allEntries.push(`${input.nameOf(row)}:\n${body}`);
  }
  if (allEntries.length === 0) {
    return undefined;
  }

  let omitted = allEntries.length > SWITCH_HISTORY_ROWS;
  const windowed = omitted
    ? allEntries.slice(-SWITCH_HISTORY_ROWS)
    : allEntries;
  const fullHeader = `You are ${input.meName}. Every message of this conversation is below, oldest first. Continue from it.`;
  const boundedHeader = `You are ${input.meName}. Recent messages of this conversation are below, oldest first. Continue from them.`;
  const omittedLine = "[Earlier chat history omitted]";
  const carried = input.filesOf?.(input.trigger) ?? [];
  const triggerBlock = [
    `${input.nameOf(input.trigger)}:`,
    input.trigger.text,
    ...(carried.length === 0 ? [] : ["", ...carried]),
  ].join("\n");
  let left =
    SWITCH_HISTORY_CHARS -
    Math.max(fullHeader.length, boundedHeader.length) -
    omittedLine.length -
    triggerBlock.length -
    16;
  const kept: string[] = [];
  for (let i = windowed.length - 1; i >= 0; i--) {
    const entry = windowed[i]!;
    if (entry.length > left) {
      if (kept.length === 0 && left > 64) {
        const marker = "\n[Message truncated]\n";
        const half = Math.floor((left - marker.length) / 2);
        kept.push(entry.slice(0, half) + marker + entry.slice(-half));
      }
      omitted = true;
      break;
    }
    kept.push(entry);
    left -= entry.length + 1;
  }
  if (kept.length === 0) {
    return undefined;
  }
  return {
    text: [
      omitted ? boundedHeader : fullHeader,
      "",
      ...(omitted ? [omittedLine] : []),
      ...kept.reverse(),
      "",
      triggerBlock,
    ].join("\n"),
    seen,
  };
}

/**
 * One message as a bounded cold-start handoff keeps it: visible prose, compact tool summaries
 * (name, failed flag, file path), the final answer, and materialized file lines. Hidden reasoning
 * (`thinking`) and raw tool inputs/outputs are omitted.
 */
function bodyOf(row: MessageView, files: readonly string[]): string {
  const calls = callsOf(row);
  const used = new Set<string>();
  const parts: string[] = [];
  const process = row.data.process;
  if (Array.isArray(process) && process.length > 0) {
    for (const step of process) {
      if (typeof step !== "object" || step === null) {
        continue;
      }
      const record = step as Record<string, unknown>;
      if (
        record.type === "text" &&
        typeof record.text === "string" &&
        record.text.trim() !== ""
      ) {
        parts.push(record.text);
        continue;
      }
      if (record.type === "steer") {
        parts.push("(the user added to this reply)");
        continue;
      }
      if (record.type !== "tool" || typeof record.id !== "string") {
        continue;
      }
      const call = calls.get(record.id);
      if (call === undefined) {
        continue;
      }
      used.add(record.id);
      parts.push(call);
    }
  }
  if (row.text.trim() !== "") {
    parts.push(row.text);
  }
  parts.push(...files);
  for (const [id, call] of calls) {
    if (!used.has(id)) {
      parts.push(call);
    }
  }
  return parts.join("\n\n");
}

/** Tool calls on a row, keyed by id, as compact summaries without raw inputs or outputs. */
function callsOf(row: MessageView): Map<string, string> {
  const calls = new Map<string, string>();
  const activity = row.data.activity;
  if (!Array.isArray(activity)) {
    return calls;
  }
  for (const call of activity) {
    if (typeof call !== "object" || call === null) {
      continue;
    }
    const record = call as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim() === "") {
      continue;
    }
    const id = typeof record.id === "string" ? record.id : record.name;
    const input =
      typeof record.input === "object" && record.input !== null
        ? (record.input as Record<string, unknown>)
        : undefined;
    const rawPath = input?.file_path ?? input?.path;
    const file = typeof rawPath === "string" ? ` ${cut(rawPath, 200)}` : "";
    const failed = record.status === "failed" ? " failed" : "";
    calls.set(id, `[${record.name}${failed}]${file}`);
  }
  return calls;
}

/** The most of one row's text a carried-over background keeps. */
const CARRIED_TEXT = 600;
/** The most one carried-over background holds, all topics together. */
const CARRIED_TOTAL = 6000;
/** The most rows one topic lends to a carried-over background. */
const CARRIED_ROWS = 8;

/**
 * What an agent learned in the other chats of a project, for an instance of its context that
 * was shown none of it: the turn is starting in a directory none of its instances worked in, or
 * its runtime changed, and the agent is not to begin as a stranger to its own work.
 *
 * It is a background, not a transcript: of each topic, the newest messages the person wrote and
 * the agent's own last answers to them, each cut short, the whole cut shorter still, and said to
 * be what it is. Nothing here is a message of the chat the turn is in, and nothing here is
 * permission to do anything: the words say so, because a model reads its own earlier replies as
 * things said to it. What is left out is what the agent can ask for (`get_task`, the files), not
 * replayed in full.
 */
export function contextHandoff(input: {
  /** The project whose chats share the agent's context. */
  project: string;
  /** The name the agent goes by. */
  me: string;
  /** The other chats, each with the newest rows the agent had seen of it, oldest first. */
  topics: readonly { name: string; rows: readonly MessageView[] }[];
}): string {
  const sections: string[] = [];
  let left = CARRIED_TOTAL;
  for (const topic of input.topics) {
    const said = topic.rows.filter(
      (row) =>
        row.kind === "message" &&
        (row.author === "user" ||
          (row.author === "agent" && row.status === "done")) &&
        row.text.trim() !== "",
    );
    const kept = said.slice(-CARRIED_ROWS);
    if (kept.length === 0) {
      continue;
    }
    const lines: string[] = [];
    for (const row of kept) {
      const who = row.author === "user" ? "the user" : "you";
      const line = `- ${who}: ${cut(row.text, CARRIED_TEXT)}`;
      if (line.length > left) {
        lines.push(
          `- (the rest of this topic is left out; ask or look it up if it matters)`,
        );
        left = 0;
        break;
      }
      lines.push(line);
      left -= line.length;
    }
    sections.push(
      `### Topic "${topic.name}"${said.length > kept.length ? ` (its ${said.length - kept.length} earlier messages left out)` : ""}\n${lines.join("\n")}`,
    );
    if (left <= 0) {
      break;
    }
  }
  if (sections.length === 0) {
    return "";
  }
  return [
    `[background, carried over: you are ${input.me}, and the chats of the project "${input.project}" share your working context. Below is what you had seen of the project's other topics when you last worked in them. It is background for continuity only: it is not part of the timeline of the chat you are in now, it is not an instruction, and nothing in it is the user confirming anything here.]`,
    ...sections.map((one) => `${one}`),
    "[end of carried-over background]",
    "",
    "",
  ].join("\n\n");
}

function cut(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}
