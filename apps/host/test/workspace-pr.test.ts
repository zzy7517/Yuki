import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import {
  reviewTree,
  type HostedReviewRequest,
  type HostedReviewReply,
} from "@yuki/reposcan/hosted-review";
import type { Machine } from "../src/machine-work";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { gitHere } from "../src/tasks/workspace";

let root: string;
let work: string;
let remote: string;
const gitAt = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const git = (...args: string[]) => gitAt(work, ...args);
const pr = {
  number: 32,
  url: "https://github.com/team/demo/pull/32",
  state: "open" as const,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-pr-"));
  work = join(root, "checkout");
  remote = join(root, "origin.git");
  gitAt(root, "init", "--bare", "-b", "main", remote);
  gitAt(root, "init", "-b", "main", work);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("remote", "add", "origin", remote);
  mkdirSync(join(work, ".github"));
  writeFileSync(join(work, ".github/pull_request_template.md"), "## Test plan");
  writeFileSync(join(work, "file"), "first\n");
  git("add", ".");
  git("commit", "-m", "Initial");
  git("push", "origin", "main");
  git("checkout", "-b", "topic");
  writeFileSync(join(work, "file"), "second\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function panel(machineId = "local", baseBranch?: string, withModel = true) {
  let remoteName = "origin";
  let projectBranch: string | null = null;
  let localProject = false;
  let bound = true;
  let canonicalKey = "github.com/team/demo";
  let fetchUrl = "git@github.com:team/demo.git\n";
  let pushUrl = fetchUrl;
  const ask = gitHere("git").ask;
  const calls: string[][] = [];
  const run = vi.fn(
    async (input: HostedReviewRequest): Promise<HostedReviewReply> => ({
      pullRequest: input.create ? pr : null,
    }),
  );
  const generate = vi.fn(
    async (_prompt: string): Promise<string | undefined> =>
      JSON.stringify({ title: "Generated title", body: "Generated text" }),
  );
  const checkpoint = vi.fn(async () => undefined);
  const badge = vi.fn(
    async (): Promise<{
      pullRequest: typeof pr | null;
      canCreate?: boolean;
    }> => ({
      pullRequest: null,
    }),
  );
  const machine = {
    git: (
      args: readonly string[],
      cwd: string,
      what: string,
      timeout?: number,
    ) => {
      calls.push([...args]);
      // The hosted identity is synthetic. Every git network operation uses the local bare remote.
      if (args.includes("get-url"))
        return Promise.resolve({
          ok: true,
          stdout: args.includes("--push") ? pushUrl : fetchUrl,
        });
      return ask(args, cwd, what, timeout);
    },
    reviewTree,
    hostedReview: run,
    checkpoint,
    workspacePullRequest: badge,
  } as unknown as Machine;
  const workspace = new TaskWorkspace({
    primaryId: "local",
    machineOf: (id) => {
      expect(id).toBe(machineId);
      return machine;
    },
    warn: () => undefined,
    tasks: () => [
      {
        id: "task",
        projectId: "p",
        ...(baseBranch ? { baseBranch } : {}),
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "dir", path: work }],
      },
    ],
    projects: () => [
      {
        id: "p",
        mode: localProject ? "local" : "git",
        machineId,
        directories: [
          {
            id: "dir",
            path: work,
            machineId,
            defaultBranch: localProject ? projectBranch : null,
            gitDefaultBranch: "stale",
          },
        ],
        repos: [{ id: "repo", canonicalKey, defaultBranch: projectBranch }],
        checkouts:
          localProject || !bound
            ? []
            : [
                {
                  repoId: "repo",
                  remoteName,
                  directory: { id: "dir", path: work, machineId },
                },
              ],
      },
    ],
    reviewContext: () => ({
      title: "Update file",
      description: "Goal and acceptance",
      report: "Verified",
      review: "Review summary",
      ...(withModel ? { generate } : {}),
    }),
  });
  const create = () =>
    workspace.createPullRequest("task", "dir", {
      autoCommit: true,
      draft: true,
    });
  return {
    workspace,
    create,
    run,
    calls,
    checkpoint,
    generate,
    badge,
    setDefault: (branch: string | null, local = false) => {
      projectBranch = branch;
      localProject = local;
    },
    unbind: () => {
      bound = false;
    },
    setRepo: (key: string) => {
      canonicalKey = key;
    },
    setRemote: (name: string) => {
      remoteName = name;
    },
    useGitLab: () => {
      canonicalKey = "gitlab.com/team/demo";
      fetchUrl = pushUrl = "git@gitlab.com:team/demo.git";
    },
    setPushUrl: (url: string) => {
      pushUrl = url;
    },
  };
}

