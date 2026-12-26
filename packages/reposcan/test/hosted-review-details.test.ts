import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  gitEnv,
  workspacePullRequestDetails,
  type WorkspaceOpsDeps,
} from "../src";
import { defaultExec } from "../src/workspace-ops";

const target = { root: "/checkout", branch: "topic", scope: "s" };
const pr = {
  number: 7,
  url: "https://github.com/team/demo/pull/7",
  headRefName: target.branch,
  isCrossRepository: false,
  state: "OPEN",
  isDraft: false,
  title: "New feature",
};
const git: WorkspaceOpsDeps["git"] = async (args) => ({
  ok: true,
  stdout: args[0] === "branch" ? target.branch : "git@github.com:team/demo.git",
  said: "",
});
const json = (value: unknown) => ({ ok: true, stdout: JSON.stringify(value) });
const unavailable = { details: null, error: "unavailable" };

it("invalidates a review when the checkout switches branches during the provider call", async () => {
  let branch = target.branch;
  const reply = await workspacePullRequestDetails(target, {
    git: async (...args) =>
      args[0][0] === "branch"
        ? { ok: true, stdout: branch, said: "" }
        : git(...args),
    exec: async (_, args) => {
      if (args[1] === "list") {
        return json([pr]);
      }
      branch = "other";
      return json(pr);
    },
  });
  expect(reply).toEqual({ details: null, error: "branch_changed" });
});

it("keeps unresolved renames and invalid identities distinct from an empty list", async () => {
  for (const candidate of [
    {},
    { ...pr, isCrossRepository: undefined },
    { ...pr, url: "https://github.com/team/renamed/pull/7" },
  ]) {
    const reply = await workspacePullRequestDetails(target, {
      git,
      exec: async (_, args) =>
        args[0] === "repo" ? { ok: false, stdout: "" } : json([candidate]),
    });
    expect(reply).toEqual(unavailable);
  }
});

it("does not claim nonblocking checks block merging or mistake missing data for pending or empty", async () => {
  const reply = await workspacePullRequestDetails(target, {
    git,
    exec: async (_, args) =>
      json(
        args[1] === "list"
          ? [pr]
          : {
              ...pr,
              mergeable: "MERGEABLE",
              mergeStateStatus: "UNSTABLE",
              statusCheckRollup: [
                { name: "test", status: "COMPLETED", conclusion: "" },
              ],
              comments: null,
              reviews: [],
            },
      ),
  });
  expect(reply.details).toMatchObject({
    mergeState: "unknown",
    checksTruncated: true,
  });
  expect(reply.details?.checks).toEqual([]);
  expect(reply.details?.comments).toBeUndefined();
});

it("an explicit read can inspect the latest closed PR even on main", async () => {
  const closed = {
    ...pr,
    state: "CLOSED",
    headRefName: "main",
    baseRefOid: "a".repeat(40),
    headRefOid: "b".repeat(40),
  };
  const commands: string[] = [];
  const reply = await workspacePullRequestDetails(
    { ...target, branch: "main" },
    {
      git: async (...args) =>
        args[0][0] === "branch"
          ? { ok: true, stdout: "main", said: "" }
          : git(...args),
      exec: async (command, args) => {
        commands.push(command);
        return json(args[1] === "list" ? [closed] : closed);
      },
    },
  );
  expect(reply.details).toMatchObject({ number: 7, state: "closed" });
  expect(commands).not.toContain("git");
});

