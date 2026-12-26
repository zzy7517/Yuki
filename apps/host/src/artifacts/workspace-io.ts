/*
 * Host-side workspace file ingestion and export for artifacts:
 * - Local operations delegate directly to `@yuki/reposcan/workspace-artifact`
 *   (`readWorkspaceArtifactLocal` direct fast-path without Base64 chunking,
 *   `writeWorkspaceArtifactBytes` atomic non-overwriting writes).
 * - Remote SSH machines use `artifact.pullChunk` with a 45s total deadline and `expectedStat`
 *   continuity, falling back ONLY for compatible raster images on old daemons via `places.serve`.
 */
import {
  ARTIFACT_CHUNK_BYTES,
  MAX_BINARY_ARTIFACT_BYTES,
  workspaceImageMime,
  type ArtifactKind,
} from "@yuki/client-contracts";
import type {
  ArtifactPullChunkReply,
  ArtifactPullChunkRequest,
  ArtifactWriteWorkspaceReply,
  ArtifactWriteWorkspaceRequest,
} from "@yuki/remote-protocol";
import {
  pullWorkspaceArtifactChunk,
  readWorkspaceArtifactLocal,
  WorkspaceArtifactError,
  writeWorkspaceArtifact,
  writeWorkspaceArtifactBytes,
} from "@yuki/reposcan/workspace-artifact";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import type { Machine } from "../machine-work";
import { Refusal } from "../wire";

/** Total deadline for pulling a workspace file over SSH (leaves 15s margin under 60s MCP bridge timeout). */
export const ARTIFACT_PULL_TIMEOUT_MS = 45_000;

function toRefusal(error: unknown): never {
  if (error instanceof Refusal) throw error;
  if (error instanceof WorkspaceArtifactError) {
    throw new Refusal(error.code, error.message);
  }
  throw new Refusal(
    "file_io",
    error instanceof Error ? error.message : String(error),
  );
}

/** Direct local workspace read without Base64 chunking round-trips. */
export async function readLocalArtifact(
  root: string,
  relPath: string,
): Promise<Buffer> {
  try {
    const { bytes } = await readWorkspaceArtifactLocal(
      root,
      relPath,
      MAX_BINARY_ARTIFACT_BYTES,
    );
    return bytes;
  } catch (error) {
    toRefusal(error);
  }
}

/** Local implementation of `artifact.pullChunk` delegating to `@yuki/reposcan/workspace-artifact`. */
export async function pullLocalArtifactChunk(
  req: ArtifactPullChunkRequest,
): Promise<ArtifactPullChunkReply> {
  try {
    return await pullWorkspaceArtifactChunk(
      {
        root: req.root,
        path: req.path,
        offset: req.offset ?? 0,
        ...(req.limit === undefined ? {} : { limit: req.limit }),
        ...(req.expectedStat === undefined
          ? {}
          : { expectedStat: req.expectedStat }),
      },
      MAX_BINARY_ARTIFACT_BYTES,
    );
  } catch (error) {
    toRefusal(error);
  }
}

/** Local safe atomic write for `artifacts.exportToWorkspace`. */
export async function writeLocalArtifact(
  root: string,
  relPath: string,
  bytes: Buffer,
  overwrite = false,
): Promise<{ path: string; size: number }> {
  try {
    return await writeWorkspaceArtifactBytes({
      root,
      path: relPath,
      bytes,
      overwrite,
      maxBytes: MAX_BINARY_ARTIFACT_BYTES,
    });
  } catch (error) {
    toRefusal(error);
  }
}

/** Local Base64 wrapper matching `Machine.artifactWriteWorkspace` with pre-decode byte bound. */
export async function writeLocalArtifactBase64(
  req: ArtifactWriteWorkspaceRequest,
): Promise<ArtifactWriteWorkspaceReply> {
  try {
    return await writeWorkspaceArtifact(req, MAX_BINARY_ARTIFACT_BYTES);
  } catch (error) {
    toRefusal(error);
  }
}

/**
 * Pull complete file bytes from a workspace (local or SSH remote) with a 45s total deadline.
 * Uses direct local reads when the machine provides `artifactReadLocal` (zero Base64 chunking),
 * chunked `artifact.pullChunk` for SSH machines, and falls back ONLY for compatible raster
 * images on old daemons via `places.serve` (`workspaceFile` with `image: true`).
 */
export async function pullArtifactFromMachine(
  machine: Pick<
    Machine,
    "artifactReadLocal" | "artifactPullChunk" | "workspace"
  >,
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

  if (machine.artifactReadLocal !== undefined) {
    return await machine.artifactReadLocal(root, relPath);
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
