/*
 * SSH remote worktree lifecycle: multi-directory worktrees, branch naming, slow dependency
 * installs, and delayed cleanup after reconnection. Split out of `ssh-agents.test.ts` for parallel
 * Vitest execution.
 */
import { sqlNullableText, sqlNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ProjectResults,
  TaskResults,
  TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { ErrorCode } from "@yuki/remote-protocol";
import { describe, expect, it, vi } from "vitest";
import { RemoteRefusal } from "../src/ssh/remote";
import { reads } from "./sentence";
import { farAgent, runIs, textOf } from "./ssh-agents-helpers";
import { repository, usual, yard } from "./sshyard";
import { until } from "./world";

describe("SSH agent worktrees", { timeout: 180_000 }, () => {
  it("distinguishes explicit worktree refusals from unclassified daemon errors", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const ssh = world.host.ssh;
      const program = ssh.requireProgram(host.machineId);
      const { project } = await lab.addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const input = {
        projectPath: join(lab.home, "repo"),
        projectId: expectPresent(project.primaryDirectoryId),
        number: 20,
        base: "missing-base",
      };
      const failed = ssh.worktree(host.machineId, "worktree.create", input);
      await expect
        .soft(failed)
        .rejects.toMatchObject({ problem: { code: "worktree_failed" } });
      await expect
        .soft(failed)
        .rejects.toHaveProperty(
          "problem.params.detail",
          expect.stringContaining("missing-base"),
        );
      const request = program.request.bind(program);
      const intercept = vi
        .spyOn(program, "request")
        .mockImplementation(async (method, params, timeout) => {
          if (method === "worktree.create") {
            throw new RemoteRefusal(
              ErrorCode.runtime_error,
              "private diagnostic",
              { said: "sensitive context" },
            );
          }
          return request(method, params, timeout);
        });
      try {
        const made = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [{ title: "Legacy daemon", assignee: far.id }],
          },
        );
        const taskId = expectPresent(made.tasks[0]).id;
        const run = await runIs(world, taskId, "failed");
        expect(run.error).not.toMatch(/private diagnostic|sensitive context/u);
        const chat = expectPresent(
          expectPresent(world.host.product.tasks.board.detail(taskId))
            .executionConversationId,
        );
        await world.follow(`conversations.${chat}`);
        const reply = world
          .timeline(chat)
          .find((row) => row.status === "failed");
        expect(reply).toBeDefined();
        expect(reply?.data.failureSource).toBeUndefined();
        expect(JSON.stringify(reply)).not.toMatch(
          /private diagnostic|sensitive context/u,
        );
      } finally {
        intercept.mockRestore();
      }
    } finally {
      await lab.close();
    }
  });

  it("runs Bug Review on the same remote workspace and restores it", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const local = await world.agent("Local reviewer");
      await world.call("tasks", "setSettings", {
        defaultBugReviewer: { agentId: local.id },
      });
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "remote",
              assignee: far.id,
              bugReview: { enabled: true },
            },
          ],
        },
      );
      const id = expectPresent(tasks[0]).id;
      const detail = () => world.host.product.tasks.board.detail(id);
      await until(
        () => detail()?.status === "in_review",
        "remote review to finish",
        60_000,
      );
      const task = detail();
      const reviewTaskId = task?.bugReview?.reviewTaskId;
      expect(reviewTaskId).toBeTruthy();
      const reviewTask =
        reviewTaskId === undefined || reviewTaskId === null
          ? undefined
          : world.host.product.tasks.board.detail(reviewTaskId);
      expect(
        world.agents().find((agent) => agent.id === task?.bugReview?.agentId)
          ?.machineId,
      ).toBe(host.machineId);
      expect(task?.bugReview).toMatchObject({
        phase: "passed",
        summary: "Remote review",
        warning: expect.stringContaining("restored"),
        reviewTaskId,
      });
      expect(reviewTask).toMatchObject({
        parentId: task?.id,
        status: "done",
      });
      expect(task?.runs.map((run) => run.workspace)).toEqual([
        task?.workspace.path,
      ]);
      expect(reviewTask?.runs.map((run) => run.workspace)).toEqual([
        task?.workspace.path,
      ]);
      expect(
        existsSync(join(lab.home, ".yuki-remote", "worktrees", "task-2")),
      ).toBe(false);
      expect(
        existsSync(
          join(lab.home, ".yuki-remote", "worktrees", "task-1", "review-junk"),
        ),
      ).toBe(false);
    } finally {
      await close();
    }
  });

  it("looks up a read-only PR badge and fresh checks over the SSH workspace wire using the bound remote", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, home } = lab;
    try {
      const bin = join(lab.dir, "bin");
      mkdirSync(bin);
      // Keep git transport local, presenting a hosted project only to the URL probe.
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
case " $* " in
  *" remote -v "*) printf 'review\\tgit@github.com:team/demo.git (fetch)\\n' ;;
  *" remote get-url origin "*) echo git@github.com:team/another.git ;;
  *" remote get-url "*) echo git@github.com:team/demo.git ;;
  *) exec "${execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()}" "$@" ;;
