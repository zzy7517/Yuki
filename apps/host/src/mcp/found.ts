/*
 * The MCP servers the runtimes keep for themselves, in their own configuration files.
 *
 * Read, and never written. Each runtime keeps its servers in a file of its own, in its own
 * shape; this reads those files and lists what is in them that the catalog does not have, so
 * the page can offer to bring one in. Bringing one in copies its definition, values included,
 * into the catalog: the file it came from is left as it is, so that runtime goes on having it
 * of its own.
 *
 * A file that is not there contributes nothing. One that is there and cannot be read to the end
 * (it cannot be opened, or it stops making sense part-way) contributes what was read of it
 * before that, and is said so: nothing here is ever a reason for something else to fail. A
 * server whose definition cannot be understood (a command that is not a string, an address that
 * is not http) is left out the same way.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpFoundView, McpTransport } from "@yuki/client-contracts";
import { Refusal } from "../wire";

/** The environment as the runtimes read it. */
type Env = Record<string, string | undefined>;

/** A variable of the environment by the name a runtime reads it; on Windows a name has no case. */
function variable(env: Env, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined && direct !== "") return direct;
  if (process.platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env))
    if (key.toLowerCase() === lower && value !== undefined && value !== "")
      return value;
  return undefined;
}

/** How a file writes its servers. */
type Shape = "claude" | "gemini" | "opencode" | "codex" | "vibe";

interface McpFile {
  runtime: string;
  path: string;
  shape: Shape;
}

/**
 * The file each runtime keeps its MCP servers in, checked against where each reads them: Claude
 * Code's `~/.claude.json`, Codex's `config.toml`, Cursor's `mcp.json`, Pi's `mcp.json`,
 * OpenCode's `opencode.json`, the Gemini CLI's and Antigravity's under `~/.gemini`, Qwen Code's
 * `settings.json` and Vibe's `config.toml`.
 */
export function mcpFiles(home: string, env: Env): McpFile[] {
  const config = variable(env, "XDG_CONFIG_HOME") ?? join(home, ".config");
  const files: McpFile[] = [
    {
      runtime: "claude",
      path: join(variable(env, "CLAUDE_CONFIG_DIR") ?? home, ".claude.json"),
      shape: "claude",
    },
    {
      runtime: "codex",
      path: join(
        variable(env, "CODEX_HOME") ?? join(home, ".codex"),
        "config.toml",
      ),
      shape: "codex",
    },
    {
      runtime: "cursor",
      path: join(home, ".cursor", "mcp.json"),
      shape: "claude",
    },
    {
      runtime: "pi",
      path: join(
        variable(env, "OAR_PI_AGENT_DIR") ??
          variable(env, "PI_CODING_AGENT_DIR") ??
          join(home, ".pi", "agent"),
        "mcp.json",
      ),
      shape: "claude",
    },
    {
      runtime: "opencode",
      path: join(
        variable(env, "OPENCODE_CONFIG_DIR") ?? join(config, "opencode"),
        "opencode.json",
      ),
      shape: "opencode",
    },
    {
      runtime: "opencode",
      path: join(
        variable(env, "OPENCODE_CONFIG_DIR") ?? join(config, "opencode"),
        "opencode.jsonc",
      ),
      shape: "opencode",
    },
    {
      runtime: "antigravity",
      path: join(home, ".gemini", "settings.json"),
      shape: "gemini",
    },
    {
      runtime: "antigravity",
      path: join(home, ".gemini", "config", "mcp_config.json"),
      shape: "claude",
    },
    {
      runtime: "qwen",
      path: join(
        variable(env, "QWEN_HOME") ?? join(home, ".qwen"),
        "settings.json",
      ),
      shape: "claude",
    },
    {
      runtime: "vibe",
      path: join(
        variable(env, "VIBE_HOME") ?? join(home, ".vibe"),
        "config.toml",
      ),
      shape: "vibe",
    },
  ];
  return files;
}

/* ---------------------------------------------------------------- JSON and TOML */

