import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerFrame } from "@yuki/client-wire-proto";
import { workspaceFile } from "@yuki/remote/workspace-file";
import {
  diffBatchKey,
  workspaceDiff,
  workspaceDiffBatch,
  workspaceStatus,
  type WorkspaceOpsDeps,
} from "@yuki/remote/workspace-ops";
import type { Machine } from "../src/machine-work";
import { createConnection } from "../src/pipe/connection";
import { createWire } from "../src/pipe/wire-service";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { gitHere } from "../src/tasks/workspace";
import { op } from "../src/wire";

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

  it("completes status, diff, diffBatch, and file in 1 remote RPC each without extra root probes or git calls", async () => {
    const rpcLog: string[] = [];
    const localGit = gitHere("git").ask;
    const opsDeps: WorkspaceOpsDeps = {
      async git(args, cwd, what) {
        const r = await localGit(args, cwd, what);
        return r.ok
          ? { ok: true, stdout: r.stdout, said: "" }
          : { ok: false, stdout: "", said: r.said };
      },
    };
    const machine = {
      workspace: (opReq: Parameters<typeof workspaceFile>[0]) => {
        rpcLog.push(opReq.path ? "workspace.file" : "workspace.root");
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
        rpcLog.push("git.run:" + args.join(" "));
        return localGit(args, cwd, what);
      },
    } as unknown as Machine;

    const panel = makePanel(machine);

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

  it("falls back seamlessly when an older SSH daemon returns undefined for aggregated ops", async () => {
    const localGit = gitHere("git").ask;
    const machine = {
      workspace: workspaceFile,
      workspaceStatus: async () => undefined,
      workspaceDiff: async () => undefined,
      workspaceDiffBatch: async () => undefined,
      git: localGit,
    } as unknown as Machine;

    const panel = makePanel(machine);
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
      { id: 1, send: (frame) => replies.push(frame) },
      { wire, mounted: () => [] },
    );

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
});
