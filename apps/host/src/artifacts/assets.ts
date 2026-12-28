import {
  ARTIFACT_CHUNK_BYTES,
  type ArtifactAsset,
  type ArtifactAssetRequest,
  type ArtifactAssetResult,
} from "@yuki/client-contracts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { storedName } from "../attachments";
import {
  newId,
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { checkedAsset } from "./asset-format";

export { artifactAssetMime, decodeArtifactBase64 } from "./asset-format";

const MAX_ASSETS = 1000;
const MAX_TOTAL_BYTES = 1024 ** 3;

const ASSET_SQL = `SELECT id, artifact_id AS artifactId, filename, content_type AS contentType,
  size, sha256, created_at AS createdAt FROM artifact_asset WHERE artifact_id = ?`;

/** The same checked descriptor serves HTTP bodies, metadata-only HEAD and wire chunks. */
export async function readAssetBytes(
  store: Store,
  root: string,
  artifactId: string,
  id: string,
  offset: number,
  limit: number,
): Promise<{
  asset: ArtifactAsset & Record<string, unknown>;
  bytes: Buffer<ArrayBuffer>;
}> {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)) {
    throw new Refusal("bad_asset", "invalid asset id");
  }
  const asset = store.readOne(
    rowOf({
      id: sqlText,
      artifactId: sqlText,
      filename: sqlText,
      contentType: sqlText,
      size: sqlNumber,
      sha256: sqlText,
      createdAt: sqlNumber,
    }),
    `${ASSET_SQL} AND id = ?`,
    artifactId,
    id,
  );
  if (!asset) {
    throw new Refusal("not_found", "no such asset");
  }
  const dir = join(root, "assets");
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) {
    throw new Refusal("unreadable", "invalid artifact directory");
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > asset.size) {
    throw new Refusal("bad_args", "invalid asset offset");
  }
  const dirInfo = await lstat(dir);
  if (!dirInfo.isDirectory()) {
    throw new Refusal("unreadable", "invalid asset directory");
  }
  const path = join(dir, asset.id);
  const pathInfo = await lstat(path);
  if (!pathInfo.isFile()) {
    throw new Refusal("unreadable", "invalid asset file");
  }
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== asset.size) {
      throw new Refusal("unreadable", "asset changed");
    }
    const data = Buffer.alloc(Math.min(asset.size - offset, limit));
    let cursor = 0;
    while (cursor < data.length) {
      const { bytesRead } = await file.read(
        data,
        cursor,
        data.length - cursor,
        offset + cursor,
      );
      if (bytesRead === 0) {
        throw new Refusal("unreadable", "incomplete asset");
      }
      cursor += bytesRead;
    }
    return { asset, bytes: data };
  } finally {
    await file.close();
  }
}

/** Called under the same artifact lock as version publication and retention cleanup. */
export async function handleAsset(
  store: Store,
  artifactId: string,
  root: string,
  request: ArtifactAssetRequest,
  now: number,
): Promise<ArtifactAssetResult> {
  const dir = join(root, "assets");
  if (request.action === "list") {
    return {
      assets: store.readAll(
        rowOf({
          id: sqlText,
          artifactId: sqlText,
          filename: sqlText,
          contentType: sqlText,
          size: sqlNumber,
          sha256: sqlText,
          createdAt: sqlNumber,
        }),
        `${ASSET_SQL} ORDER BY created_at, id`,
        artifactId,
      ),
    };
  }
  if (request.action === "read") {
    const offset = request.offset ?? 0;
    const { asset, bytes } = await readAssetBytes(
      store,
      root,
      artifactId,
      request.id,
      offset,
      ARTIFACT_CHUNK_BYTES,
    );
    const nextOffset = offset + bytes.length;
    return {
      asset,
      chunk: {
        data: bytes.toString("base64"),
        offset,
        nextOffset,
        size: asset.size,
        contentType: asset.contentType,
        name: asset.filename,
        done: nextOffset >= asset.size,
      },
    };
  }
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) {
    throw new Refusal("unreadable", "invalid artifact directory");
  }
  if (request.action === "put") {
    const { contentType, filename, contentBase64 } = request;
    if (typeof filename !== "string" || filename.trim() === "") {
      throw new Refusal("bad_asset", "expected a filename");
    }
    const bytes = checkedAsset(contentType, contentBase64);
    const id = newId().replaceAll("-", "");
    const asset: ArtifactAsset = {
      id,
      artifactId,
      filename: storedName(filename),
      contentType,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      createdAt: now,
    };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(dir);
    if (!dirInfo.isDirectory()) {
      throw new Refusal("unreadable", "invalid asset directory");
    }
    const path = join(dir, id);
    // Publish the index only after a complete, exclusive write. Re-check soft deletion at commit.
    const file = await open(path, "wx", 0o600);
    try {
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      store.transaction(() => {
        if (
          store.readValue(
            sqlNumber,
            "SELECT 1 FROM artifact WHERE id = ? AND deleted_at IS NULL",
            artifactId,
          ) === undefined
        ) {
          throw new Refusal("not_found", "no such artifact");
        }
        const usage = store.readOne(
          rowOf({ entries: sqlNumber, bytes: sqlNumber }),
          "SELECT count(*) AS entries, coalesce(sum(size), 0) AS bytes FROM artifact_asset WHERE artifact_id = ?",
          artifactId,
        );
        if (
          usage === undefined ||
          usage.entries >= MAX_ASSETS ||
          usage.bytes + asset.size > MAX_TOTAL_BYTES
        ) {
          throw new Refusal(
            "asset_quota_exceeded",
            "artifact asset quota exceeded",
          );
        }
        store.run(
          `INSERT INTO artifact_asset (id, artifact_id, filename, content_type, size, sha256, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
          id,
          artifactId,
          asset.filename,
          contentType,
          asset.size,
          asset.sha256,
          now,
        );
      });
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return { asset };
  }
  if (request.action !== "delete") {
    throw new Refusal("bad_args", "invalid asset action");
  }
  const id = request.id;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)) {
    throw new Refusal("bad_asset", "invalid asset id");
  }
  if (
    store.readValue(
      sqlNumber,
      "SELECT 1 FROM artifact_asset WHERE artifact_id=? AND id=?",
      artifactId,
      id,
    ) === undefined
  ) {
    return { deleted: false };
  }
  const deletionDirectory = await lstat(dir);
  if (!deletionDirectory.isDirectory()) {
    throw new Refusal("unreadable", "invalid asset directory");
  }
  store.run(
    "DELETE FROM artifact_asset WHERE artifact_id = ? AND id = ?",
    artifactId,
    id,
  );
  await rm(join(dir, id), { force: true });
  return { deleted: true };
}
