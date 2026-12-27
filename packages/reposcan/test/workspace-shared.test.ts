import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findInstallPoints,
  gitEnv,
  scanNested,
  SKIPPED_DIRS,
  SKIPPED_PROJECT_DIRS,
  VCS_METADATA_DIRS,
} from "../src";
import {
  MAX_FILES,
  nodeProjectFilesFs,
  SKIPPED_PROJECT_DIRS as PROJECT_FILES_SKIPPED,
  walkProjectFiles,
  workspaceFilesFs,
} from "../src/project-files";
import { validWorkspacePath, workspaceFile } from "../src/workspace-file";
import { workspaceImage } from "../src/workspace-image";
import {
  countFileLinesLocal,
  detectPullRequestProvider,
  diffBatchKey,
  isValidBranchRef,
  parseGhPullRequests,
  parseGlabMergeRequests,
  selectAutomaticComparisonTarget,
  workspaceDiff,
  workspaceDiffBatch,
  workspacePullRequest,
  workspaceStatus,
  type WorkspaceOpsDeps,
} from "../src/workspace-ops";

it("ignores semantic task names in automatic comparisons, including remote HEAD", () => {
  const refs = new Map([
    ["origin/yuki/fix-ui", "1"],
    ["origin/team/add-chat", "2"],
  ]);
  const defaults = new Map([["origin/HEAD", "origin/yuki/fix-ui"]]);
  const options = { taskBranchPrefix: "team", base: "team/add-chat" };
  expect(
    selectAutomaticComparisonTarget({ refs, defaults }, options),
  ).toBeNull();
  refs.set("origin/main", "3");
  expect(selectAutomaticComparisonTarget({ refs, defaults }, options)).toBe(
    "origin/main",
  );
  refs.set("team/main", "4");
  expect(
    selectAutomaticComparisonTarget(
      { refs, defaults },
      { ...options, remoteName: "team" },
    ),
  ).toBe("team/main");
});

it("respects the configured baseline even when the task prefix overlaps it", () => {
  const refs = new Map([
    ["origin/main", "1"],
    ["origin/release/stable", "2"],
  ]);
  const options = {
    taskBranchPrefix: "release",
    defaultBranch: "release/stable",
  };
  expect(
    selectAutomaticComparisonTarget({ refs, defaults: new Map() }, options),
  ).toBe("origin/release/stable");
});

it("prefers an explicit base over the default even when it shares the task prefix", () => {
  const refs = new Map([
    ["origin/main", "1"],
    ["origin/release/stable", "2"],
  ]);
  expect(
    selectAutomaticComparisonTarget(
      { refs, defaults: new Map() },
      {
        taskBranchPrefix: "release",
        defaultBranch: "main",
        base: "origin/release/stable",
        explicitBase: true,
      },
    ),
  ).toBe("origin/release/stable");
});

it("keeps automatic comparisons on the bound remote, even with an origin HEAD", () => {
  const available = {
    refs: new Map([
      ["origin/main", "1"],
      ["review/develop", "2"],
      ["review/release", "3"],
    ]),
    defaults: new Map([
      ["origin/HEAD", "origin/main"],
      ["review/HEAD", "review/develop"],
    ]),
  };
  const pick = (remoteName: string, defaultBranch?: string) =>
    selectAutomaticComparisonTarget(available, { remoteName, defaultBranch });
  expect(pick("review")).toBe("review/develop");
  expect(pick("review", "release")).toBe("review/release");
  expect(pick("review", "main")).toBeNull();
  expect(pick("missing")).toBeNull();
  expect(
    selectAutomaticComparisonTarget(available, {
      defaultBranch: "unavailable",
    }),
  ).toBeNull();
  expect(selectAutomaticComparisonTarget(available)).toBe("origin/main");
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.invalid",
      ...args,
    ],
    { encoding: "utf8", env: gitEnv(process.env) },
  ).trim();

