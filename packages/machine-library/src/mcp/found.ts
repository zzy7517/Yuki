/*
 * Native MCP configuration reader across every built-in runtime.
 *
 * File paths and formats come from `@yuki/runtimes` (`nativeMcpFiles`), keeping one single
 * source of truth for both discovery and native cross-runtime sync (`native-sync.ts`).
 *
 * A file that is not there contributes nothing. One that is there and cannot be read to the end
 * (it cannot be opened, or it stops making sense part-way) contributes what was read of it
 * before that, and is reported in `unread`: nothing here is ever a reason for something else to
 * fail. A server whose definition cannot be understood is left out the same way.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { McpTransport } from "@yuki/client-contracts";
import {
  mcpCanonicalStdio,
  mcpClusterFound,
  mcpSameDefinition,
  mcpSameLaunch,
  mcpStripJsonc,
  mcpTomlIncompleteFilter,
} from "@yuki/native";
import {
  nativeMcpFiles,
  type NativeMcpFile,
  type NativeMcpFormat,
  type RuntimeEnv,
} from "@yuki/runtimes";

export { nativeMcpFiles as mcpFiles };
export type { NativeMcpFile as McpFile, NativeMcpFormat, RuntimeEnv };

export function nativeFingerprint(
  home: string,
  env: RuntimeEnv,
  appliedKeys: readonly string[],
): string {
  const parts: string[] = [appliedKeys.join(",")];
  for (const file of nativeMcpFiles(home, env)) {
    try {
      const st = statSync(file.path);
      parts.push(`${file.path}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${file.path}:-`);
    }
  }
  return parts.join("|");
}

/* ---------------------------------------------------------------- JSON and TOML */

type Json = unknown;

export const isTable = (value: Json): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: Json): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function strings(value: Json): string[] | undefined {
  if (typeof value === "string") {
    return value === "" ? undefined : [value];
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return undefined;
  }
  return value as string[];
}

function table(value: Json): Record<string, string> | undefined {
  if (!isTable(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "number")
      out[key] = String(item);
  }
  return out;
}

/**
 * A settings file as JSON. Several runtimes allow comments and trailing commas,
 * which are stripped outside of string literals by Blood (`yuki_mcp_strip_jsonc`).
 */
export function loose(source: string): Json {
  const parsed: Json = JSON.parse(mcpStripJsonc(source));
  return parsed;
}

export type Toml = string | number | boolean | Toml[] | { [key: string]: Toml };

export const tomlTable = (
  value: Toml | undefined,
): Record<string, Toml> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, Toml>)
    : undefined;

function assign(into: Record<string, Toml>, parts: string[], item: Toml): void {
  let holder = into;
  for (const part of parts.slice(0, -1)) {
    const next = tomlTable(holder[part]);
    if (next === undefined) {
      const made: Record<string, Toml> = {};
      holder[part] = made;
      holder = made;
    } else {
      holder = next;
    }
  }
  holder[parts[parts.length - 1]!] = item;
}

/**
 * Fault-tolerant TOML parser for runtime config files.
 * Stops at the first syntax error, preserves everything parsed before it,
 * and reports the failure position and open table header via `problem`.
 */
