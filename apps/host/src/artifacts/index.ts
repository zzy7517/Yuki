/*
 * Persistent Artifact storage: SQLite metadata index (`artifact` / `artifact_version`) paired with
 * immutable version snapshots on disk (`<dataDir>/artifacts/<id>/v<N>/<filename>`) and per-artifact
 * isolated KV persistence (`state.json`).
 */
import {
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
import { createHash } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileSize, storedName } from "../attachments";
import { newId, type Row, type Store } from "../store";
import { Refusal } from "../wire";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const STAGING_TTL_MS = 24 * 60 * 60 * 1_000;
const DELETED_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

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
  if (raw !== undefined && raw !== "") return storedName(raw);
  const ext = defaultArtifactExtension(kind);
  const base = storedName(title || "artifact");
  if (base.toLowerCase().endsWith(ext)) return base;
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
  bytes: Buffer;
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

export interface ArtifactListFilter {
  projectId?: string | undefined;
  taskId?: string | undefined;
  conversationId?: string | undefined;
  kind?: ArtifactKind | undefined;
  query?: string | undefined;
  includeArchived?: boolean | undefined;
  limit?: number | undefined;
}

export class Artifacts {
  readonly #store: Store;
  readonly #dir: string;
  readonly #now: () => number;
  readonly #listeners = new Set<(event: ArtifactChangeEvent) => void>();
  readonly #locks = new Map<string, Promise<void>>();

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
    return () => this.#listeners.delete(listener);
  }

  #emit(event: ArtifactChangeEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #validateId(id: string): string {
    if (!ID_RE.test(id)) {
      throw new Refusal(
        "bad_artifact_id",
        "artifact id must contain only letters, digits, dashes and underscores",
      );
    }
    return id;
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
    const rows = this.#store.all<Row>(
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
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const rows = this.#store.all<Row>(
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
    const row = this.#store.get<Row>(
      `${SUMMARY_SQL} WHERE a.id = ?${options?.includeDeleted === true ? "" : " AND a.deleted_at IS NULL"}`,
      id,
    );
    if (row === undefined) return undefined;
    return {
      ...summaryViewOf(row),
      versions: this.versions(id),
    };
  }

  versions(artifactId: string): ArtifactVersionView[] {
    const id = this.#validateId(artifactId);
    const rows = this.#store.all<Row>(
      `SELECT * FROM artifact_version WHERE artifact_id = ? ORDER BY version DESC`,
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
      return await this.#withLock(
        `write:${this.#validateId(requestedId)}`,
        () => this.#writeUnlocked(input),
      );
    }
    return await this.#writeUnlocked(input);
  }

  async #writeUnlocked(input: WriteArtifactInput): Promise<{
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

    const limit = isTextArtifactKind(kind)
      ? MAX_TEXT_ARTIFACT_BYTES
      : MAX_BINARY_ARTIFACT_BYTES;
    if (input.bytes.byteLength > limit) {
      throw new Refusal(
        "artifact_too_large",
        `artifact exceeds maximum size (${fileSize(limit)})`,
        { size: input.bytes.byteLength, limit },
      );
    }

    const title = (input.title?.trim() || existing?.title || "").trim();
    if (title === "") {
      throw new Refusal("bad_title", "an artifact needs a non-empty title");
    }

    const filename = deriveFilename(
      title,
      kind,
      input.filename ?? existing?.filename,
    );
    const contentType =
      input.contentType?.trim() || defaultArtifactContentType(kind, filename);
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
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
        existing.title === title
      ) {
        const latest = existing.versions[0]!;
        return { artifact: existing, version: latest, unchanged: true };
      }
    }

    const id = existing?.id ?? `art_${newId().replace(/-/g, "").slice(0, 20)}`;
    const nextVersion =
      existing === undefined ? 1 : existing.currentVersion + 1;
    const stagingDir = join(this.#dir, ".staging");
    const partPath = join(stagingDir, `${id}-v${nextVersion}-${newId()}.part`);
    const targetDir = this.versionDir(id, nextVersion);
    const targetPath = join(targetDir, filename);

    await mkdir(stagingDir, { recursive: true });
    await writeFile(partPath, input.bytes);
    await mkdir(targetDir, { recursive: true });
    await rename(partPath, targetPath);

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
          const row = this.#store.get<{ current_version: number }>(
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
          this.#store.run(
            `UPDATE artifact
             SET title = ?, current_version = ?, updated_at = ?, archived_at = NULL
             WHERE id = ?`,
            title,
            nextVersion,
            now,
            id,
          );
        }
        this.#store.run(
          `INSERT INTO artifact_version (
            artifact_id, version, filename, content_type, size, sha256, summary,
            created_by_kind, created_by_agent, conversation_id, message_id, run_id,
            source_path, source_commit, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          nextVersion,
          filename,
          contentType,
          input.bytes.byteLength,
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
        );
      });
    } catch (error) {
      await rm(targetDir, { recursive: true, force: true });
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

  async readFile(
    artifactId: string,
    version?: number,
  ): Promise<{ version: ArtifactVersionView; path: string } | undefined> {
    const id = this.#validateId(artifactId);
    const detail = this.get(id);
    if (detail === undefined) return undefined;
    const targetVer = version ?? detail.currentVersion;
    const ver = detail.versions.find((entry) => entry.version === targetVer);
    if (ver === undefined) return undefined;
    const path = this.filePathOf(id, ver.version, ver.filename);
    try {
      await stat(path);
    } catch (error) {
      if (noneThere(error)) return undefined;
      throw whyNotRead(error);
    }
    return { version: ver, path };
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
    const { version: ver, bytes } = await this.readBytes(artifactId, version);
    const binary = bytes.includes(0);
    if (binary) {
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
    const truncated = bytes.byteLength > MAX_TEXT_ARTIFACT_BYTES;
    const slice = truncated
      ? bytes.subarray(0, MAX_TEXT_ARTIFACT_BYTES)
      : bytes;
    return {
      artifactId: ver.artifactId,
      version: ver.version,
      filename: ver.filename,
      contentType: ver.contentType,
      size: ver.size,
      sha256: ver.sha256,
      text: slice.toString("utf8"),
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
        if (bytesRead <= 0) break;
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
    void this.#writeMetaSnapshot(updated).catch(() => undefined);
    this.#emit({ artifactId: existing.id, kind: "updated" });
    return updated;
  }

  async restoreVersion(
    artifactId: string,
    version: number,
    actor: ArtifactActor,
    summary?: string,
  ): Promise<{ artifact: ArtifactDetail; version: ArtifactVersionView }> {
    const existing = this.get(artifactId);
    if (existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${artifactId}`);
    }
    const source = await this.readBytes(artifactId, version);
    const result = await this.write({
      artifactId: existing.id,
      expectedVersion: existing.currentVersion,
      title: existing.title,
      filename: source.version.filename,
      contentType: source.version.contentType,
      bytes: source.bytes,
      summary: summary?.trim() || `Restored from v${version}`,
      actor,
      conversationId: existing.conversationId,
      taskId: existing.taskId,
      projectId: existing.projectId,
    });
    return { artifact: result.artifact, version: result.version };
  }

  softDelete(artifactId: string): boolean {
    const existing = this.get(artifactId);
    if (existing === undefined) return false;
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

  async #readKvMap(artifactId: string): Promise<Record<string, unknown>> {
    const existing = this.get(artifactId);
    if (existing === undefined) {
      throw new Refusal("not_found", `no such artifact: ${artifactId}`);
    }
    try {
      const raw = await readFile(this.#statePath(existing.id), "utf8");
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
      if (noneThere(error)) return {};
      if (error instanceof Refusal) throw error;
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
    await writeFile(tmp, json, "utf8");
    await rename(tmp, target);
    this.#store.run(
      "UPDATE artifact SET kv_bytes = ?, updated_at = ? WHERE id = ?",
      bytes,
      this.#now(),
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
    if (!Object.hasOwn(entries, checked)) return { found: false };
    return { found: true, value: entries[checked] };
  }

  async kvSet(
    artifactId: string,
    key: string,
    value: unknown,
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
    return await this.#withLock(`kv:${id}`, async () => {
      const entries = await this.#readKvMap(id);
      entries[checked] = JSON.parse(serialized) as unknown;
      const kvBytes = await this.#writeKvMap(id, entries);
      return { kvBytes };
    });
  }

  async kvDelete(
    artifactId: string,
    key: string,
  ): Promise<ArtifactKvSetResult> {
    const id = this.#validateId(artifactId);
    const checked = this.#checkKvKey(key);
    return await this.#withLock(`kv:${id}`, async () => {
      const entries = await this.#readKvMap(id);
      if (Object.hasOwn(entries, checked)) {
        delete entries[checked];
      }
      const kvBytes = await this.#writeKvMap(id, entries);
      return { kvBytes };
    });
  }

  async #writeMetaSnapshot(detail: ArtifactDetail): Promise<void> {
    const dir = join(this.#dir, detail.id);
    await mkdir(dir, { recursive: true });
    const tmp = `${this.#metaPath(detail.id)}.${newId()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(detail, null, 2)}\n`, "utf8");
    await rename(tmp, this.#metaPath(detail.id));
  }

  /** Remove stale staging files and soft-deleted artifacts past retention. */
  async sweep(
    options: { stagingTtlMs?: number; deletedTtlMs?: number } = {},
  ): Promise<number> {
    const now = this.#now();
    const stagingCut = now - (options.stagingTtlMs ?? STAGING_TTL_MS);
    const deletedCut = now - (options.deletedTtlMs ?? DELETED_TTL_MS);
    let cleaned = 0;

    const expired = this.#store.all<{ id: string }>(
      "SELECT id FROM artifact WHERE deleted_at IS NOT NULL AND deleted_at < ?",
      deletedCut,
    );
    for (const row of expired) {
      this.#store.run("DELETE FROM artifact WHERE id = ?", row.id);
      await rm(join(this.#dir, row.id), { recursive: true, force: true });
      cleaned += 1;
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
