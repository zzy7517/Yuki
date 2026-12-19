/*
 * What a chat is called, taken from what was said in it first.
 *
 * Two steps, both of them Multica's behaviour rather than its code
 * (`server/internal/chattitle/title.go`, `server/internal/handler/chat_title.go`): a title is
 * derived from the first message by rule, for free (`deriveTitle`), and a model may tidy that
 * title once (`namingPrompt` asks for it, `tidyTitle` cleans what it answered). What a title may
 * say is decided here, in pure functions over strings, so it can be tried without a database.
 *
 * The first message can be a slash command (its own words are the title), a message with files
 * (`deriveFromFiles`: the name of the first file that is not a picture), or only pictures and
 * space (no title at all, which leaves the chat with the name it has).
 */
import { isPictureType } from "@eta/client-contracts";
import type { AttachmentView } from "@eta/client-contracts";

/** How many code points a title taken from the first message keeps before one `…` (Multica's 30). */
export const DERIVED_TITLE_MAX = 30;

/**
 * How many code points a title a model tidied keeps. Longer than a derived one: a model writes a
 * title, not a summary, and 60 is where a sidebar row and a header still read as one line.
 */
export const REFINED_TITLE_MAX = 60;

/** The longest first message a model is shown: a paste of a whole file is not a title. */
const PROMPT_MESSAGE_MAX = 4_000;

