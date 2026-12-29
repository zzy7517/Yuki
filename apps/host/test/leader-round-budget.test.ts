/*
 * Global Leader per-turn read-only survey round budget (`tasks/leader-round-budget.ts`).
 *
 * Covers both pure unit invariants (wave coalescing, exempt coordination writes, single soft
 * reminder after > 3 rounds, structured/non-text output preservation, fail-open, turn reset)
 * and full host integration through `Tasks.serveConversationTools` + `Engine.writingIn` +
 * `yuki.memory-log` (verifying only global Leader turns are affected, while project chats,
 * ordinary free chats, and Worker task sessions are completely untouched).
 */
import { expectPresent } from "../../../test/expect-present";
import type { HostTool, HostToolResult } from "@yuki/runtimes";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import type {
  ConversationResults,
  ProjectView,
  TaskResults,
} from "@yuki/client-contracts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SURVEY_ROUND_THRESHOLD,
  GLOBAL_LEADER_SURVEY_TOOLS,
  LeaderRoundBudget,
  formatSurveyRoundReminder,
  isGlobalLeaderSurveyTool,
} from "../src/tasks/leader-round-budget";
import { until } from "./client";
import { World, puppet, registryOf, runtimeOf } from "./world";

const SIGNAL = { signal: new AbortController().signal };

function fakeTool(
  name: string,
  handler: HostTool["handler"] = () => `ok:${name}`,
): HostTool {
  return {
    name,
    inputSchema: { type: "object", properties: {} },
    handler,
  };
}

