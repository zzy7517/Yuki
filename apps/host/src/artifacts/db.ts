import type {
  ArtifactDbQuery,
  ArtifactDbRequest,
  ArtifactDbResult,
  ArtifactDbWrite,
  ArtifactDocument,
} from "@yuki/client-contracts";
import { isRecord, parseJson } from "@yuki/json";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, sqlText, sqlNumber } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import type { Artifacts } from "./index";

const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_DATA_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENTS = 25_000;
const MAX_WRITE_COUNT = 100;
const schema = `
  CREATE TABLE documents (
    path TEXT PRIMARY KEY, collection TEXT NOT NULL,
    body TEXT NOT NULL, size INTEGER NOT NULL, revision INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX collection_path ON documents(collection,path);
  CREATE TABLE metadata (revision INTEGER NOT NULL) STRICT;
  INSERT INTO metadata VALUES (0);
`;

function invalid(reason: string): never {
  throw new Refusal("bad_args", reason);
}
function documentBody(text: string): Record<string, unknown> {
  const value = parseJson(text);
  if (!isRecord(value)) {
    invalid("Invalid document body");
  }
  return value;
}

function checkPath(path: string, document: boolean): void {
  if (typeof path !== "string" || path.length > 1000) {
    invalid("Invalid document path");
  }
  const parts = path.split("/");
  if (
    parts.length > 16 ||
    (parts.length % 2 === 0) !== document ||
    parts.some(
      (s) => !/^[-A-Za-z0-9_.~:@+]{1,200}$/u.test(s) || s === "." || s === "..",
    )
  ) {
    invalid(
      document
        ? "Expected a document path such as notes/first"
        : "Expected a collection path such as notes",
    );
  }
}

function checkDepth(value: unknown, depth = 0): void {
  if (depth > 32) {
    invalid("Document exceeds maximum depth");
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      checkDepth(child, depth + 1);
    }
  } else if (
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !Number.isFinite(value)
  ) {
    invalid("Non-JSON document value");
  }
}

