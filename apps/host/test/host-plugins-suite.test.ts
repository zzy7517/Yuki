import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveTaskNextAction,
  type BoardTaskDetail,
  type BoardTaskView,
  type CodeReviewReport,
  type HostPluginView,
  type InboxItemView,
  type PluginActionResult,
  type PluginActionView,
} from "@yuki/client-contracts";
import { assert, describe, expect, it } from "vitest";
import {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_PLUGIN_ID,
  GENERATIVE_UI_PLUGIN_ID,
  HostPluginManager,
} from "../src/plugins";
import { MEMORY_LOG_PLUGIN_ID } from "../src/plugins/memory-log";
import { Settings } from "../src/settings";
import { registryOf, runtimeOf, until, World } from "./world";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Yuki Test",
      GIT_AUTHOR_EMAIL: "yuki-test@example.com",
      GIT_COMMITTER_NAME: "Yuki Test",
      GIT_COMMITTER_EMAIL: "yuki-test@example.com",
    },
  }).trim();
}

function initRepoWithStandards(repoDir: string): void {
  mkdirSync(join(repoDir, "docs"), { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  git(repoDir, "init", "-b", "main");
  writeFileSync(
    join(repoDir, "AGENTS.md"),
    "# Agents\nRead docs/code-standards.md and LESSONS.md before coding.\n",
  );
  writeFileSync(
    join(repoDir, "docs", "code-standards.md"),
    "# Standards\nForbid explicit `any` and add regression tests.\n",
  );
  writeFileSync(
    join(repoDir, "LESSONS.md"),
    "# Lessons\nNever swallow errors in empty catch blocks.\n",
  );
  writeFileSync(
    join(repoDir, "src", "index.ts"),
    "export function greet(name: string): string {\n  return `Hello ${name}`;\n}\n",
  );
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial commit");
}

describe("Phase 1: HostPluginManager capabilities, actions, wire ops, events, and slash interception", () => {
  it("enforces capabilities, disposes wire ops/actions/listeners on disable, and blocks plugin slash commands from leaking to Worker CLI", async () => {
    const dir = tempDir("yuki-phase1-");
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("worker reply");
    });
    const world = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
    });
    try {
      // Capability enforcement on HostPluginManager
      const isolated = new HostPluginManager({ dataDir: dir, warn: () => {} });
      isolated.register({
        manifest: {
          id: "test.no-caps",
          name: "No Caps",
          version: "1.0.0",
          description: "Lacks ui:actions",
          capabilities: [],
        },
        activate(ctx) {
          ctx.registerAction({
            id: "test.no-caps:bad",
            label: "Bad",
            slots: ["tasks.toolbar"],
            run: () => ({ ok: true, kind: "notice" }),
          });
        },
      });
      await expect(isolated.enable("test.no-caps")).rejects.toThrow(
        /lacks required capability: ui:actions/u,
      );

      // All built-in plugins are registered at top-level product
      const listed = await world.call<{
        plugins: HostPluginView[];
        actions: PluginActionView[];
      }>("plugins", "list", {});
      const ids = listed.plugins.map((p) => p.id);
      expect(ids).not.toContain("yuki.pixel-office");
      expect(ids).not.toContain("yuki.diff-explain");
      expect(ids).not.toContain("yuki.triage");
      expect(ids).toContain(MEMORY_LOG_PLUGIN_ID);
      expect(ids).toContain(GENERATIVE_UI_PLUGIN_ID);
      expect(ids).toContain(CODE_REVIEW_PLUGIN_ID);
      expect(listed.actions.map((a) => a.id)).toEqual([CODE_REVIEW_ACTION_ID]);

      // Host-intercepted plugin slash commands in a task execution chat are rejected by
      // conversations.send (never forwarded to Worker CLI)
      const worker = await world.agent("Worker", "claude");
      const { project } = await world.project(dir);
      const created = (await world.call("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Slash test task", assignee: worker.id }],
      })) as { tasks: BoardTaskDetail[] };
      const taskChatId = expectPresent(
        expectPresent(created.tasks[0]).executionConversationId,
      );
      await expect(
        world.call("conversations", "send", {
          conversationId: taskChatId,
          text: "/review",
        }),
      ).rejects.toThrow(/plugins\.runSlash/u);

      // Disabling a plugin recycles its actions, wire ops, and domain event listeners cleanly
      let eventsReceived = 0;
      world.host.product.plugins.register({
        manifest: {
          id: "test.observer",
          name: "Observer",
          version: "1.0.0",
          description: "Observes domain events and registers a wire op",
          capabilities: ["events:read", "wire:ops", "ui:actions"],
        },
        activate(ctx) {
          ctx.onDomainEvent(() => {
            eventsReceived += 1;
          });
          ctx.registerWireOp("observer", "ping", () => ({ pong: true }));
          ctx.registerAction({
            id: "test.observer:ping",
            label: "Ping",
            slots: ["tasks.toolbar"],
            slash: "pingtest",
            run: () => ({ ok: true, kind: "notice", summary: "pong" }),
          });
        },
      });
      await world.host.product.plugins.enable("test.observer");
      expect(await world.call("observer", "ping", {})).toEqual({ pong: true });
      const slashRes = await world.call<PluginActionResult>(
        "plugins",
        "runSlash",
        {
          command: "/pingtest",
          context: { conversationId: taskChatId },
        },
      );
      expect(slashRes.ok).toBe(true);
      expect(slashRes.summary).toBe("pong");
      const beforeCount = eventsReceived;
      world.host.product.plugins.emitDomainEvent({
        kind: "workspace:changed",
        at: Date.now(),
      });
      expect(eventsReceived).toBe(beforeCount + 1);

      await world.call("plugins", "setEnabled", {
        pluginId: "test.observer",
        enabled: false,
      });
      await expect(world.call("observer", "ping", {})).rejects.toThrow();
      await expect(
        world.call("plugins", "invokeAction", {
          actionId: "test.observer:ping",
        }),
      ).rejects.toThrow(/not available/u);
      await expect(
        world.call("plugins", "runSlash", { command: "/pingtest" }),
      ).rejects.toThrow(/not enabled/u);
      world.host.product.plugins.emitDomainEvent({
        kind: "workspace:changed",
        at: Date.now(),
      });
      expect(eventsReceived).toBe(beforeCount + 1);
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("safely ignores leftover diff-explain and triage enabled records and DB files from upgraded databases", async () => {
    const dir = tempDir("yuki-retired-plugins-");
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const first = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    try {
      // Simulate an existing user database that previously enabled the two removed plugins
      // and still has their standalone SQLite files under `<dataDir>/plugins/`.
      const settings = new Settings(first.host.store);
      settings.set("plugins.enabled.yuki.diff-explain", true);
      settings.set("plugins.enabled.yuki.triage", true);
      await first.call("plugins", "setEnabled", {
        pluginId: CODE_REVIEW_PLUGIN_ID,
        enabled: false,
      });
      mkdirSync(join(dir, "plugins"), { recursive: true });
      writeFileSync(join(dir, "plugins", "diff-explain.db"), "");
      writeFileSync(join(dir, "plugins", "triage.db"), "");
    } finally {
      await first.halt();
    }

    const restarted = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    try {
      const listed = await restarted.call<{
        plugins: HostPluginView[];
        actions: PluginActionView[];
      }>("plugins", "list", {});
      const ids = listed.plugins.map((p) => p.id);
      expect(ids).not.toContain("yuki.diff-explain");
      expect(ids).not.toContain("yuki.triage");
      expect(ids).toContain(CODE_REVIEW_PLUGIN_ID);
      expect(ids).toContain(GENERATIVE_UI_PLUGIN_ID);
      expect(ids).toContain(MEMORY_LOG_PLUGIN_ID);
      expect(
        listed.plugins.find((p) => p.id === CODE_REVIEW_PLUGIN_ID)?.enabled,
      ).toBe(false);
      expect(listed.actions.map((a) => a.pluginId)).not.toContain(
        "yuki.diff-explain",
      );
      expect(listed.actions.map((a) => a.pluginId)).not.toContain(
        "yuki.triage",
      );

      for (const retiredId of ["yuki.diff-explain", "yuki.triage"]) {
        await expect(
          restarted.call("plugins", "setEnabled", {
            pluginId: retiredId,
            enabled: false,
          }),
        ).rejects.toMatchObject({ problem: { code: "unknown_plugin" } });
      }
      for (const retiredAction of [
        "yuki.diff-explain:run",
        "yuki.triage:run",
      ]) {
        await expect(
          restarted.call("plugins", "invokeAction", {
            actionId: retiredAction,
          }),
        ).rejects.toMatchObject({
          problem: { code: "plugin_action_unavailable" },
        });
      }
      for (const retiredSlash of ["/explain", "/triage"]) {
        await expect(
          restarted.call("plugins", "runSlash", { command: retiredSlash }),
        ).rejects.toMatchObject({
          problem: { code: "unknown_plugin_slash" },
        });
      }
    } finally {
      await restarted.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 2 & 3: Code Review and Priority/NextAction", () => {
  it("runs independent heterogeneous code review consuming AGENTS.md/code-standards/LESSONS, caches by (taskId, baseRef, headSha), and persists findings without touching Worker chat", async () => {
    const dir = tempDir("yuki-review-");
    const repoDir = tempDir("yuki-repo-");
    initRepoWithStandards(repoDir);

    const reviewerPrompts: string[] = [];
    const workerRuntime = runtimeOf("claude", (turn) => {
      turn.say("worker done");
    });
    const reviewerRuntime = runtimeOf("codex", (turn) => {
      reviewerPrompts.push(turn.input);
      if (
        turn.input.includes("src/other.ts") &&
        !turn.input.includes("src/index.ts")
      ) {
        turn.say(
          JSON.stringify({
            summary: "Found one issue in src/other.ts.",
            findings: [
              {
                filePath: "src/other.ts",
                lineStart: 1,
                lineEnd: 1,
                side: "new",
                severity: "medium",
                category: "correctness",
                title: "Empty catch block",
                body: "Do not swallow errors per LESSONS.md.",
                suggestion: "Log or rethrow the error.",
                ruleRef: "LESSONS.md",
              },
            ],
          }),
        );
        return;
      }
      turn.say(
        JSON.stringify({
          summary: "Found one explicit any violation in src/index.ts.",
          guide: [
            { filePath: "src/other.ts", note: "Follow the error path first." },
            { filePath: "../other.ts", note: "Not in this review" },
            { filePath: "src/other.ts", note: "Repeated path" },
            { filePath: "src/index.ts", note: " " },
            {
              filePath: "src/index.ts",
              note: "Then check the new public API.",
            },
          ],
          findings: [
            {
              filePath: "src/index.ts",
              lineStart: 4,
              lineEnd: 4,
              side: "new",
              severity: "high",
              category: "standards",
              title: "Explicit any parameter",
              body: "Avoid explicit any per docs/code-standards.md.",
              suggestion: "Use `unknown` or a concrete interface.",
              ruleRef: "docs/code-standards.md",
            },
          ],
        }),
      );
    });

    const world = await World.start({
      dataDir: dir,
      runtimes: registryOf(workerRuntime, reviewerRuntime),
      taskRuns: false,
    });
    try {
      expect(
        world.host.product.plugins.get(CODE_REVIEW_PLUGIN_ID)?.capabilities,
      ).not.toContain("events:read");
      const worker = await world.agent("Worker", "claude");
      await world.agent("Reviewer", "codex");
      const { project } = await world.project(repoDir);

      const created = (await world.call("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Add helper function",
            description: "Add helper",
            assignee: worker.id,
          },
        ],
      })) as { tasks: BoardTaskDetail[] };
      const task = expectPresent(created.tasks[0]);
      assert.isDefined(task);

      // Create a real local task worktree change on disk for the task
      const wtDir = join(dir, "worktrees", "wt-review");
      mkdirSync(join(dir, "worktrees"), { recursive: true });
      git(
        repoDir,
        "worktree",
        "add",
        "-b",
        `yuki/task-${String(task.number)}`,
        wtDir,
        "main",
      );
      writeFileSync(
        join(wtDir, "src", "index.ts"),
        "export function greet(name: string): string {\n  return `Hello ${name}`;\n}\nexport function raw(x: any) {\n  return x;\n}\n",
      );
      writeFileSync(
        join(wtDir, "src", "other.ts"),
        "export function swallow() {\n  try { return 1; } catch {}\n}\n",
      );
      const directoryId = task.directoryIds?.[0] ?? project.id;
      world.host.product.tasks.board.setWorktree(
        task.id,
        directoryId,
        wtDir,
        `yuki/task-${String(task.number)}`,
      );

      const execConvId = task.executionConversationId;
      const beforeTimeline =
        execConvId !== undefined && execConvId !== ""
          ? world.timeline(execConvId).length
          : 0;

      await expect(
        world.call("codeReview", "run", {
          taskId: task.id,
          committed: "origin/main:aaaaaaa:bbbbbbb:ccccccc",
        }),
      ).rejects.toMatchObject({ problem: { code: "stale_comparison" } });

      // A focused review must not satisfy a whole-workspace request.
      await world.call("codeReview", "run", {
        taskId: task.id,
        path: "src/other.ts",
      });
      expect(reviewerPrompts[0]).not.toContain("src/index.ts");

      // Trigger via declarative action (`yuki.code-review:run`)
      const actionResult = (await world.call("plugins", "invokeAction", {
        actionId: CODE_REVIEW_ACTION_ID,
        context: { taskId: task.id },
      })) as PluginActionResult;
      expect(actionResult.ok).toBe(true);
      expect(actionResult.kind).toBe("diff_annotations");
      const report = actionResult.data as CodeReviewReport;
      expect(report.cached).toBe(false);
      expect(report.reviewerLabel).toBe("Reviewer");
      expect(report.standardsUsed).toEqual(
        expect.arrayContaining([
          "AGENTS.md",
          "docs/code-standards.md",
          "LESSONS.md",
        ]),
      );
      expect(reviewerPrompts).toHaveLength(2);
      expect(reviewerPrompts[1]).toContain("src/index.ts");
      expect(reviewerPrompts[1]).toContain("Forbid explicit `any`");
      expect(reviewerPrompts[1]).toContain('"guide"');
      expect(report.complete).toBe(true);
      expect(report.guide).toEqual([
        { filePath: "src/other.ts", note: "Follow the error path first." },
        { filePath: "src/index.ts", note: "Then check the new public API." },
      ]);
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]?.filePath).toBe("src/index.ts");
      expect(report.findings[0]?.lineStart).toBe(4);

      // Worker conversation timeline must remain completely unpolluted
      const afterTimeline =
        execConvId !== undefined && execConvId !== ""
          ? world.timeline(execConvId).length
          : 0;
      expect(afterTimeline).toBe(beforeTimeline);

      // Second invocation hits SQLite cache without invoking reviewer model again
      const cachedRes = (await world.call("codeReview", "run", {
        taskId: task.id,
      })) as { report: CodeReviewReport };
      expect(cachedRes.report.cached).toBe(true);
      expect(cachedRes.report.guide).toEqual(report.guide);
      expect(reviewerPrompts).toHaveLength(2);

      // Finding status update persists in SQLite
      const findingId = expectPresent(report.findings[0]).id;
      await world.call("codeReview", "setFindingStatus", {
        findingId,
        status: "dismissed",
      });
      const fetched = (await world.call("codeReview", "get", {
        taskId: task.id,
      })) as { report: CodeReviewReport | null };
      expect(fetched.report?.findings[0]?.status).toBe("dismissed");

      // Single-file review merges into the same (taskId, directoryId, baseRef, headSha)
      // report without wiping findings from other files
      const singleFileRes = (await world.call("codeReview", "run", {
        taskId: task.id,
        path: "src/other.ts",
      })) as { report: CodeReviewReport };
      expect(singleFileRes.report.cached).toBe(false);
      expect(singleFileRes.report.guide).toEqual(report.guide);
      expect(
        singleFileRes.report.findings.some(
          (f) => f.filePath === "src/index.ts" && f.status === "dismissed",
        ),
      ).toBe(true);
      expect(
        singleFileRes.report.findings.some(
          (f) => f.filePath === "src/other.ts" && f.status === "open",
        ),
      ).toBe(true);

      const refreshed = await world.call<{ report: CodeReviewReport }>(
        "codeReview",
        "run",
        { taskId: task.id },
      );
      expect(refreshed.report.cached).toBe(true);
      expect(refreshed.report.summary).toBe(report.summary);
      expect(refreshed.report.findings).toContainEqual(
        expect.objectContaining({ id: findingId, status: "dismissed" }),
      );

      const { taskId, directoryId: reportDirId, baseRef, headSha } = report;
      const getReview = async (
        query: Record<string, string>,
      ): Promise<unknown> =>
        world.call("codeReview", "get", { taskId, ...query });
      // A partial key asks for the latest report in this directory. A complete
      // key must never return a different revision, even if it is the latest.
      expect(
        await getReview({ directoryId: reportDirId, baseRef: "missing" }),
      ).toMatchObject({
        report: { headSha, baseRef },
      });
      expect(await getReview({ directoryId: "elsewhere" })).toEqual({
        report: null,
      });
      expect(
        await getReview({
          directoryId: reportDirId,
          baseRef,
          headSha: "missing",
        }),
      ).toEqual({
        report: null,
      });
      expect(
        await getReview({ directoryId: reportDirId, baseRef, headSha }),
      ).toMatchObject({
        report: { headSha, baseRef },
      });

      const taskArgs = { taskId: task.id };
      // Replace one added line without changing either the paths or the counts.
      const file = join(wtDir, "src", "index.ts");
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace("x: any", "x: unknown"),
      );
      const changed = await world.call<{ report: CodeReviewReport }>(
        "codeReview",
        "run",
        taskArgs,
      );
      expect(changed.report.cached).toBe(false);
      expect(changed.report.headSha).not.toBe(report.headSha);
      expect(reviewerPrompts.at(-1)).toContain("x: unknown");

      // A model prompt cut short by the diff budget cannot cover the workspace.
      writeFileSync(file, `// ${"x".repeat(1000)}\n`.repeat(40));
      await world.call("codeReview", "run", taskArgs);
      expect(reviewerPrompts.at(-1)).toContain("(truncated)");
      expect(await world.call("codeReview", "run", taskArgs)).toMatchObject({
        report: { cached: false },
      });
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("decouples task Priority (pinned + downstreamBlockCount) from Next Action across tasks and inbox", async () => {
    const dir = tempDir("yuki-priority-");
    const repoDir = tempDir("yuki-priority-repo-");
    initRepoWithStandards(repoDir);

    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const world = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    try {
      const worker = await world.agent("Worker", "claude");
      const { project } = await world.project(repoDir);

      const created = (await world.call("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Refactor auth middleware token parser",
            assignee: worker.id,
          },
          {
            title: "Refactor auth middleware token parser v2",
            assignee: worker.id,
            after: [0],
          },
        ],
      })) as { tasks: BoardTaskDetail[] };
      const upstream = expectPresent(created.tasks[0]);
      const downstream = expectPresent(created.tasks[1]);

      // Agent moves upstream to in_review (opening an inbox row), then user pins its priority
      world.host.product.tasks.board.update(
        upstream.id,
        { status: "in_review" },
        { kind: "agent", agentId: worker.id },
      );
      const updated = (await world.call("tasks", "update", {
        taskId: upstream.id,
        pinned: true,
      })) as { task: BoardTaskDetail };
      expect(updated.task.pinned).toBe(true);
      expect(updated.task.nextAction).toBe("review");
      // Downstream waits on upstream; once upstream is in_review without requireDone, let's also add a requireDone edge to verify downstreamBlockCount
      await world.call("tasks", "addDependency", {
        taskId: downstream.id,
        dependsOn: upstream.id,
        requireDone: true,
      });

      const listRes = (await world.call("tasks", "list", {})) as {
        tasks: BoardTaskView[];
      };
      const upstreamView = listRes.tasks.find((t) => t.id === upstream.id);
      assert.isDefined(upstreamView);
      expect(upstreamView.pinned).toBe(true);
      expect(upstreamView.downstreamBlockCount).toBe(1);
      expect(upstreamView.nextAction).toBe("review");

      // Inbox projects pinned, downstreamBlockCount, and nextAction onto task items
      await world.follow("inbox");
      await until(() => {
        const items = (world.client.state().targets.inbox?.sections.items ??
          []) as InboxItemView[];
        const row = items.find((i) => i.taskId === upstream.id);
        return row?.pinned === true && row?.downstreamBlockCount === 1;
      }, "inbox row reflects pinned priority and downstreamBlockCount");
      const inboxItems = (world.client.state().targets.inbox?.sections.items ??
        []) as InboxItemView[];
      const reviewInboxRow = inboxItems.find((i) => i.taskId === upstream.id);
      assert.isDefined(reviewInboxRow);
      expect(reviewInboxRow.pinned).toBe(true);
      expect(reviewInboxRow.downstreamBlockCount).toBe(1);
      expect(reviewInboxRow.nextAction).toBe("review");

      // Verify deriveTaskNextAction covers key states cleanly
      expect(
        deriveTaskNextAction({ status: "in_progress", hasQuestion: true }),
      ).toBe("answer_question");
      expect(
        deriveTaskNextAction({ status: "in_progress", runStatus: "failed" }),
      ).toBe("fix_failure");
      expect(deriveTaskNextAction({ status: "blocked" })).toBe("unblock");
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
