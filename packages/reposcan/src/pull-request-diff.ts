import type { WorkspaceDiffView } from "@yuki/client-contracts";
import { isList, isRecord } from "@yuki/json";
import { defaultExec, linkedReview } from "./hosted-review";
import { reviewJson } from "./hosted-review-details";
import { readDiffOutput } from "./workspace-diff-output";
import { validWorkspacePath } from "./workspace-file";
import { CHANGES_MAX } from "./workspace-output";
import type {
  WorkspaceOpsDeps,
  WorkspacePullRequestDiffRequest,
  WorkspacePullRequestDiffReply,
} from "./workspace-types";

// Bound the serialized reply just as for a workspace batch, including JSON escapes.
const MAX_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 100;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu;

function revision(
  value: unknown,
  url: string,
  lab: boolean,
  number: number,
): { headSha: string; baseSha: string; count: number | undefined } | undefined {
  if (!isRecord(value) || (lab ? value.iid : value.number) !== number) {
    return undefined;
  }
  const canonical = lab ? value.web_url : value.html_url;
  if (typeof canonical !== "string" || linkedReview(canonical)?.url !== url) {
    return undefined;
  }
  const headSha = lab
    ? isRecord(value.diff_refs) && value.diff_refs.head_sha
    : isRecord(value.head) && value.head.sha;
  const baseSha = lab
    ? isRecord(value.diff_refs) && value.diff_refs.base_sha
    : isRecord(value.base) && value.base.sha;
  if (
    typeof headSha !== "string" ||
    typeof baseSha !== "string" ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha)
  ) {
    return undefined;
  }
  const raw = lab ? value.changes_count : value.changed_files;
  const parsed =
    typeof raw === "string" && /^\d+$/u.test(raw) ? Number(raw) : raw;
  const count =
    typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0
      ? parsed
      : undefined;
  return { headSha, baseSha, count };
}

function fileDiff(row: unknown, lab: boolean): WorkspaceDiffView | undefined {
  if (!isRecord(row)) {
    return undefined;
  }
  const path = lab ? row.new_path : row.filename;
  if (typeof path !== "string" || !validWorkspacePath(path)) {
    return undefined;
  }
  const previous = lab ? row.old_path : row.previous_filename;
  const patch = lab ? row.diff : row.patch;
  // Provider patches contain hunk bodies only. Use provider fields for identity and change kind.
  const diff = readDiffOutput(
    path,
    typeof patch === "string" ? patch : "",
    "patch",
  );
  if (!diff) {
    return undefined;
  }
  if (row.status === "renamed" || row.renamed_file === true) {
    if (typeof previous !== "string" || !validWorkspacePath(previous)) {
      return undefined;
    }
    diff.change = "renamed";
    diff.from = previous;
  } else if (row.status === "removed" || row.deleted_file === true) {
    diff.change = "deleted";
  } else if (row.status === "added" || row.new_file === true) {
    diff.change = "added";
  }
  const missing = typeof patch !== "string" || !patch.trim();
  const metadataOnly =
    diff.change === "renamed" && row.additions === 0 && row.deletions === 0;
  diff.truncated ||=
    row.too_large === true ||
    row.collapsed === true ||
    (missing && !metadataOnly) ||
    (!missing && diff.hunks.length === 0) ||
    (!lab && (row.additions !== diff.plus || row.deletions !== diff.minus)) ||
    diff.hunks.some(
      (hunk) =>
        hunk.oldLines !==
          hunk.lines.filter((line) => line.kind !== "add").length ||
        hunk.newLines !==
          hunk.lines.filter((line) => line.kind !== "del").length,
    );
  return diff;
}

/** Read on the selected machine with its CLI credentials. Never fetch or check out an untrusted ref. */
export async function workspacePullRequestDiff(
  req: WorkspacePullRequestDiffRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestDiffReply> {
  const link = linkedReview(req.url);
  if (
    !link ||
    link.url !== req.url ||
    link.host !== (link.lab ? "gitlab.com" : "github.com")
  ) {
    return { error: "unsupported" };
  }
  const { url, repo, host, number, lab } = link;
  const project = repo.slice(host.length + 1);
  const endpoint = lab
    ? `projects/${encodeURIComponent(project)}/merge_requests/${number}`
    : `repos/${project}/pulls/${number}`;
  const exec = deps.exec ?? defaultExec;
  // The remote RPC has a 35s deadline including the final revision check.
  const deadline = Date.now() + 30_000;
  const get = async (suffix = ""): Promise<unknown> => {
    const timeoutMs = Math.max(1, Math.min(10_000, deadline - Date.now()));
    const response = await exec(
      lab ? "glab" : "gh",
      ["api", "--hostname", host, endpoint + suffix],
      req.root,
      { timeoutMs, maxBuffer: 8 * 1024 * 1024 },
    );
    return reviewJson(response);
  };
  const before = revision(await get(), url, lab, number);
  if (!before) {
    return { error: "unavailable" };
  }
  const { headSha, baseSha, count } = before;
  const diffs: WorkspaceDiffView[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let truncated = false;
  const path = `/${lab ? "diffs" : "files"}?per_page=${PAGE_SIZE}`;
  for (let page = 1; page <= CHANGES_MAX / PAGE_SIZE; page++) {
    const files = await get(page === 1 ? path : `${path}&page=${page}`);
    if (!isList(files) || files.length > PAGE_SIZE) {
      return { error: "unavailable" };
    }
    for (const item of files) {
      const view = fileDiff(item, lab);
      if (!view || seen.has(view.path)) {
        truncated = true;
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(view)) + 1;
      if (bytes > MAX_BYTES) {
        truncated = true;
        break;
      }
      truncated ||= view.truncated || view.binary;
      seen.add(view.path);
      diffs.push(view);
    }
    if (
      files.length < PAGE_SIZE ||
      bytes > MAX_BYTES ||
      (count !== undefined && page * PAGE_SIZE >= count) ||
      Date.now() >= deadline - 2000
    ) {
      break;
    }
  }
  const after = revision(await get(), url, lab, number);
  if (!after) {
    return { error: "unavailable" };
  }
  if (
    headSha !== after.headSha ||
    baseSha !== after.baseSha ||
    count !== after.count
  ) {
    return { error: "changed" };
  }
  truncated ||= count !== diffs.length;
  if (diffs.length === 0 && truncated) {
    return { error: bytes > MAX_BYTES ? "too_large" : "unavailable" };
  }
  return { url, headSha, baseSha, diffs, truncated };
}
