import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDaemon } from "../src/daemon/daemon";
import {
  nodeProjectFilesFs,
  walkProjectFiles,
  workspaceFilesFs,
} from "../src/project-files";
import {
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
} from "../src/protocol";
import { runProgram } from "../src/run";
import { paths } from "../src/self";
import {
  countFileLinesLocal,
  diffBatchKey,
  selectAutomaticComparisonTarget,
  workspaceDiff,
  workspaceDiffBatch,
  workspaceStatus,
  type WorkspaceOpsDeps,
} from "../src/workspace-ops";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();

function makeDeps(seen?: string[]): WorkspaceOpsDeps {
  return {
    async git(args, cwd, what, opts) {
      seen?.push(args.join(" "));
      const run = await runProgram("git", args, {
        cwd,
        limitMs: 20_000,
        maxStdout: opts?.maxStdout ?? 1024 * 1024,
        maxStderr: 64 * 1024,
      });
      if (run.code === 0) return { ok: true, stdout: run.stdout, said: "" };
      const said = run.stderr.trim();
      return {
        ok: false,
        stdout: "",
        said: said === "" ? `${what} (exit ${run.code})` : said,
      };
    },
  };
}

let root: string;
let repo: string;
let work: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-remote-wsops-"));
  repo = join(root, "repo");
  work = join(root, "work");
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.ts"), "line1\nline2\n");
  writeFileSync(join(repo, "b.ts"), "old\n");
  writeFileSync(join(repo, "gone.ts"), "bye\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", repo);
  git(repo, "fetch", "-q", "origin");
  git(repo, "remote", "set-head", "origin", "main");
  git(repo, "worktree", "add", "-qb", "topic", work);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("workspace-ops aggregated RPC helpers", () => {
  it("computes full status and branch comparison in one call without spawning git grep", async () => {
    writeFileSync(join(work, "a.ts"), "line1\nchanged\n");
    git(work, "add", "a.ts");
    git(work, "commit", "-qm", "commit on topic");
    writeFileSync(join(repo, "remote.ts"), "ahead on main\n");
    git(repo, "add", "remote.ts");
    git(repo, "commit", "-qm", "advance main");
    git(work, "fetch", "-q", "origin");

    writeFileSync(join(work, "b.ts"), "updated\n");
    writeFileSync(join(work, "fresh.txt"), "one\ntwo\nthree");
    writeFileSync(join(work, "bin.dat"), Buffer.from([0, 1, 2, 3]));

    const cmds: string[] = [];
    const reply = await workspaceStatus(
      { root: work, scope: "s1" },
      makeDeps(cmds),
    );
    expect("status" in reply).toBe(true);
    if (!("status" in reply)) return;
    expect(reply.status.isGit).toBe(true);
    expect(reply.status.branch).toBe("topic");
    expect(reply.status.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "b.ts",
          change: "modified",
          plus: 1,
          minus: 1,
        }),
        expect.objectContaining({
          path: "fresh.txt",
          change: "untracked",
          plus: 3,
          minus: 0,
        }),
        expect.objectContaining({
          path: "bin.dat",
          change: "untracked",
          plus: -1,
          minus: -1,
        }),
      ]),
    );
    expect(reply.status.comparison?.state).toBe("diverged");
    expect(reply.status.comparison?.committed?.changes).toMatchObject([
      { path: "a.ts", change: "modified", plus: 1, minus: 1 },
    ]);
    // Untracked line counting runs via Node fs, never via git grep.
    expect(cmds.some((cmd) => cmd.includes("grep"))).toBe(false);
  });

  it("answers working, untracked, and committed diffs in one call and rejects stale snapshots", async () => {
    writeFileSync(join(work, "a.ts"), "committed\nline2\n");
    git(work, "mv", "gone.ts", "moved.ts");
    git(work, "add", ".");
    git(work, "commit", "-qm", "commit changes");

    const statusReply = await workspaceStatus(
      { root: work, scope: "s1" },
      makeDeps(),
    );
    expect("status" in statusReply).toBe(true);
    if (!("status" in statusReply)) return;
    const snapshot = statusReply.status.comparison!.committed!.snapshot;

    writeFileSync(join(work, "b.ts"), "new b\n");
    writeFileSync(join(work, "untracked.txt"), "hello\nworld\n");

    const mod = await workspaceDiff(
      { root: work, scope: "s1", path: "b.ts" },
      makeDeps(),
    );
    expect("diff" in mod && mod.diff.change).toBe("modified");
    expect("diff" in mod && mod.diff.plus).toBe(1);

    const fresh = await workspaceDiff(
      { root: work, scope: "s1", path: "untracked.txt" },
      makeDeps(),
    );
    expect("diff" in fresh && fresh.diff.change).toBe("untracked");
    expect("diff" in fresh && fresh.diff.hunks[0]?.lines).toEqual([
      { kind: "add", text: "hello" },
      { kind: "add", text: "world" },
    ]);

    const committed = await workspaceDiff(
      { root: work, scope: "s1", path: "moved.ts", committed: snapshot },
      makeDeps(),
    );
    expect("diff" in committed && committed.diff.change).toBe("renamed");
    expect("diff" in committed && committed.diff.from).toBe("gone.ts");

    const stale = await workspaceDiff(
      { root: work, scope: "s1", path: "a.ts", committed: "origin/main:bad" },
      makeDeps(),
    );
    expect(stale).toEqual({ error: "stale_comparison" });
  });

  it("batches multiple uncommitted and committed diffs in a single git invocation", async () => {
    writeFileSync(join(work, "a.ts"), "committed-a\nline2\n");
    git(work, "mv", "gone.ts", "renamed.ts");
    git(work, "add", ".");
    git(work, "commit", "-qm", "committed batch");

    const statusReply = await workspaceStatus(
      { root: work, scope: "s1" },
      makeDeps(),
    );
    if (!("status" in statusReply)) throw new Error("expected status");
    const snapshot = statusReply.status.comparison!.committed!.snapshot;

    writeFileSync(join(work, "a.ts"), "working-a\nline2\n");
    writeFileSync(join(work, "b.ts"), "working-b\n");
    writeFileSync(join(work, "new-file.txt"), "alpha\nbeta\n");

    const workingCmds: string[] = [];
    const workingBatch = await workspaceDiffBatch(
      {
        root: work,
        scope: "s1",
        items: [{ path: "a.ts" }, { path: "b.ts" }, { path: "new-file.txt" }],
      },
      makeDeps(workingCmds),
    );
    expect("results" in workingBatch).toBe(true);
    if (!("results" in workingBatch)) return;
    expect(workingBatch.results[diffBatchKey("a.ts")]).toMatchObject({
      ok: true,
      diff: { path: "a.ts", change: "modified", plus: 1, minus: 1 },
    });
    expect(workingBatch.results[diffBatchKey("b.ts")]).toMatchObject({
      ok: true,
      diff: { path: "b.ts", change: "modified", plus: 1, minus: 1 },
    });
    expect(workingBatch.results[diffBatchKey("new-file.txt")]).toMatchObject({
      ok: true,
      diff: { path: "new-file.txt", change: "untracked", plus: 2, minus: 0 },
    });
    // One multi-file `git diff` + one batched `git status` for the untracked file.
    expect(workingCmds.filter((c) => c.includes(" diff "))).toHaveLength(1);

    const committedCmds: string[] = [];
    const committedBatch = await workspaceDiffBatch(
      {
        root: work,
        scope: "s1",
        committed: snapshot,
        items: [{ path: "a.ts" }, { path: "renamed.ts", from: "gone.ts" }],
      },
      makeDeps(committedCmds),
    );
    expect("results" in committedBatch).toBe(true);
    if (!("results" in committedBatch)) return;
    expect(committedBatch.results[diffBatchKey("a.ts")]).toMatchObject({
      ok: true,
      diff: { path: "a.ts", change: "modified", plus: 1, minus: 1 },
    });
    expect(
      committedBatch.results[diffBatchKey("renamed.ts", "gone.ts")],
    ).toMatchObject({
      ok: true,
      diff: { path: "renamed.ts", from: "gone.ts", change: "renamed" },
    });
    // One `--raw` metadata call + one unified multi-file `git diff` call.
    expect(committedCmds.filter((c) => c.includes("--unified=3"))).toHaveLength(
      1,
    );
  });

  it("overrides core.quotePath, diff.noprefix, and diff.mnemonicPrefix so committed and working diffs parse non-ASCII paths", async () => {
    git(work, "config", "core.quotePath", "true");
    git(work, "config", "diff.noprefix", "true");
    git(work, "config", "diff.mnemonicPrefix", "true");

    mkdirSync(join(work, "目录"), { recursive: true });
    const utf8Path = "目录/中文.ts";
    writeFileSync(join(work, utf8Path), "export const v = 1;\n");
    writeFileSync(join(work, "a.ts"), "committed-a\nline2\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "add non-ascii file");

    const statusReply = await workspaceStatus(
      { root: work, scope: "s1" },
      makeDeps(),
    );
    if (!("status" in statusReply)) throw new Error("expected status");
    const snapshot = statusReply.status.comparison!.committed!.snapshot;

    const singleCmds: string[] = [];
    const singleCommitted = await workspaceDiff(
      { root: work, scope: "s1", path: utf8Path, committed: snapshot },
      makeDeps(singleCmds),
    );
    expect("diff" in singleCommitted).toBe(true);
    if ("diff" in singleCommitted) {
      expect(singleCommitted.diff.path).toBe(utf8Path);
      expect(singleCommitted.diff.change).toBe("added");
      expect(singleCommitted.diff.plus).toBe(1);
    }
    const singleDiffCmd = singleCmds.find((cmd) => cmd.includes("--unified=3"));
    expect(singleDiffCmd).toContain("-c core.quotePath=false");
    expect(singleDiffCmd).toContain("-c diff.noprefix=false");
    expect(singleDiffCmd).toContain("-c diff.mnemonicPrefix=false");

    const batchCmds: string[] = [];
    const batchCommitted = await workspaceDiffBatch(
      {
        root: work,
        scope: "s1",
        committed: snapshot,
        items: [{ path: utf8Path }, { path: "a.ts" }],
      },
      makeDeps(batchCmds),
    );
    expect("results" in batchCommitted).toBe(true);
    if ("results" in batchCommitted) {
      expect(batchCommitted.results[diffBatchKey(utf8Path)]).toMatchObject({
        ok: true,
        diff: { path: utf8Path, change: "added", plus: 1 },
      });
      expect(batchCommitted.results[diffBatchKey("a.ts")]).toMatchObject({
        ok: true,
        diff: { path: "a.ts", change: "modified", plus: 1, minus: 1 },
      });
    }
    const batchDiffCmd = batchCmds.find((cmd) => cmd.includes("--unified=3"));
    expect(batchDiffCmd).toContain("-c core.quotePath=false");
    expect(batchDiffCmd).toContain("-c diff.noprefix=false");
    expect(batchDiffCmd).toContain("-c diff.mnemonicPrefix=false");

    writeFileSync(join(work, utf8Path), "export const v = 2;\n");
    const workingBatch = await workspaceDiffBatch(
      {
        root: work,
        scope: "s1",
        items: [{ path: utf8Path }],
      },
      makeDeps(),
    );
    expect("results" in workingBatch).toBe(true);
    if ("results" in workingBatch) {
      expect(workingBatch.results[diffBatchKey(utf8Path)]).toMatchObject({
        ok: true,
        diff: { path: utf8Path, change: "modified", plus: 1, minus: 1 },
      });
    }
  });

  it("counts empty, non-trailing-newline, and binary files accurately via fs", async () => {
    writeFileSync(join(work, "empty.txt"), "");
    writeFileSync(join(work, "no-nl.txt"), "a\nb");
    writeFileSync(join(work, "with-nl.txt"), "a\nb\n");
    writeFileSync(join(work, "zero.bin"), Buffer.from([1, 2, 0, 4]));
    expect(await countFileLinesLocal(work, "empty.txt")).toEqual({
      plus: 0,
      minus: 0,
    });
    expect(await countFileLinesLocal(work, "no-nl.txt")).toEqual({
      plus: 2,
      minus: 0,
    });
    expect(await countFileLinesLocal(work, "with-nl.txt")).toEqual({
      plus: 2,
      minus: 0,
    });
    expect(await countFileLinesLocal(work, "zero.bin")).toEqual({
      plus: -1,
      minus: -1,
    });
  });

  it("fetches remote refs before reading working status, coalesces concurrent refreshes, and raises fetch limitMs", async () => {
    const baseDeps = makeDeps();
    let fetches = 0;
    let fetchLimitMs: number | undefined;
    let mutated = false;
    const releases: (() => void)[] = [];
    let notifyFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve;
    });
    const deps: WorkspaceOpsDeps = {
      async git(args, cwd, what, opts) {
        if (args.includes("fetch")) {
          fetches += 1;
          fetchLimitMs = opts?.limitMs;
          notifyFetchStarted?.();
          await new Promise<void>((done) => {
            releases.push(done);
          });
          if (!mutated) {
            mutated = true;
            git(work, "add", "pending.txt");
            git(work, "commit", "-qm", "land during fetch");
            git(repo, "merge", "-q", "--no-edit", "topic");
          }
        }
        return baseDeps.git(args, cwd, what, opts);
      },
    };

    writeFileSync(join(work, "pending.txt"), "draft\n");
    const first = workspaceStatus(
      { root: work, scope: "s-fetch", refreshRemote: true },
      deps,
    );
    const second = workspaceStatus(
      { root: work, scope: "s-fetch", refreshRemote: true },
      deps,
    );
    await fetchStarted;
    await new Promise((done) => setTimeout(done, 50));
    for (const done of releases) done();
    const [one, two] = await Promise.all([first, second]);

    expect(fetches).toBe(1);
    expect(fetchLimitMs).toBe(60_000);
    for (const reply of [one, two]) {
      expect("status" in reply).toBe(true);
      if (!("status" in reply)) continue;
      expect(reply.status.changes).toEqual([]);
      expect(reply.status.comparison).toMatchObject({
        freshness: "fetched",
        state: "merged",
        committed: { changes: [] },
      });
    }
  });
});