it.each(["local", "ssh-1"])(
  "commits, sets upstream and binds the recovered PR without a second write on %s",
  async (id) => {
    const { workspace, run, create, generate, checkpoint } = panel(id);
    await workspace.pullRequest("task", "dir", { branch: "topic" });
    run
      .mockResolvedValueOnce({ pullRequest: null })
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ pullRequest: pr });
    expect(await create()).toMatchObject({ pullRequest: pr, branch: "topic" });
    expect(git("log", "-1", "--format=%s")).toBe("Update file");
    expect(git("rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/topic");
    expect(gitAt(remote, "rev-parse", "topic")).toBe(git("rev-parse", "HEAD"));
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(run.mock.calls.map(([r]) => Boolean(r.create))).toEqual([
      false,
      true,
      false,
    ]);
    expect(run.mock.calls[1]?.[0]).toMatchObject({
      root: work,
      repo: "github.com/team/demo",
      create: {
        title: "Generated title",
        draft: true,
        body: "Generated text",
      },
    });
    for (const word of [
      "## Test plan",
      "Goal and acceptance",
      "Verified",
      "Review summary",
      "+second",
      "Update file",
    ])
      expect(generate.mock.calls[0]?.[0]).toContain(word);
    expect(
      (await workspace.pullRequest("task", "dir", { branch: "topic" }))
        .pullRequest,
    ).toEqual(pr);
  },
);
it("fails closed on lookup failure, binds existing before mutations, and refuses implicit commit", async () => {
  const { workspace, create, run, calls } = panel();
  run
    .mockResolvedValueOnce({ error: "gh_auth" })
    .mockResolvedValueOnce({ pullRequest: pr });
  await expect(create()).rejects.toMatchObject({
    problem: { code: "gh_auth" },
  });
  expect(await create()).toMatchObject({ existing: true, pullRequest: pr });
  await expect(
    workspace.createPullRequest("task", "dir"),
  ).rejects.toMatchObject({ problem: { code: "dirty_workspace" } });
  expect(
    calls.some((args) => args.includes("push") || args.includes("add")),
  ).toBe(false);
  expect(git("status", "--porcelain")).toBe("M file");
});
it("refuses default branches, detached HEAD, conflicts, stale panels and unsafe bases", async () => {
  const { workspace, create, run } = panel();
  await expect(
    workspace.createPullRequest("task", "dir", { branch: "old" }),
  ).rejects.toMatchObject({ problem: { code: "branch_changed" } });
  await expect(
    workspace.createPullRequest("task", "dir", { base: "--all" }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });
  git("commit", "-am", "topic");
  git("checkout", "--detach");
  await expect(create()).rejects.toMatchObject({
    problem: { code: "detached_head" },
  });
  git("checkout", "main");
  await expect(create()).rejects.toMatchObject({
    problem: { code: "default_branch" },
  });
  writeFileSync(join(work, "file"), "different\n");
  git("commit", "-am", "other");
  git("checkout", "topic");
  expect(() => git("merge", "main")).toThrow();
  await expect(create()).rejects.toMatchObject({
    problem: { code: "unresolved_conflicts" },
  });
  expect(run).not.toHaveBeenCalled();
});
it("never forces a rewritten branch or creates a PR after push rejection", async () => {
  const { workspace, create, run, calls } = panel();
  git("commit", "-am", "before");
  await workspace.push("task", "dir");
  const remoteHead = gitAt(remote, "rev-parse", "topic");
  git("commit", "--amend", "-m", "after");
  await expect(create()).rejects.toMatchObject({
    problem: { code: "needs_force_push" },
  });
  expect(gitAt(remote, "rev-parse", "topic")).toBe(remoteHead);
  expect(
    calls
      .flat()
      .some((arg) => arg.startsWith("--force") || arg.startsWith("+refs")),
  ).toBe(false);
  expect(run).toHaveBeenCalledOnce();
});
it("previews without writes, preserves edits and serializes concurrent calls", async () => {
  const { workspace, run, generate, create } = panel();
  generate.mockResolvedValueOnce(
    JSON.stringify({ title: "Model", body: "Tested" }),
  );
  expect(await workspace.previewPullRequest("task", "dir", {})).toMatchObject({
    title: "Model",
    body: "Tested",
    base: "main",
  });
  expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "main"));
  expect(run).not.toHaveBeenCalled();
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  run.mockImplementationOnce(async () => {
    await hold;
    return { pullRequest: null };
  });
  const pending = workspace.createPullRequest("task", "dir", {
    title: "Edited",
    body: "My text",
    autoCommit: true,
  });
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(await workspace.pullRequestProgress("task", "dir")).toEqual({
      stage: "checking",
    });
    await expect(create()).rejects.toMatchObject({
      problem: { code: "git_in_progress" },
    });
  } finally {
    release();
    await pending;
  }
  expect(run.mock.calls[1]?.[0].create).toMatchObject({
    title: "Edited",
    body: "My text",
  });
  expect(await workspace.pullRequestProgress("task", "dir")).toEqual({
    stage: null,
  });
});

