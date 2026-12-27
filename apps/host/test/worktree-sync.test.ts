/*
 * End-to-end host tests for automatic base-branch fetch & fast-forward sync when creating a new
 * task's Git worktree: first-turn Worker file reads, HEAD / start-point / diff-comparison
 * alignment, dirty checkout preservation, non-main + custom remote, local-ahead, diverged / auth /
 * timeout recovery, fixed baselines, no-upstream explanation, reuse/continuation/rerun, local
 * mode, and multi-directory tasks.
 */
import { sqlText, sqlNullableText, rowOf } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  ProjectResults,
  TaskActivityView,
  TaskResults,
  TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reads } from "./sentence";
import { registryOf, runtimeOf, type Turn, until, World } from "./world";

interface Tools {
  call(name: string, args: Record<string, unknown>): Promise<void>;
}

async function toolsOf(turn: ScriptedTurn): Promise<Tools | undefined> {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined || !("url" in server)) {
    return undefined;
  }
  let id = 0;
  return {
    async call(name, args) {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(server.headers ?? {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      if (response.status !== 200) {
        throw new Error(`tools server answered ${response.status}`);
      }
    },
  };
}

const claude = (turn: Turn) => runtimeOf("claude", turn);

const workerTurn =
  (act: (turn: ScriptedTurn, tools: Tools) => Promise<void>): Turn =>
  async (turn) => {
    const tools = await toolsOf(turn);
    if (tools) {
      await act(turn, tools);
    }
    turn.say("Done.");
  };

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-worktree-sync-"));
  dirs.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

function commitFile(
  cwd: string,
  file: string,
  content: string,
  message: string,
): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function makeTrackedRepo(
  baseDir: string,
  name: string,
  branch = "develop",
  remoteName = "upstream",
) {
  const bare = join(baseDir, `${name}-remote.git`);
  const repo = join(baseDir, name);
  const peer = join(baseDir, `${name}-peer`);
  execFileSync("git", ["init", "--bare", "--quiet", "-b", branch, bare]);
  execFileSync("git", ["init", "--quiet", "-b", branch, repo]);
  const initial = commitFile(repo, "app.txt", "v1-local\n", "Initial");
  git(repo, "remote", "add", remoteName, bare);
  git(repo, "push", "--quiet", "-u", remoteName, branch);
  execFileSync("git", ["clone", "--quiet", "--branch", branch, bare, peer]);
  return { bare, repo, peer, initial };
}

function makeLocalOnlyRepo(baseDir: string, name: string, branch = "feature") {
  const repo = join(baseDir, name);
  execFileSync("git", ["init", "--quiet", "-b", branch, repo]);
  const initial = commitFile(repo, "app.txt", "local-only-v1\n", "Initial");
  return { repo, initial };
}

const readRunRow = rowOf({
  id: sqlText,
  status: sqlText,
  error: sqlNullableText,
  workspace: sqlNullableText,
});
type RunRow = ReturnType<typeof readRunRow>;

const latestRun = (world: World, taskId: string): RunRow | undefined =>
  world.host.store.readOne(
    readRunRow,
    "SELECT id, status, error, workspace FROM task_run WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    taskId,
  );

const waitRun = async (
  world: World,
  taskId: string,
  status: string,
): Promise<RunRow> => {
  await until(
    () => latestRun(world, taskId)?.status === status,
    `run to reach ${status} (currently ${latestRun(world, taskId)?.status}: ${latestRun(world, taskId)?.error ?? ""})`,
    30_000,
  );
  return expectPresent(latestRun(world, taskId));
};

const detailOf = (world: World, taskId: string): BoardTaskDetail =>
  expectPresent(world.host.product.tasks.board.detail(taskId));

const activityOf = (world: World, taskId: string): TaskActivityView[] =>
  world.host.product.tasks.board.activity(taskId);

describe("automatic worktree base-branch sync on task creation", {
  timeout: 30_000,
}, () => {
  it("fast-forwards a non-main custom-remote base so the Worker reads the latest file on its first turn, aligns HEAD, start record, and diff comparison, and leaves dirty project files untouched", async () => {
    const dir = scratch();
    const { repo, peer, initial } = makeTrackedRepo(
      dir,
      "web",
      "develop",
      "upstream",
    );
    const remoteTip = commitFile(
      peer,
      "app.txt",
      "v2-from-remote\n",
      "Remote v2",
    );
    git(peer, "push", "--quiet", "origin", "develop");

    // Leave dirty tracked, staged, and untracked changes in the project checkout.
    writeFileSync(join(repo, "app.txt"), "dirty-working-tree\n");
    writeFileSync(join(repo, "staged.txt"), "staged-content\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "untracked.txt"), "untracked-content\n");

    let firstTurnRead = "";
    const worker = workerTurn(async (turn, tools) => {
      const cwd = expectPresent(turn.options.cwd);
      firstTurnRead = readFileSync(join(cwd, "app.txt"), "utf8");
      await tools.call("finish_task", {
        summary: `Read: ${firstTurnRead.trim()}`,
      });
    });

    const world = await World.start({
      runtimes: registryOf(claude(worker)),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);
      await world.call("tasks", "setSettings", { branchPrefix: "team/web" });
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Read latest",
              branchSlug: "read-latest",
              description: "Read app.txt and finish.",
              assignee: agent.id,
            },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      const run = await waitRun(world, task.id, "completed");
      const wt = expectPresent(run.workspace);

      // 1. Worker's first turn actually read the latest remote file.
      expect(firstTurnRead).toBe("v2-from-remote\n");

      // 2. Task HEAD, start-point record, and run_started activity all align on remoteTip.
      expect(git(wt, "rev-parse", "HEAD")).toBe(remoteTip);
      const detail = detailOf(world, task.id);
      expect(detail.workspace).toMatchObject({
        mode: "worktree",
        base: null,
        baseRef: "upstream/develop",
        baseCommit: remoteTip,
        baseSync: {
          status: "fast_forwarded",
          baseRef: "upstream/develop",
          localBranch: "develop",
          upstream: "upstream/develop",
          startCommit: remoteTip,
          previousCommit: initial,
        },
        path: wt,
        branch: "team/web/read-latest",
      });
      const started = activityOf(world, task.id).find(
        (entry) => entry.kind === "run_started",
      );
      expect(started?.data).toMatchObject({
        workspace: wt,
        baseSync: [
          {
            status: "fast_forwarded",
            baseRef: "upstream/develop",
            upstream: "upstream/develop",
            startCommit: remoteTip,
            previousCommit: initial,
          },
        ],
      });

      // 3. Diff comparison matches upstream/develop: 0 diff before commits, only task's diff after a commit.
      const beforeCommit = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { taskId: task.id },
      );
      expect(beforeCommit.comparison).toMatchObject({
        target: "upstream/develop",
        targetOid: remoteTip,
        state: "merged",
        committed: { changes: [] },
      });

      commitFile(wt, "task-change.txt", "from-task\n", "Task commit");
      const afterCommit = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { taskId: task.id },
      );
      expect(afterCommit.comparison).toMatchObject({
        target: "upstream/develop",
        targetOid: remoteTip,
        state: "ahead",
        committed: {
          changes: [
            expect.objectContaining({
              path: "task-change.txt",
              change: "added",
            }),
          ],
        },
      });

      // 4. Original project checkout, dirty files, and branch tracking remain untouched.
      expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("develop");
      expect(git(repo, "rev-parse", "HEAD")).toBe(initial);
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe(
        "dirty-working-tree\n",
      );
      expect(readFileSync(join(repo, "staged.txt"), "utf8")).toBe(
        "staged-content\n",
      );
      expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe(
        "untracked-content\n",
      );
      expect(git(repo, "config", "--get", "branch.develop.remote")).toBe(
        "upstream",
      );
      expect(git(repo, "config", "--get", "branch.develop.merge")).toBe(
        "refs/heads/develop",
      );
    } finally {
      await world.stop();
    }
  });

  it("handles multi-directory tasks with mixed synced and no-upstream repos, and never re-fetches on reuse, follow-up, rerun, or local mode", async () => {
    const dir = scratch();
    const web = makeTrackedRepo(dir, "web", "develop", "upstream");
    const api = makeLocalOnlyRepo(dir, "api", "local-dev");
    const remoteTip = commitFile(
      web.peer,
      "app.txt",
      "web-v2-remote\n",
      "Web v2",
    );
    git(web.peer, "push", "--quiet", "origin", "develop");

    const seenWeb: string[] = [];
    const worker = workerTurn(async (turn, tools) => {
      seenWeb.push(
        readFileSync(join(expectPresent(turn.options.cwd), "app.txt"), "utf8"),
      );
      await tools.call("finish_task", { summary: "Done." });
    });

    const world = await World.start({
      runtimes: registryOf(claude(worker)),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(web.repo);
      const { directory: apiDir } = await world.call<
        ProjectResults["addDirectory"]
      >("projects", "addDirectory", {
        projectId: project.id,
        path: api.repo,
      });
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          directoryIds: [expectPresent(project.primaryDirectoryId), apiDir.id],
          tasks: [
            {
              title: "Multi",
              description: "Work in both.",
              assignee: agent.id,
            },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      await waitRun(world, task.id, "completed");
      expect(seenWeb).toEqual(["web-v2-remote\n"]);

      const detail = detailOf(world, task.id);
      const webWs = expectPresent(
        expectPresent(detail.workspaces).find(
          (one) => one.directoryId === project.primaryDirectoryId,
        ),
      );
      const apiWs = expectPresent(
        expectPresent(detail.workspaces).find(
          (one) => one.directoryId === apiDir.id,
        ),
      );
      expect(webWs).toMatchObject({
        baseRef: "upstream/develop",
        baseCommit: remoteTip,
        baseSync: { status: "fast_forwarded", upstream: "upstream/develop" },
      });
      expect(apiWs).toMatchObject({
        baseRef: "local-dev",
        baseCommit: api.initial,
        baseSync: {
          status: "no_upstream",
          localBranch: "local-dev",
          note: "Local branch local-dev has no upstream tracking branch; started from local commit.",
        },
      });
      expect(
        readFileSync(join(expectPresent(apiWs.path), "app.txt"), "utf8"),
      ).toBe("local-only-v1\n");

      // Advance remote AND break remote URL: follow-up and rerun must NOT fetch again.
      commitFile(web.peer, "app.txt", "web-v3-remote\n", "Web v3");
      git(web.peer, "push", "--quiet", "origin", "develop");
      git(web.repo, "remote", "set-url", "upstream", join(dir, "broken.git"));

      // Rerun reuses existing worktree without fetching and preserves original start point.
      await world.call("tasks", "rerun", { taskId: task.id });
      await waitRun(world, task.id, "completed");
      expect(seenWeb).toEqual(["web-v2-remote\n", "web-v2-remote\n"]);
      expect(git(expectPresent(webWs.path), "rev-parse", "HEAD")).toBe(
        remoteTip,
      );
      expect(detailOf(world, task.id).workspace.baseCommit).toBe(remoteTip);

      // Legacy local-mode task never fetches even when remote URL is broken.
      const localTask = expectPresent(
        world.host.product.tasks.board.make(
          {
            projectId: project.id,
            workspace: "local",
            tasks: [
              {
                title: "Local mode",
                description: "Run in place.",
                assignee: agent.id,
              },
            ],
          },
          { kind: "user", agentId: null },
        )[0],
      );
      const localRun = await waitRun(world, localTask.id, "completed");
      expect(localRun.workspace).toBe(web.repo);
      expect(detailOf(world, localTask.id).workspace.baseSync).toBeUndefined();
    } finally {
      await world.stop();
    }
  });

  it("keeps fixed baselines (commit, tag, #task dependency) and fails clearly & recoverably on diverged, auth, and timeout errors", async () => {
    const dir = scratch();
    const { bare, repo, peer, initial } = makeTrackedRepo(
      dir,
      "app",
      "develop",
      "upstream",
    );
    git(repo, "tag", "v1.0", initial);
    const localCommit = commitFile(repo, "local.txt", "local\n", "Local work");
    const remoteCommit = commitFile(
      peer,
      "remote.txt",
      "remote\n",
      "Remote work",
    );
    git(peer, "push", "--quiet", "origin", "develop");

    const worker = workerTurn(async (turn, tools) => {
      const cwd = expectPresent(turn.options.cwd);
      const head = git(cwd, "rev-parse", "HEAD");
      await tools.call("finish_task", { summary: `HEAD=${head}` });
    });

    const world = await World.start({
      runtimes: registryOf(claude(worker)),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);

      // 1. Fixed tag baseline succeeds even while local and remote are diverged.
      const onTag = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Pinned tag",
                description: "Check HEAD.",
                assignee: agent.id,
                base: "v1.0",
              },
            ],
          })
        ).tasks[0],
      );
      const tagRun = await waitRun(world, onTag.id, "completed");
      expect(git(expectPresent(tagRun.workspace), "rev-parse", "HEAD")).toBe(
        initial,
      );
      expect(detailOf(world, onTag.id).workspace.baseSync?.status).toBe(
        "fixed",
      );

      // 2. #task dependency baseline uses task #1's branch without fetching.
      const onDep = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Depends on #1",
                description: "Check HEAD.",
                assignee: agent.id,
                dependsOn: [{ task: "#1" }],
              },
            ],
          })
        ).tasks[0],
      );
      const depRun = await waitRun(world, onDep.id, "completed");
      expect(git(expectPresent(depRun.workspace), "rev-parse", "HEAD")).toBe(
        initial,
      );
      expect(detailOf(world, onDep.id).workspace.baseSync?.status).toBe(
        "fixed",
      );

      // 3. Default base on diverged branch fails with clear recoverable sentence and creates no worktree.
      const diverged = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Diverged",
                description: "Should fail cleanly.",
                assignee: agent.id,
              },
            ],
          })
        ).tasks[0],
      );
      const failedRun = await waitRun(world, diverged.id, "failed");
      expect(failedRun.error).toBe(
        "Cannot fast-forward develop from upstream/develop because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.",
      );
      expect(reads(expectPresent(failedRun.error))).toBe(true);
      expect(detailOf(world, diverged.id).workspace.path).toBeNull();
      expect(existsSync(join(world.dataDir, "worktrees", "task-3"))).toBe(
        false,
      );

      // 4. Reconcile local branch (push or align) and retry: now succeeds cleanly!
      git(repo, "reset", "--hard", initial);
      git(repo, "remote", "set-url", "upstream", bare);
      await world.call("tasks", "rerun", { taskId: diverged.id });
      const recovered = await waitRun(world, diverged.id, "completed");
      expect(git(expectPresent(recovered.workspace), "rev-parse", "HEAD")).toBe(
        remoteCommit,
      );
      expect(detailOf(world, diverged.id).workspace.baseSync?.status).toBe(
        "fast_forwarded",
      );
      expect(localCommit).not.toBe(remoteCommit);
    } finally {
      await world.stop();
    }
  });

  it("fails immediately without interactive credential hangs on auth errors and surfaces a readable sentence", async () => {
    const dir = scratch();
    const { repo } = makeTrackedRepo(dir, "auth-repo", "develop", "upstream");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const fakeGit = join(dir, "auth-fail-git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    echo "Permission denied (publickey)." >&2
    exit 128
  fi
done
exec "${realGit}" "$@"
`,
    );
    chmodSync(fakeGit, 0o755);

    const worker = workerTurn(async (_turn, tools) => {
      await tools.call("finish_task", { summary: "Done." });
    });
    const world = await World.start({
      runtimes: registryOf(claude(worker)),
      git: fakeGit,
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);
      const task = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Auth fail",
                description: "Check auth.",
                assignee: agent.id,
              },
            ],
          })
        ).tasks[0],
      );
      const run = await waitRun(world, task.id, "failed");
      expect(run.error).toBe(
        "Authentication failed while syncing develop from upstream/develop. Refresh your Git credentials or SSH agent and retry. Git's own words are in the host's log.",
      );
      expect(reads(expectPresent(run.error))).toBe(true);
      expect(detailOf(world, task.id).workspace.path).toBeNull();
    } finally {
      await world.stop();
    }
  });

  it("degrades gracefully when a stored base_sync column is malformed without breaking the board", async () => {
    const dir = scratch();
    const { repo } = makeLocalOnlyRepo(dir, "corrupt-repo", "main");
    const worker = workerTurn(async (_turn, tools) => {
      await tools.call("finish_task", { summary: "Done." });
    });
    const world = await World.start({
      runtimes: registryOf(claude(worker)),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);
      const task = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Corrupt",
                branchSlug: "test-corruption",
                description: "Test.",
                assignee: agent.id,
              },
            ],
          })
        ).tasks[0],
      );
      await waitRun(world, task.id, "completed");
      world.host.store.run(
        "UPDATE task_workspace SET base_sync = ? WHERE task_id = ?",
        "{not-json",
        task.id,
      );
      const detail = detailOf(world, task.id);
      expect(detail.workspace.baseSync).toBeUndefined();
      expect(detail.workspace.branch).toBe("yuki/test-corruption");
    } finally {
      await world.stop();
    }
  });

  it("cuts new tasks from latest origin/main even when project checkout sits on an old task branch or detached HEAD, and falls back to cached origin/main offline", async () => {
    const dir = scratch();
    const { repo, peer } = makeTrackedRepo(dir, "setsuna", "main", "origin");
    git(repo, "remote", "set-head", "origin", "main");
    const remoteTip = commitFile(
      peer,
      "app.txt",
      "latest-origin-main\n",
      "Advance origin/main",
    );
    git(peer, "push", "--quiet", "origin", "main");

    // Leave main checkout on an old task branch `yuki/task-245` with its own commits and remote ref.
    git(repo, "checkout", "--quiet", "-b", "yuki/task-245");
    const staleTip = commitFile(
      repo,
      "stale-245.txt",
      "should-not-leak\n",
      "Old task 245 work",
    );
    git(repo, "push", "--quiet", "-u", "origin", "yuki/task-245");

    const worker = workerTurn(async (_turn, tools) => {
      await tools.call("finish_task", { summary: "Done." });
    });

    const world = await World.start({
      runtimes: registryOf(claude(worker)),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project(repo);

      // 1. Create new task while project checkout is on `yuki/task-245`:
      //    must start at latest `origin/main` and compare against `origin/main` with 0 committed diff.
      const first = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Fresh task on origin/main",
                description: "Verify clean baseline.",
                assignee: agent.id,
              },
            ],
          })
        ).tasks[0],
      );
      const run1 = await waitRun(world, first.id, "completed");
      expect(git(expectPresent(run1.workspace), "rev-parse", "HEAD")).toBe(
        remoteTip,
      );
      expect(
        existsSync(join(expectPresent(run1.workspace), "stale-245.txt")),
      ).toBe(false);
      expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe(
        "yuki/task-245",
      );
      expect(git(repo, "rev-parse", "HEAD")).toBe(staleTip);

      const status1 = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { taskId: first.id },
      );
      expect(status1.comparison).toMatchObject({
        target: "origin/main",
        targetOid: remoteTip,
        state: "merged",
        ahead: 0,
        behind: 0,
        committed: { changes: [] },
      });

      // 2. Detach HEAD and take origin offline: new task safely falls back to cached origin/main.
      git(repo, "checkout", "--quiet", "--detach", staleTip);
      git(repo, "remote", "set-url", "origin", join(dir, "offline.git"));
      const second = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "Offline fallback task",
                description: "Verify offline cached fallback.",
                assignee: agent.id,
              },
            ],
          })
        ).tasks[0],
      );
      const run2 = await waitRun(world, second.id, "completed");
      expect(git(expectPresent(run2.workspace), "rev-parse", "HEAD")).toBe(
        remoteTip,
      );
      expect(detailOf(world, second.id).workspace.baseSync).toMatchObject({
        status: "cached_remote",
        baseRef: "origin/main",
        upstream: "origin/main",
        startCommit: remoteTip,
      });
    } finally {
      await world.stop();
    }
  });
});
