import { assert, describe, expect, it } from "vitest";
import {
  defaultBugReviewerForMachine,
  dispatchTiersForMachine,
  isDefaultBugReviewerByHost,
  isTaskDispatch,
  isTaskDispatchTiers,
  isTaskDispatchTiersByHost,
  type ConversationResults,
  type TaskResults,
  type TaskDispatchTiersConfig,
} from "@yuki/client-contracts";
import type { Agents } from "../src/agents";
import type { ProjectRecord } from "../src/projects";
import { reviewResolver, workerRuntime } from "../src/tasks/worker-runtime";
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
        simple: [{ agentId: "agent-1" }, candidate],
        complex: [{ runtime: "acp.custom", model: null, thinkingLevel: null }],
      }),
    ).toBe(true);
    expect(
      isTaskDispatchTiersByHost({
        "m-local": { simple: [{ agentId: "agent-1" }] },
        "m-dev": { ultra: [{ runtime: "codex" }] },
      }),
    ).toBe(true);
    expect(
      isDefaultBugReviewerByHost({
        "m-local": { agentId: "agent-1" },
        "m-dev": { tier: "ultra" },
        "m-box": null,
      }),
    ).toBe(true);
    expect(
      isTaskDispatch({
        ...dispatch,
        agentId: "agent-1",
        agentName: "Ada",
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
        { agentId: "" },
        { agentId: " a1 " },
        { agentId: "a1", runtime: "claude" },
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
    expect(isTaskDispatchTiersByHost({ "": {} })).toBe(false);
    expect(
      isDefaultBugReviewerByHost({
        "m-local": { agentId: "a1", tier: "simple" },
      }),
    ).toBe(false);
    expect(isTaskDispatch({ ...dispatch, agentId: "", agentName: "Ada" })).toBe(
      false,
    );
  });

  it("resolves per-host dispatch tiers and default bug reviewers with legacy fallback", () => {
    const legacyOnly = {
      dispatchTiers: { simple: [candidate] },
      dispatchTiersByHost: {},
      defaultBugReviewer: { agentId: "local-agent" } as const,
      defaultBugReviewerByHost: {},
    };
    const agentMachine = (id: string) =>
      id === "local-agent"
        ? "m-local"
        : id === "dev-agent"
          ? "m-dev"
          : undefined;
    expect(dispatchTiersForMachine(legacyOnly, "m-local")).toEqual({
      simple: [candidate],
    });
    expect(dispatchTiersForMachine(legacyOnly, "m-dev")).toEqual({
      simple: [candidate],
    });
    // Legacy agentId applies only on its own machine; other machines safely fall back to null.
    expect(
      defaultBugReviewerForMachine(legacyOnly, "m-local", agentMachine),
    ).toEqual({ agentId: "local-agent" });
    expect(
      defaultBugReviewerForMachine(legacyOnly, "m-dev", agentMachine),
    ).toBeNull();

    // Explicit per-host empty tiers ({}) and null reviewer override legacy values without touching other hosts.
    const overridden = {
      ...legacyOnly,
      dispatchTiersByHost: { "m-dev": { simple: [] } },
      defaultBugReviewer: { tier: "simple" } as const,
      defaultBugReviewerByHost: { "m-local": null },
    };
    expect(dispatchTiersForMachine(overridden, "m-dev")).toEqual({
      simple: [],
    });
    expect(dispatchTiersForMachine(overridden, "m-local")).toEqual({
      simple: [candidate],
    });
    expect(
      defaultBugReviewerForMachine(overridden, "m-local", agentMachine),
    ).toBeNull();
    // Legacy tier reviewer does not apply on m-dev because m-dev cleared simple.
    expect(
      defaultBugReviewerForMachine(overridden, "m-dev", agentMachine),
    ).toBeNull();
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

  it("isolates per-host dispatch tiers, preserves named agent identity, and safely filters deleted or cross-machine agents", async () => {
    const project: ProjectRecord = {
      id: "git",
      name: "Repo",
      kind: "project",
      mode: "git",
      machineId: null,
      ownerAgentId: null,
      archived: false,
      shareReports: false,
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
    const agentMap = new Map([
      [
        "ada-local",
        {
          id: "ada-local",
          name: "Ada",
          runtime: "claude" as const,
          model: "claude:sonnet",
          thinkingLevel: "high",
          machineId: "local",
          systemRole: null,
        },
      ],
      [
        "bob-remote",
        {
          id: "bob-remote",
          name: "Bob",
          runtime: "codex" as const,
          model: "codex:o3",
          thinkingLevel: "medium",
          machineId: "remote",
          systemRole: null,
        },
      ],
      [
        "captain-local",
        {
          id: "captain-local",
          name: "Captain",
          runtime: "claude" as const,
          model: "claude:opus",
          thinkingLevel: null,
          machineId: "local",
          systemRole: "captain",
        },
      ],
    ]);
    const tiersByMachine: Record<string, TaskDispatchTiersConfig> = {
      local: {
        simple: [
          { agentId: "deleted-agent" },
          { agentId: "captain-local" },
          { agentId: "bob-remote" },
          { agentId: "ada-local" },
        ],
      },
      remote: {
        complex: [{ agentId: "bob-remote" }],
      },
    };
    const resolveCalls: unknown[] = [];
    const resolve = workerRuntime(
      {
        has: () => false,
        resolve: async (input) => {
          resolveCalls.push(input);
          throw new Error("should not create runtime binding for named agent");
        },
      },
      {
        get: (id: string) => agentMap.get(id) as never,
        list: () => [...agentMap.values()] as never,
        require: (id: string) => {
          const found = agentMap.get(id);
          if (!found) {
            throw new Error(`missing agent ${id}`);
          }
          return found as never;
        },
      },
      { get: () => project },
      "local",
      {
        read: (machineId) =>
          machineId !== undefined && machineId !== ""
            ? (tiersByMachine[machineId] ?? {})
            : {},
        random: () => 0,
        hostRuntimes: async (machine) =>
          machine === "local"
            ? [
                {
                  id: "claude",
                  label: "Claude",
                  status: "available",
                  models: [],
                },
              ]
            : [
                {
                  id: "codex",
                  label: "Codex",
                  status: "available",
                  models: [],
                },
              ],
      },
    );

    // Local machine skips deleted, systemRole, and cross-machine agents, selecting Ada directly without bindings.resolve.
    const localPick = await resolve(
      { tier: "simple", machine: "local" },
      "git",
      "leader",
    );
    expect(localPick).toEqual({
      id: "ada-local",
      dispatch: {
        tier: "simple",
        agentId: "ada-local",
        agentName: "Ada",
        runtime: "claude",
        model: "claude:sonnet",
        thinkingLevel: "high",
      },
    });
    expect(resolveCalls).toHaveLength(0);

    // Remote machine uses its own complex tier and rejects local-only simple tier.
    const remotePick = await resolve(
      { tier: "complex", machine: "remote" },
      "git",
      "leader",
    );
    expect(remotePick).toEqual({
      id: "bob-remote",
      dispatch: {
        tier: "complex",
        agentId: "bob-remote",
        agentName: "Bob",
        runtime: "codex",
        model: "codex:o3",
        thinkingLevel: "medium",
      },
    });
    await expect(
      resolve({ tier: "simple", machine: "remote" }, "git", "leader"),
    ).rejects.toThrow(/Configured tiers: complex$/u);

    // Per-host reviewResolver resolves each host's default reviewer and prefers heterogeneous named agent in tiers.
    const reviewerByHost: Record<
      string,
      { agentId: string } | { tier: "simple" | "complex" } | null
    > = {
      local: { tier: "simple" },
      remote: { agentId: "bob-remote" },
    };
    const fakeAgents = {
      get: (id: string) => agentMap.get(id),
      list: () => [...agentMap.values()],
      require: (id: string) => {
        const found = agentMap.get(id);
        if (!found) {
          throw new Error(`missing agent ${id}`);
        }
        return found;
      },
    } as unknown as Agents;
    const resolveReview = reviewResolver(
      {
        has: () => false,
        resolve: async () => {
          throw new Error("should not create runtime binding");
        },
      },
      fakeAgents,
      "local",
      {
        read: (machineId) =>
          machineId !== undefined && machineId !== ""
            ? (tiersByMachine[machineId] ?? {})
            : {},
        random: () => 0,
        hostRuntimes: async (machine) =>
          machine === "local"
            ? [
                {
                  id: "claude",
                  label: "Claude",
                  status: "available",
                  models: [],
                },
              ]
            : [
                {
                  id: "codex",
                  label: "Codex",
                  status: "available",
                  models: [],
                },
              ],
      },
      (machineId) => reviewerByHost[machineId] ?? null,
    );
    const remoteReview = await resolveReview({ enabled: true }, "bob-remote");
    expect(remoteReview.agentId).toBe("bob-remote");
    expect(remoteReview.spec.assignee).toBe("bob-remote");
    const localReview = await resolveReview({ enabled: true }, "ada-local");
    expect(localReview.agentId).toBe("ada-local");
    expect(localReview.dispatch).toMatchObject({
      tier: "simple",
      agentId: "ada-local",
      agentName: "Ada",
    });
  });

  it("persists per-host dispatchTiersByHost and defaultBugReviewerByHost, validates machine ownership, and keeps legacy fallback", async () => {
    const world = await World.start({
      runtimes: registryOf(
        CLAUDE,
        runtimeOf("codex", () => {}),
      ),
      taskRuns: false,
    });
    try {
      const remoteId = "m-remote-test";
      const ada = await world.agent("Ada");
      const localId = ada.machineId;
      if (localId === null || localId === "") {
        throw new Error("expected primary machineId on local agent");
      }
      const bob = await world.agent("Bob", "codex");
      const temp = await world.agent("Temp");

      // 1. Legacy global settings still work and act as fallback for hosts without explicit overrides.
      await world.call("tasks", "setSettings", {
        dispatchTiers: { simple: [{ runtime: "claude" }] },
        defaultBugReviewer: { tier: "simple" },
      });

      // 2. Per-host write on localId stores named agent + runtime and isolates from remoteId.
      const savedLocal = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        {
          dispatchTiersByHost: {
            [localId]: {
              simple: [{ agentId: ada.id }, { agentId: temp.id }],
              complex: [
                { agentId: bob.id },
                { runtime: "claude", model: "tiny" },
              ],
            },
          },
          defaultBugReviewerByHost: {
            [localId]: { tier: "complex" },
          },
        },
      );
      expect(savedLocal.settings.dispatchTiersByHost?.[localId]).toEqual({
        simple: [{ agentId: ada.id }, { agentId: temp.id }],
        complex: [{ agentId: bob.id }, { runtime: "claude", model: "tiny" }],
      });
      expect(savedLocal.settings.defaultBugReviewerByHost?.[localId]).toEqual({
        tier: "complex",
      });

      // Deleting an agent already saved in a tier does not block editing other tiers or removing candidates.
      await world.call("agents", "delete", { agentId: temp.id });
      const afterDeleteEdit = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        {
          dispatchTiersByHost: {
            [localId]: {
              simple: [{ agentId: ada.id }, { agentId: temp.id }],
              normal: [{ runtime: "codex" }],
              complex: [
                { agentId: bob.id },
                { runtime: "claude", model: "tiny" },
              ],
            },
          },
        },
      );
      expect(
        afterDeleteEdit.settings.dispatchTiersByHost?.[localId]?.normal,
      ).toEqual([{ runtime: "codex" }]);
      // Cleaning up the deleted agent and keeping only Ada works too.
      await world.call("tasks", "setSettings", {
        dispatchTiersByHost: {
          [localId]: {
            simple: [{ agentId: ada.id }],
            complex: [
              { agentId: bob.id },
              { runtime: "claude", model: "tiny" },
            ],
          },
        },
      });

      // 3. Rejects assigning a local agent onto another host's dispatch tiers or default reviewer.
      await expect(
        world.call("tasks", "setSettings", {
          dispatchTiersByHost: {
            [remoteId]: { simple: [{ agentId: ada.id }] },
          },
        }),
      ).rejects.toThrow(/selected machine/u);
      await expect(
        world.call("tasks", "setSettings", {
          defaultBugReviewerByHost: {
            [remoteId]: { agentId: ada.id },
          },
        }),
      ).rejects.toThrow(/selected machine/u);

      // 4. Writing remoteId merges by machineId and does not clobber localId.
      const savedRemote = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        {
          dispatchTiersByHost: {
            [remoteId]: { complex: [{ runtime: "codex" }] },
          },
          defaultBugReviewerByHost: {
            [remoteId]: { tier: "complex" },
          },
        },
      );
      expect(
        savedRemote.settings.dispatchTiersByHost?.[localId]?.simple,
      ).toEqual([{ agentId: ada.id }]);
      expect(savedRemote.settings.dispatchTiersByHost?.[remoteId]).toEqual({
        complex: [{ runtime: "codex" }],
      });

      // 5. Clearing complex on localId resets ONLY localId's defaultBugReviewer to null, keeping remoteId's intact.
      const clearedLocal = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        {
          dispatchTiersByHost: {
            [localId]: { simple: [{ agentId: ada.id }], complex: [] },
          },
        },
      );
      expect(
        clearedLocal.settings.defaultBugReviewerByHost?.[localId],
      ).toBeNull();
      expect(
        clearedLocal.settings.defaultBugReviewerByHost?.[remoteId],
      ).toEqual({
        tier: "complex",
      });

      // 6. Dispatching a task with tier=simple on localId resolves named agent Ada (not a runtimeOnly binding).
      const { project } = await world.project();
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: bob.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const server = await world.host.product.tasks.serveConversationTools(
        bob.id,
        globalLeader.conversationId,
      );
      assert.isDefined(server);
      try {
        const tools = toolsAt(server.server);
        // 6a. Custom dispatchPrompt updates live tool schema & fresh MCP instructions, and clears back to defaults.
        const customPrompt =
          "Use simple for docs/tests, complex for cross-module refactors.";
        await expect(
          world.call("tasks", "setSettings", {
            dispatchPrompt: "a".repeat(2001),
          }),
        ).rejects.toThrow(/dispatchPrompt/u);
        const promptSaved = await world.call<TaskResults["setSettings"]>(
          "tasks",
          "setSettings",
          { dispatchPrompt: `  ${customPrompt}  ` },
        );
        expect(promptSaved.settings.dispatchPrompt).toBe(customPrompt);
        const updatedDraft = await draft(tools);
        expect(
          JSON.stringify(updatedDraft.inputSchema.properties.tier),
        ).toContain(customPrompt);
        expect(
          JSON.stringify(updatedDraft.inputSchema.properties.tier),
        ).not.toContain("small edits");
        const freshServer =
          await world.host.product.tasks.serveConversationTools(
            bob.id,
            globalLeader.conversationId,
          );
        assert.isDefined(freshServer);
        try {
          const freshInit = await toolsAt(freshServer.server).initialize();
          expect(freshInit.instructions).toContain(customPrompt);
        } finally {
          await freshServer.close();
        }
        // Clearing custom prompt restores the built-in tier descriptions immediately.
        const clearedPrompt = await world.call<TaskResults["setSettings"]>(
          "tasks",
          "setSettings",
          { dispatchPrompt: "   " },
        );
        expect(clearedPrompt.settings.dispatchPrompt).toBe("");
        expect(
          JSON.stringify((await draft(tools)).inputSchema.properties.tier),
        ).toContain("small edits");

        const reply = await tools.call("draft_task", {
          ...spec,
          project: project.id,
          tier: "simple",
        });
        expect(reply.refused).toBe(false);
        expect(reply.text).toContain("agent=Ada");
        const row = () =>
          world
            .timeline(globalLeader.conversationId)
            .find((item) => item.kind === "task_draft");
        await until(() => Boolean(row()), "named agent draft");
        expect(row()?.data.assignee).toBe(ada.id);
        expect(row()?.data.dispatch).toMatchObject({
          tier: "simple",
          agentId: ada.id,
          agentName: "Ada",
          runtime: "claude",
        });
      } finally {
        await server.close();
      }
    } finally {
      await world.stop();
    }
  });
});
