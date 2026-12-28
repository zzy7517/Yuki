import { isRecord, parseJson } from "@yuki/json";
import { sqlText } from "@yuki/host-core/store";
import type {
  AgentResults,
  BoardTaskDetail,
  ProjectResults,
  TaskResults,
  WorkspaceSections,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import { registryOf, runtimeOf, section, until, World } from "./world";

const dirs: string[] = [];

function tempDir(prefix = "yuki-layer-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-b", "main", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["-C", dir, "add", "README.md"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "TaskRunner LayerFS Capacity slot reclamation",
  () => {
    it("automatically skips a Busy finished slot, unmounts the next idle finished slot, retries worktree creation cleanly, and updates live UI slot counts", async () => {
      const repo = join(tempDir("yuki-layer-test-repo-"), "app");
      initRepo(repo);

      const dataDir = tempDir("yuki-layer-test-host-");
      const bin = join(dataDir, "layerfs");
      copyFileSync(
        join(
          import.meta.dirname,
          "../../../packages/reposcan/test/fixtures/layerfs.cjs",
        ),
        bin,
      );
      chmodSync(bin, 0o700);
      vi.stubEnv("YUKI_LAYERFS_BIN", bin);

      const workerRuntime = runtimeOf("claude", (turn) => {
        turn.say("Done.");
      });
      const world = await World.start({
        dataDir,
        runtimes: registryOf(workerRuntime),
        timer: false,
      });

      try {
        world.client.wire.subscribe("workspaces");
        const primaryId = expectPresent(
          world.host.store.readValue(
            sqlText,
            "SELECT id FROM machine WHERE kind = 'primary'",
          ),
        );

        // Keep automatic finished-task removal off so finished tasks remain mounted and hit 2/2.
        await world.call("workspaces", "setSettings", {
          finished: false,
          merged: null,
          idle: null,
        });
        expect(
          await world.call("layerfs", "setLimit", {
            machineId: primaryId,
            maxWorkspaces: 2,
          }),
        ).toMatchObject({ ok: true, maxWorkspaces: 2 });

        const { project } = await world.call<ProjectResults["create"]>(
          "projects",
          "create",
          { path: repo, name: "app" },
        );
        const { agent } = await world.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Worker", runtime: "claude" },
        );

        const taskOf = (id: string): BoardTaskDetail | undefined =>
          section<BoardTaskDetail>(world.client, `tasks.${id}`, "task");

        const runAndFinish = async (
          title: string,
        ): Promise<{ id: string; number: number; path: string }> => {
          const created = await world.call<TaskResults["create"]>(
            "tasks",
            "create",
            {
              projectId: project.id,
              status: "todo",
              tasks: [{ title, assignee: agent.id }],
            },
          );
          const task = expectPresent(created.tasks[0]);
          world.client.wire.subscribe(`tasks.${task.id}`);
          await until(
            () => taskOf(task.id)?.status === "in_review",
            `task ${title} finishes run`,
          );
          await world.call("tasks", "update", {
            taskId: task.id,
            status: "done",
          });
          await until(
            () => taskOf(task.id)?.status === "done",
            `task ${title} marked done`,
          );
          const detail = expectPresent(taskOf(task.id));
          const wtPath = expectPresent(detail.workspaces?.[0]?.path);
          return { id: task.id, number: task.number, path: wtPath };
        };

        const t1 = await runAndFinish("First finished busy task");
        const t2 = await runAndFinish("Second finished idle task");

        const worktreesDir = join(dataDir, "worktrees");
        const runtimeDir = join(worktreesDir, ".layerfs", "runtime");
        const rawRec1 = parseJson(
          readFileSync(
            join(worktreesDir, ".layerfs", `task-${t1.number}.json`),
            "utf8",
          ),
        );
        if (!isRecord(rawRec1) || typeof rawRec1.id !== "string") {
          throw new Error("Expected LayerFS record for task 1");
        }
        const rec1Id = rawRec1.id;

        // Make the oldest finished mount (t1) return Busy without touching any runtime process.
        writeFileSync(join(runtimeDir, `busy-${rec1Id}`), "");

        // Confirm UI slot state already reflects 2/2 after creating t1 and t2.
        await until(() => {
          const report = section<WorkspaceSections["report"]>(
            world.client,
            "workspaces",
            "report",
          );
          return report?.layerfsMachines?.[0]?.mountedCount === 2;
        }, "UI layerfs slot count reaches 2/2");

        // Starting task #3 hits Capacity (2/2), skips Busy t1, unmounts idle t2, and succeeds
        // directly on `task-3` (no orphan duplicate `task-3-<hash>`).
        const created3 = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            status: "todo",
            tasks: [{ title: "Third task after capacity", assignee: agent.id }],
          },
        );
        const t3 = expectPresent(created3.tasks[0]);
        world.client.wire.subscribe(`tasks.${t3.id}`);
        await until(
          () => taskOf(t3.id)?.status === "in_review",
          "task #3 recovers from Capacity and completes",
        );

        const detail3 = expectPresent(taskOf(t3.id));
        expect(detail3.workspaces?.[0]?.path).toBe(
          join(worktreesDir, `task-${t3.number}`),
        );
        // t1 stayed untouched because it was Busy; t2 was safely unmounted (snapshot kept).
        expect(existsSync(t1.path)).toBe(true);
        expect(existsSync(t2.path)).toBe(false);
        expect(
          existsSync(join(worktreesDir, ".layerfs", `task-${t2.number}.json`)),
        ).toBe(true);

        // UI slot count stays synchronized at 2/2 (t1 + t3).
        await until(() => {
          const report = section<WorkspaceSections["report"]>(
            world.client,
            "workspaces",
            "report",
          );
          const first = report?.layerfsMachines?.[0];
          return (
            first !== undefined &&
            first.mountedCount === 2 &&
            first.maxWorkspaces === 2
          );
        }, "UI layerfs slot count reflects live 2/2 after reclaim + retry");
      } finally {
        await world.stop();
      }
    }, 30_000);
  },
);
