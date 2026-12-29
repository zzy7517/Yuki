/*
 * What a woken agent is told.
 *
 * The files a row carries: `filesOf` says of each one where it is, or that it could not be
 * handed over (`Attachments.tell`). A row saying the context was cleared is the boundary of the
 * agents it cleared only (`clearsContext`): in a project's chat the same row is in every agent's
 * timeline.
 *
 * An agent sees the conversation through its own session, and its session only heard what was
 * said *to* it. Everything else, the user's other messages and what the other agents answered,
 * arrives with the next wake: the rows after the agent's `lastSeq`, with who said them, and then
 * the message that woke it. Pure, so the rule about what counts as seen is read in one place.
 *
 * Each earlier row says who it was for and whether they have answered, a reply still being written
 * stands in its place as a line saying so, and the section ends by saying it is background: an
 * agent once took a question the user had put to another agent, who was answering it right then,
 * for one put to itself.
 */
import type { AttachmentView, MessageView } from "@yuki/client-contracts";
import { clearsContext } from "./scope";
import { IN_FLIGHT } from "./message-queries";

/** The files a row carries, as the host keeps them in its `data` (`MessageView.data`). */
export function filesOfRow(message: MessageView): readonly AttachmentView[] {
  const kept = message.data.attachments;
  return Array.isArray(kept) ? (kept as AttachmentView[]) : [];
}

/** The most earlier rows a briefing carries; a long backlog is cut to its newest part. */
const MAX_EARLIER = 100;
/** The most of one row's text a briefing carries. */
const MAX_TEXT = 2000;

const BACKGROUND =
  "(The above is background: handled already, or not for you. Answer only the message below, unless it asks you to take up something above.)";

/**
 * Said when the session is a new one: the agent reads the conversation without having said any of
 * it, and its own lines below are what it said in a session it no longer has.
 */
const FRESH =
  "(This answer runs in a session that holds none of the conversation below: it is a new one — the runtime changed, the context was cleared, the conversation was rewound, or you were woken in a conversation that had already begun. What follows is the recent conversation, replayed for you; what went on inside any earlier session, such as the tool calls it made, is not part of it. A line of yours below is what you said then, not something said to you now.)";

export interface Briefing {
  text: string;
  /** How far the agent has now been shown: the member's new `lastSeq`. */
  seen: number;
}

