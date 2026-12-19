import type { ScriptedTurn } from "@botiverse/oar/testing";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type {
  AgentResults,
  BoardTaskDetail,
  BoardTaskView,
  ProjectResults,
  TaskDetailSections,
  TaskListSections,
  TaskResults,
} from "@eta/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundleOf, type RemoteBundle } from "../src/ssh/deploy";
import { sha256Of } from "../src/ssh/node-runtime";
import { section, until } from "./client";
import { usual, yard } from "./sshyard";
import { CLAUDE, registryOf, World } from "./world";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv(process.env),
    encoding: "utf8",
  }).trim();
}

function makeGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.invalid");
  writeFileSync(join(dir, "app.js"), "module.exports = { ok: true };\n");
  writeFileSync(
    join(dir, "check.cjs"),
    [
      "const app = require('./app.js');",
      "if (!app.ok) { console.error('check failed: app.ok is false'); process.exit(1); }",
      "console.log('gate passed token=supersecrettokenalphavalue');",
    ].join("\n") + "\n",
  );
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "Initial commit");
}

interface McpTools {
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; refused: boolean }>;
}

async function mcpToolsOf(turn: ScriptedTurn): Promise<McpTools | undefined> {
  const server = turn.options.mcpServers?.[0];
  if (!server || !("url" in server)) return undefined;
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
      const payload = (await response.json()) as {
        result?: {
          content: { type: string; text?: string }[];
          isError?: boolean;
        };
        error?: { message: string };
      };
      if (payload.error) {
        return { text: payload.error.message, refused: true };
      }
      const text = (payload.result?.content ?? [])
        .map((c) => c.text ?? "")
        .join("\n");
      return { text, refused: payload.result?.isError === true };
    },
  };
}