describe("walkProjectFiles optimization", () => {
  it("walks files in sorted BFS order without calling per-entry lstat when readdirEntries reports file types", async () => {
    mkdirSync(join(work, "dir-a/nested"), { recursive: true });
    mkdirSync(join(work, "dir-b"), { recursive: true });
    writeFileSync(join(work, "dir-a/one.ts"), "1");
    writeFileSync(join(work, "dir-a/nested/deep.ts"), "2");
    writeFileSync(join(work, "dir-b/two.ts"), "3");
    symlinkSync(join(work, "a.ts"), join(work, "alias.ts"));

    let statCalls = 0;
    const trackedWorkspaceFs = {
      ...workspaceFilesFs,
      isDirectory: async (p: string) => {
        statCalls += 1;
        return workspaceFilesFs.isDirectory(p);
      },
    };
    const confined = await walkProjectFiles(trackedWorkspaceFs, work, 100);
    expect(confined.files).toEqual([
      "a.ts",
      "b.ts",
      "gone.ts",
      "dir-a/one.ts",
      "dir-b/two.ts",
      "dir-a/nested/deep.ts",
    ]);
    // On filesystems supporting d_type (Linux ext4/tmpfs/overlayfs, macOS APFS), regular files
    // and symlinks never trigger fallback `lstat`.
    expect(statCalls).toBe(0);

    // Unconfined walk still follows symlinks while avoiding stat on regular entries.
    const unconfined = await walkProjectFiles(nodeProjectFilesFs, work, 100);
    expect(unconfined.files).toContain("alias.ts");
  });
});

