/**
 * Single source of truth for safe workspace artifact I/O shared by `apps/host` (local) and
 * `yuki-server remote-daemon` (SSH daemon).
 *
 * Security invariants enforced identically on every machine:
 * - Relative path validation via `validWorkspacePath` (blocks `..`, `.git`, absolute paths, NUL).
 * - Segment-by-segment `lstat` symlink rejection + `O_NOFOLLOW` open flags.
 * - `stat({ bigint: true })` (`dev`, `ino`, `size`, `ctimeNs`) concurrent modification checks.
 * - Pre-decode Base64 byte bound before allocating buffers.
 * - Atomic non-overwriting creation via `link()` + `unlink()` (or `O_CREAT | O_EXCL | O_NOFOLLOW`
 *   fallback on filesystems without hardlinks) so `overwrite: false` has zero TOCTOU overwrite window.
 */
import { MAX_BINARY_ARTIFACT_BYTES } from "@yuki/client-contracts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { validWorkspacePath } from "./workspace-file";

export const DEFAULT_PULL_CHUNK_BYTES = 256 * 1024;
export const MAX_PULL_CHUNK_BYTES = 512 * 1024;

export type WorkspaceArtifactErrorCode =
  | "bad_path"
  | "not_found"
  | "too_large"
  | "file_changed"
  | "file_exists"
  | "file_io";

export class WorkspaceArtifactError extends Error {
  constructor(
    readonly code: WorkspaceArtifactErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceArtifactError";
  }
}

export interface WorkspaceArtifactFileStat {
  readonly dev: string;
  readonly ino: string;
  readonly size: number;
  readonly ctimeNs: string;
}

export interface PullWorkspaceArtifactChunkRequest {
  readonly root: string;
  readonly path: string;
  readonly offset: number;
  readonly limit?: number | undefined;
  readonly expectedStat?: WorkspaceArtifactFileStat | undefined;
}

export interface PullWorkspaceArtifactChunkReply {
  readonly dataBase64: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly size: number;
  readonly done: boolean;
  readonly stat: WorkspaceArtifactFileStat;
}

export interface WriteWorkspaceArtifactRequest {
  readonly root: string;
  readonly path: string;
  readonly dataBase64: string;
  readonly overwrite?: boolean | undefined;
}

export interface WriteWorkspaceArtifactReply {
  readonly path: string;
  readonly size: number;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function statSnapshot(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
}): WorkspaceArtifactFileStat {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    size: Number(info.size),
    ctimeNs: String(info.ctimeNs),
  };
}

export function sameArtifactStat(
  a: WorkspaceArtifactFileStat,
  b: WorkspaceArtifactFileStat,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs
  );
}

function assertValidRootAndPath(root: string, relPath: string): string {
  if (!isAbsolute(root) || root.includes("\0")) {
    throw new WorkspaceArtifactError("bad_path", "Invalid workspace root");
  }
  if (!validWorkspacePath(relPath)) {
    throw new WorkspaceArtifactError("bad_path", "Invalid workspace path");
  }
  return relPath;
}

async function resolveVerifiedRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch (error) {
    if (isMissing(error)) {
      throw new WorkspaceArtifactError(
        "not_found",
        "Workspace root does not exist",
      );
    }
    throw new WorkspaceArtifactError("file_io", "Workspace root is unreadable");
  }
}

function assertInsideRoot(realRoot: string, candidate: string): void {
  const rel = relative(realRoot, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new WorkspaceArtifactError("bad_path", "Path escapes workspace root");
  }
}

