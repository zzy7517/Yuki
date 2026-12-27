/*
 * Persistent Artifact storage: SQLite metadata index (`artifact` / `artifact_version`) paired with
 * immutable version snapshots on disk (`<dataDir>/artifacts/<id>/v<N>/<filename>`) and per-artifact
 * isolated KV persistence (`state.json`).
 */
import {
  ARTIFACT_CAPABILITIES,
  ARTIFACT_CHUNK_BYTES,
  buildArtifactDiffView,
  defaultArtifactContentType,
  defaultArtifactExtension,
  isArtifactKind,
  MAX_ARTIFACT_KV_BYTES,
  MAX_ARTIFACT_KV_KEY_LENGTH,
  MAX_ARTIFACT_KV_VALUE_BYTES,
  MAX_BINARY_ARTIFACT_BYTES,
  MAX_TEXT_ARTIFACT_BYTES,
  type ArtifactActor,
  type ArtifactAssetRequest,
  type ArtifactAssetResult,
  type ArtifactCapability,
  type ArtifactFile,
  type ArtifactFileChange,
  type ArtifactDetail,
  type ArtifactDiffResult,
  type ArtifactKind,
  type ArtifactKvGetResult,
  type ArtifactKvListResult,
  type ArtifactKvSetResult,
  type ArtifactReadChunkResult,
  type ArtifactReadTextResult,
  type ArtifactSummary,
  type ArtifactVersionView,
  type TaskArtifactRef,
} from "@yuki/client-contracts";
import {
  pullWorkspaceArtifactChunk,
  readWorkspaceArtifactLocal,
  WorkspaceArtifactError,
  type WorkspaceArtifactFileStat,
} from "@yuki/reposcan/workspace-artifact";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileSize, storedName } from "../attachments";
import {
  newId,
  type Row,
  type Store,
  sqlNumber,
  rowOf,
  sqlText,
} from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import {
  artifactAssetMime,
  decodeArtifactBase64,
  handleAsset,
  readAssetBytes,
} from "./assets";
import {
  componentLibraries,
  usesCompanionScripts,
  wrapArtifactComponent,
  wrappedComponentPath,
} from "./jsx";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
const DELETED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEXT_NUL_PROBE_BYTES = 8 * 1024;

/** Trim any incomplete trailing UTF-8 multi-byte codepoint so slicing never emits U+FFFD. */
export function trimIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) {
    return buf;
  }
  let i = buf.length - 1;
  let continuations = 0;
  while (i > 0 && continuations < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
    continuations += 1;
  }
  const lead = buf[i]!;
  let expected = 1;
  if ((lead & 0x80) === 0) {
    expected = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expected = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expected = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expected = 4;
  }
  return buf.length - i < expected ? buf.subarray(0, i) : buf;
}

function isForeignKeyError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const rec = error as { errcode?: unknown; code?: unknown };
  return (
    rec.errcode === 787 ||
    rec.code === "SQLITE_CONSTRAINT_FOREIGNKEY" ||
    error.message.includes("FOREIGN KEY constraint failed")
  );
}

const noneThere = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

const whyNotRead = (error: unknown): Refusal =>
  noneThere(error)
    ? new Refusal("not_found", "there is no such artifact file")
    : new Refusal("unreadable", "the artifact file could not be read");

function deriveFilename(
  title: string,
  kind: ArtifactKind,
  filename?: string,
): string {
  const raw = filename?.trim();
  if (raw !== undefined && raw !== "") {
    return storedName(raw);
  }
  const ext = defaultArtifactExtension(kind);
  const base = storedName(title || "artifact");
  if (base.toLowerCase().endsWith(ext)) {
    return base;
  }
  return storedName(`${base}${ext}`);
}

function isTextArtifactKind(kind: ArtifactKind): boolean {
  return (
    kind === "markdown" ||
    kind === "html" ||
    kind === "mermaid" ||
    kind === "svg"
  );
}

function versionViewOf(row: Row): ArtifactVersionView {
  return {
    artifactId: row.artifact_id as string,
    files: JSON.parse(String(row.files)) as ArtifactFile[],
    capabilities: JSON.parse(String(row.capabilities)) as ArtifactCapability[],
    version: Number(row.version),
    filename: row.filename as string,
    contentType: row.content_type as string,
    size: Number(row.size),
    sha256: row.sha256 as string,
    summary: (row.summary as string) ?? "",
    createdBy: {
      kind: row.created_by_kind as ArtifactActor["kind"],
      agentId: (row.created_by_agent as string | null) ?? null,
    },
    conversationId: (row.conversation_id as string | null) ?? null,
    messageId: (row.message_id as string | null) ?? null,
    runId: (row.run_id as string | null) ?? null,
    sourcePath: (row.source_path as string | null) ?? null,
    sourceCommit: (row.source_commit as string | null) ?? null,
    createdAt: Number(row.created_at),
  };
}

