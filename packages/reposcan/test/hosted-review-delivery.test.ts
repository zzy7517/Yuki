import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  gitEnv,
  workspacePullRequestDetails,
  type WorkspaceOpsDeps,
} from "../src";

const target = {
  root: "/checkout",
  branch: "topic",
  scope: "s",
  delivery: true,
};
const remote = "git@github.com:team/demo.git";
const head = "a".repeat(40);
const base = "b".repeat(40);
const tip = (name: string, oid: string) => ({
  name,
  prefix: "refs/heads/",
  target: { kind: "Commit", oid },
});
const candidate = {
  headRefOid: head,
  baseRefName: "main",
  number: 7,
  url: "https://github.com/team/demo/pull/7",
  state: "OPEN",
  headRefName: target.branch,
  isDraft: false,
  isCrossRepository: false,
  isInMergeQueue: false,
};
const success = {
  kind: "CheckRun",
  name: "CI",
  status: "COMPLETED",
  conclusion: "SUCCESS",
};
const review = {
  ...candidate,
  baseRef: tip("main", base),
  isMergeQueueEnabled: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  autoMergeRequest: null,
};
const repository = {
  url: "https://github.com/Team/Demo",
  viewerPermission: "WRITE",
  isArchived: false,
  defaultBranchRef: { name: "main" },
  ref: tip("topic", head),
  open: { totalCount: 1, nodes: [candidate] },
  past: { nodes: [] },
};
const none = { totalCount: 0, nodes: [] };
const missing = { details: null, error: "unavailable" };
const json = (value: unknown) => ({ ok: true, stdout: JSON.stringify(value) });
const result = (stdout: string) => ({ ok: true, stdout, said: "" });
const git: WorkspaceOpsDeps["git"] = async (args) => {
  if (args[0] === "branch") {
    return result("topic");
  }
  if (args[0] === "remote") {
    return result(remote);
  }
  if (args.includes("status")) {
    return result(`# branch.oid ${head}\0# branch.head topic\0`);
  }
  throw new Error("Unexpected git operation");
};
function provider(
  repo: Record<string, unknown> = {},
  row: Record<string, unknown> = {},
): NonNullable<WorkspaceOpsDeps["exec"]> {
  const checks: unknown =
    "statusCheckRollup" in row ? row.statusCheckRollup : [success];
  const statusCheckRollup = Array.isArray(checks)
    ? {
        state: row.rollupState ?? "SUCCESS",
        contexts: {
          totalCount: row.checkCount ?? checks.length,
          nodes: checks,
        },
      }
    : null;
  const commits = { nodes: [{ commit: { oid: head, statusCheckRollup } }] };
  const open = { totalCount: 1, nodes: [{ ...review, commits, ...row }] };
  return async (command, args) => {
    expect(command).toBe("gh");
    expect(args.slice(0, 4)).toEqual([
      "api",
      "graphql",
      "--hostname",
      "github.com",
    ]);
    expect(args).toContain("ref=refs/heads/topic");
    expect(args).toContain("owner=team");
    expect(args.join(" ")).not.toContain("mutation");
    expect(args.join(" ")).not.toContain("baseRefOid");
    return json({ data: { repository: { ...repository, open, ...repo } } });
  };
}
const read = async (
  repo?: Record<string, unknown>,
  row?: Record<string, unknown>,
) => workspacePullRequestDetails(target, { git, exec: provider(repo, row) });

it("returns the verified GitHub binding even before publication, distinguishing a missing branch from unreadable data", async () => {
  expect(await read({ open: none, ref: null })).toEqual({
    details: null,
    delivery: {
      headSha: head,
      worktree: "clean",
      remoteSha: null,
      remoteName: "origin",
      repo: "github.com/team/demo",
      defaultBranch: "main",
      mergeReady: false,
      ciPassed: false,
      ciFailed: false,
    },
  });
  expect(await read({ open: none })).toMatchObject({
    details: null,
    delivery: { remoteSha: head },
  });
  for (const changes of [
    { ref: undefined },
    { ref: { ...repository.ref, name: "other" } },
    { defaultBranchRef: null },
    { viewerPermission: "READ" },
    { isArchived: true },
    { url: "https://another.host/team/demo" },
    { open: { totalCount: 1, nodes: [] } },
  ]) {
    expect(await read({ open: none, ...changes })).toEqual(missing);
  }
  expect(
    await workspacePullRequestDetails(target, {
      git,
      exec: async () =>
        json({
          errors: [{}],
          data: { repository: { ...repository, open: none, ref: null } },
        }),
    }),
  ).toEqual(missing);
});

