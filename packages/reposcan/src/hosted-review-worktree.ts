import { createHash } from "node:crypto";
import type { ReviewTarget } from "./hosted-review";
import { oid } from "./hosted-review-details";
import { readWorkspaceArtifactLocal } from "./workspace-artifact";
import { validWorkspacePath } from "./workspace-file";
import type { WorkspaceOpsDeps } from "./workspace-types";

// Porcelain v2 records include index blob IDs and modes. The disk bytes are
// still needed for partially staged files and for untracked files.
const tracked =
  /^1 [MAD.T]{2} N\.\.\. [0-7]{6} [0-7]{6} (000000|100644|100755) ([a-f\d]+) ([a-f\d]+) (.+)$/su;

export async function deliveryWorktree(
  target: ReviewTarget,
  git: WorkspaceOpsDeps["git"],
): Promise<{ headSha: string; worktree: string } | null> {
  const status = await git(
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--no-renames",
      "--no-ahead-behind",
      "--ignore-submodules=none",
      "--untracked-files=all",
    ],
    target.root,
    "checking the delivery workspace",
    { limitMs: 5000 },
  );
  if (
    !status.ok ||
    !status.stdout.endsWith("\0") ||
    status.stdout.includes("\uFFFD")
  ) {
    return null;
  }
  const records = status.stdout.slice(0, -1).split("\0");
  const headSha = records
    .find((line) => line.startsWith("# branch.oid "))
    ?.slice(13);
  if (!oid(headSha) || !records.includes(`# branch.head ${target.branch}`)) {
    return null;
  }
  const changes = records.filter((line) => !line.startsWith("# "));
  if (changes.length === 0) {
    return { headSha, worktree: "clean" };
  }
  // A partial digest cannot authorize publication. Never follow symlinks, read
  // special files, or run filters via git add/hash-object on the caller's index.
  if (changes.length > 1000) {
    return null;
  }
  let remaining = 64 * 1024 * 1024;
  const hash = createHash("sha256");
  for (const change of changes) {
    hash.update(change).update("\0");
    const match = tracked.exec(change);
    const path = change.startsWith("? ") ? change.slice(2) : match?.[4];
    if (path === undefined || !validWorkspacePath(path)) {
      return null;
    }
    if (match && (!oid(match[2]) || !oid(match[3]))) {
      return null;
    }
    if (match?.[1] === "000000") {
      continue;
    }
    const file = await readWorkspaceArtifactLocal(
      target.root,
      path,
      remaining,
    ).catch(() => null);
    if (!file) {
      return null;
    }
    remaining -= file.bytes.length;
    hash.update(String(file.bytes.length)).update("\0").update(file.bytes);
  }
  return { headSha, worktree: hash.digest("hex") };
}