esac
`,
        { mode: 0o755 },
      );
      const remotePr = {
        number: 47,
        url: "https://github.com/team/demo/pull/47",
        state: "OPEN",
        title: "Remote PR",
        headRefName: "yuki/remote-change",
        isCrossRepository: false,
      };
      const linkedUrl = "https://github.com/team/other/pull/12";
      const linkedHead = "a".repeat(40);
      const linkedBase = "b".repeat(40);
      const setCheck = (conclusion: "FAILURE" | "SUCCESS") => {
        writeFileSync(
          join(bin, "details.json"),
          JSON.stringify({
            ...remotePr,
            baseRefName: "main",
            statusCheckRollup: [
              {
                __typename: "CheckRun",
                name: "Build",
                status: "COMPLETED",
                conclusion,
              },
            ],
          }),
        );
      };
      setCheck("FAILURE");
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh
case "$1 $2" in
  "api --hostname")
    [ "$3" = github.com ] || exit 1
    case "$4" in
      "repos/team/other/pulls/12")
        echo '{"number":12,"html_url":"${linkedUrl}","head":{"sha":"${linkedHead}"},"base":{"sha":"${linkedBase}"},"changed_files":1}' ;;
      "repos/team/other/pulls/12/files?per_page=100")
        printf '%s\\n' '[{"filename":"remote.ts","patch":"@@ -1 +1 @@\\n-old\\n+new","additions":1,"deletions":1,"status":"modified"}]' ;;
      *) exit 1 ;;
    esac ;;
  "pr list")
    echo '${JSON.stringify([remotePr])}' ;;
  "pr view")
    if [ "$3" = 12 ]; then
      echo '{"number":12,"url":"${linkedUrl}","state":"MERGED"}'
      exit
    fi
    cat "$(dirname "$0")/details.json" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
      const repo = join(home, "repo");
      const bare = join(home, "remote.git");
      execFileSync("git", ["clone", "--quiet", "--bare", repo, bare]);
      execFileSync("git", ["-C", repo, "remote", "add", "review", bare]);
      execFileSync("git", ["-C", repo, "fetch", "--quiet", "review"]);
      execFileSync("git", ["-C", repo, "remote", "set-head", "review", "main"]);
      execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
      execFileSync("git", [
        "-C",
        repo,
        "config",
        "user.email",
        "test@example.org",
      ]);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await lab.addProject(host.machineId, "~/repo");
      await world.call("projects", "convertToGit", { projectId: project.id });
      // A later origin must never displace the bound review remote.
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        join(home, "absent.git"),
      ]);
      execFileSync("git", [
        "-C",
        repo,
        "update-ref",
        "refs/remotes/origin/main",
        "HEAD",
      ]);
      execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
      const agent = await farAgent(world, host.machineId);
      const result = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          machineId: host.machineId,
          tasks: [
            {
              title: "Remote change",
              branchSlug: "remote-change",
              description: "Greet.",
              assignee: agent.id,
            },
          ],
        },
      );
      const taskId = expectPresent(result.tasks[0]).id;
      await runIs(world, taskId, "completed");
      const checkout = join(home, ".yuki-remote", "worktrees", "task-1");
      const expectedPr = {
        number: 47,
        url: "https://github.com/team/demo/pull/47",
        state: "open",
        title: "Remote PR",
      };
      expect(
        world.host.product.tasks.board.detail(taskId)?.workspace,
      ).toMatchObject({ baseRef: "review/main" });
      expect(
        await world.call("taskWorkspace", "status", { taskId }),
      ).toMatchObject({ comparison: { target: "review/main" } });
      expect(
        await world.call("taskWorkspace", "pullRequest", {
          taskId,
          branch: "yuki/remote-change",
        }),
      ).toEqual({ pullRequest: expectedPr });
      await world.call("tasks", "linkPullRequest", { taskId, url: linkedUrl });
      // Only the bound machine's fake gh knows this other repository.
      expect(
        await world.call("codeReview", "pullRequests", {
          taskId,
          urls: [linkedUrl],
        }),
      ).toMatchObject({
        sources: [
          {
            url: linkedUrl,
            headSha: linkedHead,
            baseSha: linkedBase,
            truncated: false,
            diffs: [{ path: "remote.ts", plus: 1, minus: 1 }],
          },
        ],
      });
      expect(
        await world.call("taskWorkspace", "pullRequest", {
          taskId,
          linkedUrl,
        }),
      ).toEqual({
        pullRequest: { number: 12, url: linkedUrl, state: "merged" },
      });
      const details = () =>
        world.call<TaskWorkspaceResults["pullRequestDetails"]>(
          "taskWorkspace",
          "pullRequestDetails",
          { taskId, branch: "yuki/remote-change" },
        );
      expect(await details()).toMatchObject({
        details: {
          ...expectedPr,
          baseBranch: "main",
          checks: [{ name: "Build", state: "failed" }],
        },
      });
      // The badge's cached result must not hide a change in CI.
      setCheck("SUCCESS");
      expect(await details()).toMatchObject({
        details: { checks: [{ name: "Build", state: "passed" }] },
      });
      // A different remote must not display the bound badge, even with the same branch name.
      expect(
        await world.host.ssh.workspacePullRequest(host.machineId, {
          root: checkout,
          scope: "test",
          branch: "yuki/remote-change",
          remoteName: "origin",
        }),
      ).toEqual({ pullRequest: null });
      // Exercise the daemon's badge lookup after cache invalidation.
      expect(
        await world.call("taskWorkspace", "pullRequest", {
          taskId,
          branch: "yuki/remote-change",
          refresh: true,
        }),
      ).toEqual({ pullRequest: expectedPr });
    } finally {
      await lab.close();
    }
  });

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
      await world.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      const sessionId = await world.session(conversation.id, far.id);
      const cwd = expectPresent(world.core(sessionId)?.cwd);
      expect(dirname(cwd)).toBe(join(lab.home, ".yuki-remote", "projects"));
      expect(realpathSync(join(cwd, "repo"))).toBe(realpathSync(web.path));
      expect(realpathSync(join(cwd, "api"))).toBe(realpathSync(api.path));
      expect(existsSync(join(world.dataDir, "projects"))).toBe(false);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        tasks: [
          { title: "Both", branchSlug: "update-schema", assignee: far.id },
        ],
      });
      const task = expectPresent(made.tasks[0]);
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
        world.host.store.readValue(
          sqlNullableText,
          "SELECT workspace FROM task_run WHERE task_id = ?",
          task.id,
        ),
      ).toBe(at(expectPresent(web.primaryDirectoryId)));
      const webDirectory = at(expectPresent(web.primaryDirectoryId));
      expect(existsSync(webDirectory)).toBe(true);
      expect(existsSync(at(api.id))).toBe(true);
      expect(
        world.host.store.all(
          "SELECT directory_id, path, branch FROM task_workspace WHERE task_id = ? ORDER BY position",
          task.id,
        ),
      ).toEqual([
        {
          directory_id: web.primaryDirectoryId,
          path: at(expectPresent(web.primaryDirectoryId)),
          branch: "yuki/update-schema",
        },
        {
          directory_id: api.id,
          path: at(api.id),
          branch: "yuki/update-schema",
        },
      ]);
      // Finished: the remote program is asked for both, and both go.
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      // Each is taken away by a call of its own, and the task's row is set right as each
      // answers: the machine can be done with both a moment before the second is written here.
      await until(
        () =>
          !existsSync(at(expectPresent(web.primaryDirectoryId))) &&
          !existsSync(at(api.id)) &&
          world.host.store.readValue(
            sqlNumber,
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
      // The preferred branch belongs to an existing worktree on the remote machine.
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
        "yuki/add-greeting",
        other,
      ]);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "First",
              description: "Greet.",
              branchSlug: "add-greeting",
              assignee: far.id,
            },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      await runIs(world, task.id, "completed");
      // The suffix is the same as on a local checkout.
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT worktree_branch FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe("yuki/add-greeting-2");
      expect(
        existsSync(join(lab.home, ".yuki-remote", "worktrees", "task-1")),
      ).toBe(true);
      // The other's is left as it was.
      expect(
        execFileSync("git", ["-C", other, "status", "--porcelain"], {
          encoding: "utf8",
        }),
      ).toBe("");
      const details = await lab.details(host.id);
      expect(details.log).not.toMatch(/could not be made/u);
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
      const failedTask = expectPresent(made.tasks[0]);
      const run = await runIs(world, failedTask.id, "failed");
      expect(run.error).toBe(
        "The worktree could not be made: what it starts at, no-such-branch, is not in the repository. Git's own words are in the SSH host's Details.",
      );
      expect(reads(expectPresent(run.error))).toBe(true);
      const chat = expectPresent(
        world.host.product.tasks.board.detail(failedTask.id)
          ?.executionConversationId,
      );
      await world.follow(`conversations.${chat}`);
      expect(
        world.timeline(chat).find((row) => row.status === "failed"),
      ).toMatchObject({
        text: run.error,
        data: { failureSource: "worktree" },
      });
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
      ]) {
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          ...args,
        ]);
      }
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
      const run = await runIs(world, expectPresent(tasks[0]).id, "completed");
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
      const task = expectPresent(tasks[0]);
      await runIs(world, task.id, "completed");
      const worktree = join(lab.home, ".yuki-remote", "worktrees", "task-1");
      expect(existsSync(worktree)).toBe(true);
      // The machine away as the task is finished: nothing can be asked of it, and the worktree
      // stays, its path with the task.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      expect(existsSync(worktree)).toBe(true);
      // Nothing is asked of a machine that is away — the rules keep it without a word to it —
      // and the path stays with the task, to be asked for again once it is linked.
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT worktree_path FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe(worktree);
      // Linked again: taken away, and the task has no path any more (its branch stays). The
      // directory goes before the host is told it went, and the path is cleared when it is told:
      // waited for both, since the directory alone can be gone a moment before.
      const pathOf = () =>
        world.host.store.readValue(
          sqlNullableText,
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

  it("auto-fetches and fast-forwards the tracked base branch on an SSH host so the first turn reads the latest file, aligns start records and diff comparison, skips re-fetch on rerun, and surfaces diverged failures cleanly", async () => {
    const WHO = [
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.invalid",
    ];
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...WHO, ...args], {
        encoding: "utf8",
      }).trim();
    const lab = await yard({ runs: true }, (home) => {
      const bare = join(home, "upstream.git");
      const repo = join(home, "repo");
      const peer = join(home, "peer");
      execFileSync("git", ["init", "--bare", "--quiet", "-b", "develop", bare]);
      execFileSync("git", ["init", "--quiet", "-b", "develop", repo]);
      writeFileSync(join(repo, "app.txt"), "local-v1\n");
      writeFileSync(
        join(repo, ".yuki-script-cli.json"),
        JSON.stringify({ MODEL: "local-v1", TICK_MS: 80, COUNT: 2 }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "--quiet", "-m", "Initial");
      git(repo, "remote", "add", "upstream", bare);
      git(repo, "push", "--quiet", "-u", "upstream", "develop");
      execFileSync("git", [
        "clone",
        "--quiet",
        "--branch",
        "develop",
        bare,
        peer,
      ]);
      // Advance remote ahead of the SSH host's local checkout.
      writeFileSync(join(peer, "app.txt"), "remote-v2\n");
      writeFileSync(
        join(peer, ".yuki-script-cli.json"),
        JSON.stringify({ MODEL: "remote-v2", TICK_MS: 80, COUNT: 5 }),
      );
      git(peer, "add", ".");
      git(peer, "commit", "--quiet", "-m", "Remote v2");
      git(peer, "push", "--quiet", "origin", "develop");
      // Leave dirty and untracked files in the SSH host's project checkout.
      writeFileSync(join(repo, "app.txt"), "dirty-on-ssh\n");
      writeFileSync(join(repo, "untracked.txt"), "keep-me\n");
    });
    const { world, addProject, close } = lab;
    try {
      const repo = join(lab.home, "repo");
      const peer = join(lab.home, "peer");
      const localSha = git(repo, "rev-parse", "HEAD");
      const remoteSha = git(peer, "rev-parse", "HEAD");
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);

      // 1. New task on SSH host: auto-fetches upstream/develop and starts at remoteSha.
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "SSH sync", description: "Greet.", assignee: far.id },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      const worktree = join(lab.home, ".yuki-remote", "worktrees", "task-1");

      // The remote Worker's first turn actually read `.yuki-script-cli.json` (COUNT=5) from the fast-forwarded worktree!
      world.client.wire.subscribe(`sessions.${expectPresent(run.session_id)}`);
      await until(
        () =>
          textOf(world, expectPresent(run.session_id)).includes("piece 5/5"),
        "remote first-turn transcript reflecting remote-v2 file",
      );
      expect(readFileSync(join(worktree, "app.txt"), "utf8")).toBe(
        "remote-v2\n",
      );
      expect(git(worktree, "rev-parse", "HEAD")).toBe(remoteSha);

      // Start-point record and diff comparison over SSH align on upstream/develop.
      const detail = expectPresent(
        world.host.product.tasks.board.detail(task.id),
      );
      expect(detail.workspace).toMatchObject({
        baseRef: "upstream/develop",
        baseCommit: remoteSha,
        baseSync: {
          status: "fast_forwarded",
          localBranch: "develop",
          upstream: "upstream/develop",
          startCommit: remoteSha,
          previousCommit: localSha,
        },
      });
      const compared = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { taskId: task.id },
      );
      expect(compared.comparison).toMatchObject({
        target: "upstream/develop",
        targetOid: remoteSha,
        state: "merged",
        committed: { changes: [] },
      });

      // Original SSH repo checkout, dirty files, and tracking config are untouched.
      expect(git(repo, "rev-parse", "HEAD")).toBe(localSha);
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe(
        "dirty-on-ssh\n",
      );
      expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe(
        "keep-me\n",
      );
      expect(git(repo, "config", "--get", "branch.develop.remote")).toBe(
        "upstream",
      );

      // 2. Rerun existing worktree on SSH does NOT re-fetch even if remote URL breaks.
      git(repo, "remote", "set-url", "upstream", join(lab.home, "broken.git"));
      await world.call("tasks", "rerun", { taskId: task.id });
      const rerun = await runIs(world, task.id, "completed");
      expect(rerun.error).toBeNull();
      expect(git(worktree, "rev-parse", "HEAD")).toBe(remoteSha);

      // 3. Diverged branch on SSH fails clearly with a readable sentence and details in SSH host Details.
      git(
        repo,
        "remote",
        "set-url",
        "upstream",
        join(lab.home, "upstream.git"),
      );
      writeFileSync(join(repo, "local-diverge.txt"), "local\n");
      git(repo, "add", "local-diverge.txt");
      git(repo, "commit", "--quiet", "-m", "Local diverge");
      const diverged = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "SSH diverged", description: "Greet.", assignee: far.id },
          ],
        },
      );
      const failed = await runIs(
        world,
        expectPresent(diverged.tasks[0]).id,
        "failed",
      );
      expect(failed.error).toBe(
        "Cannot fast-forward develop from upstream/develop because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.",
      );
      expect(reads(expectPresent(failed.error))).toBe(true);
      expect((await lab.details(host.id)).log).toContain("have diverged");
      expect(
        existsSync(join(lab.home, ".yuki-remote", "worktrees", "task-2")),
      ).toBe(false);
    } finally {
      await close();
    }
  });
});
