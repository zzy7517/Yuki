import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gitEnv } from "./git";
import type { WorkspacePullRequestView } from "@yuki/client-contracts";
import { isValidBranchRef } from "./remote-git";
import {
  defaultExec,
  detectPullRequestProvider,
  parseGhPullRequests,
  parseGlabMergeRequests,
  type WorkspaceOpsDeps,
} from "./workspace-ops";

export type HostedReviewRequest = {
  root: string;
  repo: string;
  branch: string;
  create?: { base: string; title: string; body: string; draft: boolean };
};

export type HostedReviewReply =
  | { pullRequest: WorkspacePullRequestView | null }
  | {
      error:
        | "gh_auth"
        | "glab_auth"
        | "gh_missing"
        | "glab_missing"
        | "pr_lookup_failed"
        | "pr_create_failed";
    };

/** Pin list/create to the same host and project as the push. Never pass URL credentials to a CLI. */
export function reviewRepo(remote: string): string | undefined {
  const scp = /^git@([\w.-]+):(.+)$/.exec(remote);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
    if (
      !["https:", "http:", "ssh:"].includes(url.protocol) ||
      url.search ||
      url.hash
    )
      return;
    const path = url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
    if (!/^(\/[\w.-]+){2,}$/.test(path)) return;
    return (url.protocol === "ssh:" ? url.hostname : url.host) + path;
  } catch {
    return;
  }
}