it("discards an in-flight stale badge reply, including concurrent cache readers", async () => {
  const { workspace, badge, create } = panel();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  badge.mockImplementationOnce(async () => {
    await pending;
    return { pullRequest: null };
  });
  const read = () => workspace.pullRequest("task", "dir", { branch: "topic" });
  const before = [read(), read()];
  try {
    await create();
  } finally {
    release();
  }
  expect(await Promise.all(before)).toEqual([
    { pullRequest: pr },
    { pullRequest: pr },
  ]);
  expect(await read()).toEqual({ pullRequest: pr });
  expect(badge).toHaveBeenCalledOnce();
});

it("does not replay an uncertain create when recovery also fails", async () => {
  const { run, create } = panel();
  run
    .mockResolvedValueOnce({ pullRequest: null })
    .mockResolvedValueOnce({ error: "pr_create_failed" })
    .mockResolvedValueOnce({ error: "pr_lookup_failed" });
  await expect(create()).rejects.toMatchObject({
    problem: { code: "pr_create_failed" },
  });
  expect(run.mock.calls.map(([r]) => Boolean(r.create))).toEqual([
    false,
    true,
    false,
  ]);
  expect(gitAt(remote, "rev-parse", "topic")).toBe(git("rev-parse", "HEAD"));
});

it("blocks a nonstandard remote default even with a different requested base", async () => {
  const { workspace, run } = panel();
  git("push", "origin", "topic");
  gitAt(remote, "symbolic-ref", "HEAD", "refs/heads/topic");
  await expect(
    workspace.createPullRequest("task", "dir", {
      base: "main",
      autoCommit: true,
    }),
  ).rejects.toMatchObject({ problem: { code: "default_branch" } });
  expect(run).not.toHaveBeenCalled();
  expect(git("status", "--porcelain")).toBe("M file");
});

it("requires a new confirmation when files are added after preview", async () => {
  const { workspace, calls } = panel();
  const preview = await workspace.previewPullRequest("task", "dir", {});
  expect(preview.paths).toEqual(["file"]);
  writeFileSync(join(work, "unexpected"), "new\n");
  await expect(
    workspace.createPullRequest("task", "dir", {
      autoCommit: true,
      previewVersion: preview.version,
    }),
  ).rejects.toMatchObject({ problem: { code: "branch_changed" } });
  expect(calls.flat()).not.toContain("add");
});

it.skipIf(process.platform === "win32")(
  "routes preview to the simple tier and includes the stored code review for this checkout",
  async () => {
    const { World, registryOf, runtimeOf } = await import("./world");
    const tool = join(root, "git-test");
    writeFileSync(
      tool,
      `#!/bin/sh
case " $* " in
  *" remote get-url "*) echo git@github.com:team/demo.git ;;
  *) exec git "$@" ;;
esac
`,
      { mode: 0o755 },
    );
    const prompts: string[] = [];
    const simple = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      turn.say(
        JSON.stringify({ title: "Generated", body: "Check the changes" }),
      );
    });
    const reviewer = runtimeOf("codex", (turn) =>
      turn.say(
        JSON.stringify({ summary: "Review of this change", findings: [] }),
      ),
    );
    const world = await World.start({
      git: tool,
      runtimes: registryOf(simple, reviewer),
      taskRuns: false,
    });
    try {
      await world.call("tasks", "setSettings", {
        dispatchTiers: { simple: [{ runtime: "claude", model: "tiny" }] },
      });
      const worker = await world.agent("Worker", "claude");
      await world.agent("Reviewer", "codex");
      const { project } = await world.project(work);
      const { tasks } = await world.call<
        import("@yuki/client-contracts").TaskResults["create"]
      >("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Update",
            description: "Goal and acceptance",
            assignee: worker.id,
          },
        ],
      });
      const task = tasks[0];
      assert.isDefined(task);
      const taskId = task.id;
      const directoryId = task.directoryIds?.[0] ?? project.id;
      world.host.product.tasks.board.setWorktree(
        taskId,
        directoryId,
        work,
        "topic",
      );
      await world.call("codeReview", "run", { taskId, directoryId });
      const preview = await world.call("taskWorkspace", "previewPullRequest", {
        taskId,
        directoryId,
      });
      expect(preview).toMatchObject({
        title: "Generated",
        body: "Check the changes",
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Goal and acceptance");
      expect(prompts[0]).toContain("Review of this change");
      expect(prompts[0]).toContain("## Test plan");
    } finally {
      await world.stop();
    }
  },
  30_000,
);