export function toml(
  source: string,
  problem?:
    | ((message: string, at: number, table: string[]) => void)
    | undefined,
): Record<string, Toml> {
  const root: Record<string, Toml> = {};
  let at = 0;
  let current: Record<string, Toml> = root;
  let path: string[] = [];
  const space = (): void => {
    while (at < source.length) {
      const char = source[at]!;
      if (char === " " || char === "\t" || char === "\n" || char === "\r") {
        at += 1;
      } else if (char === "#") {
        while (at < source.length && source[at] !== "\n") {
          at += 1;
        }
      } else {
        return;
      }
    }
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      space();
      const char = source[at]!;
      if (char === '"' || char === "'") {
        parts.push(string(char));
      } else {
        const bare = /^[A-Za-z0-9_-]+/u.exec(source.slice(at))?.[0];
        if (bare === undefined) {
          throw new Error("a key was expected");
        }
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
    if (fence.length === 3 && source.slice(at, at + 1) === "\n") {
      at += 1;
    }
    const end = source.indexOf(fence, at);
    if (end === -1) {
      throw new Error("a string does not end");
    }
    const body = source.slice(at, end);
    at = end + fence.length;
    if (quote === "'") {
      return body;
    }
    return body
      .replaceAll(/\\\r?\n\s*/gu, "")
      .replaceAll(
        /\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/gu,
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
          if (escape.startsWith("u") || escape.startsWith("U")) {
            return String.fromCodePoint(parseInt(escape.slice(1), 16));
          }
          return simple[escape] ?? escape;
        },
      );
  };
  const value = (): Toml => {
    space();
    if (at >= source.length) {
      throw new Error("the file ends where a value was expected");
    }
    const char = source[at]!;
    if (char === '"' || char === "'") {
      return string(char);
    }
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
        if (source[at] !== "=") {
          throw new Error("= was expected");
        }
        at += 1;
        assign(out, parts, value());
      }
    }
    const rest = source.slice(at);
    if (rest.startsWith("true") || rest.startsWith("false")) {
      at += rest.startsWith("true") ? 4 : 5;
      return rest.startsWith("true");
    }
    const number = /^[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?/u.exec(rest)?.[0];
    if (number !== undefined && number !== "") {
      at += number.length;
      return Number(number.replaceAll("_", ""));
    }
    const word = /^[^\s,}\]]+/u.exec(rest)?.[0] ?? "";
    at += word.length;
    return word;
  };
  try {
    for (;;) {
      space();
      if (at >= source.length) {
        break;
      }
      if (source[at] === "[") {
        const many = source[at + 1] === "[";
        at += many ? 2 : 1;
        const parts = key();
        space();
        if (!source.startsWith(many ? "]]" : "]", at)) {
          throw new Error("a table header does not end");
        }
        at += many ? 2 : 1;
        let into = root;
        for (const part of parts.slice(0, -1)) {
          const had = into[part];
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
          current = tomlTable(into[last]) ?? {};
          into[last] = current;
        }
        continue;
      }
      const parts = key();
      space();
      if (source[at] !== "=") {
        throw new Error("= was expected");
      }
      at += 1;
      assign(current, parts, value());
    }
  } catch (error) {
    problem?.(error instanceof Error ? error.message : String(error), at, path);
  }
  return root;
}

/* ---------------------------------------------------------------- reading native configs */

/** Where a server was discovered in a runtime's native file. */
export interface FoundPlace {
  runtime: string;
  file: string;
  name: string;
}

/** A runtime's differing native definition that shares the same server name. */
export interface FoundOther {
  runtime: string;
  file: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  env: Record<string, string>;
  headers: Record<string, string>;
}

/** A server as read from one or more runtimes' native configuration files (secrets stay on host). */
export interface Found {
  /** Stable identifier for this discovered server entry. */
  key: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  env: Record<string, string>;
  headers: Record<string, string>;
  from: FoundPlace[];
  /** Other runtimes that define a different configuration under the exact same name. */
  others: FoundOther[];
}

export type Launch = Omit<Found, "key" | "from" | "others">;

/** Whether two server definitions launch the same command/args (modulo Windows cmd wrapper) or target the same URL. */
export const sameLaunch = (
  left: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
  },
  right: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
  },
): boolean => mcpSameLaunch(left, right);

/**
 * Whether two server definitions are substantively identical (same launch, env, and headers).
 * Used when merging same-name native configs across runtimes to decide whether to merge silently
 * or attach a `diffRuntimes` marker.
 */
export const sameDefinition = (
  left: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
    env?: Readonly<Record<string, string>>;
    headers?: Readonly<Record<string, string>>;
  },
  right: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
    env?: Readonly<Record<string, string>>;
    headers?: Readonly<Record<string, string>>;
  },
): boolean => mcpSameDefinition(left, right);

