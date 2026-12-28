/*
 * One agent as global Leader and as a task's executor (`ADR-0004`, `docs/project-leader.md`):
 * a project has no Leader of its own now, so two standings remain, and neither borrows from
 * another.
 *
 * - the global Leader's door is a free chat with a session of its own: what is said in the project
 *   is not known there, and what is said there is not known in the project;
 * - the project's chats share the agent's context in the project, and nothing of the door's;
 * - a task the agent executes runs in a task session of its own, in a worktree, told neither, and
 *   keeps its own stop, retry and report;
 * - nobody else is given the global Leader's view for being named in its door;
 * - the repository and task tools of management are the door's alone: a project's chats have
 *   none of them, and the door's reach is the projects it manages.
 *
 * The model is a script; what each of its turns is told is read back from the host.
 */
import { sqlNullableText, sqlText, rowOf } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  ConversationResults,
  ProjectView,
  TaskResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { section, until } from "./client";
import { toolsOf } from "./tools";
import { World, refused, registryOf, runtimeOf } from "./world";

/**
 * A model that does what it is told.
 *
 * - In a task's run: a prompt holding `HOLDTASK` works until it is stopped, once; then, and for
 *   every other run, it reports with finish_task what its prompt's `REPORT <status> <summary>`
 *   line says.
 * - In a chat: `CALL <tool> [json]` calls that tool and says what it answered; `RAW` says its
 *   whole prompt back; `TOOLS` says the tools its session was given; anything else is answered
 *   with `ok: <line>`.
 *
 * Every prompt it is given is kept, with whether it was a run's.
 */
function brain() {
  const prompts: { run: boolean; input: string }[] = [];
  let held = false;
  const turn = async (said: ScriptedTurn) => {
    const tools = expectPresent(await toolsOf(said));
    if ((await tools.names()).includes("finish_task")) {
      if (said.input.includes("ROLES-REPORT-77") && !said.options.launchArgs) {
        writeFileSync(join(said.options.cwd, "evidence.txt"), "Worker change");
      }
      prompts.push({ run: true, input: said.input });
      if (said.input.includes("HOLDTASK") && !held) {
        held = true;
        said.say("Working.");
        await new Promise<void>((resolve) => {
          said.signal.addEventListener("abort", () => {
            resolve();
          });
        });
        return;
      }
      const asked = /REPORT (in_review|blocked) (.+)/u.exec(said.input);
      if (asked === null) {
        throw new Error("a run's prompt says no REPORT line");
      }
      const reply = await tools.call("finish_task", {
        summary: expectPresent(asked[2]),
        status: asked[1],
      });
      said.say(reply.text);
      return;
    }
    prompts.push({ run: false, input: said.input });
    const last = said.input.trimEnd().split("\n").at(-1) ?? "";
    const call = /^CALL (\S+)(?: (.*))?$/u.exec(last);
    if (call !== null) {
      const reply = await tools.call(
        expectPresent(call[1]),
        call[2] === undefined ? {} : JSON.parse(call[2]),
      );
      said.say(reply.text);
      return;
    }
    if (last === "RAW") {
      said.say(said.input);
      return;
    }
    if (last === "TOOLS") {
      said.say((await tools.names()).sort().join("\n"));
      return;
    }
    said.say(`ok: ${last}`);
  };
  return { runtime: runtimeOf("claude", turn), prompts };
}