/** A JSON value. */
type Json = unknown;

const isTable = (value: Json): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: Json): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A list of strings, or undefined when it is not one. */
function strings(value: Json): string[] | undefined {
  if (typeof value === "string") return value === "" ? undefined : [value];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    return undefined;
  return value as string[];
}

/** A table of strings, or undefined when it is not one. */
function table(value: Json): Record<string, string> | undefined {
  if (!isTable(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value))
    if (typeof item === "string" || typeof item === "number")
      out[key] = String(item);
  return out;
}

/**
 * A settings file as JSON. Several write theirs with comments and a comma after the last
 * member, which JSON does not have: both are taken out first, outside of strings.
 */
export function loose(text: string): Json {
  let out = "";
  let quote: string | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    const next = text[at + 1];
    if (quote !== undefined) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        at += 1;
      } else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
    } else if (char === "/" && next === "/") {
      while (at < text.length && text[at] !== "\n") at += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", at + 2);
      at = end === -1 ? text.length : end + 1;
    } else if (char === ",") {
      // A comma before a closing bracket ends nothing: it is dropped.
      let look = at + 1;
      for (;;) {
        while (look < text.length && /\s/.test(text[look]!)) look += 1;
        if (text[look] === "/" && text[look + 1] === "/") {
          while (look < text.length && text[look] !== "\n") look += 1;
        } else if (text[look] === "/" && text[look + 1] === "*") {
          look =
            text.indexOf("*/", look + 2) === -1
              ? text.length
              : text.indexOf("*/", look + 2) + 2;
        } else break;
      }
      const after = text[look];
      if (after !== "}" && after !== "]") out += char;
    } else out += char;
  }
  return JSON.parse(out) as Json;
}

type Toml = string | number | boolean | Toml[] | { [key: string]: Toml };

const tomlTable = (
  value: Toml | undefined,
): Record<string, Toml> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, Toml>)
    : undefined;

/**
 * A TOML file, as far as these files go: tables and arrays of tables, dotted and quoted keys,
 * strings (basic, literal and multi-line), numbers, booleans, arrays and inline tables. What it
 * cannot read ends the reading there: what came before is kept, and `problem` is told what went
 * wrong, where (`at`), and in which table's key it went wrong (`table`: the header's parts, none
 * before the first header). What was being written into that table when the reading stopped is
 * not whole.
 */
/** Put a value where its key says, making the tables on the way (`a.b.c = 1`). */
function assign(into: Record<string, Toml>, parts: string[], item: Toml): void {
  let holder = into;
  for (const part of parts.slice(0, -1)) {
    const next = holder[part];
    if (tomlTable(next) === undefined) {
      const made: Record<string, Toml> = {};
      holder[part] = made;
      holder = made;
    } else holder = next as Record<string, Toml>;
  }
  holder[parts[parts.length - 1]!] = item;
}

