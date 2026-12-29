/*
 * End-to-end host integration tests for Setsuna Swarm Mode:
 * Exercises the real `startHost` -> `registerProduct` -> `assembleProduct` -> `Wire` -> `Engine`
 * -> `yuki` MCP server stack with isolated temp directories and scripted runtimes (never `~/.yuki`).
 */
import type { Runtime, UserQuestionAnswer } from "@botiverse/oar";
import { type ScriptedTurn, scriptedRuntime } from "@botiverse/oar/testing";
import {
  systemNoticeOf,
  type ChannelView,
  type ConversationResults,
  type GlobalLeaderView,
  type SendResult,
  type SwarmGetResult,
  type SwarmResults,
  type SwarmSnapshotView,
  type SwarmSummaryView,
  type TaskResults,
} from "@yuki/client-contracts";
import { isList, isRecord } from "@yuki/json";
import { afterEach, describe, expect, it } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import {
  SWARM_COORDINATOR_SKILL,
  SWARM_TOOLS_INSTRUCTIONS,
} from "../src/swarms";
import { SHIP, hostQuestions } from "./fixtures/user-question";
import { type Tools, toolsAt, toolsOf } from "./tools";
import { refused, registryOf, runtimeOf, section, until, World } from "./world";

const ALL_SWARM_TOOL_NAMES = [
  "swarm_add",
  "swarm_post",
  "swarm_read",
  "swarm_wait",
  "swarm_status",
  "swarm_title",
  "swarm_plan",
  "swarm_channel",
  "swarm_kill",
  "swarm_model",
] as const;

