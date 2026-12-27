import type {
  McpArgs,
  McpMarketView,
  McpServerView,
  McpTransport,
} from "@yuki/client-contracts";

/**
 * What the editor of a server holds, between what is on a row and what is sent to the host.
 * Pure: nothing here reads the host or the words.
 */

/**
 * One line of the environment or of the headers: a name and a value. A line that is `saved`
 * names a value the host keeps and never sends: its field is empty, and stays empty unless the
 * user types a value in its place.
 */
export interface KeyValue {
  /** Its own, so a list keeps each line where it is while others are written. */
  id: number;
  name: string;
  value: string;
  saved: boolean;
  /** What the value is, where a server from the Registry says. */
  hint?: string;
  /** The server cannot run without a value. */
  required?: boolean;
}

export interface Draft {
  name: string;
  transport: McpTransport;
  command: string;
  /** The arguments on one line, as they are written in a terminal. */
  args: string;
  env: KeyValue[];
  url: string;
  headers: KeyValue[];
  direct: boolean;
  enabled: boolean;
  agents: string[];
  about: string;
}

/** One server as it is read out of pasted JSON, before it is a draft. */
export interface Launch {
  /** As the JSON named it; empty when it did not. */
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
}

let given = 0;

/** A line of a key-value editor. */
export const line = (fields: Omit<KeyValue, "id">): KeyValue => {
  given += 1;
  return { id: given, ...fields };
};

const blank = (): KeyValue => line({ name: "", value: "", saved: false });

export const emptyDraft = (): Draft => ({
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  env: [blank()],
  url: "",
  headers: [blank()],
  direct: false,
  enabled: true,
  agents: [],
  about: "",
});

/** The row as the editor opens it. */
export function draftOf(server: McpServerView): Draft {
  const stdio = server.transport === "stdio";
  const saved = (names: readonly string[]): KeyValue[] => [
    ...names.map((name) => line({ name, value: "", saved: true })),
    blank(),
  ];
  return {
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    args: joinArgs(server.args),
    env: stdio ? saved(server.envNames) : [blank()],
    url: server.url ?? "",
    headers: stdio ? [blank()] : saved(server.headerNames),
    direct: server.direct,
    enabled: server.enabled,
    agents: [...server.agents],
    about: server.about ?? "",
  };
}

/** What the Registry says of a server, as the editor opens it to be added. */
export function draftOfMarket(item: McpMarketView): Draft {
  const lines = (
    ones: McpMarketView["env"] | McpMarketView["headers"],
  ): KeyValue[] => [
    ...ones.map((one) =>
      line({
        name: one.name,
        value: one.value ?? "",
        saved: false,
        ...(one.description === null ? {} : { hint: one.description }),
        ...(one.required ? { required: true } : {}),
      }),
    ),
  ];
  return {
    name: item.name,
    transport: item.transport,
    command: item.command ?? "",
    args: joinArgs(item.args),
    env: item.transport === "stdio" ? [...lines(item.env), blank()] : [blank()],
    url: item.url ?? "",
    headers:
      item.transport === "stdio"
        ? [blank()]
        : [...lines(item.headers), blank()],
    direct: false,
    enabled: true,
    agents: [],
    about: item.description.slice(0, 200),
  };
}

/** A server read out of JSON, as the editor opens it. */
export function draftOfLaunch(one: Launch): Draft {
  const rows = (values: Record<string, string>): KeyValue[] => [
    ...Object.entries(values).map(([name, value]) =>
      line({ name, value, saved: false }),
    ),
    blank(),
  ];
  const stdio = one.transport === "stdio";
  return {
    name: one.name,
    transport: one.transport,
    command: one.command ?? "",
    args: joinArgs(one.args),
    env: stdio ? rows(one.env) : [blank()],
    url: one.url ?? "",
    headers: stdio ? [blank()] : rows(one.headers),
    direct: false,
    enabled: true,
    agents: [],
    about: "",
  };
}

