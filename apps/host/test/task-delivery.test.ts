import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  systemNoticeOf,
  type SystemNotice,
  type TaskRunStatus,
  type WorkspaceDeliveryRequest,
  type WorkspaceDeliveryView,
  type WorkspacePullRequestDetails,
} from "@yuki/client-contracts";
import { Store } from "@yuki/host-core/store";
import { TaskDelivery } from "../src/tasks/delivery";
import type { TaskRunner } from "../src/tasks/runner";
import type { Observation } from "../src/tasks/delivery-policy";
import type { Inspection } from "../src/tasks/delivery-observation";

const target = { taskId: "task", directoryId: "dir", branch: "feature" };
const green: WorkspacePullRequestDetails = {
  number: 1,
  url: "https://github.com/owner/repo/pull/1",
  state: "open",
  headSha: "a",
  baseSha: "b",
  baseBranch: "main",
  mergeState: "mergeable",
  checks: [{ name: "test", state: "passed" }],
};
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    db.close();
  }
});

function token(view: WorkspaceDeliveryView): string {
  assert.isDefined(view.token);
  return view.token;
}

class Fixture {
  readonly db = new DatabaseSync(":memory:");
  readonly store = new Store(this.db);
  readonly queued: string[] = [];
  readonly notices: SystemNotice[] = [];
  readonly workspaces = [{ ...target, path: "/repo" }];
  readonly interrupt = vi.fn<TaskRunner["interrupt"]>();
  last = "worker";
  status: TaskRunStatus = "completed";
  idle = true;
  readonly obs: Observation = {
    ...target,
    repo: "github.com/owner/repo",
    machineId: "local",
    path: "/repo",
    executor: "ada",
    remoteName: "origin",
    headSha: "a",
    remoteSha: "a",
    worktree: "clean",
    pr: { ...green },
    ciPassed: false,
    mergeReady: false,
    ciFailed: false,
    canPublish: true,
    hasChanges: true,
    base: "main",
    defaultBranch: "main",
  };
  readonly inspect = vi
    .fn<() => Promise<Inspection>>()
    .mockImplementation(async () => this.obs);

  constructor() {
    dbs.push(this.db);
    this.db.exec(
      `CREATE TABLE task(id TEXT PRIMARY KEY,status TEXT,archived_at INTEGER,assignee_agent TEXT);
       INSERT INTO task VALUES ('task','in_review',NULL,'ada');
       CREATE TABLE task_workspace(task_id TEXT,directory_id TEXT,path TEXT,branch TEXT,
         PRIMARY KEY(task_id,directory_id))`,
    );
    this.db.exec(
      readFileSync(
        new URL(
          "../src/migrations/0081-workspace-delivery.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    this.store.run(
      "INSERT INTO task_workspace(task_id,directory_id,path,branch) VALUES (?,?,'/repo','feature')",
      target.taskId,
      target.directoryId,
    );
  }

  open(): TaskDelivery {
    return new TaskDelivery({
      store: this.store,
      tasks: {
        get: () => ({
          assigneeAgentId: "ada",
          createdBy: { kind: "user", agentId: null },
          archivedAt: null,
          workspaceMode: "worktree",
          status: "in_review",
          workspaces: this.workspaces,
        }),
      },
      runs: {
        get: () => ({ status: this.status }),
      },
      inspect: this.inspect,
      runner: () => ({
        interrupt: this.interrupt,
        deliverySession: () =>
          this.idle ? { id: this.last, machineId: "local" } : undefined,
        queueDelivery: (_after, id, notice, save) => {
          save();
          this.notices.push(systemNoticeOf(notice));
          this.queued.push(id);
          this.last = id;
          this.status = "running";
        },
      }),
      warn: vi.fn<(message: string) => void>(),
    });
  }

  async start(
    service: TaskDelivery,
    options: Pick<
      WorkspaceDeliveryRequest,
      "fixCi" | "resolveConflicts" | "merge" | "mergeMethod"
    > = {},
  ): Promise<WorkspaceDeliveryView> {
    const view = await service.check(target);
    return service.check(target, {
      action: "start",
      token: token(view),
      ...options,
    });
  }

  fail(sha: string): void {
    this.obs.headSha = sha;
    this.obs.remoteSha = sha;
    this.obs.pr = {
      ...green,
      headSha: sha,
      checks: [{ name: "test", state: "failed" }],
    };
    this.obs.ciPassed = false;
    this.obs.ciFailed = true;
    this.obs.mergeReady = false;
    this.status = "completed";
  }
}

it("requires current evidence, deduplicates racing clients and never authorizes later writes on a one-shot request", async () => {
  const f = new Fixture();
  const service = f.open();
  f.obs.pr = null;
  f.obs.remoteSha = null;
  f.obs.worktree = "first";
  const first = await service.check(target);
  expect(first.actions).toEqual(["create", "draft", "push", "start"]);
  f.obs.worktree = "same line count, different bytes";
  await expect(
    service.check(target, { token: token(first), action: "create" }),
  ).rejects.toThrow(/changed/u);
  const current = await service.check(target);
  const request = {
    ...target,
    token: token(current),
    action: "create",
    merge: true,
  } as const;
  const replies = await Promise.allSettled([
    service.check(target, request),
    service.check(target, request),
  ]);
  expect(replies.map((r) => r.status).toSorted()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(f.queued).toHaveLength(1);
  f.obs.worktree = "clean";
  f.obs.remoteSha = "a";
  f.obs.pr = green;
  f.status = "completed";
  await service.poll();
  await service.poll();
  expect(f.queued).toHaveLength(1);
  expect(await service.check(target)).toMatchObject({ actions: ["start"] });
});

it("follows one PR from creation through authorized repairs and merges only the final head", async () => {
  const f = new Fixture();
  const service = f.open();
  f.obs.pr = null;
  f.obs.remoteSha = null;
  f.obs.mergeReady = false;
  const initial = await f.start(service, {
    fixCi: true,
    resolveConflicts: true,
    merge: true,
    mergeMethod: "rebase",
  });
  expect(initial.phase).toBe("creating");
  await service.poll();
  expect(f.queued).toHaveLength(1);

  f.fail("a");
  f.obs.pr = { ...green, mergeState: "conflicting" };
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "resolving",
    attempt: 1,
  });
  f.fail("b");
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "fixing",
    attempt: 1,
  });