function summaryViewOf(row: Row): ArtifactSummary {
  return {
    id: row.id as string,
    title: row.title as string,
    kind: row.kind as ArtifactKind,
    currentVersion: Number(row.current_version),
    filename: row.filename as string,
    contentType: row.content_type as string,
    size: Number(row.size),
    sha256: row.sha256 as string,
    summary: (row.summary as string) ?? "",
    projectId: (row.project_id as string | null) ?? null,
    taskId: (row.task_id as string | null) ?? null,
    conversationId: (row.conversation_id as string | null) ?? null,
    originMessageId: (row.origin_message_id as string | null) ?? null,
    createdBy: {
      kind: row.created_by_kind as ArtifactActor["kind"],
      agentId: (row.created_by_agent as string | null) ?? null,
    },
    sourceMachineId: (row.source_machine_id as string | null) ?? null,
    pinned: Number(row.pinned) === 1,
    kvBytes: Number(row.kv_bytes),
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const SUMMARY_SQL = `
  SELECT
    a.id, a.title, a.kind, a.current_version,
    a.project_id, a.task_id, a.conversation_id, a.origin_message_id,
    a.created_by_kind, a.created_by_agent, a.source_machine_id,
    a.pinned, a.kv_bytes, a.archived_at, a.deleted_at, a.created_at, a.updated_at,
    v.filename, v.content_type, v.size, v.sha256, v.summary
  FROM artifact a
  JOIN artifact_version v
    ON v.artifact_id = a.id AND v.version = a.current_version
`;

export interface ArtifactChangeEvent {
  artifactId: string;
  kind: "created" | "updated" | "deleted" | "restored" | "kv";
}

export interface WriteArtifactInput {
  artifactId?: string | undefined;
  expectedVersion?: number | undefined;
  expectedSha256?: string | undefined;
  title?: string | undefined;
  kind?: ArtifactKind | undefined;
  filename?: string | undefined;
  contentType?: string | undefined;
  bytes?: Buffer | undefined;
  files?: ArtifactFileChange[] | undefined;
  capabilities?: ArtifactCapability[] | undefined;
  summary?: string | undefined;
  actor: ArtifactActor;
  projectId?: string | null | undefined;
  taskId?: string | null | undefined;
  conversationId?: string | null | undefined;
  messageId?: string | null | undefined;
  runId?: string | null | undefined;
  sourceMachineId?: string | null | undefined;
  sourcePath?: string | null | undefined;
  sourceCommit?: string | null | undefined;
}

export interface ArtifactAccessFilter {
  projectIds?: readonly string[] | undefined;
  conversationIds?: readonly string[] | undefined;
  nullProjectConversationIds?: readonly string[] | undefined;
  taskIds?: readonly string[] | undefined;
  excludeProjectIds?: readonly string[] | undefined;
}

export interface ArtifactListFilter {
  projectId?: string | undefined;
  taskId?: string | undefined;
  conversationId?: string | undefined;
  kind?: ArtifactKind | undefined;
  query?: string | undefined;
  includeArchived?: boolean | undefined;
  limit?: number | undefined;
  access?: ArtifactAccessFilter | undefined;
}

const MAX_COMPANIONS = 255;
const MAX_VERSION_BYTES = 64 * 1024 * 1024;

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** One portable representation for stored names, HTTP resources and editor tabs. */
function validatePartPath(path: string): void {
  if (
    typeof path !== "string" ||
    Buffer.byteLength(path) > 512 ||
    /[\p{Cc}<>:"\\|?*#%\p{Cs}]/u.test(path) ||
    /^(?:_api|_blob|_libs|(?:artifacts|a)\/(?:_libs|_blob))(?:\/|$)/iu.test(
      path,
    ) ||
    path
      .split("/")
      .some(
        (part) =>
          part === "" ||
          part.startsWith(".") ||
          part.trim() !== part ||
          part.endsWith(".") ||
          Buffer.byteLength(part) > 255 ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
      )
  ) {
    throw new Refusal("bad_path", "expected a safe relative artifact path");
  }
}

function partMime(path: string): string {
  if (/\.(?:[cm]?js|jsx|tsx?|mts|cts)$/iu.test(path)) {
    return "text/javascript; charset=utf-8";
  }
  if (/\.css$/iu.test(path)) {
    return "text/css; charset=utf-8";
  }
  if (/\.woff2?$/iu.test(path)) {
    return path.toLowerCase().endsWith("2") ? "font/woff2" : "font/woff";
  }
  return artifactAssetMime(path) ?? defaultArtifactContentType("file", path);
}

function validateLayout(entry: string, files: ArtifactFile[]): void {
  if (files.length > MAX_COMPANIONS) {
    throw new Refusal("artifact_too_large", "at most 255 companion files");
  }
  for (const file of files) {
    validatePartPath(file.path);
  }
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const path of [entry, ...files.map((file) => file.path)]) {
    const name = path.normalize("NFC").toLowerCase();
    if (names.has(name) || folders.has(name)) {
      throw new Refusal("bad_path", "conflicting artifact paths");
    }
    for (
      let index = name.indexOf("/");
      index >= 0;
      index = name.indexOf("/", index + 1)
    ) {
      const prefix = name.slice(0, index);
      if (names.has(prefix)) {
        throw new Refusal("bad_path", "a file cannot be a folder");
      }
      folders.add(prefix);
    }
    names.add(name);
  }
}

function fileBytes(
  change: ArtifactFileChange,
  limit: number,
): Buffer | undefined {
  const { content, contentBase64, delete: remove } = change;
  if (remove === true && content === undefined && contentBase64 === undefined) {
    return undefined;
  }
  if (remove === undefined || remove === false) {
    if (typeof content === "string" && contentBase64 === undefined) {
      if (Buffer.byteLength(content) > limit) {
        throw new Refusal("artifact_too_large", "file exceeds size limit");
      }
      return Buffer.from(content);
    }
    if (typeof contentBase64 === "string" && content === undefined) {
      return decodeArtifactBase64(contentBase64, limit);
    }
  }
  throw new Refusal(
    "bad_args",
    "give exactly one of content, contentBase64 or delete:true",
  );
}

async function packageOf(
  input: WriteArtifactInput,
  kind: ArtifactKind,
  title: string,
  base?: ArtifactVersionView & {
    read: (
      file: Pick<ArtifactFile, "path" | "size" | "sha256">,
    ) => Promise<Buffer>;
  },
) {
  const changes = input.files ?? [];
  const declared = input.capabilities ?? base?.capabilities ?? [];
  if (
    !Array.isArray(changes) ||
    !Array.isArray(declared) ||
    declared.some((name) => !ARTIFACT_CAPABILITIES.includes(name)) ||
    (kind !== "html" && (changes.length > 0 || declared.length > 0))
  ) {
    throw new Refusal(
      "bad_args",
      "files and supported capabilities require an HTML artifact",
    );
  }
  if (changes.length > MAX_COMPANIONS + 1) {
    throw new Refusal("artifact_too_large", "at most 256 file changes");
  }
  const capabilities = [...new Set(declared)].sort();
  let filename = deriveFilename(
    title,
    kind,
    input.filename ??
      base?.filename ??
      (changes.length > 0 ? "index.html" : undefined),
  );
  let bytes = input.bytes;
  const limit = isTextArtifactKind(kind)
    ? MAX_TEXT_ARTIFACT_BYTES
    : MAX_BINARY_ARTIFACT_BYTES;
  if (bytes !== undefined && bytes.length > limit) {
    throw new Refusal(
      "artifact_too_large",
      `artifact exceeds maximum size (${fileSize(limit)})`,
      { size: bytes.length, limit },
    );
  }

  const files = new Map((base?.files ?? []).map((file) => [file.path, file]));
  const changed = new Map<string, Buffer>();
  const touched = new Set<string>();
  let supplied = 0;
  function setFile(path: string, data: Buffer, contentType: string): void {
    supplied += data.length;
    if (supplied > MAX_VERSION_BYTES) {
      throw new Refusal("artifact_too_large", "package exceeds 64 MiB");
    }
    if (
      (contentType.startsWith("text/") ||
        contentType === "image/svg+xml" ||
        contentType === "application/json") &&
      (!isUtf8(data) || data.includes(0))
    ) {
      throw new Refusal("bad_args", "expected UTF-8 text");
    }
    const sha256 = digest(data);
    if (files.get(path)?.sha256 !== sha256) {
      changed.set(path, data);
    }
    files.set(path, { path, contentType, size: data.length, sha256 });
  }
  for (const change of changes) {
    if (!change || typeof change !== "object") {
      throw new Refusal("bad_args", "invalid file change");
    }
    const path = change.path;
    validatePartPath(path);
    if (touched.has(path)) {
      throw new Refusal("bad_args", "duplicate artifact path");
    }
    touched.add(path);
    if (path === filename) {
      if (bytes !== undefined) {
        throw new Refusal("bad_args", "entry was supplied twice");
      }
      bytes = fileBytes(change, limit);
      if (!bytes) {
        throw new Refusal("bad_args", "cannot delete the artifact entry");
      }
      continue;
    }
    const type = partMime(path);
    const text =
      type.startsWith("text/") ||
      type === "image/svg+xml" ||
      type === "application/json";
    const data = fileBytes(
      change,
      text || change.content !== undefined
        ? MAX_TEXT_ARTIFACT_BYTES
        : MAX_BINARY_ARTIFACT_BYTES,
    );
    if (data === undefined) {
      files.delete(path);
    } else {
      setFile(path, data, type);
    }
  }
  const script = /\.[cm]?[jt]sx?$/iu;
  const scriptEntry =
    kind === "html" &&
    /\.(?:[jt]sx|ts)$/iu.test(filename) &&
    bytes !== undefined;
  let component =
    scriptEntry && /\.[jt]sx$/iu.test(filename) ? filename : undefined;
  if (scriptEntry && bytes !== undefined) {
    if (touched.has("index.html")) {
      throw new Refusal("bad_args", "entry was supplied twice");
    }
    validatePartPath(filename);
    setFile(filename, bytes, partMime(filename));
    bytes =
      component === undefined
        ? Buffer.from(
            `<!doctype html><meta charset="utf-8"><div id="app"></div><script src="${encodeURIComponent(filename)}"></script>`,
          )
        : undefined;
    filename = "index.html";
  } else if (
    bytes === undefined &&
    kind === "html" &&
    filename === "index.html" &&
    base?.filename === filename &&
    base.files?.some((file) => /\.[jt]sx$/iu.test(file.path)) === true &&
    changes.some(({ path }) => script.test(path))
  ) {
    const previous = await base.read({ ...base, path: filename });
    component = wrappedComponentPath(previous.toString("utf8"));
  }
  const manifest = Array.from(files.values()).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  validateLayout(filename, manifest);
  if (component !== undefined) {
    const entry = files.get(component);
    if (!entry) {
      throw new Refusal("bad_args", "cannot delete the component entry");
    }
    const source = async (file: ArtifactFile): Promise<string> => {
      const data = changed.get(file.path) ?? (await base?.read(file));
      if (!data) {
        throw new Refusal("bad_args", "missing component source");
      }
      return data.toString("utf8");
    };
    const main = await source(entry);
    const libraries = componentLibraries(main);
    if (usesCompanionScripts(main)) {
      for (const file of manifest) {
        if (file !== entry && script.test(file.path)) {
          componentLibraries(await source(file), libraries);
        }
      }
    }
    const page = Buffer.from(wrapArtifactComponent(component, libraries));
    if (base?.filename !== filename || base.sha256 !== digest(page)) {
      bytes = page;
    }
  }
  if (bytes === undefined && (!base || filename !== base.filename)) {
    throw new Refusal(
      "bad_args",
      "a new artifact or filename requires entry content",
    );
  }
  const size = bytes?.length ?? base?.size ?? 0;
  if (
    manifest.reduce((sum, file) => sum + file.size, size) > MAX_VERSION_BYTES
  ) {
    throw new Refusal("artifact_too_large", "package exceeds 64 MiB");
  }
  const sha256 = bytes === undefined ? base?.sha256 : digest(bytes);
  if (sha256 === undefined) {
    throw new Refusal("bad_args", "missing artifact entry");
  }
  const contentType =
    ((scriptEntry ? undefined : input.contentType?.trim()) ?? "") ||
    (filename === base?.filename
      ? base.contentType
      : defaultArtifactContentType(kind, filename));
  if (bytes !== undefined) {
    changed.set(filename, bytes);
  }
  return {
    filename,
    contentType,
    size,
    sha256,
    capabilities,
    manifest,
    changed,
  };
}

export class Artifacts {
  readonly #store: Store;
  readonly #dir: string;
  readonly #now: () => number;
  readonly #listeners = new Set<(event: ArtifactChangeEvent) => void>();
  readonly #locks = new Map<string, Promise<void>>();
  readonly #verifiedParts = new Map<string, WorkspaceArtifactFileStat>();

  constructor(
    store: Store,
    options: { dir: string; now?: (() => number) | undefined },
  ) {
    this.#store = store;
    this.#dir = options.dir;
    this.#now = options.now ?? Date.now;
  }

  /** Serialize async read-modify-write mutations for the same artifact ID. */
  async #withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#locks.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#locks.get(key) === tail) {
        this.#locks.delete(key);
      }
    }
  }

  onChange(listener: (event: ArtifactChangeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: ArtifactChangeEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  #validateId(id: string): string {
    if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new Refusal(
        "bad_artifact_id",
        "artifact id must contain only letters, digits, dashes and underscores",
      );
    }
    return id;
  }

  get directory(): string {
    return this.#dir;
  }

  artifactDir(artifactId: string): string {
    return join(this.#dir, this.#validateId(artifactId));
  }

  versionDir(artifactId: string, version: number): string {
    return join(this.#dir, this.#validateId(artifactId), `v${version}`);
  }

  filePathOf(artifactId: string, version: number, filename: string): string {
    return join(this.versionDir(artifactId, version), storedName(filename));
  }

  #statePath(artifactId: string): string {
    return join(this.#dir, this.#validateId(artifactId), "state.json");
  }

  #metaPath(artifactId: string): string {
    return join(this.#dir, this.#validateId(artifactId), "meta.json");
  }

  /** Latest version projection for `BoardTaskDetail.artifacts`. */
  ofTask(taskId: string): TaskArtifactRef[] {
    const rows = this.#store.all(
      `${SUMMARY_SQL}
       WHERE a.task_id = ? AND a.deleted_at IS NULL
       ORDER BY a.pinned DESC, a.updated_at DESC`,
      taskId,
    );
    return rows.map((row) => ({
      artifactId: row.id as string,
      title: row.title as string,
      version: Number(row.current_version),
      kind: row.kind as ArtifactKind,
      filename: row.filename as string,
      size: Number(row.size),
      updatedAt: Number(row.updated_at),
    }));
  }

  list(filter: ArtifactListFilter = {}): ArtifactSummary[] {
    const where: string[] = ["a.deleted_at IS NULL"];
    const params: (string | number | null)[] = [];
    if (filter.includeArchived !== true) {
      where.push("a.archived_at IS NULL");
    }
    if (filter.projectId !== undefined) {
      where.push("a.project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.taskId !== undefined) {
      where.push("a.task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.conversationId !== undefined) {
      where.push("a.conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter.kind !== undefined) {
      where.push("a.kind = ?");
      params.push(filter.kind);
    }
    if (filter.query !== undefined && filter.query.trim() !== "") {
      const needle = `%${filter.query.trim().toLowerCase()}%`;
      where.push("(LOWER(a.title) LIKE ? OR LOWER(v.filename) LIKE ?)");
      params.push(needle, needle);
    }
    if (filter.access !== undefined) {
      const {
        projectIds,
        conversationIds,
        nullProjectConversationIds,
        taskIds,
        excludeProjectIds,
      } = filter.access;
      if (excludeProjectIds !== undefined && excludeProjectIds.length > 0) {
        where.push(
          `(a.project_id IS NULL OR a.project_id NOT IN (${excludeProjectIds.map(() => "?").join(", ")}))`,
        );
        params.push(...excludeProjectIds);
      }
      const allow: string[] = [];
      if (projectIds !== undefined && projectIds.length > 0) {
        allow.push(`a.project_id IN (${projectIds.map(() => "?").join(", ")})`);
        params.push(...projectIds);
      }
      if (conversationIds !== undefined && conversationIds.length > 0) {
        allow.push(
          `a.conversation_id IN (${conversationIds.map(() => "?").join(", ")})`,
        );
        params.push(...conversationIds);
      }
      if (
        nullProjectConversationIds !== undefined &&
        nullProjectConversationIds.length > 0
      ) {
        allow.push(
          `(a.project_id IS NULL AND a.conversation_id IN (${nullProjectConversationIds.map(() => "?").join(", ")}))`,
        );
        params.push(...nullProjectConversationIds);
      }
      if (taskIds !== undefined && taskIds.length > 0) {
        allow.push(`a.task_id IN (${taskIds.map(() => "?").join(", ")})`);
        params.push(...taskIds);
      }
      if (allow.length === 0) {
        return [];
      }
      where.push(`(${allow.join(" OR ")})`);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const rows = this.#store.all(
      `${SUMMARY_SQL}
       WHERE ${where.join(" AND ")}
       ORDER BY a.pinned DESC, a.updated_at DESC
       LIMIT ?`,
      ...params,
    );
    return rows.map(summaryViewOf);
  }

  get(
    artifactId: string,
    options?: { includeDeleted?: boolean | undefined },
  ): ArtifactDetail | undefined {
    const id = this.#validateId(artifactId);
    const includeDeleted = options?.includeDeleted === true;
    const row = this.#store.get(
      `${SUMMARY_SQL} WHERE a.id = ?${includeDeleted ? "" : " AND a.deleted_at IS NULL"}`,
      id,
    );
    if (row === undefined) {
      return undefined;
    }
    return {
      ...summaryViewOf(row),
      versions: this.versions(id, { includeDeleted }),
    };
  }

  versions(
    artifactId: string,
    options?: { includeDeleted?: boolean | undefined },
  ): ArtifactVersionView[] {
    const id = this.#validateId(artifactId);
    const rows = this.#store.all(
      `SELECT v.*
       FROM artifact_version v
       JOIN artifact a ON a.id = v.artifact_id
       WHERE v.artifact_id = ?${options?.includeDeleted === true ? "" : " AND a.deleted_at IS NULL"}
       ORDER BY v.version DESC`,
      id,
    );
    return rows.map(versionViewOf);
  }

  /**
   * Create a new artifact or append an immutable next version.
   * Writes bytes to `.staging/` first, verifies size + sha256, renames into `v<N>/`,
   * then commits SQLite rows with optimistic-lock verification. Rolls back the staged
   * version directory if the SQLite transaction fails.
   */
  async write(input: WriteArtifactInput): Promise<{
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
    unchanged: boolean;
  }> {
    const requestedId = input.artifactId?.trim();
    if (requestedId !== undefined && requestedId !== "") {
      return this.#withLock(`write:${this.#validateId(requestedId)}`, () =>
        this.#writeUnlocked(input),
      );
    }
    return this.#writeUnlocked(input);
  }

  async #writeUnlocked(
    input: WriteArtifactInput,
    restore?: ArtifactVersionView,
  ): Promise<{
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
    unchanged: boolean;
  }> {
    const isUpdate =
      input.artifactId !== undefined && input.artifactId.trim() !== "";
    const existing = isUpdate ? this.get(input.artifactId!.trim()) : undefined;
    if (isUpdate && existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${input.artifactId!}`, {
        artifactId: input.artifactId!,
      });
    }

    const kind = existing?.kind ?? input.kind;
    if (!isArtifactKind(kind)) {
      throw new Refusal(
        "bad_kind",
        "artifact kind is required and must be valid",
      );
    }
    if (
      existing !== undefined &&
      input.kind !== undefined &&
      input.kind !== existing.kind
    ) {
      throw new Refusal(
        "kind_immutable",
        `cannot change artifact kind from ${existing.kind} to ${input.kind}; create a new artifact instead`,
      );
    }

    const requestedTitle = (input.title?.trim() ?? "") || null;
    const title = requestedTitle ?? existing?.title ?? "";
    if (title === "") {
      throw new Refusal("bad_title", "an artifact needs a non-empty title");
    }

    const latest = existing?.versions[0];
    const base = restore ?? latest;
    const {
      filename,
      contentType,
      size,
      sha256,
      changed,
      capabilities,
      manifest,
    } = await packageOf(
      input,
      kind,
      title,
      base && {
        ...base,
        read: async (file): Promise<Buffer> => {
          const { bytes } = await this.#checkedPart(
            base.artifactId,
            base.version,
            file,
          );
          return bytes;
        },
      },
    );
    const summary = (input.summary ?? "").trim();

    if (existing !== undefined) {
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== existing.currentVersion
      ) {
        throw new Refusal(
          "version_conflict",
          `artifact ${existing.id} is at v${existing.currentVersion}, expected v${input.expectedVersion}`,
          {
            artifactId: existing.id,
            currentVersion: existing.currentVersion,
            expectedVersion: input.expectedVersion,
          },
        );
      }
      if (
        input.expectedSha256 !== undefined &&
        input.expectedSha256 !== existing.sha256
      ) {
        throw new Refusal(
          "version_conflict",
          `artifact ${existing.id} content changed since expected digest`,
          {
            artifactId: existing.id,
            currentVersion: existing.currentVersion,
          },
        );
      }
      if (
        existing.sha256 === sha256 &&
        existing.filename === filename &&
        existing.title === title &&
        existing.contentType === contentType &&
        latest !== undefined &&
        JSON.stringify(latest.files ?? []) === JSON.stringify(manifest) &&
        JSON.stringify(latest.capabilities ?? []) ===
          JSON.stringify(capabilities)
      ) {
        return { artifact: existing, version: latest, unchanged: true };
      }
    }

    const id =
      existing?.id ?? `art_${newId().replaceAll("-", "").slice(0, 20)}`;
    const nextVersion =
      existing === undefined ? 1 : existing.currentVersion + 1;
    const stagingDir = join(this.#dir, ".staging");
    const partPath = join(stagingDir, `${id}-v${nextVersion}-${newId()}.part`);
    const targetDir = this.versionDir(id, nextVersion);
    // Assemble an entirely fresh tree. Opening an existing path for writing would also
    // change every historical version that shares its inode.
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await mkdir(partPath, { mode: 0o700 });
    try {
      const root = this.artifactDir(id);
      await mkdir(root, { recursive: true, mode: 0o700 });
      if (!(await lstat(root)).isDirectory()) {
        throw new Refusal("bad_path", "invalid artifact directory");
      }
      for (const file of [{ path: filename, size, sha256 }, ...manifest]) {
        const target = join(partPath, file.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const content = changed.get(file.path);
        if (content !== undefined) {
          await writeFile(target, content, { flag: "wx", mode: 0o600 });
        } else if (base) {
          await this.#carry(base, file, target);
        } else {
          throw new Refusal("bad_args", "missing artifact content");
        }
      }
      await rename(partPath, targetDir);
    } catch (error) {
      await rm(partPath, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }

    const now = this.#now();
    try {
      this.#store.transaction(() => {
        if (existing === undefined) {
          this.#store.run(
            `INSERT INTO artifact (
              id, title, kind, current_version,
              project_id, task_id, conversation_id, origin_message_id,
              created_by_kind, created_by_agent, source_machine_id,
              pinned, kv_bytes, archived_at, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?)`,
            id,
            title,
            kind,
            input.projectId ?? null,
            input.taskId ?? null,
            input.conversationId ?? null,
            input.messageId ?? null,
            input.actor.kind,
            input.actor.agentId,
            input.sourceMachineId ?? null,
            now,
            now,
          );
        } else {
          // Re-check optimistic lock inside SQLite transaction to serialize concurrent writes.
          const row = this.#store.readOne(
            rowOf({ current_version: sqlNumber }),
            "SELECT current_version FROM artifact WHERE id = ? AND deleted_at IS NULL",
            id,
          );
          if (row === undefined) {
            throw new Refusal("not_found", `no such artifact: ${id}`);
          }
          if (row.current_version !== existing.currentVersion) {
            throw new Refusal(
              "version_conflict",
              `artifact ${id} advanced to v${row.current_version} during write`,
              { artifactId: id, currentVersion: row.current_version },
            );
          }
          // A rename can commit while the bytes are staged without changing current_version.
          // Only an explicit title change may replace the title in the committed row.
          this.#store.run(
            `UPDATE artifact
             SET title = COALESCE(?, title), current_version = ?, updated_at = ?, archived_at = NULL
             WHERE id = ?`,
            requestedTitle,
            nextVersion,
            now,
            id,
          );
        }
        this.#store.run(
          `INSERT INTO artifact_version (
            artifact_id, version, filename, content_type, size, sha256, summary,
            created_by_kind, created_by_agent, conversation_id, message_id, run_id,
            source_path, source_commit, created_at, files, capabilities
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          nextVersion,
          filename,
          contentType,
          size,
          sha256,
          summary,
          input.actor.kind,
          input.actor.agentId,
          input.conversationId ?? existing?.conversationId ?? null,
          input.messageId ?? null,
          input.runId ?? null,
          input.sourcePath ?? null,
          input.sourceCommit ?? null,
          now,
          JSON.stringify(manifest),
          JSON.stringify(capabilities),
        );
      });
    } catch (error) {
      if (existing === undefined) {
        await rm(join(this.#dir, id), { recursive: true, force: true }).catch(
          () => undefined,
        );
      } else {
        await rm(targetDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      if (isForeignKeyError(error)) {
        throw new Refusal(
          "not_found",
          "referenced project, task, or conversation does not exist",
        );
      }
      throw error;
    }

    const detail = this.get(id)!;
    const version = detail.versions[0]!;
    try {
      await this.#writeMetaSnapshot(detail);
    } catch {
      // Best-effort sidecar snapshot; SQLite + version file remain authoritative.
    }
    this.#emit({
      artifactId: id,
      kind: existing === undefined ? "created" : "updated",
    });
    return { artifact: detail, version, unchanged: false };
  }

  async #carry(
    base: ArtifactVersionView,
    file: Pick<ArtifactFile, "path" | "size" | "sha256">,
    target: string,
  ): Promise<void> {
    const dir = this.versionDir(base.artifactId, base.version);
    let parent = dir;
    for (const part of ["", ...file.path.split("/").slice(0, -1)]) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) {
        throw new Refusal("bad_path", "invalid package folder");
      }
    }
    const source = join(dir, file.path);
    const before = await lstat(source);
    if (!before.isFile() || before.size !== file.size) {
      throw new Refusal("unreadable", "invalid package file");
    }
    try {
      await link(source, target);
    } catch (error) {
      // Some filesystems disallow hard links, or limit how many may share one inode.
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw error;
      }
      const { bytes } = await this.#checkedPart(
        base.artifactId,
        base.version,
        file,
      );
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      return;
    }
    const after = await lstat(target);
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size
    ) {
      throw new Refusal("unreadable", "package file changed while linking");
    }
  }

  async #checkedPart(
    id: string,
    version: number,
    file: Pick<ArtifactFile, "path" | "size" | "sha256">,
  ): Promise<{ bytes: Buffer; stat: WorkspaceArtifactFileStat }> {
    try {
      const result = await readWorkspaceArtifactLocal(
        this.#dir,
        `${id}/v${version}/${file.path}`,
        file.size,
      );
      const { bytes } = result;
      if (bytes.length !== file.size || digest(bytes) !== file.sha256) {
        throw new Refusal("unreadable", "package file changed");
      }
      return result;
    } catch (error) {
      if (error instanceof Refusal) {
        throw error;
      }
      throw new Refusal("unreadable", "could not read artifact file");
    }
  }

  version(
    id: string,
    version: number,
    kind?: ArtifactKind,
  ): ArtifactVersionView {
    const row = this.#store.get(
      `SELECT v.*, a.kind FROM artifact_version v JOIN artifact a ON v.artifact_id = a.id
       WHERE v.artifact_id = ? AND v.version = ? AND a.deleted_at IS NULL`,
      this.#validateId(id),
      version,
    );
    if (!row || (kind !== undefined && row.kind !== kind)) {
      throw new Refusal("not_found", "no such artifact version");
    }
    return versionViewOf(row);
  }

  #part(view: ArtifactVersionView, path: string): ArtifactFile {
    if (path === view.filename) {
      return {
        path,
        contentType: view.contentType,
        size: view.size,
        sha256: view.sha256,
      };
    }
    const file = view.files?.find((item) => item.path === path);
    if (!file) {
      throw new Refusal("not_found", "no such package file");
    }
    validatePartPath(path);
    return file;
  }

  async readPart(
    artifactId: string,
    version: number,
    path: string,
  ): Promise<{ bytes: Buffer; contentType: string }> {
    const file = this.#part(this.version(artifactId, version), path);
    const { bytes } = await this.#checkedPart(artifactId, version, file);
    return { bytes, contentType: file.contentType };
  }

  /** Verify the entire file once, then read ranges only while its descriptor still matches. */
  async readPartChunk(
    id: string,
    version: number,
    path: string,
    offset: number,
  ): Promise<ArtifactReadChunkResult> {
    const file = this.#part(this.version(id, version, "html"), path);
    const relative = `${id}/v${version}/${path}`;
    const key = `${file.sha256}:${relative}`;
    const expectedStat = this.#verifiedParts.get(key);
    const { size, contentType } = file;
    if (offset > size) {
      throw new Refusal("bad_args", "Invalid resource offset");
    }
    const nextOffset = Math.min(size, offset + ARTIFACT_CHUNK_BYTES);
    const meta = {
      name: path,
      contentType,
      size,
      offset,
      nextOffset,
      done: nextOffset >= size,
    };
    if (expectedStat) {
      try {
        const chunk = await pullWorkspaceArtifactChunk(
          {
            root: this.#dir,
            path: relative,
            offset,
            limit: ARTIFACT_CHUNK_BYTES,
            expectedStat,
          },
          size,
        );
        if (chunk.nextOffset !== nextOffset) {
          throw new Refusal("unreadable", "incomplete package file");
        }
        return { ...meta, data: chunk.dataBase64 };
      } catch (error) {
        // A new version may have linked the same inode, changing ctime but not the content.
        if (
          !(error instanceof WorkspaceArtifactError) ||
          error.code !== "file_changed"
        ) {
          throw new Refusal("unreadable", "could not read artifact file");
        }
      }
    }
    const { bytes, stat } = await this.#checkedPart(id, version, file);
    if (size > ARTIFACT_CHUNK_BYTES) {
      this.#verifiedParts.set(key, stat);
      if (this.#verifiedParts.size > 256) {
        const oldest = this.#verifiedParts.keys().next().value;
        if (oldest !== undefined) {
          this.#verifiedParts.delete(oldest);
        }
      }
    }
    return { ...meta, data: bytes.toString("base64", offset, nextOffset) };
  }

  async readSource(
    artifactId: string,
    version: number,
    path: string,
  ): Promise<ArtifactReadTextResult> {
    const file = this.#part(this.version(artifactId, version), path);
    const { bytes } = await this.#checkedPart(artifactId, version, file);
    const binary = bytes.includes(0) || !isUtf8(bytes);
    const truncated = !binary && file.size > MAX_TEXT_ARTIFACT_BYTES;
    return {
      artifactId,
      version,
      filename: path,
      contentType: file.contentType,
      size: file.size,
      sha256: file.sha256,
      binary,
      truncated,
      text: binary
        ? ""
        : (truncated
            ? trimIncompleteUtf8(bytes.subarray(0, MAX_TEXT_ARTIFACT_BYTES))
            : bytes
          ).toString("utf8"),
    };
  }

  assetOwner(assetId: string): string | undefined {
    return this.#store.readValue(
      sqlText,
      "SELECT b.artifact_id FROM artifact_asset b JOIN artifact a ON b.artifact_id = a.id WHERE b.id = ? AND a.deleted_at IS NULL",
      assetId,
    );
  }

  async blob(
    artifactId: string,
    assetId: string,
    headOnly = false,
  ): Promise<{
    bytes: Buffer<ArrayBuffer>;
    size: number;
    name: string;
    contentType: string;
  }> {
    const id = this.#validateId(artifactId);
    return this.#withLock(`write:${id}`, async () => {
      if (this.assetOwner(assetId) !== id) {
        throw new Refusal("not_found", "no such asset");
      }
      const { asset, bytes } = await readAssetBytes(
        this.#store,
        this.artifactDir(id),
        id,
        assetId,
        0,
        headOnly ? 0 : MAX_BINARY_ARTIFACT_BYTES,
      );
      return {
        bytes,
        size: asset.size,
        name: asset.filename,
        contentType: asset.contentType,
      };
    });
  }

  #checkVersion(id: string, expectedVersion?: number): void {
    const currentVersion = this.#store.readValue(
      sqlNumber,
      "SELECT current_version FROM artifact WHERE id = ? AND deleted_at IS NULL",
      id,
    );
    if (currentVersion === undefined) {
      throw new Refusal("not_found", "no such artifact");
    }
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new Refusal("version_conflict", "the artifact has changed", {
        artifactId: id,
        currentVersion,
        expectedVersion,
      });
    }
  }

  async asset(
    artifactId: string,
    request: ArtifactAssetRequest,
    expectedVersion?: number,
  ): Promise<ArtifactAssetResult> {
    const id = this.#validateId(artifactId);
    return this.#withLock(`write:${id}`, async () => {
      this.#checkVersion(id, expectedVersion);
      if (!request || typeof request !== "object") {
        throw new Refusal("bad_args", "invalid asset request");
      }
      try {
        return await handleAsset(
          this.#store,
          id,
          this.artifactDir(id),
          request,
          this.#now(),
        );
      } catch (error) {
        if (error instanceof Refusal) {
          throw error;
        }
        throw new Refusal("asset_io", "could not access asset storage");
      }
    });
  }

  async readFile(
    artifactId: string,
    version?: number,
  ): Promise<
    | { kind: ArtifactKind; version: ArtifactVersionView; path: string }
    | undefined
  > {
    const id = this.#validateId(artifactId);
    const detail = this.get(id);
    if (detail === undefined) {
      return undefined;
    }
    const targetVer = version ?? detail.currentVersion;
    const ver = detail.versions.find((entry) => entry.version === targetVer);
    if (ver === undefined) {
      return undefined;
    }
    const path = this.filePathOf(id, ver.version, ver.filename);
    try {
      await stat(path);
    } catch (error) {
      if (noneThere(error)) {
        return undefined;
      }
      throw whyNotRead(error);
    }
    return { kind: detail.kind, version: ver, path };
  }

  async readBytes(
    artifactId: string,
    version?: number,
  ): Promise<{ version: ArtifactVersionView; bytes: Buffer }> {
    const found = await this.readFile(artifactId, version);
    if (found === undefined) {
      throw new Refusal("not_found", `no such artifact version: ${artifactId}`);
    }
    try {
      const bytes = await readFile(found.path);
      return { version: found.version, bytes };
    } catch (error) {
      throw whyNotRead(error);
    }
  }

  async readText(
    artifactId: string,
    version?: number,
  ): Promise<ArtifactReadTextResult> {
    const found = await this.readFile(artifactId, version);
    if (found === undefined) {
      throw new Refusal("not_found", `no such artifact version: ${artifactId}`);
    }
    const ver = found.version;
    const maxProbe = MAX_TEXT_ARTIFACT_BYTES + 1;
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(found.path, "r");
    } catch (error) {
      throw whyNotRead(error);
    }
    let slice: Buffer;
    let totalSize: number;
    let isBinary = false;
    try {
      const info = await handle.stat();
      totalSize = info.size;
      const firstLen = Math.min(TEXT_NUL_PROBE_BYTES, totalSize);
      const firstBuf = Buffer.alloc(firstLen);
      let firstRead = 0;
      while (firstRead < firstLen) {
        const { bytesRead } = await handle.read(
          firstBuf,
          firstRead,
          firstLen - firstRead,
          firstRead,
        );
        if (bytesRead <= 0) {
          break;
        }
        firstRead += bytesRead;
      }
      const head = firstBuf.subarray(0, firstRead);
      if (head.includes(0)) {
        isBinary = true;
        slice = Buffer.alloc(0);
      } else {
        const targetLen = Math.min(maxProbe, totalSize);
        if (targetLen <= firstRead) {
          slice = head;
        } else {
          const full = Buffer.alloc(targetLen);
          head.copy(full, 0);
          let readTotal = firstRead;
          while (readTotal < targetLen) {
            const { bytesRead } = await handle.read(
              full,
              readTotal,
              targetLen - readTotal,
              readTotal,
            );
            if (bytesRead <= 0) {
              break;
            }
            readTotal += bytesRead;
          }
          slice = full.subarray(0, readTotal);
          if (slice.subarray(firstRead).includes(0)) {
            isBinary = true;
          }
        }
      }
    } catch (error) {
      throw whyNotRead(error);
    } finally {
      await handle.close();
    }

    if (isBinary) {
      return {
        artifactId: ver.artifactId,
        version: ver.version,
        filename: ver.filename,
        contentType: ver.contentType,
        size: ver.size,
        sha256: ver.sha256,
        text: "",
        binary: true,
        truncated: false,
      };
    }
    const truncated =
      slice.byteLength > MAX_TEXT_ARTIFACT_BYTES ||
      totalSize > MAX_TEXT_ARTIFACT_BYTES;
    const textBytes = truncated
      ? trimIncompleteUtf8(slice.subarray(0, MAX_TEXT_ARTIFACT_BYTES))
      : slice;
    return {
      artifactId: ver.artifactId,
      version: ver.version,
      filename: ver.filename,
      contentType: ver.contentType,
      size: ver.size,
      sha256: ver.sha256,
      text: textBytes.toString("utf8"),
      binary: false,
      truncated,
    };
  }

  async readChunk(
    artifactId: string,
    version?: number,
    offset = 0,
  ): Promise<ArtifactReadChunkResult> {
    const found = await this.readFile(artifactId, version);
    if (found === undefined) {
      throw new Refusal("not_found", `no such artifact version: ${artifactId}`);
    }
    const safeOffset = Math.max(0, Math.floor(offset));
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(found.path, "r");
    } catch (error) {
      throw whyNotRead(error);
    }
    try {
      const info = await handle.stat();
      const total = info.size;
      const toRead = Math.max(
        0,
        Math.min(ARTIFACT_CHUNK_BYTES, total - safeOffset),
      );
      const buf = Buffer.alloc(toRead);
      let readTotal = 0;
      while (readTotal < toRead) {
        const { bytesRead } = await handle.read(
          buf,
          readTotal,
          toRead - readTotal,
          safeOffset + readTotal,
        );
        if (bytesRead <= 0) {
          break;
        }
        readTotal += bytesRead;
      }
      const nextOffset = safeOffset + readTotal;
      return {
        data: buf.subarray(0, readTotal).toString("base64"),
        offset: safeOffset,
        nextOffset,
        size: total,
        contentType: found.version.contentType,
        name: found.version.filename,
        done: nextOffset >= total,
      };
    } catch (error) {
      throw whyNotRead(error);
    } finally {
      await handle.close();
    }
  }

  async diff(
    artifactId: string,
    fromVersion: number,
    toVersion: number,
  ): Promise<ArtifactDiffResult> {
    const [older, newer] = await Promise.all([
      this.readText(artifactId, fromVersion),
      this.readText(artifactId, toVersion),
    ]);
    const diff = buildArtifactDiffView({
      fromName: older.filename,
      toName: newer.filename,
      fromText: older.text,
      toText: newer.text,
      binary: older.binary || newer.binary,
    });
    return {
      artifactId: newer.artifactId,
      fromVersion: older.version,
      toVersion: newer.version,
      diff,
    };
  }

  updateMeta(
    artifactId: string,
    patch: {
      title?: string | undefined;
      pinned?: boolean | undefined;
      archived?: boolean | undefined;
    },
  ): ArtifactDetail {
    const existing = this.get(artifactId);
    if (existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${artifactId}`);
    }
    const title =
      patch.title !== undefined ? patch.title.trim() : existing.title;
    if (title === "") {
      throw new Refusal("bad_title", "an artifact needs a non-empty title");
    }
    const pinned =
      patch.pinned !== undefined
        ? patch.pinned
          ? 1
          : 0
        : existing.pinned
          ? 1
          : 0;
    const now = this.#now();
    const archivedAt =
      patch.archived === undefined
        ? existing.archivedAt
        : patch.archived
          ? (existing.archivedAt ?? now)
          : null;
    this.#store.run(
      `UPDATE artifact SET title = ?, pinned = ?, archived_at = ?, updated_at = ? WHERE id = ?`,
      title,
      pinned,
      archivedAt,
      now,
      existing.id,
    );
    const updated = this.get(existing.id)!;
    void this.#withLock(`write:${existing.id}`, async () => {
      const latest = this.get(existing.id);
      if (latest !== undefined) {
        await this.#writeMetaSnapshot(latest);
      }
    }).catch(() => undefined);
    this.#emit({ artifactId: existing.id, kind: "updated" });
    return updated;
  }

  async restoreVersion(
    artifactId: string,
    version: number,
    actor: ArtifactActor,
    summary?: string,
  ): Promise<{
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
    unchanged: boolean;
  }> {
    const existing = this.get(artifactId);
    if (existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${artifactId}`);
    }
    const source = existing.versions.find((row) => row.version === version);
    if (!source) {
      throw new Refusal("not_found", "no such artifact version");
    }
    return this.#withLock(`write:${existing.id}`, () =>
      this.#writeUnlocked(
        {
          artifactId: existing.id,
          expectedVersion: existing.currentVersion,
          filename: source.filename,
          contentType: source.contentType,
          summary: (summary?.trim() ?? "") || `Restored from v${version}`,
          actor,
          conversationId: existing.conversationId,
          taskId: existing.taskId,
          projectId: existing.projectId,
        },
        source,
      ),
    );
  }

  softDelete(artifactId: string): boolean {
    const existing = this.get(artifactId);
    if (existing === undefined) {
      return false;
    }
    const now = this.#now();
    this.#store.run(
      "UPDATE artifact SET deleted_at = ?, updated_at = ? WHERE id = ?",
      now,
      now,
      existing.id,
    );
    this.#emit({ artifactId: existing.id, kind: "deleted" });
    return true;
  }

  restore(artifactId: string): ArtifactDetail {
    const existing = this.get(artifactId, { includeDeleted: true });
    if (existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${artifactId}`);
    }
    const now = this.#now();
    this.#store.run(
      "UPDATE artifact SET deleted_at = NULL, updated_at = ? WHERE id = ?",
      now,
      existing.id,
    );
    const restored = this.get(existing.id)!;
    this.#emit({ artifactId: existing.id, kind: "restored" });
    return restored;
  }

  /* ---------------------------------------------------------------- per-artifact KV (V2) */

  async #readKvMap(
    artifactId: string,
    expectedVersion?: number,
  ): Promise<Record<string, unknown>> {
    const id = this.#validateId(artifactId);
    this.#checkVersion(id, expectedVersion);
    try {
      const raw = await readFile(this.#statePath(id), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Refusal("unreadable", "artifact state file is malformed");
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (noneThere(error)) {
        return {};
      }
      if (error instanceof Refusal) {
        throw error;
      }
      throw new Refusal("unreadable", "artifact state file could not be read");
    }
  }

  async #writeKvMap(
    artifactId: string,
    entries: Record<string, unknown>,
  ): Promise<number> {
    const json = JSON.stringify(entries);
    const bytes = Buffer.byteLength(json, "utf8");
    if (bytes > MAX_ARTIFACT_KV_BYTES) {
      throw new Refusal(
        "kv_quota_exceeded",
        `artifact state exceeds ${fileSize(MAX_ARTIFACT_KV_BYTES)} limit`,
        { bytes, limit: MAX_ARTIFACT_KV_BYTES },
      );
    }
    const dir = join(this.#dir, this.#validateId(artifactId));
    await mkdir(dir, { recursive: true });
    const target = this.#statePath(artifactId);
    const tmp = `${target}.${newId()}.tmp`;
    let renamed = false;
    try {
      await writeFile(tmp, json, "utf8");
      await rename(tmp, target);
      renamed = true;
    } finally {
      if (!renamed) {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    }
    this.#store.run(
      "UPDATE artifact SET kv_bytes = ? WHERE id = ?",
      bytes,
      artifactId,
    );
    this.#emit({ artifactId, kind: "kv" });
    return bytes;
  }

  #checkKvKey(key: string): string {
    if (key.length === 0 || key.length > MAX_ARTIFACT_KV_KEY_LENGTH) {
      throw new Refusal(
        "bad_kv_key",
        `KV key length must be between 1 and ${MAX_ARTIFACT_KV_KEY_LENGTH}`,
      );
    }
    return key;
  }

  async kvList(artifactId: string): Promise<ArtifactKvListResult> {
    const entries = await this.#readKvMap(artifactId);
    const kvBytes = Buffer.byteLength(JSON.stringify(entries), "utf8");
    return { entries, kvBytes };
  }

  async kvGet(artifactId: string, key: string): Promise<ArtifactKvGetResult> {
    const checked = this.#checkKvKey(key);
    const entries = await this.#readKvMap(artifactId);
    if (!Object.hasOwn(entries, checked)) {
      return { found: false };
    }
    return { found: true, value: entries[checked] };
  }

  async kvSet(
    artifactId: string,
    key: string,
    value: unknown,
    expectedVersion?: number,
  ): Promise<ArtifactKvSetResult> {
    const id = this.#validateId(artifactId);
    const checked = this.#checkKvKey(key);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Refusal("bad_kv_value", "KV value must be JSON-serializable");
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_ARTIFACT_KV_VALUE_BYTES) {
      throw new Refusal(
        "kv_value_too_large",
        `KV value exceeds ${fileSize(MAX_ARTIFACT_KV_VALUE_BYTES)}`,
      );
    }
    return this.#withLock(`write:${id}`, async () => {
      const entries = await this.#readKvMap(id, expectedVersion);
      entries[checked] = JSON.parse(serialized) as unknown;
      const kvBytes = await this.#writeKvMap(id, entries);
      return { kvBytes };
    });
  }

  async kvDelete(
    artifactId: string,
    key: string,
    expectedVersion?: number,
  ): Promise<ArtifactKvSetResult> {
    const id = this.#validateId(artifactId);
    const checked = this.#checkKvKey(key);
    return this.#withLock(`write:${id}`, async () => {
      const entries = await this.#readKvMap(id, expectedVersion);
      if (Object.hasOwn(entries, checked)) {
        delete entries[checked];
      }
      const kvBytes = await this.#writeKvMap(id, entries);
      return { kvBytes };
    });
  }

  async kvClear(
    artifactId: string,
    expectedVersion?: number,
  ): Promise<ArtifactKvSetResult> {
    const id = this.#validateId(artifactId);
    return this.#withLock(`write:${id}`, async () => {
      this.#checkVersion(id, expectedVersion);
      const kvBytes = await this.#writeKvMap(id, {});
      return { kvBytes };
    });
  }

  async #writeMetaSnapshot(detail: ArtifactDetail): Promise<void> {
    const dir = join(this.#dir, detail.id);
    await mkdir(dir, { recursive: true });
    const tmp = `${this.#metaPath(detail.id)}.${newId()}.tmp`;
    let renamed = false;
    try {
      await writeFile(tmp, `${JSON.stringify(detail, null, 2)}\n`, "utf8");
      await rename(tmp, this.#metaPath(detail.id));
      renamed = true;
    } finally {
      if (!renamed) {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    }
  }

  /** Remove stale staging files and soft-deleted artifacts past retention. */
  async sweep(
    options: { stagingTtlMs?: number; deletedTtlMs?: number } = {},
  ): Promise<number> {
    const now = this.#now();
    const stagingCut = now - (options.stagingTtlMs ?? STAGING_TTL_MS);
    const deletedCut = now - (options.deletedTtlMs ?? DELETED_TTL_MS);
    let cleaned = 0;

    const expired = this.#store.readAll(
      rowOf({ id: sqlText }),
      "SELECT id FROM artifact WHERE deleted_at IS NOT NULL AND deleted_at < ?",
      deletedCut,
    );
    for (const row of expired) {
      await this.#withLock(`write:${row.id}`, async () => {
        const { changes } = this.#store.run(
          "DELETE FROM artifact WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at < ?",
          row.id,
          deletedCut,
        );
        if (changes > 0) {
          await rm(join(this.#dir, row.id), { recursive: true, force: true });
          cleaned += 1;
        }
      });
    }

    let staged: string[] = [];
    try {
      staged = await readdir(join(this.#dir, ".staging"));
    } catch {
      staged = [];
    }
    for (const name of staged) {
      const full = join(this.#dir, ".staging", name);
      try {
        const info = await stat(full);
        if (info.mtimeMs < stagingCut) {
          await rm(full, { recursive: true, force: true });
        }
      } catch {
        // Already gone.
      }
    }
    return cleaned;
  }
}
