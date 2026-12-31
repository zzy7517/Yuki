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
import { CatalogProjection, writeCatalog } from "../catalog-store";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  lstatSync,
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
  mcpDiskWriteDecision,
  mcpIsManagedKey,
  mcpOwnsFile,
  mcpPlanRemove,
  mcpPlanSync,
  mcpTomlStripServer,
} from "@yuki/native";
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
  return mcpOwnsFile(
    file !== undefined,
    file?.writable === true,
    file?.runtime === record.runtime,
    file?.path === record.filePath,
  );
}

/** Persistent ownership table for Yuki-written native MCP entries. */
export class McpAppliedStore {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  #before: Map<string, Buffer | null> | undefined;

  /** Group the row, ownership changes and compensating file operations in one commit. */
  async change<T>(work: () => T): Promise<T> {
    const result = await writeCatalog(this.store, () => {
      this.#before = new Map();
      try {
        return work();
      } finally {
        this.#before = undefined;
      }
    });
    return result;
  }

  edit(path: string, work: () => void): void {
    if (
      !(this.store instanceof CatalogProjection) ||
      this.#before === undefined
    ) {
      work();
      return;
    }
    // A rename may retract and then write the same file within this mutation.
    // Keep its first image and only undo the last inode and bytes we published.
    if (!this.#before.has(path)) {
      try {
        if (!lstatSync(path).isFile()) {
          throw new Error("cannot journal a non-file MCP configuration");
        }
        this.#before.set(path, readFileSync(path));
      } catch (error) {
        if (!noFile(error)) {
          throw error;
        }
        this.#before.set(path, null);
      }
    }
    const original = this.#before.get(path);
    work();
    const published = lstatSync(path, { throwIfNoEntry: false });
    if (published === undefined || original === undefined) {
      return;
    }
    const contents = readFileSync(path);
    this.store.onCatalogRollback(path, () => {
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (
        current?.dev !== published.dev ||
        current.ino !== published.ino ||
        !readFileSync(path).equals(contents)
      ) {
        throw new Error(`MCP configuration changed during commit: ${path}`);
      }
      if (original === null) {
        unlinkSync(path);
      } else {
        atomicWrite(path, original);
      }
    });
  }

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

function atomicWrite(filePath: string, content: string | Buffer): void {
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
    for (const [k, v] of Object.entries(old)) {
      if (mcpIsManagedKey(k, format, row.transport) || k in out) {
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
 * while preserving every other line, comment, and formatting byte-for-byte (Blood `yuki_mcp_toml_strip_server`).
 */
function stripTomlServer(
  raw: string,
  serverName: string,
): {
  text: string;
  removed: boolean;
} {
  return mcpTomlStripServer(raw, serverName);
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

function inspectDiskForWrite(
  file: NativeMcpFile,
  row: McpRow,
): "write" | "preserve_user_owned" | "conflict" | "unreadable" {
  let raw: string;
  try {
    raw = readFileSync(file.path, "utf8");
  } catch (error) {
    if (noFile(error)) {
      return mcpDiskWriteDecision(false, false, false);
    }
    throw error;
  }
  const parsed = parseServers(raw, file.format);
  const match = parsed.unread
    ? undefined
    : parsed.servers.find((one) => one.name === row.name);
  return mcpDiskWriteDecision(
    parsed.unread,
    match !== undefined,
    match !== undefined && sameDefinition(match, row),
  );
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
function executeWithdrawPlan(
  options: NativeLocation,
  records: readonly AppliedMcpRecord[],
  files: readonly (NativeMcpFile | undefined)[],
  actions: readonly ("keep" | "delete_and_forget" | "error_location_changed")[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (let i = 0; i < records.length; i += 1) {
    const action = actions[i];
    const rec = records[i];
    if (action === undefined || action === "keep" || rec === undefined) {
      continue;
    }
    if (action === "error_location_changed") {
      errors[rec.runtime] = LOCATION_CHANGED;
      continue;
    }
    const file = files[i];
    if (file === undefined) {
      errors[rec.runtime] = LOCATION_CHANGED;
      continue;
    }
    try {
      options.applied.edit(file.path, () => {
        deleteNative(file, rec.serverName);
      });
      options.applied.forget(rec.runtime, rec.serverName);
    } catch (error) {
      errors[rec.runtime] = messageOf(error);
    }
  }
  return errors;
}

/**
 * Synchronize one catalog server across the requested runtimes' native configuration files.
 * All withdraw/apply ownership & path-identity planning executes in one batched Blood call
 * (`yuki_mcp_plan_sync`), while host I/O performs pre-write disk verification and atomic writes.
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
  const existingRecords = applied.forServer(row.id);
  const existingFiles = existingRecords.map((rec) =>
    primaryMcpFile(rec.runtime, home, env),
  );
  const wantedList = [...wantedRuntimes];
  const wantedFiles = wantedList.map((runtime) =>
    primaryMcpFile(runtime, home, env),
  );
  const wantedOwners = wantedList.map((runtime) =>
    applied.ownership(runtime, row.name),
  );

  const plan = mcpPlanSync({
    rowEnabled: row.enabled,
    existing: existingRecords.map((rec, i) => {
      const file = existingFiles[i];
      return {
        runtime: rec.runtime,
        nameMatchesRow: rec.serverName === row.name,
        primaryExists: file !== undefined,
        primaryWritable: file?.writable === true,
        fileMatchesPrimary:
          file !== undefined &&
          file.runtime === rec.runtime &&
          file.path === rec.filePath,
      };
    }),
    wanted: wantedList.map((runtime, j) => {
      const file = wantedFiles[j];
      const rec = wantedOwners[j];
      return {
        runtime,
        nativeOwned: nativeOwnedRuntimes.has(runtime),
        hasOwnershipRecord: rec !== undefined,
        ownerSameServer: rec?.serverId === row.id,
        ownerFileMatchesPrimary:
          rec !== undefined &&
          file !== undefined &&
          file.runtime === rec.runtime &&
          file.path === rec.filePath,
        primaryExists: file !== undefined,
        primaryWritable: file?.writable === true,
      };
    }),
  });

  const errors = executeWithdrawPlan(
    options,
    existingRecords,
    existingFiles,
    plan.withdraw,
  );

  for (let j = 0; j < wantedList.length; j += 1) {
    const runtime = wantedList[j];
    const action = plan.apply[j];
    if (
      runtime === undefined ||
      action === undefined ||
      action === "skip_disabled" ||
      action === "skip_native_owned" ||
      action === "skip_readonly"
    ) {
      continue;
    }
    if (action === "error_location_changed") {
      errors[runtime] = LOCATION_CHANGED;
      continue;
    }
    const file = wantedFiles[j];
    if (file === undefined) {
      continue;
    }
    try {
      if (action === "check_disk_then_write") {
        const decision = inspectDiskForWrite(file, row);
        if (decision === "preserve_user_owned") {
          continue;
        }
        if (decision === "unreadable") {
          errors[runtime] =
            `${file.path} could not be parsed cleanly; leaving untouched`;
          continue;
        }
        if (decision === "conflict") {
          errors[runtime] =
            `A different server named "${row.name}" already exists in ${file.path}`;
          continue;
        }
      }
      applied.edit(file.path, () => {
        writeNative(file, row);
      });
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
  const records = options.applied.forServer(options.serverId);
  const files = records.map((rec) =>
    primaryMcpFile(rec.runtime, options.home, options.env),
  );
  const actions = mcpPlanRemove(
    records.map((rec, i) => {
      const file = files[i];
      return {
        primaryExists: file !== undefined,
        primaryWritable: file?.writable === true,
        fileMatchesPrimary:
          file !== undefined &&
          file.runtime === rec.runtime &&
          file.path === rec.filePath,
      };
    }),
  );
  return {
    errors: executeWithdrawPlan(options, records, files, actions),
  };
}