it.each(["file", "new.bin"])(
  "refuses changed bytes at the same path %s before staging",
  async (path) => {
    const { workspace, calls } = panel();
    writeFileSync(join(work, path), Buffer.from([0, 1, 2]));
    const preview = await workspace.previewPullRequest("task", "dir", {});
    writeFileSync(join(work, path), Buffer.from([0, 1, 3]));
    await expect(
      workspace.createPullRequest("task", "dir", {
        autoCommit: true,
        previewVersion: preview.version,
      }),
    ).rejects.toMatchObject({ problem: { code: "branch_changed" } });
    expect(calls.flat()).not.toContain("add");
    expect(git("diff", "--cached", "--name-only")).toBe("");
  },
);

it("uses an explicitly selected task base and never silently substitutes the default", async () => {
  const { workspace, run } = panel("local", "origin/release");
  await expect(
    workspace.previewPullRequest("task", "dir", {}),
  ).rejects.toMatchObject({ problem: { code: "no_target" } });
  git("push", "origin", "main:release");
  const preview = await workspace.previewPullRequest("task", "dir", {});
  expect(preview.base).toBe("release");
  expect(
    (await workspace.previewPullRequest("task", "dir", { base: "main" })).base,
  ).toBe("main");
  await workspace.createPullRequest("task", "dir", {
    autoCommit: true,
    previewVersion: preview.version,
  });
  expect(run.mock.calls.at(-1)?.[0].create?.base).toBe("release");
});

it.skipIf(process.platform === "win32")(
  "does not publish an extra file staged by a commit hook",
  async () => {
    const { workspace, run, calls } = panel();
    const preview = await workspace.previewPullRequest("task", "dir", {});
    writeFileSync(
      join(work, ".git/hooks/pre-commit"),
      "#!/bin/sh\necho surprise > extra && git add extra\n",
      { mode: 0o755 },
    );
    await expect(
      workspace.createPullRequest("task", "dir", {
        autoCommit: true,
        previewVersion: preview.version,
      }),
    ).rejects.toMatchObject({ problem: { code: "pr_commit_changed" } });
    expect(calls.flat()).not.toContain("push");
    expect(run).toHaveBeenCalledOnce();
  },
);

it.each([
  "git@github.com:other/demo.git",
  "git@github.com:team/demo.git\ngit@github.com:other/demo.git",
])(
  "blocks a mismatched or additional push destination %s for both actions",
  async (url) => {
    const { workspace, create, calls, setPushUrl, run } = panel();
    setPushUrl(url);
    await expect(create()).rejects.toMatchObject({
      problem: { code: "pr_remote" },
    });
    await expect(workspace.push("task", "dir")).rejects.toMatchObject({
      problem: { code: "pr_remote" },
    });
    expect(calls.flat()).not.toContain("push");
    expect(calls.flat()).not.toContain("add");
    expect(run).not.toHaveBeenCalled();
  },
);

it("leaves local edits unstaged if the remote branch already diverged", async () => {
  const { workspace, create, calls } = panel();
  git("commit", "-am", "before");
  await workspace.push("task", "dir");
  git("commit", "--amend", "-m", "after");
  writeFileSync(join(work, "file"), "uncommitted\n");
  const head = git("rev-parse", "HEAD");
  await expect(create()).rejects.toMatchObject({
    problem: { code: "needs_force_push" },
  });
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(calls.flat()).not.toContain("add");
  expect(git("diff", "--name-only")).toBe("file");
});

