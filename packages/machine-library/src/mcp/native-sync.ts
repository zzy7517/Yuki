/*
 * Native cross-runtime MCP configuration sync and ownership tracking (`mcp_applied`),
 * aligned with Magpie's `internal/library/sync.go` and `mcp.go`.
 *
 * Core guarantees:
 * 1. Each runtime's server entry is encoded in that runtime's own native schema while preserving
 *    unrelated top-level settings, other unmanaged servers, and extra user fields on the entry.
 * 2. Every native write performed by Yuki is recorded in `mcp_applied (runtime, server_name, ...)`.
 * 3. Unchecking a runtime or removing a server deletes ONLY entries recorded in `mcp_applied`.
 *    User-owned native entries are never overwritten on conflict and never deleted.
 * 4. If an existing config file cannot be parsed cleanly, Yuki refuses to overwrite it and
 *    reports the error so user files are never corrupted.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  primaryMcpFile,
  type NativeMcpFile,
  type NativeMcpFormat,
  type RuntimeEnv,
} from "@yuki/runtimes";
import {
  messageOf,
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import type { McpRow } from "./catalog";
import {
  isTable,
  loose,
  noFile,
  parseServers,
  sameDefinition,
  toml,
  tomlTable,
} from "./found";

export interface AppliedMcpRecord {
  runtime: string;
  serverName: string;
  serverId: string;
  filePath: string;
  updatedAt: number;
}

const readSqlAppliedRow = rowOf({
  runtime: sqlText,
  server_name: sqlText,
  server_id: sqlText,
  file_path: sqlText,
  updated_at: sqlNumber,
});
type SqlAppliedRow = ReturnType<typeof readSqlAppliedRow>;

function appliedRecord(row: SqlAppliedRow): AppliedMcpRecord {
  return {
    runtime: row.runtime,
    serverName: row.server_name,
    serverId: row.server_id,
    filePath: row.file_path,
    updatedAt: row.updated_at,
  };
}

/** A runtime can change its primary file when a user selects a new configuration directory. */
export function ownsFile(
  record: AppliedMcpRecord,
  file: NativeMcpFile | undefined,
): file is NativeMcpFile {
  return (
    file?.writable === true &&
    file.runtime === record.runtime &&
    file.path === record.filePath
  );
}

/** Persistent ownership table for Yuki-written native MCP entries. */
export class McpAppliedStore {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  list(): AppliedMcpRecord[] {
    return this.store
      .readAll(
        readSqlAppliedRow,
        "SELECT runtime, server_name, server_id, file_path, updated_at FROM mcp_applied ORDER BY runtime, server_name",
      )
      .map((row) => appliedRecord(row));
  }

  forServer(serverId: string): AppliedMcpRecord[] {
    return this.store
      .readAll(
        readSqlAppliedRow,
        "SELECT runtime, server_name, server_id, file_path, updated_at FROM mcp_applied WHERE server_id = ? ORDER BY runtime, server_name",
        serverId,
      )
      .map((row) => appliedRecord(row));
  }

  ownership(runtime: string, serverName: string): AppliedMcpRecord | undefined {
    const row = this.store.readOne(
      readSqlAppliedRow,
      "SELECT runtime, server_name, server_id, file_path, updated_at FROM mcp_applied WHERE runtime = ? AND server_name = ?",
      runtime,
      serverName,
    );
    return row === undefined ? undefined : appliedRecord(row);
  }

  record(
    runtime: string,
    serverName: string,
    serverId: string,
    filePath: string,
  ): void {
    this.store.run(
      `INSERT INTO mcp_applied (runtime, server_name, server_id, file_path, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(runtime, server_name) DO UPDATE SET
         server_id = excluded.server_id,
         file_path = excluded.file_path,
         updated_at = excluded.updated_at`,
      runtime,
      serverName,
      serverId,
      filePath,
      this.now(),
    );
  }

  forget(runtime: string, serverName: string): void {
    this.store.run(
      "DELETE FROM mcp_applied WHERE runtime = ? AND server_name = ?",
      runtime,
      serverName,
    );
  }
}

/* ---------------------------------------------------------------- atomic file IO */