/** A command line cut the way a shell cuts it: spaces between words, `'…'` and `"…"` keeping
 * what is inside them, and a `\` before a character. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let word = "";
  let started = false;
  let quote: string | undefined;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at] as string;
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else if (char === "\\" && quote === '"' && at + 1 < line.length) {
        at += 1;
        word += line[at];
      } else {
        word += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\" && at + 1 < line.length) {
      at += 1;
      word += line[at];
      started = true;
      continue;
    }
    if (/\s/u.test(char)) {
      if (started) {
        out.push(word);
      }
      word = "";
      started = false;
      continue;
    }
    word += char;
    started = true;
  }
  if (started) {
    out.push(word);
  }
  return out;
}

/** Arguments on one line again, each in quotes where it has a space or a quote of its own. */
export function joinArgs(args: readonly string[]): string {
  return args
    .map((arg) =>
      arg === "" || /[\s"'\\]/u.test(arg)
        ? `"${arg.replaceAll(/(["\\])/gu, String.raw`\$1`)}"`
        : arg,
    )
    .join(" ");
}

/** The lines of a key-value editor that are to be sent: a name, and a value or the saved one. */
function sent(
  rows: readonly KeyValue[],
): Record<string, string | null> | undefined {
  const out: Record<string, string | null> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name === "") {
      continue;
    }
    out[name] = row.value === "" && row.saved ? null : row.value;
  }
  return Object.keys(out).length === 0 && rows.every((row) => !row.saved)
    ? undefined
    : out;
}

/**
 * A key-value editor as the JSON writes it. A value the host keeps cannot be written (the page
 * is never told it), so its name is written with an empty value, which reads back as "as it
 * was" ([[keeping]]): without the name the server would lose the value on the way back.
 */
function named(rows: readonly KeyValue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name === "") {
      continue;
    }
    if (row.value !== "") {
      out[name] = row.value;
    } else if (row.saved && !Object.hasOwn(out, name)) {
      out[name] = "";
    }
  }
  return out;
}

/**
 * The lines of values read out of the JSON, where a value left empty under a name the server
 * already keeps is the saved one: it keeps it, as an empty field does in the form, instead of
 * an empty value written over it. A new server has nothing saved: its empty values are its own.
 */
export function keeping<T extends Pick<Draft, "env" | "headers">>(
  draft: T,
  existing?: Pick<McpServerView, "envNames" | "headerNames">,
): T {
  if (existing === undefined) {
    return draft;
  }
  const marked = (rows: KeyValue[], names: readonly string[]): KeyValue[] =>
    rows.map((row) =>
      row.value === "" && names.includes(row.name.trim())
        ? { ...row, saved: true }
        : row,
    );
  return {
    ...draft,
    env: marked(draft.env, existing.envNames),
    headers: marked(draft.headers, existing.headerNames),
  };
}

/** The part of what is sent to the host that says how the server is started. */
export function launchOf(
  draft: Draft,
): Pick<
  McpArgs["add"],
  "transport" | "command" | "args" | "env" | "url" | "headers" | "direct"
> {
  if (draft.transport === "stdio") {
    return {
      transport: "stdio",
      command: draft.command.trim(),
      args: splitArgs(draft.args),
      env: sent(draft.env),
      direct: draft.direct,
    };
  }
  return {
    transport: draft.transport,
    command: null,
    url: draft.url.trim(),
    headers: sent(draft.headers),
    direct: false,
  };
}

/** What is sent to the host to add the draft as a server. */
export function addOf(draft: Draft): McpArgs["add"] {
  return {
    name: draft.name.trim(),
    ...launchOf(draft),
    enabled: draft.enabled,
    agents: [...draft.agents],
    about: draft.about.trim() === "" ? null : draft.about,
  };
}

/** A name for the catalog from what starts the server or where it lives: the package's or the
 * binary's name, or the address's host, without what says only that it is an MCP server. */
