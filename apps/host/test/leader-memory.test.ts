import { sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  MemorySettings,
  ConversationResults,
  ProjectResults,
  TaskResults,
  TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { assert, it, expect, vi } from "vitest";
import {
  LeaderMemory,
  PERSONAL,
  preferenceText,
  READ_CIRCUIT_COOLDOWN_MS,
} from "../src/memory";
import { Settings } from "../src/settings";
import { cloudMemory } from "../src/memory/provider";
import { World, runtimeOf, registryOf, section, until, refused } from "./world";

it.each(["claude", "codex"])(
  "keeps new Leader messages across independent restricted %s sessions, and keeps project scope separate",
  async (runtimeId) => {
    const calls: string[] = [];
    const observations: string[] = [];
    const allowObservation = Promise.withResolvers<void>();
    const runtime = runtimeOf(runtimeId, async (turn) => {
      if (turn.input.startsWith("You are a memory processor.")) {
        observations.push(turn.input);
        await allowObservation.promise;
        const facts: string[] = [];
        if (turn.input.includes("project-marker: squash here")) {
          facts.push("* A prefers squash");
        }
        if (turn.input.includes("Always use Chinese")) {
          facts.push("* user prefers Chinese");
        }
        turn.say(`<observations>\n${facts.join("\n")}\n</observations>`);
        return;
      }
      calls.push(turn.input);
      if (turn.input.startsWith("Reply with exactly")) {
        turn.say("YUKI_OK");
      } else {
        turn.say("done");
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Ada", runtimeId);
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const id = globalLeader.conversationId;
      await world.follow(`conversations.${id}`);
      expect(world.ops()).toContain("conversations.setMemory");
      const memory = world.host.product.memory;
      const flush = async (): Promise<void> => {
        await memory.flush();
        // A scheduled flush may already own the batch when flush() returns.
        await until(() => memory.view().pending === 0, "memory queue to drain");
      };
      const ask = async (
        conversationId: string,
        text: string,
      ): Promise<void> => {
        const sent = await world.send({ conversationId, text });
        const [response] = sent.replies;
        assert.isDefined(response);
        await world.settled(conversationId, response.id, "done");
      };
      const inspect = (conversationId: string, page = 1) =>
        world.call<ConversationResults["readMemory"]>(
          "conversations",
          "readMemory",
          { conversationId, page },
        );
      expect(memory.view().enabled).toBe(false);
      expect(await inspect(id)).toEqual({
        provider: "mastra",
        enabled: false,
        text: "",
        hasMore: false,
      });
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
      allowObservation.resolve();
      await flush();
      expect(memory.view()).toMatchObject({ status: "idle", pending: 0 });
      const [observer] = observations;
      expect(observer).toContain("Always use Chinese");
      expect(observer).not.toContain("before-enabled");
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      const projectChat = (await world.workerChat(project.id, agent.id)).id;
      // Personal memory meets the project's own in a project's historical main chat alone:
      // this chat is one, as the original API still could make (`conversations.create` with
      // `main`); no new one is made now, so the row is set where the old host kept the marker.
      world.host.store.run(
        "UPDATE conversation SET main = 1 WHERE id = ?",
        projectChat,
      );
      const first = await world.send({
        conversationId: projectChat,
        text: "project-marker: squash here",
      });
      const [reply] = first.replies;
      assert.isDefined(reply);
      await world.settled(reply.conversationId, reply.id, "done");
      expect(calls.at(-1)).toContain("user prefers Chinese");
      await flush();
      expect(memory.view().pending).toBe(0);
      // Local memory (Mastra) injects once on a fresh session; subsequent turns on the same live
      // session do not re-inject the full Past preferences block.
      await ask(projectChat, "What are the project rules?");
      expect(calls.at(-1)).not.toContain("Past preferences");
      expect(calls.at(-1)).not.toContain("A prefers squash");
      // Resetting the chat opens a fresh session, which injects the updated project + personal memory once.
      await world.call("conversations", "resetContext", {
        conversationId: projectChat,
      });
      await ask(projectChat, "Fresh session project rules?");
      // Let the observer finish between the reply and the prompt assertion.
      await flush();
      expect(calls.at(-1)).toContain("A prefers squash");
      expect(calls.at(-1)).toContain("user prefers Chinese");
      await ask(id, "What do I prefer?");
      await flush();
      expect(calls.at(-1)).toContain("What do I prefer?");
      expect(calls.at(-1)).not.toContain("A prefers squash");
      const worker = await world.agent("Worker", runtimeId);
      const workerChat = await world.workerChat(project.id, worker.id);
      const beforeRead = calls.length;
      const observationsBeforeRead = observations.length;
      const personal = await inspect(id);
      const saved = await inspect(projectChat);
      expect(personal.text).toContain("user prefers Chinese");
      expect(personal.text).not.toContain("A prefers squash");
      expect(saved.text).toContain("A prefers squash");
      expect(saved.text).not.toContain("user prefers Chinese");
      expect(calls).toHaveLength(beforeRead);
      expect(observations).toHaveLength(observationsBeforeRead);
      await refused(inspect(workerChat.id), "memory_scope");
      await refused(inspect(id, 0), "invalid_page");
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
          world.host.store.readValue(
            sqlText,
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
      const { session } = await world.call<
        TaskWorkspaceResults["sessionCreate"]
      >("taskWorkspace", "sessionCreate", {
        taskId: task.id,
        agentId: agent.id,
      });
      await world.follow(`conversations.${session.conversationId}`);
      const before = memory.view().pending;
      await ask(session.conversationId, "Temporary session preferences");
      expect(calls.at(-1)).not.toContain("A prefers squash");
      expect(calls.at(-1)).not.toContain("user prefers Chinese");
      expect(memory.view().pending).toBe(before);
      await refused(inspect(session.conversationId), "memory_scope");
      const taskChat = world.host.product.tasks.board.detail(
        task.id,
      )?.executionConversationId;
      assert.isDefined(taskChat);
      await refused(inspect(taskChat), "memory_scope");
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
      await refused(inspect(other.conversation.id), "memory_scope");
      await ask(other.conversation.id, "private");
      expect(memory.view().pending).toBe(pending);
      expect(calls.at(-1)).not.toContain("user prefers Chinese");
      await world.call("conversations", "setMemory", { enabled: false });
      expect(await inspect(id)).toEqual({ ...personal, enabled: false });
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
      const replaced = await world.call<ConversationResults["setMemory"]>(
        "conversations",
        "setMemory",
        { apiKey: "another-key" },
      );
      expect(replaced.memory.revision).not.toEqual(switched.memory.revision);
      expect(replaced.memory.hasKey).toBe(true);
      await world.call("conversations", "setMemory", { apiKey: "" });
      expect(memory.view().hasKey).toBe(false);
      await expect(
        world.call("conversations", "setMemory", { enabled: true }),
      ).rejects.toThrow();
    } finally {
      allowObservation.resolve();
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
  const receipt = await cloud.write(
    "project-a",
    [{ id: "msg", at: 1234, text: "test" }],
    signal,
  );
  expect(receipt).toEqual({
    kind: "pending_extraction",
    extractionId: "yuki-msg",
  });
  if (receipt.kind !== "pending_extraction") {
    throw new Error("Expected pending_extraction receipt");
  }
  await cloud.extract("project-a", receipt.extractionId, signal);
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

  // Search results with mismatched scope/app/owner metadata are filtered out,
  // and aborting the provider lifecycle signal cancels read() even when caller signal is active.
  const scoped = cloudMemory("secret", "user", signal, async () =>
    Response.json({
      data: {
        episodes: [
          { app_id: "yuki", project_id: "project-a", episode: "keep me" },
          { app_id: "yuki", project_id: "project-b", episode: "wrong project" },
          { app_id: "other", project_id: "project-a", episode: "wrong app" },
          {
            app_id: "yuki",
            project_id: "project-a",
            user_id: "other-user",
            episode: "wrong user",
          },
        ],
      },
    }),
  );
  expect(
    await scoped.read("project-a", "q", new AbortController().signal),
  ).toBe("keep me");
  const stopped = new AbortController();
  stopped.abort();
  const closed = cloudMemory("secret", "user", stopped.signal, request);
  await expect(
    closed.read("project-a", "q", new AbortController().signal),
  ).rejects.toThrow();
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
    warn: () => {},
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
    warn: () => {},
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

it("does not take a service key that is there and cannot be read for no key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-key-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  const warnings: string[] = [];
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
    warn: (line: string) => warnings.push(line),
  };
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ data: {} }));
  const said = () =>
    warnings.filter((line) => line.includes("could not be read")).length;
  let memory = new LeaderMemory(deps);
  try {
    memory.configure({ enabled: true, provider: "everos", apiKey: "demo-key" });
    memory.stop();

    // The key file is there and cannot be read: its place is taken by a directory.
    const key = join(dir, "everos.key");
    rmSync(key);
    mkdirSync(key);
    memory = new LeaderMemory(deps);
    // Not taken for no key: memory stays as it was set, and the key is still had.
    expect(memory.view()).toMatchObject({ enabled: true, hasKey: true });
    expect(said()).toBe(1);

    // What needs the key says that it could not be read. Nothing is sent, nothing is dropped.
    await expect(memory.inspect(PERSONAL, 1)).rejects.toThrow(
      "The service key could not be read",
    );
    memory.enqueue("source");
    await memory.flush();
    expect(memory.view()).toMatchObject({ status: "failed", pending: 1 });
    expect(request).not.toHaveBeenCalled();

    // Asked to be on again, that is what it says. Saving the same service again keeps the
    // key's place: neither turns a key that cannot be read into no key.
    expect(() => memory.configure({ enabled: true })).toThrow(
      "The service key could not be read",
    );
    memory.configure({ provider: "everos" });
    expect(memory.view()).toMatchObject({
      enabled: true,
      hasKey: true,
      provider: "everos",
    });
    expect(statSync(key).isDirectory()).toBe(true);
    // Said once for as long as the key cannot be read, not at each thing that needs it.
    expect(said()).toBe(1);

    // Readable again, the next thing that needs it reads it: no restart, nothing lost.
    rmSync(key, { recursive: true });
    writeFileSync(key, "demo-key", { mode: 0o600 });
    await memory.flush();
    expect(memory.view()).toMatchObject({ status: "idle", pending: 0 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(said()).toBe(1);

    // Gone before it could be read again is no key, as at a start that finds none: said so
    // once, memory is off, and what was not sent is kept.
    rmSync(key);
    mkdirSync(key);
    memory.stop();
    memory = new LeaderMemory(deps);
    expect(said()).toBe(2);
    rmdirSync(key);
    memory.enqueue("source");
    await memory.flush();
    expect(memory.view()).toMatchObject({
      status: "failed",
      hasKey: false,
      enabled: false,
      pending: 1,
    });
    await expect(memory.inspect(PERSONAL, 1)).rejects.toThrow(
      "Memory unavailable",
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toContain("memory is off until a key is given");
  } finally {
    memory.stop();
    request.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("pages through saved EverOS episodes without searching, writing, or mixing scopes", async () => {
  const signal = new AbortController().signal;
  const full = "policy ".repeat(850);
  const entry = {
    app_id: "yuki",
    project_id: "project-a",
    user_id: "owner",
    episode: full,
  };
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        data: {
          episodes: Array.from({ length: 20 }, (_, i) => ({
            ...entry,
            episode: String(i),
          })),
          total_count: 21,
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        data: { episodes: [entry], total_count: 21 },
      }),
    );
  const cloud = cloudMemory("test-key", "owner", signal, request);
  expect((await cloud.inspect("project-a", 1, signal)).hasMore).toBe(true);
  expect(await cloud.inspect("project-a", 2, signal)).toEqual({
    text: full,
    hasMore: false,
  });
  expect(request).toHaveBeenCalledTimes(2);
  const second = request.mock.calls[1];
  assert.isDefined(second);
  expect(second[0]).toBe("https://api.evermind.ai/api/v2/memory/get");
  expect(JSON.parse(String(second[1]?.body))).toEqual({
    app_id: "yuki",
    project_id: "project-a",
    user_id: "owner",
    memory_type: "episode",
    page: 2,
    page_size: 20,
  });
  for (const invalid of [
    { project_id: "personal" },
    { app_id: "other" },
    { user_id: "other" },
    { episode: null },
  ]) {
    request.mockResolvedValueOnce(
      Response.json({
        data: { episodes: [{ ...entry, ...invalid }], total_count: 1 },
      }),
    );
    await expect(cloud.inspect("project-a", 1, signal)).rejects.toThrow(
      "Invalid memory entry",
    );
  }
  request.mockResolvedValueOnce(Response.json({ data: { episodes: [] } }));
  await expect(cloud.inspect("project-a", 1, signal)).rejects.toThrow(
    "Invalid memory page",
  );
});

it("does not return a delayed personal memory page after the Leader chat changes", async () => {
  const world = await World.start({
    runtimes: registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("done");
      }),
    ),
  });
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    started.resolve();
    return response.promise;
  });
  try {
    const a = await world.agent("A");
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", {
      agentId: a.id,
    });
    const other = await world.freeChat("B");
    await world.call("conversations", "setMemory", {
      provider: "everos",
      enabled: false,
    });
    const read = () =>
      world.call("conversations", "readMemory", {
        conversationId: globalLeader.conversationId,
      });
    await refused(read(), "memory_unavailable");
    expect(request).not.toHaveBeenCalled();
    await world.call("conversations", "setMemory", {
      apiKey: "private-key",
      enabled: false,
    });
    const pending = refused(read(), "memory_scope");
    await started.promise;
    world.host.store.run(
      "UPDATE setting SET value = ? WHERE key = 'leader.globalChat'",
      JSON.stringify(other.conversation.id),
    );
    response.resolve(
      Response.json({
        data: {
          episodes: [
            { app_id: "yuki", project_id: "personal", episode: "Private" },
          ],
          total_count: 1,
        },
      }),
    );
    await pending;
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    response.resolve(Response.json({ data: { episodes: [], total_count: 0 } }));
    request.mockRestore();
    await world.stop();
  }
});