it("does not select among multiple open PRs or turn a fork or mismatching identity into a create action", async () => {
  for (const nodes of [
    [candidate, { ...candidate, number: 8 }],
    [{ ...candidate, isCrossRepository: true }],
    [{ ...candidate, headRefName: "other" }],
    [{ ...candidate, number: 8 }],
    [{}],
  ]) {
    expect(await read({ open: { totalCount: nodes.length, nodes } })).toEqual(
      missing,
    );
  }
  for (const change of [
    { isCrossRepository: true },
    { headRefOid: base },
    { isDraft: undefined },
    { state: "CLOSED" },
    { baseRefName: null },
    { baseRef: tip("other", base) },
    { baseRef: { ...tip("main", base), prefix: "refs/tags/" } },
    { commits: { nodes: [{ commit: { oid: base } }] } },
    { number: 3 },
  ]) {
    expect(await read({}, change)).toEqual(missing);
  }
  expect(await read({ ref: null })).toEqual(missing);
});

it("retains the last terminal PR after the source branch was deleted", async () => {
  for (const state of ["CLOSED", "MERGED"]) {
    const row = { ...candidate, state };
    expect(
      await read({ open: none, ref: null, past: { nodes: [row] } }, row),
    ).toMatchObject({
      details: { state: state.toLowerCase(), number: 7 },
      delivery: { remoteSha: null, mergeReady: false, ciPassed: false },
    });
  }
});

it("only reports readiness for approved, clean, unqueued PRs with complete successful checks", async () => {
  expect(await read()).toMatchObject({
    details: { baseSha: base, headSha: head },
    delivery: { mergeReady: true, ciPassed: true },
  });
  for (const change of [
    { reviewDecision: undefined },
    { reviewDecision: "REVIEW_REQUIRED" },
    { mergeStateStatus: undefined },
    { mergeable: "UNKNOWN" },
    { autoMergeRequest: {} },
    { isInMergeQueue: true },
  ]) {
    expect(await read({}, change)).toMatchObject({
      delivery: { mergeReady: false, ciPassed: true },
    });
  }
});

it("requires complete, explicitly successful CI before notifying the worker", async () => {
  for (const change of [
    { isDraft: true },
    { rollupState: "PENDING" },
    { checkCount: 2 },
    { statusCheckRollup: undefined },
    { statusCheckRollup: [] },
    { statusCheckRollup: [success, {}] },
    { statusCheckRollup: Array.from({ length: 100 }, () => ({ ...success })) },
    { statusCheckRollup: [{ ...success, conclusion: "SKIPPED" }] },
    { statusCheckRollup: [{ ...success, status: "IN_PROGRESS" }] },
    {
      statusCheckRollup: [
        { kind: "StatusContext", context: "CI", state: "PENDING" },
      ],
    },
  ]) {
    expect(await read({}, change)).toMatchObject({
      delivery: { mergeReady: false, ciPassed: false },
    });
  }
});

it("only requests CI repairs for explicit failures, never for cancellations, timeouts or unknown data", async () => {
  for (const conclusion of [
    "FAILURE",
    "TIMED_OUT",
    "CANCELLED",
    "UNKNOWN",
    "ACTION_REQUIRED",
    "ERROR",
  ]) {
    expect(
      await read({}, { statusCheckRollup: [{ ...success, conclusion }] }),
    ).toMatchObject({
      delivery: {
        mergeReady: false,
        ciPassed: false,
        ciFailed: conclusion === "FAILURE",
      },
    });
  }
  expect(
    await read(
      {},
      {
        statusCheckRollup: [
          { kind: "StatusContext", context: "CI", state: "FAILURE" },
        ],
      },
    ),
  ).toMatchObject({
    delivery: { mergeReady: false, ciFailed: true },
  });
});

it("never forwards arbitrary checkout hosts or multi-address remotes to gh", async () => {
  for (const url of [
    "git@example.com:team/demo.git",
    "git@gitlab.com:team/demo.git",
    `${remote}\n${remote}`,
  ]) {
    const response = await workspacePullRequestDetails(target, {
      git: async (...args) =>
        args[0][0] === "remote" ? result(url) : git(...args),
      exec: async () => {
        throw new Error("untrusted target reached gh");
      },
    });
    expect(response).toEqual(missing);
  }
});

