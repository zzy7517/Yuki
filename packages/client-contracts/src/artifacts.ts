/**
 * Persistent Artifact system contract: views, wire args/results, lightweight message refs,
 * and shared pure text-diff builder (`WorkspaceDiffView`) reused by both host and client.
 */
import { structuredPatch } from "diff";
import type {
  WorkspaceDiffHunk,
  WorkspaceDiffLine,
  WorkspaceDiffView,
  WorkspaceTarget,
} from "./task-workspace";

export const ARTIFACT_KINDS = [
  "markdown",
  "html",
  "mermaid",
  "svg",
  "image",
  "file",
] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Maximum bytes for UTF-8 text artifacts (`markdown`, `html`, `mermaid`, `svg`, text `file`). */
export const MAX_TEXT_ARTIFACT_BYTES = 2 * 1024 * 1024;
/** Maximum bytes for binary/image artifacts (aligned with `MAX_ATTACHMENT_BYTES`). */
export const MAX_BINARY_ARTIFACT_BYTES = 20 * 1024 * 1024;
/** Per-artifact KV storage budget (`state.json`). */
export const MAX_ARTIFACT_KV_BYTES = 256 * 1024;
export const MAX_ARTIFACT_KV_KEY_LENGTH = 128;
export const MAX_ARTIFACT_KV_VALUE_BYTES = 64 * 1024;
/** Wire chunk size for Relay/chunked artifact reads (aligned with `readAttachmentOverWire`). */
export const ARTIFACT_CHUNK_BYTES = 384 * 1024;

export const ARTIFACT_TEMPLATES = [
  "docs",
  "slides",
  "motion",
  "design",
  "sheets",
  "data",
  "whiteboard",
  "3d",
] as const;
export type ArtifactTemplate = (typeof ARTIFACT_TEMPLATES)[number];
export const ARTIFACT_CAPABILITIES = [
  "db",
  "user",
  "artifact",
  "self",
  "assets",
  "comments",
] as const;
export type ArtifactCapability = (typeof ARTIFACT_CAPABILITIES)[number];

export interface ArtifactFile {
  path: string;
  contentType: string;
  size: number;
  sha256: string;
}
export interface ArtifactFileChange {
  path: string;
  content?: string;
  contentBase64?: string;
  delete?: boolean;
}
export interface ArtifactEdit {
  path?: string;
  old_str: string;
  new_str: string;
  replace_all?: boolean;
}
export interface ArtifactAsset {
  id: string;
  artifactId: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  createdAt: number;
}
export type ArtifactAssetRequest =
  | { action: "list" }
  | {
      action: "put";
      filename: string;
      contentType: string;
      contentBase64: string;
    }
  | { action: "read"; id: string; offset?: number }
  | { action: "delete"; id: string };
export interface ArtifactAssetResult {
  assets?: ArtifactAsset[];
  asset?: ArtifactAsset;
  chunk?: ArtifactReadChunkResult;
  deleted?: boolean;
}

export type ArtifactAnchor = {
  selector: string;
  tag: string;
  excerpt: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
};
/** Coordinates are fractions of the element box. Only retain fields safe to quote in a review. */
export function parseArtifactAnchor(raw: unknown): ArtifactAnchor | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const { selector, tag, excerpt, x, y, width, height } = raw as Record<
    string,
    unknown
  >;
  const unit = (v: unknown): v is number =>
    typeof v === "number" && v >= 0 && v <= 1;
  if (
    typeof selector !== "string" ||
    !selector.trim() ||
    selector.length > 1024 ||
    /[<\x60]/u.test(selector) ||
    typeof tag !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/u.test(tag) ||
    typeof excerpt !== "string" ||
    excerpt.length > 512 ||
    /[\u0000-\u001f\u007f-\u009f\u200b\u2028-\u202e\u2066-\u2069\ufeff]/u.test(
      selector + excerpt,
    ) ||
    !unit(x) ||
    !unit(y)
  ) {
    return undefined;
  }
  const anchor = { selector, tag, excerpt, x, y };
  if (width === undefined && height === undefined) {
    return anchor;
  }
  if (!unit(width) || !unit(height) || width === 0 || height === 0) {
    return undefined;
  }
  return { ...anchor, width, height };
}

