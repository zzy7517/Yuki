/*
 * Thin remote daemon wrappers for host artifact ingestion (`artifact.pullChunk`) and
 * workspace export (`artifact.writeWorkspace`), delegating all path/symlink/size/atomic-write
 * invariants to the shared `@yuki/reposcan/workspace-artifact` implementation.
 */
import {
  pullWorkspaceArtifactChunk,
  WorkspaceArtifactError,
  writeWorkspaceArtifact,
} from "@yuki/reposcan/workspace-artifact";
import {
  ErrorCode,
  type ArtifactPullChunkReply,
  type ArtifactPullChunkRequest,
  type ArtifactWriteWorkspaceReply,
  type ArtifactWriteWorkspaceRequest,
} from "@yuki/remote-protocol";
import { badRequest, Refused } from "./errors";

function toRefused(error: unknown, path?: string): never {
  if (error instanceof Refused) {
    throw error;
  }
  if (error instanceof WorkspaceArtifactError) {
    const rpcCode =
      error.code === "bad_path" || error.code === "too_large"
        ? ErrorCode.bad_request
        : ErrorCode.runtime_error;
    throw new Refused(rpcCode, error.message, {
      code: error.code,
      ...(path === undefined ? {} : { path }),
    });
  }
  throw new Refused(
    ErrorCode.runtime_error,
    error instanceof Error ? error.message : String(error),
    { code: "file_io", ...(path === undefined ? {} : { path }) },
  );
}

/** Pull one bounded chunk of a workspace file for host artifact ingestion. */
export async function artifactPullChunk(
  req: ArtifactPullChunkRequest,
): Promise<ArtifactPullChunkReply> {
  if (typeof req.root !== "string") {
    throw badRequest("root must be a string", { code: "bad_path" });
  }
  if (typeof req.path !== "string") {
    throw badRequest("path must be a string", { code: "bad_path" });
  }
  const offset = req.offset ?? 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw badRequest("offset must be a non-negative integer", {
      code: "bad_path",
    });
  }
  if (
    req.limit !== undefined &&
    (typeof req.limit !== "number" ||
      !Number.isInteger(req.limit) ||
      req.limit < 1)
  ) {
    throw badRequest("limit must be a positive integer", { code: "bad_path" });
  }
  try {
    return await pullWorkspaceArtifactChunk({
      root: req.root,
      path: req.path,
      offset,
      ...(req.limit === undefined ? {} : { limit: req.limit }),
      ...(req.expectedStat === undefined
        ? {}
        : { expectedStat: req.expectedStat }),
    });
  } catch (error) {
    toRefused(error, req.path);
  }
}

/** Safely export artifact bytes into a workspace path. */
export async function artifactWriteWorkspace(
  req: ArtifactWriteWorkspaceRequest,
): Promise<ArtifactWriteWorkspaceReply> {
  if (typeof req.root !== "string") {
    throw badRequest("root must be a string", { code: "bad_path" });
  }
  if (typeof req.path !== "string") {
    throw badRequest("path must be a string", { code: "bad_path" });
  }
  if (typeof req.dataBase64 !== "string") {
    throw badRequest("dataBase64 must be a string", { code: "bad_path" });
  }
  try {
    return await writeWorkspaceArtifact({
      root: req.root,
      path: req.path,
      dataBase64: req.dataBase64,
      overwrite: req.overwrite === true,
    });
  } catch (error) {
    toRefused(error, req.path);
  }
}