it("keeps the read-only checks path independent of unavailable delivery evidence", async () => {
  let requests = 0;
  const exec: NonNullable<WorkspaceOpsDeps["exec"]> = async (command, args) => {
    expect(command).toBe("gh");
    if (args[1] === "graphql") {
      requests++;
      return { ok: false, stdout: "" };
    }
    expect(args[0]).toBe("pr");
    return json(
      args[1] === "list"
        ? [candidate]
        : { ...candidate, headRefOid: undefined },
    );
  };
  expect(await workspacePullRequestDetails(target, { git, exec })).toEqual(
    missing,
  );
  expect(
    await workspacePullRequestDetails(
      { ...target, delivery: false },
      { git, exec },
    ),
  ).toMatchObject({
    details: { number: candidate.number, state: "open" },
  });
  expect(requests).toBe(1);
});

it("drops late delivery data when the checkout changes during the only GitHub query", async () => {
  let branch = target.branch;
  const exec = provider();
  const response = await workspacePullRequestDetails(target, {
    git: async (...args) =>
      args[0][0] === "branch" ? result(branch) : git(...args),
    exec: async (...args) => {
      branch = "other";
      return exec(...args);
    },
  });
  expect(response).toEqual({ details: null, error: "branch_changed" });
});

it("does not treat a local push path as a GitHub owner/repo shorthand", async () => {
  const response = await workspacePullRequestDetails(target, {
    git: async (...args) =>
      args[0].includes("--push") ? result("team/demo") : git(...args),
    exec: provider(),
  });
  expect(response).toEqual(missing);
});

it("refuses multiple push URLs and rechecks both URLs after reading GitHub", async () => {
  const other = "git@github.com:other/demo.git";
  for (const change of ["multiple", "push", "fetch", "both"]) {
    let queried = false;
    const exec = provider();
    const response = await workspacePullRequestDetails(target, {
      git: async (...args) => {
        if (args[0][0] !== "remote") {
          return git(...args);
        }
        const side = args[0].includes("--push") ? "push" : "fetch";
        if (change === "multiple" && side === "push") {
          return result(`${remote}\n${remote}`);
        }
        return result(
          queried && (change === side || change === "both") ? other : remote,
        );
      },
      exec: async (...args) => {
        queried = true;
        return exec(...args);
      },
    });
    expect(response).toEqual(missing);
    expect(queried).toBe(change !== "multiple");
  }
});

it("fingerprints staged and same-size disk changes without writing objects, hiding new files, or following links", async () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-"));
  const env = gitEnv({
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, "none"),
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  try {
    run("init", "--quiet", "-b", "topic");
    run("remote", "add", "team", remote);
    run("config", "status.showUntrackedFiles", "no");
    const file = join(root, "test file");
    writeFileSync(file, "original");
    run("add", ".");
    run(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    );
    const snapshot = async () => {
      const response = await workspacePullRequestDetails(
        { ...target, root, remoteName: "team" },
        {
          git: async (args) => result(run(...args)),
          exec: provider({ open: none, ref: null }),
        },
      );
      return response.error ? undefined : response.delivery?.worktree;
    };
    expect(await snapshot()).toBe("clean");
    writeFileSync(file, "staged");
    run("add", ".");
    writeFileSync(file, "first");
    const before = run("count-objects", "-v");
    const previous = await snapshot();
    expect(previous).toMatch(/^[a-f\d]{64}$/u);
    expect(await snapshot()).toBe(previous);
    writeFileSync(file, "later");
    const changed = await snapshot();
    expect(changed).not.toBe(previous);
    expect(run("count-objects", "-v")).toBe(before);
    writeFileSync(file, "second");
    run("add", ".");
    writeFileSync(file, "later");
    expect(await snapshot()).not.toBe(changed);
    const added = join(root, "untracked");
    writeFileSync(added, "a");
    const untracked = await snapshot();
    writeFileSync(added, "b");
    expect(await snapshot()).not.toBe(untracked);
    if (process.platform !== "win32") {
      symlinkSync(file, join(root, "link"));
      expect(await snapshot()).toBeUndefined();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