it("does not export old queued text with a new key after SQLite aborts the change", async () => {
  const w = await World.start({
    runtimes: registryOf(
      runtimeOf("codex", (turn) => {
        turn.say("done");
      }),
    ),
  });
  const settings = new Settings(w.host.store);
  const deps = {
    dir: w.dataDir,
    settings,
    changed: () => {},
    warn: () => {},
    available: () => "missing" as const,
    generate: async () => "",
    entry: (id: string) => ({
      id,
      scope: "personal",
      text: id === "fresh" ? "fresh-marker" : "previous-user-marker",
      at: 1,
    }),
  };
  let m: LeaderMemory | undefined;
  const requests: string[] = [];
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      const endpoint = url instanceof Request ? url.url : url.toString();
      if (endpoint.endsWith("/add")) {
        requests.push(
          new Headers(init?.headers).get("Authorization") + " " + init?.body,
        );
      }
      return Response.json({ data: {} });
    });
  try {
    // Legacy installations have no file selector in the settings row.
    settings.set("leader.memory", {
      provider: "everos",
      owner: "test-owner",
      enabled: true,
      revision: 1,
    });
    writeFileSync(join(w.dataDir, "everos.key"), "old-demo", { mode: 0o600 });
    m = new LeaderMemory(deps);
    m.enqueue("source");
    expect(m.view().pending).toBe(1);
    w.host.store.db.exec(
      "CREATE TRIGGER stop_update BEFORE UPDATE ON setting WHEN NEW.key='leader.memory' BEGIN SELECT RAISE(ABORT,'write failed'); END",
    );
    const active = m;
    expect(() =>
      active.configure({ apiKey: "next-demo", enabled: false }),
    ).toThrow("write failed");
    m.stop();
    // A crash before the commit could leave the inactive key in place.
    writeFileSync(join(w.dataDir, "everos.key.next"), "next-demo", {
      mode: 0o600,
    });
    m = new LeaderMemory(deps);
    await m.flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("old-demo");
    expect(requests[0]).toContain("previous-user-marker");
    expect(requests[0]).not.toContain("next-demo");
    w.host.store.db.exec("DROP TRIGGER stop_update");
    m.enqueue("old-pending");
    m.configure({ apiKey: "next-demo", enabled: true });
    m.stop();
    m = new LeaderMemory(deps);
    expect(m.view()).toMatchObject({ enabled: true, hasKey: true, pending: 0 });
    m.enqueue("fresh");
    await m.flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("next-demo");
    expect(requests[1]).toContain("fresh-marker");
    expect(requests[1]).not.toContain("previous-user-marker");
  } finally {
    m?.stop();
    await w.stop();
    mock.mockRestore();
  }
});