it("lists a missing project root as empty without reporting a limit", async () => {
  const root = join(tempDir("project-files-"), "missing");
  expect(await walkProjectFiles(nodeProjectFilesFs, root)).toEqual({
    files: [],
    truncated: false,
  });
});

it("marks a search partial when a directory is unreadable and still searches its siblings", async () => {
  const root = tmpdir();
  const result = await walkProjectFiles(
    {
      ...workspaceFilesFs,
      async readdirEntries(path) {
        if (path === root) {
          return [
            { name: "denied", kind: "directory" },
            { name: "readable", kind: "directory" },
          ];
        }
        if (path === join(root, "denied")) {
          throw new Error("permission denied");
        }
        return [{ name: "good.ts", kind: "file" }];
      },
    },
    root,
    MAX_FILES,
    "search",
  );
  expect(result).toEqual({
    files: [join("readable", "good.ts")],
    truncated: true,
  });
});

describe("unified SKIPPED_PROJECT_DIRS across scanNested, walkProjectFiles, and findInstallPoints", () => {
  it("shares the exact same skipped directory source and skips all VCS + build/cache/IDE folders", async () => {
    expect(PROJECT_FILES_SKIPPED).toBe(SKIPPED_PROJECT_DIRS);
    for (const dir of SKIPPED_DIRS) {
      expect(SKIPPED_PROJECT_DIRS.has(dir)).toBe(true);
    }
    for (const vcs of VCS_METADATA_DIRS) {
      expect(SKIPPED_PROJECT_DIRS.has(vcs)).toBe(true);
    }

    const root = tempDir("yuki-reposcan-skipped-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const ok = 1;\n");

    // Populate files and lockfiles inside newly unified skipped directories from both sides:
    // `.jj`, `CVS`, `.parcel-cache`, `vendor` (from scan.ts) and `out`, `.nuxt`, `.nsh`, `.yuki`, `.idea` (from project-files.ts).
    for (const skipped of [
      ".jj",
      "CVS",
      ".parcel-cache",
      "vendor",
      "out",
      ".nuxt",
      ".nsh",
      ".yuki",
      ".idea",
      "node_modules",
    ]) {
      const folder = join(root, skipped);
      mkdirSync(join(folder, ".git", "objects"), { recursive: true });
      mkdirSync(join(folder, ".git", "refs"), { recursive: true });
      writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(folder, "leaked.txt"), "nope\n");
      writeFileSync(join(folder, "package.json"), '{"name":"ignored"}');
      writeFileSync(join(folder, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    }

    const walked = await walkProjectFiles(workspaceFilesFs, root, 100);
    expect(walked).toEqual({
      files: ["src/index.ts"],
      truncated: false,
    });
    const unconfined = await walkProjectFiles(nodeProjectFilesFs, root, 100);
    expect(unconfined.files).toEqual([join("src", "index.ts")]);

    const nested = await scanNested(root, "linux");
    expect(nested).toEqual({
      itself: false,
      repositories: [],
      truncated: false,
    });

    expect(await findInstallPoints(root)).toEqual([]);
  });
});

describe("shared @yuki/reposcan workspace subpath modules", () => {
  it("runs workspaceFile, workspaceImage, and workspaceStatus/Diff/DiffBatch directly from @yuki/reposcan/*", async () => {
    const root = tempDir("yuki-reposcan-ws-");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "app.ts"), "const a = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");

    writeFileSync(join(root, "app.ts"), "const a = 2;\n");
    writeFileSync(join(root, "notes.md"), "hello\nworld");

    expect(validWorkspacePath("app.ts")).toBe(true);
    expect(validWorkspacePath("../escape")).toBe(false);
    expect(isValidBranchRef("yuki/task-1")).toBe(true);
    expect(
      await workspaceImage("image/png", Buffer.from([1, 2, 3])),
    ).toBeUndefined();

    const read = await workspaceFile({
      op: "workspace",
      root,
      scope: "test",
      path: "app.ts",
    });
    expect("file" in read && read.file.lines).toEqual(["const a = 2;"]);

    const deps: WorkspaceOpsDeps = {
      async git(args, cwd, what) {
        try {
          const out = execFileSync("git", [...args], {
            cwd,
            encoding: "utf8",
            env: gitEnv(process.env),
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { ok: true, stdout: out, said: "" };
        } catch (error) {
          const status =
            typeof error === "object" && error !== null && "status" in error
              ? String(error.status)
              : "1";
          const stderr =
            typeof error === "object" &&
            error !== null &&
            "stderr" in error &&
            typeof error.stderr === "string"
              ? error.stderr.trim()
              : "";
          return {
            ok: false,
            stdout: "",
            said: stderr || `${what} (exit ${status})`,
          };
        }
      },
    };

    const status = await workspaceStatus({ root, scope: "test" }, deps);
    expect("status" in status).toBe(true);
    if ("status" in status) {
      expect(status.status.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "app.ts",
            change: "modified",
            plus: 1,
            minus: 1,
          }),
          expect.objectContaining({
            path: "notes.md",
            change: "untracked",
            plus: 2,
            minus: 0,
          }),
        ]),
      );
    }

    const diff = await workspaceDiff(
      { root, scope: "test", path: "app.ts" },
      deps,
    );
    expect("diff" in diff && diff.diff.plus).toBe(1);

    const batch = await workspaceDiffBatch(
      {
        root,
        scope: "test",
        items: [{ path: "app.ts" }, { path: "notes.md" }],
      },
      deps,
    );
    expect("results" in batch).toBe(true);
    if ("results" in batch) {
      expect(batch.results[diffBatchKey("app.ts")]?.ok).toBe(true);
      expect(batch.results[diffBatchKey("notes.md")]?.ok).toBe(true);
    }

    expect(await countFileLinesLocal(root, "notes.md")).toEqual({
      plus: 2,
      minus: 0,
    });
  });

  it("resolves GitHub/GitLab PR status, prioritizes open over merged, skips local-only repos, and degrades silently on failure", async () => {
    expect(detectPullRequestProvider("git@github.com:org/repo.git")).toBe(
      "github",
    );
    expect(detectPullRequestProvider("https://gitlab.example.com/a/b")).toBe(
      "gitlab",
    );

    // Prioritizes latest open/draft over older merged, ignores closed and non-http(s) URLs.
    expect(
      parseGhPullRequests(
        JSON.stringify([
          {
            number: 10,
            url: "https://github.com/org/repo/pull/10",
            state: "MERGED",
            title: "Old merged",
          },
          {
            number: 12,
            url: "https://github.com/org/repo/pull/12",
            state: "OPEN",
            isDraft: false,
            title: "Active PR",
          },
          {
            number: 99,
            url: "javascript:alert(1)",
            state: "OPEN",
          },
        ]),
      ),
    ).toEqual({
      number: 12,
      url: "https://github.com/org/repo/pull/12",
      state: "open",
      title: "Active PR",
    });

    expect(
      parseGhPullRequests(
        JSON.stringify([
          {
            number: 15,
            url: "https://github.com/org/repo/pull/15",
            state: "CLOSED",
          },
          {
            number: 14,
            url: "https://github.com/org/repo/pull/14",
            state: "MERGED",
            title: "Merged PR",
          },
        ]),
      ),
    ).toEqual({
      number: 14,
      url: "https://github.com/org/repo/pull/14",
      state: "merged",
      title: "Merged PR",
    });

    expect(
      parseGlabMergeRequests(
        JSON.stringify([
          {
            iid: 2591,
            web_url: "https://gitlab.internal/team/app/-/merge_requests/2591",
            state: "opened",
            draft: true,
            title: "Draft MR",
          },
        ]),
      ),
    ).toEqual({
      number: 2591,
      url: "https://gitlab.internal/team/app/-/merge_requests/2591",
      state: "draft",
      title: "Draft MR",
    });

    const root = tempDir("yuki-reposcan-pr-");
    git(root, "init", "-q", "-b", "yuki/task-47");
    writeFileSync(join(root, "a.ts"), "export const x = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");

    const calls: string[] = [];
    const makeDeps = (
      execImpl: NonNullable<WorkspaceOpsDeps["exec"]>,
    ): WorkspaceOpsDeps => ({
      async git(args, cwd, what) {
        try {
          const out = execFileSync("git", [...args], {
            cwd,
            encoding: "utf8",
            env: gitEnv(process.env),
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { ok: true, stdout: out, said: "" };
        } catch {
          return { ok: false, stdout: "", said: what };
        }
      },
      exec: execImpl,
    });

    // Without a git remote, never spawns gh/glab.
    const noRemote = await workspacePullRequest(
      { root, scope: "test" },
      makeDeps(async (cmd) => {
        calls.push(cmd);
        return { ok: true, stdout: "[]" };
      }),
    );
    expect(noRemote).toEqual({ pullRequest: null });
    expect(calls).toEqual([]);

    // With a GitHub remote, queries `gh` and parses Open PR.
    git(root, "remote", "add", "origin", "https://github.com/org/app.git");
    const openPr = await workspacePullRequest(
      { root, scope: "test" },
      makeDeps(async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              number: 2591,
              url: "https://github.com/org/app/pull/2591",
              state: "OPEN",
              isDraft: false,
              title: "Fix sidebar",
              headRefName: "yuki/task-47",
              isCrossRepository: false,
            },
          ]),
        };
      }),
    );
    expect(openPr).toEqual({
      pullRequest: {
        number: 2591,
        url: "https://github.com/org/app/pull/2591",
        state: "open",
        title: "Fix sidebar",
      },
    });
    expect(calls[0]).toContain("gh pr list --head=yuki/task-47");

    expect(calls[0]).toContain("--repo github.com/org/app");

    // A checkout may publish to GitLab even if origin points to a GitHub fork.
    git(
      root,
      "remote",
      "add",
      "upstream",
      "git@gitlab.example.com:team/app.git",
    );
    const pinned = {
      root,
      scope: "test",
      remoteName: "upstream",
      branch: "topic",
    };
    const gitlab = makeDeps(async (cmd, args) => {
      expect(cmd).toBe("glab");
      expect(args.join(" ")).toContain(
        "--repo https://gitlab.example.com/team/app",
      );
      const mr = {
        source_branch: "topic",
        state: "opened",
        source_project_id: 7,
        target_project_id: 7,
      };
      return {
        ok: true,
        stdout: JSON.stringify([
          {
            ...mr,
            iid: 19,
            source_project_id: 8,
            web_url: "https://gitlab.example.com/team/app/-/merge_requests/19",
          },
          {
            ...mr,
            iid: 10,
            web_url: "https://gitlab.example.com/team/app/-/merge_requests/10",
          },
        ]),
      };
    });
    expect(
      await workspacePullRequest(
        pinned,
        makeDeps(async () => ({ ok: false, stdout: "" })),
      ),
    ).toEqual({ pullRequest: null });
    expect(await workspacePullRequest(pinned, gitlab)).toMatchObject({
      pullRequest: { number: 10 },
    });
    const missing = await workspacePullRequest(
      { ...pinned, remoteName: "gone" },
      makeDeps(async () => {
        calls.push("unexpected");
        return { ok: true, stdout: "[]" };
      }),
    );
    expect(missing).toEqual({ pullRequest: null });
    expect(calls).toHaveLength(1);

    // Default branches (main/master) never query gh/glab to avoid spurious fork PR matches.
    calls.length = 0;
    expect(
      await workspacePullRequest(
        { root, scope: "test", branch: "main" },
        makeDeps(async (cmd) => {
          calls.push(cmd);
          return { ok: true, stdout: "[]" };
        }),
      ),
    ).toEqual({ pullRequest: null });
    expect(calls).toEqual([]);

    // CLI error degrades silently to null.
    const failed = await workspacePullRequest(
      { root, scope: "test" },
      makeDeps(async () => ({ ok: false, stdout: "" })),
    );
    expect(failed).toEqual({ pullRequest: null });
  });
});