describe("daemon workspace RPC capabilities", () => {
  it("advertises workspace.status, workspace.diff, and workspace.diffBatch and serves them over socket", async () => {
    const home = join(root, "daemon-home");
    const at = paths(home);
    const daemonPromise = runDaemon({
      paths: at,
      loginShell: false,
      idleMs: 60_000,
    });

    // Wait for daemon socket to start listening.
    let socket: ReturnType<typeof createConnection> | undefined;
    for (let i = 0; i < 40; i++) {
      try {
        socket = await new Promise((resolve, reject) => {
          const s = createConnection(at.socket);
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(socket).toBeDefined();
    const decoder = new FrameDecoder();
    const pending = new Map<number, (result: unknown) => void>();
    socket!.on("data", (chunk: Buffer) => {
      for (const frame of decodeAllFrames(decoder, chunk)) {
        if (frame.type !== FrameType.Regular) continue;
        const msg = parseJson(frame.payload);
        if (!("method" in msg) && typeof msg.id === "number") {
          pending.get(msg.id)?.(msg.result);
          pending.delete(msg.id);
        }
      }
    });
    let nextId = 1;
    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<unknown>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        socket!.write(
          encodeJson({ jsonrpc: "2.0", id, method, params }, id, 0),
        );
      });

    try {
      const hello = (await call("hello", {})) as { capabilities: string[] };
      expect(hello.capabilities).toEqual(
        expect.arrayContaining([
          "workspace.status",
          "workspace.diff",
          "workspace.reviewTree",
          "workspace.hostedReview",
          "workspace.pullRequest",
          "workspace.diffBatch",
        ]),
      );

      expect(await call("workspace.reviewTree", { root: work })).toMatch(
        /^[a-f0-9]{40,64}$/,
      );
      const review = await call("workspace.hostedReview", {
        root: work,
        repo: "github.com/team/project",
        branch: "--invalid",
      });
      expect(review).toEqual({ error: "pr_lookup_failed" });
      writeFileSync(join(work, "a.ts"), "edited\nline2\n");
      const status = (await call("workspace.status", {
        root: work,
        scope: "s1",
      })) as { status: { branch: string; changes: { path: string }[] } };
      expect(status.status.branch).toBe("topic");
      expect(status.status.changes[0]?.path).toBe("a.ts");

      const diff = (await call("workspace.diff", {
        root: work,
        scope: "s1",
        path: "a.ts",
      })) as { diff: { path: string; plus: number } };
      expect(diff.diff.path).toBe("a.ts");
      expect(diff.diff.plus).toBe(1);

      const batch = (await call("workspace.diffBatch", {
        root: work,
        scope: "s1",
        items: [{ path: "a.ts" }],
      })) as { results: Record<string, { ok: boolean }> };
      expect(batch.results[diffBatchKey("a.ts")]?.ok).toBe(true);

      await call("daemon.stop", { force: true });
    } finally {
      socket!.destroy();
      await daemonPromise;
    }
  });

  it("prioritizes default remote branch over stale task-branch base hints and returns ahead/behind counts", async () => {
    // Create an old remote task branch `origin/yuki/task-245` alongside `origin/main`.
    git(repo, "branch", "yuki/task-245");
    git(work, "fetch", "-q", "origin");

    // Advance work by 1 commit and origin/main by 2 commits.
    writeFileSync(join(work, "a.ts"), "topic-change\n");
    git(work, "add", "a.ts");
    git(work, "commit", "-qm", "topic 1");
    writeFileSync(join(repo, "m1.ts"), "main1\n");
    git(repo, "add", "m1.ts");
    git(repo, "commit", "-qm", "main 1");
    writeFileSync(join(repo, "m2.ts"), "main2\n");
    git(repo, "add", "m2.ts");
    git(repo, "commit", "-qm", "main 2");
    git(work, "fetch", "-q", "origin");

    // Even if recorded `base` was `origin/yuki/task-245`, automatic() stays on `origin/main`.
    const status = await workspaceStatus(
      { root: work, scope: "s2", base: "origin/yuki/task-245" },
      makeDeps(),
    );
    expect("status" in status).toBe(true);
    if (!("status" in status)) return;
    expect(status.status.comparison).toMatchObject({
      target: "origin/main",
      state: "diverged",
      ahead: 1,
      behind: 2,
    });

    // Direct selector rules: configured defaultBranch > origin/HEAD > main/master > non-task hint.
    const refs = new Map([
      ["origin/main", "111"],
      ["origin/develop", "222"],
      ["origin/release", "333"],
      ["origin/release/v3", "334"],
      ["origin/yuki/task-245", "444"],
    ]);
    const defaults = new Map([["origin/HEAD", "origin/main"]]);
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { base: "origin/yuki/task-245" },
      ),
    ).toBe("origin/main");
    // Cached task branch in `defaultBranch` is ignored too.
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { defaultBranch: "yuki/task-245" },
      ),
    ).toBe("origin/main");
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { defaultBranch: "develop", base: "origin/yuki/task-245" },
      ),
    ).toBe("origin/develop");
    // Slash-containing defaultBranch and explicitBase match `origin/<name>`.
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { defaultBranch: "release/v3" },
      ),
    ).toBe("origin/release/v3");
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { defaultBranch: "develop", base: "release/v3", explicitBase: true },
      ),
    ).toBe("origin/release/v3");
    // Explicit task-branch base still falls back to project default remote branch.
    expect(
      selectAutomaticComparisonTarget(
        { refs, defaults },
        { base: "yuki/task-245", explicitBase: true },
      ),
    ).toBe("origin/main");
    // An unavailable configured branch matches neither a nested suffix nor another remote default.
    expect(
      selectAutomaticComparisonTarget(
        {
          refs: new Map([
            ["origin/feature/main", "555"],
            ["origin/develop", "666"],
          ]),
          defaults: new Map([["origin/HEAD", "origin/develop"]]),
        },
        { defaultBranch: "main" },
      ),
    ).toBeNull();
  });
});
