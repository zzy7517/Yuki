import { assert, describe, expect, it } from "vitest";
import {
  isTaskDispatchTiers,
  type ConversationResults,
  type TaskResults,
  type TaskDispatchTiersConfig,
} from "@yuki/client-contracts";
import type { ProjectRecord } from "../src/projects";
import { workerRuntime } from "../src/tasks/worker-runtime";
import { toolsAt, toolsOf } from "./tools";
import { CLAUDE, World, registryOf, runtimeOf, until } from "./world";

const candidate = {
  runtime: "claude",
  model: "tiny",
  thinkingLevel: "low",
} as const;
const config: TaskDispatchTiersConfig = {
  ultra: [{ runtime: "codex" }],
  normal: [],
  simple: [candidate],
};
const dispatch = { ...candidate, model: "claude:tiny", tier: "simple" };
const spec = {
  title: "Probe",
  goal: "Check",
  acceptance: "Verified",
  tier: "simple",
  status: "backlog",
};

const draft = async (client: ReturnType<typeof toolsAt>) => {
  const listed = await client.list();
  const tool = listed.tools.find((entry) => entry.name === "draft_task");
  assert.isDefined(tool);
  return tool;
};

describe("dispatch tiers", () => {
  it("checks every tier, candidate, runtime, model scope and thinking level", () => {
    expect(isTaskDispatchTiers(config)).toBe(true);
    expect(
      isTaskDispatchTiers({
        complex: [{ runtime: "acp.custom", model: null, thinkingLevel: null }],
      }),
    ).toBe(true);
    for (const bad of [
      null,
      [],
      { other: [] },
      { simple: null },
      { normal: candidate },
      ...[
        1,
        null,
        {},
        { runtime: "fake" },
        { ...candidate, model: "codex:m" },
        { ...candidate, model: "claude:" },
        { ...candidate, model: " " },
        { ...candidate, model: 123 },
        { ...candidate, thinkingLevel: "huge" },
        { ...candidate, machine: "local" },
      ].map((entry) => ({ simple: [candidate, entry] })),
    ]) {
      expect(isTaskDispatchTiers(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("filters by the chosen Git machine before drawing equal intervals and respects parent placement", async () => {
    const project: ProjectRecord = {
      id: "git",
      name: "Repo",
      kind: "project",
      mode: "git",
      machineId: null,
      ownerAgentId: null,
      archived: false,
      shareReports: false,
      adhdMode: false,
      rustAcceleration: "disabled",
      description: "",
      directories: [],
      primary: null,
      repos: [],
      checkouts: [],
      createdAt: 0,
      updatedAt: 0,
      machineConfigs: ["local", "remote"].map((machineId) => ({
        machineId,
        projectId: "git",
        defaultAgentId: null,
        rustAcceleration: "disabled",
        lastUsedAt: null,
        updatedAt: 0,
      })),
    };
    let current: TaskDispatchTiersConfig = {
      simple: [
        { runtime: "codex" },
        candidate,
        { runtime: "pi" },
        { runtime: "claude", model: "claude:large" },
      ],
      ultra: [{ runtime: "codex" }],
    };
    let draw = 0;
    const calls: unknown[] = [];
    const resolve = workerRuntime(
      {
        has: () => false,
        resolve: async (input) => {
          calls.push(input);
          throw new Error("binding reached");
        },
      },
      {
        get: () => undefined,
        list: () => [],
        require: () => {
          throw new Error("unexpected fallback");
        },
      },
      { get: () => project },
      "local",
      {
        read: () => current,
        random: () => draw,
        hostRuntimes: async (machine) => [
          {
            id: "claude",
            label: "Claude",
            status: machine === "remote" ? "available" : "missing",
            models: [],
          },
          {
            id: "codex",
            label: "Codex",
            status: "unauthenticated",
            models: [],
          },
          { id: "pi", label: "Pi", status: "error", models: [] },
        ],
      },
    );
    for (const value of [0, 0.499, 0.5, 0.999]) {
      draw = value;
      await expect(
        resolve({ tier: "simple", machine: "remote" }, "git", "leader"),
      ).rejects.toThrow("binding reached");
      expect(calls.at(-1)).toEqual({
        machineId: "remote",
        runtime: "claude",
        model: value < 0.5 ? "claude:tiny" : "claude:large",
        thinkingLevel: value < 0.5 ? "low" : null,
      });
    }
    await expect(
      resolve(
        { tier: "simple", machine: "remote" },
        "git",
        "worker",
        undefined,
        "local",
      ),
    ).rejects.toThrow(/simple.*local.*Available: none/u);
    await expect(
      resolve({ tier: "ultra", machine: "remote" }, "git", "leader"),
    ).rejects.toThrow(/ultra.*remote.*codex.*Available: claude/u);
    // Settings can change while the machine is answering discovery.
    const pending = resolve(
      { tier: "simple", machine: "remote" },
      "git",
      "leader",
    );
    current = { ultra: [{ runtime: "codex" }] };
    await expect(pending).rejects.toThrow(/Configured tiers: ultra$/u);
    expect(calls).toHaveLength(4);
    const updated = resolve(
      { tier: "ultra", machine: "remote" },
      "git",
      "leader",
    );
    current = { ultra: [candidate] };
    await expect(updated).rejects.toThrow("binding reached");
    expect(calls.at(-1)).toMatchObject({ model: "claude:tiny" });
  });

  it("refreshes a live Leader over SSE, validates stale calls, and freezes a draft through confirmation", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const id = globalLeader.conversationId;
      await world.follow(`conversations.${id}`);
      const serve = async () =>
        world.host.product.tasks.serveConversationTools(agent.id, id);
      const server = await serve();
      assert.isDefined(server);
      try {
        const tools = toolsAt(server.server);
        const call = async (args: Record<string, unknown>) =>
          tools.call("draft_task", { ...spec, project: project.id, ...args });
        const initial = await tools.initialize();
        expect(initial.instructions).not.toMatch(/\btier\b/u);
        expect(JSON.stringify(await draft(tools))).not.toMatch(/\btier\b/u);
        expect(await call({})).toMatchObject({
          refused: true,
          text: "Invalid or unconfigured tier. Configured tiers: none",
        });
        const stream = await fetch(server.server.url, {
          headers: { ...server.server.headers, accept: "text/event-stream" },
          signal: AbortSignal.timeout(10_000),
        });
        const reader = stream.body?.getReader();
        assert.isDefined(reader);
        const set = async (dispatchTiers: TaskDispatchTiersConfig) =>
          world.call<TaskResults["setSettings"]>("tasks", "setSettings", {
            dispatchTiers,
          });
        const first = {
          ...config,
          simple: [{ ...candidate, model: "original" }],
        };
        const saved = await set(first);
        expect(saved.settings.dispatchTiers).toEqual(first);
        let notification = "";
        while (!notification.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          assert.instanceOf(chunk.value, Uint8Array);
          notification += new TextDecoder().decode(chunk.value);
        }
        expect(notification).toContain("notifications/tools/list_changed");
        await reader.cancel();
        const refreshed = await draft(tools);
        const schema = refreshed.inputSchema.properties.tier;
        expect(refreshed.inputSchema.properties.bug_review).toMatchObject({
          properties: { tier: { enum: ["simple", "ultra"] } },
        });
        expect(schema).toMatchObject({ enum: ["simple", "ultra"] });
        expect(JSON.stringify(schema)).toMatch(
          /"description":".*simple.*ultra/u,
        );
        expect(JSON.stringify(schema)).not.toMatch(/normal|complex/u);
        const fresh = await serve();
        assert.isDefined(fresh);
        try {
          const newTools = toolsAt(fresh.server);
          const initialized = await newTools.initialize();
          expect(initialized.instructions).toMatch(/\btier\b/u);
          expect(await draft(newTools)).toEqual(refreshed);
        } finally {
          await fresh.close();
        }
        for (const key of ["runtime", "model", "thinkingLevel", "assignee"]) {
          const reply = await call({ [key]: "unknown" });
          expect(reply.refused).toBe(true);
          expect(reply.text).toContain("only one of tier");
        }
        for (const tier of ["normal", "bogus", null, 1]) {
          const reply = await call({ tier });
          expect(reply.refused).toBe(true);
          expect(reply.text).toMatch(/Configured tiers: simple, ultra$/u);
        }
        // Replacing a candidate within a visible tier leaves the schema unchanged.
        await set(config);
        expect(await draft(tools)).toEqual(refreshed);
        const reply = await call({});
        expect(reply.refused).toBe(false);
        expect(reply.text).toMatch(
          /tier=simple.*runtime=claude.*model=claude:tiny.*thinkingLevel=low/u,
        );
        const row = () =>
          world.timeline(id).find((item) => item.kind === "task_draft");
        await until(() => Boolean(row()), "the routed draft");
        expect(row()?.data.dispatch).toEqual(dispatch);
        const messageId = row()?.id;
        await set({ simple: [] });
        expect(JSON.stringify(await draft(tools))).not.toMatch(/\btier\b/u);
        expect(await call({})).toMatchObject({
          refused: true,
          text: "Invalid or unconfigured tier. Configured tiers: none",
        });
        const { task } = await world.call<TaskResults["confirmDraft"]>(
          "tasks",
          "confirmDraft",
          { conversationId: id, messageId },
        );
        expect(task.dispatch).toEqual(dispatch);
        expect(
          world.host.product.tasks.board.detail(task.id)?.dispatch,
        ).toEqual(dispatch);
        const details = await tools.call("get_task", { task: task.id });
        expect(details.text).toContain("tier=simple");
        expect(
          world.agents().find((one) => one.id === task.assigneeAgentId),
        ).toMatchObject({
          runtime: "claude",
          model: "claude:tiny",
          thinkingLevel: "low",
          runtimeOnly: true,
        });
      } finally {
        await server.close();
      }
    } finally {
      await world.stop();
    }
  });

  it("routes Worker child tools directly and advertises only nonempty tiers on both", async () => {
    const replies: { refused: boolean; text: string }[] = [];
    const opened: unknown[] = [];
    const base = runtimeOf("claude", async (turn) => {
      const tools = await toolsOf(turn);
      assert.isDefined(tools);
      if (!turn.input.includes("ROUTED-CHILD")) {
        replies.push(
          await tools.call("draft_task", spec),
          await tools.call("create_subtask", {
            ...spec,
            title: "Child",
            goal: "ROUTED-CHILD",
            status: "todo",
          }),
        );
      }
      await tools.call("finish_task", { summary: "Done." });
      turn.say("Done.");
    });
    const runtimes = registryOf({
      ...base,
      // Observe the initial request before OAR's scripted runtime refuses effort.
      session: async (installation, options, context) => {
        if (options.model === "tiny") {
          opened.push({ model: options.model, effort: options.effort });
        }
        return base.session(installation, options, context);
      },
    });
    let world = await World.start({ runtimes, taskRuns: true });
    try {
      await world.call("tasks", "setSettings", {
        dispatchTiers: config,
        createTasksDirectly: true,
      });
      await world.halt();
      world = await World.start({
        dataDir: world.dataDir,
        runtimes,
        taskRuns: true,
      });
      const { project } = await world.project();
      const agent = await world.agent("Ada");
      const {
        tasks: [parent],
      } = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Parent", assignee: agent.id }],
      });
      assert.isDefined(parent);
      const { board } = world.host.product.tasks;
      await until(
        () => board.detail(parent.id)?.runs[0]?.status === "completed",
        "parent dispatched",
      );
      expect(replies).toHaveLength(2);
      for (const reply of replies) {
        expect(reply.refused).toBe(false);
        expect(reply.text).toContain("tier=simple");
      }
      const children = board.list().filter((t) => t.parentId === parent.id);
      expect(children.map((t) => t.dispatch)).toEqual([dispatch, dispatch]);
      const child = children.find((task) => task.title === "Child");
      assert.isDefined(child);
      await until(
        () => board.detail(child.id)?.runs[0]?.status === "completed",
        "routed child completed",
      );
      expect(opened[0]).toEqual({ model: "tiny", effort: "low" });
      const server = await world.host.product.tasks.serveConversationTools(
        agent.id,
        parent.executionConversationId ?? null,
      );
      assert.isDefined(server);
      try {
        const list = async () => {
          const listed = await toolsAt(server.server).list();
          return listed.tools.filter((tool) =>
            ["draft_task", "create_subtask"].includes(tool.name),
          );
        };
        const tools = await list();
        expect(tools).toHaveLength(2);
        for (const tool of tools) {
          expect(tool.inputSchema.properties).toMatchObject({
            machine: { type: "string" },
            tier: { enum: ["simple", "ultra"] },
          });
        }
        await world.call("tasks", "setSettings", { dispatchTiers: {} });
        expect(JSON.stringify(await list())).not.toMatch(/\btier\b/u);
      } finally {
        await server.close();
      }
    } finally {
      await world.stop();
    }
  });
});
