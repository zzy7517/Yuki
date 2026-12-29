/*
 * The rules at work against machines (`WorkspaceCleanup`, the half of `tasks/cleanup.ts` that reads
 * each worktree and takes away what a rule takes): what it does when a machine answers, when one
 * does not, and what it holds of a task meanwhile.
 *
 * The machines here are fakes, each asked as a real one is (`WorkspaceMachine`), so what is read is
 * whatever a case says the machine said, and what was asked of it is kept. The verdict itself is
 * `cleanup.test.ts`'s; the whole host with real git is `workspaces.test.ts`'s.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  WorkspaceCleanupRun,
  WorkspaceCleanupRunRow,
} from "@yuki/client-contracts";
import type { WorktreeFacts } from "@yuki/reposcan";
import { describe, expect, it, vi } from "vitest";
import { until } from "./client";
import { WorkspaceCleanup, type WorkspaceMachine } from "../src/tasks/cleanup";
import { reclaimMachineLayerSlots } from "../src/tasks/layerfs-reclaim";
import { workspaceMachines } from "../src/tasks/workspace-machines";
import type { ProjectRecord } from "../src/projects";
import type { TaskRecord } from "../src/tasks/store";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const PATH = "/worktrees/p1/task-1";
const KEY = "task:t1:p1";

const clean: WorktreeFacts = {
  state: "present",
  branch: "yuki/task-1",
  head: "abc",
  changed: { staged: 0, unstaged: 0, untracked: 0 },
  ahead: 0,
  atRisk: { count: 0, samplePaths: [], complete: true },
  sizeBytes: 1024,
  said: null,
};

const devProject = (): ProjectRecord => {
  const dir = {
    id: "p1",
    machineId: "dev",
    path: "/repo/p1",
    git: true,
    position: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    id: "p1",
    mode: "local",
    machineId: "dev",
    name: "p1",
    kind: "project",
    ownerAgentId: null,
    shareReports: false,
    rustAcceleration: "inherit",
    archived: false,
    description: "",
    directories: [dir],
    primary: dir,
    repos: [],
    checkouts: [],
    machineConfigs: [],
    createdAt: 0,
    updatedAt: 0,
  };
};

/** A task done long ago, with a worktree in the first project, and any others a case gives. */
const doneTask = (over: Partial<TaskRecord> = {}): TaskRecord =>
  ({
    id: "t1",
    number: 1,
    title: "Done",
    status: "done",
    archivedAt: null,
    updatedAt: NOW - 10 * DAY,
    baseBranch: null,
    projectId: "p1",
    workspaces: [{ directoryId: "p1", path: PATH, branch: "yuki/task-1" }],
    ...over,
  }) as unknown as TaskRecord;

/** What a machine was asked to take away, with what. */
type TakeInput = Parameters<WorkspaceMachine["take"]>[0];

interface Machine extends WorkspaceMachine {
  /** Every `take`, in order, with what was asked. */
  taken: TakeInput[];
}

