import { clientHello, type ServerFrame } from "@yuki/client-wire-proto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { workspaceFile } from "@yuki/reposcan/workspace-file";
import {
  DIFF_LINES_MAX,
  diffBatchKey,
  LINE_CHARS_MAX,
  workspaceDiff,
  workspaceDiffBatch,
  workspaceStatus,
  type WorkspaceOpsDeps,
} from "@yuki/reposcan/workspace-ops";
import type { Machine } from "../src/machine-work";
import { createConnection } from "../src/pipe/connection";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { gitHere } from "../src/tasks/workspace";
import { op } from "@yuki/host-core/wire";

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

let root: string;
let work: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-host-wsfast-"));
  work = join(root, "work");
  git(root, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.ts"), "one\n");
  writeFileSync(join(work, "b.ts"), "two\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "init");
  writeFileSync(join(work, "a.ts"), "one-edited\n");
  writeFileSync(join(work, "c.ts"), "brand-new\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SSH single-RTT workspace operations and legacy fallback", () => {
  function makePanel(machine: Machine) {
    return new TaskWorkspace({
      primaryId: "local",
      machineOf: () => machine,
      warn: () => undefined,
      projects: () => [
        {
          id: "p1",
          machineId: "ssh-1",
          directories: [{ id: "d1", machineId: "ssh-1", path: work }],
        },
      ],
      tasks: () => [
        {
          id: "t1",
          projectId: "p1",
          workspaceMode: "worktree",
          workspaces: [{ directoryId: "d1", path: work }],
        },
      ],
    });
  }

  function makeMachine(rpcLog: string[] = []) {
    const localGit = gitHere("git").ask;
    const opsDeps: WorkspaceOpsDeps = {
      async git(args, cwd, what) {
        const r = await localGit(args, cwd, what);
        return r.ok
          ? { ok: true, stdout: r.stdout, said: "" }
          : { ok: false, stdout: "", said: r.said };
      },
    };
    return {
      workspace: (opReq: Parameters<typeof workspaceFile>[0]) => {
        rpcLog.push(
          opReq.path !== undefined && opReq.path !== ""
            ? "workspace.file"
            : "workspace.root",
        );
        return workspaceFile(opReq);
      },
      workspaceStatus: (req: Parameters<typeof workspaceStatus>[0]) => {
        rpcLog.push("workspace.status");
        return workspaceStatus(req, opsDeps);
      },
      workspaceDiff: (req: Parameters<typeof workspaceDiff>[0]) => {
        rpcLog.push("workspace.diff");
        return workspaceDiff(req, opsDeps);
      },
      workspaceDiffBatch: (req: Parameters<typeof workspaceDiffBatch>[0]) => {
        rpcLog.push("workspace.diffBatch");
        return workspaceDiffBatch(req, opsDeps);
      },
      git: async (args: readonly string[], cwd: string, what: string) => {
        rpcLog.push(`git.run:${args.join(" ")}`);
        return localGit(args, cwd, what);
      },
    } as unknown as Machine;
  }

  it("completes status, diff, diffBatch, and file in 1 remote RPC each without extra root probes or git calls", async () => {
    const rpcLog: string[] = [];
    const panel = makePanel(makeMachine(rpcLog));

    const status = await panel.status("t1");
    expect(status.changes.map((c) => c.path)).toEqual(["a.ts", "c.ts"]);
    expect(rpcLog).toEqual(["workspace.status"]);

    rpcLog.length = 0;
    const diff = await panel.diff("t1", "c.ts");
    expect(diff.change).toBe("untracked");
    expect(diff.plus).toBe(1);
    expect(rpcLog).toEqual(["workspace.diff"]);

    rpcLog.length = 0;
    const batch = await panel.diffBatch("t1", [
      { path: "a.ts" },
      { path: "c.ts" },
    ]);
    expect(batch.results[diffBatchKey("a.ts")]).toMatchObject({
      ok: true,
      diff: { path: "a.ts", change: "modified" },
    });
    expect(batch.results[diffBatchKey("c.ts")]).toMatchObject({
      ok: true,
      diff: { path: "c.ts", change: "untracked" },
    });
    expect(rpcLog).toEqual(["workspace.diffBatch"]);

    rpcLog.length = 0;
    const file = await panel.file("t1", "a.ts");
    expect(file.kind).toBe("text");
    expect(file.lines).toEqual(["one-edited"]);
    expect(rpcLog).toEqual(["workspace.file"]);
  });

  function legacyPanel() {
    return makePanel({
      ...makeMachine(),
      workspaceStatus: async () => undefined,
      workspaceDiff: async () => undefined,
      workspaceDiffBatch: async () => undefined,
    });
  }

  it.skipIf(process.platform === "win32")(
    "counts untracked names containing separators like the aggregated reader",
    async () => {
      writeFileSync(join(work, "draft"), "one\n");
      writeFileSync(join(work, "draft:two"), "first\nsecond");
      writeFileSync(join(work, "line\nbreak"), "line\n");
      writeFileSync(join(work, "empty"), "");
      writeFileSync(join(work, "image"), Buffer.from([1, 0, 2]));
      const expected = await makePanel(makeMachine()).status("t1");
      const actual = await legacyPanel().status("t1");
      expect(actual.changes).toEqual(expected.changes);
    },
  );

  it.each(["aggregated", "legacy"])(
    "reads listed untracked files in %s diffs even when git status hides them",
    async (mode) => {
      git(work, "config", "status.showUntrackedFiles", "no");
      const panel =
        mode === "legacy" ? legacyPanel() : makePanel(makeMachine());
      const file = { path: "c.ts", change: "untracked", plus: 1 };
      const status = await panel.status("t1");
      expect(status.changes).toContainEqual(expect.objectContaining(file));

      const batch = await panel.diffBatch("t1", [
        { path: "a.ts" },
        { path: "c.ts" },
      ]);
      expect.soft(batch.results[diffBatchKey("c.ts")]).toMatchObject({
        ok: true,
        diff: file,
      });
      expect(await panel.diff("t1", "c.ts")).toMatchObject(file);
    },
  );

  it("agrees on conflicts, renames, binary data and truncation with or without aggregated ops", async () => {
    git(work, "mv", "b.ts", "moved.ts");
    writeFileSync(join(work, "binary.bin"), Buffer.from([1, 0, 2]));
    git(work, "add", "binary.bin");
    writeFileSync(
      join(work, "a.ts"),
      `${"x".repeat(LINE_CHARS_MAX + 1)}\n${"y\n".repeat(DIFF_LINES_MAX)}`,
    );
    // Three index stages represent an unresolved merge, without relying on a merge driver.
    const blobs = [
      git(work, "rev-parse", "HEAD:a.ts"),
      git(work, "rev-parse", "HEAD:b.ts"),
      git(work, "hash-object", "-w", "c.ts"),
    ];
    execFileSync("git", ["-C", work, "update-index", "--index-info"], {
      input: blobs
        .map((blob, i) => `100644 ${blob} ${i + 1}\tconflict.ts\n`)
        .join(""),
    });
    writeFileSync(join(work, "conflict.ts"), "unresolved\n");
    const aggregate = makePanel(makeMachine());
    const legacy = legacyPanel();
    const status = await aggregate.status("t1");
    expect(status.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "conflict.ts", change: "conflicted" }),
        expect.objectContaining({
          path: "moved.ts",
          from: "b.ts",
          change: "renamed",
        }),
      ]),
    );
    expect((await legacy.status("t1")).changes).toEqual(status.changes);
    const compare = async (path: string, from?: string) => {
      const diff = await aggregate.diff("t1", path, from);
      expect(await legacy.diff("t1", path, from)).toEqual(diff);
      return diff;
    };
    expect((await compare("binary.bin")).binary).toBe(true);
    expect((await compare("moved.ts", "b.ts")).from).toBe("b.ts");
    const long = await compare("a.ts");
    expect(long.truncated).toBe(true);
    expect(long.hunks[0]?.lines).toHaveLength(DIFF_LINES_MAX);
    expect(long.hunks[0]?.lines[1]?.text).toHaveLength(LINE_CHARS_MAX);
  });

  it("falls back seamlessly when an older SSH daemon returns undefined for aggregated ops", async () => {
    const panel = legacyPanel();
    const status = await panel.status("t1");
    expect(status.changes.map((c) => c.path)).toEqual(["a.ts", "c.ts"]);

    const diff = await panel.diff("t1", "c.ts");
    expect(diff.change).toBe("untracked");

    const batch = await panel.diffBatch("t1", [
      { path: "a.ts" },
      { path: "c.ts" },
    ]);
    expect(batch.results[diffBatchKey("a.ts")]).toMatchObject({
      ok: true,
      diff: { path: "a.ts", change: "modified" },
    });
    expect(batch.results[diffBatchKey("c.ts")]).toMatchObject({
      ok: true,
      diff: { path: "c.ts", change: "untracked" },
    });
  });
});