export function briefing(input: {
  conversation: string;
  /** The agent being told. */
  me: string;
  /** What it has been shown so far. */
  lastSeq: number;
  /** Every row past `lastSeq`, oldest first (the trigger among them, normally). */
  rows: readonly MessageView[];
  /** The row that woke it. */
  trigger: MessageView;
  nameOf: (message: MessageView) => string;
  /** An agent's name, for the agents a row was sent to. */
  agentName: (agentId: string) => string;
  /**
   * The files of a row, as the reader is told them: a path it can open on its machine, or why it
   * cannot. Its own machine's answer, so this stays a pure function of what it is given.
   */
  filesOf?: (message: MessageView) => readonly string[];
  /**
   * Persistent `@artifact` citations attached to a row (`message.data.artifactRefs`), formatted as
   * concise lines telling the agent which artifact id/version to read.
   */
  artifactsOf?: (message: MessageView) => readonly string[];
  /**
   * The session this is told in holds none of the conversation's earlier turns: a member woken for
   * the first time, or one whose side was rebuilt under it (the runtime changed, the context was
   * cleared, the conversation was rewound). Its own earlier replies are then news to it too.
   */
  freshSession?: boolean;
}): Briefing {
  const fresh = input.freshSession === true;
  const earlier: string[] = [];
  let seen = input.lastSeq;
  // A `context_cleared` system row marks a hard context boundary for the agent being told:
  // nothing at or before it is replayed into a session (even after a steward switch or rewind
  // whose `lastSeq` started at 0). In a project's chat it is in every agent's timeline, and is
  // the boundary of the agents it cleared only.
  let startIndex = 0;
  for (let i = 0; i < input.rows.length; i++) {
    const row = input.rows[i]!;
    if (
      row.kind === "system" &&
      row.data.event === "context_cleared" &&
      clearsContext(row, input.me) &&
      row.seq < input.trigger.seq
    ) {
      startIndex = i + 1;
      seen = Math.max(seen, row.seq);
    }
  }
  const activeRows =
    startIndex === 0 ? input.rows : input.rows.slice(startIndex);
  // A reply still being written is not readable yet, and the mark must not move past it, or its
  // text would never be shown once it lands. Everything after it is shown now and shown again.
  let blocked = false;
  for (const row of activeRows) {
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
    const own = row.author === "agent" && row.agentId === input.me;
    // A task's result is written in its executor's name, and the chat's own session never ran it:
    // the main agent's runs report here, so that row is news even when the name on it is its own.
    const report = row.data.event === "task_result";
    // Its own row is what it said in this session already — unless this is a new session, in which
    // it said nothing yet, or the row is a run's report. A reply of its own still in flight is this
    // very reply, or one queued behind it: never its past.
    const mine = own && (IN_FLIGHT.includes(row.status) || (!report && !fresh));
    if (row.id === input.trigger.id || mine) {
      if (!blocked) {
        seen = Math.max(seen, row.seq);
      }
      continue;
    }
    if (IN_FLIGHT.includes(row.status)) {
      blocked = true;
      // Its text is not final, but that it is being written is news: left out, a question being
      // answered right now reads as one nobody took up. Not for another agent answering the same
      // message as this one: that is not an earlier message.
      if (row.replyToId === input.trigger.id) {
        continue;
      }
      const to = activeRows.find((other) => other.id === row.replyToId);
      earlier.push(
        `- ${input.nameOf(row)} is still writing a reply${
          to === undefined
            ? ""
            : ` to ${possessive(input.nameOf(to))} message above`
        }`,
      );
      continue;
    }
    if (!blocked) {
      seen = Math.max(seen, row.seq);
    }
    // A reply that ended with nothing to say (stopped before it began) is not news. A message
    // that said nothing but carried a file did say something, and is passed on as one.
    const rowFiles = input.filesOf?.(row) ?? [];
    const rowArtifacts = input.artifactsOf?.(row) ?? [];
    const carried = filesOfRow(row).length;
    if (
      row.text.trim() === "" &&
      carried === 0 &&
      rowFiles.length === 0 &&
      rowArtifacts.length === 0
    ) {
      continue;
    }
    const to = addressee(row, { ...input, rows: activeRows });
    const text = clip(row.text, report, report ? taskNumberOf(row) : undefined);
    const fallbackFiles =
      rowFiles.length === 0 && carried > 0
        ? `${text === "" ? "" : " "}(with ${carried} file${carried === 1 ? "" : "s"})`
        : "";
    const lineParts = [
      `- ${who(row, input, fresh, report)}:${text === "" ? "" : ` ${text}`}${fallbackFiles}${to === "" ? "" : ` ${to}`}`,
      ...rowFiles.map((fileLine) => `  ${fileLine}`),
      ...rowArtifacts.map((artLine) => `  ${artLine}`),
    ];
    earlier.push(lineParts.join("\n"));
  }

  const omitted = Math.max(0, earlier.length - MAX_EARLIER);
  const lines = omitted > 0 ? earlier.slice(omitted) : earlier;
  const parts = [`[conversation: ${input.conversation}]`];
  if (lines.length > 0) {
    if (fresh) {
      parts.push(FRESH);
    }
    parts.push(
      // Told back its own words, an agent reads them as something said to it unless the header
      // says otherwise; in a session it never spoke in, it has not looked at any of this.
      fresh ? "The conversation so far:" : "Since you last looked:",
      ...(omitted > 0 ? [`(${omitted} earlier messages left out)`] : []),
      ...lines,
      BACKGROUND,
      "",
    );
  }
  const wakeup = wakeupLabel(input.trigger);
  parts.push(
    wakeup !== undefined
      ? `${wakeup} (not a user instruction):`
      : `${input.nameOf(input.trigger)} says:`,
    input.trigger.text,
  );
  // What came with it: a message that names a file and hands over nothing reads as one without
  // files, so the files are said either way — with where they are, or why there is no path.
  const carried = input.filesOf?.(input.trigger) ?? [];
  if (carried.length > 0) {
    parts.push(
      carried.length === 1
        ? "It carries this file:"
        : "It carries these files:",
      ...carried,
    );
  }
  const cited = input.artifactsOf?.(input.trigger) ?? [];
  if (cited.length > 0) {
    parts.push(
      cited.length === 1
        ? "It cites this artifact:"
        : "It cites these artifacts:",
      ...cited,
    );
  }
  return { text: parts.join("\n"), seen };
}