it("queries only the matched PR on the confirmed renamed project and combines checks and discussion", async () => {
  const start = "2026-12-26T08:49:48Z";
  const end = "2026-12-26T08:51:59Z";
  const url = "https://github.com/team/demo/actions/runs/321";
  const reply = await workspacePullRequestDetails(target, {
    git: async (args) => ({
      ok: true,
      stdout: args[0] === "branch" ? "topic" : "git@github.com:team/old.git",
      said: "",
    }),
    exec: async (command, args) => {
      expect(command).toBe("gh");
      if (args[0] === "repo") {
        return json({ url: "https://github.com/team/demo" });
      }
      if (args[1] === "list") {
        expect(args.join(" ")).not.toContain("statusCheckRollup");
        return json([
          pr,
          {
            ...pr,
            state: "MERGED",
            number: 8,
            url: "https://github.com/team/demo/pull/8",
          },
        ]);
      }
      expect(args.slice(0, 3)).toEqual(["pr", "view", "7"]);
      expect(args[args.indexOf("--repo") + 1]).toBe("github.com/team/demo");
      expect(args[args.indexOf("--json") + 1]).toContain("statusCheckRollup");
      return json({
        ...pr,
        mergeStateStatus: "BLOCKED",
        mergeable: "MERGEABLE",
        updatedAt: end,
        baseRefName: "main",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "Host tests (2/4)",
            status: "COMPLETED",
            conclusion: "FAILURE",
            startedAt: start,
            completedAt: end,
            detailsUrl: url,
          },
          {
            __typename: "StatusContext",
            context: "Docs",
            state: "SUCCESS",
            targetUrl: "https://ci.example/status",
          },
          {
            name: "Waiting",
            status: "IN_PROGRESS",
            conclusion: "",
            completedAt: "0001-01-01T00:00:00Z",
            detailsUrl: "file:///tmp/test",
          },
          { name: "Optional", status: "COMPLETED", conclusion: "SKIPPED" },
        ],
        comments: [
          {
            author: { login: "amy" },
            body: "Hello",
            createdAt: start,
            url: `${pr.url}#issuecomment-123`,
          },
        ],
        reviews: [
          {
            author: { login: "jim" },
            body: " Looks good ",
            submittedAt: end,
            url: "data:text/plain,untrusted",
          },
          { body: "" },
        ],
      });
    },
  });
  expect(reply.details).toMatchObject({
    title: pr.title,
    number: 7,
    mergeState: "blocked",
    baseBranch: "main",
    updatedAt: end,
  });
  expect(reply.details?.checks).toEqual([
    {
      name: "Host tests (2/4)",
      state: "failed",
      startedAt: start,
      completedAt: end,
      url,
    },
    { name: "Docs", state: "passed", url: "https://ci.example/status" },
    { name: "Waiting", state: "pending" },
    { name: "Optional", state: "skipped" },
  ]);
  expect(reply.details?.comments).toEqual([
    { author: "jim", body: "Looks good", createdAt: end },
    {
      author: "amy",
      body: "Hello",
      createdAt: start,
      url: `${pr.url}#issuecomment-123`,
    },
  ]);
});

it("distinguishes an empty list from failed reads and never queries stale bindings", async () => {
  for (const ok of [true, false]) {
    const reply = await workspacePullRequestDetails(target, {
      git: async (...args) =>
        args[0][0] === "remote"
          ? { ok: ok && args[0].length === 1, stdout: "", said: "" }
          : git(...args),
    });
    expect(reply).toEqual(ok ? { details: null } : unavailable);
  }
  for (const args of [
    { ...target, branch: "old" },
    { ...target, canonicalKey: "github.com/team/other" },
  ]) {
    expect(
      await workspacePullRequestDetails(args, {
        git,
        exec: async () => {
          throw new Error("an unrelated branch/project reached gh");
        },
      }),
    ).toEqual(
      args.branch === "old"
        ? { details: null, error: "branch_changed" }
        : unavailable,
    );
  }
  expect(
    await workspacePullRequestDetails(target, {
      git,
      exec: async () => json([]),
    }),
  ).toEqual({ details: null });
  for (const failure of [
    { ok: false, stdout: "" },
    { ok: true, stdout: "bad json" },
  ]) {
    expect(
      await workspacePullRequestDetails(target, {
        git,
        exec: async () => failure,
      }),
    ).toEqual(unavailable);
  }
});

it("revalidates the repository, number, source and branch returned by pr view", async () => {
  for (const change of [
    { isCrossRepository: true },
    { headRefName: "other" },
    { url: "https://example.org/team/demo/pull/7" },
    { url: "https://github.com/other/demo/pull/7" },
    { number: 8, url: "https://github.com/team/demo/pull/8" },
  ]) {
    expect(
      await workspacePullRequestDetails(target, {
        git,
        exec: async (_, args) =>
          json(args[1] === "list" ? [pr] : { ...pr, ...change }),
      }),
    ).toEqual(unavailable);
  }
});