function atomicWrite(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  let existingMode: number | undefined;
  try {
    existingMode = statSync(filePath).mode & 0o777;
  } catch {
    existingMode = undefined;
  }
  const tmp = join(dir, `.yuki-mcp-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, {
      encoding: "utf8",
      mode: existingMode ?? 0o600,
    });
    if (existingMode !== undefined) {
      try {
        chmodSync(tmp, existingMode);
      } catch {
        // Best-effort on platforms where chmod is restricted.
      }
    }
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

/* ---------------------------------------------------------------- format encoding */

/** Keys managed by Yuki for a given server & format; unknown keys in an existing entry are kept. */
function managedKeys(format: NativeMcpFormat, row: McpRow): Set<string> {
  const keys = new Set<string>([
    "type",
    "transport",
    "command",
    "args",
    "env",
    "environment",
    "url",
    "httpUrl",
    "serverUrl",
    "headers",
    "http_headers",
  ]);
  if (format === "codex") {
    // Codex rejects keys belonging to the opposite transport (`codexRefused` in Magpie).
    if (row.transport === "stdio") {
      for (const k of [
        "url",
        "bearer_token_env_var",
        "http_headers",
        "env_http_headers",
        "http_headers_helper",
        "oauth",
        "oauth_resource",
        "auth",
      ]) {
        keys.add(k);
      }
    } else {
      for (const k of ["args", "env", "env_vars", "cwd"]) {
        keys.add(k);
      }
    }
  }
  return keys;
}

function encodeLaunch(
  format: NativeMcpFormat,
  row: McpRow,
): Record<string, unknown> {
  if (format === "vibe") {
    throw new Error("Vibe's [[mcp_servers]] format is read-only");
  }
  if (row.transport === "stdio") {
    const hasEnv = Object.keys(row.env).length > 0;
    if (format === "opencode") {
      return {
        type: "local",
        command: [row.command ?? "", ...row.args],
        ...(hasEnv ? { environment: { ...row.env } } : {}),
      };
    }
    return {
      ...(format === "claude" ? { type: row.transport } : {}),
      command: row.command,
      args: [...row.args],
      ...(hasEnv || format === "claude" ? { env: { ...row.env } } : {}),
      ...(format === "devin" ? { transport: row.transport } : {}),
    };
  }
  const headers =
    Object.keys(row.headers).length > 0
      ? {
          [format === "codex" ? "http_headers" : "headers"]: { ...row.headers },
        }
      : {};
  switch (format) {
    case "claude":
    case "omp":
      return { type: row.transport, url: row.url, ...headers };
    case "opencode":
      return { type: "remote", url: row.url, ...headers };
    case "antigravity":
      return {
        ...(row.transport === "sse" ? { type: "sse" } : {}),
        serverUrl: row.url,
        ...headers,
      };
    case "gemini":
    case "qwen":
      if (row.transport === "http") {
        return { httpUrl: row.url, ...headers };
      }
      return {
        ...(format === "qwen" ? { type: "sse" } : {}),
        url: row.url,
        ...headers,
      };
    case "devin":
    case "kimi":
      return { url: row.url, transport: row.transport, ...headers };
    case "cursor":
    case "pi":
    case "codex":
    case "grok":
      return { url: row.url, ...headers };
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}

/** Encode the runtime's fields and preserve user-owned settings on existing entries. */
export function encodeEntry(
  format: NativeMcpFormat,
  row: McpRow,
  old?: Record<string, unknown>,
): Record<string, unknown> {
  const out = encodeLaunch(format, row);
  if (format === "opencode") {
    out.enabled = old?.enabled !== undefined ? old.enabled : true;
  }

  // Merge back any unknown user-authored keys from the previous entry.
  if (old !== undefined) {
    const owned = managedKeys(format, row);
    for (const [k, v] of Object.entries(old)) {
      if (owned.has(k) || k in out) {
        continue;
      }
      out[k] = v;
    }
  }
  return out;
}

/* ---------------------------------------------------------------- JSON read / write / delete */

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (noFile(error)) {
      return undefined;
    }
    throw error;
  }
  if (raw.trim() === "") {
    return {};
  }
  const parsed = loose(raw);
  if (!isTable(parsed)) {
    throw new Error(`${filePath} does not contain a JSON object`);
  }
  return parsed;
}

function jsonContainer(
  doc: Record<string, unknown>,
  format: NativeMcpFormat,
  create: boolean,
): Record<string, unknown> | undefined {
  if (format === "opencode") {
    let mcp = isTable(doc.mcp) ? doc.mcp : undefined;
    if (mcp === undefined) {
      if (!create) {
        return undefined;
      }
      mcp = {};
      doc.mcp = mcp;
    }
    // Respect OpenCode 2's `mcp.servers` layout when already present.
    if (isTable(mcp.servers)) {
      return mcp.servers;
    }
    return mcp;
  }
  let servers = isTable(doc.mcpServers) ? doc.mcpServers : undefined;
  if (servers === undefined) {
    if (!create) {
      return undefined;
    }
    servers = {};
    doc.mcpServers = servers;
  }
  return servers;
}

function putJsonEntry(file: NativeMcpFile, row: McpRow): void {
  const doc = readJsonObject(file.path) ?? {};
  const container = jsonContainer(doc, file.format, true)!;
  const old = isTable(container[row.name])
    ? (container[row.name] as Record<string, unknown>)
    : undefined;
  container[row.name] = encodeEntry(file.format, row, old);
  atomicWrite(file.path, `${JSON.stringify(doc, null, 2)}\n`);
}

function delJsonEntry(file: NativeMcpFile, serverName: string): void {
  const doc = readJsonObject(file.path);
  if (doc === undefined) {
    return;
  }
  if (file.format === "opencode") {
    const mcp = isTable(doc.mcp) ? doc.mcp : undefined;
    if (mcp === undefined) {
      return;
    }
    let changed = false;
    if (serverName in mcp && serverName !== "servers") {
      delete mcp[serverName];
      changed = true;
    }
    if (isTable(mcp.servers) && serverName in mcp.servers) {
      delete mcp.servers[serverName];
      changed = true;
    }
    if (!changed) {
      return;
    }
    atomicWrite(file.path, `${JSON.stringify(doc, null, 2)}\n`);
    return;
  }
  const container = jsonContainer(doc, file.format, false);
  if (container === undefined || !(serverName in container)) {
    return;
  }
  delete container[serverName];
  atomicWrite(file.path, `${JSON.stringify(doc, null, 2)}\n`);
}

/* ---------------------------------------------------------------- TOML read / write / delete */

function tomlKeySegment(segment: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : JSON.stringify(segment);
}

function tomlScalar(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => tomlScalar(item)).join(", ")}]`;
  }
  if (isTable(value)) {
    const pairs = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${tomlKeySegment(k)} = ${tomlScalar(v)}`);
    return `{ ${pairs.join(", ")} }`;
  }
  return JSON.stringify(String(value));
}

/** Parse a TOML section header line `[a.b."c"]` into its path segments, or undefined if not a header. */
function parseTomlHeader(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) {
    return undefined;
  }
  const many = trimmed.startsWith("[[");
  const close = many ? "]]" : "]";
  // Strip trailing inline comment outside quotes before checking the closing bracket.
  let end = -1;
  let quote: string | undefined;
  for (let i = many ? 2 : 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      break;
    } else if (trimmed.startsWith(close, i)) {
      end = i;
      break;
    }
  }
  if (end === -1) {
    return undefined;
  }
  const inner = trimmed.slice(many ? 2 : 1, end).trim();
  const parts: string[] = [];
  let at = 0;
  while (at < inner.length) {
    while (at < inner.length && (inner[at] === " " || inner[at] === "\t")) {
      at += 1;
    }
    if (at >= inner.length) {
      break;
    }
    const ch = inner[at]!;
    if (ch === '"' || ch === "'") {
      at += 1;
      let val = "";
      while (at < inner.length && inner[at] !== ch) {
        if (ch === '"' && inner[at] === "\\" && at + 1 < inner.length) {
          at += 1;
          val += inner[at]!;
        } else {
          val += inner[at]!;
        }
        at += 1;
      }
      at += 1;
      parts.push(val);
    } else {
      const match = /^[A-Za-z0-9_-]+/u.exec(inner.slice(at));
      if (!match) {
        return undefined;
      }
      parts.push(match[0]);
      at += match[0].length;
    }
    while (at < inner.length && (inner[at] === " " || inner[at] === "\t")) {
      at += 1;
    }
    if (inner[at] === ".") {
      at += 1;
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function serializeTomlSection(
  serverName: string,
  entry: Record<string, unknown>,
): string {
  const header = `[mcp_servers.${tomlKeySegment(serverName)}]`;
  const lines: string[] = [header];
  const subTables: [string, Record<string, unknown>][] = [];

  for (const [k, v] of Object.entries(entry)) {
    if (v === undefined) {
      continue;
    }
    if (isTable(v)) {
      subTables.push([k, v]);
    } else {
      lines.push(`${tomlKeySegment(k)} = ${tomlScalar(v)}`);
    }
  }
  for (const [subKey, subObj] of subTables) {
    const entries = Object.entries(subObj).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      continue;
    }
    lines.push(`${tomlKeySegment(subKey)} = ${tomlScalar(subObj)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Remove `[mcp_servers.<name>]` and any `[mcp_servers.<name>.*]` sub-tables from raw TOML
 * while preserving every other line, comment, and formatting byte-for-byte.
 */
function stripTomlServer(
  raw: string,
  serverName: string,
): {
  text: string;
  removed: boolean;
  insertAt: number | undefined;
} {
  const lines = raw.split(/\r?\n/u);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const kept: string[] = [];
  let skipping = false;
  let removed = false;
  let insertAt: number | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const header = parseTomlHeader(line);
    if (header !== undefined) {
      if (
        header.length >= 2 &&
        header[0] === "mcp_servers" &&
        header[1] === serverName
      ) {
        insertAt ??= kept.length;
        skipping = true;
        removed = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  // Collapse redundant trailing blank lines left behind when a section is deleted.
  while (
    kept.length > 1 &&
    kept[kept.length - 1] === "" &&
    kept[kept.length - 2] === ""
  ) {
    kept.pop();
  }
  const joined = kept.join(eol);
  return {
    text:
      joined === "" ? "" : joined.endsWith(eol) ? joined : `${joined}${eol}`,
    removed,
    insertAt,
  };
}

function readTomlStrict(filePath: string):
  | {
      raw: string;
      doc: Record<string, unknown>;
    }
  | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (noFile(error)) {
      return undefined;
    }
    throw error;
  }
  let parseError: string | undefined;
  const doc = toml(raw, (msg) => {
    parseError ??= msg;
  });
  if (parseError !== undefined) {
    throw new Error(`${filePath} cannot be parsed cleanly (${parseError})`);
  }
  return { raw, doc };
}

function putTomlEntry(file: NativeMcpFile, row: McpRow): void {
  const loaded = readTomlStrict(file.path);
  const raw = loaded?.raw ?? "";
  const existingServers = tomlTable(
    loaded?.doc.mcp_servers as Parameters<typeof tomlTable>[0],
  );
  const old = tomlTable(existingServers?.[row.name]);
  const encoded = encodeEntry(file.format, row, old);
  const section = serializeTomlSection(row.name, encoded);

  const stripped = stripTomlServer(raw, row.name);
  let next: string;
  if (stripped.text.trim() === "") {
    next = section;
  } else {
    const prefix = stripped.text.endsWith("\n\n")
      ? stripped.text
      : stripped.text.endsWith("\n")
        ? `${stripped.text}\n`
        : `${stripped.text}\n\n`;
    next = `${prefix}${section}`;
  }
  atomicWrite(file.path, next);
}

function delTomlEntry(file: NativeMcpFile, serverName: string): void {
  const loaded = readTomlStrict(file.path);
  if (loaded === undefined) {
    return;
  }
  const stripped = stripTomlServer(loaded.raw, serverName);
  if (!stripped.removed) {
    return;
  }
  atomicWrite(file.path, stripped.text);
}

/* ---------------------------------------------------------------- high-level sync */

function existingEntryMatches(
  file: NativeMcpFile,
  row: McpRow,
): "absent" | "same" | "conflict" {
  let raw: string;
  try {
    raw = readFileSync(file.path, "utf8");
  } catch (error) {
    if (noFile(error)) {
      return "absent";
    }
    throw error;
  }
  const parsed = parseServers(raw, file.format);
  if (parsed.unread) {
    throw new Error(
      `${file.path} could not be parsed cleanly; leaving untouched`,
    );
  }
  const match = parsed.servers.find((one) => one.name === row.name);
  if (match === undefined) {
    return "absent";
  }
  return sameDefinition(match, row) ? "same" : "conflict";
}

function writeNative(file: NativeMcpFile, row: McpRow): void {
  if (file.format === "codex" || file.format === "grok") {
    putTomlEntry(file, row);
    return;
  }
  putJsonEntry(file, row);
}

function deleteNative(file: NativeMcpFile, serverName: string): void {
  if (file.format === "codex" || file.format === "grok") {
    delTomlEntry(file, serverName);
    return;
  }
  delJsonEntry(file, serverName);
}

export interface SyncOutcome {
  /** Per-runtime error messages for any runtime that could not be synced cleanly. */
  errors: Record<string, string>;
}

interface NativeLocation {
  home: string;
  env: RuntimeEnv;
  applied: McpAppliedStore;
}

const LOCATION_CHANGED =
  "The runtime's configuration path changed. Restore the previous location before syncing this server.";

/** Retain the ownership record on failure so cleanup can retry at the original location. */
function withdraw(
  options: NativeLocation,
  records: readonly AppliedMcpRecord[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const rec of records) {
    const file = primaryMcpFile(rec.runtime, options.home, options.env);
    if (!ownsFile(rec, file)) {
      errors[rec.runtime] = LOCATION_CHANGED;
      continue;
    }
    try {
      deleteNative(file, rec.serverName);
      options.applied.forget(rec.runtime, rec.serverName);
    } catch (error) {
      errors[rec.runtime] = messageOf(error);
    }
  }
  return errors;
}

/**
 * Synchronize one catalog server across the requested runtimes' native configuration files.
 * - Removes Yuki-applied entries for runtimes no longer ticked (or when renamed / disabled).
 * - Leaves user-owned native entries untouched (never overwrites conflicts, never deletes originals).
 * - Writes/updates native entries for ticked runtimes and records ownership in `mcp_applied`.
 */
export function syncServerNative(
  options: NativeLocation & {
    row: McpRow;
    /** Target runtimes that should have this server active (empty when `row.enabled === false`). */
    wantedRuntimes: ReadonlySet<string>;
    /** Runtimes whose own native config already owns this server (not written by Yuki). */
    nativeOwnedRuntimes: ReadonlySet<string>;
  },
): SyncOutcome {
  const { row, wantedRuntimes, nativeOwnedRuntimes, home, env, applied } =
    options;
  const effectiveWanted = row.enabled ? wantedRuntimes : new Set<string>();
  const errors = withdraw(
    options,
    applied
      .forServer(row.id)
      .filter(
        (rec) =>
          !effectiveWanted.has(rec.runtime) || rec.serverName !== row.name,
      ),
  );

  for (const runtime of effectiveWanted) {
    const record = applied.ownership(runtime, row.name);
    if (nativeOwnedRuntimes.has(runtime) && record === undefined) {
      continue;
    }
    const file = primaryMcpFile(runtime, home, env);
    if (
      record !== undefined &&
      (record.serverId !== row.id || !ownsFile(record, file))
    ) {
      errors[runtime] = LOCATION_CHANGED;
      continue;
    }
    // Discovery-only formats (e.g. Vibe) still receive servers via the session.
    if (file === undefined || !file.writable) {
      continue;
    }
    try {
      if (record === undefined) {
        const standing = existingEntryMatches(file, row);
        if (standing === "same") {
          // User already configured the exact same server natively: keep it user-owned.
          continue;
        }
        if (standing === "conflict") {
          errors[runtime] =
            `A different server named "${row.name}" already exists in ${file.path}`;
          continue;
        }
      }
      writeNative(file, row);
      applied.record(runtime, row.name, row.id, file.path);
    } catch (error) {
      errors[runtime] = messageOf(error);
    }
  }

  return { errors };
}

/**
 * Remove every native entry that Yuki previously wrote for `serverId`.
 * User-owned entries (not in `mcp_applied`) are never touched.
 */
export function removeServerNative(
  options: NativeLocation & {
    serverId: string;
  },
): SyncOutcome {
  return {
    errors: withdraw(options, options.applied.forServer(options.serverId)),
  };
}