export function suggestName(source: string): string {
  const words = source
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");
  const first = words[0] ?? "";
  let base = first;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(first)) {
    try {
      base = new URL(first).hostname;
    } catch {
      // Not an address after all: its first word is what there is.
    }
    base = base.replace(/^(www|mcp|api)\./iu, "");
    const end = /\.([a-z]{2,})$/iu.exec(base);
    if (
      end !== null &&
      HOST_ENDS.some((top) => top === end[1]?.toLowerCase())
    ) {
      base = base.slice(0, end.index);
    }
  } else {
    // What a package runner is told to run is its first word that is neither a flag nor what it
    // was asked to do (`run`, `dlx`): the package, the image, the script.
    const last = lastPart(first);
    if (RUNNERS.has(last.toLowerCase())) {
      let at = 1;
      while (
        at < words.length &&
        (words[at]?.startsWith("-") ||
          DOING.has((words[at] ?? "").toLowerCase()))
      ) {
        at += 1;
      }
      base = words[at] ?? first;
    } else {
      base = first;
    }
  }
  const version = base.lastIndexOf("@");
  if (version > 0) {
    base = base.slice(0, version);
  }
  // A package under a scope is named by what is after the scope, unless that says only that it
  // is an MCP server (`@playwright/mcp` is Playwright's).
  const scoped = /^@([^/]+)\/(.+)$/u.exec(base);
  const rest = scoped === null ? "" : plain(scoped[2]);
  base =
    scoped === null
      ? plain(lastPart(base))
      : rest === "" || rest === "mcp" || rest === "server"
        ? plain(scoped[1])
        : rest;
  return base
    .replaceAll(/[^A-Za-z0-9_-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 64);
}

/** A name without what says only how it is run or that it is an MCP server. */
function plain(name: string): string {
  return name
    .replace(/\.(js|mjs|cjs|ts|py|sh)$/u, "")
    .replace(/^mcp[-_]/iu, "")
    .replace(/[-_]mcp$/iu, "")
    .replace(/^server[-_]/iu, "");
}

/** The last of a path's parts, whichever way it was written. */
function lastPart(path: string): string {
  return path.replaceAll("\\", "/").split("/").pop() ?? path;
}

/** What starts a package or another program, and so is not the server's own name. */
const RUNNERS = new Set([
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bunx",
  "bun",
  "deno",
  "node",
  "uvx",
  "uv",
  "pipx",
  "python",
  "python3",
  "docker",
  "podman",
  "go",
  "cargo",
  "dotnet",
]);

/** A runner's word for "run this", which is not what is run. */
const DOING = new Set(["run", "dlx", "exec", "execute", "x", "cx", "create"]);

/** The ends of an address that say only where a host is. */
const HOST_ENDS = [
  "com",
  "io",
  "dev",
  "ai",
  "net",
  "org",
  "co",
  "app",
  "sh",
  "so",
  "me",
  "xyz",
  "cloud",
  "run",
  "internal",
  "local",
  "cn",
];

function recordOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "number")
      out[key] = String(item);
  }
  return out;
}

/** One server as its JSON says it, where it says one: a command or an address. */
function launchOfJson(value: unknown): Omit<Launch, "name"> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const one = value as Record<string, unknown>;
  const text = (item: unknown): string =>
    typeof item === "string" ? item.trim() : "";
  const url = text(one.url) || text(one.httpUrl);
  const command = text(one.command);
  if (url === "" && command === "") {
    return undefined;
  }
  if (url !== "") {
    return {
      transport: text(one.type) === "sse" ? "sse" : "http",
      command: null,
      args: [],
      env: {},
      url,
      headers: recordOf(one.headers),
    };
  }
  return {
    transport: "stdio",
    command,
    args: Array.isArray(one.args)
      ? one.args.filter((arg) => typeof arg === "string")
      : [],
    env: { ...recordOf(one.env) },
    url: null,
    headers: {},
  };
}