export function toml(
  source: string,
  problem?:
    | ((message: string, at: number, table: string[]) => void)
    | undefined,
): Record<string, Toml> {
  const root: Record<string, Toml> = {};
  let at = 0;
  // The table a key is written to: the document's own until a header names another.
  let current: Record<string, Toml> = root;
  // Its key, as the header wrote it.
  let path: string[] = [];
  const space = (): void => {
    while (at < source.length) {
      const char = source[at]!;
      if (char === " " || char === "\t" || char === "\n" || char === "\r")
        at += 1;
      else if (char === "#") {
        while (at < source.length && source[at] !== "\n") at += 1;
      } else return;
    }
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      space();
      const char = source[at]!;
      if (char === '"' || char === "'") parts.push(string(char));
      else {
        const bare = /^[A-Za-z0-9_-]+/.exec(source.slice(at))?.[0];
        if (bare === undefined) throw new Error("a key was expected");
        parts.push(bare);
        at += bare.length;
      }
      space();
      if (source[at] === ".") {
        at += 1;
        continue;
      }
      return parts;
    }
  };
  const string = (quote: string): string => {
    const fence =
      source.slice(at, at + 3) === quote.repeat(3) ? quote.repeat(3) : quote;
    at += fence.length;
    if (fence.length === 3 && source.slice(at, at + 1) === "\n") at += 1;
    const end = source.indexOf(fence, at);
    if (end === -1) throw new Error("a string does not end");
    const body = source.slice(at, end);
    at = end + fence.length;
    if (quote === "'") return body;
    // Basic strings: escapes as TOML writes them; a backslash at a line's end joins the lines.
    return body
      .replace(/\\\r?\n\s*/g, "")
      .replace(
        /\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g,
        (_all, escape: string) => {
          const simple: Record<string, string> = {
            n: "\n",
            t: "\t",
            r: "\r",
            '"': '"',
            "\\": "\\",
            b: "\b",
            f: "\f",
          };
          if (escape[0] === "u" || escape[0] === "U")
            return String.fromCodePoint(parseInt(escape.slice(1), 16));
          return simple[escape] ?? escape;
        },
      );
  };
  const value = (): Toml => {
    space();
    // A file cut off here, as one that does not end its list: this is where the reading ends.
    // To read on would be to read nothing, over and over.
    if (at >= source.length)
      throw new Error("the file ends where a value was expected");
    const char = source[at]!;
    if (char === '"' || char === "'") return string(char);
    if (char === "[") {
      at += 1;
      const items: Toml[] = [];
      for (;;) {
        space();
        if (source[at] === "]") {
          at += 1;
          return items;
        }
        if (source[at] === ",") {
          at += 1;
          continue;
        }
        items.push(value());
      }
    }
    if (char === "{") {
      at += 1;
      const out: Record<string, Toml> = {};
      for (;;) {
        space();
        if (source[at] === "}") {
          at += 1;
          return out;
        }
        if (source[at] === ",") {
          at += 1;
          continue;
        }
        const parts = key();
        space();
        if (source[at] !== "=") throw new Error("= was expected");
        at += 1;
        assign(out, parts, value());
      }
    }
    const rest = source.slice(at);
    if (rest.startsWith("true") || rest.startsWith("false")) {
      at += rest.startsWith("true") ? 4 : 5;
      return rest.startsWith("true");
    }
    const number = /^[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?/.exec(rest)?.[0];
    if (number !== undefined && number !== "") {
      at += number.length;
      return Number(number.replace(/_/g, ""));
    }
    // Anything else (a date, a time) is kept as the word it is.
    const word = /^[^\s,}\]]+/.exec(rest)?.[0] ?? "";
    at += word.length;
    return word;
  };
  try {
    for (;;) {
      space();
      if (at >= source.length) break;
      if (source[at] === "[") {
        const many = source[at + 1] === "[";
        at += many ? 2 : 1;
        const parts = key();
        space();
        if (!source.startsWith(many ? "]]" : "]", at))
          throw new Error("a table header does not end");
        at += many ? 2 : 1;
        let into = root;
        for (const part of parts.slice(0, -1)) {
          const had = into[part];
          // Under an array of tables a header is the last one's.
          const next: Record<string, Toml> = Array.isArray(had)
            ? (tomlTable(had[had.length - 1] as Toml) ?? {})
            : (tomlTable(had) ?? {});
          into[part] = next;
          into = next;
        }
        const last = parts[parts.length - 1]!;
        path = parts;
        if (many) {
          const list = Array.isArray(into[last]) ? (into[last] as Toml[]) : [];
          into[last] = list;
          const fresh: Record<string, Toml> = {};
          list.push(fresh);
          current = fresh;
        } else {
          if (tomlTable(into[last]) === undefined) into[last] = {};
          current = into[last] as Record<string, Toml>;
        }
        continue;
      }
      const parts = key();
      space();
      if (source[at] !== "=") throw new Error("= was expected");
      at += 1;
      assign(current, parts, value());
    }
  } catch (error) {
    // What was read to here is kept.
    problem?.(error instanceof Error ? error.message : String(error), at, path);
  }
  return root;
}

