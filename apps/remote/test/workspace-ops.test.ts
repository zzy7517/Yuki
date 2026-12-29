import { expectPresent } from "../../../test/expect-present";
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
} from "@yuki/reposcan/project-files";
import {
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
} from "@yuki/remote-protocol";
import { runProgram } from "../src/run";
import { paths } from "../src/self";
import {
  countFileLinesLocal,
  diffBatchKey,
  parseRemoteRefs,
  selectAutomaticComparisonTarget,
  workspaceDiff,
  workspaceDiffBatch,
  workspaceStatus,
  type WorkspaceOpsDeps,
  type WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
import { filterIgnoredFiles, rankAtRiskPaths } from "@yuki/native";
import { keptForIgnoredFiles } from "@yuki/reposcan";
import {
  AT_RISK_RANK_GOLDEN,
  IGNORED_FILTER_GOLDEN,
  IGNORED_RETENTION_GOLDEN,
  PARSE_REMOTE_REFS_GOLDEN,
  TARGET_SELECTION_GOLDEN,
} from "../../../packages/reposcan/test/fixtures/workspace-comparison-golden";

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
      if (run.code === 0) {
        return { ok: true, stdout: run.stdout, said: "" };
      }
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
  it("bounds escaped diff text even for the first batch item and the single-file fallback", async () => {
    writeFileSync(join(work, "a.ts"), `${"\u0001".repeat(800)}\n`.repeat(1000));
    writeFileSync(join(work, "b.ts"), "small change\n");
    const where = { root: work, scope: "s1" };
    const single = await workspaceDiff({ ...where, path: "a.ts" }, makeDeps());
    const batch = await workspaceDiffBatch(
      { ...where, items: [{ path: "a.ts" }, { path: "b.ts" }] },
      makeDeps(),
    );
    for (const reply of [single, batch]) {
      expect
        .soft(Buffer.byteLength(JSON.stringify(reply)))
        .toBeLessThan(2 * 1024 * 1024);
      expect
        .soft(() => encodeJson({ jsonrpc: "2.0", id: 1, result: reply }, 1, 0))
        .not.toThrow();
    }
    expect("diff" in single && single.diff.truncated).toBe(true);
    expect(
      "results" in batch && batch.results[diffBatchKey("a.ts")],
    ).toMatchObject({ ok: true, diff: { truncated: true } });
    expect(
      "results" in batch && batch.results[diffBatchKey("b.ts")],
    ).toMatchObject({ ok: true, diff: { plus: 1 } });
  });

  it("bounds a new file after JSON escaping without losing the visible line count", async () => {
    const path = "new-file.txt";
    writeFileSync(join(work, path), `${"\u0002".repeat(800)}\n`.repeat(600));
    const answer = await workspaceDiff(
      { root: work, scope: "s1", path },
      makeDeps(),
    );
    if (!("diff" in answer)) {
      throw new Error("expected a new file");
    }
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(
      2 * 1024 * 1024,
    );
    expect(answer.diff.truncated).toBe(true);
    expect(answer.diff.plus).toBe(answer.diff.hunks[0]?.lines.length);
    expect(answer.diff.plus).toBeGreaterThan(0);
  });

  it("keeps a status failure distinct from an unchanged path", async () => {
    const deps = makeDeps();
    const faulty: WorkspaceOpsDeps = {
      git: async (args, cwd, what, opts) =>
        args.includes("status")
          ? Promise.resolve({ ok: false, stdout: "", said: "status failed" })
          : deps.git(args, cwd, what, opts),
    };
    const where = { root: work, scope: "s1" };
    const single = await workspaceDiff({ ...where, path: "a.ts" }, faulty);
    const batch = await workspaceDiffBatch(
      { ...where, items: [{ path: "a.ts" }] },
      faulty,
    );
    expect
      .soft(single)
      .toEqual({ error: "git_failed", detail: "status failed" });
    expect("results" in batch && batch.results[diffBatchKey("a.ts")]).toEqual({
      ok: false,
      error: "git_failed",
      detail: "status failed",
    });
  });

  it.each(
    process.platform === "win32"
      ? ["a file.ts"]
      : ["a file.ts", "a\tfile.ts", 'a "quoted" file.ts'],
  )(
    "preserves a tracked path %j in single and batch differences",
    async (path) => {
      writeFileSync(join(work, path), "before\n");
      git(work, "add", path);
      git(work, "commit", "-qm", "track spaced filename");
      writeFileSync(join(work, path), "after\n");
      const where = { root: work, scope: "s1" };
      const single = await workspaceDiff({ ...where, path }, makeDeps());
      const batch = await workspaceDiffBatch(
        { ...where, items: [{ path }] },
        makeDeps(),
      );
      const expected = {
        change: "modified",
        from: null,
        path,
        plus: 1,
        minus: 1,
      };
      expect.soft(single).toMatchObject({ diff: expected });
      expect(
        "results" in batch && batch.results[diffBatchKey(path)],
      ).toMatchObject({ ok: true, diff: expected });
    },
  );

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
    if (!("status" in reply)) {
      return;
    }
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
    if (!("status" in statusReply)) {
      return;
    }
    const snapshot = expectPresent(
      expectPresent(statusReply.status.comparison).committed,
    ).snapshot;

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
    if (!("status" in statusReply)) {
      throw new Error("expected status");
    }
    const snapshot = expectPresent(
      expectPresent(statusReply.status.comparison).committed,
    ).snapshot;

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
    if (!("results" in workingBatch)) {
      return;
    }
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
    if (!("results" in committedBatch)) {
      return;
    }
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

    // A patch too large for the multi-file read may be retried without resolving a new snapshot.
    const retries: string[] = [];
    const individual = makeDeps(retries);
    const fallback = await workspaceDiffBatch(
      {
        root: work,
        scope: "s1",
        committed: snapshot,
        items: [{ path: "a.ts" }, { path: "renamed.ts", from: "gone.ts" }],
      },
      {
        git: async (args, cwd, what, options) =>
          options?.maxStdout !== undefined && args.includes("--unified=3")
            ? Promise.resolve({ ok: false, stdout: "", said: "too large" })
            : individual.git(args, cwd, what, options),
      },
    );
    expect(fallback).toEqual(committedBatch);
    for (const command of ["for-each-ref", "merge-base", "--raw"]) {
      expect(retries.filter((call) => call.includes(command))).toHaveLength(1);
    }
    expect(retries.filter((call) => call.includes("--unified=3"))).toHaveLength(
      2,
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
    if (!("status" in statusReply)) {
      throw new Error("expected status");
    }
    const snapshot = expectPresent(
      expectPresent(statusReply.status.comparison).committed,
    ).snapshot;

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

  it("refreshes each remote when concurrent comparisons select different explicit bases", async () => {
    git(work, "remote", "add", "fork", repo);
    git(work, "fetch", "-q", "fork");
    const calls: string[] = [];
    const deps = makeDeps(calls);
    await Promise.all(
      ["origin/main", "fork/main"].map(async (base) =>
        workspaceStatus(
          {
            root: work,
            scope: "compare",
            refreshRemote: true,
            base,
            explicitBase: true,
          },
          deps,
        ),
      ),
    );
    const fetches = calls.filter((call) => call.includes(" fetch "));
    expect(fetches).toHaveLength(2);
    for (const remote of ["origin", "fork"]) {
      expect(fetches.some((call) => call.includes(`-- ${remote} `))).toBe(true);
    }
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
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    for (const done of releases) {
      done();
    }
    const [one, two] = await Promise.all([first, second]);

    expect(fetches).toBe(1);
    expect(fetchLimitMs).toBe(60_000);
    for (const reply of [one, two]) {
      expect("status" in reply).toBe(true);
      if (!("status" in reply)) {
        continue;
      }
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
    let socket: ReturnType<typeof createConnection> | undefined = undefined;
    for (let i = 0; i < 40; i++) {
      try {
        socket = await new Promise((resolve, reject) => {
          const s = createConnection(at.socket);
          s.once("connect", () => {
            resolve(s);
          });
          s.once("error", reject);
        });
        break;
      } catch {
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
    }
    expect(socket).toBeDefined();
    const decoder = new FrameDecoder();
    const pending = new Map<number, (result: unknown) => void>();
    expectPresent(socket).on("data", (chunk: Buffer) => {
      for (const frame of decodeAllFrames(decoder, chunk)) {
        if (frame.type !== FrameType.Regular) {
          continue;
        }
        const msg = parseJson(frame.payload);
        if (!("method" in msg) && typeof msg.id === "number") {
          pending.get(msg.id)?.(msg.result);
          pending.delete(msg.id);
        }
      }
    });
    let nextId = 1;
    const call = async (method: string, params: Record<string, unknown>) =>
      new Promise<unknown>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        expectPresent(socket).write(
          encodeJson({ jsonrpc: "2.0", id, method, params }, id, 0),
        );
      });

    try {
      const hello = (await call("hello", {})) as { capabilities: string[] };
      expect(hello.capabilities).toEqual(
        expect.arrayContaining([
          "workspace.status",
          "workspace.diff",
          "workspace.diffBatch",
          "workspace.pullRequest",
          "workspace.pullRequestDiff",
          "workspace.pullRequestDetails",
        ]),
      );
      expect(hello.capabilities).not.toContain("workspace.reviewTree");
      expect(hello.capabilities).not.toContain("workspace.hostedReview");
      expect(
        await call("workspace.pullRequestDiff", {
          root: work,
          url: "https://example.invalid/another/project/pull/7",
        }),
      ).toEqual({ error: "unsupported" });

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

      // A detached remote must never turn a legacy "no PR" into permission to publish.
      git(repo, "remote", "remove", "origin");
      const request = { root: work, scope: "s1", branch: "topic" };
      expect(await call("workspace.pullRequestDetails", request)).toEqual({
        details: null,
      });
      expect(
        await call("workspace.pullRequestDetails", {
          ...request,
          delivery: true,
        }),
      ).toEqual({ details: null, error: "unavailable" });
    } finally {
      await call("daemon.stop", { force: true });
      expectPresent(socket).destroy();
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
    if (!("status" in status)) {
      return;
    }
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

  it("matches shared local/remote golden vectors and serves identical multi-remote, detached, deleted, Unicode-rename, and oversized-diff replies over daemon RPC", async () => {
    for (const fixture of PARSE_REMOTE_REFS_GOLDEN) {
      const parsed = parseRemoteRefs(fixture.stdout);
      expect([...parsed.refs.entries()], fixture.name).toEqual(
        fixture.expectedRefs,
      );
      expect([...parsed.defaults.entries()], fixture.name).toEqual(
        fixture.expectedDefaults,
      );
    }
    for (const fixture of TARGET_SELECTION_GOLDEN) {
      expect(
        selectAutomaticComparisonTarget(
          {
            refs: new Map(fixture.refs),
            defaults: new Map(fixture.defaults),
          },
          fixture.options,
        ),
        fixture.name,
      ).toBe(fixture.expectedAutomatic);
    }
    for (const fixture of IGNORED_FILTER_GOLDEN) {
      expect(
        filterIgnoredFiles(fixture.stdout, fixture.maxRows),
        fixture.name,
      ).toEqual({
        rows: [...fixture.expectedRows],
        truncated: fixture.expectedTruncated,
      });
    }
    for (const fixture of AT_RISK_RANK_GOLDEN) {
      expect(
        rankAtRiskPaths(fixture.paths, fixture.sampleLimit),
        fixture.name,
      ).toEqual([...fixture.expected]);
    }
    for (const c of IGNORED_RETENTION_GOLDEN) {
      expect(keptForIgnoredFiles(c.input), c.name).toBe(c.expected);
    }

    // Add a second remote `upstream` with its own HEAD (`develop`) and a same-name tag shadowing check.
    const upstream = join(root, "upstream");
    git(root, "init", "-q", "-b", "develop", upstream);
    writeFileSync(join(upstream, "u.ts"), "export const u = 1;\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", "upstream init");
    git(work, "remote", "add", "upstream", upstream);
    git(work, "fetch", "-q", "upstream");
    git(work, "remote", "set-head", "upstream", "develop");

    // Same-name tag `main` pointing to base commit.
    git(work, "tag", "main");

    // Shallow clone with incomplete history (depth=1) for local/remote parity.
    const deepOrigin = join(root, "deep-origin");
    const shallowRepo = join(root, "shallow-repo");
    git(root, "init", "-q", "-b", "main", deepOrigin);
    writeFileSync(join(deepOrigin, "f.txt"), "1\n");
    git(deepOrigin, "add", ".");
    git(deepOrigin, "commit", "-qm", "c1");
    writeFileSync(join(deepOrigin, "f.txt"), "2\n");
    git(deepOrigin, "commit", "-qam", "c2");
    git(root, "clone", "-q", "--depth=1", `file://${deepOrigin}`, shallowRepo);
    git(shallowRepo, "checkout", "-q", "-b", "shallow-topic");
    writeFileSync(join(shallowRepo, "s.txt"), "s\n");
    git(shallowRepo, "add", ".");
    git(shallowRepo, "commit", "-qm", "shallow-commit");
    // Advance origin beyond shallow boundary without fetching ancestor.
    writeFileSync(join(deepOrigin, "f.txt"), "3\n");
    git(deepOrigin, "commit", "-qam", "c3");
    writeFileSync(join(deepOrigin, "f.txt"), "4\n");
    git(deepOrigin, "commit", "-qam", "c4");
    git(shallowRepo, "fetch", "-q", "--depth=1", "origin", "main");

    // Unicode rename + heavy-escape oversized diff + detached HEAD.
    git(work, "config", "core.quotePath", "true");
    mkdirSync(join(work, "目录"), { recursive: true });
    const oldUnicode = "目录/原名-🌱.ts";
    const newUnicode = "目录/改名-🌳.ts";
    writeFileSync(
      join(work, oldUnicode),
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const n = 1;\n",
    );
    git(work, "add", ".");
    git(work, "commit", "-qm", "add unicode");
    git(work, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(work, "mv", oldUnicode, newUnicode);
    writeFileSync(
      join(work, newUnicode),
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const n = 2;\n",
    );
    git(work, "add", ".");
    git(work, "commit", "-qm", "rename unicode");
    git(work, "checkout", "-q", "--detach");
    git(work, "config", "status.showUntrackedFiles", "no");
    const hiddenFile = ".hidden-draft";
    writeFileSync(join(work, hiddenFile), "hidden\ndraft\n");
    const heavyFile = "oversized.txt";
    writeFileSync(
      join(work, heavyFile),
      `${"\u0001".repeat(800)}\n`.repeat(900),
    );

    const home = join(root, "daemon-golden-home");
    const at = paths(home);
    const daemonPromise = runDaemon({
      paths: at,
      loginShell: false,
      idleMs: 60_000,
    });
    let socket: ReturnType<typeof createConnection> | undefined = undefined;
    for (let i = 0; i < 40; i++) {
      try {
        socket = await new Promise((resolve, reject) => {
          const s = createConnection(at.socket);
          s.once("connect", () => {
            resolve(s);
          });
          s.once("error", reject);
        });
        break;
      } catch {
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
    }
    expect(socket).toBeDefined();
    const decoder = new FrameDecoder();
    const pending = new Map<number, (result: unknown) => void>();
    expectPresent(socket).on("data", (chunk: Buffer) => {
      for (const frame of decodeAllFrames(decoder, chunk)) {
        if (frame.type !== FrameType.Regular) {
          continue;
        }
        const msg = parseJson(frame.payload);
        if (!("method" in msg) && typeof msg.id === "number") {
          pending.get(msg.id)?.(msg.result);
          pending.delete(msg.id);
        }
      }
    });
    let nextId = 1;
    const call = async (method: string, params: Record<string, unknown>) =>
      new Promise<unknown>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        expectPresent(socket).write(
          encodeJson({ jsonrpc: "2.0", id, method, params }, id, 0),
        );
      });

    try {
      const localDeps = makeDeps();
      const queries: readonly WorkspaceStatusRequest[] = [
        { root: work, scope: "g1" },
        { root: work, scope: "g1", remoteName: "upstream" },
        { root: work, scope: "g1", savedComparison: "origin/deleted-branch" },
        { root: shallowRepo, scope: "g1" },
      ];
      for (const params of queries) {
        const localReply = await workspaceStatus(params, localDeps);
        const remoteReply = await call("workspace.status", { ...params });
        expect(remoteReply).toEqual(localReply);
      }

      const localShallow = await workspaceStatus(
        { root: shallowRepo, scope: "g1" },
        localDeps,
      );
      expect(
        "status" in localShallow && localShallow.status.comparison,
      ).toMatchObject({
        target: "origin/main",
        state: "unrelated",
      });

      const localHiddenDiff = await workspaceDiff(
        { root: work, scope: "g1", path: hiddenFile },
        localDeps,
      );
      const remoteHiddenDiff = await call("workspace.diff", {
        root: work,
        scope: "g1",
        path: hiddenFile,
      });
      expect(remoteHiddenDiff).toEqual(localHiddenDiff);
      expect("diff" in localHiddenDiff && localHiddenDiff.diff).toMatchObject({
        path: hiddenFile,
        change: "untracked",
        plus: 2,
        minus: 0,
      });

      const localDetached = await workspaceStatus(
        { root: work, scope: "g1" },
        localDeps,
      );
      expect("status" in localDetached).toBe(true);
      if (!("status" in localDetached)) {
        return;
      }
      expect(localDetached.status.branch).toBeNull();
      expect(localDetached.status.comparison).toMatchObject({
        target: "origin/main",
        state: "detached",
        committed: {
          changes: [{ path: newUnicode, from: oldUnicode, change: "renamed" }],
        },
      });

      const snapshot = expectPresent(
        expectPresent(localDetached.status.comparison).committed,
      ).snapshot;
      const localRename = await workspaceDiff(
        { root: work, scope: "g1", path: newUnicode, committed: snapshot },
        localDeps,
      );
      const remoteRename = await call("workspace.diff", {
        root: work,
        scope: "g1",
        path: newUnicode,
        committed: snapshot,
      });
      expect(remoteRename).toEqual(localRename);

      const localBatch = await workspaceDiffBatch(
        {
          root: work,
          scope: "g1",
          items: [{ path: heavyFile }, { path: newUnicode }],
        },
        localDeps,
      );
      const remoteBatch = await call("workspace.diffBatch", {
        root: work,
        scope: "g1",
        items: [{ path: heavyFile }, { path: newUnicode }],
      });
      expect(remoteBatch).toEqual(localBatch);
      expect(Buffer.byteLength(JSON.stringify(remoteBatch))).toBeLessThan(
        2 * 1024 * 1024,
      );
      expect(() =>
        encodeJson({ jsonrpc: "2.0", id: 99, result: remoteBatch }, 99, 0),
      ).not.toThrow();
    } finally {
      await call("daemon.stop", { force: true });
      expectPresent(socket).destroy();
      await daemonPromise;
    }
  });
});