/**
 * Who a row reads as. An agent's own earlier reply, replayed into a session that never said it,
 * says both that it is its own and whose it is; a task's result says what it is, since a run in
 * the agent's name is not something the chat's session said.
 */
function who(
  row: MessageView,
  input: {
    me: string;
    nameOf: (message: MessageView) => string;
  },
  fresh: boolean,
  report: boolean,
): string {
  const wakeup = wakeupLabel(row);
  if (wakeup !== undefined) {
    return wakeup;
  }
  const own = row.author === "agent" && row.agentId === input.me;
  const name = input.nameOf(row);
  if (own && (fresh || report)) {
    return `you (${name}${report ? ", task result" : ""})`;
  }
  return report ? `${name} (task result)` : name;
}

/** Label for non-user agent/worker wakeup events so they never wear a privileged `system says:` prefix. */
export function wakeupLabel(row: MessageView): string | undefined {
  const event = row.data.event;
  if (event === "worker_report") {
    return "Worker report";
  }
  if (event === "worker_question") {
    return "Worker question";
  }
  if (event === "worker_batch") {
    return "Worker updates";
  }
  if (event === "agent_request_result") {
    return "Agent reply";
  }
  if (event === "swarm_delivery") {
    return "Swarm board";
  }
  return undefined;
}

/**
 * Who a row was sent to and whether they have answered it: `(to Opus; Opus replied)`. The agents
 * it woke (`data.woke`), and the ones whose turn it steered (`data.joined`); empty for a row that
 * went to nobody.
 */
function addressee(
  row: MessageView,
  input: {
    me: string;
    rows: readonly MessageView[];
    agentName: (agentId: string) => string;
  },
): string {
  const ids = (key: string): string[] =>
    Array.isArray(row.data[key])
      ? (row.data[key] as unknown[]).filter(
          (id): id is string => typeof id === "string",
        )
      : [];
  const targets = [...new Set([...ids("woke"), ...ids("joined")])];
  if (targets.length === 0) {
    return "";
  }
  const name = (id: string): string =>
    id === input.me ? "you" : input.agentName(id);
  const to = targets.map((id) =>
    id === input.me ? `${input.agentName(id)} — you` : input.agentName(id),
  );
  const replies = input.rows.filter(
    (reply) =>
      reply.author === "agent" &&
      reply.replyToId === row.id &&
      reply.agentId !== null &&
      targets.includes(reply.agentId),
  );
  // Replied: a reply of theirs that ended with something said. A reply still running is noted
  // too, so a question being answered right now is not taken up twice.
  const replied = targets.filter((id) =>
    replies.some(
      (reply) =>
        reply.agentId === id &&
        !IN_FLIGHT.includes(reply.status) &&
        reply.text.trim() !== "",
    ),
  );
  const answering = targets.filter(
    (id) =>
      !replied.includes(id) &&
      replies.some(
        (reply) => reply.agentId === id && IN_FLIGHT.includes(reply.status),
      ),
  );
  const notes = [`to ${to.join(", ")}`];
  if (replied.length > 0) {
    notes.push(`${replied.map((item) => name(item)).join(", ")} replied`);
  }
  if (answering.length > 0) {
    notes.push(`${answering.map(name).join(", ")} still answering`);
  }
  return `(${notes.join("; ")})`;
}

function possessive(name: string): string {
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}

function taskNumberOf(row: MessageView): number | undefined {
  if (typeof row.data.taskNumber === "number") {
    return row.data.taskNumber;
  }
  const matched = /^#(\d+)\b/u.exec(row.text.trimStart());
  return matched?.[1] !== undefined ? Number(matched[1]) : undefined;
}

function clip(text: string, report: boolean, taskNumber?: number): string {
  if (text.length <= MAX_TEXT) {
    return text;
  }
  const note = report
    ? taskNumber !== undefined
      ? ` (truncated; call get_task #${taskNumber} for full output)`
      : " (truncated; call get_task for full output)"
    : "";
  return `${text.slice(0, MAX_TEXT)}...${note}`;
}