export interface ArtifactComment {
  id: string;
  artifactId: string;
  version: number;
  anchor: ArtifactAnchor;
  body: string;
  createdAt: number;
}
export interface ArtifactDocument {
  path: string;
  data: Record<string, unknown>;
  revision: number;
}
export interface ArtifactDbWrite {
  action: "set" | "update" | "delete";
  path: string;
  data?: Record<string, unknown>;
  merge?: boolean;
}
export interface ArtifactDbQuery {
  path: string;
  where?: { field: string; op: string; value: unknown }[];
  orderBy?: { field: string; direction?: "asc" | "desc" }[];
  limit?: number;
  offset?: number;
}
export type ArtifactDbRequest =
  | { action: "get"; path: string }
  | ({ action: "query" } & ArtifactDbQuery)
  | { action: "list"; limit?: number; offset?: number }
  | ArtifactDbWrite
  | { action: "batch"; writes: ArtifactDbWrite[]; expectedRevision?: number }
  | { action: "watch"; revision: number }
  | { action: "clear" | "stats" };
export interface ArtifactDbResult {
  revision: number;
  documents?: ArtifactDocument[];
  count?: number;
  bytes?: number;
}
export interface ArtifactPublish {
  content?: string;
  files?: ArtifactFileChange[];
  summary?: string;
}
export type ArtifactPageRequest =
  | { capability: "db"; request: ArtifactDbRequest }
  | { capability: "assets"; request: ArtifactAssetRequest }
  | { capability: "comments" }
  | { capability: "artifact"; request: ArtifactPublish };
export interface ArtifactStorage {
  kvBytes: number;
  dbBytes: number;
  assetBytes: number;
  versionBytes: number;
  documents: number;
}

export interface ArtifactActor {
  kind: "user" | "agent" | "system";
  agentId: string | null;
}