/* ---------------------------------------------------------------- what the files hold */

/** A server as a file has it, values included: kept in memory until it is brought in. */
export interface Found {
  /** Passed back to `import` as it came. */
  key: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  env: Record<string, string>;
  headers: Record<string, string>;
  from: { runtime: string; file: string }[];
}

/** Whether a server starts the same thing as another: its command and arguments, or its address. */
const same = (
  left: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
  },
  right: typeof left,
): boolean =>
  left.transport === right.transport &&
  left.command === right.command &&
  left.url === right.url &&
  JSON.stringify(left.args) === JSON.stringify(right.args);

/** Whether an address is one a session can reach a server at. */
const address = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? value
      : null;
  } catch {
    return null;
  }
};

/** One entry, as every shape comes to the same few fields; undefined when it is not understood. */
function entry(
  name: string,
  given: {
    transport?: string;
    command?: string;
    args?: string[] | undefined;
    env?: Record<string, string> | undefined;
    url?: string | undefined;
    headers?: Record<string, string> | undefined;
  },
): Omit<Found, "key" | "from"> | undefined {
  const url = address(given.url);
  const command = given.command?.trim() || null;
  if (url !== null) {
    const kind = given.transport ?? "http";
    return {
      name,
      transport: kind === "sse" ? "sse" : "http",
      command: null,
      args: [],
      url,
      env: {},
      headers: given.headers ?? {},
    };
  }
  if (command === null) return undefined;
  return {
    name,
    transport: "stdio",
    command,
    args: given.args ?? [],
    url: null,
    env: given.env ?? {},
    headers: {},
  };
}

/** Whether a file could not be read for there being none there: nothing at its path, or no directory on the way to it. */
const noFile = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

type Launch = Omit<Found, "key" | "from">;

/**
 * The servers in one file, as it writes them. `unread`: the file is there and could not be read
 * to the end (it cannot be opened, or it stops making sense part-way). What was read of it
 * before that is still listed, and the page is told: a server written past the trouble would
 * else be missing without a word.
 */