it("bounds checks and comment previews and leaves missing Git data unknown", async () => {
  const reply = await workspacePullRequestDetails(target, {
    git,
    exec: async (command, args) => {
      if (command === "git") {
        return { ok: false, stdout: "" };
      }
      if (args[1] === "list") {
        return json([pr]);
      }
      return json({
        ...pr,
        mergeable: "CONFLICTING",
        baseRefOid: "a".repeat(40),
        headRefOid: "b".repeat(40),
        statusCheckRollup: Array.from({ length: 115 }, (_, i) => ({
          name: `CI ${i}`,
          conclusion: "TIMED_OUT",
        })),
        comments: Array.from({ length: 40 }, () => ({
          author: { login: "a" },
          body: "x".repeat(3000),
        })),
      });
    },
  });
  expect(reply.details).toMatchObject({
    mergeState: "conflicting",
    commentsTruncated: true,
    checksTruncated: true,
  });
  expect(reply.details?.comments).toHaveLength(30);
  expect(reply.details?.comments?.[0]?.body).toHaveLength(2000);
  expect(reply.details?.checks).toHaveLength(100);
  expect(reply.details?.checks?.[0]?.state).toBe("failed");
  expect(reply.details?.behind).toBeUndefined();
  expect(reply.details?.conflictFiles).toBeUndefined();
});

it("maps a GitLab pipeline without mistaking the MR diff base for today's target branch", async () => {
  const mr = {
    iid: 6,
    state: "opened",
    source_branch: "topic",
    source_project_id: 4,
    target_project_id: 4,
    web_url: "https://gitlab.com/team/sub/repo/-/merge_requests/6",
  };
  const reply = await workspacePullRequestDetails(target, {
    git: async (args) => ({
      ok: true,
      stdout:
        args[0] === "branch" ? "topic" : "git@gitlab.com:team/sub/repo.git",
      said: "",
    }),
    exec: async (command, args) => {
      expect(command).toBe("glab");
      if (args[1] === "list") {
        return json([mr]);
      }
      expect(args.slice(0, 3)).toEqual(["mr", "view", "6"]);
      return json({
        ...mr,
        target_branch: "main",
        sha: "b".repeat(40),
        diff_refs: { base_sha: "a".repeat(40) },
        detailed_merge_status: "mergeable",
        head_pipeline: {
          status: "success",
          web_url: "https://gitlab.com/team/sub/repo/-/pipelines/2",
        },
      });
    },
  });
  expect(reply.details).toMatchObject({
    mergeState: "mergeable",
    baseBranch: "main",
    headSha: "b".repeat(40),
    checks: [
      {
        state: "passed",
        url: "https://gitlab.com/team/sub/repo/-/pipelines/2",
      },
    ],
  });
  expect(reply.details?.baseSha).toBeUndefined();
  expect(reply.details?.comments).toBeUndefined();
  const broken = await workspacePullRequestDetails(target, {
    git: async (args) => ({
      ok: true,
      stdout:
        args[0] === "branch" ? "topic" : "git@gitlab.com:team/sub/repo.git",
      said: "",
    }),
    exec: async (_, args) =>
      json(
        args[1] === "list"
          ? [mr]
          : { ...mr, detailed_merge_status: "broken_status" },
      ),
  });
  expect(broken.details?.mergeState).toBe("unknown");
});

const githubRef = (sha: string, branch = "main") =>
  json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } });

it("compares with the current target tip when GitHub still reports the older PR base", async () => {
  const old = "6af3e8460ad314691bbcc95aa012dbce17de0d27";
  const current = "710d97663d03bea968dae26528aa65594c6fa161";
  const branch = "release/v1#2";
  const head = "913d48635453fec838bbf6148ccbead06edd235e";
  for (const [ref, expected] of [
    [githubRef(current, branch), current],
    [githubRef(current, "another"), undefined],
    [{ ok: false, stdout: "" }, undefined],
    [{ ok: true, stdout: "bad json" }, undefined],
  ] as const) {
    const queries: string[][] = [];
    const reply = await workspacePullRequestDetails(target, {
      git,
      exec: async (command, args) => {
        if (command === "git") {
          return { ok: false, stdout: "" };
        }
        if (args[0] === "api") {
          queries.push([...args]);
          return ref;
        }
        return json(
          args[1] === "list"
            ? [pr]
            : {
                ...pr,
                headRefOid: head,
                baseRefName: branch,
                baseRefOid: old,
                mergeStateStatus: "DIRTY",
              },
        );
      },
    });
    expect(queries).toEqual([
      [
        "api",
        "--hostname",
        "github.com",
        "repos/team/demo/git/ref/heads/release/v1%232",
      ],
    ]);
    expect(reply.details?.mergeState).toBe("conflicting");
    expect(reply.details?.baseSha).toBe(expected);
  }
});

