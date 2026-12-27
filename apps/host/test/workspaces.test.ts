/*
 * The worktrees' cleanup as the host runs it (`tasks/cleanup.ts` with `@yuki/reposcan`'s
 * `cleanup.ts`): what a scan reads, what the rules make of each worktree, and what a run and a
 * user's press do with them. The repository, its worktrees and its branches are real git in a
 * temporary directory; the host is a whole host (its wire, its store, its git), with the runs of
 * tasks off (`taskRuns: false`) so that nothing is tidied but what a case asks for.
 *
 * The worktrees here are made with git and written into `task_workspace` as a run leaves them: a
 * run of a task is `task-runs.test.ts`'s to test, and what a finished run hands to the cleanup is
 * `ssh-agents.test.ts`'s. This file is about the cleanup itself.
 */
import { sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  TaskDetailSections,
  TaskResults,
  WorkspaceSections,
  WorkspaceView,
  WorkspacesRemoveResult,
  WorkspacesRunNowResult,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { section, until } from "./client";
import { repository } from "./sshyard";
import { CLAUDE, registryOf, runtimeOf, type Turn, World } from "./world";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];

/** Git in a directory, with the name a test's commits are made in. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], { encoding: "utf8" });

interface Yard {
  world: World;
  repo: string;
  projectId: string;
  /** A task made from the project's page, whose work is a worktree of every one of its projects. */
  task: (title: string) => Promise<{ id: string; number: number }>;
  /** The worktree a run of that task would have left, made now, and written into the task. */
  place: (
    task: { id: string; number: number },
    options?: { branch?: string; dirty?: boolean },
  ) => string;
  /** A directory under the host's worktrees root that no task claims. */
  leftover: (number: number) => string;
  list: () => WorkspaceView[];
  sections: () => WorkspaceSections | undefined;
}

async function yard(): Promise<Yard> {
  const world = await World.start({
    runtimes: registryOf(CLAUDE),
    taskRuns: false,
  });
  const repo = join(world.dataDir, "repo");
  repository(repo);
  const agent = await world.agent("Ada");
  const { project } = await world.project(repo);
  world.client.wire.subscribe("workspaces");
  await until(
    () => world.client.state().targets.workspaces?.sections.list !== undefined,
    "the worktrees to be listed",
  );
  const list = () =>
    section<WorkspaceView[]>(world.client, "workspaces", "list") ?? [];
  const sections = () =>
    world.client.state().targets.workspaces === undefined
      ? undefined
      : (expectPresent(world.client.state().targets.workspaces)
          .sections as unknown as WorkspaceSections);
  const task = async (title: string) => {
    const { tasks } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [{ title, assignee: agent.id }],
      },
    );
    const made = expectPresent(tasks[0]);
    return { id: made.id, number: made.number };
  };
  // A task's worktree is made under the directory it works in, which has an id of its own.
  const directoryId = expectPresent(project.primaryDirectoryId);
  const root = join(world.dataDir, "worktrees", directoryId);
  const place: Yard["place"] = (one, options = {}) => {
    const path = join(root, `task-${one.number}`);
    mkdirSync(dirname(path), { recursive: true });
    const branch = options.branch ?? `yuki/task-${one.number}`;
    git(repo, "worktree", "add", "--quiet", path, "-b", branch);
    if (options.dirty === true) {
      writeFileSync(join(path, "work.txt"), "work\n");
    }
    const { changes } = world.host.store.run(
      "UPDATE task_workspace SET path = ?, branch = ? WHERE task_id = ? AND directory_id = ?",
      path,
      branch,
      one.id,
      directoryId,
    );
    expect(changes).toBe(1);
    return path;
  };
  const leftover = (number: number) => {
    const path = join(root, `task-${number}`);
    mkdirSync(dirname(path), { recursive: true });
    git(repo, "worktree", "add", "--quiet", path, "-b", `yuki/task-${number}`);
    return path;
  };
  return {
    world,
    repo,
    projectId: project.id,
    task,
    place,
    leftover,
    list: list as () => WorkspaceView[],
    sections,
  };
}

/**
 * The row of one worktree, by the task it belongs to, once the page has it: a client follows the
 * host a moment behind, and the row of a worktree written straight into the store arrives with the
 * next push.
 */
