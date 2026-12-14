/*
 * Every message of a chat, given to an agent who just took the seat.
 *
 * The page keeps the timeline. The new agent's session is empty: it never ran those turns, so the
 * only way the messages reach it is to be written into its first prompt, in order, in full.
 * Nothing is cut. A context clear stays a clear: messages at or before that divider were dropped
 * on purpose, and switching agents does not bring them back.
 */
import type { MessageView } from "@eta/client-contracts";
import { IN_FLIGHT } from "./store";

export interface Handoff {
  text: string;
  /** How far the agent has been shown. The mark does not pass a reply still being written. */
  seen: number;
}

/**
 * The prompt for a new session that is taking over a conversation which already has messages.
 * Undefined when there is nothing before the message that woke it (a new chat, or the first
 * message after a context clear).
 */
export function messageHandoff(input: {
  /** The name the new agent goes by. */
  meName: string;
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
      row.seq < input.trigger.seq
    ) {
      start = i + 1;
      seen = row.seq;
    }
  }
  const lines: string[] = [];
  let blocked = false;
  for (const row of input.rows.slice(start)) {
    if (row.id === input.trigger.id) {
      if (!blocked) seen = Math.max(seen, row.seq);
      continue;
    }
    if (row.kind === "system" && row.data.event === "context_cleared") {
      if (!blocked) seen = Math.max(seen, row.seq);
      continue;
    }
    if (IN_FLIGHT.includes(row.status)) {
      blocked = true;
      lines.push(`${input.nameOf(row)} is still writing a reply.`);
      continue;
    }
    if (!blocked) seen = Math.max(seen, row.seq);
    const body = bodyOf(row, input.filesOf?.(row) ?? []);
    if (body === "") continue;
    lines.push(`${input.nameOf(row)}:\n${body}`);
  }
  if (lines.length === 0) return undefined;
  const carried = input.filesOf?.(input.trigger) ?? [];
  return {
    text: [
      `You are ${input.meName}. Every message of this conversation is below, oldest first. Continue from it.`,
      "",
      ...lines,
      "",
      `${input.nameOf(input.trigger)}:`,
      input.trigger.text,
      ...(carried.length === 0 ? [] : ["", ...carried]),
    ].join("\n"),
    seen,
  };
}

/**
 * One message as the page keeps it: what was thought and said along the way, the answer, the
 * files, and each tool call with what it was given and what it returned.
 */
function bodyOf(row: MessageView, files: readonly string[]): string {
  const calls = callsOf(row);
  const used = new Set<string>();
  const parts: string[] = [];
  const process = row.data.process;
  if (Array.isArray(process) && process.length > 0) {
    for (const step of process) {
      if (typeof step !== "object" || step === null) continue;
      const record = step as Record<string, unknown>;
      if (
        (record.type === "thinking" || record.type === "text") &&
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
      if (record.type !== "tool" || typeof record.id !== "string") continue;
      const call = calls.get(record.id);
      if (call === undefined) continue;
      used.add(record.id);
      parts.push(call);
    }
  } else if (row.thinking.trim() !== "") {
    parts.push(row.thinking);
  }
  if (row.text.trim() !== "") parts.push(row.text);
  parts.push(...files);
  for (const [id, call] of calls) if (!used.has(id)) parts.push(call);
  return parts.join("\n\n");
}

/** Tool calls on a row, keyed by id, as one block of text each. */
function callsOf(row: MessageView): Map<string, string> {
  const calls = new Map<string, string>();
  const activity = row.data.activity;
  if (!Array.isArray(activity)) return calls;
  for (const call of activity) {
    if (typeof call !== "object" || call === null) continue;
    const record = call as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim() === "") continue;
    const id = typeof record.id === "string" ? record.id : record.name;
    const failed = record.status === "failed" ? " (failed)" : "";
    const lines = [`${record.name}${failed}`];
    if (record.input !== undefined)
      lines.push(
        typeof record.input === "string"
          ? record.input
          : JSON.stringify(record.input),
      );
    if (typeof record.output === "string" && record.output.trim() !== "")
      lines.push(record.output.trim());
    calls.set(id, lines.join("\n"));
  }
  return calls;
}