describe("wire unordered concurrency for read-only taskWorkspace ops", () => {
  it("does not block file/diff behind a slow in-flight status call on the same connection", async () => {
    const wire = createWire();
    const releaseStatus = Promise.withResolvers<void>();
    op(
      wire,
      "taskWorkspace",
      "status",
      async () => {
        await releaseStatus.promise;
        return {
          path: work,
          isGit: true,
          branch: "main",
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        };
      },
      { unordered: true },
    );
    op(
      wire,
      "taskWorkspace",
      "file",
      async () => ({
        path: "a.ts",
        kind: "text" as const,
        lines: ["fast"],
        truncated: false,
      }),
      { unordered: true },
    );

    const replies: ServerFrame[] = [];
    const conn = createConnection(
      {
        id: 1,
        send: (frame) => {
          replies.push(frame);
        },
      },
      { wire, mounted: () => [] },
    );
    await conn.handle(clientHello());

    // Fire slow status first, then fast file on the same socket.
    const slowStatus = conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-status",
        target: "taskWorkspace",
        action: "status",
        args: { taskId: "t1" },
      }),
    );
    await conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-file",
        target: "taskWorkspace",
        action: "file",
        args: { taskId: "t1", path: "a.ts" },
      }),
    );

    // `file` must have replied BEFORE `status` is released.
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-file"),
    ).toBe(true);
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(false);

    releaseStatus.resolve();
    await slowStatus;
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(true);
  });

  it("caches pullRequest per checkout+branch, coalesces in-flight calls, and degrades silently on legacy or failing daemons", async () => {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const machine = {
      workspacePullRequest: async () => {
        calls += 1;
        await gate.promise;
        return {
          pullRequest: {
            number: 2591,
            url: "https://github.com/org/repo/pull/2591",
            state: "open" as const,
            title: "Sidebar UI",
          },
        };
      },
    } as unknown as Machine;

    const panel = new TaskWorkspace({
      primaryId: "local",
      machineOf: () => machine,
      warn: () => undefined,
      projects: () => [
        {
          id: "p1",
          machineId: "ssh-1",
          directories: [{ id: "d1", machineId: "ssh-1", path: work }],
        },
      ],
      tasks: () => [
        {
          id: "t1",
          projectId: "p1",
          workspaceMode: "worktree",
          workspaces: [{ directoryId: "d1", path: work }],
        },
      ],
    });

    // Two concurrent calls coalesce into one backend lookup.
    const first = panel.pullRequest("t1", "d1", { branch: "yuki/task-274" });
    const second = panel.pullRequest("t1", "d1", { branch: "yuki/task-274" });
    gate.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(r1.pullRequest?.number).toBe(2591);
    expect(r2).toEqual(r1);

    // Subsequent call within TTL hits cache.
    const r3 = await panel.pullRequest("t1", "d1", { branch: "yuki/task-274" });
    expect(calls).toBe(1);
    expect(r3).toEqual(r1);

    // `refresh: true` bypasses cache.
    await panel.pullRequest("t1", "d1", {
      branch: "yuki/task-274",
      refresh: true,
    });
    expect(calls).toBe(2);

    // Legacy daemon returning undefined or rejecting degrades silently to null.
    const legacyPanel = new TaskWorkspace({
      primaryId: "local",
      machineOf: () =>
        ({
          workspacePullRequest: async () => undefined,
          workspacePullRequestDetails: async () => undefined,
        }) as unknown as Machine,
      warn: () => undefined,
      projects: () => [
        {
          id: "p1",
          machineId: "ssh-1",
          directories: [{ id: "d1", machineId: "ssh-1", path: work }],
        },
      ],
      tasks: () => [
        {
          id: "t1",
          projectId: "p1",
          workspaceMode: "worktree",
          workspaces: [{ directoryId: "d1", path: work }],
        },
      ],
    });
    expect(await legacyPanel.pullRequest("t1", "d1")).toEqual({
      pullRequest: null,
    });
    expect(await legacyPanel.pullRequestDetails("t1", "topic", "d1")).toEqual({
      details: null,
      error: "unavailable",
    });

    const failingPanel = new TaskWorkspace({
      primaryId: "local",
      machineOf: () =>
        ({
          workspacePullRequest: async () => {
            throw new Error("ssh timeout");
          },
          workspacePullRequestDetails: async () => {
            throw new Error("ssh timeout");
          },
        }) as unknown as Machine,
      warn: () => undefined,
      projects: () => [
        {
          id: "p1",
          machineId: "ssh-1",
          directories: [{ id: "d1", machineId: "ssh-1", path: work }],
        },
      ],
      tasks: () => [
        {
          id: "t1",
          projectId: "p1",
          workspaceMode: "worktree",
          workspaces: [{ directoryId: "d1", path: work }],
        },
      ],
    });
    expect(await failingPanel.pullRequest("t1", "d1")).toEqual({
      pullRequest: null,
    });
    expect(await failingPanel.pullRequestDetails("t1", "topic", "d1")).toEqual({
      details: null,
      error: "unavailable",
    });
    await expect(
      failingPanel.pullRequestDetails("t1", "topic", "unbound"),
    ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
  });

  it("never blocks taskWorkspace.status behind a slow taskWorkspace.pullRequest call", async () => {
    const wire = createWire();
    const releasePr = Promise.withResolvers<void>();
    op(
      wire,
      "taskWorkspace",
      "pullRequest",
      async () => {
        await releasePr.promise;
        return { pullRequest: null };
      },
      { unordered: true },
    );
    op(
      wire,
      "taskWorkspace",
      "status",
      async () => ({
        path: work,
        isGit: true,
        branch: "yuki/task-274",
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      }),
      { unordered: true },
    );

    const replies: ServerFrame[] = [];
    const conn = createConnection(
      {
        id: 1,
        send: (frame) => {
          replies.push(frame);
        },
      },
      { wire, mounted: () => [] },
    );
    await conn.handle(clientHello());

    const slowPr = conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-pr",
        target: "taskWorkspace",
        action: "pullRequest",
        args: { taskId: "t1" },
      }),
    );
    await conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-status",
        target: "taskWorkspace",
        action: "status",
        args: { taskId: "t1" },
      }),
    );

    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(true);
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-pr"),
    ).toBe(false);

    releasePr.resolve();
    await slowPr;
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-pr"),
    ).toBe(true);
  });
});