function serversOf(file: McpFile): { servers: Launch[]; unread: boolean } {
  let raw: string;
  try {
    raw = readFileSync(file.path, "utf8");
  } catch (error) {
    return { servers: [], unread: !noFile(error) };
  }
  let unread = false;
  const out: Launch[] = [];
  try {
    if (file.shape === "codex" || file.shape === "vibe") {
      // The table the reading stopped in: its server is not whole (a start without its
      // arguments is another server), so it is not listed. Those before it are.
      let open: string[] | undefined;
      const doc = toml(raw, (_message, _at, table) => {
        unread = true;
        open = table;
      });
      const servers = doc.mcp_servers;
      const rows: [string, Toml][] = [];
      if (Array.isArray(servers)) {
        // Vibe writes an array of tables, each with its own name; the last is the open one.
        const tables = servers.filter((row) => tomlTable(row) !== undefined);
        const whole = open?.length === 1 ? tables.slice(0, -1) : tables;
        for (const row of whole) {
          const name = text(tomlTable(row)?.name);
          if (name !== undefined) rows.push([name, row]);
        }
      } else {
        // Codex writes one table a server, named by its header.
        for (const [name, value] of Object.entries(tomlTable(servers) ?? {}))
          if (open?.[0] !== "mcp_servers" || open[1] !== name)
            rows.push([name, value]);
      }
      for (const [name, value] of rows) {
        if (tomlTable(value) === undefined || name === "") continue;
        const row = tomlTable(value)!;
        const transport = text(row.transport);
        const command = text(row.command);
        const args = strings(row.args);
        const env = table(row.env);
        const url = text(row.url);
        const headers = table(row.headers) ?? table(row.http_headers);
        const made = entry(text(row.name) ?? name, {
          ...(transport !== undefined ? { transport } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(args !== undefined ? { args } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(headers !== undefined ? { headers } : {}),
        });
        if (made !== undefined) out.push(made);
      }
      return { servers: out, unread };
    }
    const doc = loose(raw);
    // Read whole, and not a settings file: nothing can be read of it.
    if (!isTable(doc)) return { servers: [], unread: true };
    if (file.shape === "opencode") {
      for (const [name, value] of Object.entries(tomlLike(doc.mcp))) {
        if (!isTable(value)) continue;
        const kind = text(value.type);
        const transport = kind === "remote" ? "http" : kind;
        const command = Array.isArray(value.command)
          ? value.command[0]
          : text(value.command);
        const args = Array.isArray(value.command)
          ? strings(value.command.slice(1))
          : undefined;
        const env = table(value.environment);
        const url = text(value.url);
        const headers = table(value.headers);
        const made = entry(name, {
          ...(transport !== undefined ? { transport } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(args !== undefined ? { args } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(headers !== undefined ? { headers } : {}),
        });
        if (made !== undefined) out.push(made);
      }
      return { servers: out, unread };
    }
    for (const [name, value] of Object.entries(tomlLike(doc.mcpServers))) {
      if (!isTable(value)) continue;
      const transport = text(value.type);
      const command = text(value.command);
      const args = strings(value.args);
      const env = table(value.env);
      // The Gemini CLI writes a streamable server's address as `httpUrl` and an SSE one's as `url`.
      const url =
        text(file.shape === "gemini" ? value.httpUrl : value.url) ??
        text(value.url);
      const headers = table(value.headers);
      const made = entry(name, {
        ...(transport !== undefined ? { transport } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(headers !== undefined ? { headers } : {}),
      });
      if (made !== undefined) out.push(made);
    }
  } catch {
    // Not a file this can read as it is: nothing more is listed of it, and that is said.
    unread = true;
  }
  return { servers: out, unread };
}

/** A JSON value as a table, where it is one. */
function tomlLike(value: Json): Record<string, Json> {
  return isTable(value) ? value : {};
}

/** A configuration file that is there and could not be read to the end. */
export interface UnreadFile {
  runtime: string;
  file: string;
}

/**
 * Every server the runtimes have of their own. Two runtimes that have the same one (the same
 * command and arguments, or the same address) are one entry, said to be in both. With them, the
 * files that are there and could not be read to the end (`serversOf`).
 */
export function foundServers(
  home: string,
  env: Env,
): { servers: Found[]; unread: UnreadFile[] } {
  const out = new Map<string, Found>();
  const unread: UnreadFile[] = [];
  for (const file of mcpFiles(home, env)) {
    const read = serversOf(file);
    if (read.unread) unread.push({ runtime: file.runtime, file: file.path });
    for (const made of read.servers) {
      const key = createHash("sha256")
        .update(
          JSON.stringify([made.transport, made.command, made.args, made.url]),
        )
        .digest("hex")
        .slice(0, 16);
      const known = out.get(key);
      if (known === undefined)
        out.set(key, {
          ...made,
          key,
          from: [{ runtime: file.runtime, file: file.path }],
        });
      else if (!known.from.some((one) => one.runtime === file.runtime))
        known.from.push({ runtime: file.runtime, file: file.path });
    }
  }
  return { servers: [...out.values()], unread };
}

/**
 * What the page is shown: no value of anything. Not which agents already have it: that is the
 * service's to say, as it knows the agents.
 */
export function viewOf(found: Found): Omit<McpFoundView, "has"> {
  return {
    key: found.key,
    name: found.name,
    transport: found.transport,
    command: found.command,
    args: found.args,
    url: found.url,
    envNames: Object.keys(found.env),
    headerNames: Object.keys(found.headers),
    from: found.from.map((one) => ({ runtime: one.runtime, file: one.file })),
  };
}

/** The entry `key` names, as the files have it now; a refusal when no file has it any more. */
export function requireFound(found: readonly Found[], key: string): Found {
  const one = found.find((item) => item.key === key);
  if (one === undefined)
    throw new Refusal(
      "notFound",
      "no agent's configuration has that server any more",
      { key },
    );
  return one;
}

export { same as sameLaunch };