it.each(["archived", "restored", "archived during provider setup"])(
  "does not upload a queued message when the project is %s",
  async (state) => {
    const w = await World.start({
      runtimes: registryOf(
        runtimeOf("codex", (turn) => {
          turn.say("done");
        }),
      ),
    });
    const requests: string[] = [];
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        const endpoint = url instanceof Request ? url.url : url.toString();
        if (endpoint.endsWith("/add")) {
          requests.push(await new Response(init?.body).text());
        }
        return Response.json({ data: { episodes: [] } });
      });
    try {
      const agent = await w.agent("Leader", "codex");
      const { project } = await w.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: w.dataDir },
      );
      const chat = (await w.workerChat(project.id, agent.id)).id;
      // A project keeps a queued message only from its historical main chat: mark this chat
      // one, as the original send to the main chat would have left the row.
      w.host.store.run("UPDATE conversation SET main = 1 WHERE id = ?", chat);
      const m = w.host.product.memory;
      m.configure({ enabled: true, provider: "everos", apiKey: "demo" });
      await w.send({ conversationId: chat, text: "project-archive-marker" });
      expect(m.view().pending).toBe(1);
      if (state === "archived during provider setup") {
        const writing = m.flush();
        // Simulate a project changed outside this host's update handler.
        w.host.store.run(
          "UPDATE project SET archived = 1 WHERE id = ?",
          project.id,
        );
        await writing;
      } else {
        const archived = await w.call<ProjectResults["update"]>(
          "projects",
          "update",
          { projectId: project.id, archived: true },
        );
        expect(archived.project.archived).toBe(true);
        if (state === "restored") {
          await w.call("projects", "update", {
            projectId: project.id,
            archived: false,
          });
        }
        await m.flush();
      }
      expect(requests).toEqual([]);
      expect(m.view().pending).toBe(0);
    } finally {
      await w.stop();
      mock.mockRestore();
    }
  },
);

