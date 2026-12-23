/*
 * Safe workspace file transfer helpers for host artifact ingestion (`artifact.pullChunk`) and
 * workspace export (`artifact.writeWorkspace`).
 *
 * Enforces `validWorkspacePath`, rejects symlinks on every path segment, opens reads with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, enforces the 20 MiB binary artifact ceiling, checks
 * stat stability (`dev`, `ino`, `size`, `mtimeMs`) across chunks, and writes atomically via
 * a sibling `.tmp` file + `rename`.
 */
import {
  ARTIFACT_CHUNK_BYTES,
  MAX_BINARY_ARTIFACT_BYTES,
} from "@yuki/client-contracts";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  ErrorCode,
  type ArtifactFileStat,
  type ArtifactPullChunkReply,
  type ArtifactPullChunkRequest,
  type ArtifactWriteWorkspaceReply,
  type ArtifactWriteWorkspaceRequest,
} from "../protocol";
import { badRequest, Refused } from "./errors";

const MAX_CHUNK_LIMIT = 1024 * 1024;

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

function statOf(info: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): ArtifactFileStat {
  return {
    dev: Number(info.dev),
    ino: Number(info.ino),
    size: Number(info.size),
    mtimeMs: Number(info.mtimeMs),
  };
}

function sameStat(a: ArtifactFileStat, b: ArtifactFileStat): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

async function requireRootDir(root: unknown): Promise<string> {
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw badRequest("root must be an absolute path", { code: "bad_root" });
  }
  try {
    const info = await lstat(root);
    if (!info.isDirectory()) {
      throw new Refused(
        ErrorCode.runtime_error,
        "workspace root is unavailable",
        {
          code: "no_workspace",
        },
      );
    }
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused(
      ErrorCode.runtime_error,
      "workspace root is unavailable",
      {
        code: "no_workspace",
      },
    );
  }
  return root;
}

function requireValidPath(path: unknown): string {
  if (typeof path !== "string" || !validWorkspacePath(path)) {
    throw badRequest("invalid workspace path", { code: "bad_path" });
  }
  return path;
}

/**
 * Pull one bounded chunk of a workspace file for host artifact ingestion.
 * Rejects path traversal, symlinks on any segment, non-regular files, files > 20 MiB,
 * and concurrent modifications detected via `expectedStat` or post-read stat verification.
 */
