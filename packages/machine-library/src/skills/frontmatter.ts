/*
 * What a `SKILL.md` says of its skill, and what the skill is then called.
 *
 * A skill is called by the `name` of its front matter, which is the name of its folder in an
 * agent's skills folder; its `description` is what an agent reads first, to know when to read the
 * rest. The front matter is the block between `---` on the first line and the next `---` line.
 *
 * The host has no YAML library, and does not take one for two scalars. What is read here is the
 * part of YAML that a `SKILL.md` is written in: `key: value` lines at the margin, whose value is
 * a plain scalar (which may run on over indented lines), a single- or double-quoted scalar on one
 * line, or a block scalar (`|`, `>`) with its indented lines; and a key with nothing after its
 * colon, under which something is nested, which is skipped whole. A block with anything else in
 * it is `unreadable`: one the reader could not be sure it splits where YAML does (a plain value
 * holding `: `, one starting with a flow collection, an anchor, an alias or a tag, a tab where
 * YAML wants spaces, no closing `---`). That costs the skill its name and its description, and
 * nothing else: it then goes by its folder's name, which is what a runtime that cannot read the
 * block does too. So a `SKILL.md` nobody wrote for this host is added, not refused.
 *
 * A name is a folder's name, so every character outside `A-Z a-z 0-9 _ -` becomes `-`. A name
 * that would lose a letter or a digit that way (one in another script, `CTF•密码学`), or that
 * would leave nothing but dashes (`.`), is not used: the skill goes by its folder's name instead,
 * which is what the user sees it as on the disk. What is refused is only a name that is nothing,
 * `.`, or `..`, after the folder's was tried too.
 */
export interface Identity {
  /** The skill's name: its folder's name wherever it is placed. */
  name: string;
  description: string;
  frontmatter: "ok" | "unreadable";
}

/** What the front matter gave, for the keys a skill is read by. */
interface FrontMatter {
  readable: boolean;
  name: string | undefined;
  description: string | undefined;
}

const NOTHING: FrontMatter = {
  readable: true,
  name: undefined,
  description: undefined,
};

const UNREADABLE: FrontMatter = {
  readable: false,
  name: undefined,
  description: undefined,
};

/** A value the reader cannot stand behind. */
const NOT_READ: unique symbol = Symbol("not read");

/**
 * Where the reader is in the file's lines: a block scalar and a nested block both take more than
 * the line they start on.
 */
interface Place {
  line: number;
}

/** The block's lines, with the byte order mark off the first. */
const linesOf = (text: string): string[] =>
  text.replace(/^\uFEFF/u, "").split(/\r?\n/u);

/** The next lines that are blank or indented: what is nested under a key with no value of its own. */
function skipNested(lines: string[], at: Place): void {
  while (at.line < lines.length) {
    const line = lines[at.line];
    if (line === undefined || (line.trim() !== "" && !/^[ \t]/u.test(line))) {
      break;
    }
    at.line += 1;
  }
}

/**
 * A plain scalar, on one line: its comment is left out (a `#` that follows a space). `NOT_READ`
 * when it holds what YAML reads as structure: `: ` is a mapping inside it, a closing colon an
 * empty value.
 */
function plain(line: string): string | typeof NOT_READ {
  const comment = /[ \t]#/u.exec(line);
  const value = (
    comment === null ? line : line.slice(0, comment.index)
  ).trimEnd();
  if (value.includes(": ") || value.endsWith(":")) {
    return NOT_READ;
  }
  return value;
}

/** A double-quoted scalar's escapes of one character, as YAML reads them. */
const ESCAPED: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
  b: "\b",
  v: "\v",
  f: "\f",
  a: "\x07",
  e: "\x1b",
  " ": " ",
  "/": "/",
  "\\": "\\",
  '"': '"',
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

/** A double-quoted scalar's escapes, as YAML reads them; one it does not have is `NOT_READ`. */
function unescaped(inner: string): string | typeof NOT_READ {
  let out = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = inner[index + 1];
    if (next === undefined) {
      return NOT_READ;
    }
    if (next in ESCAPED) {
      out += ESCAPED[next];
      index += 1;
      continue;
    }
    const width = next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
    const digits = inner.slice(index + 2, index + 2 + width);
    if (!/^[0-9a-fA-F]+$/u.test(digits)) {
      return NOT_READ;
    }
    out += String.fromCodePoint(parseInt(digits, 16));
    index += 1 + width;
  }
  return out;
}

/** A quoted scalar on one line, with a comment allowed after it; `NOT_READ` for any other shape. */
function quoted(value: string, quote: "'" | '"'): string | typeof NOT_READ {
  const body =
    quote === "'"
      ? /^'((?:[^']|'')*)'[ \t]*(?:#.*)?$/u.exec(value)
      : /^"((?:[^"\\]|\\.)*)"[ \t]*(?:#.*)?$/u.exec(value);
  const text = body?.[1];
  if (text === undefined) {
    return NOT_READ;
  }
  return quote === "'" ? text.replaceAll("''", "'") : unescaped(text);
}

/** The lines of a block scalar, each without the indentation it shares. */
function blockLines(lines: string[], at: Place): string[] | typeof NOT_READ {
  const body: string[] = [];
  while (at.line < lines.length) {
    const line = lines[at.line]!;
    if (line.trim() === "") {
      body.push("");
      at.line += 1;
      continue;
    }
    if (!/^[ \t]/u.test(line)) {
      break;
    }
    body.push(line);
    at.line += 1;
  }
  const first = body.find((line) => line !== "") ?? "";
  const indent = /^[ \t]*/u.exec(first)?.[0].length ?? 0;
  const kept: string[] = [];
  for (const line of body) {
    const lead = /^[ \t]*/u.exec(line)?.[0] ?? "";
    // The indentation of a block scalar is spaces; a tab there is one the reader cannot place.
    if (lead.startsWith("\t")) {
      return NOT_READ;
    }
    kept.push(line.slice(Math.min(indent, lead.length)));
  }
  return kept;
}

