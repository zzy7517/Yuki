/*
 * SSH remote worktree lifecycle: multi-directory worktrees, branch naming, slow dependency
 * installs, and delayed cleanup after reconnection. Split out of `ssh-agents.test.ts` for parallel
 * Vitest execution.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectResults, TaskResults } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import { reads } from "./sentence";
import { farAgent, runIs, standing } from "./ssh-agents-helpers";
import { repository, usual, yard } from "./sshyard";
import { until } from "./world";

describe("SSH agent worktrees", { timeout: 180_000 }, () => {
  it("makes a worktree in each remote directory of a task, and takes each away there", async () => {
    const lab = await yard({ runs: true }, (home) => {
      usual(home);
      repository(join(home, "api"));
    });
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project: web } = await addProject(host.machineId, "~/repo");
      // A second directory of the same project, on the machine.
      const { directory: api } = await world.call<
        ProjectResults["addDirectory"]
      >("projects", "addDirectory", {
        projectId: web.id,
        path: "~/api",
        machineId: host.machineId,
      });
      const far = await farAgent(world, host.machineId);
      const conversation = await world.workerChat(web.id, far.id);
      const sent = await world.send({
        conversationId: conversation.id,
        text: "Which repositories are linked?",
      });
      await world.settled(conversation.id, sent.replies[0]!.id, "done");
      const cwd = world.core(await world.session(conversation.id, far.id))!
        .cwd!;
      expect(dirname(cwd)).toBe(join(lab.home, ".yuki-remote", "projects"));
      expect(realpathSync(join(cwd, "repo"))).toBe(realpathSync(web.path));
      expect(realpathSync(join(cwd, "api"))).toBe(realpathSync(api.path));
      expect(existsSync(join(world.dataDir, "projects"))).toBe(false);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        tasks: [{ title: "Both", assignee: far.id }],
      });
      const task = made.tasks[0]!;
      const at = (directoryId: string) =>
        join(
          lab.home,
          ".yuki-remote",
          "worktrees",
          directoryId === web.primaryDirectoryId
            ? "task-1"
            : `task-1-${directoryId.replaceAll("-", "").slice(0, 8)}`,
        );
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      // One worktree on the machine a directory, the first at task-1, and the session
      // is the first directory's.
      expect(run.session_id).not.toBeNull();
      expect(
        world.host.store.value<string | null>(
          "SELECT workspace FROM task_run WHERE task_id = ?",
          task.id,
        ),
      ).toBe(at(web.primaryDirectoryId!));
      expect(existsSync(at(web.primaryDirectoryId!))).toBe(true);
      expect(existsSync(at(api.id))).toBe(true);
      expect(
        world.host.store.all(
          "SELECT directory_id, path, branch FROM task_workspace WHERE task_id = ? ORDER BY position",
          task.id,
        ),
      ).toEqual([
        {
          directory_id: web.primaryDirectoryId,
          path: at(web.primaryDirectoryId!),
          branch: "yuki/task-1",
        },
        {
          directory_id: api.id,
          path: at(api.id),
          branch: "yuki/task-1",
        },
      ]);
      // Finished: the remote program is asked for both, and both go.
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      // Each is taken away by a call of its own, and the task's row is set right as each
      // answers: the machine can be done with both a moment before the second is written here.
      await until(
        () =>
          !existsSync(at(web.primaryDirectoryId!)) &&
          !existsSync(at(api.id)) &&
          world.host.store.value<number>(
            "SELECT COUNT(*) FROM task_workspace WHERE task_id = ? AND path IS NOT NULL",
            task.id,
          ) === 0,
        "both worktrees to be taken away on the machine, and said so here",
      );
      expect(
        world.host.store.all(
          "SELECT path FROM task_workspace WHERE task_id = ? ORDER BY position",
          task.id,
        ),
      ).toEqual([{ path: null }, { path: null }]);
    } finally {
      await close();
    }
  });

  it("names a task's branch on the machine as it is named here when the first name is another's, and puts what git said of a worktree in the host's Details", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // Another project's task of the same number, as another host leaves one on a repository
      // it shares: a worktree of the machine's repository on the name that would be this task's.
      const other = join(
        lab.home,
        ".yuki-remote",
        "worktrees",
        "another-project",
        "task-1",
      );
      mkdirSync(dirname(other), { recursive: true });
      execFileSync("git", [
        "-C",
        join(lab.home, "repo"),
        "worktree",
        "add",
        "-b",
        "yuki/task-1",
        other,
      ]);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "First", description: "Greet.", assignee: far.id }],
        },
      );
      const task = tasks[0]!;
      await runIs(world, task.id, "completed");
      // The next of its names, with the directory's mark in it; the worktree where it always is.
      const marked = `yuki/task-1-${project.primaryDirectoryId!.replaceAll("-", "").slice(0, 8)}`;
      expect(
        world.host.store.value<string>(
          "SELECT worktree_branch FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe(marked);
      expect(
        existsSync(join(lab.home, ".yuki-remote", "worktrees", "task-1")),
      ).toBe(true);
      // The other's is left as it was.
      expect(
        execFileSync("git", ["-C", other, "status", "--porcelain"], {
          encoding: "utf8",
        }),
      ).toBe("");
      expect((await lab.details(host.id)).log).not.toMatch(/could not be made/);
      // What a worktree starts at and the repository has not: the run fails in a sentence that
      // says so and reads, and git's words are in the SSH host's Details.
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Named",
            description: "Greet.",
            assignee: far.id,
            base: "no-such-branch",
          },
        ],
      });
      const run = await runIs(world, made.tasks[0]!.id, "failed");
      expect(run.error).toBe(
        "The worktree could not be made: what it starts at, no-such-branch, is not in the repository. Git's own words are in the SSH host's Details.",
      );
      expect(reads(run.error!)).toBe(true);
      expect((await lab.details(host.id)).log).toContain(
        "fatal: invalid reference: no-such-branch",
      );
    } finally {
      await close();
    }
  });

  it("waits for a worktree to be made on the machine while it installs what the project needs, past a request's usual wait", async () => {
    // The first task of a lockfile on a machine: the program installs the dependencies there
    // before it answers `worktree.create` (minutes, where a request is waited for a minute here),
    // so the host waits for that one answer as long as an install may take.
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The machine's PATH: a package manager that takes longer than the host waits for a request.
      const bin = join(lab.dir, "slow-bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "npm"),
        "#!/bin/sh\nsleep 12\nmkdir -p node_modules/slow\nprintf 'ok\\n' > node_modules/slow/index.js\n",
        { mode: 0o755 },
      );
      lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
      // A project npm installs.
      const repo = join(lab.home, "repo");
      writeFileSync(join(repo, "package.json"), '{"name":"repo"}\n');
      writeFileSync(join(repo, "package-lock.json"), "{}\n");
      for (const args of [
        ["add", "."],
        ["commit", "--quiet", "-m", "Lockfile"],
      ])
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          ...args,
        ]);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Install", description: "Greet.", assignee: far.id },
          ],
        },
      );
      const run = await runIs(world, tasks[0]!.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      // The worktree was made there with what the install left in it.
      expect(
        existsSync(
          join(
            lab.home,
            ".yuki-remote",
            "worktrees",
            "task-1",
            "node_modules",
            "slow",
            "index.js",
          ),
        ),
      ).toBe(true);
    } finally {
      await close();
    }
  });

  it("takes a finished task's worktree away on the machine once the machine is linked, when it was away as the task finished", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "First", description: "Greet.", assignee: far.id }],
        },
      );
      const task = tasks[0]!;
      await runIs(world, task.id, "completed");
      const worktree = join(lab.home, ".yuki-remote", "worktrees", "task-1");
      expect(existsSync(worktree)).toBe(true);
      // The machine away as the task is finished: nothing can be asked of it, and the worktree
      // stays, its path with the task.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(existsSync(worktree)).toBe(true);
      // Nothing is asked of a machine that is away — the rules keep it without a word to it —
      // and the path stays with the task, to be asked for again once it is linked.
      expect(
        world.host.store.value<string>(
          "SELECT worktree_path FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe(worktree);
      // Linked again: taken away, and the task has no path any more (its branch stays). The
      // directory goes before the host is told it went, and the path is cleared when it is told:
      // waited for both, since the directory alone can be gone a moment before.
      const pathOf = () =>
        world.host.store.value<string | null>(
          "SELECT worktree_path FROM task WHERE id = ?",
          task.id,
        );
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      await until(
        () => !existsSync(worktree) && pathOf() === null,
        "the worktree to be taken away, and its path with the task",
        30_000,
      );
      expect(pathOf()).toBeNull();
    } finally {
      await close();
    }
  });
});
