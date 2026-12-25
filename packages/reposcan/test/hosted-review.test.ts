import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  hostedReview,
  reviewRepo,
  reviewTemplate,
  reviewTree,
} from "../src/hosted-review";
import { defaultExec, workspacePullRequest } from "../src/workspace-ops";

const input = {
  root: "/checkout",
  branch: "topic",
  repo: "github.com/team/demo",
};
const create = {
  title: "Title",
  body: "hello '$()'\n" + "x".repeat(32000),
  base: "main",
  draft: true,
};

it("pins the target, drops credentials and refuses unsupported URLs", () => {
  expect(reviewRepo("git@github.com:team/demo.git")).toBe(input.repo);
  expect(reviewRepo("https://user:secret@gitlab.com/team/sub/demo.git")).toBe(
    "gitlab.com/team/sub/demo",
  );
  expect(reviewRepo("file:///tmp/demo")).toBeUndefined();
});

it.each(["github", "gitlab"])(
  "uses non-interactive %s creation and sends the body via stdin",
  async (provider) => {
    const lab = provider === "gitlab";
    const repo = provider + ".com/team/demo";
    const url =
      "https://" + repo + (lab ? "/-/merge_requests/" : "/pull/") + "12";
    const result = await hostedReview(
      { ...input, repo, create },
      async (cmd, args, cwd, options) => {
        expect(cwd).toBe(input.root);
        expect(cmd).toBe(lab ? "glab" : "gh");
        expect(args).toEqual(
          expect.arrayContaining([
            "create",
            "--draft",
            "--title",
            create.title,
            lab ? "--description-file" : "--body-file",
            "-",
            input.branch,
            create.base,
          ]),
        );
        expect(args.join(" ")).not.toContain(create.body);
        expect(options?.stdin).toBe(create.body);
        return { ok: true, stdout: url + "\n" };
      },
    );
    expect(result).toEqual({
      pullRequest: { url, number: 12, state: "draft", title: create.title },
    });
  },
);
it("writes stdin bytes through the real child process adapter", async () => {
  const result = await defaultExec(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    tmpdir(),
    { stdin: create.body },
  );
  expect(result.stdout).toBe(create.body);
});
it("accepts only confirmed absence or matching open same-project requests", async () => {
  const row = {
    number: 22,
    url: "https://github.com/team/demo/pull/22",
    headRefName: "topic",
    isCrossRepository: false,
    state: "OPEN",
  };
  const query = (stdout: string) =>
    hostedReview(input, async () => ({ ok: true, stdout }));
  for (const data of [
    "",
    "{}",
    "[null]",
    "[{",
    "[{}]",
    JSON.stringify([{ ...row, headRefName: "other" }]),
  ])
    expect(await query(data)).toEqual({ error: "pr_lookup_failed" });
  expect(await query("[]")).toEqual({ pullRequest: null });
  expect(await query(JSON.stringify([row]))).toMatchObject({
    pullRequest: { number: 22 },
  });
  expect(
    await query(JSON.stringify([{ ...row, isCrossRepository: true }])),
  ).toEqual({ pullRequest: null });
  expect(
    await hostedReview(
      { ...input, repo: "gitlab.com/team/demo" },
      async () => ({
        ok: true,
        stdout: JSON.stringify([
          {
            source_branch: "topic",
            iid: 3,
            target_project_id: 4,
            source_project_id: 4,
            state: "opened",
            web_url: "https://gitlab.com/team/demo/-/merge_requests/3",
          },
        ]),
      }),
    ),
  ).toMatchObject({ pullRequest: { number: 3 } });
});

it.skipIf(process.platform === "win32")(
  "never follows a template symlink or a symlink in a parent component",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "review-tpl-"));
    try {
      const git = async (args: string[]) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8" });
      await git(["init", "-q"]);
      writeFileSync(join(root, ".env"), "private");
      writeFileSync(join(root, ".gitignore"), ".env\nignored/");
      mkdirSync(join(root, "ignored"));
      writeFileSync(
        join(root, "ignored", "pull_request_template.md"),
        "private",
      );
      symlinkSync("ignored", join(root, ".github"));
      symlinkSync(".env", join(root, "pull_request_template.md"));
      mkdirSync(join(root, ".gitlab", "merge_request_templates"), {
        recursive: true,
      });
      writeFileSync(
        join(root, ".gitlab", "merge_request_templates", "Default.md"),
        "## Test plan",
      );
      await git(["add", "-A"]);
      const tree = (await git(["write-tree"])).trim();
      expect(await reviewTemplate(git, tree, false)).toBe("");
      expect(await reviewTemplate(git, tree, true)).toBe("## Test plan");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("predicts the exact Git tree without staging files or leaving objects in the checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "review tree "));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    writeFileSync(join(root, ".gitignore"), "private\n");
    writeFileSync(join(root, "private"), "ignored");
    writeFileSync(join(root, "file"), "staged");
    git("add", "-A");
    writeFileSync(join(root, "file"), "unstaged");
    writeFileSync(join(root, "new"), Buffer.from([0, 1, 2]));
    const before = git("ls-files", "--stage");
    const objects = git("count-objects");
    const tree = await reviewTree(root);
    expect(git("ls-files", "--stage")).toBe(before);
    expect(git("count-objects")).toBe(objects);
    git("add", "-A");
    expect(git("write-tree")).toBe(tree);
    expect(git("ls-tree", "--name-only", tree)).not.toContain("private");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("never badges an unrelated same-name branch or another project's link", async () => {
  const row = {
    headRefName: "topic",
    isCrossRepository: false,
    number: 14,
    url: "https://github.com/team/demo/pull/14",
    state: "MERGED",
  };
  const rows = [
    {
      ...row,
      number: 20,
      state: "OPEN",
      isCrossRepository: true,
      url: "https://github.com/team/demo/pull/20",
    },
    {
      ...row,
      number: 19,
      state: "OPEN",
      url: "https://github.com/other/demo/pull/19",
    },
    {
      ...row,
      number: 18,
      state: "OPEN",
      headRefName: "other",
      url: "https://github.com/team/demo/pull/18",
    },
    row,
  ];
  const result = await workspacePullRequest(
    { root: input.root, scope: "s", branch: input.branch },
    {
      git: async () => ({
        ok: true,
        stdout: "git@github.com:team/demo.git",
        said: "",
      }),
      exec: async () => ({ ok: true, stdout: JSON.stringify(rows) }),
    },
  );
  expect(result.pullRequest).toMatchObject({ number: 14, state: "merged" });
});

it("skips badge lookup if the bound remote now identifies another repository", async () => {
  let called = false;
  const result = await workspacePullRequest(
    {
      root: input.root,
      scope: "s",
      branch: input.branch,
      remoteName: "team",
      canonicalKey: "github.com/team/demo",
    },
    {
      git: async () => ({
        ok: true,
        stdout: "git@github.com:team/other.git",
        said: "",
      }),
      exec: async () => {
        called = true;
        return { ok: true, stdout: "[]" };
      },
    },
  );
  expect(result.pullRequest).toBeNull();
  expect(called).toBe(false);
});

it("rejects an ambiguous open result rather than binding the first row", async () => {
  const rows = [12, 13].map((number) => ({
    headRefName: "topic",
    isCrossRepository: false,
    number,
    state: "OPEN",
    url: "https://github.com/team/demo/pull/" + number,
  }));
  expect(
    await hostedReview(input, async () => ({
      ok: true,
      stdout: JSON.stringify(rows),
    })),
  ).toEqual({ error: "pr_lookup_failed" });
});
