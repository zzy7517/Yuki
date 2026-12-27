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
  workspaceImageSource,
  type ArtifactKind,
} from "@yuki/client-contracts";
import type {
  ArtifactFileStat,
  ArtifactPullChunkReply,
  ArtifactPullChunkRequest,
  ArtifactWriteWorkspaceReply,
  ArtifactWriteWorkspaceRequest,
} from "@yuki/remote-protocol";
import {
  decodeArtifactBytes,
  pullWorkspaceArtifactChunk,
  readWorkspaceArtifactLocal,
  sameArtifactStat,
  WorkspaceArtifactError,
  writeWorkspaceArtifact,
  writeWorkspaceArtifactBytes,
} from "@yuki/reposcan/workspace-artifact";
import {
  validWorkspacePath,
  type WorkspaceOp,
  type WorkspaceReply,
} from "@yuki/reposcan/workspace-file";
import { Refusal } from "@yuki/host-core/wire";

/** The only machine operations needed to import or export a workspace file. */
export interface ArtifactWorkspace {
  workspace?(op: WorkspaceOp): Promise<WorkspaceReply>;
  artifactReadLocal?(root: string, path: string): Promise<Buffer>;
  artifactPullChunk?(
    req: ArtifactPullChunkRequest,
    timeoutMs?: number,
  ): Promise<ArtifactPullChunkReply | undefined>;
  artifactWriteWorkspace?(
    req: ArtifactWriteWorkspaceRequest,
    timeoutMs?: number,
  ): Promise<ArtifactWriteWorkspaceReply>;
}

/** Total deadline for pulling a workspace file over SSH (leaves 15s margin under 60s MCP bridge timeout). */
export const ARTIFACT_PULL_TIMEOUT_MS = 45_000;

function toRefusal(error: unknown): never {
  if (error instanceof Refusal) {
    throw error;
  }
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

/** Local Base64 wrapper matching `ArtifactWorkspace.artifactWriteWorkspace` with pre-decode byte bound. */
export async function writeLocalArtifactBase64(
  req: ArtifactWriteWorkspaceRequest,
): Promise<ArtifactWriteWorkspaceReply> {
  try {
    return await writeWorkspaceArtifact(req, MAX_BINARY_ARTIFACT_BYTES);
  } catch (error) {
    toRefusal(error);
  }
}

/** A daemon reply arrives over JSON, so even the first chunk needs a usable identity. */
function validStat(stat: ArtifactFileStat | undefined, size: number): boolean {
  return (
    stat?.size === size &&
    typeof stat.dev === "string" &&
    typeof stat.ino === "string" &&
    typeof stat.ctimeNs === "string"
  );
}

/**
 * Pull complete file bytes from a workspace (local or SSH remote) with a 45s total deadline.
 * Uses direct local reads when the machine provides `artifactReadLocal` (zero Base64 chunking),
 * chunked `artifact.pullChunk` for SSH machines, and falls back ONLY for compatible raster
 * images on old daemons via `places.serve` (`workspaceFile` with `image: true`).
 */
export async function pullArtifactFromMachine(
  machine: Pick<
    ArtifactWorkspace,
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
    return machine.artifactReadLocal(root, relPath);
  }

  const deadline = Date.now() + (options.timeoutMs ?? ARTIFACT_PULL_TIMEOUT_MS);

  if (machine.artifactPullChunk !== undefined) {
    let result: Buffer | undefined = undefined;
    let offset = 0;
    let expectedStat: ArtifactFileStat | undefined = undefined;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Refusal(
          "timeout",
          "timed out reading artifact from workspace",
        );
      }
      const chunk = await machine.artifactPullChunk(
        {
          root,
          path: relPath,
          offset,
          limit: ARTIFACT_CHUNK_BYTES,
          ...(expectedStat === undefined ? {} : { expectedStat }),
        },
        remaining,
      );
      if (chunk === undefined) {
        if (offset === 0) {
          break;
        }
        throw new Refusal(
          "unsupported",
          "remote daemon stopped supporting artifact.pullChunk mid-read",
        );
      }

      const { dataBase64, size, stat, done } = chunk;
      if (size > MAX_BINARY_ARTIFACT_BYTES) {
        throw new Refusal("too_large", "artifact exceeds 20 MiB limit");
      }
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !validStat(stat, size) ||
        (expectedStat !== undefined && !sameArtifactStat(expectedStat, stat)) ||
        chunk.offset !== offset
      ) {
        throw new Refusal("file_changed", "inconsistent remote artifact chunk");
      }
      // Advance by bytes received, never by an unchecked remote cursor.
      const bytes = decodeArtifactBytes(dataBase64, ARTIFACT_CHUNK_BYTES);
      if (
        typeof bytes === "string" ||
        (bytes.length === 0 && size !== 0) ||
        chunk.nextOffset !== offset + bytes.length ||
        chunk.nextOffset > size ||
        done !== (chunk.nextOffset === size)
      ) {
        throw new Refusal("file_changed", "incomplete remote artifact data");
      }
      result ??= Buffer.alloc(size);
      bytes.copy(result, offset);
      if (done) {
        return result;
      }
      offset = chunk.nextOffset;
      expectedStat ??= stat;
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
      const { image, path, truncated } = reply.file;
      if (
        !truncated &&
        path === relPath &&
        image &&
        workspaceImageSource(path, image) !== undefined
      ) {
        return Buffer.from(image.data, "base64");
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
