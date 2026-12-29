import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import { BloodTasksClient } from "../src/tasks/blood-tasks-client";
import { BloodWorkspaceClient } from "../src/workspaces/blood-workspace-client";
import { bloodServerBin, waitPidGone } from "./blood-cp1-harness";
import { initTempGitRepo } from "./fixtures/blood-n5-workspace-fixture";
import { toolsOf } from "./tools";
import { World, registryOf, runtimeOf, until } from "./world";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const bloodBinTest = it.skipIf(
  process.platform === "win32" ||
    (process.env.YUKI_REQUIRE_BLOOD_BIN !== "1" && !existsSync(bloodServerBin)),
);

bloodBinTest(
  "startHost routes dependency checks, swarm copies, cleanup and slot reclamation through its own children",
  async () => {
    vi.stubEnv("YUKI_TEST_SERVER_BIN", bloodServerBin);
    vi.stubEnv("YUKI_TASKS_BACKEND", "auto");
    vi.stubEnv("YUKI_WORKSPACE_BACKEND", "auto");
    const taskStart = vi.spyOn(BloodTasksClient.prototype, "start");
    const wsStart = vi.spyOn(BloodWorkspaceClient.prototype, "start");
    const gate = vi.spyOn(BloodTasksClient.prototype, "gate");
    const identity = vi.spyOn(
      BloodTasksClient.prototype,
      "swarmReadDirIdentity",
    );
    const lock = vi.spyOn(BloodTasksClient.prototype, "lockTryAcquire");
    const reclaim = vi.spyOn(
      BloodWorkspaceClient.prototype,
      "reclaimLayerStep",
    );
    const runtime = runtimeOf("claude", async (turn) => {
      if (
        turn.input.includes("START_COPY") &&
        turn.options.appendSystemPrompt?.includes("You are @author") !== true
      ) {
        const tools = expectPresent(await toolsOf(turn));
        await tools.call("swarm_add", {
          name: "author",
          brief: "Edit files",
          workspace: "share",
        });
      }
      turn.say("Finished");
    });
    const world = await World.start({
      runtimes: registryOf(runtime),
      timer: false,
    });
    const pids: number[] = [];
    try {
      const repo = join(world.dataDir, "repo");
      initTempGitRepo(repo);
      const { project } = await world.project(repo);
      const agent = await world.agent("Coordinator");
      const upstream = await world.createTask({
        projectId: project.id,
        tasks: [{ title: "Upstream", assignee: agent.id }],
      });
      const board = world.host.product.tasks.board;
      await until(
        () => board.detail(upstream.id)?.status === "in_review",
        "first checkout",
      );
      const downstream = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [
          {
            title: "START_COPY",
            assignee: agent.id,
            dependsOn: [{ task: upstream.id }],
          },
        ],
      });
      await world.call("tasks", "enableSwarm", { taskId: downstream.id });
      await world.call("tasks", "update", {
        taskId: downstream.id,
        status: "todo",
      });
      await until(
        () => board.detail(downstream.id)?.runs[0]?.status === "completed",
        "swarm copy",
      );
      expect(await gate.mock.results[0]?.value).toMatchObject({
        gateState: 0,
        uniqueCount: 1,
      });
      expect(await identity.mock.results[0]?.value).toHaveProperty("key");
      await world.call("workspaces", "unmountFinished", {});
      expect(await reclaim.mock.results[0]?.value).toMatchObject({
        candidate: null,
      });
      const key = `task:${upstream.id}:${project.primaryDirectoryId}`;
      await world.call("workspaces", "remove", { keys: [key] });
      expect(await lock.mock.results[0]?.value).toMatchObject({
        acquired: true,
      });
      const tasks = taskStart.mock.contexts[0];
      const workspace = wsStart.mock.contexts[0];
      if (
        !(tasks instanceof BloodTasksClient) ||
        !(workspace instanceof BloodWorkspaceClient)
      ) {
        throw new Error("Expected both Host policy services");
      }
      expect(gate.mock.contexts[0]).toBe(tasks);
      expect(identity.mock.contexts[0]).toBe(tasks);
      expect(lock.mock.contexts[0]).toBe(tasks);
      expect(reclaim.mock.contexts[0]).toBe(workspace);
      pids.push(expectPresent(tasks.pid), expectPresent(workspace.pid));
      expect(tasks.pid).not.toBe(workspace.pid);
    } finally {
      await world.stop();
    }
    for (const pid of pids) {
      expect(await waitPidGone(pid)).toBe(true);
    }
  },
  30_000,
);

bloodBinTest(
  "a new requireDone edge overrides an earlier tasks.gate response before launch",
  async () => {
    vi.stubEnv("YUKI_TEST_SERVER_BIN", bloodServerBin);
    vi.stubEnv("YUKI_TASKS_BACKEND", "blood");
    const taskStart = vi.spyOn(BloodTasksClient.prototype, "start");
    const turns: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      turns.push(turn.input);
      turn.say("Finished");
    });
    const world = await World.start({
      runtimes: registryOf(runtime),
      timer: false,
    });
    try {
      const { project } = await world.project();
      const agent = await world.agent("Worker");
      const upstream = await world.createTask({
        projectId: project.id,
        tasks: [{ title: "Upstream", assignee: agent.id }],
      });
      const board = world.host.product.tasks.board;
      await until(
        () => board.detail(upstream.id)?.status === "in_review",
        "ready for review",
      );
      const downstream = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [
          {
            title: "WAIT_ON_REVIEW",
            assignee: agent.id,
            dependsOn: [{ task: upstream.id }],
          },
        ],
      });
      const client = taskStart.mock.contexts[0];
      if (!(client instanceof BloodTasksClient)) {
        throw new Error("Expected a Host-owned tasks service");
      }
      const original = client.gate.bind(client);
      const gate = vi
        .spyOn(client, "gate")
        .mockImplementationOnce(async (edges) => {
          const reply = await original(edges);
          await world.call("tasks", "addDependency", {
            taskId: downstream.id,
            dependsOn: upstream.id,
            requireDone: true,
          });
          return reply;
        });
      await world.call("tasks", "update", {
        taskId: downstream.id,
        status: "todo",
      });
      await until(
        () =>
          gate.mock.calls.length === 1 &&
          board.detail(downstream.id)?.runs[1]?.queueReason === "waiting_deps",
        "stale permission rejected",
      );
      expect(turns.some((input) => input.includes("WAIT_ON_REVIEW"))).toBe(
        false,
      );
      await world.call("tasks", "update", {
        taskId: upstream.id,
        status: "done",
      });
      await until(
        () => board.detail(downstream.id)?.runs[1]?.status === "completed",
        "resumes after review",
      );
      expect(
        turns.filter((input) => input.includes("WAIT_ON_REVIEW")),
      ).toHaveLength(1);
    } finally {
      await world.stop();
    }
  },
  30_000,
);
