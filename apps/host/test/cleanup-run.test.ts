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
  /** Whether a run of the task is going, each time the rules ask. */
  running?: () => boolean;
}): Yard {
  const asked: string[] = [];
  let saved: unknown = over.settings ?? null;
  const cleanup = new WorkspaceCleanup({
    machines: () => over.machines,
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
      all: () => [],
      run: () => ({ changes: 0 }),
    } as unknown as ConstructorParameters<typeof WorkspaceCleanup>[0]["store"],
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
      projects: () =>
        [
          {
            id: "p1",
            machineId: "dev",
            name: "p1",
            kind: "project",
            archived: false,
            description: "",
            directories: [
              {
                id: "p1",
                machineId: "dev",
                path: "/repo/p1",
                git: true,
                position: 0,
                createdAt: 0,
                updatedAt: 0,
              },
            ],
            primary: {
              id: "p1",
              machineId: "dev",
              path: "/repo/p1",
              git: true,
              position: 0,
              createdAt: 0,
              updatedAt: 0,
            },
            createdAt: 0,
            updatedAt: 0,
          },
        ] as never,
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
        all: () => [],
        run: () => ({ changes: 0 }),
      } as unknown as ConstructorParameters<
        typeof WorkspaceCleanup
      >[0]["store"],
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
});