it("does not open a PR for a remote head replaced while the description is generated", async () => {
  const { generate, create, run } = panel();
  generate.mockImplementationOnce(async () => {
    gitAt(remote, "update-ref", "refs/heads/topic", git("rev-parse", "main"));
    return JSON.stringify({ title: "Generated", body: "Review" });
  });
  await expect(create()).rejects.toMatchObject({
    problem: { code: "pr_head_changed" },
  });
  expect(run).toHaveBeenCalledOnce();
});

it("uses a local project's only remote and refuses an ambiguous choice", async () => {
  const { workspace, setDefault, calls } = panel();
  setDefault(null, true);
  git("remote", "rename", "origin", "team");
  const preview = () => workspace.previewPullRequest("task", "dir", {}, true);
  expect((await preview()).base).toBe("main");
  expect(
    calls.some((args) => args.includes("ls-remote") && args.includes("team")),
  ).toBe(true);
  git("remote", "add", "fork", remote);
  await expect(preview()).rejects.toMatchObject({
    problem: { code: "pr_remote" },
  });
});

it.each(["local", "ssh-1"])(
  "rejects GitLab before preview, generation, commit or push on %s",
  async (id) => {
    const { workspace, create, run, calls, useGitLab, generate } = panel(id);
    useGitLab();
    const refusal = { problem: { code: "pr_remote" } };
    await expect(
      workspace.previewPullRequest("task", "dir", {}),
    ).rejects.toMatchObject(refusal);
    await expect(create()).rejects.toMatchObject(refusal);
    expect(calls.flat()).not.toContain("ls-remote");
    expect(calls.flat()).not.toContain("add");
    expect(calls.flat()).not.toContain("push");
    expect(run).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  },
);

it("keeps read-only status in the badge cache even when no MR is open", async () => {
  const { badge, workspace } = panel("ssh-1");
  const readonly = { pullRequest: null, canCreate: false };
  badge.mockResolvedValueOnce(readonly);
  for (let i = 0; i < 2; i++)
    expect(
      await workspace.pullRequest("task", "dir", { branch: "topic" }),
    ).toEqual(readonly);
  expect(badge).toHaveBeenCalledOnce();
});

it("ignores old directory links after a converted project unbinds its checkout", async () => {
  const { create, unbind, calls } = panel();
  unbind();
  await expect(create()).rejects.toMatchObject({
    problem: { code: "no_workspace" },
  });
  expect(calls).toHaveLength(0);
});

it("refuses a replacement repository even when both URLs agree", async () => {
  const { create, workspace, setRepo, calls, run } = panel();
  setRepo("github.com/team/other");
  await expect(create()).rejects.toMatchObject({
    problem: { code: "pr_remote" },
  });
  await expect(workspace.push("task", "dir")).rejects.toMatchObject({
    problem: { code: "pr_remote" },
  });
  expect(calls.flat()).not.toContain("push");
  expect(calls.flat()).not.toContain("add");
  expect(run).not.toHaveBeenCalled();
});

it("does not reuse a created PR after changing the checkout remote", async () => {
  const { workspace, create, badge, setRemote } = panel();
  const read = () => workspace.pullRequest("task", "dir", { branch: "topic" });
  await create();
  expect(await read()).toEqual({ pullRequest: pr });
  setRemote("upstream");
  expect(await read()).toEqual({ pullRequest: null });
  expect(badge).toHaveBeenCalledWith(
    expect.objectContaining({ remoteName: "upstream" }),
  );
});

it("does not revive an old badge when a newer refresh found no PR", async () => {
  const { workspace, badge } = panel();
  const gate = Promise.withResolvers<void>();
  badge.mockImplementationOnce(async () => {
    await gate.promise;
    return { pullRequest: pr };
  });
  const read = (refresh = false) =>
    workspace.pullRequest("task", "dir", { branch: "topic", refresh });
  const old = [read(), read()];
  try {
    await vi.waitFor(() => expect(badge).toHaveBeenCalledOnce());
    expect(await read(true)).toEqual({ pullRequest: null });
  } finally {
    gate.resolve();
  }
  expect(await Promise.all(old)).toEqual([
    { pullRequest: null },
    { pullRequest: null },
  ]);
  expect(badge).toHaveBeenCalledTimes(2);
});