function textOf(result: HostToolResult): string {
  if (typeof result === "string") {
    return result;
  }
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function findTool(tools: readonly HostTool[], name: string): HostTool {
  const tool = tools.find((one) => one.name === name);
  if (tool === undefined) {
    throw new Error(`missing tool: ${name}`);
  }
  return tool;
}

describe("LeaderRoundBudget unit", () => {
  it("counts serial MCP handlers from the same Antigravity usage update as one lookup wave", async () => {
    let seq = 21;
    const budget = new LeaderRoundBudget({
      turnId: () => "reply",
      waveSeq: () => seq,
    });
    const tools = budget.wrapTools([
      fakeTool("list_tasks"),
      fakeTool("memory_search"),
    ]);
    const lookup = (name: string) => findTool(tools, name).handler({}, SIGNAL);
    for (const name of [
      "list_tasks",
      "list_tasks",
      "memory_search",
      "list_tasks",
    ]) {
      expect(await lookup(name)).toBe(`ok:${name}`);
    }
    for (seq of [33, 46]) {
      expect(await lookup("list_tasks")).toBe("ok:list_tasks");
    }
    seq = 57;
    expect(await lookup("list_tasks")).toContain(formatSurveyRoundReminder(4));
    expect(await lookup("memory_search")).toBe("ok:memory_search");
  });

  it("triggers one non-blocking soft reminder only after exceeding 3 survey rounds and resets on a new turn", async () => {
    let currentTurn: string | undefined = "reply-1";
    const budget = new LeaderRoundBudget({ turnId: () => currentTurn });
    const tools = budget.wrapTools([
      fakeTool("list_projects"),
      fakeTool("list_tasks"),
      fakeTool("get_task"),
      fakeTool("list_inbox"),
      fakeTool("read_artifact"),
    ]);

    const r1 = await findTool(tools, "list_projects").handler({}, SIGNAL);
    const r2 = await findTool(tools, "list_tasks").handler({}, SIGNAL);
    const r3 = await findTool(tools, "get_task").handler({}, SIGNAL);
    const r4 = await findTool(tools, "list_inbox").handler({}, SIGNAL);
    const r5 = await findTool(tools, "read_artifact").handler({}, SIGNAL);

    expect(DEFAULT_SURVEY_ROUND_THRESHOLD).toBe(3);
    expect(r1).toBe("ok:list_projects");
    expect(r2).toBe("ok:list_tasks");
    expect(r3).toBe("ok:get_task");

    // Round 4 exceeds threshold 3: original output preserved, soft reminder appended once.
    expect(typeof r4).toBe("string");
    expect(r4).toContain("ok:list_inbox");
    expect(r4).toContain("draft_task");
    expect(r4).toBe(`ok:list_inbox\n\n${formatSurveyRoundReminder(4)}`);

    // Round 5 in the same turn does not repeat the reminder.
    expect(r5).toBe("ok:read_artifact");

    // New turn resets counter and reminder flag automatically.
    currentTurn = "reply-2";
    expect(await findTool(tools, "list_projects").handler({}, SIGNAL)).toBe(
      "ok:list_projects",
    );
    expect(await findTool(tools, "list_tasks").handler({}, SIGNAL)).toBe(
      "ok:list_tasks",
    );
    expect(await findTool(tools, "get_task").handler({}, SIGNAL)).toBe(
      "ok:get_task",
    );
    const turn2Round4 = await findTool(tools, "list_inbox").handler({}, SIGNAL);
    expect(turn2Round4).toContain("draft_task");
  });

  it("supports configurable threshold for focused testing", async () => {
    const budget = new LeaderRoundBudget({
      turnId: () => "reply-1",
      maxSurveyRounds: 1,
    });
    const tools = budget.wrapTools([
      fakeTool("list_projects"),
      fakeTool("list_tasks"),
      fakeTool("list_agents"),
    ]);

    expect(await findTool(tools, "list_projects").handler({}, SIGNAL)).toBe(
      "ok:list_projects",
    );
    const second = await findTool(tools, "list_tasks").handler({}, SIGNAL);
    expect(second).toContain("draft_task");
    expect(second).toContain("2 read-only lookup rounds");
    expect(await findTool(tools, "list_agents").handler({}, SIGNAL)).toBe(
      "ok:list_agents",
    );
  });

  it("merges concurrent overlapping in-flight read-only calls into a single round", async () => {
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const gateC = Promise.withResolvers<void>();

    const budget = new LeaderRoundBudget({
      turnId: () => "reply-1",
      maxSurveyRounds: 2,
    });
    const tools = budget.wrapTools([
      fakeTool("list_projects", async () => {
        await gateA.promise;
        return "projects";
      }),
      fakeTool("list_tasks", async () => {
        await gateB.promise;
        return "tasks";
      }),
      fakeTool("list_agents", async () => {
        await gateC.promise;
        return "agents";
      }),
      fakeTool("get_task", () => "task-detail"),
      fakeTool("list_inbox", () => "inbox"),
      fakeTool("inbox_unread", () => "unread"),
    ]);

    // Wave 1: A and B overlap; A finishes while B is still in flight; C starts before B settles.
    // All three overlap with an active in-flight survey call, so they form 1 wave.
    const pA = Promise.resolve(
      findTool(tools, "list_projects").handler({}, SIGNAL),
    );
    const pB = Promise.resolve(
      findTool(tools, "list_tasks").handler({}, SIGNAL),
    );
    gateA.resolve();
    expect(await pA).toBe("projects");

    const pC = Promise.resolve(
      findTool(tools, "list_agents").handler({}, SIGNAL),
    );
    gateB.resolve();
    gateC.resolve();
    expect(await pB).toBe("tasks");
    expect(await pC).toBe("agents");

    // Wave 2: synchronous Promise.all also shares 1 wave (total 2 rounds, still <= 2).
    const [w2a, w2b] = await Promise.all([
      findTool(tools, "get_task").handler({}, SIGNAL),
      findTool(tools, "list_inbox").handler({}, SIGNAL),
    ]);
    expect(w2a).toBe("task-detail");
    expect(w2b).toBe("inbox");

    // Wave 3 (exceeds threshold 2) with 2 concurrent calls: reminder attaches at most once.
    const [w3a, w3b] = await Promise.all([
      findTool(tools, "get_task").handler({}, SIGNAL),
      findTool(tools, "inbox_unread").handler({}, SIGNAL),
    ]);
    const remindedCount = [w3a, w3b].filter((res) =>
      textOf(res).includes("draft_task"),
    ).length;
    expect(remindedCount).toBe(1);
  });

  it("exempts coordination writes, dispatches, and UI renderers from counting and leaves them unwrapped", async () => {
    const exemptNames = [
      "draft_task",
      "comment_task",
      "mark_inbox_read",
      "archive_inbox",
      "write_artifact",
      "memory_cache_set",
      "memory_cache_invalidate",
      "render_ui",
      "show_widget",
      "read_widget_guide",
      "request_agent",
      "answer_request",
      "cancel_request",
    ];
    for (const name of exemptNames) {
      expect(isGlobalLeaderSurveyTool(name)).toBe(false);
    }
    for (const name of GLOBAL_LEADER_SURVEY_TOOLS) {
      expect(isGlobalLeaderSurveyTool(name)).toBe(true);
    }

    const rawExempt = exemptNames.map((name) => fakeTool(name));
    const rawSurvey = [
      fakeTool("list_projects"),
      fakeTool("list_tasks"),
      fakeTool("memory_overview"),
      fakeTool("memory_search"),
    ];
    const budget = new LeaderRoundBudget({ turnId: () => "reply-1" });
    const wrapped = budget.wrapTools([...rawSurvey, ...rawExempt]);

    // Exempt tools are returned identically without wrapper overhead.
    for (const original of rawExempt) {
      expect(findTool(wrapped, original.name)).toBe(original);
    }

    // Interleave all exempt tools with 3 survey calls: still only 3 rounds -> no reminder.
    for (const name of exemptNames) {
      expect(await findTool(wrapped, name).handler({}, SIGNAL)).toBe(
        `ok:${name}`,
      );
    }
    expect(await findTool(wrapped, "list_projects").handler({}, SIGNAL)).toBe(
      "ok:list_projects",
    );
    expect(await findTool(wrapped, "draft_task").handler({}, SIGNAL)).toBe(
      "ok:draft_task",
    );
    expect(await findTool(wrapped, "list_tasks").handler({}, SIGNAL)).toBe(
      "ok:list_tasks",
    );
    expect(await findTool(wrapped, "comment_task").handler({}, SIGNAL)).toBe(
      "ok:comment_task",
    );
    expect(await findTool(wrapped, "memory_overview").handler({}, SIGNAL)).toBe(
      "ok:memory_overview",
    );
    expect(await findTool(wrapped, "render_ui").handler({}, SIGNAL)).toBe(
      "ok:render_ui",
    );

    // 4th read-only survey call triggers the soft reminder.
    const fourth = await findTool(wrapped, "memory_search").handler({}, SIGNAL);
    expect(textOf(fourth)).toContain("draft_task");
  });

  it("preserves JSON strings, structured content blocks, non-text image outputs, and error results", async () => {
    const imageOnly: HostToolResult = {
      content: [{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }],
    };
    const errorRes: HostToolResult = {
      content: [{ type: "text", text: "task not found" }],
      isError: true,
    };
    const structuredJson: HostToolResult = {
      content: [{ type: "text", text: JSON.stringify({ ok: true, id: 1 }) }],
    };

    const budget = new LeaderRoundBudget({
      turnId: () => "reply-1",
      maxSurveyRounds: 1,
    });
    const tools = budget.wrapTools([
      fakeTool("list_projects", () => "projects"),
      fakeTool("read_artifact", () => imageOnly),
      fakeTool("get_task", () => errorRes),
      fakeTool("memory_search", () => JSON.stringify({ hits: [{ seq: 1 }] })),
      fakeTool("locate_task_session", () => structuredJson),
    ]);

    // Round 1
    expect(await findTool(tools, "list_projects").handler({}, SIGNAL)).toBe(
      "projects",
    );

    // Round 2 returns non-text image: left completely untouched and does not consume reminder slot.
    expect(await findTool(tools, "read_artifact").handler({}, SIGNAL)).toBe(
      imageOnly,
    );

    // Round 3 returns isError: left completely untouched and does not consume reminder slot.
    expect(await findTool(tools, "get_task").handler({}, SIGNAL)).toBe(
      errorRes,
    );

    // Round 4 returns a JSON string (memory_search): reminder goes in a second text content block
    // so content[0].text remains intact valid JSON.
    const jsonWithReminder = await findTool(tools, "memory_search").handler(
      {},
      SIGNAL,
    );
    expect(typeof jsonWithReminder).toBe("object");
    if (typeof jsonWithReminder === "string") {
      throw new TypeError("expected object");
    }
    expect(jsonWithReminder.content).toHaveLength(2);
    expect(jsonWithReminder.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ hits: [{ seq: 1 }] }),
    });
    expect(
      jsonWithReminder.content[1]?.type === "text" &&
        jsonWithReminder.content[1].text.includes("draft_task"),
    ).toBe(true);

    // Round 5: reminder already sent once in this turn, so structured result stays untouched.
    expect(
      await findTool(tools, "locate_task_session").handler({}, SIGNAL),
    ).toBe(structuredJson);

    // New turn verifies structured `{ content: [{ type: "text", text: json }] }` keeps content[0] intact.
    const budget2 = new LeaderRoundBudget({
      turnId: () => "reply-2",
      maxSurveyRounds: 0,
    });
    const locTools = budget2.wrapTools([
      fakeTool("locate_task_session", () => structuredJson),
    ]);
    const locRes = await findTool(locTools, "locate_task_session").handler(
      {},
      SIGNAL,
    );
    if (typeof locRes === "string") {
      throw new TypeError("expected object");
    }
    expect(locRes.content).toHaveLength(2);
    expect(locRes.content[0]).toEqual(structuredJson.content[0]);
    expect(
      locRes.content[1]?.type === "text" &&
        locRes.content[1].text.includes("draft_task"),
    ).toBe(true);
  });

  it("fails open when callbacks throw, cleans up inFlight on tool throw, and isolates late turn settlements", async () => {
    // Throwing turnId / isActive / formatReminder never breaks tool execution.
    const brokenTurn = new LeaderRoundBudget({
      turnId: () => {
        throw new Error("boom");
      },
      maxSurveyRounds: 0,
    });
    expect(
      await findTool(
        brokenTurn.wrapTools([fakeTool("list_tasks")]),
        "list_tasks",
      ).handler({}, SIGNAL),
    ).toBe("ok:list_tasks");

    const brokenFormatter = new LeaderRoundBudget({
      turnId: () => "r1",
      maxSurveyRounds: 0,
      formatReminder: () => {
        throw new Error("format boom");
      },
    });
    expect(
      await findTool(
        brokenFormatter.wrapTools([fakeTool("list_tasks")]),
        "list_tasks",
      ).handler({}, SIGNAL),
    ).toBe("ok:list_tasks");

    // Inactive guard disables counting & reminder.
    let active = false;
    const guarded = new LeaderRoundBudget({
      turnId: () => "r1",
      isActive: () => active,
      maxSurveyRounds: 0,
    });
    const guardedTools = guarded.wrapTools([fakeTool("list_tasks")]);
    expect(await findTool(guardedTools, "list_tasks").handler({}, SIGNAL)).toBe(
      "ok:list_tasks",
    );
    active = true;
    expect(
      await findTool(guardedTools, "list_tasks").handler({}, SIGNAL),
    ).toContain("draft_task");

    // A throwing tool handler propagates its own error and still releases inFlight.
    let shouldThrow = true;
    const afterThrow = new LeaderRoundBudget({
      turnId: () => "r1",
      maxSurveyRounds: 1,
    });
    const throwTools = afterThrow.wrapTools([
      fakeTool("list_projects", () => {
        if (shouldThrow) {
          throw new Error("tool failed");
        }
        return "recovered";
      }),
    ]);
    await expect(
      findTool(throwTools, "list_projects").handler({}, SIGNAL),
    ).rejects.toThrow("tool failed");
    shouldThrow = false;
    // Round 2 after the failed round 1 (proving inFlight returned to 0).
    expect(
      await findTool(throwTools, "list_projects").handler({}, SIGNAL),
    ).toContain("draft_task");

    // Late-settling call from turn 1 does not leak into turn 2.
    const slowTurn1 = Promise.withResolvers<void>();
    let currentTurn = "turn-1";
    const turnIsolated = new LeaderRoundBudget({
      turnId: () => currentTurn,
      maxSurveyRounds: 1,
    });
    const isoTools = turnIsolated.wrapTools([
      fakeTool("list_projects", async () => {
        await slowTurn1.promise;
        return "slow-1";
      }),
      fakeTool("list_tasks", () => "fast"),
    ]);
    const inFlightFromTurn1 = Promise.resolve(
      findTool(isoTools, "list_projects").handler({}, SIGNAL),
    );
    currentTurn = "turn-2";
    expect(await findTool(isoTools, "list_tasks").handler({}, SIGNAL)).toBe(
      "fast",
    );
    slowTurn1.resolve();
    expect(await inFlightFromTurn1).toBe("slow-1");
    // Turn 2's second wave triggers normally without being disrupted by turn 1 settling.
    expect(
      await findTool(isoTools, "list_tasks").handler({}, SIGNAL),
    ).toContain("draft_task");
  });
});

