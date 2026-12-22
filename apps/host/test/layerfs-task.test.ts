import type {
  AgentResults,
  InteractionView,
  ProjectResults,
  ConversationResults,
  LayerTaskResult,
} from "@yuki/client-contracts";
import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { connect } from "./client";
import { yard, usual } from "./sshyard";
import { toolsOf } from "./tools";
import { World, registryOf, runtimeOf, section, until, WAITING } from "./world";

const state = vi.hoisted(() => ({ status: "noPackage" }));
vi.mock("@yuki/reposcan", async (original) => ({
  ...(await original<typeof import("@yuki/reposcan")>()),
  manageLayer: async () => state.status,
}));

let world: World;
let closeLab: (() => Promise<void>) | undefined;
afterEach(async () => {
  state.status = "noPackage";
  if (closeLab) {
    await closeLab();
    closeLab = undefined;
  } else await world?.stop();
});
const request = (machineId: string, projectId?: string, agentId?: string) =>
  world.call<LayerTaskResult>("layerfs", "installTask", {
    machineId,
    projectId,
    agentId,
    title: "Install LayerFS",
    description: "Check before installation",
  });
const count = () => world.host.store.value<number>("SELECT COUNT(*) FROM task");

it.each(["settings", "project"])(
  "starts one independent Worker from %s and continues its question across concurrent entry points",
  async (entry) => {
    const turns: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      const tools = await toolsOf(turn);
      if (!(await tools?.names())?.includes("finish_task"))
        return WAITING(turn);
      turns.push(turn.input);
      expect(turn.options.cwd).toContain(join(world.dataDir, "layerfs-tasks"));
      const reply =
        turns.length === 1
          ? await tools?.call("ask_user", { question: "Which directory?" })
          : await tools?.call("finish_task", {
              summary: "Stopped before installation",
            });
      turn.say(reply?.text ?? "");
    });
    world = await World.start({ runtimes: registryOf(runtime) });
    const agent = await world.agent("Ada");
    await world.call("agents", "setDefault", { agentId: agent.id });
    const path = join(world.dataDir, "business");
    mkdirSync(path);
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path },
    );
    const machine = project.machineId!;
    if (entry === "settings") {
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      await world.send({
        conversationId: globalLeader.conversationId,
        text: "still working",
      });
    }
    await world.follow("inbox");
    const first = entry === "settings" ? undefined : project.id;
    const results = await Promise.all([
      request(machine, first),
      request(machine, first ? undefined : project.id),
    ]);
    const receipt = results.find((r) => r.kind === "task" && r.created);
    const duplicate = results.find((r) => r.kind === "task" && !r.created);
    expect(receipt).toBeDefined();
    if (receipt?.kind !== "task") return;
    const id = receipt.taskId;
    expect(duplicate).toEqual({ kind: "task", created: false, taskId: id });
    const question = () =>
      section<InteractionView[]>(world.client, "inbox", "list")?.find(
        (q) => q.status === "pending",
      );
    await until(() => !!question(), "the Worker to ask in its task");
    expect(await request(machine, first)).toEqual(duplicate);
    expect(count()).toBe(1);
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
    ).toBe(entry === "settings" ? 1 : 0);
    await world.call("inbox", "answer", {
      id: question()?.id,
      response: { kind: "freeform", text: "stop here" },
    });
    await until(
      () => world.host.product.tasks.board.detail(id)?.status === "in_review",
      "the Worker to receive the answer",
    );
    expect(turns[1]).toContain("stop here");
    expect(count()).toBe(1);
  },
);

it("rejects invalid targets, requires a usable local project and Worker, and rechecks package state", async () => {
  world = await World.start({
    runtimes: registryOf(runtimeOf("claude", WAITING)),
  });
  const machine =
    world.host.store.value<string>(
      "SELECT id FROM machine WHERE kind='primary'",
    ) ?? "";
  await expect(request("ssh")).rejects.toThrow();
  expect(await request(machine)).toEqual({ kind: "project", choices: [] });
  const { project } = await world.project();
  expect(await request(machine, project.id)).toMatchObject({
    kind: "worker",
    projectId: project.id,
  });
  const agent = await world.agent("Ada");
  await expect(request(machine, project.id, "unknown")).rejects.toThrow();
  state.status = "available";
  expect(await request(machine, project.id, agent.id)).toEqual({
    kind: "changed",
  });
  expect(count()).toBe(0);
});