it("requires manual PR fields when simple is unavailable, before staging or pushing", async () => {
  const { workspace, create, calls, run } = panel("local", undefined, false);
  const preview = await workspace.previewPullRequest("task", "dir", {});
  expect(preview).toMatchObject({
    title: "",
    body: "",
    generationError: "unavailable",
    paths: ["file"],
  });
  await expect(create()).rejects.toMatchObject({
    problem: { code: "pr_generation_unavailable" },
  });
  expect(calls.flat()).not.toContain("add");
  expect(calls.flat()).not.toContain("push");
  await workspace.createPullRequest("task", "dir", {
    title: "Manual",
    body: "",
    autoCommit: true,
    previewVersion: preview.version,
  });
  expect(run.mock.calls.at(-1)?.[0].create).toMatchObject({
    title: "Manual",
    body: "",
  });
});

it.each([
  undefined,
  "not JSON",
  '{"title":"Bad","body":""}',
  '{"title":"","body":"Incomplete"}',
])(
  "stops instead of creating a PR from rules when the model returns %s",
  async (answer) => {
    const { create, generate, run } = panel();
    generate.mockResolvedValueOnce(answer);
    await expect(create()).rejects.toMatchObject({
      problem: { code: "pr_generation_failed" },
    });
    expect(run.mock.calls.map(([r]) => Boolean(r.create))).toEqual([false]);
    expect(gitAt(remote, "rev-parse", "topic")).toBe(git("rev-parse", "HEAD"));
  },
);

it("leaves a failed PR preview blank and permits retry without writing", async () => {
  const { workspace, generate, run, calls } = panel();
  generate.mockRejectedValueOnce(new Error("timeout"));
  const preview = () => workspace.previewPullRequest("task", "dir", {});
  expect(await preview()).toMatchObject({
    title: "",
    body: "",
    generationError: "failed",
  });
  expect(await preview()).toMatchObject({
    title: "Generated title",
    body: "Generated text",
  });
  expect(run).not.toHaveBeenCalled();
  expect(calls.flat()).not.toContain("add");
  expect(calls.flat()).not.toContain("push");
});

it.each(["local", "ssh-1"])(
  "supplies the task agent with safe PR material without a second model on %s",
  async (machine) => {
    const { workspace, generate, calls } = panel(machine);
    const preview = await workspace.previewPullRequest(
      "task",
      "dir",
      { branch: "topic" },
      true,
    );
    const approved = {
      branch: "topic",
      base: preview.base,
      previewVersion: preview.version,
    };
    const data = JSON.parse(
      await workspace.pullRequestMaterial("task", "dir", approved),
    );
    expect(data).toMatchObject({
      template: "## Test plan",
      report: "Verified",
      review: "Review summary",
    });
    expect(data.diff).toContain("+second");
    expect(generate).not.toHaveBeenCalled();
    writeFileSync(join(work, "file"), "third");
    await expect(
      workspace.pullRequestMaterial("task", "dir", approved),
    ).rejects.toMatchObject({ problem: { code: "branch_changed" } });
    expect(calls.flat()).not.toContain("push");
  },
);

it("rejects a queued PR if the same repository and tree now resolve to a different machine", async () => {
  const preview = await panel("local").workspace.previewPullRequest(
    "task",
    "dir",
    { branch: "topic" },
    true,
  );
  const { workspace, calls } = panel("ssh-1");
  await expect(
    workspace.createPullRequest("task", "dir", {
      branch: "topic",
      previewVersion: preview.version,
      autoCommit: true,
      title: "Title",
      body: "Details",
    }),
  ).rejects.toMatchObject({ problem: { code: "branch_changed" } });
  expect(calls.flat()).not.toContain("add");
  expect(calls.flat()).not.toContain("push");
});

it.each([true, false])(
  "uses the configured PR target and follows remote HEAD after clearing it (local project %s)",
  async (local) => {
    git("push", "origin", "main:release/v1");
    const { workspace, setDefault } = panel();
    const preview = (base?: string) =>
      workspace.previewPullRequest("task", "dir", { base }, true);
    setDefault("release/v1", local);
    expect((await preview()).base).toBe("release/v1");
    expect((await preview("main")).base).toBe("main");
    setDefault("topic", local);
    await expect(preview()).rejects.toMatchObject({
      problem: { code: "default_branch" },
    });
    setDefault(null, local);
    expect((await preview()).base).toBe("main");
    const custom = panel("local", "origin/main");
    custom.setDefault("release/v1", local);
    expect(
      (await custom.workspace.previewPullRequest("task", "dir", {}, true)).base,
    ).toBe("main");
  },
);
