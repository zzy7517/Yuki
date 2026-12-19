import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  MemorySettings,
  ConversationResults,
  ProjectResults,
  TaskResults,
} from "@eta/client-contracts";
import { assert, it, expect, vi } from "vitest";
import { LeaderMemory, PERSONAL, preferenceText } from "../src/memory";
import { cloudMemory } from "../src/memory/provider";
import { World, runtimeOf, registryOf, section, until } from "./world";

it.each(["claude", "codex"])(
  "keeps new Leader messages across independent restricted %s sessions, and keeps project scope separate",
  async (runtimeId) => {
    const calls: string[] = [];
    const runtime = runtimeOf(runtimeId, (turn) => {
      calls.push(turn.input);
      if (turn.input.startsWith("You are a memory processor.")) {
        const fact = turn.input.includes("project-marker")
          ? "A prefers squash"
          : "user prefers Chinese";
        turn.say(`<observations>\n* ${fact}\n</observations>`);
      } else if (turn.input.startsWith("Reply with exactly")) {
        turn.say("YUKI_OK");
      } else {
        turn.say("done");
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { agent, conversation } = await world.freeChat("Ada", runtimeId);
      const id = conversation.id;
      await world.call("conversations", "setGlobalLeader", {
        conversationId: id,
      });
      expect(world.ops()).toContain("conversations.setMemory");
      const memory = world.host.product.memory;
      const ask = async (
        conversationId: string,
        text: string,
      ): Promise<void> => {
        const sent = await world.send({ conversationId, text });
        const [response] = sent.replies;
        assert.isDefined(response);
        await world.settled(conversationId, response.id, "done");
      };
      expect(memory.view().enabled).toBe(false);
      await ask(id, "before-enabled");
      expect(memory.view().pending).toBe(0);
      const options = { enabled: true, agentId: agent.id, provider: "mastra" };
      await world.call("conversations", "setMemory", options);
      expect(
        await world.call("conversations", "testMemory", {
          provider: "mastra",
          agentId: agent.id,
        }),
      ).toEqual({ ok: true });
      await ask(id, "Always use Chinese");
      expect(memory.view().pending).toBe(1);
      await memory.flush();
      expect(memory.view()).toMatchObject({ status: "idle", pending: 0 });
      const observer = calls.find((p) =>
        p.startsWith("You are a memory processor."),
      );
      expect(observer).toContain("Always use Chinese");
      expect(observer).not.toContain("before-enabled");
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir, leaderAgentId: agent.id },
      );
      const first = await world.send({
        projectId: project.id,
        main: true,
        text: "project-marker: squash here",
      });
      const [reply] = first.replies;
      assert.isDefined(reply);
      await world.follow(`conversations.${reply.conversationId}`);
      await world.settled(reply.conversationId, reply.id, "done");
      expect(calls.at(-1)).toContain("user prefers Chinese");
      await memory.flush();
      expect(memory.view().pending).toBe(0);
      const projectChat = reply.conversationId;
      await ask(projectChat, "What are the project rules?");
      expect(calls.at(-1)).toContain("A prefers squash");
      expect(calls.at(-1)).toContain("user prefers Chinese");
      await ask(id, "What do I prefer?");
      expect(calls.at(-1)).not.toContain("A prefers squash");
      const worker = await world.agent("Worker", runtimeId);
      const workerChat = await world.workerChat(project.id, worker.id);
      await ask(workerChat.id, "Which conventions apply?");
      expect(calls.at(-1)).toContain("A prefers squash");
      expect(calls.at(-1)).not.toContain("user prefers Chinese");
      // Even if the project's Leader takes over a task, it is working as a
      // Worker in that chat. The personal scope stays out of the prompt.
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Check project policy", assignee: worker.id }],
        },
      );
      const [task] = tasks;
      assert.isDefined(task);
      await until(
        () =>
          world.host.store.value<string>(
            "SELECT status FROM task_run WHERE task_id = ?",
            task.id,
          ) === "completed",
        "worker to finish",
      );
      const brief = calls.find((prompt) =>
        prompt.includes("Check project policy"),
      );
      expect(brief).toContain("A prefers squash");
      expect(brief).not.toContain("user prefers Chinese");
      const taskChat = world.host.product.tasks.board.detail(
        task.id,
      )?.executionConversationId;
      assert.isString(taskChat);
      await world.call("conversations", "switchTaskAgent", {
        conversationId: taskChat,
        previousAgentId: worker.id,
        agentId: agent.id,
      });
      await world.sendTask(task.id, { text: "Review project policy again" });
      const secondBrief = () =>
        calls.find((prompt) => prompt.includes("Review project policy again"));
      await until(() => Boolean(secondBrief()), "handoff prompt");
      expect(secondBrief()).toContain("A prefers squash");
      expect(secondBrief()).not.toContain("user prefers Chinese");
      const other = await world.freeChat("Other", runtimeId);
      const pending = memory.view().pending;
      await ask(other.conversation.id, "private");
      expect(memory.view().pending).toBe(pending);
      expect(calls.at(-1)).not.toContain("user prefers Chinese");
      await world.call("conversations", "setMemory", { enabled: false });
      await ask(id, "paused");
      expect(calls.at(-1)).not.toContain("user prefers Chinese");
      expect(await memory.note([PERSONAL], "test")).toBe("");
      await world.call("conversations", "setMemory", options);
      expect(await memory.note([PERSONAL], "test")).toContain(
        "user prefers Chinese",
      );
      const switched = await world.call<ConversationResults["setMemory"]>(
        "conversations",
        "setMemory",
        { enabled: false, provider: "everos", apiKey: "private-key" },
      );
      expect(switched.memory).toMatchObject({
        pending: 0,
        hasKey: true,
        enabled: false,
      });
      expect(statSync(join(world.dataDir, "everos.key")).mode & 0o777).toBe(
        0o600,
      );
      expect(
        JSON.stringify(
          section<MemorySettings>(world.client, "conversations", "memory"),
        ),
      ).not.toContain("private-key");
      expect(JSON.stringify(switched)).not.toContain("private-key");
      await world.call("conversations", "setMemory", { apiKey: "" });
      expect(memory.view().hasKey).toBe(false);
      await expect(
        world.call("conversations", "setMemory", { enabled: true }),
      ).rejects.toThrow();
    } finally {
      await world.stop();
    }
  },
  30_000,
);