it("allows enabling SQLite raw log index independently with a stale missing agentId, bypasses preferenceText in SQLite note(), and isolates SQLite sync status from long-term memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-leader-mem-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  let changes = 0;
  const warnings: string[] = [];
  let failSync = false;
  const generate = vi.fn(async () => "YUKI_OK");
  const memory = new LeaderMemory({
    dir,
    settings,
    changed: () => {
      changes += 1;
    },
    warn: (line) => {
      warnings.push(line);
    },
    available: () => "missing",
    generate,
    entry: () => undefined,
    sqlite: {
      test: () => true,
      sync: () => {
        if (failSync) {
          throw new Error("sqlite disk locked");
        }
      },
      inspect: () => ({ text: "", hasMore: false }),
      note: (_scopes, query) => `sqlite-note:${query}`,
      onStateChange: () => {},
      stop: () => {},
    },
  });
  try {
    // Store a stale missing agentId first (as when a Mastra agent was removed)
    memory.configure({
      provider: "mastra",
      agentId: "deleted-agent",
      enabled: false,
    });
    // Enabling SQLite raw log index independently must succeed despite stale missing agentId
    const enabled = memory.configure({ logIndexEnabled: true });
    expect(enabled.provider).toBe("mastra");
    expect(enabled.enabled).toBe(false);
    expect(enabled.logIndex).toEqual({ enabled: true, status: "idle" });
    // Testing sqlite must succeed even if a stale agentId is passed, without calling generate()
    expect(await memory.test("sqlite", "deleted-agent", undefined)).toBe(true);
    expect(generate).not.toHaveBeenCalled();

    // note() for sqlite must not be blocked by preferenceText() (e.g. slash commands or secret-like words)
    expect(await memory.note([PERSONAL], "/compact")).toBe(
      "sqlite-note:/compact\n\n",
    );
    expect(await memory.note([PERSONAL], "token = abc")).toBe(
      "sqlite-note:token = abc\n\n",
    );

    // enqueue() must detect sync failure, set logIndex.status=failed without polluting long-term status, then recover
    const changesBefore = changes;
    failSync = true;
    memory.enqueue("msg-1");
    expect(memory.view().logIndex?.status).toBe("failed");
    expect(memory.view().status).toBe("idle");
    expect(changes).toBeGreaterThan(changesBefore);
    expect(warnings.some((w) => w.includes("sqlite disk locked"))).toBe(true);

    const changesWhileFailed = changes;
    failSync = false;
    memory.enqueue("msg-2");
    expect(memory.view().logIndex?.status).toBe("idle");
    expect(changes).toBeGreaterThan(changesWhileFailed);
  } finally {
    memory.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("migrates legacy stored SQLite config to long-term off + logIndex on, while preserving Mastra and EverOS configs", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-migrate-"));
  try {
    const makeMemory = (
      stored: Record<string, unknown>,
      onStateChange = vi.fn(),
    ) => {
      const state = new Map<string, unknown>([["leader.memory", stored]]);
      const settings = {
        get: (k: string) => state.get(k),
        set: (k: string, v: unknown) => {
          state.set(k, v);
        },
        transaction: <T>(work: () => T) => work(),
      };
      return {
        state,
        onStateChange,
        memory: new LeaderMemory({
          dir,
          settings,
          changed: () => {},
          warn: () => {},
          available: () => "ready",
          generate: async () => "YUKI_OK",
          entry: () => undefined,
          sqlite: {
            test: () => true,
            sync: () => {},
            inspect: () => ({ text: "", hasMore: false }),
            note: () => "",
            onStateChange,
            stop: () => {},
          },
        }),
      };
    };

    // 1. Legacy enabled SQLite -> long-term OFF (provider defaults to mastra, keeping agentId), logIndex ON
    const legacySqliteOn = makeMemory({
      keyFile: null,
      revision: 4,
      enabled: true,
      provider: "sqlite",
      agentId: "a1",
      owner: "yuki-owner-1",
    });
    expect(legacySqliteOn.memory.view()).toMatchObject({
      enabled: false,
      provider: "mastra",
      agentId: "a1",
      logIndex: { enabled: true, status: "idle" },
    });
    expect(legacySqliteOn.onStateChange).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        logIndex: { enabled: true, status: "idle" },
      }),
    );
    // Turning on Mastra afterward preserves the migrated logIndex: enabled = true
    const both = legacySqliteOn.memory.configure({ enabled: true });
    expect(both).toMatchObject({
      enabled: true,
      provider: "mastra",
      logIndex: { enabled: true, status: "idle" },
    });
    legacySqliteOn.memory.stop();

    // 2. Legacy disabled SQLite -> both OFF
    const legacySqliteOff = makeMemory({
      keyFile: null,
      revision: 2,
      enabled: false,
      provider: "sqlite",
      agentId: null,
      owner: "yuki-owner-2",
    });
    expect(legacySqliteOff.memory.view()).toMatchObject({
      enabled: false,
      provider: "mastra",
      logIndex: { enabled: false, status: "idle" },
    });
    legacySqliteOff.memory.stop();

    // 3. Legacy Mastra ON -> unchanged (long-term ON, logIndex OFF)
    const legacyMastra = makeMemory({
      keyFile: null,
      revision: 3,
      enabled: true,
      provider: "mastra",
      agentId: "a2",
      owner: "yuki-owner-3",
    });
    expect(legacyMastra.memory.view()).toMatchObject({
      enabled: true,
      provider: "mastra",
      agentId: "a2",
      logIndex: { enabled: false, status: "idle" },
    });
    legacyMastra.memory.stop();

    // 4. Legacy EverOS ON -> unchanged (long-term ON, logIndex OFF)
    writeFileSync(join(dir, "everos.key"), "secret-key-value", { mode: 0o600 });
    const legacyEveros = makeMemory({
      keyFile: "everos.key",
      revision: 5,
      enabled: true,
      provider: "everos",
      agentId: null,
      owner: "yuki-owner-4",
    });
    expect(legacyEveros.memory.view()).toMatchObject({
      enabled: true,
      provider: "everos",
      hasKey: true,
      logIndex: { enabled: false, status: "idle" },
    });
    legacyEveros.memory.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs long-term memory and SQLite raw log index in parallel without cross-interference on enqueue, note, inspect, or config switches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-parallel-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  let sqliteSyncCalls = 0;
  let sqliteFail = false;
  const onStateChange = vi.fn();
  const memory = new LeaderMemory({
    dir,
    settings,
    changed: () => {},
    warn: () => {},
    available: () => "ready",
    generate: async () =>
      "<observations>\n* Prefers terse logs\n</observations>",
    entry: (id) => ({
      id,
      scope: PERSONAL,
      at: Date.now(),
      text: `msg-${id}`,
    }),
    sqlite: {
      test: () => true,
      sync: () => {
        sqliteSyncCalls += 1;
        if (sqliteFail) {
          throw new Error("disk busy");
        }
      },
      inspect: (scope, page) => ({
        text: `sqlite-inspect:${scope}:p${page}`,
        hasMore: false,
      }),
      note: (scopes) => `[SQLite index for ${scopes.join(",")}]`,
      onStateChange,
      stop: () => {},
    },
  });
  try {
    // Enable both Mastra AND SQLite raw log index
    memory.configure({ enabled: true, provider: "mastra", agentId: "a1" });
    memory.configure({ logIndexEnabled: true });
    expect(memory.view()).toMatchObject({
      enabled: true,
      provider: "mastra",
      logIndex: { enabled: true, status: "idle" },
    });

    // Enqueue feeds BOTH SQLite sync and long-term queue even if SQLite sync fails
    sqliteFail = true;
    memory.enqueue("m1");
    expect(sqliteSyncCalls).toBe(1);
    expect(memory.view().logIndex?.status).toBe("failed");
    expect(memory.view().pending).toBe(1);
    expect(memory.view().status).toBe("idle");

    sqliteFail = false;
    await memory.flush();
    expect(memory.view().pending).toBe(0);

    // Fresh note combines both Mastra observations AND SQLite index; non-fresh skips both
    const freshNote = await memory.note([PERSONAL], "what do I prefer?", {
      fresh: true,
    });
    expect(freshNote).toContain("Prefers terse logs");
    expect(freshNote).toContain("[SQLite index for personal]");
    expect(await memory.note([PERSONAL], "follow up", { fresh: false })).toBe(
      "",
    );

    // Slash/secret query skips Mastra (preferenceText) while still returning SQLite index
    const cmdNote = await memory.note([PERSONAL], "/compact", { fresh: true });
    expect(cmdNote).not.toContain("Prefers terse logs");
    expect(cmdNote).toContain("[SQLite index for personal]");

    // inspect() supports explicit source selection for both backends
    const ltInspect = await memory.inspect(PERSONAL, 1, "long_term");
    expect(ltInspect.provider).toBe("mastra");
    expect(ltInspect.text).toContain("Prefers terse logs");
    const logInspect = await memory.inspect(PERSONAL, 1, "log_index");
    expect(logInspect.provider).toBe("sqlite");
    expect(logInspect.text).toBe("sqlite-inspect:personal:p1");

    // Switching long-term provider to EverOS does NOT turn off SQLite logIndex
    const switched = memory.configure({
      provider: "everos",
      apiKey: "demo-key",
      enabled: false,
    });
    expect(switched.provider).toBe("everos");
    expect(switched.enabled).toBe(false);
    expect(switched.logIndex?.enabled).toBe(true);

    // Toggling SQLite off preserves EverOS key and pending queue when EverOS is enabled
    memory.configure({ enabled: true });
    memory.enqueue("m2");
    expect(memory.view().pending).toBe(1);
    memory.configure({ logIndexEnabled: false });
    expect(memory.view()).toMatchObject({
      enabled: true,
      provider: "everos",
      hasKey: true,
      pending: 1,
      logIndex: { enabled: false, status: "idle" },
    });
  } finally {
    memory.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("trims long memory observations on newline boundaries and forwards user query in project_chat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-lines-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  const longLines = Array.from(
    { length: 80 },
    (_, idx) => `* line-${String(idx).padStart(2, "0")}: ${"x".repeat(60)}`,
  ).join("\n");
  const memory = new LeaderMemory({
    dir,
    settings,
    changed: () => {},
    warn: () => {},
    available: () => "ready",
    generate: async () => `<observations>\n${longLines}\n</observations>`,
    entry: (id) => ({
      id,
      scope: PERSONAL,
      at: Date.now(),
      text: "seed observations",
    }),
  });
  try {
    memory.configure({ enabled: true, provider: "mastra", agentId: "a1" });
    memory.enqueue("m1");
    await memory.flush();
    const note = await memory.note([PERSONAL], "hello");
    const jsonLine = expectPresent(note.split("\n")[1]);
    const parsed = JSON.parse(jsonLine) as { scope: string; text: string }[];
    const kept = expectPresent(parsed[0]).text;
    expect(kept.length).toBeLessThanOrEqual(4000);
    // Must begin on a complete line boundary, never mid-line.
    expect(kept.startsWith("* line-") || kept.startsWith("Date:")).toBe(true);
    expect(kept).toContain("* line-79:");
  } finally {
    memory.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  // EverOS project_chat forwards the user's message text as query instead of a hardcoded English string.
  const queries: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
    };
    if (String(url).endsWith("/search") && typeof body.query === "string") {
      queries.push(body.query);
    }
    return Response.json({
      data: { episodes: [{ episode: "use pnpm in this repo" }] },
    });
  }) as typeof fetch;
  const runtime = runtimeOf("claude", (turn) => {
    turn.say("ok");
  });
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    await world.call("conversations", "setMemory", {
      provider: "everos",
      apiKey: "test-key",
      enabled: true,
    });
    const agent = await world.agent("Ada", "claude");
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: world.dataDir },
    );
    const chat = await world.workerChat(project.id, agent.id);
    const sent = await world.send({
      conversationId: chat.id,
      text: "Check migration 0059 schema details",
    });
    await world.settled(chat.id, expectPresent(sent.replies[0]).id, "done");
    expect(queries).toContain("Check migration 0059 schema details");
  } finally {
    globalThis.fetch = originalFetch;
    await world.stop();
  }
}, 30_000);