/** Lightweight artifact record published on `artifacts.list` and search views. */
export interface ArtifactSummary {
  id: string;
  title: string;
  kind: ArtifactKind;
  currentVersion: number;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  summary: string;
  projectId: string | null;
  taskId: string | null;
  conversationId: string | null;
  originMessageId: string | null;
  createdBy: ArtifactActor;
  sourceMachineId: string | null;
  pinned: boolean;
  kvBytes: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** One immutable version snapshot of an artifact. */
export interface ArtifactVersionView {
  /** Companion files only. The entry is described by filename/size/sha256. */
  files?: ArtifactFile[];
  capabilities?: ArtifactCapability[];
  artifactId: string;
  version: number;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  summary: string;
  createdBy: ArtifactActor;
  conversationId: string | null;
  messageId: string | null;
  runId: string | null;
  sourcePath: string | null;
  sourceCommit: string | null;
  createdAt: number;
}

/** Full artifact view with version history (newest first). */
export interface ArtifactDetail extends ArtifactSummary {
  versions: ArtifactVersionView[];
}

/** Compact artifact reference attached to `message.data.artifacts` (~200 B). */
export interface MessageArtifactRef {
  artifactId: string;
  title: string;
  kind: ArtifactKind;
  version: number;
  filename: string;
  size: number;
  summary: string;
}

/** Compact artifact citation attached to `message.data.artifactRefs` via `@artifact`. */
export interface MessageArtifactCitation {
  artifactId: string;
  title?: string | undefined;
  version?: number | undefined;
}

export interface ArtifactReadTextResult {
  artifactId: string;
  version: number;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  text: string;
  binary: boolean;
  truncated: boolean;
}

export interface ArtifactReadChunkResult {
  data: string;
  offset: number;
  nextOffset: number;
  size: number;
  contentType: string;
  name: string;
  done: boolean;
}

export interface ArtifactDiffResult {
  artifactId: string;
  fromVersion: number;
  toVersion: number;
  diff: WorkspaceDiffView;
}

export interface ArtifactKvGetResult {
  found: boolean;
  value?: unknown;
}

export interface ArtifactKvSetResult {
  kvBytes: number;
}

export interface ArtifactKvListResult {
  entries: Record<string, unknown>;
  kvBytes: number;
}

export interface ArtifactExportToWorkspaceResult {
  path: string;
  size: number;
}

export interface ArtifactArgs {
  createFromTemplate: {
    type: ArtifactTemplate;
    title?: string;
    projectId?: string;
  };
  readSource: { artifactId: string; version: number; path: string };
  resource: {
    artifactId: string;
    version: number;
    path: string;
    offset?: number;
    /** Resolve package imports for an external module script served as a blob URL. */
    module?: boolean;
  };
  runtime: { artifactId: string; version: number };
  page: { artifactId: string; version: number; call: ArtifactPageRequest };
  data: { artifactId: string; request: ArtifactDbRequest };
  storage: { artifactId: string };
  comments: {
    artifactId: string;
    version: number;
    add?: { anchor: ArtifactAnchor; body: string };
  };
  openBrowser: { artifactId: string; version?: number };
  lan: { artifactId: string; action: "status" | "start" | "stop" };
  list: {
    projectId?: string;
    taskId?: string;
    conversationId?: string;
    kind?: ArtifactKind;
    query?: string;
    includeArchived?: boolean;
    limit?: number;
  };
  get: { artifactId: string };
  readText: { artifactId: string; version?: number };
  readChunk: { artifactId: string; version?: number; offset?: number };
  versions: { artifactId: string };
  create: {
    artifactId?: string;
    expectedVersion?: number;
    title?: string;
    kind?: ArtifactKind;
    filename?: string;
    content?: string;
    contentBase64?: string;
    contentType?: string;
    summary?: string;
    projectId?: string;
    taskId?: string;
    conversationId?: string;
    originMessageId?: string;
  };
  createFromWidget: {
    conversationId: string;
    messageId: string;
    blockId: string;
    title?: string;
    fallbackCode?: string;
  };
  createFromMessage: {
    conversationId: string;
    messageId: string;
    title?: string;
    kind?: "markdown" | "mermaid";
    content?: string;
  };
  updateMeta: {
    artifactId: string;
    title?: string;
    pinned?: boolean;
    archived?: boolean;
  };
  restoreVersion: {
    artifactId: string;
    version: number;
    summary?: string;
  };
  delete: { artifactId: string };
  restore: { artifactId: string };
  exportToWorkspace: {
    artifactId: string;
    version?: number;
    target: WorkspaceTarget;
    path: string;
    overwrite?: boolean;
  };
  diff: {
    artifactId: string;
    fromVersion: number;
    toVersion: number;
  };
  kvGet: { artifactId: string; key: string };
  kvSet: {
    artifactId: string;
    key: string;
    value: unknown;
    expectedVersion?: number;
  };
  kvDelete: { artifactId: string; key: string; expectedVersion?: number };
  kvClear: { artifactId: string; expectedVersion?: number };
  kvList: { artifactId: string };
}

export interface ArtifactResults {
  createFromTemplate: ArtifactResults["create"];
  readSource: ArtifactReadTextResult;
  resource: ArtifactReadChunkResult;
  runtime: { script: string; capabilities: ArtifactCapability[] };
  page:
    | ArtifactDbResult
    | ArtifactAssetResult
    | { comments: ArtifactComment[] }
    | { version: number };
  data: ArtifactDbResult;
  storage: ArtifactStorage;
  comments: { comments: ArtifactComment[] };
  openBrowser: { url: string };
  lan: { url: string | null };
  list: { artifacts: ArtifactSummary[] };
  get: { artifact: ArtifactDetail };
  readText: ArtifactReadTextResult;
  readChunk: ArtifactReadChunkResult;
  versions: { versions: ArtifactVersionView[] };
  create: {
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
    unchanged?: boolean;
  };
  createFromWidget: {
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
  };
  createFromMessage: {
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
  };
  updateMeta: { artifact: ArtifactDetail };
  restoreVersion: {
    artifact: ArtifactDetail;
    version: ArtifactVersionView;
  };
  delete: { deleted: boolean };
  restore: { artifact: ArtifactDetail };
  exportToWorkspace: ArtifactExportToWorkspaceResult;
  diff: ArtifactDiffResult;
  kvGet: ArtifactKvGetResult;
  kvSet: ArtifactKvSetResult;
  kvDelete: ArtifactKvSetResult;
  kvClear: ArtifactKvSetResult;
  kvList: ArtifactKvListResult;
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
  return (
    typeof value === "string" &&
    (ARTIFACT_KINDS as readonly string[]).includes(value)
  );
}

export function defaultArtifactExtension(kind: ArtifactKind): string {
  switch (kind) {
    case "markdown":
      return ".md";
    case "html":
      return ".html";
    case "mermaid":
      return ".mmd";
    case "svg":
      return ".svg";
    case "image":
      return ".png";
    case "file":
      return ".txt";
  }
}

export function defaultArtifactContentType(
  kind: ArtifactKind,
  filename?: string,
): string {
  const lower = (filename ?? "").toLowerCase();
  if (lower.endsWith(".png")) {
    return "image/png";
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  if (lower.endsWith(".gif")) {
    return "image/gif";
  }
  if (lower.endsWith(".avif")) {
    return "image/avif";
  }
  if (lower.endsWith(".svg")) {
    return "image/svg+xml";
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return "text/markdown; charset=utf-8";
  }
  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".csv")) {
    return "text/csv; charset=utf-8";
  }
  if (lower.endsWith(".pdf")) {
    return "application/pdf";
  }
  switch (kind) {
    case "markdown":
      return "text/markdown; charset=utf-8";
    case "html":
      return "text/html; charset=utf-8";
    case "mermaid":
      return "text/vnd.mermaid; charset=utf-8";
    case "svg":
      return "image/svg+xml";
    case "image":
      return "image/png";
    case "file":
      return "application/octet-stream";
  }
}