describe("Global Leader round budget host integration", () => {
  let world: World | undefined;

  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("groups Antigravity lookups over the real MCP transport by root usage updates", async () => {
    const p = puppet("antigravity");
    let servers: ScriptedTurn["options"]["mcpServers"];
    world = await World.start({
      runtimes: registryOf({
        ...p.runtime,
        session: async (...args) => {
          servers = args[1]?.mcpServers;
          return p.runtime.session(...args);
        },
      }),
    });
    const { agent } = await world.call<{ agent: { id: string } }>(
      "agents",
      "create",
      { name: "Leader", runtime: "antigravity" },
    );
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: agent.id });
    const conversationId = globalLeader.conversationId;
    await world.follow(`conversations.${conversationId}`);
    const results: string[] = [];
    const done = Promise.withResolvers<void>();
    p.play(async (emit) => {
      try {
        const server = servers?.find((s) => s.name === "yuki");
        if (!server || !("url" in server)) {
          throw new Error("missing yuki HTTP bridge");
        }
        for (const count of [4, 1, 1, 1]) {
          emit({
            kind: "usage",
            usage: {
              context: {
                tokens: 1000 + results.length,
                contextWindow: 1_048_576,
              },
            },
          });
          for (let i = 0; i < count; i++) {
            const response = await fetch(server.url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...server.headers,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: results.length + 1,
                method: "tools/call",
                params: { name: "list_tasks", arguments: {} },
              }),
            });
            results.push(await response.text());
          }
        }
        done.resolve();
      } catch (error) {
        done.reject(error);
      } finally {
        emit({ kind: "text_delta", text: "done" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      }
    });
    await world.send({ conversationId, text: "survey" });
    await done.promise;
    expect(results.every((result) => result.includes('"content"'))).toBe(true);
    expect(
      results.map((result) => result.includes("read-only lookup rounds")),
    ).toEqual([false, false, false, false, false, false, true]);
  });

  it("applies across built-in and memory_* tools only for global Leader, never for project chats, free chats, or Worker tasks", async () => {
    interface CallLog {
      label: string;
      tool: string;
      text: string;
      content: { type: string; text?: string | undefined }[];
      refused: boolean;
    }
    const logs: CallLog[] = [];

    const mcpRpc = async (
      turn: ScriptedTurn,
      payload: unknown,
    ): Promise<unknown> => {
      const server =
        turn.options.mcpServers?.find((one) => one.name === "yuki") ??
        turn.options.mcpServers?.[0];
      if (server === undefined || !("url" in server)) {
        throw new Error("expected http MCP server");
      }
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(server.headers ?? {}),
        },
        body: JSON.stringify(payload),
      });
      if (response.status !== 200) {
        throw new Error(`MCP server answered ${String(response.status)}`);
      }
      return response.json();
    };

    const callRaw = async (
      turn: ScriptedTurn,
      id: number,
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<{
      text: string;
      content: { type: string; text?: string | undefined }[];
      refused: boolean;
    }> => {
      const reply = (await mcpRpc(turn, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      })) as {
        result?: {
          content: { type: string; text?: string | undefined }[];
          isError?: boolean | undefined;
        };
        error?: { message: string };
      };
      if (reply.error !== undefined || reply.result === undefined) {
        throw new Error(
          `MCP call ${name} failed: ${reply.error?.message ?? "no result"}`,
        );
      }
      const content = reply.result.content;
      return {
        content,
        text: content
          .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
          .join("\n"),
        refused: reply.result.isError === true,
      };
    };

    const listNames = async (turn: ScriptedTurn): Promise<string[]> => {
      const reply = (await mcpRpc(turn, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })) as { result?: { tools: { name: string }[] } };
      return reply.result?.tools.map((one) => one.name) ?? [];
    };

    const brain = runtimeOf("claude", async (turn: ScriptedTurn) => {
      const yukiServer = turn.options.mcpServers?.find(
        (one) => one.name === "yuki",
      );
      if (yukiServer === undefined) {
        turn.say("no-tools");
        return;
      }
      const last = turn.input.trimEnd().split("\n").at(-1) ?? "";
      if (last === "LEADER_TURN_1") {
        // Wave 1: concurrent MCP JSON-RPC batch (overlapping in-flight) -> merged into 1 round.
        const batch = (await mcpRpc(turn, [
          {
            jsonrpc: "2.0",
            id: 101,
            method: "tools/call",
            params: { name: "list_projects", arguments: {} },
          },
          {
            jsonrpc: "2.0",
            id: 102,
            method: "tools/call",
            params: { name: "list_tasks", arguments: {} },
          },
        ])) as {
          result: {
            content: { type: string; text?: string | undefined }[];
            isError?: boolean | undefined;
          };
        }[];
        const [pRes, tRes] = batch;
        for (const [label, tool, res] of [
          ["leader-t1-w1a", "list_projects", expectPresent(pRes)],
          ["leader-t1-w1b", "list_tasks", expectPresent(tRes)],
        ] as const) {
          logs.push({
            label,
            tool,
            content: res.result.content,
            text: res.result.content
              .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
              .join("\n"),
            refused: res.result.isError === true,
          });
        }

        // Exempt coordination writes / memory writes -> 0 rounds.
        const cacheWrite = await callRaw(turn, 103, "memory_cache_set", {
          key: "pref",
          value: "concise",
        });
        logs.push({
          label: "leader-t1-exempt-cache",
          tool: "memory_cache_set",
          ...cacheWrite,
        });

        // Wave 2: built-in survey call -> 2 rounds.
        const a = await callRaw(turn, 104, "list_agents", {});
        logs.push({ label: "leader-t1-w2", tool: "list_agents", ...a });

        // Wave 3: plugin memory_* read call -> 3 rounds (still within threshold).
        const m1 = await callRaw(turn, 105, "memory_overview", {});
        logs.push({ label: "leader-t1-w3", tool: "memory_overview", ...m1 });

        // Wave 4: plugin memory_* read call -> 4 rounds (> 3, triggers single soft reminder).
        const m2 = await callRaw(turn, 106, "memory_sessions_list", {});
        logs.push({
          label: "leader-t1-w4",
          tool: "memory_sessions_list",
          ...m2,
        });

        // Wave 5: built-in survey call -> 5 rounds (no duplicate reminder).
        const i = await callRaw(turn, 107, "list_inbox", {});
        logs.push({ label: "leader-t1-w5", tool: "list_inbox", ...i });

        turn.say("leader-turn-1-done");
        return;
      }

      if (last === "LEADER_TURN_2") {
        // New turn: first 3 sequential rounds must NOT have reminder; 4th triggers again.
        const c1 = await callRaw(turn, 201, "list_projects", {});
        const c2 = await callRaw(turn, 202, "list_tasks", {});
        const c3 = await callRaw(turn, 203, "memory_overview", {});
        const c4 = await callRaw(turn, 204, "list_agents", {});
        logs.push(
          { label: "leader-t2-w1", tool: "list_projects", ...c1 },
          { label: "leader-t2-w2", tool: "list_tasks", ...c2 },
          { label: "leader-t2-w3", tool: "memory_overview", ...c3 },
          { label: "leader-t2-w4", tool: "list_agents", ...c4 },
        );
        turn.say("leader-turn-2-done");
        return;
      }

      const names = await listNames(turn);
      if (names.includes("finish_task")) {
        for (let idx = 1; idx <= 5; idx++) {
          const toolName =
            idx === 4 && names.includes("memory_overview")
              ? "memory_overview"
              : idx % 2 === 1
                ? "list_projects"
                : "list_tasks";
          const res = await callRaw(turn, 400 + idx, toolName, {});
          logs.push({
            label: `worker-${String(idx)}`,
            tool: toolName,
            ...res,
          });
        }
        await callRaw(turn, 410, "finish_task", {
          status: "in_review",
          summary: "worker checked five times",
        });
        turn.say("worker-done");
        return;
      }

      const nonLeaderMatch = /^NON_LEADER:(\w+)$/mu.exec(turn.input);
      if (nonLeaderMatch !== null) {
        const tag = expectPresent(nonLeaderMatch[1]);
        for (let idx = 1; idx <= 5; idx++) {
          const toolName =
            idx === 4 && names.includes("memory_overview")
              ? "memory_overview"
              : idx % 2 === 1
                ? "list_projects"
                : "list_tasks";
          const res = await callRaw(turn, 300 + idx, toolName, {});
          logs.push({ label: `${tag}-${String(idx)}`, tool: toolName, ...res });
        }
        turn.say(`done-${tag}`);
        return;
      }

      turn.say("ok");
    });

    world = await World.start({ runtimes: registryOf(brain) });
    await world.call("conversations", "setMemory", { logIndexEnabled: true });

    const leaderId = (
      await world.call<{ agent: { id: string } }>("agents", "create", {
        name: "GlobalLeader",
        runtime: "claude",
      })
    ).agent.id;
    const workerId = (
      await world.call<{ agent: { id: string } }>("agents", "create", {
        name: "WorkerBot",
        runtime: "claude",
      })
    ).agent.id;

    const projectDir = join(world.dataDir, "sample-project");
    mkdirSync(projectDir, { recursive: true });
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path: projectDir },
    );

    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: leaderId });
    const doorId = globalLeader.conversationId;
    await world.follow(`conversations.${doorId}`);

    const sendAndWait = async (
      conversationId: string,
      text: string,
      expectedReply: string,
    ): Promise<void> => {
      const sent = await expectPresent(world).send({ conversationId, text });
      const reply = sent.replies.at(-1);
      if (reply === undefined) {
        throw new Error("expected agent reply");
      }
      await expectPresent(world).settled(conversationId, reply.id, "done");
      const row = expectPresent(world)
        .timeline(conversationId)
        .find((entry) => entry.id === reply.id);
      expect(row?.text).toBe(expectedReply);
    };

    // 1. Global Leader turn 1: concurrent wave + exempt write + built-in + memory_*
    await sendAndWait(doorId, "LEADER_TURN_1", "leader-turn-1-done");

    const byLabel = (label: string): CallLog => {
      const entry = logs.find((one) => one.label === label);
      if (entry === undefined) {
        throw new Error(`missing log: ${label}`);
      }
      return entry;
    };

    expect(byLabel("leader-t1-w1a").refused).toBe(false);
    expect(byLabel("leader-t1-w1a").text).not.toContain("draft_task");
    expect(byLabel("leader-t1-w1b").text).not.toContain("draft_task");
    expect(byLabel("leader-t1-exempt-cache").refused).toBe(false);
    expect(byLabel("leader-t1-exempt-cache").text).not.toContain("draft_task");
    expect(byLabel("leader-t1-w2").text).not.toContain("draft_task");
    expect(byLabel("leader-t1-w3").text).not.toContain("draft_task");
    // 4th wave (memory_sessions_list) triggers the single soft reminder without error,
    // and keeps the JSON payload in content[0] intact for structured consumers.
    const w4 = byLabel("leader-t1-w4");
    expect(w4.refused).toBe(false);
    expect(w4.content).toHaveLength(2);
    expect(() => JSON.parse(w4.content[0]?.text ?? "")).not.toThrow();
    expect(w4.content[1]?.text).toContain("draft_task");
    expect(w4.content[1]?.text).toContain("4 read-only lookup rounds");
    // 5th wave in the same turn does not repeat the reminder.
    expect(byLabel("leader-t1-w5").refused).toBe(false);
    expect(byLabel("leader-t1-w5").text).not.toContain("draft_task");

    // 2. Global Leader turn 2: counter resets cleanly on new turn.
    await sendAndWait(doorId, "LEADER_TURN_2", "leader-turn-2-done");
    expect(byLabel("leader-t2-w1").text).not.toContain("draft_task");
    expect(byLabel("leader-t2-w2").text).not.toContain("draft_task");
    expect(byLabel("leader-t2-w3").text).not.toContain("draft_task");
    expect(byLabel("leader-t2-w4").text).toContain("draft_task");

    // 3. Project chat: 5 sequential survey calls receive ZERO reminders.
    const { conversation: projectChat } = await world.call<
      ConversationResults["openProjectChat"]
    >("conversations", "openProjectChat", {
      projectId: project.id,
      agentId: workerId,
    });
    await world.follow(`conversations.${projectChat.id}`);
    await sendAndWait(projectChat.id, "NON_LEADER:project", "done-project");
    for (let idx = 1; idx <= 5; idx++) {
      expect(byLabel(`project-${String(idx)}`).refused).toBe(false);
      expect(byLabel(`project-${String(idx)}`).text).not.toContain(
        "read-only lookup rounds",
      );
    }

    // 4. Ordinary free chat (not global Leader): 5 sequential survey calls receive ZERO reminders.
    const { conversation: freeChat } = await world.freeChat(
      "FreeHelper",
      "claude",
    );
    await world.follow(`conversations.${freeChat.id}`);
    await sendAndWait(freeChat.id, "NON_LEADER:free", "done-free");
    for (let idx = 1; idx <= 5; idx++) {
      expect(byLabel(`free-${String(idx)}`).refused).toBe(false);
      expect(byLabel(`free-${String(idx)}`).text).not.toContain(
        "read-only lookup rounds",
      );
    }

    // 5. Worker task session: 5 sequential survey calls receive ZERO reminders.
    const { tasks: created } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [
          {
            title: "Worker survey check",
            assignee: workerId,
            description: "WORKER_SURVEY_TEST",
          },
        ],
      },
    );
    const taskId = expectPresent(created[0]).id;
    await until(
      () =>
        expectPresent(world).host.product.tasks.board.find(taskId)?.status ===
        "in_review",
      "worker task in_review",
    );
    for (let idx = 1; idx <= 5; idx++) {
      expect(byLabel(`worker-${String(idx)}`).refused).toBe(false);
      expect(byLabel(`worker-${String(idx)}`).text).not.toContain(
        "read-only lookup rounds",
      );
    }
  });
});