const rowOf = async (
  list: () => readonly WorkspaceView[],
  taskId: string,
  /** What the row is to say before it is worth reading: a verdict arrives with a later push. */
  ready: (row: WorkspaceView) => boolean = () => true,
): Promise<WorkspaceView> => {
  const end = Date.now() + 20_000;
  for (;;) {
    const found = list().find((one) => one.taskId === taskId);
    if (found !== undefined && ready(found)) {
      return found;
    }
    if (Date.now() > end) {
      throw new Error(`no worktree of task ${taskId} is listed as asked`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
};

describe("the worktrees' cleanup", () => {
  it("reads what each one holds, and says what would happen to it", async () => {
    const { world, repo, task, place, list, sections } = await yard();
    try {
      const one = await task("First");
      const path = place(one);
      const scanned = await world.call<WorkspaceSections["report"]["scan"]>(
        "workspaces",
        "scan",
        {},
      );
      expect(scanned).toMatchObject({ scanned: 1 });
      const row = await rowOf(list, one.id);
      expect(row).toMatchObject({
        kind: "task",
        number: one.number,
        title: "First",
        path,
        branch: "yuki/task-1",
        facts: {
          state: "present",
          changes: { staged: 0, unstaged: 0, untracked: 0 },
          ahead: 0,
        },
      });
      // A task that is not finished has no rule that takes it: the merged rule is counting days.
      expect(row.verdict).toEqual({
        action: "keep",
        cause: "waiting",
        rule: "merged",
        waiting: { elapsedDays: 0, afterDays: 1 },
      });
      // What the list says is what the sections say: one shape, read whole.
      expect(sections()?.list).toHaveLength(1);
      expect(existsSync(path)).toBe(true);
      expect(git(repo, "branch", "--list", "yuki/task-1")).toMatch(
        /yuki\/task-1/u,
      );
    } finally {
      await world.stop();
    }
  });

  it("takes a finished task's worktree away, and never the work left in it", async () => {
    const { world, repo, task, place, list } = await yard();
    try {
      const clean = await task("Clean");
      const cleanPath = place(clean);
      const dirty = await task("Dirty");
      const dirtyPath = place(dirty, { dirty: true });
      // Finished by hand: the run that ends is the cleanup's, and the rules decide (`cleanup.ts`).
      for (const one of [clean, dirty]) {
        await world.call("tasks", "update", { taskId: one.id, status: "done" });
      }

      await until(
        () => !existsSync(cleanPath),
        "the clean worktree to be taken away",
        20_000,
      );
      expect(existsSync(dirtyPath)).toBe(true);
      // The branch stayed with the worktree it was on: it holds the commits.
      expect(git(repo, "branch", "--list", "yuki/task-1")).toMatch(
        /yuki\/task-1/u,
      );
      // The task that kept its worktree says why, and its path is still with it.
      const kept = await rowOf(
        list,
        dirty.id,
        (row) =>
          row.verdict?.action === "keep" && row.verdict.cause === "uncommitted",
      );
      expect(kept.verdict).toMatchObject({
        action: "keep",
        cause: "uncommitted",
      });
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT path FROM task_workspace WHERE task_id = ?",
          clean.id,
        ),
      ).toBeNull();
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT path FROM task_workspace WHERE task_id = ?",
          dirty.id,
        ),
      ).toBe(dirtyPath);

      // Nothing is left for a look to do, and the run that took the clean one is on the page with
      // what it did with each of them.
      const run = await world.call<WorkspacesRunNowResult>(
        "workspaces",
        "runNow",
        {},
      );
      expect(run.counts).toMatchObject({ removed: 0, kept: 1, failed: 0 });
      const report = section<WorkspaceSections["report"]>(
        world.client,
        "workspaces",
        "report",
      );
      expect(
        report?.runs.some((one) =>
          one.rows.some(
            (row) => row.outcome === "kept" && row.cause === "uncommitted",
          ),
        ),
      ).toBe(true);
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("takes work not committed only when the user says to discard it, reading it again first", async () => {
    const { world, task, place, list } = await yard();
    try {
      const one = await task("Dirty");
      const path = place(one);
      await world.call("tasks", "update", { taskId: one.id, status: "done" });
      await world.call("workspaces", "scan", {});
      // A file written after the scan: what the list showed is not what is there now.
      writeFileSync(join(path, "later.txt"), "later\n");
      const kept = await world.call<WorkspacesRemoveResult>(
        "workspaces",
        "remove",
        {
          keys: [(await rowOf(list, one.id)).key],
        },
      );
      expect(kept.rows).toEqual([
        {
          key: expect.any(String) as unknown as string,
          outcome: "kept",
          cause: "uncommitted",
        },
      ]);
      expect(existsSync(path)).toBe(true);

      const gone = await world.call<WorkspacesRemoveResult>(
        "workspaces",
        "remove",
        {
          keys: [(await rowOf(list, one.id)).key],
          discardChanges: true,
        },
      );
      expect(gone.rows).toMatchObject([{ outcome: "removed", branch: "none" }]);
      expect(existsSync(path)).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("takes a branch with its worktree only when asked, and only one git says has landed", async () => {
    const { world, repo, task, place } = await yard();
    try {
      const landed = await task("Landed");
      const landedPath = place(landed);
      const ahead = await task("Ahead");
      const aheadPath = place(ahead);
      // A commit of its own, that no other branch has: not landed.
      writeFileSync(join(aheadPath, "own.txt"), "own\n");
      git(aheadPath, "add", ".");
      git(aheadPath, "commit", "--quiet", "-m", "Own work");
      // The switch is off by default: a branch goes only when the user says so.
      for (const one of [landed, ahead]) {
        await world.call("tasks", "update", { taskId: one.id, status: "done" });
      }
      await until(
        () => !existsSync(landedPath) && !existsSync(aheadPath),
        "both worktrees to be taken away",
        20_000,
      );
      expect(git(repo, "branch", "--list", "yuki/task-1")).toMatch(
        /yuki\/task-1/u,
      );
      expect(git(repo, "branch", "--list", "yuki/task-2")).toMatch(
        /yuki\/task-2/u,
      );

      // On, the landed one's branch goes with its worktree; the one that has not landed keeps
      // its branch, as git's own safe delete refuses it.
      await world.call("workspaces", "setSettings", {
        deleteMergedBranch: true,
      });
      const again = await task("Again");
      const againPath = place(again);
      expect(againPath).toContain("task-3");
      await world.call("tasks", "update", { taskId: again.id, status: "done" });
      await until(
        () => git(repo, "branch", "--list", "yuki/task-3") === "",
        "the landed branch to go with its worktree",
        20_000,
      );
      expect(existsSync(againPath)).toBe(false);
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("lists a directory no task claims, and takes it away by hand alone", async () => {
    const { world, task, place, leftover, list } = await yard();
    try {
      const one = await task("Claimed");
      place(one);
      const path = leftover(9);
      await world.call("workspaces", "scan", {});
      const rows = list();
      const stray = rows.find((row) => row.path === path);
      expect(stray).toMatchObject({ kind: "leftover", taskId: null });
      expect(stray?.verdict).toMatchObject({
        action: "keep",
        cause: "leftover",
      });

      // A rule never takes one: nothing claims it, so nothing says it is done with.
      const run = await world.call<WorkspacesRunNowResult>(
        "workspaces",
        "runNow",
        {},
      );
      expect(run.counts).toMatchObject({ removed: 0, kept: 1, failed: 0 });
      expect(existsSync(path)).toBe(true);

      const gone = await world.call<WorkspacesRemoveResult>(
        "workspaces",
        "remove",
        {
          keys: [expectPresent(stray).key],
        },
      );
      expect(gone.rows).toMatchObject([{ outcome: "removed" }]);
      expect(existsSync(path)).toBe(false);
      expect(list().some((row) => row.path === path)).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("refuses a rule it does not offer, and stops looking at all when every rule is off", async () => {
    const { world, task, place } = await yard();
    try {
      const one = await task("First");
      place(one);
      await expect(
        world.call("workspaces", "setSettings", { merged: 5 }),
      ).rejects.toThrow(/merged/u);
      await expect(
        world.call("workspaces", "setSettings", { idle: 2 }),
      ).rejects.toThrow(/idle/u);
      const settings = await world.call<{
        settings: WorkspaceSections["settings"];
      }>("workspaces", "setSettings", {
        finished: false,
        merged: null,
        idle: null,
      });
      expect(settings.settings).toEqual({
        finished: false,
        merged: null,
        idle: null,
        keepIgnoredFiles: true,
        deleteMergedBranch: false,
      });
      // Nothing is looked at on its own, and no rule takes anything.
      expect(
        section<WorkspaceSections["report"]>(
          world.client,
          "workspaces",
          "report",
        )?.nextRunAt,
      ).toBeNull();
      await world.call("tasks", "update", { taskId: one.id, status: "done" });
      const run = await world.call<WorkspacesRunNowResult>(
        "workspaces",
        "runNow",
        {},
      );
      expect(run.counts).toMatchObject({ removed: 0, kept: 1 });
      expect(run.rows).toMatchObject([{ outcome: "kept", cause: "rules-off" }]);
    } finally {
      await world.stop();
    }
  });

  it("cleans a finished task with only ignored Umi output and Husky helpers", async () => {
    const { world, repo, task, place, list } = await yard();
    try {
      writeFileSync(join(repo, ".gitignore"), ".umi-production/\n");
      git(repo, "add", ".gitignore");
      git(repo, "commit", "--quiet", "-m", "Ignore Umi output");
      const one = await task("Build");
      const path = place(one);
      const umi = join(path, "app", "front", "src", ".umi-production");
      const husky = join(path, "app", "front", ".husky", "_");
      mkdirSync(umi, { recursive: true });
      mkdirSync(husky, { recursive: true });
      writeFileSync(
        join(umi, "umi.ts"),
        "// This file is generated by Umi automatically\n",
      );
      writeFileSync(join(husky, ".gitignore"), "*");
      writeFileSync(join(husky, "h"), "#!/usr/bin/env sh\n");

      await world.call("workspaces", "scan", {});
      const row = await rowOf(list, one.id, (read) => read.facts !== null);
      expect(row.facts?.changes).toEqual({
        staged: 0,
        unstaged: 0,
        untracked: 0,
      });
      expect(row.facts?.atRisk).toEqual({
        count: 0,
        samplePaths: [],
        complete: true,
      });
      await world.call("tasks", "update", { taskId: one.id, status: "done" });
      await until(() => !existsSync(path), "the build worktree to be removed");
      expect(git(repo, "branch", "--list", "yuki/task-1")).toContain(
        "yuki/task-1",
      );
    } finally {
      await world.stop();
    }
  });

  it("keeps ignored files the project has no copy of, by rule and by hand, until the user says to take them", async () => {
    const { world, repo, task, place, list } = await yard();
    try {
      // The repository ignores `.env`, and the checkout has none: a removal loses the worktree's.
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      git(repo, "add", ".gitignore");
      git(repo, "commit", "--quiet", "-m", "Ignore .env");
      const one = await task("Secrets");
      const path = place(one);
      writeFileSync(join(path, ".env"), "TOKEN=one\n");
      await world.call("workspaces", "scan", {});
      const row = await rowOf(list, one.id, (read) => read.facts !== null);
      expect(row.facts?.atRisk).toEqual({
        count: 1,
        samplePaths: [".env"],
        complete: true,
      });
      // By hand: the protection holds until the user says to take the file too. Saying the
      // uncommitted work may go says nothing of it.
      const kept = { rows: [{ outcome: "kept", cause: "ignored-files" }] };
      expect(
        await world.call<WorkspacesRemoveResult>("workspaces", "remove", {
          keys: [row.key],
        }),
      ).toMatchObject(kept);
      expect(
        await world.call<WorkspacesRemoveResult>("workspaces", "remove", {
          keys: [row.key],
          discardChanges: true,
        }),
      ).toMatchObject(kept);
      expect(existsSync(join(path, ".env"))).toBe(true);
      // By rule: the finished task's worktree stays for the same reason.
      await world.call("tasks", "update", { taskId: one.id, status: "done" });
      const run = await world.call<WorkspacesRunNowResult>(
        "workspaces",
        "runNow",
        {},
      );
      expect(run.rows).toMatchObject([
        { outcome: "kept", cause: "ignored-files", rule: "finished" },
      ]);
      expect(existsSync(path)).toBe(true);
      // Said: the worktree and the file go.
      expect(
        await world.call<WorkspacesRemoveResult>("workspaces", "remove", {
          keys: [row.key],
          discardIgnoredFiles: true,
        }),
      ).toMatchObject({ rows: [{ outcome: "removed" }] });
      expect(existsSync(path)).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("takes a leftover git cannot read as plain files, and only when the user says so", async () => {
    // The repository gone, git has nothing to say of the worktree: nothing in it is checked, and
    // everything goes — so it goes on the user's word alone, and the list says it cannot be read.
    const { world, repo, leftover, list } = await yard();
    try {
      const path = leftover(4);
      writeFileSync(join(path, "notes.txt"), "only copy\n");
      await world.call("workspaces", "scan", {});
      rmSync(join(repo, ".git"), { recursive: true, force: true });
      await world.call("workspaces", "scan", {});
      const row = list().find((one) => one.path === path);
      expect(row?.facts?.state).toBe("unreadable");
      expect(
        await world.call<WorkspacesRemoveResult>("workspaces", "remove", {
          keys: [expectPresent(row).key],
        }),
      ).toMatchObject({ rows: [{ outcome: "kept", cause: "unreadable" }] });
      expect(existsSync(join(path, "notes.txt"))).toBe(true);
      expect(
        await world.call<WorkspacesRemoveResult>("workspaces", "remove", {
          keys: [expectPresent(row).key],
          discardChanges: true,
        }),
      ).toMatchObject({ rows: [{ outcome: "removed" }] });
      expect(existsSync(path)).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("starts no run in a worktree while it is being taken away, and starts it once that is done", async () => {
    // A git that holds `worktree remove` until the case says go, and is git for everything else:
    // the removal is caught in the act, and a run is wanted of the task meanwhile.
    const dir = mkdtempSync(join(tmpdir(), "yuki-slow-git-"));
    const held = join(dir, "held");
    const go = join(dir, "go");
    const slowGit = join(dir, "git");
    writeFileSync(
      slowGit,
      `#!/bin/sh
case " $* " in
  *" worktree remove "*)
    : > "${held}"
    i=0
    while [ ! -e "${go}" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i + 1)); done
    ;;
esac
exec git "$@"
`,
    );
    chmodSync(slowGit, 0o755);
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", reports, "Claude Code")),
      git: slowGit,
    });
    try {
      const repo = join(world.dataDir, "repo");
      repository(repo);
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Race", branchSlug: "resume-work", assignee: agent.id },
          ],
        },
      );
      const one = expectPresent(tasks[0]);
      world.client.wire.subscribe(`tasks.${one.id}`);
      const runs = () =>
        section<TaskDetailSections["task"]>(
          world.client,
          `tasks.${one.id}`,
          "task",
        )?.runs ?? [];
      // The first run makes the worktree and reports.
      await until(
        () => runs()[0]?.status === "completed",
        "the first run to complete",
        20_000,
      );
      const path = world.host.store.readValue(
        sqlNullableText,
        "SELECT path FROM task_workspace WHERE task_id = ?",
        one.id,
      );
      if (path === undefined || path === null) {
        throw new Error("the run left no worktree path");
      }

      // Finished: the rules take the worktree away, and git is held on the way.
      await world.call("tasks", "update", { taskId: one.id, status: "done" });
      await until(() => existsSync(held), "git to be held on the removal");

      // Meanwhile the task is wanted again: a run is queued for it, and must not start in the
      // directory that is going. It waits, saying so.
      await world.call("tasks", "update", {
        taskId: one.id,
        status: "in_progress",
      });
      await world.sendTask(one.id, { text: "Once more, with the other file." });
      await until(
        () => runs().some((run) => run.status === "queued"),
        "a run to be queued",
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(existsSync(path)).toBe(true);
      expect(runs().filter((run) => run.status !== "completed")).toMatchObject([
        { status: "queued", queueReason: "task_busy" },
      ]);

      // Let git go: the worktree goes, and the run starts after it, making the worktree again.
      writeFileSync(go, "");
      await until(
        () => runs().at(-1)?.status === "completed",
        "the waiting run to complete once the worktree is taken",
        30_000,
      );
      expect(runs().at(-1)?.queueReason ?? null).toBeNull();
      expect(existsSync(path)).toBe(true);
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT branch FROM task_workspace WHERE task_id = ?",
          one.id,
        ),
      ).toBe("yuki/resume-work");
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

/** A model that reports with `finish_task` over the host's tools, as a task's executor does. */
const reports: Turn = async (turn) => {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined || !("url" in server)) {
    throw new Error("the host's tools were not served over http");
  }
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(server.headers ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "finish_task", arguments: { summary: "Done." } },
    }),
  });
  const reply = (await response.json()) as {
    result: { content: { type: string; text?: string | undefined }[] };
  };
  turn.say(reply.result.content.map((part) => part.text ?? "").join("\n"));
};