/** Extract compact `MessageArtifactRef[]` from `message.data.artifacts`, skipping malformed entries. */
export function messageArtifactsOf(
  data: Record<string, unknown> | null | undefined,
): MessageArtifactRef[] {
  const raw = data?.artifacts;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: MessageArtifactRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.artifactId !== "string" ||
      typeof rec.title !== "string" ||
      !isArtifactKind(rec.kind) ||
      typeof rec.version !== "number"
    ) {
      continue;
    }
    out.push({
      artifactId: rec.artifactId,
      title: rec.title,
      kind: rec.kind,
      version: rec.version,
      filename: typeof rec.filename === "string" ? rec.filename : "",
      size: typeof rec.size === "number" ? rec.size : 0,
      summary: typeof rec.summary === "string" ? rec.summary : "",
    });
  }
  return out;
}

/** Extract `@artifact` citations from `message.data.artifactRefs`. */
export function messageArtifactCitationsOf(
  data: Record<string, unknown> | null | undefined,
): MessageArtifactCitation[] {
  const raw = data?.artifactRefs;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: MessageArtifactCitation[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.artifactId !== "string" || rec.artifactId.trim() === "") {
      continue;
    }
    out.push({
      artifactId: rec.artifactId.trim(),
      ...(typeof rec.title === "string" ? { title: rec.title } : {}),
      ...(typeof rec.version === "number" && Number.isInteger(rec.version)
        ? { version: rec.version }
        : {}),
    });
  }
  return out;
}

const MAX_DIFF_LINES = 8000;

/**
 * Build a `WorkspaceDiffView` comparing two artifact version texts using `structuredPatch`.
 * Shared between host (`artifacts.diff`) and client tests so `WorkspaceDiff` renders artifact
 * version comparisons with zero separate diff model.
 */
export function buildArtifactDiffView(input: {
  fromName: string;
  toName: string;
  fromText: string;
  toText: string;
  binary?: boolean;
}): WorkspaceDiffView {
  const from = input.fromName !== input.toName ? input.fromName : null;
  if (input.binary === true) {
    return {
      path: input.toName,
      from,
      change: "modified",
      plus: -1,
      minus: -1,
      binary: true,
      truncated: false,
      hunks: [],
    };
  }
  const patch = structuredPatch(
    input.fromName,
    input.toName,
    input.fromText,
    input.toText,
    undefined,
    undefined,
    { context: 3 },
  );
  let plus = 0;
  let minus = 0;
  let totalLines = 0;
  let truncated = false;
  const hunks: WorkspaceDiffHunk[] = [];
  for (const hunk of patch.hunks) {
    const lines: WorkspaceDiffLine[] = [];
    for (const raw of hunk.lines) {
      if (raw.startsWith("\\")) {
        continue;
      }
      if (totalLines >= MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      totalLines += 1;
      const prefix = raw[0];
      const text = raw.slice(1);
      if (prefix === "+") {
        plus += 1;
        lines.push({ kind: "add", text });
      } else if (prefix === "-") {
        minus += 1;
        lines.push({ kind: "del", text });
      } else {
        lines.push({ kind: "context", text });
      }
    }
    if (lines.length > 0) {
      hunks.push({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        heading: "",
        lines,
      });
    }
    if (truncated) {
      break;
    }
  }
  return {
    path: input.toName,
    from,
    change: "modified",
    plus,
    minus,
    binary: false,
    truncated,
    hunks,
  };
}