/** A repository with one commit on `main`. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        ...args,
      ],
      { encoding: "utf8" },
    );
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "First");
}

async function askIn(
  world: World,
  conversationId: string,
  text: string,
  mentions?: string[],
): Promise<string> {
  const sent = await world.send({
    conversationId,
    text,
    ...(mentions === undefined ? {} : { mentions }),
  });
  const reply = expectPresent(sent.replies.at(-1));
  await world.settled(conversationId, reply.id, "done");
  return (
    world.timeline(conversationId).find((row) => row.id === reply.id)?.text ??
    ""
  );
}

const CONVENTION = "CONVENTION-P-9c1 tabs, not spaces";
const DOOR_ONLY = "DOOR-ONLY-5e2 the launch is on Friday";

describe("one agent as global Leader and task executor", () => {
  let world: World;
  const model = brain();
  afterEach(async () => {
    await world?.stop();
  });

  it.each(["{", '{"name":"Luna","avatarSeed":42}'])(
    "preserves unreadable Leader profile %s",
    async (raw) => {
      world = await World.start({ runtimes: registryOf(model.runtime) });
      world.host.store.run(
        "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)",
        "leader.profile",
        raw,
        Date.now(),
      );
      await world.halt();
      world = await World.start({
        dataDir: world.dataDir,
        runtimes: registryOf(model.runtime),
      });
      expect(
        section(world.client, "conversations", "leaderProfile"),
      ).toBeNull();
      await refused(
        world.call("conversations", "setLeaderProfile", { name: "New" }),
        "leader_profile_unreadable",
      );
      expect(
        world.host.store.value(
          "SELECT value FROM setting WHERE key = ?",
          "leader.profile",
        ),
      ).toBe(raw);
    },
  );

  it("validates Leader profile boundaries before applying any changes", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const save = async (patch: Record<string, string>) =>
      world.call("conversations", "setLeaderProfile", patch);
    const name = "名".repeat(64);
    await save({ name });
    for (const invalid of [`${name}字`, "two\nlines"]) {
      await refused(save({ name: invalid }), "bad_request");
    }
    const prefix = "image:data:image/png;base64,";
    const atLimit = "iVBORw0KGgoA".padEnd(512 * 1024 - prefix.length, "A");
    await save({ avatarSeed: `${prefix}${atLimit}` });
    for (const data of ["A", "AAAA", `${atLimit}AAAA`]) {
      await refused(
        save({ name: "Lost", avatarSeed: `${prefix}${data}` }),
        "bad_request",
      );
    }
    expect(section(world.client, "conversations", "leaderProfile")).toEqual({
      name,
      avatarSeed: `${prefix}${atLimit}`,
    });
  });

  it("keeps the Leader profile across agent switches without changing the agents", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const profile = () =>
      section(world.client, "conversations", "leaderProfile");
    expect(world.ops()).toContain("conversations.setLeaderProfile");
    const defaults = { name: "", avatarSeed: "" };
    expect(profile()).toEqual(defaults);
    const save = async (patch: Record<string, string>) =>
      world.call("conversations", "setLeaderProfile", patch);
    const avatarSeed =
      "image:data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await save({ name: "  Luna  " });
    await save({ avatarSeed });
    const ada = await world.agent("Ada");
    const ben = await world.agent("Ben");
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: ada.id });
    await world.call("conversations", "switchGlobalLeader", {
      conversationId: globalLeader.conversationId,
      previousAgentId: ada.id,
      agentId: ben.id,
    });
    expect(profile()).toEqual({ name: "Luna", avatarSeed });
    expect(world.agents().find((a) => a.id === ben.id)).toMatchObject({
      name: "Ben",
      avatarSeed: null,
    });
    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(model.runtime),
    });
    expect(profile()).toEqual({ name: "Luna", avatarSeed });
    await refused(
      save({ name: "Lost", avatarSeed: "https://example.org" }),
      "bad_request",
    );
    expect(profile()).toEqual({ name: "Luna", avatarSeed });
    await save({ name: "  " });
    expect(profile()).toEqual({ name: "", avatarSeed });
    await save({ avatarSeed: "" });
    expect(profile()).toEqual(defaults);
  });

  it("applies global ADHD mode to new Leader, free, project, worker and workspace sessions", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      prompts.push(turn.options.appendSystemPrompt ?? "");
      if (turn.input.includes("REPORT in_review")) {
        const tools = await toolsOf(turn);
        assert.isDefined(tools);
        await tools.call("finish_task", {
          summary: "Done",
          status: "in_review",
        });
      }
      turn.say(turn.input);
    });
    world = await World.start({ runtimes: registryOf(runtime) });
    const agent = await world.agent("Ada");
    await world.call("agents", "update", {
      agentId: agent.id,
      instructions: "Keep my preset",
    });
    const path = join(world.dataDir, "repo");
    repository(path);
    const { project } = await world.project(path);
    const projectId = project.id;
    const check = (enabled: boolean) => {
      const prompt = prompts.shift();
      expect(prompt).toContain("Keep my preset");
      expect(prompt?.match(/i-have-adhd/gu) ?? []).toHaveLength(
        enabled ? 1 : 0,
      );
    };
    // A legacy project value must never override the global choice.
    world.host.store.run(
      "UPDATE project SET adhd_mode = 1 WHERE id = ?",
      projectId,
    );
    for (const adhdMode of [true, false]) {
      await world.call("conversations", "setSettings", { adhdMode });
      const chat = await world.workerChat(projectId, agent.id);
      expect(await askIn(world, chat.id, "RAW")).not.toContain("i-have-adhd");
      check(adhdMode);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId,
          tasks: [
            {
              title: `Check ${adhdMode}`,
              assignee: agent.id,
              description: "REPORT in_review Done",
            },
          ],
        },
      );
      assert.isDefined(tasks[0]);
      const taskId = tasks[0].id;
      await until(
        () =>
          world.host.product.tasks.board.find(taskId)?.status === "in_review",
        "the worker report",
      );
      check(adhdMode);
      if (!adhdMode) {
        continue;
      }
      const main = await world.legacyTopic(projectId, "Historical main");
      world.host.store.run(
        "UPDATE conversation SET main = 1, direct_agent_id = ? WHERE id = ?",
        agent.id,
        main.id,
      );
      await askIn(world, main.id, "main");
      check(true);
      const other = await world.project();
      const unrelated = await world.workerChat(other.project.id, agent.id);
      await askIn(world, unrelated.id, "other project");
      check(true);
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          agentIds: [agent.id],
          workspaceTask: { taskId },
        },
      );
      world.client.wire.subscribe(`conversations.${conversation.id}`);
      await askIn(world, conversation.id, "workspace");
      check(true);
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      await askIn(world, globalLeader.conversationId, "home");
      check(true);
      const { conversation: free } = await world.call<
        ConversationResults["create"]
      >("conversations", "create", { agentIds: [agent.id] });
      await world.follow(`conversations.${free.id}`);
      await askIn(world, free.id, "outside");
      check(true);
    }
  });

  it("launches named agents by ID and scopes their models to the selected chat or task", async () => {
    const base = brain().runtime;
    const opened: SessionOptions[] = [];
    const runtime: Runtime = {
      ...base,
      session: async (installation, options, context) => {
        opened.push(options);
        return base.session(installation, options, context);
      },
    };
    world = await World.start({ runtimes: registryOf(runtime) });
    const named = async (name: string, instructions: string) =>
      (
        await world.call<{ agent: { id: string } }>("agents", "create", {
          name,
          instructions,
          runtime: "claude",
          model: "claude:base",
        })
      ).agent.id;
    const a = await named("Ada", "AZURE-PRESET");
    const b = await named("Ben", "BRONZE-PRESET");
    const auto = (
      await world.call<{ agent: { id: string } }>("agents", "resolveRuntime", {
        runtime: "claude",
        model: "claude:base",
      })
    ).agent.id;
    expect(new Set([a, b, auto]).size).toBe(3);
    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(runtime),
    });
    expect(world.agents().find((agent) => agent.id === b)?.instructions).toBe(
      "BRONZE-PRESET",
    );
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: a });
    const id = globalLeader.conversationId;
    await world.follow(`conversations.${id}`);
    const path = join(world.dataDir, "named");
    repository(path);
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path },
    );
    const verify = (model: string, prompt: string, other: string) => {
      const options = opened.at(-1);
      expect(options?.model).toBe(model);
      expect(options?.appendSystemPrompt).toContain(prompt);
      expect(options?.appendSystemPrompt).not.toContain(other);
    };
    await askIn(world, id, "Hello");
    verify("base", "AZURE-PRESET", "BRONZE-PRESET");
    await world.call("conversations", "setModelOverride", {
      conversationId: id,
      agentId: a,
      model: "claude:home",
    });
    await askIn(world, id, "Home only");
    verify("home", "AZURE-PRESET", "BRONZE-PRESET");
    // The project's chat with its configured agent: the chat's model is the chat's own.
    const chat = await world.workerChat(project.id, b);
    await world.call("conversations", "setModelOverride", {
      conversationId: chat.id,
      agentId: b,
      model: "claude:chat",
    });
    const first = await world.send({ conversationId: chat.id, text: "Hello" });
    await world.settled(chat.id, expectPresent(first.replies[0]).id, "done");
    expect(first.replies[0]?.agentId).toBe(b);
    verify("chat", "BRONZE-PRESET", "AZURE-PRESET");
    await world.call("conversations", "setModelOverride", {
      conversationId: chat.id,
      agentId: b,
      model: null,
    });
    await askIn(world, chat.id, "Reset");
    verify("base", "BRONZE-PRESET", "AZURE-PRESET");
    const board = world.host.product.tasks.board;
    // Even with automatic dispatch enabled, only an explicit tier can draw a Worker.
    await world.call("tasks", "setSettings", {
      dispatchTiers: { simple: [{ runtime: "claude", model: "routed" }] },
    });
    for (const [title, selection, executor] of [
      ["Review", { assignee: a, model: "review" }, a],
      ["Ordinary", { assignee: a }, a],
      ["Check", { assignee: b }, b],
      ["By name", { assignee: "Ben", model: "quick" }, b],
      ["Proposer fallback", {}, a],
      ["Fresh", { runtime: "claude", model: "base" }, auto],
    ] as const) {
      const result = await askIn(
        world,
        id,
        `CALL draft_task ${JSON.stringify({
          project: project.id,
          title,
          goal: "REPORT in_review complete",
          acceptance: "done",
          ...selection,
        })}`,
      );
      expect(result).toMatch(/draft/iu);
      const draft = world
        .timeline(id)
        .find((row) => row.kind === "task_draft" && row.data.title === title);
      const { task } = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: id, messageId: draft?.id },
      );
      expect(task.assigneeAgentId).toBe(executor);
      expect(task.dispatch).toBeUndefined();
      await until(
        () => board.find(task.id)?.status === "in_review",
        `report from ${title}`,
      );
      if (title === "By name") {
        verify("quick", "BRONZE-PRESET", "AZURE-PRESET");
      } else if (title === "Review") {
        verify("review", "AZURE-PRESET", "BRONZE-PRESET");
      } else if (title === "Ordinary" || title === "Proposer fallback") {
        verify("base", "AZURE-PRESET", "BRONZE-PRESET");
      } else if (title === "Check") {
        verify("base", "BRONZE-PRESET", "AZURE-PRESET");
      } else {
        expect(opened.at(-1)?.model).toBe("base");
        expect(opened.at(-1)?.appendSystemPrompt ?? "").not.toMatch(
          /AZURE-PRESET|BRONZE-PRESET/u,
        );
      }
    }
    expect(world.agents().map((one) => one.model)).toEqual([
      "claude:base",
      "claude:base",
      "claude:base",
    ]);
    await world.call("agents", "update", {
      agentId: b,
      instructions: "UPDATED-PRESET",
    });
    await askIn(world, chat.id, "Again");
    verify("base", "UPDATED-PRESET", "BRONZE-PRESET");
  }, 30_000);

  it("dispatches temporary Workers with runtime overrides and task-only skills", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const resolve = async (model: string) =>
      (
        await world.call<{ agent: { id: string } }>(
          "agents",
          "resolveRuntime",
          { runtime: "claude", model },
        )
      ).agent.id;
    const home = await resolve("claude:home");
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: home });
    const path = join(world.dataDir, "worker");
    repository(path);
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path },
    );
    const id = globalLeader.conversationId;
    await world.follow(`conversations.${id}`);
    await world.call("conversations", "setLeaderInstructions", {
      instructions: "LEADER-ONLY-TEXT",
    });
    // leader.instructions is injected statically via appendSystemPrompt, not repeated in each user prompt.
    expect(await askIn(world, id, "RAW")).not.toContain("LEADER-ONLY-TEXT");
    const draft = (title: string, args: Record<string, unknown>) =>
      askIn(
        world,
        id,
        `CALL draft_task ${JSON.stringify({
          project: project.id,
          title,
          goal: "review",
          acceptance: "done",
          ...args,
        })}`,
      );
    expect(await draft("default", {})).toMatch(/draft/iu);
    expect(
      await draft("custom", {
        runtime: "claude",
        model: "special",
        thinkingLevel: "high",
        skills: ["code-review"],
      }),
    ).toMatch(/draft/iu);
    const rows = world.timeline(id).filter((row) => row.kind === "task_draft");
    expect(rows[0]?.data).toMatchObject({ assignee: home });
    const worker = world.agents().find((a) => a.model === "claude:special");
    expect(worker).toMatchObject({
      runtimeOnly: true,
      thinkingLevel: "high",
      instructions: "",
    });
    expect(rows[1]?.data).toMatchObject({
      assignee: worker?.id,
      description: expect.stringContaining("code-review"),
    });
    expect(JSON.stringify(rows[1]?.data)).not.toContain("LEADER-ONLY-TEXT");
    const { task } = await world.call<TaskResults["confirmDraft"]>(
      "tasks",
      "confirmDraft",
      {
        conversationId: id,
        messageId: expectPresent(rows[1]).id,
        edits: { status: "backlog" },
      },
    );
    expect(task.assigneeAgentId).toBe(worker?.id);
    expect(await draft("bad", { model: "special", assignee: home })).toContain(
      "either",
    );
    expect(
      await draft("mismatch", { runtime: "claude", model: "codex:wrong" }),
    ).toContain("runtime:modelId");
  });

  it("keeps the door, the project's context and the task's run apart, and gives the door's view to nobody else", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const ada = (await world.agent("Ada")).id;
    const cal = (await world.agent("Cal")).id;
    const repo = join(world.dataDir, "repo");
    repository(repo);
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path: repo },
    );
    const main = await world.workerChat(project.id, ada);
    const opened = await world.send({
      conversationId: main.id,
      text: `remember this: ${CONVENTION}`,
    });
    await world.settled(
      main.id,
      expectPresent(opened.replies.at(-1)).id,
      "done",
    );
    // The same agent's own global Leader chat.
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: ada });
    const doorId = globalLeader.conversationId;
    world.client.wire.subscribe(`conversations.${doorId}`);

    // What the latest turn in a chat was told, whole.
    const chatPrompt = () =>
      expectPresent(model.prompts.findLast((one) => !one.run)).input;

    // The door: the global Leader's view of every project, and none of what it knows in the
    // project's own chats.
    await askIn(world, doorId, `remember this: ${DOOR_ONLY}`);
    const inDoor = chatPrompt();
    expect(inDoor).toContain(DOOR_ONLY);
    expect(inDoor).toContain("[projects — you are the global Leader");
    expect(inDoor).not.toContain(CONVENTION);
    // The project's chat: none of the door's, and no management view of its own: a project has
    // no Leader to give one.
    await askIn(world, main.id, "RAW");
    const inProject = chatPrompt();
    expect(inProject).not.toContain(DOOR_ONLY);
    expect(inProject).not.toContain("[projects —");
    expect(inProject).not.toContain("[project tasks —");
    // Another chat of the project is the same session at work, so what it learned in the first
    // it simply has in the second (nothing is said over again); still nothing of the door's.
    const second = await world.legacyTopic(project.id, "Second");
    await askIn(world, second.id, "RAW", [ada]);
    const inSecond = chatPrompt();
    expect(inSecond).not.toContain(DOOR_ONLY);
    expect(inSecond).not.toContain(CONVENTION);
    expect(inSecond).not.toContain("[project tasks —");

    // Each conversation holds its own independent session: the door's, main's, second's, and
    // — below — the task's.
    const engine = world.host.product.engine;
    const sessionOf = (conversationId: string) =>
      engine.conversations.participant(conversationId, ada)?.sessionId;
    const doorSession = sessionOf(doorId);
    const mainSession = sessionOf(main.id);
    const secondSession = sessionOf(second.id);
    expect(doorSession).toBeDefined();
    expect(mainSession).toBeDefined();
    expect(secondSession).toBeDefined();
    expect(mainSession).not.toBe(doorSession);
    expect(secondSession).not.toBe(doorSession);
    expect(secondSession).not.toBe(mainSession);

    // A task it executes: a session of its own that is no chat's, a worktree of its own, and
    // told none of the three chats' words nor the door's line.
    const board = world.host.product.tasks.board;
    const task = await world.createTask({
      conversationId: main.id,
      tasks: [
        {
          title: "Ship it",
          assignee: ada,
          description: "REPORT in_review ROLES-REPORT-77 the work is done",
        },
      ],
    });
    await until(
      () => board.find(task.id)?.status === "in_review",
      "the task to report",
    );
    const detail = expectPresent(board.detail(task.id));
    const run = expectPresent(detail.runs.at(-1));
    const session = world.host.store.readOne(
      rowOf({
        task_id: sqlNullableText,
        conversation_id: sqlNullableText,
        project_id: sqlNullableText,
        cwd: sqlText,
      }),
      "SELECT task_id, conversation_id, project_id, cwd FROM session WHERE id = ?",
      run.sessionId,
    );
    // A task's session is its execution chat's, and no project context's.
    expect(session?.conversation_id).toBe(detail.executionConversationId);
    expect(session?.project_id).toBeNull();
    expect(
      world.host.store.value(
        "SELECT task_id FROM conversation WHERE id = ?",
        expectPresent(session?.conversation_id),
      ),
    ).toBe(task.id);
    expect([doorSession, mainSession, secondSession]).not.toContain(
      run.sessionId,
    );
    expect(detail.workspace.mode).toBe("worktree");
    const evidence = join(expectPresent(session).cwd, "evidence.txt");
    expect(readFileSync(evidence, "utf8")).toBe("Worker change");
    // Global Leader stays in pure-dispatch mode without inspect_repository.
    expect(await askIn(world, doorId, "TOOLS")).not.toContain(
      "inspect_repository",
    );
    expect(detail.workspace.path).not.toBe(repo);
    const runPrompt = expectPresent(
      model.prompts.findLast((one) => one.run),
    ).input;
    for (const word of [
      CONVENTION,
      DOOR_ONLY,
      "[project tasks —",
      "[projects —",
    ]) {
      expect(runPrompt).not.toContain(word);
    }
    expect(
      board
        .activity(task.id)
        .some((entry) => entry.body?.includes("ROLES-REPORT-77")),
    ).toBe(true);
    expect(
      world.host.product.engine.timeline
        .after(main.id, 0)
        .some((row) => row.data.event === "task_result"),
    ).toBe(false);

    // Stop and retry are the run's own: a run stopped is interrupted, and the task runs again
    // and reports.
    const held = await world.createTask({
      conversationId: main.id,
      tasks: [
        {
          title: "Hold",
          assignee: ada,
          description: "HOLDTASK REPORT in_review ROLES-REPORT-88 tried again",
        },
      ],
    });
    const newest = () =>
      expectPresent(expectPresent(board.detail(held.id)).runs.at(-1));
    await until(() => newest().status === "running", "the run to be under way");
    await world.call("tasks", "interrupt", {
      taskId: held.id,
      runId: newest().id,
    });
    await until(
      () => newest().status === "interrupted",
      "the run to be interrupted",
    );
    await world.call("tasks", "rerun", { taskId: held.id });
    await until(
      () => board.find(held.id)?.status === "in_review",
      "the second run to report",
    );
    expect(expectPresent(board.detail(held.id)).runs).toHaveLength(2);
    expect(
      world.host.product.engine.timeline
        .after(main.id, 0)
        .filter((row) => row.data.event === "task_result"),
    ).toHaveLength(0);

    // The door's line says what the project holds, once it holds something: a task waiting for
    // acceptance, and the person's inbox row for it. No project chat is told any of it.
    await askIn(world, second.id, "RAW", [ada]);
    expect(chatPrompt()).not.toContain("[project tasks —");
    expect(chatPrompt()).not.toContain("ROLES-REPORT-77");
    await askIn(world, doorId, "RAW");
    const doorAfter = expectPresent(chatPrompt().split("\n")[0]);
    expect(doorAfter).toContain(`"${project.name}": 2 open`);
    expect(doorAfter).not.toContain("default runtime");
    expect(doorAfter).toContain("2 awaiting acceptance");

    // Nobody else can so much as be woken in the door: a free chat is with one agent, and naming
    // another there is refused. So no worker borrows the global Leader's view by being asked
    // there; elsewhere, a worker that asks for a Leader's view is refused (leader-tasks.test.ts).
    await refused(
      world.send({
        conversationId: doorId,
        text: "and you?",
        mentions: [cal],
      }),
      "not_addressable_here",
    );
  }, 60_000);

  it("confines the global Leader's repository and task tools to the projects it manages, and gives a project's chats none of them", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const ada = (await world.agent("Ada")).id;
    const create = async (name: string) => {
      const path = join(world.dataDir, name);
      repository(path);
      const { project } = await world.call<{ project: ProjectView }>(
        "projects",
        "create",
        { path },
      );
      return project;
    };
    const p = await create("first");
    const q = await create("second");
    const chat = await world.workerChat(p.id, ada);
    const path = join(world.dataDir, "first");

    // A chat of the project: an agent at work in it, not a management turn. Neither project chats
    // nor the global Leader mount inspect_repository, and "leading" is a scope nobody has here.
    expect(await askIn(world, chat.id, "TOOLS")).not.toContain(
      "inspect_repository",
    );
    expect(
      await askIn(
        world,
        chat.id,
        'CALL list_tasks {"scope":"leading","view":"open"}',
      ),
    ).toContain("a project has no Leader of its own");
    // Its own project's tasks it reads as ever, and proposes work as ever.
    const local = await askIn(
      world,
      chat.id,
      'CALL list_tasks {"scope":"project","view":"open"}',
    );
    expect(local).not.toContain("a project has no Leader of its own");
    expect(
      await askIn(
        world,
        chat.id,
        'CALL draft_task {"title":"local","goal":"check","acceptance":"done"}',
      ),
    ).toMatch(/draft/iu);

    // The global Leader, in the chat that is its door: pure-dispatch mode without inspect_repository,
    // lists active projects and directories, and accesses projectless tasks while refusing archived projects.
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: ada });
    await world.follow(`conversations.${globalLeader.conversationId}`);
    const door = globalLeader.conversationId;
    expect(await askIn(world, door, "TOOLS")).not.toContain(
      "inspect_repository",
    );
    const extraPath = join(world.dataDir, "extra-dir");
    repository(extraPath);
    await world.call("projects", "addDirectory", {
      projectId: p.id,
      path: extraPath,
    });
    const listedProjects = await askIn(world, door, "CALL list_projects {}");
    expect(listedProjects).toContain(`directories: ${path}, ${extraPath}`);
    expect(listedProjects).not.toContain(p.id);

    // A project put away is none of the door's to touch: archived tasks return an explicit archived error.
    const other = await world.createTask({
      projectId: q.id,
      status: "backlog",
      tasks: [{ title: "private", assignee: ada }],
    });
    expect(other.status).toBe("backlog");
    await world.call("projects", "update", {
      projectId: q.id,
      archived: true,
    });
    const archivedRead = await askIn(
      world,
      door,
      `CALL get_task {"task":"${other.id}"}`,
    );
    expect(archivedRead).toContain(`Project "${q.name}" is archived`);
    expect(archivedRead).not.toContain("only the global Leader manages any");
    expect(
      await askIn(
        world,
        door,
        `CALL draft_task {"title":"test","goal":"check","acceptance":"done","project":"${q.id}"}`,
      ),
    ).toContain("is archived; call list_projects to choose an active project");

    // A worker in a project's chat asks nobody: asking belongs to the global Leader alone.
    const worker = await world.workerChat(p.id, (await world.agent("Cal")).id);
    expect(
      await askIn(
        world,
        worker.id,
        `CALL request_agent {"project":"${q.id}","agent":"${ada}","kind":"consult","text":"test"}`,
      ),
    ).toContain("only the global Leader asks");
  }, 60_000);

  it("tells each kind of chat what its agent is, and restricts only the global Leader's door", async () => {
    const opened: { cwd: string; system: string; options: SessionOptions }[] =
      [];
    const base = runtimeOf("claude", (said) => {
      said.say("ok");
    });
    const recording: Runtime = {
      ...base,
      session: async (installation, options: SessionOptions, context) => {
        opened.push({
          cwd: options.cwd,
          options,
          system: options.appendSystemPrompt ?? "",
        });
        return base.session(installation, options, context);
      },
    };
    world = await World.start({ runtimes: registryOf(recording) });
    const ada = (await world.agent("Ada")).id;
    const cal = (await world.agent("Cal")).id;
    const repo = join(world.dataDir, "repo-delegate");
    repository(repo);
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path: repo },
    );

    // 1. A project's direct chat: an agent working in the project,
    //    with the ordinary run of the tools — no Leader's restrictions, no Leader's standing.
    const projectChat = await world.workerChat(project.id, ada);
    await askIn(world, projectChat.id, "hello project");
    const projectSystem = expectPresent(opened.at(-1)).system;
    expect(projectSystem).toContain(
      "You are an agent working in this project; the global Leader coordinates projects.",
    );
    expect(projectSystem).not.toContain("Never edit or run commands");
    expect(expectPresent(opened.at(-1)).options.launchArgs).toBeUndefined();
    expect(projectSystem).not.toContain("dispatch a Worker via draft_task");

    // 2. Another agent's own chat in the same project: the same standing, the same freedom.
    const workerChat = await world.workerChat(project.id, cal);
    await askIn(world, workerChat.id, "hello worker");
    expect(expectPresent(opened.at(-1)).options.launchArgs).toBeUndefined();
    expect(expectPresent(opened.at(-1)).system).toContain(
      "You are an agent working in this project; the global Leader coordinates projects.",
    );
    expect(expectPresent(opened.at(-1)).system).not.toContain(
      "Never edit or run commands",
    );

    // 3. A historical topic: the agent was named, and the project has no Leader of its own.
    //    Multi-member project topics include the @Name guidance only once (no duplicate wording).
    const history = await world.legacyTopic(project.id, "History");
    const dee = (await world.agent("Dee")).id;
    await askIn(world, history.id, "hello topic", [ada]);
    await askIn(world, history.id, "hello topic again", [dee]);
    const topicSystem = expectPresent(opened.at(-1)).system;
    expect(topicSystem).toContain("The project has no Leader of its own");
    expect(
      topicSystem.match(/start a line of your reply with @/gu),
    ).toHaveLength(1);
    expect(topicSystem).not.toContain('scope "leading"');
    expect(expectPresent(opened.at(-1)).options.launchArgs).toBeUndefined();

    // 4. The global Leader's door chat: pure-dispatch role, progressive disclosure, and
    //    static leader.instructions via appendSystemPrompt (reloaded on idle release).
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: ada });
    world.client.wire.subscribe(`conversations.${globalLeader.conversationId}`);
    await world.call("conversations", "setLeaderInstructions", {
      instructions: "CUSTOM-LEADER-RULE-V1",
    });
    await askIn(world, globalLeader.conversationId, "hello global leader");
    const globalLeaderSystem = expectPresent(opened.at(-1)).system;
    expect(globalLeaderSystem).toContain(
      "You are the global Leader across projects.",
    );
    expect(globalLeaderSystem).toContain(
      "Never edit files, run commands, or read project repository files",
    );
    expect(globalLeaderSystem).toContain("locate_task_session");
    expect(globalLeaderSystem).toContain("CUSTOM-LEADER-RULE-V1");
    expect(globalLeaderSystem).not.toContain("inspect_repository");
    expect(globalLeaderSystem).not.toContain("even if only one exists");
    const door = expectPresent(opened.at(-1)).options;
    expect(door.launchArgs).toContain("--restricted");
    expect(door.disallowedTools).toEqual(
      expect.arrayContaining(["Bash", "Read", "Edit", "Write", "Agent"]),
    );

    // Updating leader.instructions while idle releases the live door process so the next turn picks it up immediately.
    const opensBeforeUpdate = opened.length;
    await world.call("conversations", "setLeaderInstructions", {
      instructions: "CUSTOM-LEADER-RULE-V2",
    });
    await askIn(world, globalLeader.conversationId, "hello after update");
    expect(opened.length).toBeGreaterThan(opensBeforeUpdate);
    expect(expectPresent(opened.at(-1)).system).toContain(
      "CUSTOM-LEADER-RULE-V2",
    );
    expect(expectPresent(opened.at(-1)).system).not.toContain(
      "CUSTOM-LEADER-RULE-V1",
    );

    // 5. An ordinary free chat (not the door): neither the standing nor the restrictions.
    const { conversation: freeChat } = await world.call<{
      conversation: { id: string };
    }>("conversations", "create", { agentIds: [cal] });
    world.client.wire.subscribe(`conversations.${freeChat.id}`);
    await askIn(world, freeChat.id, "hello free chat");
    const freeSystem = expectPresent(opened.at(-1)).system;
    expect(freeSystem).not.toContain("global Leader across projects");
    expect(freeSystem).not.toContain("CUSTOM-LEADER-RULE");
    expect(freeSystem).not.toContain('scope "leading"');
    expect(expectPresent(opened.at(-1)).options.launchArgs).toBeUndefined();
    expect(globalLeaderSystem).toContain("Use request_agent with `project`");
    expect(globalLeaderSystem).toContain("list_host_runtimes");
  }, 60_000);
});