describe("independent task verification", () => {
  const tempDirs: string[] = [];

  function scratchDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs trusted project checks end-to-end, redacts secrets, preserves history across archive/reopen, and invalidates on HEAD, staged, unstaged, untracked, mid-run, and config changes", {
    timeout: 60_000,
  }, async () => {
    const repoDir = scratchDir("yuki-verify-repo-");
    makeGitRepo(repoDir);

    let workerCalls: {
      spoofVerify?: { text: string; refused: boolean };
      spoofFinish?: { text: string; refused: boolean };
      realVerify?: { text: string; refused: boolean };
    } = {};

    const workerRuntime = scriptedRuntime({
      id: "claude",
      brand: { name: "Claude Code", icon: null },
      turn: async (turn) => {
        const tools = await mcpToolsOf(turn);
        if (!tools) return;
        const cwd = turn.options.cwd;
        if (!cwd) throw new Error("missing task cwd");

        // 1. Worker makes a real committed change in its worktree
        writeFileSync(join(cwd, "feature.txt"), "implemented feature v1\n");
        git(cwd, "config", "user.name", "Worker");
        git(cwd, "config", "user.email", "worker@example.invalid");
        git(cwd, "add", "feature.txt");
        git(cwd, "commit", "--quiet", "-m", "Add feature v1");

        // 2. Spoofing attempts via MCP tools are refused!
        workerCalls.spoofVerify = await tools.call("verify_task", {
          command: "true",
          exitCode: 0,
        });
        workerCalls.spoofFinish = await tools.call("finish_task", {
          summary: "Done",
          verified: true,
        });

        // 3. Worker runs the host-configured project check via verify_task
        workerCalls.realVerify = await tools.call("verify_task", {});

        // 4. Worker finishes the task into in_review
        await tools.call("finish_task", {
          summary: "Implemented feature v1 and ran project gate.",
        });
        turn.say("Submitted.");
      },
    });

    const world = await World.start({
      runtimes: registryOf(workerRuntime),
      taskRuns: true,
    });

    try {
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Builder", runtime: "claude" },
      );
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: repoDir, name: "VerifyApp", leaderAgentId: agent.id },
      );

      // Configure trusted check on the project
      const { project: configuredProject } = await world.call<
        ProjectResults["update"]
      >("projects", "update", {
        projectId: project.id,
        verificationChecks: [
          {
            id: "gate",
            name: "Gate check",
            command: "node check.cjs",
            enabled: true,
          },
        ],
      });
      expect(configuredProject.verificationChecksVersion).toBe(1);
      expect(configuredProject.verificationChecks).toHaveLength(1);

      // Create task -> Worker executes, runs verify_task, and moves to in_review
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Implement feature v1",
              description: "Add feature.txt and pass gate.",
              assignee: agent.id,
            },
          ],
        },
      );
      const created = tasks[0]!;
      world.client.wire.subscribe(`tasks.${created.id}`);

      await until(() => {
        const detail = section<TaskDetailSections["task"]>(
          world.client,
          `tasks.${created.id}`,
          "task",
        );
        return (
          detail?.status === "in_review" && detail.runStatus === "completed"
        );
      }, "task reaches in_review");

      // Spoofing attempts were refused
      expect(workerCalls.spoofVerify?.refused).toBe(true);
      expect(workerCalls.spoofFinish?.refused).toBe(true);
      expect(workerCalls.realVerify?.refused).toBe(false);

      const detail = section<BoardTaskDetail>(
        world.client,
        `tasks.${created.id}`,
        "task",
      )!;
      const worktreePath = detail.workspace.path!;
      expect(existsSync(worktreePath)).toBe(true);
      const verifiedHead = git(worktreePath, "rev-parse", "HEAD");

      const checked1 = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id, requireClean: true },
      );
      expect(checked1.verification.evaluation.status).toBe("passed");
      expect(checked1.verification.evaluation.reason).toBe("verified");
      expect(checked1.verification.evaluation.valid).toBe(true);
      expect(checked1.verification.evaluation.clean).toBe(true);
      expect(checked1.verification.evaluation.verifiedHead).toBe(verifiedHead);
      expect(checked1.verification.evaluation.currentHead).toBe(verifiedHead);
      expect(checked1.verification.history).toHaveLength(1);

      // Secret in stdout was redacted before storage/wire!
      const record1 = checked1.verification.history[0]!.records[0]!;
      expect(record1.exitCode).toBe(0);
      expect(record1.projectChecksVersion).toBe(1);
      expect(record1.actor).toEqual({ kind: "agent", agentId: agent.id });
      expect(record1.summary.replaceAll("[REDACTED]", "")).not.toContain(
        "supersecrettokenalphavalue",
      );
      expect(record1.summary).toContain("gate passed");

      // Board list brief also carries passed status and verifiedHead
      const boardTasks = section<TaskListSections["list"]>(
        world.client,
        "tasks",
        "list",
      )!;
      const boardRow = boardTasks.find(
        (t: BoardTaskView) => t.id === created.id,
      )!;
      expect(boardRow.verification?.status).toBe("passed");
      expect(boardRow.verification?.verifiedHead).toBe(verifiedHead);

      // --- Invalidation 1: Untracked file added -> stale (untracked_changed) ---
      writeFileSync(join(worktreePath, "extra.txt"), "untracked content\n");
      const afterUntracked = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(afterUntracked.verification.evaluation.status).toBe("stale");
      expect(afterUntracked.verification.evaluation.reason).toBe(
        "untracked_changed",
      );
      expect(afterUntracked.verification.evaluation.valid).toBe(false);
      rmSync(join(worktreePath, "extra.txt"));

      // Restoring clean tree returns to passed!
      const restoredClean = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(restoredClean.verification.evaluation.status).toBe("passed");

      // --- Invalidation 2: Unstaged edit -> stale (unstaged_changed) ---
      writeFileSync(join(worktreePath, "feature.txt"), "modified unstaged\n");
      const afterUnstaged = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(afterUnstaged.verification.evaluation.status).toBe("stale");
      expect(afterUnstaged.verification.evaluation.reason).toBe(
        "unstaged_changed",
      );

      // --- Invalidation 3: Staged edit -> stale (staged_changed) ---
      git(worktreePath, "add", "feature.txt");
      const afterStaged = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(afterStaged.verification.evaluation.status).toBe("stale");
      expect(afterStaged.verification.evaluation.reason).toBe("staged_changed");

      // --- Invalidation 4: New commit -> stale (head_changed) ---
      git(worktreePath, "commit", "--quiet", "-m", "Feature v2");
      const headV2 = git(worktreePath, "rev-parse", "HEAD");
      expect(headV2).not.toBe(verifiedHead);
      const afterCommit = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(afterCommit.verification.evaluation.status).toBe("stale");
      expect(afterCommit.verification.evaluation.reason).toBe("head_changed");
      expect(afterCommit.verification.evaluation.verifiedHead).toBe(
        verifiedHead,
      );
      expect(afterCommit.verification.evaluation.currentHead).toBe(headV2);

      // --- Failure & Retry: Break app.js, run user tasks.verify -> failed, fix & retry -> passed ---
      writeFileSync(
        join(worktreePath, "app.js"),
        "module.exports = { ok: false };\n",
      );
      git(worktreePath, "add", "app.js");
      git(worktreePath, "commit", "--quiet", "-m", "Broken commit");
      const failedRun = await world.call<TaskResults["verify"]>(
        "tasks",
        "verify",
        { taskId: created.id },
      );
      expect(failedRun.verification.evaluation.status).toBe("failed");
      expect(failedRun.verification.evaluation.reason).toBe("check_failed");
      expect(failedRun.batch.records[0]?.exitCode).toBe(1);
      expect(failedRun.batch.records[0]?.summary).toContain("app.ok is false");

      // Manual status transition is NOT blocked even while verification is failed
      await world.call<TaskResults["update"]>("tasks", "update", {
        taskId: created.id,
        status: "in_review",
      });

      // Fix code, commit, and retry verification -> passed on new HEAD, history has all 3 batches!
      writeFileSync(
        join(worktreePath, "app.js"),
        "module.exports = { ok: true };\n",
      );
      git(worktreePath, "add", "app.js");
      git(worktreePath, "commit", "--quiet", "-m", "Fix app.js");
      const headV4 = git(worktreePath, "rev-parse", "HEAD");
      const retried = await world.call<TaskResults["verify"]>(
        "tasks",
        "verify",
        { taskId: created.id },
      );
      expect(retried.verification.evaluation.status).toBe("passed");
      expect(retried.verification.evaluation.verifiedHead).toBe(headV4);
      expect(retried.verification.history).toHaveLength(3);

      // --- Invalidation 5: Mid-run mutation -> changed_during_check (stale, never passed) ---
      await world.call<ProjectResults["update"]>("projects", "update", {
        projectId: project.id,
        verificationChecks: [
          {
            id: "gate",
            name: "Mutating check",
            command:
              "node -e \"require('node:fs').writeFileSync('side-effect.txt', String(Date.now()))\"",
            enabled: true,
          },
        ],
      });
      // Immediately before re-running, config change made prior pass stale!
      const afterConfigEdit = section<TaskDetailSections["verification"]>(
        world.client,
        `tasks.${created.id}`,
        "verification",
      );
      expect(afterConfigEdit?.evaluation.status).toBe("stale");
      expect(afterConfigEdit?.evaluation.reason).toBe("check_config_changed");

      const midRunMutated = await world.call<TaskResults["verify"]>(
        "tasks",
        "verify",
        { taskId: created.id },
      );
      expect(midRunMutated.batch.records[0]?.exitCode).toBe(0);
      expect(midRunMutated.batch.records[0]?.changedDuringRun).toBe(true);
      expect(midRunMutated.verification.evaluation.status).toBe("stale");
      expect(midRunMutated.verification.evaluation.reason).toBe(
        "changed_during_check",
      );
      expect(midRunMutated.verification.evaluation.valid).toBe(false);

      // --- Archive, complete, and unarchive/reopen: full history remains queryable ---
      await world.call<TaskResults["update"]>("tasks", "update", {
        taskId: created.id,
        status: "done",
      });
      await world.call<TaskResults["archive"]>("tasks", "archive", {
        taskId: created.id,
      });
      await world.call<TaskResults["unarchive"]>("tasks", "unarchive", {
        taskId: created.id,
      });
      const reopened = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: created.id },
      );
      expect(reopened.verification.history).toHaveLength(4);
    } finally {
      await world.stop();
    }
  });

  it("distinguishes prose claims (unverified) from structured self-reports (self_reported) and plain non-git folders (workspace_unversioned)", {
    timeout: 60_000,
  }, async () => {
    const repoDir = scratchDir("yuki-selfreport-repo-");
    makeGitRepo(repoDir);
    const plainDir = scratchDir("yuki-plain-folder-");
    writeFileSync(join(plainDir, "hello.txt"), "plain\n");

    let mode: "prose_only" | "self_report" | "plain" = "prose_only";
    const runtime = scriptedRuntime({
      id: "claude",
      brand: { name: "Claude Code", icon: null },
      turn: async (turn) => {
        const tools = await mcpToolsOf(turn);
        if (!tools) return;
        if (mode === "prose_only") {
          await tools.call("finish_task", {
            summary: "✅ CI=1 pnpm run check passed (exit 0) at HEAD 890df9a5!",
          });
        } else if (mode === "self_report") {
          await tools.call("finish_task", {
            summary: "Finished changes.",
            selfReportedChecks: "pnpm test (exit 0)",
          });
        } else {
          await tools.call("finish_task", {
            summary: "Updated plain folder.",
          });
        }
        turn.say("Done.");
      },
    });

    const world = await World.start({
      runtimes: registryOf(runtime),
      taskRuns: true,
    });

    try {
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Worker", runtime: "claude" },
      );
      const { project: gitProject } = await world.call<
        ProjectResults["create"]
      >("projects", "create", {
        path: repoDir,
        name: "GitProj",
        leaderAgentId: agent.id,
      });
      await world.call<ProjectResults["update"]>("projects", "update", {
        projectId: gitProject.id,
        verificationChecks: [
          { id: "c1", name: "Gate", command: "node check.cjs", enabled: true },
        ],
      });

      // Case 1: Worker claims check passed in summary prose without running verify_task -> unverified (not_run)
      mode = "prose_only";
      const { tasks: t1List } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: gitProject.id,
          tasks: [{ title: "Prose fake claim", assignee: agent.id }],
        },
      );
      const t1 = t1List[0]!;
      world.client.wire.subscribe(`tasks.${t1.id}`);
      await until(
        () =>
          section<BoardTaskDetail>(world.client, `tasks.${t1.id}`, "task")
            ?.status === "in_review",
        "t1 in_review",
      );
      const v1 = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: t1.id },
      );
      expect(v1.verification.evaluation.status).toBe("unverified");
      expect(v1.verification.evaluation.reason).toBe("not_run");
      expect(v1.verification.evaluation.valid).toBe(false);

      // Case 2: Worker provides selfReportedChecks -> self_reported (worker_self_report), never passed
      mode = "self_report";
      const { tasks: t2List } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: gitProject.id,
          tasks: [{ title: "Structured self report", assignee: agent.id }],
        },
      );
      const t2 = t2List[0]!;
      world.client.wire.subscribe(`tasks.${t2.id}`);
      await until(
        () =>
          section<BoardTaskDetail>(world.client, `tasks.${t2.id}`, "task")
            ?.status === "in_review",
        "t2 in_review",
      );
      const v2 = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: t2.id },
      );
      expect(v2.verification.evaluation.status).toBe("self_reported");
      expect(v2.verification.evaluation.reason).toBe("worker_self_report");
      expect(v2.verification.evaluation.valid).toBe(false);

      // Case 3: Plain non-git directory -> check runs, exit 0, but workspace_unversioned (unverified)
      mode = "plain";
      const { project: plainProject } = await world.call<
        ProjectResults["create"]
      >("projects", "create", {
        path: plainDir,
        name: "PlainProj",
        leaderAgentId: agent.id,
      });
      await world.call<ProjectResults["update"]>("projects", "update", {
        projectId: plainProject.id,
        verificationChecks: [
          {
            id: "c-plain",
            name: "Plain check",
            command: "node -e \"console.log('plain ok')\"",
            enabled: true,
          },
        ],
      });
      const { tasks: t3List } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: plainProject.id,
          tasks: [{ title: "Plain folder task", assignee: agent.id }],
        },
      );
      const t3 = t3List[0]!;
      world.client.wire.subscribe(`tasks.${t3.id}`);
      await until(
        () =>
          section<BoardTaskDetail>(world.client, `tasks.${t3.id}`, "task")
            ?.status === "in_review",
        "t3 in_review",
      );
      const plainVerified = await world.call<TaskResults["verify"]>(
        "tasks",
        "verify",
        { taskId: t3.id },
      );
      expect(plainVerified.batch.records[0]?.exitCode).toBe(0);
      expect(plainVerified.verification.evaluation.status).toBe("unverified");
      expect(plainVerified.verification.evaluation.reason).toBe(
        "workspace_unversioned",
      );
      expect(plainVerified.verification.evaluation.valid).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("runs checks on an SSH host, degrades to stale when SSH goes offline, and reports remote_unsupported on older remote daemons", {
    timeout: 120_000,
  }, async () => {
    // macOS per-user TMPDIR (/var/folders/...) exceeds OpenSSH ControlPath's 86-byte socket limit.
    const savedTmp = process.env.TMPDIR;
    if (
      process.platform === "darwin" &&
      (savedTmp?.length ?? 0) > 30 &&
      existsSync("/private/tmp")
    ) {
      process.env.TMPDIR = "/private/tmp";
    }
    try {
      // Part A: Current remote daemon on SSH host -> pass -> disconnect -> machine_offline
      const lab = await yard({ runs: true }, usual);
      try {
        const { host: sshHost } = await lab.lab();
        await lab.connect(sshHost.id);
        await until(
          () =>
            lab.connection(sshHost.id)?.status === "connected" &&
            lab.connection(sshHost.id)?.program?.status === "running",
          "SSH remote daemon connected",
          30_000,
        );

        const { agent: remoteAgent } = await lab.world.call<
          AgentResults["create"]
        >("agents", "create", {
          name: "RemoteWorker",
          runtime: "claude",
          machineId: sshHost.machineId,
        });
        const { project: remoteProject } = await lab.world.call<
          ProjectResults["add"]
        >("projects", "add", {
          machineId: sshHost.machineId,
          path: "~/repo",
          name: "RemoteRepo",
          leaderAgentId: remoteAgent.id,
        });
        await lab.world.call<ProjectResults["update"]>("projects", "update", {
          projectId: remoteProject.id,
          verificationChecks: [
            {
              id: "remote-gate",
              name: "Remote Gate",
              command: "node -e \"console.log('remote gate ok')\"",
              enabled: true,
            },
          ],
        });

        // Create a task in backlog, prepare its worktree via local mode on the remote repo so we can test check execution directly
        const { tasks: remoteTasks } = await lab.world.call<
          TaskResults["create"]
        >("tasks", "create", {
          projectId: remoteProject.id,
          status: "backlog",
          workspace: "local",
          tasks: [{ title: "Remote task", assignee: remoteAgent.id }],
        });
        const remoteTask = remoteTasks[0]!;
        await lab.world.call<TaskResults["update"]>("tasks", "update", {
          taskId: remoteTask.id,
          status: "in_review",
        });

        const verifiedRemote = await lab.world.call<TaskResults["verify"]>(
          "tasks",
          "verify",
          { taskId: remoteTask.id },
        );
        expect(verifiedRemote.verification.evaluation.status).toBe("passed");
        expect(verifiedRemote.verification.evaluation.reason).toBe("verified");
        expect(verifiedRemote.verification.evaluation.valid).toBe(true);
        expect(verifiedRemote.batch.records[0]?.summary).toContain(
          "remote gate ok",
        );

        // Disconnect SSH host -> cannot confirm remote workspace -> stale (machine_offline) & verify refused
        await lab.world.call("sshHosts", "disconnect", { hostId: sshHost.id });
        await until(
          () => lab.connection(sshHost.id)?.status === "disconnected",
          "SSH disconnected",
        );

        const whileOffline = await lab.world.call<
          TaskResults["checkVerification"]
        >("tasks", "checkVerification", { taskId: remoteTask.id });
        expect(whileOffline.verification.evaluation.status).toBe("stale");
        expect(whileOffline.verification.evaluation.reason).toBe(
          "machine_offline",
        );
        expect(whileOffline.verification.evaluation.canRun).toBe(false);

        await expect(
          lab.world.call("tasks", "verify", { taskId: remoteTask.id }),
        ).rejects.toThrow(/offline/i);
      } finally {
        await lab.close();
      }

      // Part B: Older remote daemon lacking "check.run" in hello.capabilities -> remote_unsupported
      const realBundle = await bundleOf(
        join(import.meta.dirname, "..", "..", ".."),
      )();
      const legacyDir = scratchDir("yuki-legacy-remote-");
      const legacyProgram = join(legacyDir, "yuki-remote.cjs");
      const patchedSource = readFileSync(realBundle.program, "utf8").replaceAll(
        "check.run",
        "check.old",
      );
      writeFileSync(legacyProgram, patchedSource);
      const legacyBundle: RemoteBundle = {
        program: legacyProgram,
        relay: realBundle.relay,
        sha256: sha256Of(legacyProgram),
        relaySha256: realBundle.relaySha256,
      };

      const legacyLab = await yard(
        { runs: false, bundle: async () => legacyBundle },
        usual,
      );
      try {
        const { host: sshHost } = await legacyLab.lab();
        await legacyLab.connect(sshHost.id);
        await until(
          () =>
            legacyLab.connection(sshHost.id)?.status === "connected" &&
            legacyLab.connection(sshHost.id)?.program?.status === "running",
          "legacy SSH remote daemon connected",
          30_000,
        );

        const { agent: remoteAgent } = await legacyLab.world.call<
          AgentResults["create"]
        >("agents", "create", {
          name: "LegacyWorker",
          runtime: "claude",
          machineId: sshHost.machineId,
        });
        const { project: remoteProject } = await legacyLab.world.call<
          ProjectResults["add"]
        >("projects", "add", {
          machineId: sshHost.machineId,
          path: "~/repo",
          name: "LegacyRemoteRepo",
          leaderAgentId: remoteAgent.id,
        });
        await legacyLab.world.call<ProjectResults["update"]>(
          "projects",
          "update",
          {
            projectId: remoteProject.id,
            verificationChecks: [
              {
                id: "legacy-gate",
                name: "Gate",
                command: "echo hi",
                enabled: true,
              },
            ],
          },
        );
        const { tasks: legacyTasks } = await legacyLab.world.call<
          TaskResults["create"]
        >("tasks", "create", {
          projectId: remoteProject.id,
          status: "backlog",
          workspace: "local",
          tasks: [{ title: "Legacy daemon task", assignee: remoteAgent.id }],
        });
        const legacyTask = legacyTasks[0]!;
        await legacyLab.world.call<TaskResults["update"]>("tasks", "update", {
          taskId: legacyTask.id,
          status: "in_review",
        });

        const legacyEval = await legacyLab.world.call<
          TaskResults["checkVerification"]
        >("tasks", "checkVerification", { taskId: legacyTask.id });
        expect(legacyEval.verification.evaluation.status).toBe("unverified");
        expect(legacyEval.verification.evaluation.reason).toBe(
          "remote_unsupported",
        );
        expect(legacyEval.verification.evaluation.canRun).toBe(false);
        expect(legacyEval.verification.evaluation.unavailableReason).toBe(
          "remote_unsupported",
        );

        await expect(
          legacyLab.world.call("tasks", "verify", { taskId: legacyTask.id }),
        ).rejects.toThrow(/does not support independent verification/i);
      } finally {
        await legacyLab.close();
      }
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });

  it("fails closed when stored verification_checks JSON is unreadable and preserves raw column across unrelated project updates", async () => {
    const repoDir = scratchDir("yuki-corrupt-checks-");
    makeGitRepo(repoDir);
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Checker", runtime: "claude" },
      );
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: repoDir, name: "CorruptTest", leaderAgentId: agent.id },
      );
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          workspace: "local",
          tasks: [{ title: "Check fail closed", assignee: agent.id }],
        },
      );
      const task = tasks[0]!;

      // Corrupt the stored JSON directly in SQLite
      world.host.store.run(
        "UPDATE project SET verification_checks = ? WHERE id = ?",
        "{corrupted-json",
        project.id,
      );

      // Unrelated project rename must NOT overwrite the unparseable column with []
      await world.call<ProjectResults["update"]>("projects", "update", {
        projectId: project.id,
        name: "CorruptTestRenamed",
      });
      const rawAfterRename = world.host.store.value<string>(
        "SELECT verification_checks FROM project WHERE id = ?",
        project.id,
      );
      expect(rawAfterRename).toBe("{corrupted-json");

      // Evaluation fails closed (state_unconfirmable, never no_checks_configured or passed)
      const checked = await world.call<TaskResults["checkVerification"]>(
        "tasks",
        "checkVerification",
        { taskId: task.id },
      );
      expect(checked.verification.evaluation.status).toBe("unverified");
      expect(checked.verification.evaluation.reason).toBe(
        "state_unconfirmable",
      );
      expect(checked.verification.evaluation.canRun).toBe(false);
    } finally {
      await world.stop();
    }
  });
});