/**
 * A folded block: a break between two lines of text is a space, a blank line is one break, and a
 * line indented further than the block keeps its break.
 */
function folded(lines: readonly string[]): string {
  let out = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index === 0) {
      out += line;
      continue;
    }
    const prev = lines[index - 1]!;
    if (line === "") {
      out += "\n";
      continue;
    }
    if (prev === "") {
      out += line;
      continue;
    }
    const kept = line.startsWith(" ") || prev.startsWith(" ");
    out += (kept ? "\n" : " ") + line;
  }
  return out;
}

/** The value after a key's colon, and the lines it runs on over (`at` moves past them). */
function valueOf(
  rest: string,
  lines: string[],
  at: Place,
): string | typeof NOT_READ {
  const value = rest.trim();
  // Nothing of its own: what is nested under the key is not looked into.
  if (value === "" || value.startsWith("#")) {
    skipNested(lines, at);
    return "";
  }
  const first = value[0]!;
  if (first === "|" || first === ">") {
    // `|` or `>`, a chomping or an indentation indicator, and a comment: nothing else on the line.
    if (!/^[|>](?:[+-][1-9]?|[1-9][+-]?)?[ \t]*(?:#.*)?$/u.test(value)) {
      return NOT_READ;
    }
    const body = blockLines(lines, at);
    if (body === NOT_READ) {
      return NOT_READ;
    }
    return first === "|" ? body.join("\n") : folded(body);
  }
  if (first === "'" || first === '"') {
    return quoted(value, first);
  }
  // A flow collection, an anchor, an alias, a tag, a reserved sign: YAML reads more than a scalar there.
  if ("{[*&!|%@`".includes(first)) {
    return NOT_READ;
  }
  const firstLine = plain(value);
  if (firstLine === NOT_READ) {
    return NOT_READ;
  }
  const parts = [firstLine];
  while (at.line < lines.length) {
    const line = lines[at.line]!;
    // A plain scalar runs on over indented lines; a blank one ends it.
    if (line.trim() === "" || !/^[ \t]/u.test(line)) {
      break;
    }
    const part = plain(line.trim());
    if (part === NOT_READ) {
      return NOT_READ;
    }
    parts.push(part);
    at.line += 1;
  }
  return parts.join(" ");
}

/**
 * The front matter of a `SKILL.md`: `readable` false when the block is there and could not be
 * read (the skill then has no name and no description of its own). A file without a block has
 * none to read, which is not a fault.
 */
export function readFrontMatter(text: string): FrontMatter {
  const lines = linesOf(text);
  if (lines[0]?.trimEnd() !== "---") {
    return NOTHING;
  }
  const values = new Map<string, string>();
  const at: Place = { line: 1 };
  while (at.line < lines.length) {
    const line = lines[at.line]!;
    // `---` at the margin ends the block. One indented never comes this far: it is a line of a
    // block scalar, or under a key, and those took it.
    if (/^---[ \t]*$/u.test(line)) {
      return {
        readable: true,
        name: values.get("name"),
        description: values.get("description"),
      };
    }
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      at.line += 1;
      continue;
    }
    // What is looked for is a key at the margin and its value on the same line. An indented
    // line (a tab for indentation among them), a list item, a line with no colon: a block that is
    // not a mapping of scalars.
    // The space after a key's colon is a space. A tab there is one YAML does not take as a space.
    const entry = /^([^\s#][^:]*?) *:(?: +(.*))?$/u.exec(line);
    if (entry === null) {
      return UNREADABLE;
    }
    const [, key, rest = ""] = entry;
    at.line += 1;
    const value = valueOf(rest, lines, at);
    if (value === NOT_READ) {
      return UNREADABLE;
    }
    values.set(key!, value.trim());
  }
  return UNREADABLE;
}

/** A name as a folder's name: every character a folder's name does not take here is a `-`. */
export const asFolderName = (name: string): string =>
  name.replaceAll(/[^A-Za-z0-9_-]/gu, "-");

/** Whether turning a name into a folder's name would lose a letter or a digit of it. */
const losesLetterOrDigit = (name: string): boolean =>
  /[\p{L}\p{N}]/u.test(name.replaceAll(/[A-Za-z0-9]/gu, ""));

/** Whether a name has in it anything but what a folder's name replaces: a letter, a digit or an underscore. */
const keepsSomething = (name: string): boolean => /[A-Za-z0-9_]/u.test(name);

/**
 * What a skill is called and says of itself, from its `SKILL.md` and its folder's name: the
 * front matter's name, or the folder's when there is none or when the name is in a writing that
 * a folder's name cannot keep (one that would lose its letters, or leave nothing but dashes).
 * Undefined when neither gives a name a folder can have.
 */
export function identityOf(text: string, folder: string): Identity | undefined {
  const front = readFrontMatter(text);
  const asked = front.name?.trim();
  const named =
    front.readable &&
    asked !== undefined &&
    asked !== "" &&
    !losesLetterOrDigit(asked) &&
    keepsSomething(asked);
  const name = asFolderName(named ? asked! : folder);
  // Nothing a folder can be called.
  if (name === "" || name === "." || name === "..") {
    return undefined;
  }
  return front.readable
    ? { name, description: front.description?.trim() ?? "", frontmatter: "ok" }
    : { name, description: "", frontmatter: "unreadable" };
}