  f.status = "completed";
  f.obs.headSha = "c";
  f.obs.remoteSha = "c";
  f.obs.pr = { ...green, headSha: "c" };
  f.obs.ciFailed = false;
  f.obs.ciPassed = true;
  await service.poll();
  expect(await service.check(target)).toMatchObject({ phase: "notifying" });
  f.status = "completed";
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "checking",
    reason: "approval",
  });
  f.obs.ciPassed = true;
  f.obs.mergeReady = true;
  await service.poll();
  const prepared = await service.prepare(
    { taskId: target.taskId, machineId: "local", id: f.last },
    "ada",
  );
  expect(prepared?.prompt).toContain("--rebase --match-head-commit c");
  f.status = "completed";
  f.obs.pr.state = "merged";
  await service.poll();
  const final = await service.check(target);
  expect(final.actions).toEqual([]);
  expect(f.queued).toHaveLength(5);
  expect(f.notices).toMatchObject(
    ["create", "resolve", "fix", "notify", "merge"].map((step) => ({
      kind: "prDelivery",
      automatic: true,
      step,
    })),
  );
});

it("notifies the current worker once per green commit without authorizing writes", async () => {
  const f = new Fixture();
  const service = f.open();
  await f.start(service);
  await service.poll();
  expect(f.queued).toHaveLength(0);
  f.obs.ciPassed = true;
  await service.poll();
  const run = { taskId: target.taskId, id: f.last, machineId: "local" };
  const notice = await service.prepare(run, "ada");
  expect(notice?.prompt).toContain("CI passed");
  expect(notice?.prompt).toContain(green.url);
  expect(notice?.prompt).not.toContain("gh pr merge");
  f.obs.ciPassed = false;
  expect(await service.prepare(run, "ada")).toBeUndefined();
  f.obs.ciPassed = true;
  service.close();
  f.status = "completed";
  const resumed = f.open();
  await resumed.poll();
  await resumed.poll();
  expect(await resumed.check(target)).toMatchObject({ phase: "ready" });
  expect(f.queued).toHaveLength(1);
});

it.each([false, true])(
  "reports green CI in one turn even with conflicts (resolve = %s)",
  async (resolveConflicts) => {
    const f = new Fixture();
    const service = f.open();
    f.obs.pr = { ...green, mergeState: "conflicting" };
    f.obs.ciPassed = true;
    const started = await f.start(service, { resolveConflicts });
    expect(started.phase).toBe(resolveConflicts ? "resolving" : "notifying");
    const turn = await service.prepare(
      { taskId: target.taskId, machineId: "local", id: f.last },
      "ada",
    );
    expect(turn?.prompt).toContain("CI passed");
    expect(turn?.prompt).toContain(
      resolveConflicts ? "Resolve merge conflicts" : "read-only",
    );
    f.status = "completed";
    await service.poll();
    expect(await service.check(target)).toMatchObject({ phase: "paused" });
    expect(f.queued).toHaveLength(1);
  },
);

