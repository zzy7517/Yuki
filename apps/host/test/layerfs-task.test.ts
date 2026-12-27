import { expectPresent } from "../../../test/expect-present";
import type { InteractionView, TaskResults } from "@yuki/client-contracts";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { toolsOf } from "./tools";
import {
  World,
  registryOf,
  runtimeOf,
  section,
  until,
  WAITING as waiting,
} from "./world";

it("offers only installation chats to new clients", async () => {
  const world = await World.start({ runtimes: registryOf() });
  try {
    expect(world.ops()).toContain("layerfs.installChat");
    expect(world.ops()).not.toContain("layerfs.installTask");
    await expect(world.call("layerfs", "installTask", {})).rejects.toThrow(
      "unknown op: layerfs.installTask",
    );
  } finally {
    await world.stop();
  }
});

it("continues a historical installation task in its dedicated directory", async () => {
  const turns: string[] = [];
  const directories: (string | undefined)[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    const tools = await toolsOf(turn);
    const toolNames = await tools?.names();
    if (toolNames?.includes("finish_task") !== true) {
      return waiting(turn);
    }
    turns.push(turn.input);
    directories.push(turn.options.cwd);
    const reply =
      turns.length === 1
        ? await tools?.call("ask_user", { question: "Which directory?" })
        : await tools?.call("finish_task", {
            summary: "Stopped before installation",
          });
    turn.say(reply?.text ?? "");
  });
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const agent = await world.agent("Ada");
    const path = join(world.dataDir, "business");
    mkdirSync(path);
    const { project } = await world.project(path);
    const machine = expectPresent(project.machineId);
    await world.follow("inbox");
    const { tasks } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        status: "backlog",
        tasks: [
          {
            title: "Install LayerFS",
            description: "Check before installation",
            assignee: agent.id,
          },
        ],
      },
    );
    const id = expectPresent(tasks[0]).id;
    // The legacy marker is persisted on disk. No current create operation accepts it.
    world.host.store.run(
      "UPDATE task SET layerfs_machine_id=? WHERE id=?",
      machine,
      id,
    );
    await world.call("tasks", "update", { taskId: id, status: "todo" });
    const question = () =>
      section<InteractionView[]>(world.client, "inbox", "list")?.find(
        (q) => q.status === "pending",
      );
    await until(() => !!question(), "the Worker to ask in its task");

    expect(world.host.product.tasks.board.detail(id)).toMatchObject({
      projectId: project.id,
      assigneeAgentId: agent.id,
      status: "blocked",
      workspaceMode: "local",
      originConversationId: null,
    });
    expect(
      world.host.store.value(
        "SELECT machine_id FROM task_run WHERE task_id=?",
        id,
      ),
    ).toBe(machine);
    expect(
      world.host.store.value(
        "SELECT COUNT(*) FROM task_run WHERE task_id=?",
        id,
      ),
    ).toBe(1);
    expect(turns[0]).toContain("Check before installation");
    expect(turns[0]).not.toContain(path);
    expect(readdirSync(path)).toEqual([]);
    expect(
      await world.call("taskWorkspace", "status", { taskId: id }),
    ).toMatchObject({
      isGit: false,
      path: join(world.dataDir, "layerfs-tasks", id),
    });
    expect(
      world.host.store.value(
        "SELECT COUNT(*) FROM conversation WHERE task_id IS NULL",
      ),
    ).toBe(0);
    await world.call("inbox", "answer", {
      id: question()?.id,
      response: { kind: "freeform", text: "stop here" },
    });
    await until(
      () => world.host.product.tasks.board.detail(id)?.status === "in_review",
      "the Worker to receive the answer",
    );
    expect(turns[1]).toContain("stop here");
    const workspace = join(world.dataDir, "layerfs-tasks", id);
    expect(directories).toEqual([workspace, workspace]);
  } finally {
    await world.stop();
  }
});