export async function artifactPullChunk(
  req: ArtifactPullChunkRequest,
): Promise<ArtifactPullChunkReply> {
  const root = await requireRootDir(req.root);
  const relPath = requireValidPath(req.path);

  const offset = req.offset ?? 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw badRequest("offset must be a non-negative integer", {
      code: "bad_offset",
    });
  }

  const limit = req.limit ?? ARTIFACT_CHUNK_BYTES;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_CHUNK_LIMIT
  ) {
    throw badRequest(
      `limit must be an integer between 1 and ${MAX_CHUNK_LIMIT}`,
      {
        code: "bad_limit",
      },
    );
  }

  const segments = relPath.split(/[\\/]/);
  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let entry;
    try {
      entry = await lstat(cursor);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new Refused(ErrorCode.runtime_error, "file not found", {
          code: "not_found",
          path: relPath,
        });
      }
      throw new Refused(ErrorCode.runtime_error, "file could not be accessed", {
        code: "unreadable",
        path: relPath,
      });
    }
    if (entry.isSymbolicLink()) {
      throw new Refused(
        ErrorCode.bad_request,
        "symlinks are not allowed in artifact paths",
        { code: "symlink_rejected", path: relPath },
      );
    }
    const last = i === segments.length - 1;
    if (!last && !entry.isDirectory()) {
      throw new Refused(ErrorCode.runtime_error, "file not found", {
        code: "not_found",
        path: relPath,
      });
    }
    if (last && !entry.isFile()) {
      throw new Refused(
        ErrorCode.bad_request,
        "artifact source must be a regular file",
        { code: "not_a_file", path: relPath },
      );
    }
  }

  const full = cursor;
  let handle;
  try {
    handle = await open(
      full,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ELOOP") {
      throw new Refused(
        ErrorCode.bad_request,
        "symlinks are not allowed in artifact paths",
        { code: "symlink_rejected", path: relPath },
      );
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Refused(ErrorCode.runtime_error, "file not found", {
        code: "not_found",
        path: relPath,
      });
    }
    throw new Refused(ErrorCode.runtime_error, "file could not be opened", {
      code: "unreadable",
      path: relPath,
    });
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Refused(
        ErrorCode.bad_request,
        "artifact source must be a regular file",
        { code: "not_a_file", path: relPath },
      );
    }
    if (info.size > MAX_BINARY_ARTIFACT_BYTES) {
      throw new Refused(
        ErrorCode.bad_request,
        `file exceeds maximum artifact size (${MAX_BINARY_ARTIFACT_BYTES} bytes)`,
        {
          code: "too_large",
          size: info.size,
          limit: MAX_BINARY_ARTIFACT_BYTES,
        },
      );
    }
    const currentStat = statOf(info);
    if (
      req.expectedStat !== undefined &&
      !sameStat(req.expectedStat, currentStat)
    ) {
      throw new Refused(
        ErrorCode.runtime_error,
        "file changed while reading artifact chunks",
        { code: "file_changed", path: relPath },
      );
    }
    if (offset > info.size) {
      throw badRequest("offset exceeds file size", {
        code: "bad_offset",
        offset,
        size: info.size,
      });
    }

    const toRead = Math.min(limit, info.size - offset);
    const buffer = Buffer.alloc(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const { bytesRead } = await handle.read(
        buffer,
        readTotal,
        toRead - readTotal,
        offset + readTotal,
      );
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }

    // Re-check file identity/size/mtime on disk to catch concurrent replacement or modification.
    let latest;
    try {
      latest = await lstat(full);
    } catch {
      throw new Refused(
        ErrorCode.runtime_error,
        "file changed while reading artifact chunks",
        { code: "file_changed", path: relPath },
      );
    }
    if (latest.isSymbolicLink() || !sameStat(statOf(latest), currentStat)) {
      throw new Refused(
        ErrorCode.runtime_error,
        "file changed while reading artifact chunks",
        { code: "file_changed", path: relPath },
      );
    }

    const nextOffset = offset + readTotal;
    return {
      dataBase64: buffer.subarray(0, readTotal).toString("base64"),
      offset,
      nextOffset,
      size: info.size,
      done: nextOffset >= info.size,
      stat: currentStat,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Safely export artifact bytes into a workspace path: rejects path traversal and symlinks on
 * existing segments, creates missing parent directories, refuses overwriting existing files
 * unless `overwrite === true`, and commits atomically via a temporary sibling file + `rename`.
 */
export async function artifactWriteWorkspace(
  req: ArtifactWriteWorkspaceRequest,
): Promise<ArtifactWriteWorkspaceReply> {
  const root = await requireRootDir(req.root);
  const relPath = requireValidPath(req.path);
  if (typeof req.dataBase64 !== "string") {
    throw badRequest("dataBase64 must be a string", { code: "bad_data" });
  }
  const bytes = Buffer.from(req.dataBase64, "base64");
  if (bytes.byteLength > MAX_BINARY_ARTIFACT_BYTES) {
    throw new Refused(
      ErrorCode.bad_request,
      `file exceeds maximum artifact size (${MAX_BINARY_ARTIFACT_BYTES} bytes)`,
      {
        code: "too_large",
        size: bytes.byteLength,
        limit: MAX_BINARY_ARTIFACT_BYTES,
      },
    );
  }

  const segments = relPath.split(/[\\/]/);
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!);
    try {
      const entry = await lstat(cursor);
      if (entry.isSymbolicLink()) {
        throw new Refused(
          ErrorCode.bad_request,
          "symlinks are not allowed in artifact export paths",
          { code: "symlink_rejected", path: relPath },
        );
      }
      if (!entry.isDirectory()) {
        throw new Refused(
          ErrorCode.bad_request,
          "parent path component is not a directory",
          { code: "not_directory", path: relPath },
        );
      }
    } catch (error) {
      if (error instanceof Refused) throw error;
      if (errnoCode(error) === "ENOENT") {
        await mkdir(cursor);
      } else {
        throw new Refused(
          ErrorCode.runtime_error,
          "could not prepare parent directory",
          { code: "file_io", path: relPath },
        );
      }
    }
  }

  const full = join(cursor, segments[segments.length - 1]!);
  const overwrite = req.overwrite === true;
  const checkTarget = async (): Promise<void> => {
    try {
      const existing = await lstat(full);
      if (existing.isSymbolicLink()) {
        throw new Refused(
          ErrorCode.bad_request,
          "symlinks are not allowed as export targets",
          { code: "symlink_rejected", path: relPath },
        );
      }
      if (!existing.isFile()) {
        throw new Refused(
          ErrorCode.bad_request,
          "export target exists and is not a regular file",
          { code: "not_a_file", path: relPath },
        );
      }
      if (!overwrite) {
        throw new Refused(
          ErrorCode.runtime_error,
          "target file already exists",
          { code: "file_exists", path: relPath },
        );
      }
    } catch (error) {
      if (error instanceof Refused) throw error;
      if (errnoCode(error) !== "ENOENT") {
        throw new Refused(
          ErrorCode.runtime_error,
          "export target could not be inspected",
          { code: "file_io", path: relPath },
        );
      }
    }
  };

  await checkTarget();

  const temp = join(dirname(full), `.yuki-artifact-${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o644);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Re-check target right before rename to narrow TOCTOU window.
    await checkTarget();
    await rename(temp, full);
  } finally {
    await unlink(temp).catch(() => undefined);
  }

  return { path: relPath, size: bytes.byteLength };
}