it("retries incomplete previews and only reuses verified Git comparisons for the same checkout and commit pair", async () => {
  const row = {
    ...pr,
    mergeStateStatus: "DIRTY",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    baseRefOid: "b".repeat(40),
  };
  const files = Array.from({ length: 101 }, (_, i) => `file-${i}.ts`);
  const output = ["c".repeat(40), ...files, ""].join("\0");
  let merges = 0;
  let counts = 0;
  const exec: NonNullable<WorkspaceOpsDeps["exec"]> = async (command, args) => {
    if (command === "gh") {
      if (args[0] === "api") {
        return githubRef(row.baseRefOid);
      }
      return json(args[1] === "list" ? [pr] : row);
    }
    switch (args[0] ?? "") {
      case "rev-parse":
        return { ok: true, stdout: `false\n${join(tmpdir(), "objects")}\n` };
      case "rev-list":
        return { ok: true, stdout: String(++counts) };
      case "init":
        return { ok: true, stdout: "" };
      case "merge-tree":
        return { ok: ++merges > 1, stdout: output };
      default:
        throw new Error(`unexpected command ${args.join(" ")}`);
    }
  };
  const read = async (root = target.root, run = exec) => {
    const reply = await workspacePullRequestDetails(
      { ...target, root },
      { git, exec: run },
    );
    return reply.details;
  };
  const failed = await read();
  expect(failed?.conflictFiles).toBeUndefined();
  const preview = {
    behind: 2,
    conflictFiles: files.slice(0, 100),
    conflictFilesTruncated: true,
  };
  expect(await read()).toMatchObject(preview);
  row.title = "New title";
  expect(await read()).toMatchObject({ ...preview, title: row.title });
  expect(merges).toBe(2);
  row.mergeStateStatus = "CLEAN";
  const clean = await read();
  expect(clean?.conflictFiles).toBeUndefined();
  expect(await read()).toMatchObject({ behind: 3 });
  row.mergeStateStatus = "DIRTY";
  row.headRefOid = "d".repeat(40);
  expect(await read()).toMatchObject({ behind: 4 });
  row.baseRefOid = "e".repeat(40);
  expect(await read()).toMatchObject({ behind: 5 });
  expect(await read("/another")).toMatchObject({ behind: 6 });
  expect(
    await read(target.root, async (...args) => exec(...args)),
  ).toMatchObject({ behind: 7 });
});

it("computes the exact hosted conflict in a linked worktree without writing to its object store or editing files", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr preview "));
  const worktree = join(root, "worktree");
  const env = gitEnv({
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, "empty"),
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const run = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      {
        cwd: root,
        env,
        encoding: "utf8",
      },
    ).trim();
  try {
    run("init", "--quiet", "--initial-branch=main");
    // An automatic local merge driver must never run in a read-only hosted preview.
    run("config", "merge.local.driver", "true");
    writeFileSync(join(root, ".gitattributes"), "* merge=local\n");
    run("add", ".gitattributes");
    const path = "file with space";
    const commit = (text: string) => {
      writeFileSync(join(root, path), text);
      run("add", path);
      run("commit", "--quiet", "-m", text);
      return run("rev-parse", "HEAD");
    };
    const staleBase = commit("common");
    run("branch", "topic");
    const baseRefOid = commit("main change");
    run("switch", "--quiet", "-c", "feature", "topic");
    const headRefOid = commit("independent change");
    run("worktree", "add", "--quiet", worktree, "topic");
    writeFileSync(join(worktree, path), "unsaved");
    const before = run("count-objects", "-v");
    const reply = await workspacePullRequestDetails(
      { ...target, root: worktree },
      {
        git,
        exec: async (command, args, cwd, options) => {
          if (command === "git") {
            return defaultExec(command, args, cwd, options, env);
          }
          if (args[0] === "api") {
            return githubRef(baseRefOid);
          }
          return json(
            args[1] === "list"
              ? [pr]
              : {
                  ...pr,
                  headRefOid,
                  baseRefName: "main",
                  baseRefOid: staleBase,
                  mergeStateStatus: "DIRTY",
                },
          );
        },
      },
    );
    expect(reply.details).toMatchObject({
      behind: 1,
      conflictFiles: [path],
      mergeState: "conflicting",
    });
    expect(run("count-objects", "-v")).toBe(before);
    expect(readFileSync(join(worktree, path), "utf8")).toBe("unsaved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
