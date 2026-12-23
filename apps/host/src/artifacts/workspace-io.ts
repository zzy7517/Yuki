/*
 * Host-side workspace file ingestion and export for artifacts:
 * - Local safe read/write with `validWorkspacePath`, segment-by-segment symlink rejection,
 *   `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, 20 MiB cap, stat stability checks, and atomic `.tmp` + `rename`.
 * - Remote pull loop over `artifact.pullChunk` with 45s total deadline and `expectedStat` continuity,
 *   falling back ONLY for compatible images on old daemons via `places.serve` (`workspaceFile` with `image: true`).
 */
import {
  ARTIFACT_CHUNK_BYTES,
  MAX_BINARY_ARTIFACT_BYTES,
  workspaceImageMime,
  type ArtifactKind,
} from "@yuki/client-contracts";
import type {
  ArtifactFileStat,
  ArtifactPullChunkReply,
  ArtifactPullChunkRequest,
} from "@yuki/remote/protocol";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { Machine } from "../machine-work";
import { Refusal } from "../wire";

/** Total deadline for pulling a workspace file over SSH (leaves 15s margin under 60s MCP bridge timeout). */
export const ARTIFACT_PULL_TIMEOUT_MS = 45_000;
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

async function requireRootDir(root: string): Promise<string> {
  if (!isAbsolute(root)) {
    throw new Refusal("bad_root", "workspace root must be an absolute path");
  }
  try {
    const info = await lstat(root);
    if (!info.isDirectory()) {
      throw new Refusal("no_workspace", "workspace root is unavailable");
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("no_workspace", "workspace root is unavailable");
  }
  return root;
}

/** Local implementation of `artifact.pullChunk` mirroring the remote daemon contract. */
export async function pullLocalArtifactChunk(
  req: ArtifactPullChunkRequest,
): Promise<ArtifactPullChunkReply> {
  const root = await requireRootDir(req.root);
  if (!validWorkspacePath(req.path)) {
    throw new Refusal("bad_path", "invalid workspace path");
  }
  const offset = req.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Refusal("bad_offset", "offset must be a non-negative integer");
  }
  const limit = req.limit ?? ARTIFACT_CHUNK_BYTES;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHUNK_LIMIT) {
    throw new Refusal("bad_limit", "invalid chunk limit");
  }

  const segments = req.path.split(/[\\/]/);
  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let entry;
    try {
      entry = await lstat(cursor);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new Refusal("not_found", `file not found: ${req.path}`);
      }
      throw new Refusal(
        "unreadable",
        `file could not be accessed: ${req.path}`,
      );
    }
    if (entry.isSymbolicLink()) {
      throw new Refusal(
        "symlink_rejected",
        "symlinks are not allowed in artifact paths",
      );
    }
    const last = i === segments.length - 1;
    if (!last && !entry.isDirectory()) {
      throw new Refusal("not_found", `file not found: ${req.path}`);
    }
    if (last && !entry.isFile()) {
      throw new Refusal("not_a_file", "artifact source must be a regular file");
    }
  }

  let handle;
  try {
    handle = await open(
      cursor,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ELOOP") {
      throw new Refusal(
        "symlink_rejected",
        "symlinks are not allowed in artifact paths",
      );
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Refusal("not_found", `file not found: ${req.path}`);
    }
    throw new Refusal("unreadable", `file could not be opened: ${req.path}`);
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Refusal("not_a_file", "artifact source must be a regular file");
    }
    if (info.size > MAX_BINARY_ARTIFACT_BYTES) {
      throw new Refusal(
        "too_large",
        `file exceeds maximum artifact size (${MAX_BINARY_ARTIFACT_BYTES} bytes)`,
        { size: info.size, limit: MAX_BINARY_ARTIFACT_BYTES },
      );
    }
    const currentStat = statOf(info);
    if (
      req.expectedStat !== undefined &&
      !sameStat(req.expectedStat, currentStat)
    ) {
      throw new Refusal(
        "file_changed",
        "file changed while reading artifact chunks",
      );
    }
    if (offset > info.size) {
      throw new Refusal("bad_offset", "offset exceeds file size");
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

    let latest;
    try {
      latest = await lstat(cursor);
    } catch {
      throw new Refusal(
        "file_changed",
        "file changed while reading artifact chunks",
      );
    }
    if (latest.isSymbolicLink() || !sameStat(statOf(latest), currentStat)) {
      throw new Refusal(
        "file_changed",
        "file changed while reading artifact chunks",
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

/** Local safe atomic write for `artifacts.exportToWorkspace`. */
export async function writeLocalArtifact(
  root: string,
  relPath: string,
  bytes: Buffer,
  overwrite = false,
): Promise<{ path: string; size: number }> {
  await requireRootDir(root);
  if (!validWorkspacePath(relPath)) {
    throw new Refusal("bad_path", "invalid workspace path");
  }
  if (bytes.byteLength > MAX_BINARY_ARTIFACT_BYTES) {
    throw new Refusal(
      "too_large",
      `file exceeds maximum artifact size (${MAX_BINARY_ARTIFACT_BYTES} bytes)`,
      { size: bytes.byteLength, limit: MAX_BINARY_ARTIFACT_BYTES },
    );
  }

  const segments = relPath.split(/[\\/]/);
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!);
    try {
      const entry = await lstat(cursor);
      if (entry.isSymbolicLink()) {
        throw new Refusal(
          "symlink_rejected",
          "symlinks are not allowed in artifact export paths",
        );
      }
      if (!entry.isDirectory()) {
        throw new Refusal(
          "not_directory",
          "parent path component is not a directory",
        );
      }
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (errnoCode(error) === "ENOENT") {
        await mkdir(cursor);
      } else {
        throw new Refusal("file_io", "could not prepare parent directory");
      }
    }
  }

  const full = join(cursor, segments[segments.length - 1]!);
  const checkTarget = async (): Promise<void> => {
    try {
      const existing = await lstat(full);
      if (existing.isSymbolicLink()) {
        throw new Refusal(
          "symlink_rejected",
          "symlinks are not allowed as export targets",
        );
      }
      if (!existing.isFile()) {
        throw new Refusal(
          "not_a_file",
          "export target exists and is not a regular file",
        );
      }
      if (!overwrite) {
        throw new Refusal(
          "file_exists",
          `target file already exists: ${relPath}`,
          { path: relPath },
        );
      }
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (errnoCode(error) !== "ENOENT") {
        throw new Refusal("file_io", "export target could not be inspected");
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
    await checkTarget();
    await rename(temp, full);
  } finally {
    await unlink(temp).catch(() => undefined);
  }

  return { path: relPath, size: bytes.byteLength };
}

/**
 * Pull complete file bytes from a workspace (local or SSH remote) with a 45s total deadline.
 * On old SSH daemons lacking `artifact.pullChunk`, falls back ONLY for compatible raster images
 * via `places.serve` (`workspaceFile` with `image: true`).
 */
export async function pullArtifactFromMachine(
  machine: Pick<Machine, "artifactPullChunk" | "workspace">,
  root: string,
  relPath: string,
  options: {
    kind?: ArtifactKind | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<Buffer> {
  if (!validWorkspacePath(relPath)) {
    throw new Refusal("bad_path", "invalid workspace path");
  }
  const deadline = Date.now() + (options.timeoutMs ?? ARTIFACT_PULL_TIMEOUT_MS);

  if (machine.artifactPullChunk !== undefined) {
    const firstRemaining = deadline - Date.now();
    if (firstRemaining <= 0) {
      throw new Refusal("timeout", "timed out reading artifact from workspace");
    }
    const first = await machine.artifactPullChunk(
      { root, path: relPath, offset: 0, limit: ARTIFACT_CHUNK_BYTES },
      firstRemaining,
    );
    if (first !== undefined) {
      const chunks: Buffer[] = [Buffer.from(first.dataBase64, "base64")];
      let total = chunks[0]!.byteLength;
      if (total > MAX_BINARY_ARTIFACT_BYTES) {
        throw new Refusal("too_large", "artifact exceeds 20 MiB limit");
      }
      let nextOffset = first.nextOffset;
      let done = first.done;
      const expectedStat = first.stat;

      while (!done) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Refusal(
            "timeout",
            "timed out reading artifact chunks from remote workspace",
          );
        }
        const chunk = await machine.artifactPullChunk(
          {
            root,
            path: relPath,
            offset: nextOffset,
            limit: ARTIFACT_CHUNK_BYTES,
            expectedStat,
          },
          remaining,
        );
        if (chunk === undefined) {
          throw new Refusal(
            "unsupported",
            "remote daemon stopped supporting artifact.pullChunk mid-read",
          );
        }
        const buf = Buffer.from(chunk.dataBase64, "base64");
        total += buf.byteLength;
        if (total > MAX_BINARY_ARTIFACT_BYTES) {
          throw new Refusal("too_large", "artifact exceeds 20 MiB limit");
        }
        chunks.push(buf);
        nextOffset = chunk.nextOffset;
        done = chunk.done;
        if (!done && buf.byteLength === 0) {
          throw new Refusal(
            "file_changed",
            "remote artifact pull made no progress",
          );
        }
      }
      return Buffer.concat(chunks, total);
    }
  }

  // Fallback for older remote daemons: ONLY compatible raster images via workspaceFile(image: true).
  const isFallbackImage =
    options.kind === "image" && workspaceImageMime(relPath) !== undefined;
  if (isFallbackImage && machine.workspace !== undefined) {
    const reply = await machine.workspace({
      op: "workspace",
      root,
      scope: "artifact-fallback",
      path: relPath,
      image: true,
    });
    if ("error" in reply) {
      throw new Refusal(reply.error, `could not read image: ${reply.error}`);
    }
    if ("file" in reply) {
      if (reply.file.kind === "missing") {
        throw new Refusal("not_found", `file not found: ${relPath}`);
      }
      if (reply.file.image?.data) {
        return Buffer.from(reply.file.image.data, "base64");
      }
      throw new Refusal(
        "unsupported",
        "Image exceeds old remote daemon preview limits (2 MiB / 16 MP); reconnect to upgrade the remote daemon.",
      );
    }
  }

  throw new Refusal(
    "unsupported",
    "Remote daemon does not support artifact.pullChunk; reconnect to upgrade the remote daemon, or pass UTF-8 text via the content parameter.",
  );
}