it("opens a cooldown circuit breaker after 3 consecutive 2.5s read timeouts, skips stalls while preserving SQLite notes, and resets on probe recovery", async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "memory-breaker-"));
  const state = new Map<string, unknown>();
  const settings = {
    get: (k: string) => state.get(k),
    set: (k: string, v: unknown) => {
      state.set(k, v);
    },
    transaction: <T>(work: () => T) => work(),
  };
  let clock = 1_000_000;
  let mode: "hang" | "ok" = "hang";
  let fetchCalls = 0;
  const warnings: string[] = [];
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, init) => {
      fetchCalls += 1;
      if (mode === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted on timeout"));
            },
            { once: true },
          );
        });
      }
      return Response.json({
        data: { episodes: [{ episode: "Recovered cloud preference" }] },
      });
    });

  const memory = new LeaderMemory({
    dir,
    settings,
    changed: () => {},
    warn: (line) => {
      warnings.push(line);
    },
    available: () => "ready",
    generate: async () => "YUKI_OK",
    entry: () => undefined,
    now: () => clock,
    sqlite: {
      test: () => true,
      sync: () => {},
      inspect: () => ({ text: "", hasMore: false }),
      note: () => "[local-sqlite-ready]",
      onStateChange: () => {},
      stop: () => {},
    },
  });

  try {
    memory.configure({
      enabled: true,
      provider: "everos",
      apiKey: "breaker-key",
      logIndexEnabled: true,
    });

    const runTimedNote = async (query: string): Promise<string> => {
      const pending = memory.note([PERSONAL], query, { fresh: true });
      await vi.advanceTimersByTimeAsync(2600);
      clock += 2600;
      return pending;
    };

    // 3 consecutive 2.5s timeouts trip the circuit breaker and log once
    expect(await runTimedNote("turn 1")).toBe("[local-sqlite-ready]\n\n");
    expect(await runTimedNote("turn 2")).toBe("[local-sqlite-ready]\n\n");
    expect(await runTimedNote("turn 3")).toBe("[local-sqlite-ready]\n\n");
    expect(fetchCalls).toBe(3);
    expect(warnings.filter((w) => w.includes("pausing recall")).length).toBe(1);

    // Inside cooldown window: returns immediately without calling EverOS, while SQLite note still works
    clock += 5 * 60_000;
    const shortCircuited = await memory.note([PERSONAL], "turn 4");
    expect(shortCircuited).toBe("[local-sqlite-ready]\n\n");
    expect(fetchCalls).toBe(3);

    // Expire cooldown -> single-flight half-open probe: concurrent second caller skips stall; failed probe re-enters cooldown
    clock += READ_CIRCUIT_COOLDOWN_MS;
    const probeA = memory.note([PERSONAL], "probe timeout A", { fresh: true });
    const probeB = memory.note([PERSONAL], "probe timeout B", { fresh: true });
    expect(await probeB).toBe("[local-sqlite-ready]\n\n");
    await vi.advanceTimersByTimeAsync(2600);
    clock += 2600;
    expect(await probeA).toBe("[local-sqlite-ready]\n\n");
    expect(fetchCalls).toBe(4);
    clock += 60_000;
    expect(await memory.note([PERSONAL], "paused again")).toBe(
      "[local-sqlite-ready]\n\n",
    );
    expect(fetchCalls).toBe(4);

    // Expire cooldown again -> backend recovers; probe succeeds and resets timeout counter
    clock += READ_CIRCUIT_COOLDOWN_MS;
    mode = "ok";
    const recovered = await memory.note([PERSONAL], "probe success");
    expect(fetchCalls).toBe(5);
    expect(recovered).toContain("Recovered cloud preference");
    expect(recovered).toContain("Anchor relative dates");
    expect(recovered).toContain("never apply another project's notes");
    expect(recovered).toContain("[local-sqlite-ready]");

    // Because counter reset to 0 on success, 1 new timeout does NOT immediately re-open the circuit
    mode = "hang";
    expect(await runTimedNote("single blip")).toBe("[local-sqlite-ready]\n\n");
    expect(fetchCalls).toBe(6);
    mode = "ok";
    const afterSingleBlip = await memory.note([PERSONAL], "next turn");
    expect(fetchCalls).toBe(7);
    expect(afterSingleBlip).toContain("Recovered cloud preference");
  } finally {
    memory.stop();
    request.mockRestore();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