/** A promise a case opens when it is ready: a machine's `take` waits on it. */
function latch(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/**
 * A machine linked to this host, saying what `speak` says of a worktree it is asked of; its `take`
 * waits on `hold` when a case gives one, as a machine slow to answer does.
 */
function machine(
  id: string,
  speak: () => Promise<WorktreeFacts>,
  hold?: { wait: Promise<void> },
): Machine {
  const out: Machine = {
    id,
    name: id,
    online: true,
    taken: [],
    inspect: async () => speak(),
    leftovers: async () => ({ leftovers: [] }),
    async take(input) {
      out.taken.push(input);
      if (hold !== undefined) {
        await hold.wait;
      }
      return { result: "removed", branch: "none" };
    },
    async removeDead() {},
  };
  return out;
}

const silent = (): Promise<WorktreeFacts> =>
  Promise.reject(new Error("the machine did not answer"));

interface Yard {
  cleanup: WorkspaceCleanup;
  /** What was asked of the host around the rules, in order. */
  asked: string[];
  run(): Promise<WorkspaceCleanupRun>;
  remove(
    options?: Record<string, boolean>,
  ): Promise<{ rows: WorkspaceCleanupRunRow[] }>;
}

function yard(over: {
  machines: Machine[];
  tasks?: TaskRecord[];
  settings?: Record<string, unknown>;
  bloodTasks?: ConstructorParameters<typeof WorkspaceCleanup>[0]["bloodTasks"];
  /** Whether a run of the task is going, each time the rules ask. */
  running?: () => boolean;
}): Yard {
  const asked: string[] = [];
  let saved: unknown = over.settings ?? null;
  const cleanup = new WorkspaceCleanup({
    machines: () => over.machines,
    bloodTasks: over.bloodTasks,
    tasks: () => over.tasks ?? [doneTask()],
    // The directories the tasks work in, by id: a project is a piece of work with its own name.
    projects: () =>
      ["p1", "p2"].map((id) => {
        const one = {
          id,
          machineId: expectPresent(over.machines[0]).id,
          path: `/repo/${id}`,
          git: true,
          position: 0,
          createdAt: 0,
          updatedAt: 0,
        };
        return {
          id,
          machineId: one.machineId,
          name: id,
          kind: "project",
          archived: false,
          description: "",
          directories: [one],
          primary: one,
          createdAt: 0,
          updatedAt: 0,
        };
      }) as never,
    running: () => over.running?.() === true,
    settled: (taskId) => void asked.push(`settled ${taskId}`),
    hasChildren: () => false,
    letGo: (taskId) => void asked.push(`letGo ${taskId}`),
    clearWorktree: (taskId, directoryId) => {
      asked.push(`clearWorktree ${taskId} ${directoryId}`);
      return true;
    },
    settings: {
      get: () => saved,
      set: (_key: string, value: unknown) => {
        saved = value;
      },
    },
    // No run is kept here but the one a case reads back: a store that remembers the last is enough.
    store: {
      readAll: () => [],
      run: () => ({ changes: 0 }),
    },
    localRoot: "/worktrees",
    now: () => NOW,
  });
  return {
    cleanup,
    asked,
    run: () => cleanup.run("run-now"),
    remove: (options = {}) => cleanup.remove([KEY], options),
  };
}

describe("the rules at work against a machine", () => {
  it("keeps a leftover reclaimed after inspection even with discardChanges", async () => {
    const tasks: TaskRecord[] = [];
    const here = machine("here", async () => clean);
    here.leftovers = async () => ({
      leftovers: [{ path: PATH, projectId: "p1", number: 77 }],
    });
    const { cleanup } = yard({
      machines: [here],
      tasks,
      running: () => tasks.length > 0,
    });
    await cleanup.scan();
    const inspect = Promise.withResolvers<WorktreeFacts>();
    here.inspect = vi.fn<Machine["inspect"]>().mockReturnValue(inspect.promise);
    const key = `leftover:here:${PATH}`;
    const result = cleanup.remove([key], { discardChanges: true });
    inspect.resolve(clean);
    // The inspection's catch handler and removeLeftover resume before the policy resolves.
    await Promise.resolve();
    await Promise.resolve();
    tasks.push(doneTask({ status: "in_progress" }));
    expect(await result).toEqual({
      rows: [{ key, outcome: "kept", cause: "missing" }],
    });
    expect(here.taken).toEqual([]);
  });

  it("rechecks claimed worktrees after the policy RPC and releases the lock when ownership changed", async () => {
    const tasks = [doneTask()];
    const here = machine("here", async () => clean);
    const entered = Promise.withResolvers<void>();
    const policy = Promise.withResolvers<boolean>();
    const lockRelease = vi.fn(async () => true);
    const setup = yard({
      machines: [here],
      tasks,
      bloodTasks: {
        closed: false,
        lockTryAcquire: async () => ({ acquired: true, token: 23 }),
        lockRelease,
        effectiveKeepIgnored: async () => {
          entered.resolve();
          return policy.promise;
        },
      },
    });
    const result = setup.remove({ discardChanges: true });
    await entered.promise;
    tasks[0] = doneTask({ id: "another", status: "in_progress" });
    policy.resolve(false);
    expect(await result).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "missing" }],
    });
    expect(here.taken).toEqual([]);
    expect(lockRelease).toHaveBeenCalledWith("t1", 23);
    expect(setup.cleanup.taking("t1")).toBe(false);
  });

  it("does not delete a branch just because its name looks like a task suggestion", async () => {
    const branch = "yuki/fix-login";
    const here = machine("here", async () => ({ ...clean, branch }));
    const setup = yard({
      machines: [here],
      tasks: [
        doneTask({ workspaces: [{ directoryId: "p1", path: PATH, branch }] }),
      ],
    });
    const { rows } = await setup.remove({ deleteBranches: true });
    expect(rows).toMatchObject([{ outcome: "removed" }]);
    expect(here.taken).toHaveLength(1);
    expect(here.taken[0]).not.toHaveProperty("deleteBranch");
  });

  it("takes a finished task's clean worktree away, read twice before it goes", async () => {
    let reads = 0;
    const here = machine("here", async () => {
      reads += 1;
      return clean;
    });
    const { run, asked } = yard({ machines: [here] });
    const did = await run();
    expect(did.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
    expect(did.rows).toEqual([
      { key: KEY, outcome: "removed", rule: "finished", branch: "none" },
    ]);
    // Read, judged, read again, judged again: then taken, and the runner told it may start a run.
    expect(reads).toBe(2);
    expect(asked).toEqual(["clearWorktree t1 p1", "letGo t1", "settled t1"]);
  });

  it("reports writable disk usage only from the current machine scan, without changing the verdict", async () => {
    const far = machine("far", async () => clean);
    const { cleanup } = yard({ machines: [far] });
    far.leftovers = async () => ({
      leftovers: [],
      layerOverlays: { [PATH]: 4096 },
    });
    await cleanup.scan();
    const view = cleanup.list()[0];
    expect(view?.facts).toMatchObject({
      sizeBytes: 1024,
      layerfsOverlayBytes: 4096,
    });
    far.leftovers = async () => ({ leftovers: [] });
    await cleanup.scan();
    expect(cleanup.list()[0]?.facts?.layerfsOverlayBytes).toBeUndefined();
    expect(cleanup.list()[0]?.verdict).toEqual(view?.verdict);
  });

  it("keeps a worktree whose machine would not answer, and takes nothing on an older reading", async () => {
    // An hour ago the machine said the worktree was clean, and the page still holds that (a
    // machine silent for a moment is not "unreadable" there). What is in a worktree changes, and
    // an ignored file's copy is looked for by the read alone, so nothing is taken on the old
    // reading: not by a rule, and not by hand either.
    let speaking: () => Promise<WorktreeFacts> = async () => clean;
    const far = machine("far", () => speaking());
    const { run, remove, cleanup } = yard({ machines: [far] });
    await cleanup.scan();
    expect(cleanup.list()[0]?.facts?.state).toBe("present");
    speaking = silent;
    expect(await run()).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "unreadable" }],
    });
    expect(await remove()).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "unreadable" }],
    });
    expect(await remove({ discardChanges: true })).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "unreadable" }],
    });
    expect(far.taken).toEqual([]);
    // The page is not told the worktree became unreadable: it still has the last thing said.
    expect(cleanup.list()[0]?.facts?.state).toBe("present");
  });

  it("keeps a worktree read clean when the machine falls silent before the second read", async () => {
    let reads = 0;
    const flaky = machine("far", async () => {
      reads += 1;
      return reads === 1 ? clean : silent();
    });
    const { run } = yard({ machines: [flaky] });
    expect(await run()).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "unreadable" }],
    });
    expect(flaky.taken).toEqual([]);
  });

  it("asks once more whether a run is going as it takes the task, and leaves the worktree if one is", async () => {
    // The rules asked three times and heard no run; between their last reading and the hold a
    // run started. The question is asked again where the hold is taken, and that answer wins.
    let asked = 0;
    const here = machine("here", async () => clean);
    const { run } = yard({ machines: [here], running: () => ++asked === 4 });
    expect(await run()).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "run-going" }],
    });
    expect(here.taken).toEqual([]);
  });

  it("holds the task while its worktree is being taken, and says when it is let go", async () => {
    // A run of the task must not start in the directory while git is taking it away: the runner
    // reads `taking` before it starts one, and is told by `settled` to look at the queue again.
    const gate = latch();
    const here = machine("here", async () => clean, gate);
    const { run, cleanup, asked } = yard({ machines: [here] });
    expect(cleanup.taking("t1")).toBe(false);
    const going = run();
    await until(
      () => here.taken.length === 1,
      "the machine to be asked to take it",
    );
    expect(cleanup.taking("t1")).toBe(true);
    expect(asked).toEqual([]);
    gate.open();
    expect((await going).counts.removed).toBe(1);
    expect(cleanup.taking("t1")).toBe(false);
    expect(asked).toEqual(["clearWorktree t1 p1", "letGo t1", "settled t1"]);
  });

  it("lets the task go even when the machine refuses to take the worktree", async () => {
    const here = machine("here", async () => clean);
    here.take = async () => {
      throw new Error("git refused");
    };
    const { run, cleanup, asked } = yard({ machines: [here] });
    expect((await run()).counts.failed).toBe(1);
    expect(cleanup.taking("t1")).toBe(false);
    expect(asked).toEqual(["settled t1"]);
  });

  it("lets the task's sessions go when the worktree they work from is gone, though another one is there", async () => {
    // A task in two projects works from the first's worktree. That one going leaves its session
    // nowhere to be, while the other project's worktree is still the task's.
    const here = machine("here", async () => clean);
    const task = doneTask({
      workspaces: [
        { directoryId: "p1", path: PATH, branch: "yuki/task-1" },
        {
          directoryId: "p2",
          path: "/worktrees/p2/task-1",
          branch: "yuki/task-1",
        },
      ],
    });
    const { cleanup, asked } = yard({ machines: [here], tasks: [task] });
    await cleanup.remove([KEY]);
    expect(asked).toEqual(["clearWorktree t1 p1", "letGo t1", "settled t1"]);
  });

  it("keeps ignored files the checkout has no copy of when a removal is by hand, until the user says to take them", async () => {
    // The protection a rule is held to is not slipped by a press: git removes an ignored file
    // without a word, and nothing else would say it had been there.
    const secrets: WorktreeFacts = {
      ...clean,
      atRisk: { count: 1, samplePaths: [".env"], complete: true },
    };
    const here = machine("here", async () => secrets);
    const { remove } = yard({ machines: [here] });
    const kept = {
      rows: [{ key: KEY, outcome: "kept", cause: "ignored-files" }],
    };
    expect(await remove()).toEqual(kept);
    // Saying the uncommitted work may go says nothing of these.
    expect(await remove({ discardChanges: true })).toEqual(kept);
    expect(here.taken).toEqual([]);
    expect(await remove({ discardIgnoredFiles: true })).toMatchObject({
      rows: [{ outcome: "removed" }],
    });
    expect(here.taken).toHaveLength(1);
  });

  it("takes ignored files by hand without being asked when the protection is off", async () => {
    const secrets: WorktreeFacts = {
      ...clean,
      atRisk: { count: 1, samplePaths: [".env"], complete: true },
    };
    const here = machine("here", async () => secrets);
    const { remove } = yard({
      machines: [here],
      settings: { keepIgnoredFiles: false },
    });
    expect(await remove()).toMatchObject({ rows: [{ outcome: "removed" }] });
    expect(here.taken).toHaveLength(1);
  });

  it("looks once however many times a machine's link asks in the same moment", async () => {
    // A link is several moves — connecting, each stage of putting the program there, linked — and
    // the runner is told of each. Asked to look on each, every worktree of every machine was read
    // seven times over for one connection; one look after the last is what they asked for.
    vi.useFakeTimers();
    try {
      let reads = 0;
      const here = machine("here", async () => {
        reads += 1;
        return clean;
      });
      const { cleanup } = yard({ machines: [here] });
      for (let move = 0; move < 7; move += 1) {
        cleanup.schedule("linked");
      }
      await vi.advanceTimersByTimeAsync(1000);
      // Not yet: the moves are still coming.
      expect(reads).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      // One look for the seven, reading twice as a look does.
      expect(reads).toBe(2);
      expect(here.taken).toHaveLength(1);
      // And one for the next link, later: the fake host keeps the task's path, so it takes the
      // same worktree again.
      for (let move = 0; move < 7; move += 1) {
        cleanup.schedule("linked");
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(reads).toBe(4);
      expect(here.taken).toHaveLength(2);
      // Stopped, a look asked for goes nowhere.
      cleanup.schedule("linked");
      cleanup.stop();
      await vi.advanceTimersByTimeAsync(2000);
      expect(reads).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports per-machine LayerFS slots and safely unmounts only finished non-running mounts", async () => {
    const finishedPath = "/worktrees/p1/task-1";
    const runningPath = "/worktrees/p1/task-2";
    const activePath = "/worktrees/p1/task-3";
    const busyPath = "/worktrees/p1/task-4";
    const plainPath = "/worktrees/p1/task-5";

    const mounted = new Set<string>([
      finishedPath,
      runningPath,
      activePath,
      busyPath,
    ]);
    const unmountedCalls: string[] = [];

    const tasks: TaskRecord[] = [
      doneTask({
        id: "t1",
        number: 1,
        title: "Finished clean",
        status: "done",
        workspaces: [
          { directoryId: "p1", path: finishedPath, branch: "yuki/task-1" },
        ],
      }),
      doneTask({
        id: "t2",
        number: 2,
        title: "Running finished edge",
        status: "done",
        workspaces: [
          { directoryId: "p1", path: runningPath, branch: "yuki/task-2" },
        ],
      }),
      doneTask({
        id: "t3",
        number: 3,
        title: "Active in progress",
        status: "in_progress",
        workspaces: [
          { directoryId: "p1", path: activePath, branch: "yuki/task-3" },
        ],
      }),
      doneTask({
        id: "t4",
        number: 4,
        title: "Cancelled busy",
        status: "cancelled",
        workspaces: [
          { directoryId: "p1", path: busyPath, branch: "yuki/task-4" },
        ],
      }),
      doneTask({
        id: "t5",
        number: 5,
        title: "Plain Git worktree",
        status: "done",
        workspaces: [
          { directoryId: "p1", path: plainPath, branch: "yuki/task-5" },
        ],
      }),
    ];

    const hostMachine = machine("dev", async () => clean);
    hostMachine.leftovers = async (claimed) => ({
      leftovers: [],
      layerSlots: {
        mountedCount: mounted.size,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
      layerMounted: Object.fromEntries(
        claimed.filter((p) => mounted.has(p)).map((p) => [p, true]),
      ),
    });
    hostMachine.unmountLayer = async (path) => {
      unmountedCalls.push(path);
      if (path === busyPath) {
        return { outcome: "skipped", reason: "busy" };
      }
      mounted.delete(path);
      return { outcome: "unmounted" };
    };
    // A second machine without LayerFS must not appear in report.layerfsMachines.
    const plainMachine = machine("mac", async () => clean);

    const asked: string[] = [];
    const cleanup = new WorkspaceCleanup({
      machines: () => [hostMachine, plainMachine],
      tasks: () => tasks,
      projects: () => [devProject()],
      running: (taskId) => taskId === "t2",
      settled: (taskId) => void asked.push(`settled ${taskId}`),
      hasChildren: () => false,
      letGo: (taskId) => void asked.push(`letGo ${taskId}`),
      clearWorktree: (taskId, directoryId) => {
        asked.push(`clearWorktree ${taskId} ${directoryId}`);
        return true;
      },
      settings: { get: () => null, set: () => {} },
      store: {
        readAll: () => [],
        run: () => ({ changes: 0 }),
      },
      localRoot: "/worktrees",
      now: () => NOW,
    });

    await cleanup.scan();
    expect(cleanup.report().layerfsMachines).toEqual([
      {
        machineId: "dev",
        machineName: "dev",
        mountedCount: 4,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
    ]);
    const listBefore = cleanup.list();
    expect(listBefore.find((v) => v.taskId === "t1")?.layerfsMounted).toBe(
      true,
    );
    expect(listBefore.find((v) => v.taskId === "t2")?.running).toBe(true);
    expect(listBefore.find((v) => v.taskId === "t5")?.layerfsMounted).toBe(
      undefined,
    );

    const res = await cleanup.unmountFinished("dev");
    expect(res.counts).toEqual({
      unmounted: 1,
      skippedRunning: 1,
      skippedBusy: 1,
      skippedOther: 0,
      failed: 0,
    });
    // Never unmounts running (t2), active in_progress (t3), or plain git worktree (t5).
    expect(unmountedCalls).toEqual([finishedPath, busyPath]);
    expect(asked).toEqual([
      "clearWorktree t1 p1",
      "letGo t1",
      "settled t1",
      "settled t4",
    ]);
    // Slot count refreshed from 4 -> 3 after unmounting t1.
    expect(cleanup.report().layerfsMachines).toEqual([
      {
        machineId: "dev",
        machineName: "dev",
        mountedCount: 3,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
    ]);
    // Manually removing a mounted LayerFS worktree refreshes report().layerfsMachines immediately.
    hostMachine.take = async (input) => {
      mounted.delete(input.path);
      return { result: "removed", branch: "none" };
    };
    const removed = await cleanup.remove(["task:t4:p1"]);
    expect(removed.rows).toEqual([
      { key: "task:t4:p1", outcome: "removed", branch: "none" },
    ]);
    expect(cleanup.report().layerfsMachines).toEqual([
      {
        machineId: "dev",
        machineName: "dev",
        mountedCount: 2,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
    ]);
    // updateLayerSlots updates report immediately.
    cleanup.updateLayerSlots("dev", {
      mountedCount: 0,
      maxWorkspaces: 64,
      daemonRunning: false,
    });
    expect(cleanup.report().layerfsMachines).toEqual([
      {
        machineId: "dev",
        machineName: "dev",
        mountedCount: 0,
        maxWorkspaces: 64,
        daemonRunning: false,
      },
    ]);
  });

  it("reclaims ghost and host-owned orphan duplicate slots, skips Busy/Retained slots, and ignores other hosts' mounts", async () => {
    const freeFinishedPath = "/worktrees/task-456";
    const busyFinishedPath = "/worktrees/task-487";
    const activeBoundPath = "/worktrees/task-485-p1";
    const orphanDupPath = "/worktrees/task-485";
    const otherHostPath = "/worktrees/task-999";
    const ghostReclaimablePath = "/worktrees/task-446";
    const ghostRetainedPath = "/worktrees/task-447";

    const slots = new Map<
      string,
      {
        workspace: string;
        branch: string;
        path: string;
        claimedPath?: string;
        directoryId?: string;
        ghost: boolean;
        retained: boolean;
      }
    >([
      [
        freeFinishedPath,
        {
          workspace: "host:w456",
          branch: "w456",
          path: freeFinishedPath,
          claimedPath: freeFinishedPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        busyFinishedPath,
        {
          workspace: "host:w487",
          branch: "w487",
          path: busyFinishedPath,
          claimedPath: busyFinishedPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        activeBoundPath,
        {
          workspace: "host:w485b",
          branch: "w485b",
          path: activeBoundPath,
          claimedPath: activeBoundPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        orphanDupPath,
        {
          workspace: "host:w485a",
          branch: "w485a",
          path: orphanDupPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        otherHostPath,
        {
          workspace: "host:w999",
          branch: "w999",
          path: otherHostPath,
          directoryId: "foreign-host-dir",
          ghost: false,
          retained: false,
        },
      ],
      [
        ghostReclaimablePath,
        {
          workspace: "host:w446",
          branch: "w446",
          path: ghostReclaimablePath,
          directoryId: "p1",
          ghost: true,
          retained: false,
        },
      ],
      [
        ghostRetainedPath,
        {
          workspace: "host:w447",
          branch: "w447",
          path: ghostRetainedPath,
          directoryId: "p1",
          ghost: true,
          retained: true,
        },
      ],
    ]);

    const unmountCalls: string[] = [];
    const tasks: TaskRecord[] = [
      doneTask({
        id: "t487",
        number: 487,
        title: "Busy finished",
        status: "done",
        updatedAt: NOW - 2 * DAY,
        workspaces: [
          { directoryId: "p1", path: busyFinishedPath, branch: "yuki/t487" },
        ],
      }),
      doneTask({
        id: "t456",
        number: 456,
        title: "Idle finished",
        status: "done",
        updatedAt: NOW - DAY,
        workspaces: [
          { directoryId: "p1", path: freeFinishedPath, branch: "yuki/t456" },
        ],
      }),
      doneTask({
        id: "t485",
        number: 485,
        title: "Active in review",
        status: "in_review",
        workspaces: [
          { directoryId: "p1", path: activeBoundPath, branch: "yuki/t485" },
        ],
      }),
    ];

    const hostMachine = machine("dev", async () => clean);
    hostMachine.leftovers = async (claimed) => ({
      leftovers: [],
      layerSlots: {
        mountedCount: slots.size,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
      layerMounted: Object.fromEntries(
        claimed.filter((p) => slots.has(p)).map((p) => [p, true]),
      ),
      layerSlotEntries: [...slots.values()],
    });
    hostMachine.unmountLayer = async (path) => {
      unmountCalls.push(path);
      if (path === busyFinishedPath) {
        return { outcome: "skipped", reason: "busy" };
      }
      slots.delete(path);
      return { outcome: "unmounted" };
    };

    const cleanup = new WorkspaceCleanup({
      machines: () => [hostMachine],
      tasks: () => tasks,
      projects: () => [devProject()],
      running: () => false,
      hasChildren: () => false,
      letGo: () => {},
      clearWorktree: () => true,
      settings: { get: () => null, set: () => {} },
      store: { readAll: () => [], run: () => ({ changes: 0 }) },
      localRoot: "/worktrees",
      now: () => NOW,
    });

    const result = await cleanup.unmountFinished("dev");
    // Priority order: ghost -> orphan duplicate -> finished (Busy skipped, next finished cleared).
    // Never touches active task-485-p1, retained ghost task-447, or foreign host's task-999.
    expect(unmountCalls).toEqual([
      ghostReclaimablePath,
      orphanDupPath,
      busyFinishedPath,
      freeFinishedPath,
    ]);
    expect(result.counts).toEqual({
      unmounted: 3,
      skippedRunning: 0,
      skippedBusy: 1,
      skippedOther: 1,
      failed: 0,
    });
    expect(cleanup.report().layerfsMachines).toEqual([
      {
        machineId: "dev",
        machineName: "dev",
        mountedCount: 4,
        maxWorkspaces: 16,
        daemonRunning: true,
      },
    ]);
  });

  it("reclaimLayerSlot skips Busy and Retained slots and stops as soon as one slot is freed", async () => {
    const busyPath = "/worktrees/task-487";
    const freeOldPath = "/worktrees/task-456";
    const freeNewPath = "/worktrees/task-479";
    const retainedPath = "/worktrees/task-447";

    const slots = new Map([
      [
        retainedPath,
        {
          workspace: "host:w447",
          branch: "w447",
          path: retainedPath,
          directoryId: "p1",
          ghost: true,
          retained: true,
        },
      ],
      [
        busyPath,
        {
          workspace: "host:w487",
          branch: "w487",
          path: busyPath,
          claimedPath: busyPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        freeOldPath,
        {
          workspace: "host:w456",
          branch: "w456",
          path: freeOldPath,
          claimedPath: freeOldPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        freeNewPath,
        {
          workspace: "host:w479",
          branch: "w479",
          path: freeNewPath,
          claimedPath: freeNewPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
    ]);
    const unmountCalls: string[] = [];
    const tasks: TaskRecord[] = [
      doneTask({
        id: "t487",
        number: 487,
        title: "Oldest busy",
        status: "done",
        updatedAt: NOW - 3 * DAY,
        workspaces: [{ directoryId: "p1", path: busyPath, branch: "yuki/487" }],
      }),
      doneTask({
        id: "t456",
        number: 456,
        title: "Older idle",
        status: "done",
        updatedAt: NOW - 2 * DAY,
        workspaces: [
          { directoryId: "p1", path: freeOldPath, branch: "yuki/456" },
        ],
      }),
      doneTask({
        id: "t479",
        number: 479,
        title: "Newer idle",
        status: "done",
        updatedAt: NOW - DAY,
        workspaces: [
          { directoryId: "p1", path: freeNewPath, branch: "yuki/479" },
        ],
      }),
    ];

    const hostMachine = machine("dev", async () => clean);
    hostMachine.leftovers = async (claimed) => ({
      leftovers: [],
      layerSlots: {
        mountedCount: slots.size,
        maxWorkspaces: 4,
        daemonRunning: true,
      },
      layerMounted: Object.fromEntries(
        claimed.filter((p) => slots.has(p)).map((p) => [p, true]),
      ),
      layerSlotEntries: [...slots.values()],
    });
    hostMachine.unmountLayer = async (path) => {
      unmountCalls.push(path);
      if (path === busyPath) {
        return { outcome: "skipped", reason: "busy" };
      }
      slots.delete(path);
      return { outcome: "unmounted" };
    };

    const cleanup = new WorkspaceCleanup({
      machines: () => [hostMachine],
      tasks: () => tasks,
      projects: () => [devProject()],
      running: () => false,
      hasChildren: () => false,
      letGo: () => {},
      clearWorktree: () => true,
      settings: { get: () => null, set: () => {} },
      store: { readAll: () => [], run: () => ({ changes: 0 }) },
      localRoot: "/worktrees",
      now: () => NOW,
    });

    const reclaimed = await cleanup.reclaimLayerSlot("dev");
    // Skipped retained ghost & busy t487, freed t456, and stopped without touching t479.
    expect(unmountCalls).toEqual([busyPath, freeOldPath]);
    expect(reclaimed.counts).toEqual({
      unmounted: 1,
      skippedRunning: 0,
      skippedBusy: 1,
      skippedOther: 1,
      failed: 0,
    });
    expect(cleanup.report().layerfsMachines?.[0]?.mountedCount).toBe(3);
  });

  it("protects in-flight worktree creations and foreign unattributed slots, serializes concurrent reclaimLayerSlot waiters, and keeps last known slots on scan read failure", async () => {
    const inFlightPath = "/worktrees/task-501";
    const foreignUnattributedPath = "/worktrees/task-485";
    const activeBoundPath = "/worktrees/task-485-p1";
    const free1Path = "/worktrees/task-401";
    const free2Path = "/worktrees/task-402";

    const slots = new Map([
      [
        inFlightPath,
        {
          workspace: "host:w501",
          branch: "w501",
          path: inFlightPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        foreignUnattributedPath,
        {
          workspace: "host:w485foreign",
          branch: "w485foreign",
          path: foreignUnattributedPath,
          // Missing directoryId: must NOT be reclaimed by matching task number alone.
          ghost: false,
          retained: false,
        },
      ],
      [
        activeBoundPath,
        {
          workspace: "host:w485local",
          branch: "w485local",
          path: activeBoundPath,
          claimedPath: activeBoundPath,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        free1Path,
        {
          workspace: "host:w401",
          branch: "w401",
          path: free1Path,
          claimedPath: free1Path,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
      [
        free2Path,
        {
          workspace: "host:w402",
          branch: "w402",
          path: free2Path,
          claimedPath: free2Path,
          directoryId: "p1",
          ghost: false,
          retained: false,
        },
      ],
    ]);

    const tasks: TaskRecord[] = [
      doneTask({
        id: "t501",
        number: 501,
        title: "In-flight creating worktree",
        status: "in_progress",
        workspaces: [{ directoryId: "p1", path: null, branch: null }],
      }),
      doneTask({
        id: "t485",
        number: 485,
        title: "Local task on alternate path",
        status: "in_review",
        workspaces: [
          { directoryId: "p1", path: activeBoundPath, branch: "yuki/485" },
        ],
      }),
      doneTask({
        id: "t401",
        number: 401,
        title: "Finished 1",
        status: "done",
        updatedAt: NOW - 2 * DAY,
        workspaces: [
          { directoryId: "p1", path: free1Path, branch: "yuki/401" },
        ],
      }),
      doneTask({
        id: "t402",
        number: 402,
        title: "Finished 2",
        status: "done",
        updatedAt: NOW - DAY,
        workspaces: [
          { directoryId: "p1", path: free2Path, branch: "yuki/402" },
        ],
      }),
    ];

    const unmountCalls: string[] = [];
    let failLeftovers = false;
    const hostMachine = machine("dev", async () => clean);
    hostMachine.leftovers = async (claimed) => {
      if (failLeftovers) {
        throw new Error("transient ssh error");
      }
      return {
        leftovers: [],
        layerSlots: {
          mountedCount: slots.size,
          maxWorkspaces: 5,
          daemonRunning: true,
        },
        layerMounted: Object.fromEntries(
          claimed.filter((p) => slots.has(p)).map((p) => [p, true]),
        ),
        layerSlotEntries: [...slots.values()],
      };
    };
    hostMachine.unmountLayer = async (path) => {
      unmountCalls.push(path);
      slots.delete(path);
      return { outcome: "unmounted" };
    };

    const cleanup = new WorkspaceCleanup({
      machines: () => [hostMachine],
      tasks: () => tasks,
      projects: () => [devProject()],
      running: (taskId) => taskId === "t501",
      hasChildren: () => false,
      letGo: () => {},
      clearWorktree: () => true,
      settings: { get: () => null, set: () => {} },
      store: { readAll: () => [], run: () => ({ changes: 0 }) },
      localRoot: "/worktrees",
      now: () => NOW,
    });

    // Two concurrent Capacity waiters serialize and free 2 distinct finished slots (never touching
    // in-flight task-501 or foreign unattributed task-485).
    const [first, second] = await Promise.all([
      cleanup.reclaimLayerSlot("dev"),
      cleanup.reclaimLayerSlot("dev"),
    ]);
    expect(first.counts.unmounted).toBe(1);
    expect(second.counts.unmounted).toBe(1);
    expect(unmountCalls).toEqual([free1Path, free2Path]);
    expect(cleanup.report().layerfsMachines?.[0]?.mountedCount).toBe(3);

    // A transient scan failure preserves the last known slot count instead of wiping it.
    failLeftovers = true;
    await cleanup.scan();
    expect(cleanup.report().layerfsMachines?.[0]?.mountedCount).toBe(3);
  });

  it("preserves the worktree when the second pre-delete read loses backing evidence (dirty, incomplete ignored scan, or missing base)", async () => {
    // 1. Read 1 clean -> Read 2 discovers uncommitted file: kept, never removed.
    let reads = 0;
    const becameDirty = machine("here", async () => {
      reads += 1;
      return reads === 1
        ? clean
        : { ...clean, changed: { staged: 0, unstaged: 0, untracked: 1 } };
    });
    const dirtyRun = await yard({ machines: [becameDirty] }).run();
    expect(dirtyRun).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [
        { key: KEY, outcome: "kept", cause: "uncommitted", rule: "finished" },
      ],
    });
    expect(becameDirty.taken).toEqual([]);

    // 2. Read 1 clean -> Read 2 has incomplete ignored-file scan: kept, never removed.
    reads = 0;
    const incompleteIgnored = machine("here", async () => {
      reads += 1;
      return reads === 1
        ? clean
        : {
            ...clean,
            atRisk: { count: 0, samplePaths: [], complete: false },
          };
    });
    const ignoredRun = await yard({ machines: [incompleteIgnored] }).run();
    expect(ignoredRun).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [
        {
          key: KEY,
          outcome: "kept",
          cause: "ignored-files",
          rule: "finished",
        },
      ],
    });
    expect(incompleteIgnored.taken).toEqual([]);

    // 3. Read 1 ahead=0 -> Read 2 loses base comparison (ahead=null) under merged rule: kept.
    reads = 0;
    const lostBase = machine("here", async () => {
      reads += 1;
      return reads === 1 ? clean : { ...clean, ahead: null };
    });
    const mergedRun = await yard({
      machines: [lostBase],
      tasks: [doneTask({ status: "in_review" })],
      settings: { finished: false, merged: 1, idle: null },
    }).run();
    expect(mergedRun).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "no-rule-matched" }],
    });
    expect(lostBase.taken).toEqual([]);
  });

  it("refuses to delete a branch when fresh disk inspection shows the branch was switched", async () => {
    const here = machine("here", async () => ({
      ...clean,
      branch: "user/switched-branch",
    }));
    const setup = yard({
      machines: [here],
      tasks: [
        doneTask({
          workspaces: [
            {
              directoryId: "p1",
              path: PATH,
              branch: "yuki/fix-login",
              allocatedBranch: "yuki/fix-login",
            },
          ],
        }),
      ],
    });
    const { rows } = await setup.remove({ deleteBranches: true });
    expect(rows).toMatchObject([{ outcome: "removed" }]);
    expect(here.taken).toHaveLength(1);
    expect(here.taken[0]).not.toHaveProperty("deleteBranch");
  });

  it("aborts manual leftover removal when a task re-occupies the path during await inspect", async () => {
    const leftoverPath = "/worktrees/p1/reoccupied";
    const key = `leftover:here:${leftoverPath}`;
    const tasks: TaskRecord[] = [];
    let inspectCount = 0;
    let removeDeadCount = 0;
    const here = machine("here", async () => {
      inspectCount += 1;
      // During the manual-remove inspect call, a live task claims this exact path!
      if (inspectCount === 2) {
        tasks.push(
          doneTask({
            id: "t-live",
            number: 99,
            status: "in_progress",
            workspaces: [
              { directoryId: "p1", path: leftoverPath, branch: "yuki/live" },
            ],
          }),
        );
      }
      return clean;
    });
    here.leftovers = async () => ({
      leftovers: [{ path: leftoverPath, projectId: "p1", number: 99 }],
    });
    here.removeDead = async () => {
      removeDeadCount += 1;
    };
    const { cleanup } = yard({ machines: [here], tasks });
    await cleanup.scan();
    expect(inspectCount).toBe(1);

    const { rows } = await cleanup.remove([key], {
      discardChanges: true,
      discardIgnoredFiles: true,
    });
    expect(inspectCount).toBe(2);
    expect(rows).toEqual([{ key, outcome: "kept", cause: "missing" }]);
    expect(here.taken).toHaveLength(0);
    expect(removeDeadCount).toBe(0);
  });

  it("re-reads live task status, workspace identity, settings, and machine standing across await in cleanup.run", async () => {
    // 1. Task reopened from done -> in_progress (and touched) during read 2: must keep with 0 takes.
    const reopenedTask = doneTask();
    let reads = 0;
    const reopenMachine = machine("here", async () => {
      reads += 1;
      if (reads === 2) {
        reopenedTask.status = "in_progress";
        reopenedTask.updatedAt = NOW;
      }
      return clean;
    });
    const r1 = await yard({
      machines: [reopenMachine],
      tasks: [reopenedTask],
      settings: { finished: true, merged: null, idle: null },
    }).run();
    expect(reads).toBe(2);
    expect(r1).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "no-rule-matched" }],
    });
    expect(reopenMachine.taken).toHaveLength(0);

    // 1b. Task timestamp refreshed to NOW during read 2 under merged rule: must keep as waiting with 0 takes.
    const refreshedTask = doneTask({ status: "in_review" });
    let mergedReads = 0;
    const mergedMachine = machine("here", async () => {
      mergedReads += 1;
      if (mergedReads === 2) {
        refreshedTask.updatedAt = NOW;
      }
      return clean;
    });
    const r1b = await yard({
      machines: [mergedMachine],
      tasks: [refreshedTask],
      settings: { finished: false, merged: 1, idle: null },
    }).run();
    expect(mergedReads).toBe(2);
    expect(r1b).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [
        {
          key: KEY,
          outcome: "kept",
          cause: "waiting",
          rule: "merged",
          waiting: { elapsedDays: 0, afterDays: 1 },
        },
      ],
    });
    expect(mergedMachine.taken).toHaveLength(0);

    // 2. Workspace path identity changed during read 1: must keep as missing with 0 takes & 0 clearWorktree.
    const movedTask = doneTask();
    const moveMachine = machine("here", async () => {
      movedTask.workspaces = [
        {
          directoryId: "p1",
          path: "/worktrees/p1/task-1-recreated",
          branch: "yuki/task-1",
        },
      ];
      return clean;
    });
    const moveYard = yard({ machines: [moveMachine], tasks: [movedTask] });
    const r2 = await moveYard.run();
    expect(r2).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "missing" }],
    });
    expect(moveMachine.taken).toHaveLength(0);
    expect(moveYard.asked).toEqual([]);

    // 3. Machine goes offline during read 1: must keep as machine-offline with 0 takes.
    let offlineReads = 0;
    let isOnline = true;
    const baseOffline = machine("here", async () => {
      offlineReads += 1;
      isOnline = false;
      return clean;
    });
    const offlineMachine: Machine = {
      ...baseOffline,
      get online(): boolean {
        return isOnline;
      },
    };
    const r3 = await yard({ machines: [offlineMachine] }).run();
    expect(offlineReads).toBe(1);
    expect(r3).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "machine-offline" }],
    });
    expect(offlineMachine.taken).toHaveLength(0);

    // 4. Cleanup rules switched off during read 1: must keep as rules-off with 0 takes.
    let offReads = 0;
    const offMachine = machine("here", async () => {
      offReads += 1;
      offYard.cleanup.setSettings({
        finished: false,
        merged: null,
        idle: null,
      });
      return clean;
    });
    const offYard = yard({ machines: [offMachine] });
    const r4 = await offYard.run();
    expect(offReads).toBe(1);
    expect(r4).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [{ key: KEY, outcome: "kept", cause: "rules-off" }],
    });
    expect(offMachine.taken).toHaveLength(0);
  });

  it("re-verifies live task status across await unmountLayer during LayerFS slot reclamation", async () => {
    const path1 = "/worktrees/task-601";
    const path2 = "/worktrees/task-602";
    const task1 = doneTask({
      id: "t601",
      number: 601,
      status: "done",
      updatedAt: NOW - 2 * DAY,
      workspaces: [{ directoryId: "p1", path: path1, branch: "yuki/601" }],
    });
    const task2 = doneTask({
      id: "t602",
      number: 602,
      status: "done",
      updatedAt: NOW - DAY,
      workspaces: [{ directoryId: "p1", path: path2, branch: "yuki/602" }],
    });
    const unmountCalls: string[] = [];
    const hostMachine = machine("dev", async () => clean);
    hostMachine.leftovers = async (claimed) => ({
      leftovers: [],
      layerSlots: { mountedCount: 2, maxWorkspaces: 16, daemonRunning: true },
      layerMounted: Object.fromEntries(claimed.map((p) => [p, true])),
    });
    hostMachine.unmountLayer = async (path) => {
      unmountCalls.push(path);
      // While unmounting task1, task2 is reopened to in_progress!
      if (path === path1) {
        task2.status = "in_progress";
      }
      return { outcome: "unmounted" };
    };
    const cleanup = new WorkspaceCleanup({
      machines: () => [hostMachine],
      tasks: () => [task1, task2],
      projects: () => [devProject()],
      running: () => false,
      hasChildren: () => false,
      letGo: () => {},
      clearWorktree: () => true,
      settings: { get: () => null, set: () => {} },
      store: { readAll: () => [], run: () => ({ changes: 0 }) },
      localRoot: "/worktrees",
      now: () => NOW,
    });
    const res = await cleanup.unmountFinished("dev");
    expect(unmountCalls).toEqual([path1]);
    expect(res.counts).toEqual({
      unmounted: 1,
      skippedRunning: 1,
      skippedBusy: 0,
      skippedOther: 0,
      failed: 0,
    });
  });

  it("prevents concurrent manual cleanup from double-taking or releasing another caller's #taking lock early", async () => {
    const gate = latch();
    const here = machine("here", async () => clean);
    here.take = async (input) => {
      here.taken.push(input);
      // Only block the first take() so a buggy second caller that slips through would finish and
      // release the first caller's `#taking` lock early.
      if (here.taken.length === 1) {
        await gate.wait;
      }
      return { result: "removed", branch: "none" };
    };
    const { cleanup, asked } = yard({ machines: [here] });

    const first = cleanup.remove([KEY]);
    await until(
      () => here.taken.length === 1,
      "first manual cleanup to enter take()",
    );
    expect(cleanup.taking("t1")).toBe(true);
    expect(asked).toEqual([]);

    // Concurrent second manual cleanup on the same task must not call take(),
    // must not delete #taking, and must not emit settled early.
    const second = await cleanup.remove([KEY]);
    expect(second).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "run-going" }],
    });
    expect(here.taken).toHaveLength(1);
    expect(cleanup.taking("t1")).toBe(true);
    expect(asked).toEqual([]);

    gate.open();
    expect(await first).toEqual({
      rows: [{ key: KEY, outcome: "removed", branch: "none" }],
    });
    expect(cleanup.taking("t1")).toBe(false);
    expect(asked).toEqual(["clearWorktree t1 p1", "letGo t1", "settled t1"]);
  });

  it("keeps #taking lock intact across interleaved automatic and manual cleanup on the same task", async () => {
    const blockFirstTake = (gate: { wait: Promise<void> }): Machine => {
      const m = machine("here", async () => clean);
      m.take = async (input) => {
        m.taken.push(input);
        if (m.taken.length === 1) {
          await gate.wait;
        }
        return { result: "removed", branch: "none" };
      };
      return m;
    };

    // 1. Automatic cleanup holds #taking while manual cleanup arrives concurrently.
    const autoGate = latch();
    const autoMachine = blockFirstTake(autoGate);
    const autoYard = yard({ machines: [autoMachine] });

    const autoRun = autoYard.run();
    await until(
      () => autoMachine.taken.length === 1,
      "automatic cleanup to enter take()",
    );
    expect(autoYard.cleanup.taking("t1")).toBe(true);

    const manualDuringAuto = await autoYard.remove();
    expect(manualDuringAuto).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "run-going" }],
    });
    expect(autoMachine.taken).toHaveLength(1);
    expect(autoYard.cleanup.taking("t1")).toBe(true);
    expect(autoYard.asked).toEqual([]);

    autoGate.open();
    const autoFinished = await autoRun;
    expect(autoFinished.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
    expect(autoYard.cleanup.taking("t1")).toBe(false);
    expect(autoYard.asked).toEqual([
      "clearWorktree t1 p1",
      "letGo t1",
      "settled t1",
    ]);

    // 2. Manual cleanup holds #taking while automatic cleanup arrives concurrently.
    const manualGate = latch();
    const manualMachine = blockFirstTake(manualGate);
    const manualYard = yard({ machines: [manualMachine] });

    const manualRemove = manualYard.remove();
    await until(
      () => manualMachine.taken.length === 1,
      "manual cleanup to enter take()",
    );
    expect(manualYard.cleanup.taking("t1")).toBe(true);

    const autoDuringManual = await manualYard.run();
    expect(autoDuringManual).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [
        { key: KEY, outcome: "kept", cause: "run-going", rule: "finished" },
      ],
    });
    expect(manualMachine.taken).toHaveLength(1);
    expect(manualYard.cleanup.taking("t1")).toBe(true);
    expect(manualYard.asked).toEqual([]);

    manualGate.open();
    expect(await manualRemove).toEqual({
      rows: [{ key: KEY, outcome: "removed", branch: "none" }],
    });
    expect(manualYard.cleanup.taking("t1")).toBe(false);
    expect(manualYard.asked).toEqual([
      "clearWorktree t1 p1",
      "letGo t1",
      "settled t1",
    ]);
  });

  it("re-checks live claimed ownership in LayerFS ghost branch before unmounting", async () => {
    const ghostPath1 = "/worktrees/task-1";
    const ghostPath2 = "/worktrees/task-2";
    const runningTask = doneTask({
      id: "t1",
      number: 1,
      status: "in_progress",
      workspaces: [{ directoryId: "p1", path: ghostPath1, branch: "yuki/1" }],
    });
    const unmountCalls: string[] = [];

    // 1. Initial claimed is empty, but live getClaimed() now shows a running task at ghostPath1.
    const direct = await reclaimMachineLayerSlots({
      machine: {
        id: "dev",
        unmountLayer: async (path) => {
          unmountCalls.push(path);
          return { outcome: "unmounted" };
        },
      },
      tasks: [runningTask],
      getTasks: () => [runningTask],
      claimed: [],
      getClaimed: () => [
        {
          task: runningTask,
          directoryId: "p1",
          path: ghostPath1,
          branch: "yuki/1",
        },
      ],
      inventory: {
        leftovers: [],
        layerSlotEntries: [
          {
            workspace: "host:w1",
            branch: "w1",
            path: ghostPath1,
            directoryId: "p1",
            ghost: true,
            retained: false,
          },
        ],
      },
      stopAfterFreeingOne: false,
      hasDirectory: (directoryId) => directoryId === "p1",
      running: (taskId) => taskId === "t1",
      isTaking: () => false,
      beginTake: () => {},
      endTake: () => {},
      onUnmountedClaimed: () => {},
      onClearMountedFlag: () => {},
      warn: () => {},
    });

    expect(unmountCalls).toEqual([]);
    expect(direct.touched).toBe(false);
    expect(direct.rows).toEqual([
      {
        key: "task:t1:p1",
        machineId: "dev",
        outcome: "skipped",
        reason: "running",
      },
    ]);

    // 2. Across await unmountLayer(ghostPath1), a new active task claims ghostPath2.
    const activeTask2 = doneTask({
      id: "t2",
      number: 2,
      status: "in_progress",
      workspaces: [{ directoryId: "p1", path: ghostPath2, branch: "yuki/2" }],
    });
    const liveClaimedList: {
      task: TaskRecord;
      directoryId: string;
      path: string;
      branch: string | null;
    }[] = [];
    const acrossAwaitCalls: string[] = [];

    const acrossAwait = await reclaimMachineLayerSlots({
      machine: {
        id: "dev",
        unmountLayer: async (path) => {
          acrossAwaitCalls.push(path);
          if (path === ghostPath1) {
            liveClaimedList.push({
              task: activeTask2,
              directoryId: "p1",
              path: ghostPath2,
              branch: "yuki/2",
            });
          }
          return { outcome: "unmounted" };
        },
      },
      tasks: [],
      getTasks: () => (liveClaimedList.length > 0 ? [activeTask2] : []),
      claimed: [],
      getClaimed: () => liveClaimedList,
      inventory: {
        leftovers: [],
        layerSlotEntries: [
          {
            workspace: "host:w1",
            branch: "w1",
            path: ghostPath1,
            directoryId: "p1",
            ghost: true,
            retained: false,
          },
          {
            workspace: "host:w2",
            branch: "w2",
            path: ghostPath2,
            directoryId: "p1",
            ghost: true,
            retained: false,
          },
        ],
      },
      stopAfterFreeingOne: false,
      hasDirectory: (directoryId) => directoryId === "p1",
      running: () => false,
      isTaking: () => false,
      beginTake: () => {},
      endTake: () => {},
      onUnmountedClaimed: () => {},
      onClearMountedFlag: () => {},
      warn: () => {},
    });

    expect(acrossAwaitCalls).toEqual([ghostPath1]);
    expect(acrossAwait.rows).toEqual([
      {
        key: `leftover:dev:${ghostPath1}`,
        machineId: "dev",
        outcome: "unmounted",
      },
      {
        key: "task:t2:p1",
        machineId: "dev",
        outcome: "skipped",
        reason: "running",
      },
    ]);
  });

  it("forwards keepIgnoredFiles policy to machine.take and preserves workspace when .env.local appears before take executes", async () => {
    const envAppearsAfterInspect = (): Machine => {
      const m = machine("here", async () => clean);
      m.take = async (input) => {
        m.taken.push(input);
        // Simulate `.env.local` created after safety inspect() and before take() runs:
        // only when `keepIgnoredFiles: true` is forwarded does take() refuse deletion.
        if (input.keepIgnoredFiles === true) {
          return { result: "kept", why: "ignored-files" };
        }
        return { result: "removed", branch: "none" };
      };
      return m;
    };

    // 1. Automatic cleanup with default keepIgnoredFiles: true preserves the workspace.
    const autoMachine = envAppearsAfterInspect();
    const autoYard = yard({ machines: [autoMachine] });
    const autoRes = await autoYard.run();
    expect(autoMachine.taken).toHaveLength(1);
    expect(autoMachine.taken[0]?.keepIgnoredFiles).toBe(true);
    expect(autoRes).toMatchObject({
      counts: { removed: 0, kept: 1, failed: 0 },
      rows: [
        {
          key: KEY,
          outcome: "kept",
          cause: "ignored-files",
          rule: "finished",
        },
      ],
    });
    // Worktree is preserved: clearWorktree & letGo must NOT be called.
    expect(autoYard.asked).toEqual(["settled t1"]);

    // 2. Manual cleanup forwards keepIgnoredFiles unless discardIgnoredFiles: true is passed.
    const manualMachine = envAppearsAfterInspect();
    const manualYard = yard({ machines: [manualMachine] });
    expect(await manualYard.remove()).toEqual({
      rows: [{ key: KEY, outcome: "kept", cause: "ignored-files" }],
    });
    expect(manualMachine.taken).toHaveLength(1);
    expect(manualMachine.taken[0]?.keepIgnoredFiles).toBe(true);
    expect(manualYard.asked).toEqual(["settled t1"]);

    expect(await manualYard.remove({ discardIgnoredFiles: true })).toEqual({
      rows: [{ key: KEY, outcome: "removed", branch: "none" }],
    });
    expect(manualMachine.taken).toHaveLength(2);
    expect(manualMachine.taken[1]?.keepIgnoredFiles).toBeUndefined();
    expect(manualYard.asked).toEqual([
      "settled t1",
      "clearWorktree t1 p1",
      "letGo t1",
      "settled t1",
    ]);

    // 3. Manual leftover cleanup also forwards keepIgnoredFiles and keeps with ignored-files cause.
    const leftoverPath = "/worktrees/p1/leftover-env";
    const leftoverKey = `leftover:here:${leftoverPath}`;
    const leftoverMachine = envAppearsAfterInspect();
    leftoverMachine.leftovers = async () => ({
      leftovers: [{ path: leftoverPath, projectId: "p1", number: 77 }],
    });
    const leftoverYard = yard({ machines: [leftoverMachine], tasks: [] });
    await leftoverYard.cleanup.scan();
    expect(await leftoverYard.cleanup.remove([leftoverKey])).toEqual({
      rows: [{ key: leftoverKey, outcome: "kept", cause: "ignored-files" }],
    });
    expect(leftoverMachine.taken).toHaveLength(1);
    expect(leftoverMachine.taken[0]?.keepIgnoredFiles).toBe(true);

    // 4. When keepIgnoredFiles setting is off, automatic cleanup does not set keepIgnoredFiles.
    const offMachine = envAppearsAfterInspect();
    const offYard = yard({
      machines: [offMachine],
      settings: { keepIgnoredFiles: false },
    });
    const offRes = await offYard.run();
    expect(offRes.counts).toEqual({
      removed: 1,
      kept: 0,
      failed: 0,
    });
    expect(offMachine.taken).toHaveLength(1);
    expect(offMachine.taken[0]?.keepIgnoredFiles).toBeUndefined();
  });

  it("forwards keepIgnoredFiles and maps kept-for-ignored-files reply across workspaceMachines SSH adapter", async () => {
    const rpcCalls: {
      id: string;
      method: string;
      params: Record<string, unknown>;
    }[] = [];
    let reply: Record<string, unknown> = {
      result: "kept",
      why: "ignored-files",
    };

    const worktreeMock = vi.fn();
    worktreeMock.mockImplementation(
      async (id: string, method: string, params: Record<string, unknown>) => {
        rpcCalls.push({ id, method, params });
        return reply;
      },
    );

    const machines = workspaceMachines({
      primary: { id: "local", name: "Local" },
      worktreesDir: "/worktrees",
      ssh: {
        list: () => [{ id: "ssh-1" }],
        machineView: () => ({ id: "ssh-1", name: "Remote", status: "online" }),
        worktree: worktreeMock,
        program: () => null,
      },
    });

    const remote = expectPresent(machines.find((m) => m.id === "ssh-1"));
    const keptIgnored = await remote.take({
      path: "/remote/wt/task-1",
      projectPath: "/remote/repo",
      keepIgnoredFiles: true,
    });
    expect(rpcCalls).toEqual([
      {
        id: "ssh-1",
        method: "worktree.remove",
        params: {
          path: "/remote/wt/task-1",
          projectPath: "/remote/repo",
          keepIgnoredFiles: true,
        },
      },
    ]);
    expect(keptIgnored).toEqual({ result: "kept", why: "ignored-files" });

    // Legacy remote reply `{ result: "kept" }` (without `why`) maps to uncommitted.
    reply = { result: "kept" };
    const keptLegacy = await remote.take({
      path: "/remote/wt/task-1",
      projectPath: "/remote/repo",
    });
    expect(rpcCalls[1]?.params).not.toHaveProperty("keepIgnoredFiles");
    expect(keptLegacy).toEqual({ result: "kept", why: "uncommitted" });
  });
});