it("resumes observation after a restart, waits for approval and pins the only allowed merge to the verified SHA", async () => {
  const f = new Fixture();
  f.obs.mergeReady = false;
  const first = f.open();
  await f.start(first, { merge: true });
  first.close();
  const service = f.open();
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "checking",
  });
  f.idle = false;
  f.obs.ciPassed = true;
  f.obs.mergeReady = true;
  await service.poll();
  expect(f.queued).toHaveLength(0);
  f.idle = true;
  await service.poll();
  await service.poll();
  expect(f.queued).toHaveLength(1);
  const run = { taskId: target.taskId, machineId: f.obs.machineId, id: f.last };
  const prepared = await service.prepare(run, "ada");
  expect(prepared?.prompt).toContain("--squash --match-head-commit a");
  f.obs.mergeReady = false;
  expect(await service.prepare(run, "ada")).toBeUndefined();
  f.status = "completed";
  f.obs.pr = { ...green, state: "merged" };
  await service.poll();
  expect(await service.check(target)).toMatchObject({ actions: [] });
  expect(f.queued).toHaveLength(1);
});

it.each(["pause", "shutdown"])(
  "ignores an in-flight CI result after %s",
  async (stop) => {
    const f = new Fixture();
    const service = f.open();
    f.obs.mergeReady = false;
    const job = await f.start(service, { merge: true });
    f.obs.ciPassed = true;
    f.obs.mergeReady = true;
    const pending = Promise.withResolvers<Inspection>();
    f.inspect.mockReturnValueOnce(pending.promise);
    const checking = service.poll();
    if (stop === "pause") {
      await service.check(target, { token: token(job), action: "pause" });
    } else {
      service.close();
    }
    pending.resolve(f.obs);
    await checking;
    expect(f.queued).toHaveLength(0);
    const resumed = f.open();
    await resumed.poll();
    if (stop === "pause") {
      expect(await resumed.check(target)).toMatchObject({ phase: "paused" });
      expect(f.queued).toHaveLength(0);
    } else {
      expect(await resumed.check(target)).toMatchObject({ phase: "merging" });
      expect(f.queued).toHaveLength(1);
    }
  },
);

it.each(["head", "pr", "worker", "another run", "checkout", "dirty"])(
  "cannot transfer a merge grant across changes to %s",
  async (change) => {
    const f = new Fixture();
    const service = f.open();
    f.obs.mergeReady = false;
    await f.start(service, { merge: true });
    f.obs.ciPassed = true;
    f.obs.mergeReady = true;
    if (change === "head") {
      f.obs.headSha = "other";
      f.obs.remoteSha = "other";
      f.obs.pr = { ...green, headSha: "other" };
    }
    if (change === "pr") {
      f.obs.pr = {
        ...green,
        number: 2,
        url: "https://github.com/owner/repo/pull/2",
      };
    }
    if (change === "worker") {
      f.obs.executor = "another";
    }
    if (change === "another run") {
      f.last = "ordinary-user-turn";
    }
    if (change === "checkout") {
      f.obs.path = "/another";
    }
    if (change === "dirty") {
      f.obs.worktree = "new edits";
    }
    await service.poll();
    expect(f.queued).toHaveLength(0);
    const after = await service.check(target);
    expect(after.actions).not.toContain("pause");
  },
);

it("requires separate repair permissions, handles conflicts first and stops if a fix makes no progress", async () => {
  const f = new Fixture();
  const service = f.open();
  f.fail("a");
  f.obs.pr = { ...green, mergeState: "conflicting" };
  await f.start(service, { fixCi: true });
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "paused",
    reason: "conflict",
  });
  expect(f.queued).toHaveLength(0);
  f.fail("a");
  expect(await f.start(service, { fixCi: true })).toMatchObject({
    phase: "fixing",
    attempt: 1,
  });
  f.status = "completed";
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "paused",
    reason: "noProgress",
  });
  expect(f.queued).toHaveLength(1);
});