/** Reject any symlink segment along `relPath` under `root` and require a regular file. */
async function ensureNoSymlinkFile(
  root: string,
  relPath: string,
): Promise<string> {
  const realRoot = await resolveVerifiedRoot(root);
  const parts = relPath.split(/[\\/]/u);
  let cursor = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i]!);
    let entry;
    try {
      entry = await lstat(cursor);
    } catch (error) {
      if (isMissing(error)) {
        throw new WorkspaceArtifactError(
          "not_found",
          `File not found: ${relPath}`,
        );
      }
      throw new WorkspaceArtifactError(
        "file_io",
        `Could not inspect path: ${relPath}`,
      );
    }
    if (entry.isSymbolicLink()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        "Symbolic links are not allowed in workspace artifact paths",
      );
    }
    const isLast = i === parts.length - 1;
    if (isLast) {
      if (!entry.isFile()) {
        throw new WorkspaceArtifactError(
          "bad_path",
          `Path is not a regular file: ${relPath}`,
        );
      }
    } else if (!entry.isDirectory()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        `Parent segment is not a directory: ${relPath}`,
      );
    }
  }
  const realTarget = await realpath(cursor).catch(() => {
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not resolve path: ${relPath}`,
    );
  });
  assertInsideRoot(realRoot, realTarget);
  return realTarget;
}

/** Create missing parent directories segment-by-segment while refusing symlinks and races cleanly. */
async function ensureNoSymlinkParents(
  root: string,
  relPath: string,
): Promise<{ realRoot: string; full: string }> {
  const realRoot = await resolveVerifiedRoot(root);
  const parts = relPath.split(/[\\/]/u);
  let cursor = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = join(cursor, parts[i]!);
    let entry;
    try {
      entry = await lstat(cursor);
    } catch (error) {
      if (!isMissing(error)) {
        throw new WorkspaceArtifactError(
          "file_io",
          `Could not inspect directory: ${relPath}`,
        );
      }
      try {
        await mkdir(cursor);
        continue;
      } catch (mkdirError) {
        if (errnoCode(mkdirError) !== "EEXIST") {
          throw new WorkspaceArtifactError(
            "file_io",
            `Could not create directory for: ${relPath}`,
          );
        }
        entry = await lstat(cursor).catch(() => {
          throw new WorkspaceArtifactError(
            "file_io",
            `Could not inspect directory: ${relPath}`,
          );
        });
      }
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        "Parent path is not a regular directory",
      );
    }
  }
  const full = join(cursor, parts.at(-1)!);
  const normalizedParent = dirname(full);
  if (
    normalizedParent !== realRoot &&
    !normalizedParent.startsWith(realRoot + sep)
  ) {
    throw new WorkspaceArtifactError("bad_path", "Path escapes workspace root");
  }
  return { realRoot, full };
}

/** Fast-path direct local read without Base64 chunking round-trips. */
export async function readWorkspaceArtifactLocal(
  root: string,
  relPath: string,
  maxBytes = MAX_BINARY_ARTIFACT_BYTES,
): Promise<{ bytes: Buffer; stat: WorkspaceArtifactFileStat }> {
  assertValidRootAndPath(root, relPath);
  const target = await ensureNoSymlinkFile(root, relPath);
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(target, flags);
  } catch (error) {
    if (isMissing(error)) {
      throw new WorkspaceArtifactError(
        "not_found",
        `File not found: ${relPath}`,
      );
    }
    const code = errnoCode(error);
    if (code === "ELOOP") {
      throw new WorkspaceArtifactError(
        "bad_path",
        "Symbolic links are not allowed",
      );
    }
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not open file: ${relPath}`,
    );
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        `Path is not a regular file: ${relPath}`,
      );
    }
    if (info.size > BigInt(maxBytes)) {
      throw new WorkspaceArtifactError(
        "too_large",
        `File exceeds maximum artifact size (${maxBytes} bytes)`,
      );
    }
    const snap = statSnapshot(info);
    const total = snap.size;
    const buf = Buffer.alloc(total);
    let readTotal = 0;
    while (readTotal < total) {
      const { bytesRead } = await handle.read(
        buf,
        readTotal,
        total - readTotal,
        readTotal,
      );
      if (bytesRead <= 0) {
        break;
      }
      readTotal += bytesRead;
    }
    const after = statSnapshot(await handle.stat({ bigint: true }));
    if (!sameArtifactStat(snap, after) || readTotal !== total) {
      throw new WorkspaceArtifactError(
        "file_changed",
        "File changed while being read",
      );
    }
    return { bytes: buf, stat: snap };
  } catch (error) {
    if (error instanceof WorkspaceArtifactError) {
      throw error;
    }
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not read file: ${relPath}`,
    );
  } finally {
    await handle.close();
  }
}

/** Bounded chunked read used by SSH remote daemon (`artifact.pullChunk`). */
export async function pullWorkspaceArtifactChunk(
  req: PullWorkspaceArtifactChunkRequest,
  maxBytes = MAX_BINARY_ARTIFACT_BYTES,
): Promise<PullWorkspaceArtifactChunkReply> {
  assertValidRootAndPath(req.root, req.path);
  const offset = Math.floor(req.offset);
  if (!Number.isFinite(offset) || offset < 0) {
    throw new WorkspaceArtifactError("bad_path", "Invalid offset");
  }
  const chunkLimit = Math.max(
    1,
    Math.min(
      MAX_PULL_CHUNK_BYTES,
      Math.floor(req.limit ?? DEFAULT_PULL_CHUNK_BYTES),
    ),
  );
  const target = await ensureNoSymlinkFile(req.root, req.path);
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(target, flags);
  } catch (error) {
    if (isMissing(error)) {
      throw new WorkspaceArtifactError(
        "not_found",
        `File not found: ${req.path}`,
      );
    }
    if (errnoCode(error) === "ELOOP") {
      throw new WorkspaceArtifactError(
        "bad_path",
        "Symbolic links are not allowed",
      );
    }
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not open file: ${req.path}`,
    );
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        `Path is not a regular file: ${req.path}`,
      );
    }
    if (info.size > BigInt(maxBytes)) {
      throw new WorkspaceArtifactError(
        "too_large",
        `File exceeds maximum artifact size (${maxBytes} bytes)`,
      );
    }
    const snap = statSnapshot(info);
    if (
      req.expectedStat !== undefined &&
      !sameArtifactStat(req.expectedStat, snap)
    ) {
      throw new WorkspaceArtifactError(
        "file_changed",
        "File changed during artifact pull",
      );
    }
    const toRead = Math.max(0, Math.min(chunkLimit, snap.size - offset));
    const buf = Buffer.alloc(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const { bytesRead } = await handle.read(
        buf,
        readTotal,
        toRead - readTotal,
        offset + readTotal,
      );
      if (bytesRead <= 0) {
        break;
      }
      readTotal += bytesRead;
    }
    const after = statSnapshot(await handle.stat({ bigint: true }));
    if (!sameArtifactStat(snap, after)) {
      throw new WorkspaceArtifactError(
        "file_changed",
        "File changed during artifact pull",
      );
    }
    const nextOffset = offset + readTotal;
    return {
      dataBase64: buf.subarray(0, readTotal).toString("base64"),
      offset,
      nextOffset,
      size: snap.size,
      done: nextOffset >= snap.size,
      stat: snap,
    };
  } catch (error) {
    if (error instanceof WorkspaceArtifactError) {
      throw error;
    }
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not read file: ${req.path}`,
    );
  } finally {
    await handle.close();
  }
}

/** Node's base64 decoder silently skips invalid characters and stops at early padding. */
export function decodeArtifactBytes(
  value: string,
  limit: number,
): Buffer | "too_large" | "invalid" {
  if (typeof value !== "string") {
    return "invalid";
  }
  if (value.length > Math.ceil(limit / 3) * 4) {
    return "too_large";
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > limit) {
    return "too_large";
  }
  return bytes.toString("base64") === value ? bytes : "invalid";
}

/**
 * Safely write exported artifact bytes into a workspace path.
 * Pre-validates Base64 string length before decoding, rejects symlinks, and guarantees
 * atomic non-overwriting creation when `overwrite !== true` (zero TOCTOU overwrite window).
 */
export async function writeWorkspaceArtifact(
  req: WriteWorkspaceArtifactRequest,
  maxBytes = MAX_BINARY_ARTIFACT_BYTES,
): Promise<WriteWorkspaceArtifactReply> {
  assertValidRootAndPath(req.root, req.path);
  const bytes = decodeArtifactBytes(req.dataBase64, maxBytes);
  if (bytes === "invalid") {
    throw new WorkspaceArtifactError("file_io", "Invalid base64 artifact data");
  }
  if (bytes === "too_large") {
    throw new WorkspaceArtifactError(
      "too_large",
      `Artifact exceeds maximum export size (${maxBytes} bytes)`,
    );
  }
  return writeWorkspaceArtifactBytes({
    root: req.root,
    path: req.path,
    bytes,
    overwrite: req.overwrite,
    maxBytes,
  });
}

export async function writeWorkspaceArtifactBytes(input: {
  readonly root: string;
  readonly path: string;
  readonly bytes: Buffer;
  readonly overwrite?: boolean | undefined;
  readonly maxBytes?: number | undefined;
}): Promise<WriteWorkspaceArtifactReply> {
  assertValidRootAndPath(input.root, input.path);
  const maxBytes = input.maxBytes ?? MAX_BINARY_ARTIFACT_BYTES;
  if (input.bytes.byteLength > maxBytes) {
    throw new WorkspaceArtifactError(
      "too_large",
      `Artifact exceeds maximum export size (${maxBytes} bytes)`,
    );
  }
  const { full } = await ensureNoSymlinkParents(input.root, input.path);

  try {
    const existing = await lstat(full);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new WorkspaceArtifactError(
        "bad_path",
        "Target path is a directory or symbolic link",
      );
    }
    if (input.overwrite !== true) {
      throw new WorkspaceArtifactError(
        "file_exists",
        `File already exists: ${input.path}`,
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceArtifactError) {
      throw error;
    }
    if (!isMissing(error)) {
      throw new WorkspaceArtifactError(
        "file_io",
        `Could not inspect target: ${input.path}`,
      );
    }
  }

  const temp = join(dirname(full), `.yuki-artifact-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await open(
      temp,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    created = true;
    try {
      await handle.writeFile(input.bytes);
    } finally {
      await handle.close();
    }

    if (input.overwrite === true) {
      // Re-verify target wasn't swapped for a symlink/dir right before replace.
      try {
        const current = await lstat(full);
        if (current.isSymbolicLink() || !current.isFile()) {
          throw new WorkspaceArtifactError(
            "bad_path",
            "Target path is a directory or symbolic link",
          );
        }
      } catch (error) {
        if (error instanceof WorkspaceArtifactError) {
          throw error;
        }
        if (!isMissing(error)) {
          throw new WorkspaceArtifactError(
            "file_io",
            `Could not inspect target: ${input.path}`,
          );
        }
      }
      await rename(temp, full);
      created = false;
    } else {
      // Atomic no-overwrite placement: hardlink fails with EEXIST if target appeared mid-flight.
      try {
        await link(temp, full);
      } catch (error) {
        const code = errnoCode(error);
        if (code === "EEXIST") {
          throw new WorkspaceArtifactError(
            "file_exists",
            `File already exists: ${input.path}`,
          );
        }
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
          // Fallback for filesystems disallowing hardlinks: open target with O_CREAT|O_EXCL|O_NOFOLLOW.
          const direct = await open(
            full,
            constants.O_CREAT |
              constants.O_EXCL |
              constants.O_WRONLY |
              (constants.O_NOFOLLOW ?? 0),
            0o644,
          );
          try {
            await direct.writeFile(input.bytes);
          } finally {
            await direct.close();
          }
        } else {
          throw error;
        }
      }
      await rm(temp, { force: true });
      created = false;
    }
    return { path: input.path, size: input.bytes.byteLength };
  } catch (error) {
    if (created) {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    if (error instanceof WorkspaceArtifactError) {
      throw error;
    }
    if (errnoCode(error) === "EEXIST") {
      throw new WorkspaceArtifactError(
        "file_exists",
        `File already exists: ${input.path}`,
      );
    }
    throw new WorkspaceArtifactError(
      "file_io",
      `Could not write file: ${input.path}`,
    );
  }
}