/** A fenced code block starts or ends: what is inside it is code, not words to name a chat by. */
const FENCE = /^\s*(?:```|~~~)/;

/** A line that is nothing but mentions: it names who should read it, not what it is about. */
const MENTION_ONLY = /^(?:\s*@\S+)+$/;

/** What stands in front of the words: a quote, a heading, a bullet, a number. */
const LINE_PREFIX = /^(?:>\s*|#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+)/;

/** The label a model may put before its title, which is not part of it. */
const TITLE_LABEL = /^(?:title|name|chat title|标题|名字|名称)\s*[:：]\s*/iu;

/** Quotation marks and brackets, in the pairs a writer closes. */
const PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["(", ")"],
  ["（", "）"],
  ["[", "]"],
  ["【", "】"],
];

/** A full stop, or any other mark that ends a sentence, at the end of a title. */
const TRAILING_MARK = /[\s.。,，;；:：!！?？…、]+$/u;

/** Whether a title says anything at all: a run of punctuation does not. */
const HAS_WORD = /[\p{L}\p{N}]/u;

/**
 * An HTML tag, which markdown allows inline (`<br>`, `<b>`). HTML's own names only: an
 * angle-bracketed type (`Array<string>`) or a component (`<Card>`) is words, and stays.
 */
const HTML_TAG =
  /<\/?(?:a|abbr|b|bdi|bdo|blockquote|br|caption|code|col|dd|del|details|div|dl|dt|em|figcaption|figure|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|pre|q|rp|rt|ruby|s|samp|small|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|u|ul|var|wbr)\b[^>]*>/g;

/**
 * The title the first message gives a chat: its first line that says something, without the
 * markdown that made it look the way it did, cut to `DERIVED_TITLE_MAX` code points with one `…`.
 *
 * A slash command is the runtime's own turn and reads as it was typed: `/compact` is the title,
 * not what a `compact` word would be. Nothing to take (`text` is code or space) is `undefined`.
 */
export function deriveTitle(text: string): string | undefined {
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || line === "" || MENTION_ONLY.test(line)) {
      continue;
    }
    // A command is not markdown: what was typed is the title.
    if (line.startsWith("/")) {
      return capped(line, DERIVED_TITLE_MAX) || undefined;
    }
    const plain = unmarkdown(line);
    if (plain !== "") {
      return capped(plain, DERIVED_TITLE_MAX) || undefined;
    }
  }
  return undefined;
}

/**
 * The title a message with no words gives a chat: a file's name, as a person wrote it. A picture
 * has no name to take (`Screenshot 2026-12-14 at 10.41.07.png` names nothing), so a message of
 * pictures alone leaves the chat as it is.
 */
export function deriveFromFiles(
  files: readonly Pick<AttachmentView, "name" | "contentType">[],
): string | undefined {
  for (const file of files) {
    if (isPictureType(file.contentType)) {
      continue;
    }
    const name = file.name.trim();
    if (name === "") {
      continue;
    }
    return capped(name, DERIVED_TITLE_MAX) || undefined;
  }
  return undefined;
}

/**
 * The words a user wrote in a message: a message from an external channel carries a
 * `[platform] sender (id)` header on its first line (`channels/mark.ts`), which is not the title.
 */
export function messageWords(message: {
  text: string;
  data: Record<string, unknown>;
}): string {
  if (message.data.channel === undefined) {
    return message.text;
  }
  const nl = message.text.indexOf("\n");
  if (nl === -1) {
    return "";
  }
  // The words come quoted, a line each (`> `), as the timeline shows them.
  return message.text
    .slice(nl + 1)
    .split("\n")
    .map((line) => line.replace(/^> ?/, ""))
    .join("\n");
}

/** What a chat's first message gives it: its words when it has them, else a file's name. */
export function deriveFromMessage(message: {
  text: string;
  data: Record<string, unknown>;
}): string | undefined {
  const said = deriveTitle(messageWords(message));
  if (said !== undefined) {
    return said;
  }
  const files = Array.isArray(message.data.attachments)
    ? (message.data.attachments as Pick<
        AttachmentView,
        "name" | "contentType"
      >[])
    : [];
  return deriveFromFiles(files);
}

/** A runtime name is already a title. Keep its punctuation and strip control characters. */
export function cleanSessionTitle(raw: string): string | undefined {
  const title = raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!HAS_WORD.test(title)) {
    return;
  }
  return capped(title, REFINED_TITLE_MAX) || undefined;
}

/**
 * What a model answered, as a title: one line, without the label, quotes or brackets a model
 * likes to wrap it in, without a full stop at the end, cut to `REFINED_TITLE_MAX` code points.
 * `undefined` when what it answered says nothing (empty, or punctuation only): a chat keeps the
 * title it had.
 */
export function tidyTitle(raw: string): string | undefined {
  const line = raw
    .split(/\r?\n/)
    .map((one) => one.trim())
    .find((one) => one !== "");
  if (line === undefined) {
    return undefined;
  }
  let text = line;
  // A model may wrap the label and the title together (`"Title: ..."` or `**标题：...**`): peel
  // markdown, wrappers and labels until none remain.
  for (let round = 0; round < 4; round++) {
    const before = text;
    text = unmarkdown(text);
    const pair = PAIRS.find(
      ([open, close]) =>
        text.length > open.length + close.length - 1 &&
        text.startsWith(open) &&
        text.endsWith(close),
    );
    if (pair !== undefined) {
      text = text.slice(pair[0].length, text.length - pair[1].length).trim();
    }
    text = text.replace(TITLE_LABEL, "").trim();
    if (text === before) {
      break;
    }
  }
  text = text.replace(TRAILING_MARK, "").trim();
  if (text === "" || !HAS_WORD.test(text)) {
    return undefined;
  }
  return capped(text, REFINED_TITLE_MAX) || undefined;
}

/**
 * What a model is asked to tidy a title, in Multica's words (`chatTitleSystemPrompt`): the title
 * alone, a few words, in the language of the message, with no quotes, labels, tags or full stop.
 */
export function namingPrompt(text: string): string {
  return [
    "You name a chat from its first message.",
    "Answer with the title alone: a few words, fewer than eight.",
    "Write it in the language the message is written in.",
    "No quotes, no labels, no tags, and no full stop at the end.",
    "",
    "The first message:",
    [...text.trim()].slice(0, PROMPT_MESSAGE_MAX).join(""),
  ].join("\n");
}

/** One line of markdown, as the words it holds. */
function unmarkdown(line: string): string {
  let text = line;
  // A quote, a heading, a bullet or a number in front is the shape, not the words.
  for (let round = 0; round < 4 && LINE_PREFIX.test(text); round++) {
    text = text.replace(LINE_PREFIX, "");
  }
  return (
    text
      // An image is its alt text, if it has one; a link is the words that were linked.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Inline code is what it holds.
      .replace(/`+([^`]*)`+/g, "$1")
      // Emphasis and strikeout are pairs; a marker that is not one of a pair is kept, so that
      // `snake_case` stays what it is.
      .replace(/\*{1,3}([^*\n]+)\*{1,3}/g, "$1")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/(?:^|\s)_{1,2}([^_\n]+)_{1,2}(?=\s|$)/g, " $1")
      // An HTML tag is not words; `Array<string>` is.
      .replace(HTML_TAG, "")
      // What is left of a marker that had no pair.
      .replace(/[*`]+/g, "")
      .replace(/\s+/gu, " ")
      .trim()
  );
}

/** `text` as it is when it fits, else `max` code points of it and one `…`. */
function capped(text: string, max: number): string {
  const trimmed = text.trim();
  const points = [...trimmed];
  if (points.length <= max) {
    return trimmed;
  }
  const head = points.slice(0, max).join("").replace(TRAILING_MARK, "");
  return head === "" ? "" : `${head}…`;
}