export const launchKey = (one: {
  transport: string;
  command: string | null;
  args: string[];
  url: string | null;
}): string => {
  const canonical =
    one.transport === "stdio"
      ? mcpCanonicalStdio(one.command, one.args)
      : { command: one.command, args: one.args };
  return createHash("sha256")
    .update(
      JSON.stringify([
        one.transport,
        canonical.command,
        canonical.args,
        one.url?.trim() ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
};

export const foundKey = (
  name: string,
  one: {
    transport: string;
    command: string | null;
    args: string[];
    url: string | null;
  },
): string => {
  const canonical =
    one.transport === "stdio"
      ? mcpCanonicalStdio(one.command, one.args)
      : { command: one.command, args: one.args };
  return createHash("sha256")
    .update(
      JSON.stringify([
        name,
        one.transport,
        canonical.command,
        canonical.args,
        one.url?.trim() ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
};

const address = (value: string | undefined): string | null => {
  if (value === undefined) {
    return null;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? value
      : null;
  } catch {
    return null;
  }
};

function entry(
  name: string,
  given: {
    transport?: string | undefined;
    command?: string | undefined;
    args?: string[] | undefined;
    env?: Record<string, string> | undefined;
    url?: string | undefined;
    headers?: Record<string, string> | undefined;
  },
): Launch | undefined {
  const url = address(given.url);
  const command = (given.command?.trim() ?? "") || null;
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
  if (command === null) {
    return undefined;
  }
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

export const noFile = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

function tableOf(value: Json): Record<string, Json> {
  return isTable(value) ? value : {};
}

/**
 * Parse every MCP server entry from one native configuration file.
 * Reports `unread: true` if the file exists but cannot be read or parsed completely.
 */
export function serversInFile(file: NativeMcpFile): {
  servers: Launch[];
  unread: boolean;
} {
  let raw: string;
  try {
    raw = readFileSync(file.path, "utf8");
  } catch (error) {
    return { servers: [], unread: !noFile(error) };
  }
  return parseServers(raw, file.format);
}

/** A truncated TOML section may precede valid ones. Only complete sections are usable. */
function readTomlServers(raw: string): { servers: Launch[]; unread: boolean } {
  const incomplete: { header?: string[] | undefined } = {};
  const doc = toml(raw, (_message, _at, header) => {
    incomplete.header = header;
  });
  const open = incomplete.header;
  const isArray = Array.isArray(doc.mcp_servers);
  const rawRows: [string, Toml][] = [];
  if (Array.isArray(doc.mcp_servers)) {
    for (const row of doc.mcp_servers) {
      const tbl = tomlTable(row);
      if (tbl !== undefined) {
        rawRows.push([text(tbl.name) ?? "", row]);
      }
    }
  } else {
    for (const pair of Object.entries(tomlTable(doc.mcp_servers) ?? {})) {
      rawRows.push(pair);
    }
  }
  const filter = mcpTomlIncompleteFilter({
    isArray,
    openHeader: open,
    rowNames: rawRows.map(([name]) => name),
  });
  const servers: Launch[] = [];
  for (let i = 0; i < rawRows.length; i += 1) {
    const pair = rawRows[i];
    if (filter.keep[i] !== true || pair === undefined) {
      continue;
    }
    const [name, value] = pair;
    const row = tomlTable(value);
    if (row === undefined || name === "") {
      continue;
    }
    const made = entry(text(row.name) ?? name, {
      transport: text(row.transport),
      command: text(row.command),
      args: strings(row.args),
      env: table(row.env),
      url: text(row.url),
      headers: table(row.headers) ?? table(row.http_headers),
    });
    if (made !== undefined) {
      servers.push(made);
    }
  }
  return { servers, unread: filter.unread };
}

function readOpenCode(doc: Record<string, Json>): Launch[] {
  const { servers, ...direct } = tableOf(doc.mcp);
  const entries = isTable(servers) ? { ...servers, ...direct } : direct;
  const result: Launch[] = [];
  for (const [name, value] of Object.entries(entries)) {
    if (!isTable(value)) {
      continue;
    }
    const kind = text(value.type);
    const command = value.command;
    const made = entry(name, {
      transport: kind === "remote" ? "http" : kind,
      command: Array.isArray(command) ? text(command[0]) : text(command),
      args: Array.isArray(command) ? strings(command.slice(1)) : undefined,
      env: table(value.environment),
      url: text(value.url),
      headers: table(value.headers),
    });
    if (made !== undefined) {
      result.push(made);
    }
  }
  return result;
}

function readJsonServers(
  doc: Record<string, Json>,
  format: NativeMcpFormat,
): Launch[] {
  const result: Launch[] = [];
  for (const [name, value] of Object.entries(tableOf(doc.mcpServers))) {
    if (!isTable(value)) {
      continue;
    }
    const gemini = format === "gemini" || format === "qwen";
    const url = text(value.url);
    const httpUrl = gemini ? text(value.httpUrl) : undefined;
    const serverUrl =
      format === "antigravity" ? text(value.serverUrl) : undefined;
    const inferred =
      gemini && httpUrl === undefined && url !== undefined ? "sse" : undefined;
    const made = entry(name, {
      transport: text(value.type) ?? text(value.transport) ?? inferred,
      command: text(value.command),
      args: strings(value.args),
      env: table(value.env),
      url: serverUrl ?? httpUrl ?? url,
      headers: table(value.headers),
    });
    if (made !== undefined) {
      result.push(made);
    }
  }
  return result;
}

/** Discovery tolerates incomplete TOML, while writers reject every unread document. */
export function parseServers(
  raw: string,
  format: NativeMcpFormat,
): { servers: Launch[]; unread: boolean } {
  try {
    if (format === "codex" || format === "grok" || format === "vibe") {
      return readTomlServers(raw);
    }
    const doc = loose(raw);
    if (!isTable(doc)) {
      return { servers: [], unread: true };
    }
    const servers =
      format === "opencode" ? readOpenCode(doc) : readJsonServers(doc, format);
    return { servers, unread: false };
  } catch {
    return { servers: [], unread: true };
  }
}

/** A configuration file that exists and could not be read completely. */
export interface UnreadFile {
  runtime: string;
  file: string;
}

function projectClusteredFound(
  name: string,
  entries: readonly { made: Launch; runtime: string; file: string }[],
  group: {
    readonly primaryIndex: number;
    readonly fromIndices: readonly number[];
    readonly otherIndices: readonly number[];
  },
): Found {
  const primaryEntry = entries[group.primaryIndex];
  if (primaryEntry === undefined) {
    throw new RangeError("Missing primary clustered MCP entry");
  }
  const primary = primaryEntry.made;
  const from: FoundPlace[] = [];
  for (const idx of group.fromIndices) {
    const item = entries[idx];
    if (item !== undefined) {
      from.push({
        runtime: item.runtime,
        file: item.file,
        name: item.made.name,
      });
    }
  }
  const others: FoundOther[] = [];
  for (const idx of group.otherIndices) {
    const item = entries[idx];
    if (item !== undefined) {
      others.push({
        runtime: item.runtime,
        file: item.file,
        name: item.made.name,
        transport: item.made.transport,
        command: item.made.command,
        args: item.made.args,
        url: item.made.url,
        env: item.made.env,
        headers: item.made.headers,
      });
    }
  }
  return {
    ...primary,
    key: foundKey(name, primary),
    from,
    others,
  };
}

/**
 * Group multiple native definitions sharing the same server `name` into one primary `Found` entry
 * (largest agreeing cluster, tie-broken by input order) plus differing `others`.
 */
export function mergeSameNameFound(
  name: string,
  entries: readonly { made: Launch; runtime: string; file: string }[],
): Found {
  const [group] = mcpClusterFound(
    entries.map((item, idx) => ({
      name,
      // Entries passed here are already deduplicated per runtime; distinct synthetic ids
      // preserve every caller-supplied entry for clustering.
      runtime: `${item.runtime}\u0000${idx}`,
      def: item.made,
    })),
  );
  if (group === undefined) {
    throw new RangeError("Expected at least one MCP entry to merge");
  }
  return projectClusteredFound(name, entries, group);
}

/**
 * Scan every built-in runtime's native MCP configuration files and merge by server name
 * (aligned with Magpie's `foundServersOf`).
 *
 * All same-runtime deduplication, full-definition clustering, majority selection, and
 * first-seen tie-breaking execute in a single batched Blood call (`yuki_mcp_cluster_found`).
 */
export function foundServers(
  home: string,
  env: RuntimeEnv,
  skip?: (runtime: string, name: string, path: string) => boolean,
): { servers: Found[]; unread: UnreadFile[] } {
  const discovered: {
    made: Launch;
    runtime: string;
    file: string;
    skip: boolean;
  }[] = [];
  const unread: UnreadFile[] = [];
  for (const file of nativeMcpFiles(home, env)) {
    const read = serversInFile(file);
    if (read.unread) {
      unread.push({ runtime: file.runtime, file: file.path });
    }
    for (const made of read.servers) {
      discovered.push({
        made,
        runtime: file.runtime,
        file: file.path,
        skip: skip?.(file.runtime, made.name, file.path) === true,
      });
    }
  }
  const groups = mcpClusterFound(
    discovered.map((item) => ({
      name: item.made.name,
      runtime: item.runtime,
      def: item.made,
      skip: item.skip,
    })),
  );
  const servers: Found[] = [];
  for (const group of groups) {
    const first = discovered[group.primaryIndex];
    if (first !== undefined) {
      servers.push(projectClusteredFound(first.made.name, discovered, group));
    }
  }
  return { servers, unread };
}