const SETTLE_STEP_MS = 5000;
const COOLDOWN_STEP_MS = 150_000;
const DAY_MS = 86_400_000;

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object, got: ${text}`);
  }
  return parsed;
}

function expectSnapshot(result: SwarmGetResult): SwarmSnapshotView {
  if ("unchanged" in result) {
    throw new Error("Expected full SwarmSnapshotView, got unchanged");
  }
  if (result.swarm === null) {
    throw new Error("Expected non-null SwarmSnapshotView");
  }
  return result;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`Expected string for ${label}`);
  }
  return value;
}

async function expectToolRefused(
  tools: Tools,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  const result = await tools.call(name, args);
  expect(result.refused).toBe(true);
}

function expectSwarmNotAllowedSync(fn: () => unknown): void {
  let caught: unknown = undefined;
  try {
    fn();
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toMatchObject({ problem: { code: "swarm_not_allowed" } });
}

async function mcpInfoOf(turn: ScriptedTurn): Promise<{
  readonly names: string[];
  readonly instructions: string;
}> {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined || !("url" in server)) {
    return { names: [], instructions: "" };
  }
  const client = toolsAt(server);
  const init = await client.initialize();
  const names = await client.names();
  return { names, instructions: init.instructions ?? "" };
}

function runtimeWithAsks(
  onTurn: (
    turn: ScriptedTurn,
    ask: (body: unknown) => Promise<UserQuestionAnswer>,
  ) => Promise<void> | void,
): Runtime {
  const asksBySession = new Map<
    string,
    (body: unknown) => Promise<UserQuestionAnswer>
  >();
  const inner = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: async (turn) => {
      const ask = asksBySession.values().next().value;
      if (ask === undefined) {
        throw new Error("Missing hostQuestions ask bridge");
      }
      await onTurn(turn, ask);
    },
  });
  const { userQuestions: _uq, ...refusedOptions } =
    inner.refusedSessionOptions ?? {};
  return {
    ...inner,
    refusedSessionOptions: refusedOptions,
    session: async (installation, sessionOptions, context) => {
      const base = await inner.session(installation, sessionOptions, context);
      const wrapped = hostQuestions(base);
      asksBySession.set(base.id, wrapped.ask);
      return wrapped.session;
    },
  };
}

describe("Swarm host end-to-end integration", () => {
  const worlds: World[] = [];

  const track = (world: World): World => {
    worlds.push(world);
    return world;
  };

  afterEach(async () => {
    while (worlds.length > 0) {
      const world = worlds.pop();
      if (world !== undefined) {
        await world.stop();
      }
    }
  });

  it("advertises /swarm only on eligible chats, refuses ineligible sends, injects coordinator skill and active note, and mounts swarm MCP tools only where allowed", async () => {
    const observed: {
      input: string;
      names: string[];
      instructions: string;
    }[] = [];

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const info = await mcpInfoOf(turn);
        observed.push({
          input: turn.input,
          names: info.names,
          instructions: info.instructions,
        });
        const tools = await toolsOf(turn);
        if (
          tools !== undefined &&
          turn.input.includes("says:\n/swarm INIT_SWARM_GOAL") &&
          info.names.includes("swarm_add")
        ) {
          const added = await tools.call("swarm_add", {
            name: "worker",
            brief: "Handle backend work",
            title: "Auth Migration",
          });
          expect(added.refused).toBe(false);
          turn.say("Swarm started.");
          return;
        }
        turn.say("Acknowledged.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        timer: false,
      }),
    );

    // Verify all 5 swarms.* Wire operations are advertised in hello.ops.
    for (const opName of [
      "swarms.list",
      "swarms.get",
      "swarms.post",
      "swarms.kill",
      "swarms.end",
    ]) {
      expect(world.ops()).toContain(opName);
    }

    const {
      agent,
      project,
      conversation: projectChat,
    } = await world.chat("Ada");
    const { conversation: freeChat } = await world.freeChat("Ben");
    const { conversation: archivedChat } = await world.freeChat("Cara");
    await world.call("conversations", "update", {
      conversationId: archivedChat.id,
      archived: true,
    });

    const leaderAgent = await world.agent("Leader");
    const { globalLeader } = await world.call<{
      globalLeader: GlobalLeaderView;
    }>("conversations", "ensureGlobalLeader", { agentId: leaderAgent.id });

    const workerAgent = await world.agent("TaskWorker");
    const task = await world.createTask({
      projectId: project.project.id,
      tasks: [{ title: "Existing task", assignee: workerAgent.id }],
    });
    const taskConvId = expectPresent(
      task.executionConversationId,
      "task execution conversation id",
    );
    await until(
      () =>
        world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
        "completed",
      "task initial run to complete",
    );

    const { conversation: taskWorkspaceChat } = await world.call<
      ConversationResults["create"]
    >("conversations", "create", {
      workspaceTask: { taskId: task.id },
      agentIds: [agent.id],
    });

    const commandNames = async (conversationId: string): Promise<string[]> => {
      const res = await world.call<ConversationResults["commands"]>(
        "conversations",
        "commands",
        { conversationId },
      );
      return res.commands.map((entry) => entry.name);
    };

    // Eligible chats advertise `swarm` first; ineligible chats omit it completely.
    const projectCommands = await commandNames(projectChat.id);
    const freeCommands = await commandNames(freeChat.id);
    expect(projectCommands[0]).toBe("swarm");
    expect(freeCommands[0]).toBe("swarm");
    expect(await commandNames(globalLeader.conversationId)).not.toContain(
      "swarm",
    );
    expect(await commandNames(taskConvId)).not.toContain("swarm");
    expect(await commandNames(taskWorkspaceChat.id)).not.toContain("swarm");
    expect(await commandNames(archivedChat.id)).not.toContain("swarm");

    // Ineligible chats refuse `/swarm` with `swarm_not_allowed` BEFORE writing any row.
    const beforeLeaderCount = world.host.product.engine.timeline.after(
      globalLeader.conversationId,
      0,
    ).length;
    await refused(
      world.send({
        conversationId: globalLeader.conversationId,
        text: "/swarm illegal on leader",
      }),
      "swarm_not_allowed",
    );
    expect(
      world.host.product.engine.timeline.after(globalLeader.conversationId, 0),
    ).toHaveLength(beforeLeaderCount);

    await refused(
      world.send({
        conversationId: taskConvId,
        text: "/swarm illegal on task",
      }),
      "swarm_not_allowed",
    );
    await refused(
      world.send({
        conversationId: taskWorkspaceChat.id,
        text: "/swarm illegal on task workspace",
      }),
      "swarm_not_allowed",
    );
    await refused(
      world.send({
        conversationId: archivedChat.id,
        text: "/swarm illegal on archived",
      }),
      "swarm_not_allowed",
    );

    // Global Leader session must NOT expose swarm_* MCP tools or SWARM_TOOLS_INSTRUCTIONS.
    world.client.wire.subscribe(`conversations.${globalLeader.conversationId}`);
    const leaderSent = await world.send({
      conversationId: globalLeader.conversationId,
      text: "Check status",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(leaderSent.replies[0]).id,
      "done",
    );
    const leaderTurn = expectPresent(observed.at(-1));
    expect(leaderTurn.names).not.toContain("swarm_add");
    expect(leaderTurn.instructions).not.toContain(SWARM_TOOLS_INSTRUCTIONS);

    // Eligible project chat accepts `/swarm <goal>`, stamps data.swarmInvocation, injects skill,
    // never forwards verbatim `/swarm`, and mounts all 10 swarm_* tools + instructions.
    const firstSend = await world.send({
      conversationId: projectChat.id,
      text: "/swarm INIT_SWARM_GOAL",
    });
    expect(firstSend.message.data.swarmInvocation).toBe(true);
    await world.settled(
      projectChat.id,
      expectPresent(firstSend.replies[0]).id,
      "done",
    );

    const coordTurn = expectPresent(
      observed.find((entry) => entry.input.includes("INIT_SWARM_GOAL")),
      "coordinator /swarm turn",
    );
    expect(coordTurn.input).toContain(SWARM_COORDINATOR_SKILL);
    expect(coordTurn.input).not.toBe("/swarm INIT_SWARM_GOAL");
    for (const toolName of ALL_SWARM_TOOL_NAMES) {
      expect(coordTurn.names).toContain(toolName);
    }
    expect(coordTurn.instructions).toContain(SWARM_TOOLS_INSTRUCTIONS);

    // Wait for worker intro turn to finish as well so lanes are idle.
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "all turns to settle",
    );

    // A follow-up `/swarm` in an already-active swarm injects the active swarm note too.
    const secondSend = await world.send({
      conversationId: projectChat.id,
      text: "/swarm SECOND_SWARM_CHECK",
    });
    await world.settled(
      projectChat.id,
      expectPresent(secondSend.replies[0]).id,
      "done",
    );
    const followUpTurn = expectPresent(
      observed.find((entry) => entry.input.includes("SECOND_SWARM_CHECK")),
      "follow-up /swarm turn",
    );
    expect(followUpTurn.input).toContain(SWARM_COORDINATOR_SKILL);
    expect(followUpTurn.input).toContain('[Active swarm: "Auth Migration"');
  });

  it("creates non-task worker chats with swarm_delivery, suppresses sharedReports on workers, and enforces level-2 helper kill permissions", async () => {
    let now = Date.UTC(2026, 11, 20, 10, 0, 0);
    const workerInputs: Record<string, string[]> = {
      api: [],
      docs: [],
      helper: [],
    };
    const workerInstructions: Record<string, string> = {};
    const killResults: {
      sibling?: { text: string; refused: boolean } | undefined;
      adder?: { text: string; refused: boolean } | undefined;
    } = {};

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const names = (await tools?.names()) ?? [];
        const sysPrompt = turn.options.appendSystemPrompt ?? "";

        if (names.includes("finish_task")) {
          await tools?.call("finish_task", {
            summary: "UNRELATED_TASK_REPORT_SECRET",
          });
          turn.say("Task finished.");
          return;
        }

        if (turn.input.includes("START_HELPER_SWARM") && tools !== undefined) {
          const addApi = await tools.call("swarm_add", {
            name: "api",
            brief: "API_BRIEF: spawn helper and wait",
            title: "Helper Permissions",
          });
          expect(addApi.refused).toBe(false);
          const addDocs = await tools.call("swarm_add", {
            name: "docs",
            brief: "DOCS_BRIEF: wait for kill test",
          });
          expect(addDocs.refused).toBe(false);
          turn.say("Added api and docs.");
          return;
        }

        if (sysPrompt.includes("You are @api in swarm")) {
          workerInstructions.api = sysPrompt;
          workerInputs.api?.push(turn.input);
          if (turn.input.includes("API_BRIEF") && tools !== undefined) {
            const addedHelper = await tools.call("swarm_add", {
              name: "helper",
              brief: "HELPER_BRIEF: audit endpoints",
            });
            expect(addedHelper.refused).toBe(false);
            const posted = await tools.call("swarm_post", {
              text: "@docs helper is running, try killing it",
            });
            expect(posted.refused).toBe(false);
            turn.say("Spawned helper.");
            return;
          }
          if (
            turn.input.includes("now api kill helper") &&
            tools !== undefined
          ) {
            killResults.adder = await tools.call("swarm_kill", {
              name: "helper",
            });
            turn.say("Killed helper.");
            return;
          }
          turn.say("API idle.");
          return;
        }

        if (sysPrompt.includes("You are @docs in swarm")) {
          workerInstructions.docs = sysPrompt;
          workerInputs.docs?.push(turn.input);
          if (
            turn.input.includes("helper is running, try killing it") &&
            tools !== undefined
          ) {
            killResults.sibling = await tools.call("swarm_kill", {
              name: "helper",
            });
            const handoff = await tools.call("swarm_post", {
              text: "@api now api kill helper",
            });
            expect(handoff.refused).toBe(false);
            turn.say("Tried sibling kill and handed off to api.");
            return;
          }
          turn.say("Docs ready.");
          return;
        }

        if (sysPrompt.includes("You are @helper in swarm")) {
          workerInstructions.helper = sysPrompt;
          workerInputs.helper?.push(turn.input);
          turn.say("Helper ready.");
          return;
        }

        turn.say("Done.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );

    const { project, conversation: coordChat } = await world.chat("Ada");
    const taskAgent = await world.agent("Reporter");

    // Enable project shared reports and complete a task so a shared report exists on the project.
    world.host.store.run(
      "INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES (?, ?, ?)",
      `reports.since.${project.project.id}`,
      JSON.stringify(0),
      now,
    );
    const task = await world.createTask({
      projectId: project.project.id,
      tasks: [{ title: "Background report", assignee: taskAgent.id }],
    });
    await until(
      () =>
        world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
        "completed",
      "background task to finish",
    );
    const taskCountBeforeSwarm = world.host.product.tasks.board.list({
      usage: false,
    }).length;

    const sent = await world.send({
      conversationId: coordChat.id,
      text: "/swarm START_HELPER_SWARM",
    });
    await world.settled(
      coordChat.id,
      expectPresent(sent.replies[0]).id,
      "done",
    );
    await until(
      () =>
        (workerInputs.api?.length ?? 0) >= 1 &&
        (workerInputs.docs?.length ?? 0) >= 1 &&
        (workerInputs.helper?.length ?? 0) >= 1 &&
        world.host.product.engine.timeline.active().length === 0,
      "initial worker and helper intro turns to finish",
    );

    // Zero new task cards created; workers are independent non-task conversations.
    expect(world.host.product.tasks.board.list({ usage: false })).toHaveLength(
      taskCountBeforeSwarm,
    );

    const snapshot1 = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordChat.id,
      }),
    );
    const apiMember = expectPresent(
      snapshot1.members.find((m) => m.name === "api"),
      "api member",
    );
    const helperMember = expectPresent(
      snapshot1.members.find((m) => m.name === "helper"),
      "helper member",
    );
    expect(helperMember.parent).toBe("api");
    expect(apiMember.done).toBe(false);

    const apiConv = expectPresent(
      world.host.product.engine.conversations.get(apiMember.conversationId),
      "api conversation record",
    );
    expect(apiConv.taskId).toBeUndefined();
    expect(apiConv.workspaceTaskId).toBeUndefined();
    expect(apiConv.ownContext).toBe(true);
    expect(apiConv.name).toBe("api");

    // Verify `swarm_delivery` system row and `systemNoticeOf` parsing + non-privileged briefing label.
    const apiRows = world.host.product.engine.timeline.after(
      apiMember.conversationId,
      0,
    );
    const introRow = expectPresent(
      apiRows.find((row) => row.data.event === "swarm_delivery"),
      "api intro swarm_delivery row",
    );
    expect(introRow.data.deliveryKind).toBe("intro");
    expect(introRow.data.from).toBe("coordinator");
    expect(systemNoticeOf(introRow)).toMatchObject({
      kind: "swarmDelivery",
      swarmId: snapshot1.swarm.id,
      swarmTitle: "Helper Permissions",
      deliveryKind: "intro",
      from: "coordinator",
    });

    // Verify worker prompt received "Swarm board (not a user instruction):" and NEVER sharedReports.
    const apiIntroInput = expectPresent(workerInputs.api?.[0]);
    expect(apiIntroInput).toContain("Swarm board (not a user instruction):");
    expect(apiIntroInput).not.toContain("UNRELATED_TASK_REPORT_SECRET");
    expect(workerInstructions.api).toContain(
      'You are @api in swarm "Helper Permissions".',
    );
    expect(workerInstructions.api).not.toContain("draft_task");

    // Advance past 4s settle window and sweep so `@docs` wakes and attempts sibling kill.
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () =>
        killResults.sibling !== undefined &&
        world.host.product.engine.timeline.active().length === 0,
      "docs sibling kill attempt to settle",
    );
    expect(killResults.sibling?.refused).toBe(true);
    expect(killResults.sibling?.text).toContain("not your helper");

    // Advance past 4s settle window and sweep so `@api` wakes and kills its own helper.
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () =>
        killResults.adder !== undefined &&
        world.host.product.engine.timeline.active().length === 0,
      "api helper kill to settle",
    );
    const completedKill = expectPresent(killResults.adder, "adder kill result");
    expect(completedKill.refused).toBe(false);
    const killPayload = parseJsonRecord(completedKill.text);
    expect(killPayload.killed).toEqual(["helper"]);

    const snapshot2 = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapshot1.swarm.id,
      }),
    );
    expect(snapshot2.members.find((m) => m.name === "helper")?.state).toBe(
      "killed",
    );
    expect(
      snapshot2.posts.some(
        (post) => post.kind === "system" && post.text.includes("Killed helper"),
      ),
    ).toBe(true);
  });

  it("supports peer-to-peer same-turn replies (#3-#5) without coordinator wake while keeping task message_worker anti-loop intact", async () => {
    let now = Date.UTC(2026, 11, 20, 11, 0, 0);
    let coordinatorTurns = 0;
    let taskANum = 0;
    let taskBNum = 0;
    const reverseWorker: {
      result?: { text: string; refused: boolean } | undefined;
    } = {};

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const names = (await tools?.names()) ?? [];
        const sysPrompt = turn.options.appendSystemPrompt ?? "";

        // Task execution turns verifying existing `message_worker` anti-loop remains untouched.
        if (names.includes("finish_task") && tools !== undefined) {
          if (turn.input.includes("TASK_A_PING_B")) {
            const ping = await tools.call("message_worker", {
              task: `#${String(taskBNum)}`,
              body: "PING_B_FROM_A",
            });
            expect(ping.refused).toBe(false);
            await tools.call("finish_task", { summary: "Task A pinged B." });
            turn.say("Task A done.");
            return;
          }
          if (turn.input.includes("TASK_B_INIT")) {
            turn.say("Task B ready.");
            return;
          }
          if (turn.input.includes("PING_B_FROM_A")) {
            reverseWorker.result = await tools.call("message_worker", {
              task: `#${String(taskANum)}`,
              body: "Reverse ping back to A",
            });
            await tools.call("finish_task", {
              summary: "Task B checked reverse guardrail.",
            });
            turn.say("Task B checked guardrail.");
            return;
          }
          turn.say("Task done.");
          return;
        }

        // Swarm coordinator turn.
        if (turn.input.includes("START_P2P_SWARM") && tools !== undefined) {
          coordinatorTurns += 1;
          const addApi = await tools.call("swarm_add", {
            name: "api",
            brief: "P2P_API_START",
            title: "Peer Exchange",
          });
          expect(addApi.refused).toBe(false);
          const addWeb = await tools.call("swarm_add", {
            name: "web",
            brief: "P2P_WEB_START",
          });
          expect(addWeb.refused).toBe(false);
          turn.say("Added api and web.");
          return;
        }

        if (
          !sysPrompt.includes("You are @api") &&
          !sysPrompt.includes("You are @web")
        ) {
          coordinatorTurns += 1;
          turn.say("Coordinator turn.");
          return;
        }

        // @api turns: #3 -> @web, then same-turn reply #5 -> @web #4.
        if (
          sysPrompt.includes("You are @api in swarm") &&
          tools !== undefined
        ) {
          if (turn.input.includes("P2P_API_START")) {
            const p3 = await tools.call("swarm_post", {
              text: "@web POST /login returns { token }",
            });
            expect(p3.refused).toBe(false);
            turn.say("Posted #3.");
            return;
          }
          if (turn.input.includes("does it also return expiresAt?")) {
            const p5 = await tools.call("swarm_post", {
              text: "@web #4 yes, ISO string",
            });
            expect(p5.refused).toBe(false);
            turn.say("Replied #5.");
            return;
          }
          turn.say("API ack.");
          return;
        }

        // @web turns: same-turn reply #4 -> @api #3.
        if (
          sysPrompt.includes("You are @web in swarm") &&
          tools !== undefined
        ) {
          if (turn.input.includes("POST /login returns { token }")) {
            const p4 = await tools.call("swarm_post", {
              text: "@api #3 does it also return expiresAt?",
            });
            expect(p4.refused).toBe(false);
            turn.say("Replied #4.");
            return;
          }
          turn.say("Web ready.");
          return;
        }

        turn.say("Done.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );

    const { project, conversation: coordChat } = await world.chat("Ada");
    const sent = await world.send({
      conversationId: coordChat.id,
      text: "/swarm START_P2P_SWARM",
    });
    await world.settled(
      coordChat.id,
      expectPresent(sent.replies[0]).id,
      "done",
    );
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "api and web intro turns to finish",
    );

    // Step 1: deliver #3 to @web -> @web replies #4 to @api in that same turn.
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(() => {
      const snap = expectSnapshot(
        world.host.product.swarms.snapshot({ conversationId: coordChat.id }),
      );
      return (
        snap.posts.some((p) => p.seq === 4 && p.agent === "web") &&
        world.host.product.engine.timeline.active().length === 0
      );
    }, "@web to post same-turn reply #4");

    // Step 2: deliver #4 to @api -> @api replies #5 to @web in that same turn.
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(() => {
      const snap = expectSnapshot(
        world.host.product.swarms.snapshot({ conversationId: coordChat.id }),
      );
      return (
        snap.posts.some((p) => p.seq === 5 && p.agent === "api") &&
        world.host.product.engine.timeline.active().length === 0
      );
    }, "@api to post same-turn reply #5");

    // Step 3: deliver #5 to @web and verify coordinator was NEVER woken to relay.
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "@web to settle after #5",
    );

    const finalSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordChat.id,
      }),
    );
    const post3 = expectPresent(finalSnap.posts.find((p) => p.seq === 3));
    const post4 = expectPresent(finalSnap.posts.find((p) => p.seq === 4));
    const post5 = expectPresent(finalSnap.posts.find((p) => p.seq === 5));
    expect(post3.agent).toBe("api");
    expect(post3.to).toEqual(["web"]);
    expect(post4.agent).toBe("web");
    expect(post4.to).toEqual(["api"]);
    expect(post4.refs).toEqual([3]);
    expect(post5.agent).toBe("api");
    expect(post5.to).toEqual(["web"]);
    expect(post5.refs).toEqual([4]);
    expect(coordinatorTurns).toBe(1);

    // Verify ordinary task `message_worker` reverse-sender anti-loop is still enforced untouched.
    const workerA = await world.agent("TaskA");
    const workerB = await world.agent("TaskB");
    const { tasks: createdB } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.project.id,
        tasks: [
          {
            title: "Task B",
            description: "TASK_B_INIT",
            assignee: workerB.id,
          },
        ],
      },
    );
    const taskB = expectPresent(createdB[0]);
    taskBNum = taskB.number;
    await until(
      () =>
        world.host.product.tasks.board.detail(taskB.id)?.runs[0]?.status ===
        "completed",
      "task B initial run",
    );

    const { tasks: createdA } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.project.id,
        tasks: [
          {
            title: "Task A",
            description: "TASK_A_PING_B",
            assignee: workerA.id,
          },
        ],
      },
    );
    const taskA = expectPresent(createdA[0]);
    taskANum = taskA.number;

    await until(
      () => reverseWorker.result !== undefined,
      "task B reverse message_worker attempt",
    );
    expect(reverseWorker.result?.refused).toBe(true);
    expect(reverseWorker.result?.text).toMatch(
      /Reverse message_worker to #\d+ is forbidden/u,
    );
  });

  it("exposes Wire RPCs (list, get+etag, post as you, kill, end), eager swarms target, and swarm_changed events", async () => {
    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        if (turn.input.includes("START_WIRE_SWARM") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "builder",
            brief: "Build module",
            title: "Wire Test Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Started wire swarm.");
          return;
        }
        turn.say("Done.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    await world.follow("swarms");

    const receivedEvents: {
      readonly name: string;
      readonly data: unknown;
    }[] = [];
    const offEvent = world.client.wire.onEvent("swarms", (ev) => {
      receivedEvents.push({ name: ev.name, data: ev.data });
    });

    try {
      expect(
        section<SwarmSummaryView[]>(world.client, "swarms", "list"),
      ).toEqual([]);
      const emptyList = await world.call<SwarmResults["list"]>(
        "swarms",
        "list",
      );
      expect(emptyList.swarms).toEqual([]);

      const { conversation: coordChat } = await world.chat("Ada");
      const sent = await world.send({
        conversationId: coordChat.id,
        text: "/swarm START_WIRE_SWARM",
      });
      await world.settled(
        coordChat.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      await until(
        () =>
          (section<SwarmSummaryView[]>(world.client, "swarms", "list")
            ?.length ?? 0) === 1 &&
          receivedEvents.some((entry) => entry.name === "swarm_changed") &&
          world.host.product.engine.timeline.active().length === 0,
        "eager swarms state push and swarm_changed event",
      );

      const pushedList = expectPresent(
        section<SwarmSummaryView[]>(world.client, "swarms", "list"),
      );
      const summary = expectPresent(pushedList[0]);
      expect(summary.title).toBe("Wire Test Swarm");
      expect(summary.coordinatorConversationId).toBe(coordChat.id);

      const changedEvent = expectPresent(
        receivedEvents.find((entry) => entry.name === "swarm_changed"),
      );
      expect(isRecord(changedEvent.data)).toBe(true);
      if (isRecord(changedEvent.data)) {
        expect(changedEvent.data.swarmId).toBe(summary.id);
        expect(isList(changedEvent.data.conversationIds)).toBe(true);
      }

      // `swarms.get` returns full snapshot and honors matching `etag`.
      const snap1 = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: coordChat.id,
        }),
      );
      expect(snap1.me).toBe("coordinator");
      expect(snap1.swarm.id).toBe(summary.id);

      const unchanged = await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: summary.id,
        etag: snap1.etag,
      });
      expect(unchanged).toEqual({ unchanged: true, etag: snap1.etag });

      // `swarms.post` ALWAYS posts as `"you"` and invalidates etag.
      const posted = await world.call<SwarmResults["post"]>("swarms", "post", {
        swarmId: summary.id,
        text: "@builder please add regression tests",
      });
      expect(posted.post.agent).toBe("you");
      expect(posted.post.to).toEqual(["builder"]);
      expect(posted.etag).not.toBe(snap1.etag);

      const snap2 = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: summary.id,
          etag: snap1.etag,
        }),
      );
      expect(snap2.posts.some((p) => p.agent === "you")).toBe(true);

      // `swarms.kill` kills worker as `"you"`.
      const killed = await world.call<SwarmResults["kill"]>("swarms", "kill", {
        swarmId: summary.id,
        name: "builder",
      });
      expect(killed.killed).toEqual(["builder"]);

      // `swarms.end` closes the swarm as `"you"` and updates `swarms.list`.
      const ended = await world.call<SwarmResults["end"]>("swarms", "end", {
        swarmId: summary.id,
        summary: "Wrapped up via panel",
      });
      expect(ended.done.summary).toBe("Wrapped up via panel");

      const listed = await world.call<SwarmResults["list"]>("swarms", "list");
      expect(listed.swarms[0]?.done?.summary).toBe("Wrapped up via panel");
    } finally {
      offEvent();
    }
  });

  it("clears open @you asks on both direct user chat reply and native runtime ask answer", async () => {
    const runtime = runtimeWithAsks(async (turn, ask) => {
      const tools = await toolsOf(turn);
      if (
        turn.input.includes("says:\n/swarm ASK_VIA_CHAT") &&
        tools !== undefined
      ) {
        const added = await tools.call("swarm_add", {
          name: "worker",
          brief: "Stand by",
          title: "Ask Clearing",
        });
        expect(added.refused).toBe(false);
        const posted = await tools.call("swarm_post", {
          text: "@you Which database should we use?",
        });
        expect(posted.refused).toBe(false);
        turn.say("Asked the user on the board.");
        return;
      }
      if (turn.input.includes("TRIGGER_NATIVE_ASK") && tools !== undefined) {
        const posted = await tools.call("swarm_post", {
          text: "@you Confirm shipping now?",
        });
        expect(posted.refused).toBe(false);
        const answer = await ask(SHIP);
        turn.say(`User answered: ${answer.kind}`);
        return;
      }
      turn.say("Got it.");
    });

    const world = track(
      await World.start({
        runtimes: registryOf(runtime),
        timer: false,
      }),
    );

    const { conversation: coordChat } = await world.chat("Ada");
    const first = await world.send({
      conversationId: coordChat.id,
      text: "/swarm ASK_VIA_CHAT",
    });
    await world.settled(
      coordChat.id,
      expectPresent(first.replies[0]).id,
      "done",
    );
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "initial ask turns to settle",
    );

    // Open @you ask appears once coordinator is idle.
    const beforeReply = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordChat.id,
      }),
    );
    expect(beforeReply.swarm.asks).toEqual([2]);

    // Case 1: Human replies directly in coordinator chat -> `onUserMessage` clears OpenAsks.
    const replySend = await world.send({
      conversationId: coordChat.id,
      text: "Use SQLite",
    });
    await world.settled(
      coordChat.id,
      expectPresent(replySend.replies[0]).id,
      "done",
    );
    const afterChatReply = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: beforeReply.swarm.id,
      }),
    );
    expect(afterChatReply.swarm.asks).toEqual([]);

    // Case 2: Coordinator posts `@you` and asks a native runtime question; answering it via
    // `conversations.answerAsk` fires `onAskAnswered` -> clears OpenAsks!
    const nativeSend = await world.send({
      conversationId: coordChat.id,
      text: "TRIGGER_NATIVE_ASK",
    });
    const nativeReplyId = expectPresent(nativeSend.replies[0]).id;
    await world.settled(coordChat.id, nativeReplyId, "waiting_for_input");

    await world.call("conversations", "answerAsk", {
      conversationId: coordChat.id,
      messageId: nativeReplyId,
      requestId: "q-1",
      answer: {
        kind: "answered",
        answers: { "Ship it?": { selected: ["Yes"] } },
      },
    });
    await world.settled(coordChat.id, nativeReplyId, "done");

    const afterNativeAnswer = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: beforeReply.swarm.id,
      }),
    );
    expect(afterNativeAnswer.swarm.asks).toEqual([]);
  });

  it("retires swarm on manual coordinator archive without reviving workers, while leaving automatic archive retention untouched", async () => {
    let now = Date.UTC(2026, 11, 20, 12, 0, 0);

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        if (turn.input.includes("START_RETIRE_A") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "api",
            brief: "Work on A",
            title: "Retire Target",
          });
          expect(added.refused).toBe(false);
          turn.say("Started A.");
          return;
        }
        if (turn.input.includes("START_ACTIVE_B") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "web",
            brief: "Work on B",
            title: "Active Swarm B",
          });
          expect(added.refused).toBe(false);
          turn.say("Started B.");
          return;
        }
        turn.say("Done.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );

    const { conversation: coordA } = await world.chat("Ada");
    const sentA = await world.send({
      conversationId: coordA.id,
      text: "/swarm START_RETIRE_A",
    });
    await world.settled(coordA.id, expectPresent(sentA.replies[0]).id, "done");
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "swarm A to settle",
    );

    const snapA1 = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordA.id,
      }),
    );
    const workerAId = expectString(
      snapA1.members.find((m) => m.name === "api")?.conversationId,
      "worker api conversationId",
    );

    // Manually archiving coordinator triggers Retire: kills & archives worker, marks done.
    await world.call("conversations", "update", {
      conversationId: coordA.id,
      archived: true,
    });
    expect(
      world.host.product.engine.conversations.get(coordA.id)?.archived,
    ).toBe(true);
    expect(
      world.host.product.engine.conversations.get(workerAId)?.archived,
    ).toBe(true);

    const snapA2 = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapA1.swarm.id,
      }),
    );
    expect(snapA2.swarm.done).not.toBeNull();
    expect(snapA2.members.find((m) => m.name === "api")?.state).toBe("killed");

    // Subsequent mention + cooldown + sweep must NEVER revive the retired worker.
    await world.call("swarms", "post", {
      swarmId: snapA1.swarm.id,
      text: "@api wake up after retire",
    });
    now += COOLDOWN_STEP_MS;
    await world.host.product.swarms.sweep();
    const snapA3 = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapA1.swarm.id,
      }),
    );
    expect(snapA3.members.find((m) => m.name === "api")?.conversationId).toBe(
      workerAId,
    );
    expect(snapA3.members.find((m) => m.name === "api")?.state).toBe("killed");

    // Verify automatic archive retention (`archive.ts`) purges old unrelated archives without
    // retiring an unrelated active swarm.
    const { conversation: coordB } = await world.freeChat("Ben");
    const sentB = await world.send({
      conversationId: coordB.id,
      text: "/swarm START_ACTIVE_B",
    });
    await world.settled(coordB.id, expectPresent(sentB.replies[0]).id, "done");
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "swarm B to settle",
    );

    const { conversation: unrelated } = await world.freeChat("Cara");
    await world.call("conversations", "update", {
      conversationId: unrelated.id,
      archived: true,
    });
    now += 8 * DAY_MS;
    await world.call("conversations", "setArchiveSettings", {
      deleteAfterDays: 7,
    });

    expect(
      world.host.product.engine.conversations.get(unrelated.id),
    ).toBeUndefined();
    const snapB = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordB.id,
      }),
    );
    expect(snapB.swarm.done).toBeNull();
    expect(snapB.members.find((m) => m.name === "web")?.state).not.toBe(
      "killed",
    );
  });

  it("recovers persisted swarm state, monotonic nextSeq, and pending undelivered mentions across host restart", async () => {
    let now = Date.UTC(2026, 11, 20, 14, 0, 0);
    const workerDeliveries: string[] = [];

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";
        if (turn.input.includes("START_RESTART_SWARM") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "api",
            brief: "INITIAL_RESTART_BRIEF",
            title: "Crash Recovery Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Created swarm.");
          return;
        }
        if (sysPrompt.includes("You are @api in swarm")) {
          workerDeliveries.push(turn.input);
          turn.say("API processed turn.");
          return;
        }
        turn.say("Done.");
      }),
    );

    let world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );
    const dataDir = world.dataDir;

    const { conversation: coordChat } = await world.chat("Ada");
    const sent = await world.send({
      conversationId: coordChat.id,
      text: "/swarm START_RESTART_SWARM",
    });
    await world.settled(
      coordChat.id,
      expectPresent(sent.replies[0]).id,
      "done",
    );
    await until(
      () =>
        workerDeliveries.length === 1 &&
        world.host.product.engine.timeline.active().length === 0,
      "initial worker intro turn",
    );

    const beforeRestart = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordChat.id,
      }),
    );
    const swarmId = beforeRestart.swarm.id;

    // Post #2 for `@api` BEFORE the 4s settle window elapses -> persisted to board.jsonl, undelivered.
    const post2 = await world.call<SwarmResults["post"]>("swarms", "post", {
      swarmId,
      text: "@api PENDING_MENTION_BEFORE_RESTART",
    });
    expect(post2.post.seq).toBe(2);
    expect(workerDeliveries).toHaveLength(1);

    // Halt the host cleanly (keeping dataDir intact) and start a brand-new host on the same dataDir.
    await world.halt();
    worlds.pop();
    world = track(
      await World.start({
        runtimes,
        dataDir,
        now: () => now,
        timer: false,
      }),
    );

    // Reloaded swarm state & board posts are immediately visible via Wire RPC.
    const listed = await world.call<SwarmResults["list"]>("swarms", "list");
    expect(listed.swarms).toHaveLength(1);
    expect(listed.swarms[0]?.id).toBe(swarmId);
    expect(listed.swarms[0]?.title).toBe("Crash Recovery Swarm");

    const afterRestart = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", { swarmId }),
    );
    expect(afterRestart.posts.map((p) => p.seq)).toEqual([1, 2]);

    // Next post gets monotonic `seq === 3`.
    const post3 = await world.call<SwarmResults["post"]>("swarms", "post", {
      swarmId,
      text: "@api FOLLOWUP_AFTER_RESTART",
    });
    expect(post3.post.seq).toBe(3);

    // First sweep observes idle member & arms `stoppedAt`; advancing past 4s settle delivers #2 & #3!
    await world.host.product.swarms.sweep();
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();

    await until(
      () =>
        workerDeliveries.length === 2 &&
        world.host.product.engine.timeline.active().length === 0,
      "recovered worker to receive pending mentions after restart",
    );
    const recoveredWake = expectPresent(workerDeliveries[1]);
    expect(recoveredWake).toContain("PENDING_MENTION_BEFORE_RESTART");
    expect(recoveredWake).toContain("FOLLOWUP_AFTER_RESTART");
  });

  it("blocks external-channel-bound conversations across commands, /swarm send, MCP tools, and SwarmService.add", async () => {
    const observed: {
      readonly names: string[];
      readonly instructions: string;
    }[] = [];

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const info = await mcpInfoOf(turn);
        observed.push(info);
        turn.say("Channel reply.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const { agent, conversation: channelChat } = await world.freeChat("Chan");
    const now = Date.now();
    world.host.store.run(
      `INSERT INTO channel (
         id, platform, name, conversation_id, agent_id, allowed_senders, enabled, token, app_key,
         mirror, status, dropped_count, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, 0, 'connected', 0, ?, ?)`,
      "chan-1",
      "telegram",
      "Support Bot",
      channelChat.id,
      agent.id,
      "[]",
      "test-token",
      now,
      now,
    );

    // 1. `conversations.commands` must omit `/swarm`.
    const commandsRes = await world.call<ConversationResults["commands"]>(
      "conversations",
      "commands",
      { conversationId: channelChat.id },
    );
    expect(commandsRes.commands.map((entry) => entry.name)).not.toContain(
      "swarm",
    );

    // 2. `/swarm` send must refuse `swarm_not_allowed` before writing any timeline row.
    await refused(
      world.send({
        conversationId: channelChat.id,
        text: "/swarm blocked on channel",
      }),
      "swarm_not_allowed",
    );
    expect(
      world.host.product.engine.timeline.after(channelChat.id, 0),
    ).toHaveLength(0);

    // 3. Normal turns on the channel-bound chat must NOT mount `swarm_*` MCP tools or instructions.
    const normalSent = await world.send({
      conversationId: channelChat.id,
      text: "Hello from channel chat",
    });
    await world.settled(
      channelChat.id,
      expectPresent(normalSent.replies[0]).id,
      "done",
    );
    const channelTurn = expectPresent(observed[0]);
    expect(channelTurn.names).not.toContain("swarm_add");
    expect(channelTurn.instructions).not.toContain(SWARM_TOOLS_INSTRUCTIONS);

    // 4. Direct `SwarmService.add` (`adapter.canSwarm`) must also refuse `swarm_not_allowed`.
    await expect(
      world.host.product.swarms.add(
        {
          kind: "conversation",
          conversationId: channelChat.id,
          agentId: agent.id,
        },
        { name: "worker", brief: "Must not start" },
      ),
    ).rejects.toMatchObject({ problem: { code: "swarm_not_allowed" } });
  });

  it("queues /swarm sent during a running turn with SWARM_COORDINATOR_SKILL instead of steering raw text, and ignores non-user /swarm rows", async () => {
    const turnInputs: string[] = [];
    let enteredFirstTurn = false;
    const { promise: firstTurnGate, resolve: releaseFirstTurn } =
      Promise.withResolvers<void>();

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        turnInputs.push(turn.input);
        if (turn.input.includes("FIRST_RUNNING_TURN")) {
          enteredFirstTurn = true;
          turn.say("Working on first turn...");
          await firstTurnGate;
          turn.say(" finished.");
          return;
        }
        turn.say("Handled.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const { agent, conversation } = await world.chat("Ada");

    // Start an ordinary turn and wait until it is actively executing.
    const first = await world.send({
      conversationId: conversation.id,
      text: "FIRST_RUNNING_TURN",
    });
    const firstReplyId = expectPresent(first.replies[0]).id;
    await until(() => enteredFirstTurn, "first turn to enter active execution");

    // Send `/swarm <goal>` with default mode (NOT mode: "queue") while Turn 1 is active:
    // it must NOT steer raw `/swarm` into Turn 1; it must queue its own coordinator turn.
    const second = await world.send({
      conversationId: conversation.id,
      text: "/swarm DURING_RUNNING_TURN",
    });
    expect(second.message.data.swarmInvocation).toBe(true);
    expect(second.replies).toHaveLength(1);
    const secondReplyId = expectPresent(second.replies[0]).id;
    expect(secondReplyId).not.toBe(firstReplyId);

    // Release Turn 1 and wait for both turns to complete.
    releaseFirstTurn();
    await world.settled(conversation.id, firstReplyId, "done");
    await world.settled(conversation.id, secondReplyId, "done");

    const swarmTurnInput = expectPresent(
      turnInputs.find((text) => text.includes("DURING_RUNNING_TURN")),
      "queued /swarm turn input",
    );
    expect(swarmTurnInput).toContain(SWARM_COORDINATOR_SKILL);

    // Non-user rows whose text starts with `/swarm` must NEVER inject coordinator skill.
    const delivered = world.host.product.engine.deliver(
      conversation.id,
      agent.id,
      {
        text: "/swarm NON_USER_SYSTEM_TEXT",
        data: { event: "agent_request_result" },
      },
    );
    const systemReplyId = expectPresent(delivered?.reply).id;
    await world.settled(conversation.id, systemReplyId, "done");

    const systemTurnInput = expectPresent(
      turnInputs.find((text) => text.includes("NON_USER_SYSTEM_TEXT")),
      "non-user delivered turn input",
    );
    expect(systemTurnInput).not.toContain(SWARM_COORDINATOR_SKILL);

    // Historical or retried user rows starting with `/swarm` that were NOT stamped
    // `data.swarmInvocation = true` by `sender.ts` must NEVER inject coordinator skill.
    const unstampedUser = world.host.product.engine.timeline.append({
      conversationId: conversation.id,
      kind: "message",
      author: "user",
      text: "/swarm UNSTAMPED_HISTORICAL_ROW",
      data: {},
    });
    const failedReply = world.host.product.engine.timeline.reply(
      conversation.id,
      agent.id,
      unstampedUser,
    );
    world.host.product.engine.timeline.transition(
      failedReply.id,
      ["queued", "working"],
      "failed",
    );
    const retried = await world.call<SendResult>("conversations", "retry", {
      conversationId: conversation.id,
      messageId: failedReply.id,
    });
    const retriedReply = expectPresent(
      retried.replies.find((reply) => reply.id !== failedReply.id),
      "retried replacement reply",
    );
    await world.settled(conversation.id, retriedReply.id, "done");

    const retriedTurnInput = expectPresent(
      turnInputs.find((text) => text.includes("UNSTAMPED_HISTORICAL_ROW")),
      "retried unstamped user /swarm turn input",
    );
    expect(retriedTurnInput).not.toContain(SWARM_COORDINATOR_SKILL);
  });

  it("refuses binding channels to active swarm chats and re-checks eligibility on already-mounted swarm_* MCP tools", async () => {
    const mounted = new Map<string, Tools>();
    const readyGates = new Map<string, () => void>();
    const holdGates = new Map<string, Promise<void>>();

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        for (const [marker, resolveReady] of readyGates.entries()) {
          if (turn.input.includes(marker) && tools !== undefined) {
            mounted.set(marker, tools);
            resolveReady();
            await holdGates.get(marker);
            turn.say("Released.");
            return;
          }
        }
        turn.say("Done.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const {
      agent: projAgent,
      project,
      conversation: projCoordChat,
    } = await world.chat("ProjCoord");
    const { agent: freeAgent, conversation: freeCoordChat } =
      await world.freeChat("FreeCoord");
    const { conversation: preSwarmFreeChat } =
      await world.freeChat("PreSwarmFree");
    const { conversation: unrelatedFreeChat } =
      await world.freeChat("UnrelatedFree");

    const mountAndHold = async (
      conversationId: string,
      marker: string,
    ): Promise<{
      readonly tools: Tools;
      readonly replyId: string;
      readonly release: () => void;
    }> => {
      const ready = Promise.withResolvers<void>();
      const hold = Promise.withResolvers<void>();
      readyGates.set(marker, ready.resolve);
      holdGates.set(marker, hold.promise);
      const sent = await world.send({ conversationId, text: marker });
      const replyId = expectPresent(sent.replies[0]).id;
      await ready.promise;
      readyGates.delete(marker);
      return {
        tools: expectPresent(
          mounted.get(marker),
          `mounted MCP tools ${marker}`,
        ),
        replyId,
        release: hold.resolve,
      };
    };

    const projSession = await mountAndHold(projCoordChat.id, "HOLD_PROJ_SWARM");
    const freeSession = await mountAndHold(freeCoordChat.id, "HOLD_FREE_SWARM");
    const preSession = await mountAndHold(
      preSwarmFreeChat.id,
      "HOLD_PRE_SWARM",
    );

    try {
      // Start active swarms using the mounted MCP tools.
      const addedProj = await projSession.tools.call("swarm_add", {
        name: "api",
        brief: "Work on project backend",
        title: "Project Swarm",
      });
      expect(addedProj.refused).toBe(false);

      const addedFree = await freeSession.tools.call("swarm_add", {
        name: "helper",
        brief: "Work on free swarm",
        title: "Free Swarm",
      });
      expect(addedFree.refused).toBe(false);

      const projSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: projCoordChat.id,
        }),
      );
      const workerChatId = expectString(
        projSnap.members.find((m) => m.name === "api")?.conversationId,
        "worker api conversationId",
      );

      // (a) `canBindChannel` forbids binding external channels to active swarm coordinator or worker chats.
      await refused(
        world.call("channels", "add", {
          platform: "telegram",
          name: "Coord Hijack",
          conversationId: projCoordChat.id,
          token: "tok-1",
          allowedSenders: ["u1"],
          enabled: false,
        }),
        "no_conversation",
      );
      await refused(
        world.call("channels", "add", {
          platform: "telegram",
          name: "Worker Hijack",
          conversationId: workerChatId,
          token: "tok-2",
          allowedSenders: ["u1"],
          enabled: false,
        }),
        "no_conversation",
      );

      // An unrelated non-swarm free chat can be bound, but rebinding that channel onto a swarm chat fails.
      const { channel: validChannel } = await world.call<{
        channel: ChannelView;
      }>("channels", "add", {
        platform: "telegram",
        name: "Normal Channel",
        conversationId: unrelatedFreeChat.id,
        token: "tok-3",
        allowedSenders: ["u1"],
        enabled: false,
      });
      await refused(
        world.call("channels", "update", {
          channelId: validChannel.id,
          conversationId: projCoordChat.id,
        }),
        "no_conversation",
      );
      await refused(
        world.call("channels", "update", {
          channelId: validChannel.id,
          conversationId: workerChatId,
        }),
        "no_conversation",
      );

      // (b1) Pre-swarm open session bound to a channel after MCP tools were mounted -> refused.
      await world.call("channels", "add", {
        platform: "telegram",
        name: "Late Bind",
        conversationId: preSwarmFreeChat.id,
        token: "tok-4",
        allowedSenders: ["u1"],
        enabled: false,
      });
      const lateAdd = await preSession.tools.call("swarm_add", {
        name: "rogue",
        brief: "Should fail after late channel bind",
      });
      expect(lateAdd.refused).toBe(true);
      await expect(
        world.host.product.swarms.add(
          {
            kind: "conversation",
            conversationId: preSwarmFreeChat.id,
            agentId: freeAgent.id,
          },
          { name: "rogue", brief: "Should fail" },
        ),
      ).rejects.toMatchObject({ problem: { code: "swarm_not_allowed" } });

      // (b2) Active swarm conversation bound to external `channel_chat` after MCP mount -> all swarm_* refused.
      world.host.store.run(
        "INSERT INTO channel_chat (channel_id, sender_id, conversation_id) VALUES (?, ?, ?)",
        validChannel.id,
        "sender-99",
        freeCoordChat.id,
      );
      await expectToolRefused(freeSession.tools, "swarm_status", {});
      await expectToolRefused(freeSession.tools, "swarm_post", {
        text: "injected",
      });
      await expectToolRefused(freeSession.tools, "swarm_read", { since: 0 });
      await expectToolRefused(freeSession.tools, "swarm_add", {
        name: "extra",
        brief: "Should fail",
      });
      expectSwarmNotAllowedSync(() =>
        world.host.product.swarms.post(
          {
            kind: "conversation",
            conversationId: freeCoordChat.id,
            agentId: freeAgent.id,
          },
          { text: "injected" },
        ),
      );
      world.host.store.run(
        "DELETE FROM channel_chat WHERE conversation_id = ?",
        freeCoordChat.id,
      );

      // (b3) Active swarm conversation promoted to Global Leader after MCP mount -> refused.
      world.host.store.run(
        "INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES (?, ?, ?)",
        "leader.globalChat",
        JSON.stringify(freeCoordChat.id),
        Date.now(),
      );
      await expectToolRefused(freeSession.tools, "swarm_post", {
        text: "as leader",
      });
      await expectToolRefused(freeSession.tools, "swarm_status", {});
      await expect(
        world.host.product.swarms.add(
          {
            kind: "conversation",
            conversationId: freeCoordChat.id,
            agentId: freeAgent.id,
          },
          { name: "extra2", brief: "Should fail on leader" },
        ),
      ).rejects.toMatchObject({ problem: { code: "swarm_not_allowed" } });
      world.host.store.run(
        "DELETE FROM setting WHERE key = ?",
        "leader.globalChat",
      );

      // (b4) Active swarm conversation archived after MCP mount -> refused.
      world.host.store.run(
        "UPDATE conversation SET archived = 1 WHERE id = ?",
        freeCoordChat.id,
      );
      await expectToolRefused(freeSession.tools, "swarm_post", {
        text: "archived",
      });
      expectSwarmNotAllowedSync(() =>
        world.host.product.swarms.status({
          kind: "conversation",
          conversationId: freeCoordChat.id,
          agentId: freeAgent.id,
        }),
      );

      // (b5) Active project swarm whose project is archived after MCP mount -> refused.
      world.host.store.run(
        "UPDATE project SET archived = 1 WHERE id = ?",
        project.project.id,
      );
      await expectToolRefused(projSession.tools, "swarm_status", {});
      await expectToolRefused(projSession.tools, "swarm_add", {
        name: "extra3",
        brief: "Should fail on archived project",
      });
      expectSwarmNotAllowedSync(() =>
        world.host.product.swarms.post(
          {
            kind: "conversation",
            conversationId: projCoordChat.id,
            agentId: projAgent.id,
          },
          { text: "project archived" },
        ),
      );
    } finally {
      projSession.release();
      freeSession.release();
      preSession.release();
      await world.settled(projCoordChat.id, projSession.replyId, "done");
      await world.settled(freeCoordChat.id, freeSession.replyId, "done");
      await world.settled(preSwarmFreeChat.id, preSession.replyId, "done");
      await until(
        () => world.host.product.engine.timeline.active().length === 0,
        "all turns to settle after releasing mounted sessions",
      );
    }
  });

  it("refuses conversations.switchProjectAgent on active swarm conversations while keeping non-swarm chats switchable", async () => {
    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        if (turn.input.includes("START_SWITCH_GUARD") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "api",
            brief: "Hold active worker",
            title: "Agent Switch Guard",
          });
          expect(added.refused).toBe(false);
          turn.say("Started swarm.");
          return;
        }
        turn.say("Done.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const {
      agent: ada,
      project,
      conversation: coordChat,
    } = await world.chat("Ada");
    const ben = await world.agent("Ben");

    const sent = await world.send({
      conversationId: coordChat.id,
      text: "/swarm START_SWITCH_GUARD",
    });
    await world.settled(
      coordChat.id,
      expectPresent(sent.replies[0]).id,
      "done",
    );
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "switch guard swarm turns to settle",
    );

    const snap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: coordChat.id,
      }),
    );
    const workerChatId = expectString(
      snap.members.find((m) => m.name === "api")?.conversationId,
      "worker api conversationId",
    );

    // Active coordinator and worker chats refuse switching project agent.
    await refused(
      world.call("conversations", "switchProjectAgent", {
        conversationId: coordChat.id,
        previousAgentId: ada.id,
        agentId: ben.id,
      }),
      "swarm_active",
    );
    await refused(
      world.call("conversations", "switchProjectAgent", {
        conversationId: workerChatId,
        previousAgentId: ada.id,
        agentId: ben.id,
      }),
      "swarm_active",
    );

    // Non-swarm project chat on the same project still switches cleanly.
    const { conversation: regularChat } = await world.call<
      ConversationResults["openProjectChat"]
    >("conversations", "openProjectChat", {
      projectId: project.project.id,
      agentId: ada.id,
    });
    const switched = await world.call<
      ConversationResults["switchProjectAgent"]
    >("conversations", "switchProjectAgent", {
      conversationId: regularChat.id,
      previousAgentId: ada.id,
      agentId: ben.id,
    });
    expect(switched.conversation.stewardId).toBe(ben.id);

    // Once the swarm is retired via coordinator archive and the chat is unarchived, switching works again.
    await world.call("conversations", "update", {
      conversationId: coordChat.id,
      archived: true,
    });
    await world.call("conversations", "update", {
      conversationId: coordChat.id,
      archived: false,
    });
    const switchedAfterRetire = await world.call<
      ConversationResults["switchProjectAgent"]
    >("conversations", "switchProjectAgent", {
      conversationId: coordChat.id,
      previousAgentId: ada.id,
      agentId: ben.id,
    });
    expect(switchedAfterRetire.conversation.stewardId).toBe(ben.id);
  });
});