it("filters unusable project directories, rejects offline machines and does not deduplicate by title", async () => {
  world = await World.start({
    runtimes: registryOf(runtimeOf("claude", WAITING)),
  });
  const agent = await world.agent("Worker");
  const add = async (name: string) => {
    const path = join(world.dataDir, name);
    mkdirSync(path);
    return (await world.project(path)).project;
  };
  const one = await add("one");
  const two = await add("two");
  const machine = one.machineId!;
  const gone = await add("gone");
  rmdirSync(gone.path);
  await expect(request(machine, gone.id)).rejects.toThrow(/inaccessible/);
  expect(await request(machine)).toMatchObject({
    kind: "project",
    choices: expect.arrayContaining([
      { id: one.id, name: "one" },
      { id: two.id, name: "two" },
    ]),
  });
  const choices = await request(machine);
  expect(choices.kind === "project" && choices.choices.length).toBe(2);
  world.host.store.run(
    "UPDATE machine SET status='offline' WHERE id=?",
    machine,
  );
  await expect(request(machine, one.id)).rejects.toThrow(/offline/);
  world.host.store.run(
    "UPDATE machine SET status='online' WHERE id=?",
    machine,
  );
  await world.call("tasks", "create", {
    projectId: one.id,
    status: "backlog",
    tasks: [{ title: "Install LayerFS", assignee: agent.id }],
  });
  const first = await request(machine, two.id, agent.id);
  expect(first.kind).toBe("task");
  if (first.kind !== "task") return;
  expect(count()).toBe(2);
  await world.call("tasks", "update", {
    taskId: first.taskId,
    title: "renamed",
  });
  expect(await request(machine, one.id)).toEqual({ ...first, created: false });
  await world.call("tasks", "update", {
    taskId: first.taskId,
    status: "cancelled",
  });
  expect(await request(machine, one.id, agent.id)).toMatchObject({
    kind: "task",
    created: true,
  });
  expect(count()).toBe(3);
});

it("leaves the SSH global Leader and its chat alone and rejects remote targets, projects and Workers", async () => {
  const lab = await yard({ runs: true }, usual);
  world = lab.world;
  closeLab = lab.close;
  const { host } = await lab.lab();
  await lab.connect(host.id);
  await lab.standing(host.id, "connected");
  const remote = host.machineId;
  const far = (
    await world.call<AgentResults["create"]>("agents", "create", {
      name: "Far",
      runtime: "scripted",
      machineId: remote,
    })
  ).agent;
  await world.call("agents", "setDefault", { agentId: far.id });
  const { globalLeader } = await world.call<
    ConversationResults["ensureGlobalLeader"]
  >("conversations", "ensureGlobalLeader", { agentId: far.id });
  const away = await lab.addProject(remote, "~/repo");
  const local = await world.agent("Here");
  const { project } = await world.project();
  const here = project.machineId!;
  await expect(request(remote)).rejects.toThrow();
  await expect(request(here, away.project.id)).rejects.toThrow();
  await expect(request(here, project.id, far.id)).rejects.toThrow();
  expect(await request(here, project.id)).toMatchObject({ kind: "worker" });
  expect(count()).toBe(0);
  const result = await request(here, project.id, local.id);
  expect(result.kind).toBe("task");
  if (result.kind !== "task") return;
  await until(
    () =>
      world.host.store.value(
        "SELECT machine_id FROM task_run WHERE task_id=?",
        result.taskId,
      ) === here,
    "local run",
  );
  expect(
    world.host.store.value(
      "SELECT count(*) FROM message WHERE conversation_id=?",
      globalLeader.conversationId,
    ),
  ).toBe(0);
  expect(count()).toBe(1);
}, 30000);

it("does not enqueue a Worker that refuses host tools", async () => {
  const runtime = runtimeOf("claude", WAITING);
  world = await World.start({
    runtimes: registryOf({
      ...runtime,
      refusedSessionOptions: {
        ...runtime.refusedSessionOptions,
        mcpServers: "unsupported",
      },
    }),
  });
  const { project } = await world.project();
  const agent = await world.agent("NoTools");
  expect(await request(project.machineId!, project.id, agent.id)).toMatchObject(
    {
      kind: "worker",
    },
  );
  expect(count()).toBe(0);
});

it("reopens the same task when the creating socket closes after commit but before its receipt", async () => {
  world = await World.start({
    runtimes: registryOf(runtimeOf("claude", WAITING)),
  });
  const agent = await world.agent("Default");
  await world.call("agents", "setDefault", { agentId: agent.id });
  const { project } = await world.project();
  const clicking = connect(world.host.url.replace("http:", "ws:") + "/ws");
  let saved: string | undefined;
  const off = world.host.product.tasks.board.onChange(({ kind, taskId }) => {
    if (kind === "created") {
      saved = taskId;
      clicking.close();
    }
  });
  try {
    await clicking.greeted;
    await expect(
      clicking.wire.call("layerfs", "installTask", {
        machineId: project.machineId!,
        title: "Install LayerFS",
        description: "Ask before changing anything",
      }),
    ).rejects.toMatchObject({ code: "disconnected" });
    expect(saved).toBeDefined();
    expect(await request(project.machineId!, project.id)).toEqual({
      kind: "task",
      created: false,
      taskId: saved,
    });
    expect(count()).toBe(1);
    expect(world.host.store.value("SELECT COUNT(*) FROM task_run")).toBe(1);
  } finally {
    off();
    clicking.close();
  }
});