/** JSON with what an editor allows in it: comments and a comma before a closing bracket. */
function loosened(text: string): string {
  let out = "";
  let quote: string | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string;
    const next = text[at + 1];
    if (quote !== undefined) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        at += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (at < text.length && text[at] !== "\n") {
        at += 1;
      }
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      at += 2;
      while (at < text.length && !(text[at] === "*" && text[at + 1] === "/")) {
        at += 1;
      }
      at += 1;
      continue;
    }
    out += char;
  }
  return out.replaceAll(/,(\s*[}\]])/gu, "$1");
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function commandLaunch(text: string): { command: string; args: string[] } {
  const [command, ...args] = splitArgs(text);
  return { command, args };
}

/**
 * The servers in what was pasted: a `.mcp.json` or a map of names to servers, one server with
 * or without a name, a command line or an address on its own. Empty where there are none.
 */
export function readServers(text: string): Launch[] {
  let trimmed = text.trim();
  if (trimmed === "") {
    return [];
  }
  if (!/^[[{]/u.test(trimmed)) {
    // A name and its server, as one line of a map is written; or a command line; or an address.
    const isNamed = /^"([^"]+)"\s*:\s*(\{[\s\S]*\})$/u.exec(trimmed);
    if (isNamed) {
      trimmed = `{${trimmed}}`;
    } else {
      const one = launchOfJson(
        /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
          ? { url: trimmed }
          : commandLaunch(trimmed),
      );
      return one ? [{ name: "", ...one }] : [];
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(loosened(trimmed));
  } catch {
    return [];
  }
  const root = objectOf(parsed);
  if (root === undefined) {
    return [];
  }
  const table = objectOf(root.mcpServers) ?? objectOf(root.servers);
  if (table !== undefined) {
    const out: Launch[] = [];
    for (const [name, value] of Object.entries(table)) {
      const one = launchOfJson(value);
      if (one) {
        out.push({ name, ...one });
      }
    }
    return out;
  }
  const own = launchOfJson(root);
  if (own) {
    return [{ name: typeof root.name === "string" ? root.name : "", ...own }];
  }
  // A map without its `mcpServers` around it: a name and a server for each of its keys.
  const out: Launch[] = [];
  for (const [name, value] of Object.entries(root)) {
    const one = launchOfJson(value);
    if (one) {
      out.push({ name, ...one });
    }
  }
  return out;
}

/** The server as a `.mcp.json` writes it. What the host keeps (saved values) is not in it. */
export function jsonOf(draft: Draft): string {
  const stdio = draft.transport === "stdio";
  const server = stdio
    ? {
        command: draft.command.trim(),
        ...(splitArgs(draft.args).length === 0
          ? {}
          : { args: splitArgs(draft.args) }),
        ...(Object.keys(named(draft.env)).length === 0
          ? {}
          : { env: named(draft.env) }),
      }
    : {
        type: draft.transport === "sse" ? "sse" : "http",
        url: draft.url.trim(),
        ...(Object.keys(named(draft.headers)).length === 0
          ? {}
          : { headers: named(draft.headers) }),
      };
  return JSON.stringify(
    {
      mcpServers: {
        [draft.name.trim() === "" ? "name" : draft.name.trim()]: server,
      },
    },
    null,
    2,
  );
}

/** Whether the name is one the catalog takes. */
export function nameOk(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(name);
}

/** What is wrong with the draft, in a word the page says under its field; empty when nothing. */
export function problemOf(
  draft: Draft,
): "name" | "command" | "url" | undefined {
  if (!nameOk(draft.name.trim())) {
    return "name";
  }
  if (draft.transport === "stdio") {
    if (draft.command.trim() === "") {
      return "command";
    }
  } else if (!/^https?:\/\/\S+$/iu.test(draft.url.trim())) {
    return "url";
  }
  return undefined;
}

/** The server's line on its row: what starts it, or where it lives. */
export function lineOf(server: McpServerView): string {
  return server.transport === "stdio"
    ? [server.command ?? "", ...server.args]
        .filter((part) => part !== "")
        .join(" ")
    : (server.url ?? "");
}