it("bounds repairs across restarts even if the failing head keeps changing", async () => {
  const f = new Fixture();
  f.fail("a");
  let service = f.open();
  await f.start(service, { fixCi: true });
  for (const sha of ["b", "c", "d"]) {
    await service.poll();
    f.fail(sha);
    service.close();
    service = f.open();
  }
  await service.poll();
  expect(f.queued).toHaveLength(3);
  expect(await service.check(target)).toMatchObject({
    phase: "paused",
    reason: "limit",
  });
});

it("keeps an older machine read-only, and cannot create a PR from an empty or divergent branch", async () => {
  const f = new Fixture();
  const service = f.open();
  f.inspect.mockResolvedValueOnce({ error: "unavailable", pr: green });
  expect(await service.check(target)).toEqual({ actions: [], pr: green });
  f.obs.pr = null;
  f.obs.hasChanges = false;
  expect(await service.check(target)).toMatchObject({ actions: [] });
  f.obs.hasChanges = true;
  f.obs.canPublish = false;
  expect(await service.check(target)).toMatchObject({ actions: [] });
  expect(f.queued).toHaveLength(0);
});

it("never guesses between two worktrees on the same branch and skips provider reads while busy", async () => {
  const f = new Fixture();
  const service = f.open();
  f.workspaces.push({ ...target, directoryId: "second", path: "/another" });
  const ambiguous = { taskId: target.taskId, branch: target.branch };
  expect(await service.check(ambiguous)).toEqual({ actions: [] });
  await expect(
    service.check(ambiguous, { action: "start", token: "stale" }),
  ).rejects.toThrow(/changed/u);
  f.idle = false;
  expect(await service.check(target)).toEqual({ actions: [] });
  expect(f.inspect).not.toHaveBeenCalled();
  expect(f.queued).toHaveLength(0);
});

it("withdraws a queued push without promoting a draft or interrupting a running worker", async () => {
  const f = new Fixture();
  f.obs.pr = { ...green, state: "draft" };
  f.obs.worktree = "edits";
  const service = f.open();
  const view = await service.check(target);
  expect(view.actions).toEqual(["push"]);
  const job = await service.check(target, {
    action: "push",
    token: token(view),
  });
  expect(job.pr?.state).toBe("draft");
  f.status = "queued";
  await service.check(target, { action: "pause", token: token(job) });
  expect(f.interrupt).toHaveBeenCalledExactlyOnceWith(target.taskId, f.last);
  expect(
    await service.prepare(
      { taskId: target.taskId, id: f.last, machineId: "local" },
      "ada",
    ),
  ).toBeUndefined();
});

it("only observes by default, retries offline machines and stops polling when paused", async () => {
  const f = new Fixture();
  const service = f.open();
  await service.poll();
  expect(f.inspect).not.toHaveBeenCalled();
  f.obs.pr = { ...green, checks: [{ name: "test", state: "pending" }] };
  await f.start(service);
  f.inspect.mockResolvedValueOnce({ error: "unavailable" });
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "checking",
    reason: "unavailable",
  });
  f.fail("a");
  await service.poll();
  expect(await service.check(target)).toMatchObject({
    phase: "paused",
    reason: "ci",
  });
  f.inspect.mockClear();
  await service.poll();
  expect(f.inspect).not.toHaveBeenCalled();
  expect(f.queued).toHaveLength(0);
});

it.each(["archived_at=42", "assignee_agent='other'", "status='done'"])(
  "revokes on %s even if restored before the next tick",
  async (change) => {
    const f = new Fixture();
    f.obs.mergeReady = false;
    const service = f.open();
    expect(await f.start(service, { merge: true })).toMatchObject({
      actions: ["pause"],
      phase: "checking",
    });
    f.db.exec(`UPDATE task SET ${change};
      UPDATE task SET archived_at=NULL, assignee_agent='ada', status='in_review';`);
    service.close();
    f.obs.ciPassed = true;
    f.obs.mergeReady = true;
    const reopened = f.open();
    await reopened.poll();
    expect(await reopened.check(target)).toMatchObject({
      phase: "paused",
      reason: "changed",
    });
    expect(f.queued).toHaveLength(0);
  },
);

it("does not inherit an authorization when a checkout is recreated at the same path", async () => {
  const f = new Fixture();
  f.obs.mergeReady = false;
  const service = f.open();
  await f.start(service, { merge: true });
  f.db.exec(
    "UPDATE task_workspace SET path=NULL; UPDATE task_workspace SET path='/repo'",
  );
  f.obs.ciPassed = true;
  f.obs.mergeReady = true;
  await service.poll();
  expect(f.queued).toHaveLength(0);
  const next = await service.check(target);
  expect(next.actions).toEqual(["start"]);
});
