import {
  parseArtifactAnchor,
  type ArtifactAnchor,
  type ArtifactComment,
} from "@yuki/client-contracts";
import { newId, type Store } from "../store";
import { Refusal } from "../wire";

const COMMENTS_PER_VERSION = 100;
const BODY_CHARS = 4096;

/** Authenticated owner's annotations only. Guest messages are never read from here. */
export function artifactComments(
  store: Store,
  artifactId: string,
  version: number,
  add?: { anchor: ArtifactAnchor; body: string },
): ArtifactComment[] {
  if (
    typeof artifactId !== "string" ||
    !/^[\w-]{1,64}$/.test(artifactId) ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new Refusal("bad_args", "Expected an artifact ID and version");
  }
  return store.transaction(() => {
    const exists = store.value<number>(
      `SELECT 1 FROM artifact a JOIN artifact_version v ON a.id = v.artifact_id
       WHERE a.id = ? AND v.version = ? AND a.kind = 'html' AND a.deleted_at IS NULL`,
      artifactId,
      version,
    );
    if (!exists)
      throw new Refusal("not_found", "No such HTML artifact version");
    if (add !== undefined) {
      const anchor = parseArtifactAnchor(add?.anchor);
      const body = typeof add?.body === "string" ? add.body.trim() : "";
      if (!anchor || !body || body.length > BODY_CHARS || body.includes("\0")) {
        throw new Refusal(
          "bad_args",
          "Expected a visual anchor and 1–4096 characters of feedback",
        );
      }
      const count = store.value<number>(
        "SELECT count(*) FROM artifact_comment WHERE artifact_id = ? AND version = ?",
        artifactId,
        version,
      );
      if (count === undefined || count >= COMMENTS_PER_VERSION)
        throw new Refusal(
          "comment_limit",
          "This version has reached its annotation limit",
        );
      store.run(
        "INSERT INTO artifact_comment (id,artifact_id,version,anchor,body,created_at) VALUES (?,?,?,?,?,?)",
        newId(),
        artifactId,
        version,
        JSON.stringify(anchor),
        body,
        Date.now(),
      );
    }
    return store
      .all<{ id: string; anchor: string; body: string; createdAt: number }>(
        `SELECT id,anchor,body,created_at AS createdAt FROM artifact_comment
       WHERE artifact_id = ? AND version = ? ORDER BY created_at, rowid LIMIT ?`,
        artifactId,
        version,
        COMMENTS_PER_VERSION,
      )
      .map((row) => {
        const anchor = parseArtifactAnchor(JSON.parse(row.anchor));
        if (!anchor)
          throw new Refusal("unreadable", "Invalid stored annotation");
        return { ...row, artifactId, version, anchor };
      });
  });
}