/** Only a well-formed answer for this source counts as evidence of absence. */
export async function hostedReview(
  req: HostedReviewRequest,
  exec: NonNullable<WorkspaceOpsDeps["exec"]> = defaultExec,
): Promise<HostedReviewReply> {
  const { repo, branch, root, create } = req;
  if (
    reviewRepo("https://" + repo) !== repo ||
    !isValidBranchRef(branch) ||
    (create &&
      (!isValidBranchRef(create.base) ||
        create.base === branch ||
        !create.title.trim()))
  )
    return { error: "pr_lookup_failed" };
  const lab = detectPullRequestProvider("https://" + repo) === "gitlab";
  const cli = lab ? "glab" : "gh";
  const target = ["--repo", lab ? "https://" + repo : repo];
  const args = create
    ? [
        ...(lab
          ? [
              "mr",
              "create",
              "--source-branch",
              branch,
              "--target-branch",
              create.base,
              "--description-file",
              "-",
              "--yes",
              "--push=false",
            ]
          : [
              "pr",
              "create",
              "--base",
              create.base,
              "--head",
              branch,
              "--body-file",
              "-",
            ]),
        "--title",
        create.title,
        ...(create.draft ? ["--draft"] : []),
      ]
    : lab
      ? [
          "mr",
          "list",
          "--source-branch",
          branch,
          "--per-page",
          "100",
          "-F",
          "json",
        ]
      : [
          "pr",
          "list",
          "--state",
          "open",
          "--head",
          branch,
          "--limit",
          "100",
          "--json",
          "number,url,state,isDraft,title,isCrossRepository,headRefName",
        ];
  const result = await exec(cli, [...args, ...target], root, {
    timeoutMs: create ? 45_000 : 15_000,
    ...(create ? { stdin: create.body } : {}),
  });
  if (!result.ok) {
    if (result.failure === "auth")
      return { error: lab ? "glab_auth" : "gh_auth" };
    if (result.failure === "missing")
      return { error: lab ? "glab_missing" : "gh_missing" };
    return { error: create ? "pr_create_failed" : "pr_lookup_failed" };
  }
  const prefix = repo + (lab ? "/-/merge_requests/" : "/pull/");
  const numberOf = (url: string) => {
    const path = url.replace(/^https?:\/\//, "");
    if (!path.toLowerCase().startsWith(prefix.toLowerCase())) return;
    const id = path.slice(prefix.length);
    if (/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
      return Number(id);
    return;
  };
  if (create) {
    for (const url of result.stdout.split(/\s+/)) {
      if (!/^https?:\/\//.test(url)) continue;
      const number = numberOf(url);
      if (number)
        return {
          pullRequest: {
            number,
            url,
            title: create.title,
            state: create.draft ? "draft" : "open",
          },
        };
    }
    return { error: "pr_create_failed" };
  }
  const failed = { error: "pr_lookup_failed" } as const;
  let rows: unknown;
  try {
    rows = JSON.parse(result.stdout);
  } catch {
    return failed;
  }
  if (!Array.isArray(rows)) return failed;
  for (const row of rows) {
    if (
      !row ||
      typeof row !== "object" ||
      (lab ? row.source_branch : row.headRefName) !== branch
    )
      return failed;
    if (lab) {
      if (
        !Number.isInteger(row.source_project_id) ||
        !Number.isInteger(row.target_project_id)
      )
        return failed;
      if (row.source_project_id !== row.target_project_id) continue;
    } else {
      if (typeof row.isCrossRepository !== "boolean") return failed;
      if (row.isCrossRepository) continue;
    }
    const pr = (lab ? parseGlabMergeRequests : parseGhPullRequests)(
      JSON.stringify([row]),
    );
    if (
      !pr ||
      numberOf(pr.url) !== pr.number ||
      (pr.state !== "open" && pr.state !== "draft")
    )
      return failed;
    return { pullRequest: pr };
  }
  return rows.length >= 100 ? failed : { pullRequest: null };
}

/** Resolve only regular blobs in an immutable tree. Git cannot descend through a
 * symlink blob, and cat-file reads the object id, never a checkout path. */
export async function reviewTemplate(
  git: (args: string[]) => Promise<string>,
  tree: string,
  gitlab: boolean,
): Promise<string> {
  const paths = gitlab
    ? [
        ".gitlab/merge_request_templates/Default.md",
        ".gitlab/merge_request_templates/default.md",
      ]
    : [".github/", "", "docs/"].flatMap((prefix) =>
        ["pull_request_template.md", "PULL_REQUEST_TEMPLATE.md"].map(
          (name) => prefix + name,
        ),
      );
  const entries = (
    await git(["ls-tree", "--full-tree", "-l", "-z", tree, "--", ...paths])
  ).split("\0");
  for (const path of paths) {
    const entry = entries.find((line) => line.endsWith("\t" + path));
    const match = /^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)\t/.exec(
      entry ?? "",
    );
    if (!match?.[1] || Number(match[2]) > 32_768) continue;
    const template = await git(["cat-file", "blob", match[1]]);
    if (!template.includes("\0") && template.trim()) return template.trim();
  }
  return "";
}

/** Predict commitAll's tree, including untracked files, Git filters, modes and
 * symlinks. Neither the index nor new blobs belong in the user's repo on preview. */
export async function reviewTree(
  root: string,
  git = "git",
  environment = process.env,
): Promise<string> {
  const env = gitEnv(environment);
  const run = async (...args: string[]) =>
    (
      await promisify(execFile)(git, ["--no-replace-objects", ...args], {
        cwd: root,
        env,
        timeout: 30_000,
        windowsHide: true,
      })
    ).stdout.trimEnd();
  const path = (name: string) =>
    run("rev-parse", "--path-format=absolute", "--git-path", name);
  const [index, objects] = await Promise.all([path("index"), path("objects")]);
  const dir = await mkdtemp(join(tmpdir(), "yuki-review-"));
  try {
    env.GIT_INDEX_FILE = join(dir, "index");
    env.GIT_OBJECT_DIRECTORY = join(dir, "objects");
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    await mkdir(env.GIT_OBJECT_DIRECTORY);
    await copyFile(index, env.GIT_INDEX_FILE);
    // Preview must not fire a repository's post-index-change hook.
    await run("-c", "core.hooksPath=" + dir, "add", "-A");
    return await run("-c", "core.hooksPath=" + dir, "write-tree");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