it("calls Cloud v2 with explicit scopes, flushes after synchronous writes, and omits error details", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const request: typeof fetch = async (url, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer secret",
    );
    expect(init?.redirect).toBe("error");
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({
      data: { episodes: [{ episode: "local preference" }] },
    });
  };
  const signal = new AbortController().signal;
  const cloud = cloudMemory("secret", "user", signal, request);
  const receipt = await cloud.write("project-a", [
    { id: "msg", at: 1234, text: "test" },
  ]);
  expect(receipt).toBe("yuki-msg");
  await cloud.flush?.("project-a", String(receipt));
  expect(await cloud.read("project-a", "q", signal)).toBe("local preference");
  expect(requests.map((r) => r.url)).toEqual(
    ["add", "flush", "search"].map(
      (action) => `https://api.evermind.ai/api/v2/memory/${action}`,
    ),
  );
  expect(requests.map((r) => r.body.project_id)).toEqual([
    "project-a",
    "project-a",
    "project-a",
  ]);
  expect(requests[0]?.body).toMatchObject({
    async_mode: false,
    session_id: "yuki-msg",
    messages: [{ sender_id: "user", timestamp: 1234, content: "test" }],
  });
  expect(requests[2]?.body).toMatchObject({ user_id: "user", query: "q" });
  const failed = cloudMemory(
    "secret",
    "user",
    signal,
    async () => new Response("secret", { status: 401 }),
  );
  await expect(failed.read("project-a", "q", signal)).rejects.toThrow(
    "Memory service error",
  );
});

it("queues only references offline, rechecks on restart, and stops when disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  const generate = vi.fn(
    async () => "<observations>\n* Chinese\n</observations>",
  );
  let online = false;
  let original = true;
  const deps = {
    dir,
    settings,
    changed: () => {},
    available: () => (online ? ("ready" as const) : ("offline" as const)),
    generate,
    entry: (id: string) =>
      original
        ? { id, scope: PERSONAL, at: Date.now(), text: "private user input" }
        : undefined,
  };
  let memory = new LeaderMemory(deps);
  try {
    memory.configure({ enabled: true, agentId: "test" });
    memory.enqueue("1");
    memory.enqueue("1");
    expect(JSON.stringify([...state])).not.toContain("private user input");
    await memory.flush();
    expect(memory.view()).toMatchObject({ pending: 1, status: "offline" });
    memory.stop();
    online = true;
    original = false;
    memory = new LeaderMemory(deps);
    expect(memory.view().pending).toBe(1);
    await memory.flush();
    expect(memory.view().pending).toBe(0);
    expect(generate).not.toHaveBeenCalled();
    original = true;
    memory.enqueue("2");
    memory.configure({ enabled: false });
    await memory.flush();
    expect(generate).not.toHaveBeenCalled();
    memory.configure({ enabled: true });
    await memory.flush();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(memory.view().pending).toBe(0);
  } finally {
    memory.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("excludes commands and obvious credentials", () => {
  for (const text of [
    "/compact",
    "token = hidden",
    "sk-123456789abcdef",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "  ",
  ]) {
    expect(preferenceText(text)).toBe(false);
  }
});

it("only repeats the cloud flush after a partial failure and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-memory-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  const deps = {
    dir,
    settings,
    changed: () => {},
    available: () => "missing" as const,
    generate: async () => "",
    entry: (id: string) => ({
      id,
      scope: PERSONAL,
      at: 123,
      text: "Use Chinese",
    }),
  };
  const calls: string[] = [];
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) => {
      calls.push(String(url).split("/").pop() ?? "");
      return calls.length === 2
        ? new Response("failed", { status: 503 })
        : Response.json({ data: {} });
    });
  let memory = new LeaderMemory(deps);
  try {
    memory.configure({ enabled: true, provider: "everos", apiKey: "fake-key" });
    memory.enqueue("source");
    await memory.flush();
    expect(memory.view()).toMatchObject({ pending: 1, status: "failed" });
    memory.stop();
    memory = new LeaderMemory(deps);
    await memory.flush();
    expect(memory.view().pending).toBe(0);
    expect(calls).toEqual(["add", "flush", "flush"]);
  } finally {
    memory.stop();
    request.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