function merge(
  previous: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...previous };
  for (const [key, value] of Object.entries(patch)) {
    const base = Object.hasOwn(previous, key) ? previous[key] : null;
    // Define, never assign through Object.prototype.__proto__.
    Object.defineProperty(result, key, {
      value: isRecord(value) && isRecord(base) ? merge(base, value) : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function write(db: Store, entry: ArtifactDbWrite, revision: number): void {
  if (!isRecord(entry) || !["set", "delete", "update"].includes(entry.action)) {
    invalid("Unknown document operation");
  }
  checkPath(entry.path, true);
  const { action, path } = entry;
  if (action === "delete") {
    db.run("DELETE FROM documents WHERE path=?", path);
    return;
  }
  if (
    !isRecord(entry.data) ||
    (entry.merge !== undefined && typeof entry.merge !== "boolean")
  ) {
    invalid("Expected a JSON object");
  }
  let data = entry.data;
  if (action === "update" || entry.merge === true) {
    const prev = db.readValue(
      sqlText,
      "SELECT body FROM documents WHERE path=?",
      path,
    );
    if (prev === undefined && action === "update") {
      throw new Refusal("not_found", "No such document");
    }
    if (prev !== undefined) {
      data = merge(documentBody(prev), data);
    }
  }
  checkDepth(data);
  const text = JSON.stringify(data);
  const size = Buffer.byteLength(text);
  if (size > MAX_DOCUMENT_BYTES) {
    throw new Refusal("quota_exceeded", "Document exceeds 256 KiB");
  }
  db.run(
    "INSERT OR REPLACE INTO documents VALUES (?,?,?,?,?)",
    path,
    path.slice(0, path.lastIndexOf("/")),
    text,
    size,
    revision,
  );
}

function fieldPath(field: string): string {
  if (
    typeof field !== "string" ||
    field.length > 256 ||
    !/^[\w-]+(?:\.[\w-]+)*$/u.test(field)
  ) {
    invalid("Invalid query field");
  }
  // Only the validated identifier segments become part of the query. Values are bound separately.
  return `'$.${field}'`;
}

const comparisons = new Map([
  ["==", "IS"],
  ["!=", "IS NOT"],
  [">", ">"],
  ["<", "<"],
  [">=", ">="],
  ["<=", "<="],
]);
function queryParts(query: ArtifactDbQuery): {
  where: string;
  params: string[];
  order: string[];
} {
  const { where = [], orderBy = [] } = query;
  checkPath(query.path, false);
  if (
    !Array.isArray(where) ||
    where.length > 10 ||
    !Array.isArray(orderBy) ||
    orderBy.length > 4
  ) {
    invalid("Invalid query constraints");
  }
  const filters = ["collection = ?"];
  const order: string[] = [];
  const params: string[] = [query.path];
  for (const filter of where) {
    if (!isRecord(filter) || filter.value === undefined) {
      invalid("Missing query value");
    }
    const { op, value } = filter;
    const path = fieldPath(filter.field);
    const field = `json_extract(body,${path})`;
    const type = `json_type(body,${path})`;
    checkDepth(value);
    const argument = JSON.stringify(value);
    if (Buffer.byteLength(argument) > 8192) {
      invalid("Query value too large");
    }
    params.push(argument);
    const scalar = comparisons.get(op);
    filters.push(`${type} IS NOT NULL`);
    // The JSON -> operator distinguishes false, zero, null and strings.
    if (op === "in" || op === "not-in") {
      if (!Array.isArray(value) || value.length === 0 || value.length > 30) {
        invalid("Expected 1 to 30 query values");
      }
      filters.push(
        `(body -> ${path}) ${
          op === "in" ? "IN" : "NOT IN"
        } (SELECT j.json -> j.fullkey FROM json_each(?) j)`,
      );
    } else if (op === "array-contains") {
      // Read each element once. Looking it up again by array index would scan it quadratically.
      params.push(argument);
      filters.push(
        `${type}='array' AND EXISTS (SELECT 1 FROM json_each(body,${
          path
        }) j WHERE j.type=json_type(?) AND j.value IS json_extract(?,'$'))`,
      );
    } else if (op === "==" || op === "!=") {
      filters.push(`(body -> ${path}) ${scalar} ?`);
    } else if (scalar !== undefined && scalar !== "") {
      if (typeof value !== "number" && typeof value !== "string") {
        invalid("Ordered filters compare numbers or strings");
      }
      filters.push(
        type +
          (typeof value === "string" ? "='text'" : " IN ('real','integer')"),
        `${field} ${scalar} json_extract(?, '$')`,
      );
    } else {
      invalid("Unknown query operator");
    }
  }
  for (const item of orderBy) {
    if (
      !item ||
      (item.direction !== undefined &&
        item.direction !== "asc" &&
        item.direction !== "desc")
    ) {
      invalid("Invalid order");
    }
    const path = fieldPath(item.field);
    filters.push(`json_type(body,${path}) IS NOT NULL`);
    order.push(
      `json_extract(body,${path}) ${
        item.direction === "desc" ? "DESC" : "ASC"
      }`,
    );
  }
  return { where: ` WHERE ${filters.join(" AND ")}`, params, order };
}

function select(
  db: Store,
  req: Extract<ArtifactDbRequest, { action: "get" | "query" | "list" }>,
  revision: number,
): ArtifactDbResult {
  let where = "";
  let params: string[] = [];
  let order: string[] = [];
  if (req.action === "get") {
    checkPath(req.path, true);
    where = " WHERE path=?";
    params = [req.path];
  } else if (req.action === "query") {
    ({ where, params, order } = queryParts(req));
  }
  const limit = req.action === "get" ? 1 : (req.limit ?? 100);
  const offset = req.action === "get" ? 0 : (req.offset ?? 0);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > MAX_DOCUMENTS
  ) {
    invalid("Invalid pagination");
  }
  order.push("path");
  const documents: ArtifactDocument[] = [];
  const count =
    db.readValue(
      sqlNumber,
      `SELECT count(*) FROM documents${where}`,
      ...params,
    ) ?? 0;
  const sql = `SELECT path,body,revision,size FROM documents${
    where
  } ORDER BY ${order.join(",")} LIMIT ? OFFSET ?`;
  let bytes = 0;
  for (const row of db.iterate(sql, ...params, limit, offset)) {
    bytes += Number(row.size);
    if (bytes > MAX_RESULT_BYTES) {
      break;
    }
    documents.push({
      path: String(row.path),
      data: documentBody(String(row.body)),
      revision: Number(row.revision),
    });
  }
  return { revision, documents, count };
}

function change(
  db: Store,
  req: ArtifactDbRequest,
  revision: number,
): ArtifactDbResult {
  if (req.action === "watch") {
    if (!Number.isSafeInteger(req.revision) || req.revision < 0) {
      invalid("Invalid watch revision");
    }
    return { revision };
  }
  if (req.action === "list" || req.action === "get" || req.action === "query") {
    return select(db, req, revision);
  }
  if (req.action !== "stats") {
    if (req.action === "clear") {
      db.run("DELETE FROM documents");
    } else {
      if (req.action !== "batch" && !("path" in req)) {
        invalid("Unknown document operation");
      }
      const writes = req.action === "batch" ? req.writes : [req];
      if (!Array.isArray(writes) || writes.length > MAX_WRITE_COUNT) {
        invalid("Invalid batch");
      }
      if (
        req.action === "batch" &&
        req.expectedRevision !== undefined &&
        req.expectedRevision !== revision
      ) {
        throw new Refusal("conflict", "Document revision conflict");
      }
      if (writes.length === 0) {
        return { revision };
      }
      for (const entry of writes) {
        write(db, entry, revision + 1);
      }
    }
    revision++;
    db.run("UPDATE metadata SET revision=?", revision);
  }
  const count = db.readValue(sqlNumber, "SELECT count(*) FROM documents") ?? 0;
  const bytes =
    db.readValue(sqlNumber, "SELECT coalesce(sum(size),0) FROM documents") ?? 0;
  if (count > MAX_DOCUMENTS || bytes > MAX_DATA_BYTES) {
    throw new Refusal("quota_exceeded", "Document store quota exceeded");
  }
  return { revision, count, bytes };
}

const listeners = new Map<string, Set<(revision: number) => void>>();
function watch(path: string, revision: number): Promise<ArtifactDbResult> {
  const entries = listeners.get(path) ?? new Set();
  if (entries.size >= 32) {
    throw new Refusal("rate_limited", "Too many subscriptions");
  }
  listeners.set(path, entries);
  return new Promise((resolve) => {
    function finish(current: number): void {
      clearTimeout(timer);
      entries.delete(finish);
      if (entries.size === 0) {
        listeners.delete(path);
      }
      resolve({ revision: current });
    }
    const timer = setTimeout(finish, 4000, revision).unref();
    entries.add(finish);
  });
}

/** Keep the read, revision check and write synchronous. No SQLite handles survive a call. */
export async function artifactData(
  artifacts: Artifacts,
  id: string,
  request: ArtifactDbRequest,
): Promise<ArtifactDbResult> {
  if (artifacts.get(id)?.kind !== "html") {
    throw new Refusal("not_found", "Missing HTML artifact");
  }
  if (!isRecord(request)) {
    invalid("Invalid database call");
  }
  const root = artifacts.artifactDir(id);
  const path = join(root, "data.db");
  const editing = ["set", "update", "delete", "batch", "clear"].includes(
    request.action,
  );
  let result: ArtifactDbResult;
  let before = 0;
  try {
    if (!lstatSync(root).isDirectory()) {
      throw new Refusal("bad_path", "Invalid artifact folder");
    }
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw new Refusal("bad_path", "Invalid data file");
    }
    const db = new Store(
      new DatabaseSync(file || editing ? path : ":memory:", {
        readOnly: !!file && !editing,
      }),
    );
    try {
      db.db.exec("PRAGMA trusted_schema=OFF");
      if (!file) {
        db.transaction(() => {
          db.db.exec(schema);
        });
      }
      result = db.transaction(() => {
        const current = db.readValue(
          sqlNumber,
          "SELECT revision FROM metadata",
        );
        if (current === undefined) {
          throw new Refusal("unreadable", "Missing data revision");
        }
        before = current;
        return change(db, request, current);
      });
    } finally {
      db.db.close();
    }
  } catch (error) {
    if (error instanceof Refusal) {
      throw error;
    }
    throw new Refusal("unreadable", "Artifact data is unavailable");
  }
  if (request.action === "watch" && request.revision === before) {
    return watch(path, before);
  }
  if (result.revision !== before) {
    listeners.get(path)?.forEach((listener) => {
      listener(result.revision);
    });
  }
  return result;
}
