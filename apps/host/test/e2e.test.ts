/*
 * The host end to end, as a page uses it: what it offers, an agent and a project, and a
 * conversation on them (the harness is `./world`).
 */
import {
  sqlNullableText,
  sqlNumber,
  rowOf,
  sqlText,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  AgentRuntimeInfo,
  AgentResults,
  ConversationResults,
  ConversationSummary,
  ProjectArgs,
  ProjectResults,
  SessionHistoryResult,
  TimelineSection,
} from "@yuki/client-contracts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { section, until } from "./client";
import {
  CLAUDE,
  WAITING,
  World,
  gated,
  refused,
  registryOf,
  runtimeOf,
} from "./world";

describe("a group of several directories", () => {
  it("says which directories it works in, and tells its members where each of them is", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push(turn.input);
          turn.say("Both are here.");
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      for (const name of ["web", "api"]) {
        mkdirSync(join(world.dataDir, name), { recursive: true });
      }
      const web = (await world.project(join(world.dataDir, "web"))).project;
      // The second directory is one of the same project's: a project may work in several, and a
      // directory of it may be another project's too.
      const { directory } = await world.call<ProjectResults["addDirectory"]>(
        "projects",
        "addDirectory",
        { projectId: web.id, path: join(world.dataDir, "api") },
      );
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: web.id,
          directoryIds: [expectPresent(web.primaryDirectoryId), directory.id],
          agentIds: [ada.id],
        },
      );
      world.client.wire.subscribe(`conversations.${conversation.id}`);
      // The project keeps its directory order independently of the workspace links.
      expect(conversation).toMatchObject({
        projectId: web.id,
        projectIds: [web.id],
        directoryIds: [web.primaryDirectoryId, directory.id],
        name: ada.name,
        stewardId: ada.id,
      });
      const expected = [web.primaryDirectoryId, directory.id];
      await until(
        () =>
          section<{ directoryIds?: string[] }>(
            world.client,
            `conversations.${conversation.id}`,
            "info",
          )?.directoryIds?.length === 2,
        "the conversation's own facts",
      );
      expect(
        section<{ directoryIds?: string[] }>(
          world.client,
          `conversations.${conversation.id}`,
          "info",
        ),
      ).toMatchObject({ projectId: web.id, directoryIds: expected });
      expect(
        world.conversations().find((one) => one.id === conversation.id)
          ?.directoryIds,
      ).toEqual(expected);

      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Where are they?",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      // What it is told of them comes first: which they are, and where each is.
      expect(told[0]).toContain("[Project workspace: ");
      expect(told[0]).not.toContain("Your session starts in the first");
      expect(told[0]).toContain(`- web — ${web.path}`);
      expect(told[0]).toContain(`- api — ${directory.path}`);

      // A group of one says nothing of projects: its session starts where the work is.
      const one = await world.chat("Bob", "claude");
      const second = await world.send({
        conversationId: one.conversation.id,
        text: "Where is it?",
      });
      expect(second.replies).toHaveLength(1);
      await world.settled(
        one.conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      expect(told[1]).not.toContain("[Project workspace:");
      expect(
        world.conversations().find((each) => each.id === one.conversation.id)
          ?.projectIds,
      ).toEqual([one.project.project.id]);
    } finally {
      await world.stop();
    }
  });
});

describe("what the host offers", () => {
  it("says hello with what it has, and only that", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const ops = world.client.state().ops;
      for (const op of [
        "agents.create",
        "agents.update",
        "agents.delete",
        "agents.runtimes",
        "projects.create",
        // Added from a page, as orca adds a repository: a directory that is there, or one made.
        "projects.add",
        "projects.createFresh",
        "projects.update",
        // A project's directories: a place has an identity of its own, and a project works in as
        // many of them as it is given, in its own order.
        "projects.addDirectory",
        "projects.removeDirectory",
        "projects.reorderDirectories",
        "projects.setPrimaryDirectory",
        "projects.files",
        "conversations.create",
        "conversations.send",
        "conversations.stop",
        "conversations.history",
        // The files a message carries (`attachments.ts`): a chunk at a time, taken back while a
        // draft has them, and read back as a picture.
        "conversations.attach",
        "conversations.unattach",
        "conversations.attachment",
        "sessions.resync",
        "sessions.history",
        "sessions.image",
        "places.list",
        "places.search",
        // The task board: made, moved, linked, written to, put away, and run (stopped and started
        // again by hand).
        "tasks.create",
        "tasks.update",
        "tasks.delete",
        "tasks.link",
        "tasks.setParent",
        "tasks.list",
        "tasks.archive",
        "tasks.unarchive",
        "tasks.addDependency",
        "tasks.removeDependency",
        "tasks.setSettings",
        "tasks.workspaceFor",
        "tasks.interrupt",
        "tasks.rerun",
        // An agent's proposal, and the user's two answers to it.
        "tasks.confirmDraft",
        "tasks.discardDraft",
        // The files a comment carries, as a message's are.
        "tasks.attach",
        "tasks.unattach",
        "tasks.attachment",
        "tasks.usage",
        "usage.refreshPricing",
      ]) {
        expect(ops, op).toContain(op);
      }
      // What this host does not have is not offered, so a client leaves the place for it empty.
      for (const op of [
        "plugins.update",
        "routines.run",
        "captain.direct",
        "sessions.prompt",
        "providers.save",
      ]) {
        expect(ops, op).not.toContain(op);
      }

      // The lists come with hello, so a page draws before it asks.
      expect(Object.keys(world.client.state().targets)).toEqual(
        expect.arrayContaining([
          "agents",
          "conversations",
          "machines",
          "projects",
          "tasks",
        ]),
      );
      expect(
        Object.keys(world.client.state().targets).some((target) =>
          target.startsWith("sessions."),
        ),
      ).toBe(false);
      expect(world.agents()).toEqual([]);
      const machines = section<{ kind: string; status: string }[]>(
        world.client,
        "machines",
        "list",
      );
      expect(machines).toEqual([
        expect.objectContaining({ kind: "primary", status: "online" }),
      ]);

      // The runtimes the machine has, as a page lists them: the one oar's registry holds, and the
      // rest as not installed.
      const { runtimes } = await world.call<AgentResults["runtimes"]>(
        "agents",
        "runtimes",
        {},
      );
      const asListed = Object.fromEntries(
        runtimes.map((info: AgentRuntimeInfo) => [
          info.id,
          [info.status, info.label],
        ]),
      );
      expect(asListed).toEqual({
        claude: ["available", "Claude Code"],
        codex: ["missing", "codex"],
        opencode: ["missing", "opencode"],
        pi: ["missing", "pi"],
        antigravity: ["missing", "antigravity"],
        grok: ["missing", "grok"],
        qwen: ["missing", "qwen"],
        cursor: ["missing", "cursor"],
        vibe: ["missing", "vibe"],
        bottega: ["missing", "bottega"],
        codebuddy: ["missing", "codebuddy"],
        devin: ["missing", "devin"],
        dsh: ["missing", "dsh"],
        factory: ["missing", "factory"],
        kimi: ["missing", "kimi"],
        muse: ["missing", "muse"],
        qoder: ["missing", "qoder"],
      });

      // An unknown call is an error naming it, not a hang.
      await expect(world.call("tasks", "noSuchOp", {})).rejects.toThrow(
        /unknown op: tasks\.noSuchOp/u,
      );
    } finally {
      await world.stop();
    }
  });

  it("keeps custom avatars, the runtime default and their history across restarts", async () => {
    const runtimes = registryOf(CLAUDE);
    let world = await World.start({ runtimes });
    try {
      const { id: agentId } = await world.agent("Ada");
      const picture = "image:data:image/png;base64,AAEC";
      const history: string[] = [];
      for (const avatarSeed of ["char:Z", "pattern:8", picture, "runtime:"]) {
        await world.call("agents", "update", { agentId, avatarSeed });
        history.unshift(avatarSeed);
        await world.call("agents", "update", {
          agentId,
          instructions: `Step ${history.length}`,
        });
        await world.halt();
        world = await World.start({ runtimes, dataDir: world.dataDir });
        expect(
          world.agents().find((agent) => agent.id === agentId),
        ).toMatchObject({
          avatarSeed,
          avatarSeeds: history,
        });
      }
    } finally {
      await world.stop();
    }
  });

  it("makes an agent with a home, and a project from a directory", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const created = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        {
          name: "Ada",
          runtime: "claude",
          instructions: "Be brief.",
        },
      );
      const agent = created.agent;
      expect(agent).toMatchObject({
        name: "Ada",
        runtime: "claude",
        model: null,
        thinkingLevel: null,
        status: "idle",
        plugins: [],
        instructions: "Be brief.",
      });
      expect(agent.machineId).not.toBeNull();
      expect(agent.home).toBe(join(world.host.dataDir, "agents", agent.id));
      expect(agent.homeProjectId).not.toBe("");
      // Its own directory is a project, named for it.
      expect(world.projects()).toEqual([
        expect.objectContaining({
          id: agent.homeProjectId,
          kind: "agent_home",
          ownerAgentId: agent.id,
          name: "Ada",
          path: agent.home,
          archived: false,
        }),
      ]);

      const { project, existed } = await world.project();
      expect(existed).toBe(false);
      expect(project).toMatchObject({
        path: world.dataDir,
        kind: "project",
        machineId: agent.machineId,
      });
      expect(project.name).not.toBe("");
      expect(await world.project()).toMatchObject({
        existed: true,
        project: { id: project.id },
      });
      expect(world.projects()).toHaveLength(2);
      // A project's files, relative to its directory and shallow first: files, never the
      // directories themselves, nor what a project holds without being it.
      const site = join(world.dataDir, "site");
      mkdirSync(join(site, "src", "deep"), { recursive: true });
      mkdirSync(join(site, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(site, "readme.md"), "x");
      writeFileSync(join(site, "src", "main.ts"), "x");
      writeFileSync(join(site, "src", "deep", "main.ts"), "x");
      writeFileSync(join(site, "node_modules", "pkg", "index.js"), "x");
      const code = await world.project(site);
      const files = await world.call<ProjectResults["files"]>(
        "projects",
        "files",
        { projectId: code.project.id },
      );
      expect(files).toEqual({
        files: ["readme.md", "src/main.ts", "src/deep/main.ts"],
        truncated: false,
      });
      const few = await world.call<ProjectResults["files"]>(
        "projects",
        "files",
        { projectId: code.project.id, limit: 2 },
      );
      expect(few).toEqual({
        files: ["readme.md", "src/main.ts"],
        truncated: true,
      });
      const renamed = await world.call<ProjectResults["update"]>(
        "projects",
        "update",
        {
          projectId: project.id,
          name: "Scratch",
        } satisfies ProjectArgs["update"],
      );
      expect(renamed.project.name).toBe("Scratch");

      // The fixture has one machine and rejects per-agent plugin assignments.
      await refused(
        world.call("agents", "create", { name: "Eta", runtime: "eta" }),
        "unknown_runtime",
      );
      await refused(
        world.call("agents", "create", { name: "Pi", runtime: "pi" }),
        "unknown_runtime",
      );
      await refused(
        world.call("agents", "create", { name: "ada", runtime: "claude" }),
        "name_taken",
      );
      await refused(
        world.call("agents", "create", {
          name: "Wrong",
          runtime: "claude",
          model: "codex:o3",
        }),
        "model_mismatch",
      );
      await refused(
        world.call("agents", "create", {
          name: "Plug",
          runtime: "claude",
          plugins: ["x"],
        }),
        "no_plugins",
      );
      await refused(
        world.call("agents", "create", {
          name: "Far",
          runtime: "claude",
          machineId: "another-machine",
        }),
        "unknown_machine",
      );
      await refused(
        world.call("agents", "create", {
          name: "Level",
          runtime: "claude",
          thinkingLevel: "ultra-max",
        }),
        "unknown_level",
      );
      await refused(
        world.call("agents", "create", { runtime: "claude" }),
        "name_required",
      );
      await refused(
        world.call("agents", "create", {
          name: "No Runtime",
          runtime: "acp.unknown",
        }),
        "unknown_runtime",
      );
      expect(world.agents()).toHaveLength(1);

      // An edit keeps its directory named for it.
      const edited = await world.call<AgentResults["update"]>(
        "agents",
        "update",
        {
          agentId: agent.id,
          name: "Ada Lovelace",
          model: "claude:sonnet",
        },
      );
      expect(edited.agent).toMatchObject({
        name: "Ada Lovelace",
        model: "claude:sonnet",
      });
      expect(world.projects()).toContainEqual(
        expect.objectContaining({
          id: agent.homeProjectId,
          name: "Ada Lovelace",
        }),
      );
    } finally {
      await world.stop();
    }
  });
});

describe("a conversation", () => {
  it("runs a reply on the runtime, and keeps what it thought, did and said", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const { agent, conversation } = await world.chat();
      // An unnamed direct chat starts with its agent's name.
      expect(conversation).toMatchObject({
        name: agent.name,
        kind: "group",
        stewardId: agent.id,
        archived: false,
        lastSeq: 0,
      });
      expect(conversation.participants).toEqual([
        expect.objectContaining({
          agentId: agent.id,
          status: "idle",
          sessionId: null,
          lastSeq: 0,
        }),
      ]);

      const sent = await world.send({
        conversationId: conversation.id,
        text: "hello",
        clientId: "c1",
      });
      expect(sent.nobody).toBe(false);
      expect(sent.joined).toEqual([]);
      expect(sent.message).toMatchObject({
        id: "c1",
        author: "user",
        text: "hello",
        seq: 1,
        status: "done",
      });
      expect(sent.message.data).toMatchObject({ woke: [agent.id], joined: [] });
      expect(sent.replies).toHaveLength(1);
      const reply = expectPresent(sent.replies[0]);
      expect(reply).toMatchObject({
        agentId: agent.id,
        status: "queued",
        seq: 2,
        replyToId: "c1",
        rootMessageId: "c1",
        author: "agent",
        text: "",
      });

      const row = await world.settled(conversation.id, reply.id, "done");
      expect(row.text).toBe("Here is what I found.");
      expect(row.thinking).toBe("Let me look.");
      expect(row.revision).toBeGreaterThan(reply.revision);
      // The answer is the row's text; what came before it is the process, the calls among it.
      const process = row.data.process as {
        type: string;
        id?: string;
        text?: string;
      }[];
      expect(process).toEqual([
        { type: "thinking", text: "Let me look." },
        { type: "tool", id: expect.any(String) },
      ]);
      const activity = row.data.activity as {
        id: string;
        name: string;
        input: unknown;
        output?: string;
        status: string;
      }[];
      expect(activity).toEqual([
        {
          id: expectPresent(process[1]).id,
          name: "Bash",
          input: { command: "ls" },
          output: "a.txt\nb.txt",
          status: "completed",
        },
      ]);

      // The member points at the session that answered, has been shown the timeline, and the
      // agent is idle again.
      const sessionId = await world.session(conversation.id, agent.id);
      await until(
        () => world.agents()[0]?.status === "idle",
        "the agent to be idle",
      );
      // It has been shown the timeline up to and including the reply row it is writing.
      expect(world.members(conversation.id)[0]).toMatchObject({
        sessionId,
        status: "idle",
        lastSeq: 2,
      });
      expect(world.core(sessionId)).toMatchObject({
        session: sessionId,
        cwd: world.dataDir,
        running: false,
      });

      // What the session heard and said, in order: the briefing, the call, its result, the answer.
      const transcript = world.transcript(sessionId);
      expect(
        transcript.map((entry) => [entry.seq, entry.message.role]),
      ).toEqual([
        [1, "user"],
        [2, "assistant"],
        [3, "toolResult"],
        [4, "assistant"],
      ]);
      // The row says where the run starts in the session: before the briefing it began with.
      expect(row.data.runFrom).toBe(0);
      expect(
        (expectPresent(transcript[0]).message as { content: unknown }).content,
      ).toBe("[conversation: hello]\nthe user says:\nhello");
      const call = expectPresent(transcript[1]).message as {
        content: { type: string }[];
        stopReason: string;
      };
      // Its thought and its call are one message, ended by the call.
      expect(call.content.map((part) => part.type)).toEqual([
        "thinking",
        "toolCall",
      ]);
      expect(call.stopReason).toBe("toolUse");
      expect(expectPresent(transcript[2]).message).toMatchObject({
        role: "toolResult",
        toolName: "Bash",
        isError: false,
      });
      const answer = expectPresent(transcript[3]).message as {
        content: unknown;
        stopReason: string;
      };
      expect(answer.content).toEqual([
        { type: "text", text: "Here is what I found." },
      ]);
      expect(answer.stopReason).toBe("stop");
    } finally {
      await world.stop();
    }
  });

  it("streams what the runtime says while the reply works", async () => {
    const gate = gated();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", gate.turn)),
    });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      const replyId = expectPresent(replies[0]).id;

      await until(
        () => world.row(conversation.id, replyId)?.status === "working",
        "the reply to be working",
      );
      const sessionId = await world.session(conversation.id, agent.id);
      await until(
        () => world.core(sessionId)?.streaming?.role === "assistant",
        "the streamed message",
      );
      const core = expectPresent(world.core(sessionId));
      expect(core.running).toBe(true);
      expect((core.streaming as { content: unknown }).content).toEqual([
        { type: "text", text: "Working" },
      ]);
      // The row says where the run starts in the session, so the page reads the run from there.
      expect(world.row(conversation.id, replyId)).toMatchObject({
        status: "working",
        data: { runFrom: 0 },
      });
      expect(world.agents()[0]?.status).toBe("working");
      expect(world.members(conversation.id)[0]).toMatchObject({
        status: "working",
        activeReplyId: replyId,
      });

      gate.release();
      const row = await world.settled(conversation.id, replyId, "done");
      expect(row.text).toBe("Working done.");
      await until(
        () => world.core(sessionId)?.running === false,
        "the session to be idle",
      );
      expect(world.core(sessionId)?.streaming).toBeUndefined();
      // What streamed is now a committed row, sent once.
      expect(world.transcript(sessionId)).toHaveLength(2);
    } finally {
      await world.stop();
    }
  });

  it("stops a reply that is running, and one still waiting for its turn", async () => {
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
    });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "go",
      });
      const replyId = expectPresent(replies[0]).id;
      await until(
        () => world.row(conversation.id, replyId)?.status === "working",
        "the reply to be working",
      );
      const sessionId = await world.session(conversation.id, agent.id);
      const { stopped } = await world.call<ConversationResults["stop"]>(
        "conversations",
        "stop",
        {
          conversationId: conversation.id,
          messageId: replyId,
        },
      );
      expect(stopped.map((row) => [row.id, row.status])).toEqual([
        [replyId, "stopping"],
      ]);
      // What it said before the stop is the row's text.
      const row = await world.settled(conversation.id, replyId, "stopped");
      expect(row.text).toBe("so far");
      await until(
        () => world.core(sessionId)?.running === false,
        "the session to be idle",
      );

      // Stopping a conversation stops every reply in it: one running is told to stop, and one
      // still waiting for its turn ends at once, before a turn of its own.
      const third = await world.send({
        conversationId: conversation.id,
        text: "once more",
      });
      await world.settled(
        conversation.id,
        expectPresent(third.replies[0]).id,
        "working",
      );
      const fourth = await world.send({
        conversationId: conversation.id,
        text: "and then",
        // A send joins the reply in flight unless it asks to wait.
        mode: "queue",
      });
      expect(fourth.replies[0]?.status).toBe("queued");
      const ended = await world.call<ConversationResults["stop"]>(
        "conversations",
        "stop",
        {
          conversationId: conversation.id,
        },
      );
      expect(ended.stopped.map((row) => [row.id, row.status])).toEqual([
        [expectPresent(third.replies[0]).id, "stopping"],
        [expectPresent(fourth.replies[0]).id, "stopped"],
      ]);
      await world.settled(
        conversation.id,
        expectPresent(third.replies[0]).id,
        "stopped",
      );
      expect(
        world.row(conversation.id, expectPresent(fourth.replies[0]).id),
      ).toMatchObject({
        status: "stopped",
        text: "",
      });
    } finally {
      await world.stop();
    }
  });

  it("starts every member over with an empty context when asked, and not while a reply runs", async () => {
    const gate = gated();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", gate.turn)),
    });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await until(
        () =>
          world.row(conversation.id, expectPresent(replies[0]).id)?.status ===
          "working",
        "the reply to be working",
      );
      // The run holds its session: the context cannot start over under it.
      await refused(
        world.call("conversations", "resetContext", {
          conversationId: conversation.id,
        }),
        "busy",
      );
      gate.release();
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      const first = await world.session(conversation.id, agent.id);

      // Cleared: the session that held the context is gone, and the member holds none until it
      // next wakes. The agent shares what it learned with the project's other chats, so the
      // clearing is said to reach all of them, and names the ones it did.
      expect(
        await world.call<{ cleared: number; conversations: string[] }>(
          "conversations",
          "resetContext",
          { conversationId: conversation.id, scope: "project" },
        ),
      ).toEqual({ cleared: 1, conversations: [conversation.id] });
      await until(
        () => world.members(conversation.id)[0]?.sessionId === null,
        "the member to hold no session",
      );
      await expect(
        world.call("sessions", "resync", { session: first }),
      ).rejects.toThrow(/no session is/u);
      // What was said in the conversation is still there, followed by a context_cleared divider,
      // and the member's lastSeq advances to the divider so the next session starts clean.
      const afterClear = world.timeline(conversation.id);
      expect(afterClear.map((row) => row.text)).toEqual([
        "hello",
        "Working done.",
        "Context cleared. New session.",
      ]);
      const divider = expectPresent(afterClear[2]);
      expect(divider).toMatchObject({
        kind: "system",
        author: "system",
        data: {
          event: "context_cleared",
        },
      });
      expect(world.members(conversation.id)[0]?.lastSeq).toBe(divider.seq);

      // The next wake opens a new session, told only what was said after the clearing, with no
      // fresh-session replay of earlier messages.
      const again = await world.send({
        conversationId: conversation.id,
        text: "again",
      });
      await world.settled(
        conversation.id,
        expectPresent(again.replies[0]).id,
        "done",
      );
      const second = await world.session(conversation.id, agent.id);
      expect(second).not.toBe(first);
      const briefing = world
        .transcript(second)
        .find((entry) => entry.message.role === "user");
      const promptText = String(
        (briefing?.message as { content?: unknown }).content,
      );
      // Clearing the context leaves the title derived from the first message.
      expect(promptText).toBe("[conversation: hello]\nthe user says:\nagain");
      expect(
        world.transcript(second).map((entry) => entry.message.role),
      ).toEqual(["user", "assistant"]);
      expect(
        await world.call<{ cleared: number }>("conversations", "resetContext", {
          conversationId: conversation.id,
          scope: "project",
        }),
      ).toEqual({ cleared: 1, conversations: [conversation.id] });
    } finally {
      await world.stop();
    }
  });

  it("rewinds to a user message: drops what came after, edits the text, and re-runs", async () => {
    const inputs: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("Working done.");
        }),
      ),
    });
    try {
      // A project's chats share what the agent learned, so a message is not run again from one
      // of them (`shared_context`): a rewind is a free chat's.
      const { agent, conversation } = await world.freeChat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "first prompt",
        mentions: [agent.id],
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const second = await world.send({
        conversationId: conversation.id,
        text: "second prompt",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      const before = await world.session(conversation.id, agent.id);
      expect(world.timeline(conversation.id).map((row) => row.text)).toEqual([
        "first prompt",
        "Working done.",
        "second prompt",
        "Working done.",
      ]);

      const rewound = await world.call<ConversationResults["send"]>(
        "conversations",
        "rewind",
        {
          conversationId: conversation.id,
          messageId: first.message.id,
          text: "edited first",
        },
      );
      expect(rewound.message.text).toBe("edited first");
      expect(rewound.message.mentions).toEqual([]);
      expect(rewound.replies).toHaveLength(1);
      await world.settled(
        conversation.id,
        expectPresent(rewound.replies[0]).id,
        "done",
      );
      expect(world.timeline(conversation.id).map((row) => row.text)).toEqual([
        "edited first",
        "Working done.",
      ]);
      const after = await world.session(conversation.id, agent.id);
      expect(after).not.toBe(before);
      // The new session was told the edited prompt, not the dropped second turn.
      expect(inputs.at(-1)).toContain("edited first");
      expect(inputs.at(-1)).not.toContain("second prompt");
    } finally {
      await world.stop();
    }
  });

  it("rewinds to a message after its own reply, and the new session is told that reply", async () => {
    const inputs: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("Working done.");
        }),
      ),
    });
    try {
      // A project's chats share what the agent learned, so a message is not run again from one
      // of them (`shared_context`): a rewind is a free chat's.
      const { agent, conversation } = await world.freeChat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "first prompt",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const second = await world.send({
        conversationId: conversation.id,
        text: "second prompt",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      const before = await world.session(conversation.id, agent.id);

      // Rewound to a message the agent had already answered once: its reply is kept, and the new
      // session is told it, or the conversation reads as the user talking to itself.
      const rewound = await world.call<ConversationResults["send"]>(
        "conversations",
        "rewind",
        {
          conversationId: conversation.id,
          messageId: second.message.id,
          text: "second prompt, again",
        },
      );
      await world.settled(
        conversation.id,
        expectPresent(rewound.replies[0]).id,
        "done",
      );
      expect(world.timeline(conversation.id).map((row) => row.text)).toEqual([
        "first prompt",
        "Working done.",
        "second prompt, again",
        "Working done.",
      ]);
      const after = await world.session(conversation.id, agent.id);
      expect(after).not.toBe(before);
      const told = expectPresent(inputs.at(-1));
      expect(told).toContain("first prompt");
      expect(told).toContain("Ada:\nWorking done.");
      expect(told).toContain("Every message of this conversation is below");
      expect(told).not.toContain("Ada is still writing a reply.");
      expect(told).toContain("second prompt, again");
    } finally {
      await world.stop();
    }
  });

  it("is told the conversation again when the agent is put on another runtime", async () => {
    const told: { runtime: string; input: string }[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push({ runtime: "claude", input: turn.input });
          turn.say("Answered on Claude.");
        }),
        runtimeOf("cursor", (turn) => {
          told.push({ runtime: "cursor", input: turn.input });
          turn.say("Answered on Cursor.");
        }),
      ),
    });
    try {
      const agent = await world.agent("Ada", "cursor");
      const project = await world.project(world.dataDir);
      const conversation = await world.workerChat(project.project.id, agent.id);
      const one = await world.send({
        conversationId: conversation.id,
        text: "what is this project?",
      });
      await world.settled(
        conversation.id,
        expectPresent(one.replies[0]).id,
        "done",
      );
      const two = await world.send({
        conversationId: conversation.id,
        text: "and where are its tests?",
      });
      await world.settled(
        conversation.id,
        expectPresent(two.replies[0]).id,
        "done",
      );
      const before = await world.session(conversation.id, agent.id);
      expect(told.map((turn) => turn.runtime)).toEqual(["cursor", "cursor"]);

      // Settings puts the same agent on another CLI: what it held starts over on it, and its next
      // session is told the conversation again.
      await world.call("agents", "update", {
        agentId: agent.id,
        runtime: "claude",
      });
      // Each project chat holds its own independent session; retiring the agent resets `last_seq`
      // to 0 so the next CLI session receives the conversation history cleanly.
      expect(
        world.host.store.readOne(
          rowOf({ session_id: sqlNullableText, last_seq: sqlNumber }),
          "SELECT session_id, last_seq FROM participant WHERE conversation_id = ? AND agent_id = ?",
          conversation.id,
          agent.id,
        ),
      ).toEqual({
        session_id: null,
        last_seq: 0,
      });
      await expect(
        world.call("sessions", "resync", { session: before }),
      ).rejects.toThrow(/no session is/u);

      const three = await world.send({
        conversationId: conversation.id,
        text: "carry on from there",
      });
      await world.settled(
        conversation.id,
        expectPresent(three.replies[0]).id,
        "done",
      );
      const after = await world.session(conversation.id, agent.id);
      expect(after).not.toBe(before);
      // The new CLI's first turn: the conversation it never saw, its own answers among it.
      const first = expectPresent(told.at(-1));
      expect(first.runtime).toBe("claude");
      expect(first.input).toContain("what is this project?");
      expect(first.input).toContain("and where are its tests?");
      expect(first.input).toContain("Ada:\nAnswered on Cursor.");
      expect(first.input).toContain(
        "Every message of this conversation is below",
      );
      expect(first.input).toContain("carry on from there");
    } finally {
      await world.stop();
    }
  });

  it("never frames a mid-turn steer as a fresh session even when last_seq was reset to 0", async () => {
    const steered: string[] = [];
    let inTurn = false;
    const gate = gated();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          inTurn = true;
          await gate.turn(turn);
          steered.push(...turn.steered);
        }),
      ),
    });
    try {
      const { conversation, agent } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "start working",
      });
      await until(
        () =>
          inTurn &&
          world.row(conversation.id, expectPresent(first.replies[0]).id)
            ?.status === "working",
        "the first reply working",
      );
      // Simulate `#replace` resetting last_seq to 0 while the turn is running.
      world.host.store.run(
        "UPDATE participant SET last_seq = 0 WHERE conversation_id = ? AND agent_id = ?",
        conversation.id,
        agent.id,
      );
      await world.send({
        conversationId: conversation.id,
        text: "also check edge cases",
        mode: "steer",
      });
      gate.release();
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      expect(steered).toHaveLength(1);
      expect(steered[0]).toContain("also check edge cases");
      expect(steered[0]).not.toContain("The conversation so far:");
      expect(steered[0]).not.toContain("holds none of the conversation below");
    } finally {
      await world.stop();
    }
  });

  it("queues a message behind the reply in flight, in the order they came", async () => {
    const inputs: string[] = [];
    const gate = gated();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          inputs.push(turn.input);
          await gate.turn(turn);
        }),
      ),
    });
    try {
      const { conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "first",
      });
      await until(
        () =>
          world.row(conversation.id, expectPresent(first.replies[0]).id)
            ?.status === "working",
        "the first reply working",
      );
      const second = await world.send({
        conversationId: conversation.id,
        text: "second",
        clientId: "same-every-time",
        // Explicit queue: omitted mode now steers a turn in flight (ADR-0001).
        mode: "queue",
      });

      // The message is in the conversation now, under the reply still being written, and its own
      // reply waits for the lane.
      expect(second.message.seq).toBe(3);
      expect(second.replies[0]).toMatchObject({ status: "queued", seq: 4 });
      expect(world.members(conversation.id)[0]).toMatchObject({
        status: "working",
        activeReplyId: expectPresent(first.replies[0]).id,
      });

      // A retry with the same `clientId` is the same message, and wakes nobody twice.
      const retried = await world.send({
        conversationId: conversation.id,
        text: "second",
        clientId: "same-every-time",
      });
      expect(retried.message.id).toBe(second.message.id);
      expect(retried.replies.map((row) => row.id)).toEqual(
        second.replies.map((row) => row.id),
      );
      expect(world.timeline(conversation.id)).toHaveLength(4);
      gate.release();

      const one = await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const two = await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      expect([one.seq, two.seq]).toEqual([2, 4]);
      expect(
        world.timeline(conversation.id).map((row) => [row.seq, row.author]),
      ).toEqual([
        [1, "user"],
        [2, "agent"],
        [3, "user"],
        [4, "agent"],
      ]);
      // The second turn was told only what it had not seen: its own first reply is not news.
      expect(inputs).toHaveLength(2);
      // The runtime accepted this queued message directly.
      expect(inputs[1]).toBe("second");
    } finally {
      await world.stop();
    }
  });

  it("puts a steer into the reply in flight", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turn.say("started");
          await new Promise<void>((resolve) => {
            const check = (): void => {
              if (turn.steered.length > 0) {
                resolve();
              } else {
                setTimeout(check, 10);
              }
            };
            check();
          });
          turn.say(` and took: ${turn.steered.join(", ")}`);
        }),
      ),
    });
    try {
      const { agent, conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "first",
      });
      await until(
        () =>
          world.row(conversation.id, expectPresent(first.replies[0]).id)
            ?.status === "working",
        "the first reply working",
      );

      const sessionId = await world.session(conversation.id, agent.id);
      await until(
        () => world.core(sessionId)?.streaming?.role === "assistant",
        "the first words before steering",
      );
      // Omitted mode defaults to steer (ADR-0001).
      const steered = await world.send({
        conversationId: conversation.id,
        text: "and also this",
      });
      // It joined the turn: no reply of its own.
      expect(steered.replies).toEqual([]);
      expect(steered.joined).toEqual([agent.id]);
      expect(steered.message.data).toMatchObject({
        joined: [agent.id],
        woke: [],
      });
      expect(steered.nobody).toBe(false);

      const row = await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      // The chat is named after its first message by then (`conversations/title.ts`), and what
      // the session is told names the chat as it is now.
      const named = expectPresent(
        world.conversations().find((one) => one.id === conversation.id),
      ).name;
      expect(row.text).toBe(
        ` and took: [conversation: ${named}]\nthe user says:\nand also this`,
      );
      // The original words precede the steer on the same reply.
      expect(row.data.process).toEqual([
        { type: "text", text: "started" },
        { type: "steer" },
      ]);
      await until(
        () => world.core(sessionId)?.running === false,
        "the session to finish the steered reply",
      );
      expect(
        world.transcript(sessionId).map((entry) => entry.message.role),
      ).toEqual(["user", "assistant", "user", "assistant"]);
    } finally {
      await world.stop();
    }
  });

  it("wakes by a name in a reply an agent that can work in the project, though it was never named in the chat", async () => {
    const ada = runtimeOf("claude", (turn) => {
      if (turn.input.includes("the user says:\nstart")) {
        turn.say("@Bob: please look into this.\nI asked Bob.");
      } else {
        turn.say("Ada here.");
      }
    });
    const world = await World.start({ runtimes: registryOf(ada) });
    try {
      const first = await world.agent("Ada");
      const second = await world.agent("Bob");
      const { project } = await world.project();
      const conversation = await world.legacyTopic(
        project.id,
        undefined,
        undefined,
        [first.id],
      );
      // Historical topics have no project default runtime: messages name an agent with @.
      expect(conversation.stewardId).toBeNull();

      const sent = await world.send({
        conversationId: conversation.id,
        text: "start",
        mentions: [first.id],
      });
      expect(sent.replies.map((row) => row.agentId)).toEqual([first.id]);
      expect(sent.message.mentions).toEqual([first.id]);
      await world.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );

      // A project's chat has no members: whoever can work in the project can be named, by the
      // person and by an agent's reply alike (`docs/project-leader.md` §1.1). Bob's turn is in
      // the chat he was named in.
      await until(
        () =>
          world
            .timeline(conversation.id)
            .some((row) => row.agentId === second.id),
        "Bob to be woken",
      );
      const bobs = expectPresent(
        world
          .timeline(conversation.id)
          .find((row) => row.agentId === second.id),
      );
      await world.settled(conversation.id, bobs.id, "done");
      const adas = expectPresent(
        world.row(conversation.id, expectPresent(sent.replies[0]).id),
      );
      expect(adas.mentions).toEqual([second.id]);

      // Naming nobody in a historical topic is refused with leader_required.
      await refused(
        world.send({
          conversationId: conversation.id,
          text: "plain",
        }),
        "leader_required",
      );
    } finally {
      await world.stop();
    }
  });

  it("where several took part: a name wakes only who it names, nobody's name goes to the Leader, and nobody answers nobody", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          // An agent brings another in by naming it in its reply.
          turn.say(
            turn.input.includes("bring Bob in")
              ? "Sure.\n@Bob: your turn."
              : "Here.",
          );
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      const { project } = await world.project();
      const conversation = await world.legacyTopic(
        project.id,
        undefined,
        undefined,
        [ada.id],
      );
      const leaderOf = () =>
        world.conversations().find((one) => one.id === conversation.id)
          ?.stewardId;
      expect(leaderOf()).toBeNull();
      // A second agent recorded as having taken part changes nothing about who answers.
      await world.call<ConversationResults["invite"]>(
        "conversations",
        "invite",
        {
          conversationId: conversation.id,
          agentId: bob.id,
        },
      );
      expect(leaderOf()).toBeNull();

      // @Bob wakes Bob alone, and keeps who was named on the row.
      const named = await world.send({
        conversationId: conversation.id,
        text: "@Bob, look at this",
        mentions: [bob.id],
      });
      expect(named.replies.map((row) => row.agentId)).toEqual([bob.id]);
      expect(named.message.mentions).toEqual([bob.id]);
      await world.settled(
        conversation.id,
        expectPresent(named.replies[0]).id,
        "done",
      );
      expect(
        world
          .timeline(conversation.id)
          .some((row) => row.author === "agent" && row.agentId === ada.id),
      ).toBe(false);

      // setSteward is refused on a project chat.
      await refused(
        world.call("conversations", "setSteward", {
          conversationId: conversation.id,
          agentId: bob.id,
        }),
        "leader_is_project_wide",
      );

      // A name in an agent's reply wakes who it names, and nobody else.
      const bringing = await world.send({
        conversationId: conversation.id,
        text: "bring Bob in",
        mentions: [ada.id],
      });
      await world.settled(
        conversation.id,
        expectPresent(bringing.replies[0]).id,
        "done",
      );
      await until(
        () =>
          world
            .timeline(conversation.id)
            .filter((row) => row.author === "agent").length === 3,
        "Bob to be woken by the name in Ada's reply",
      );
      const adasReply = expectPresent(
        world.row(conversation.id, expectPresent(bringing.replies[0]).id),
      );
      expect(adasReply).toMatchObject({ agentId: ada.id, mentions: [bob.id] });
      const woken = world
        .timeline(conversation.id)
        .filter((row) => row.author === "agent" && row.agentId === bob.id);
      expect(woken.at(-1)).toMatchObject({
        replyToId: adasReply.id,
        data: { wokeBy: "mention" },
      });

      // With no project default runtime, a message that names nobody is refused, and nothing is
      // written or woken; one that names an agent still goes to that agent.
      const rows = world.timeline(conversation.id).length;
      const nobody = world.send({
        conversationId: conversation.id,
        text: "and now?",
      });
      await refused(nobody, "leader_required");
      expect(world.timeline(conversation.id)).toHaveLength(rows);
      const toAda = await world.send({
        conversationId: conversation.id,
        text: "@Ada, then?",
        mentions: [ada.id],
      });
      expect(toAda.replies.map((row) => row.agentId)).toEqual([ada.id]);
      await world.settled(
        conversation.id,
        expectPresent(toAda.replies[0]).id,
        "done",
      );
    } finally {
      await world.stop();
    }
  });

  it("an agent named later is told the chat so far, in a context of its own", async () => {
    const told: { by: string; input: string }[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          const by = turn.input.includes("what do you think") ? "Bob" : "Ada";
          told.push({ by, input: turn.input });
          turn.say(by === "Bob" ? "Bob's view." : "Ada's view.");
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      const { project } = await world.project();
      const conversation = await world.legacyTopic(
        project.id,
        undefined,
        undefined,
        [ada.id],
      );
      const first = await world.send({
        conversationId: conversation.id,
        text: "hello",
        mentions: [ada.id],
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      // Bob was never added: being named is what brings him in.
      const named = await world.send({
        conversationId: conversation.id,
        text: "@Bob, what do you think?",
        mentions: [bob.id],
      });
      expect(named.replies.map((row) => row.agentId)).toEqual([bob.id]);
      await world.settled(
        conversation.id,
        expectPresent(named.replies[0]).id,
        "done",
      );

      // Its own context, under its own name: the two agents' are apart.
      const adaSession = await world.session(conversation.id, ada.id);
      const bobSession = await world.session(conversation.id, bob.id);
      expect(bobSession).not.toBe(adaSession);
      // Its first wake holds none of the chat, so it is told all of it: what was said, and by
      // whom, in a session that holds none of it.
      const first4Bob = expectPresent(told.find((turn) => turn.by === "Bob"));
      expect(first4Bob.input).toContain(
        "Every message of this conversation is below",
      );
      expect(first4Bob.input).toContain("the user:\nhello");
      expect(first4Bob.input).toContain("Ada:\nAda's view.");
      expect(first4Bob.input).toContain("what do you think?");
      // Both stand at the end of what they have been shown, up to their own reply's row.
      const marks = world.host.store.readAll(
        rowOf({ agent_id: sqlText, last_seq: sqlNumber }),
        "SELECT agent_id, last_seq FROM participant WHERE conversation_id = ? ORDER BY invited_at, rowid",
        conversation.id,
      );
      expect(
        marks.map((mark) => [mark.agent_id, Number(mark.last_seq)]),
      ).toEqual([
        [ada.id, 2],
        [bob.id, 4],
      ]);
    } finally {
      await world.stop();
    }
  });
});

describe("reading back", () => {
  it("answers a page of a session's transcript, and opens a session a client follows", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "go",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      const sessionId = await world.session(conversation.id, agent.id);

      type Page = SessionHistoryResult & { hasMore?: boolean };
      const newest = await world.call<Page>("sessions", "history", {
        session: sessionId,
        limit: 2,
      });
      expect(newest.rows.map((row) => row.message.role)).toEqual([
        "toolResult",
        "assistant",
      ]);
      expect(newest.hasMore).toBe(true);
      const older = await world.call<Page>("sessions", "history", {
        session: sessionId,
        beforeSeq: expectPresent(newest.rows[0]).seq,
      });
      expect(older.rows.map((row) => row.message.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(older.hasMore).toBeUndefined();
      // A picture left out of a view is fetched by its row and index; a part that is not one is refused.
      await refused(
        world.call("sessions", "image", {
          session: sessionId,
          entryId: expectPresent(older.rows[0]).entryId,
          index: 0,
        }),
        "not_found",
      );
      const opened = await world.call<{ session: string }>(
        "sessions",
        "resync",
        { session: sessionId },
      );
      expect(opened.session).toBe(sessionId);
      await expect(
        world.call("sessions", "resync", { session: "no-such-session" }),
      ).rejects.toThrow(/no session/u);
    } finally {
      await world.stop();
    }
  });

  it("reads a conversation's older rows a page at a time, and its read mark", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const { conversation } = await world.chat();
      const replies: string[] = [];
      for (let at = 1; at <= 3; at++) {
        const sent = await world.send({
          conversationId: conversation.id,
          text: `go ${at}`,
        });
        replies.push(expectPresent(sent.replies[0]).id);
        await world.settled(
          conversation.id,
          expectPresent(sent.replies[0]).id,
          "done",
        );
      }
      const listed = () =>
        (
          section<ConversationSummary[]>(
            world.client,
            "conversations",
            "list",
          ) ?? []
        ).find((one) => one.id === conversation.id);
      await until(() => listed()?.unread === 3, "three unread");
      expect(listed()).toMatchObject({
        unread: 3,
        preview: "Here is what I found.",
        lastSeq: 6,
        readSeq: 0,
      });
      expect(listed()?.lastMessageAt).toBeGreaterThan(0);
      // The newest window holds every row; older ones are paged for, newest page first.
      expect(world.timeline(conversation.id)).toHaveLength(6);
      expect(
        section<TimelineSection>(
          world.client,
          `conversations.${conversation.id}`,
          "timeline",
        )?.hasMore,
      ).toBe(false);
      const page = await world.call<ConversationResults["history"]>(
        "conversations",
        "history",
        {
          conversationId: conversation.id,
          beforeSeq: 4,
          limit: 2,
        },
      );
      expect(page.messages.map((row) => row.seq)).toEqual([2, 3]);
      expect(page.hasMore).toBe(true);
      const first = await world.call<ConversationResults["history"]>(
        "conversations",
        "history",
        {
          conversationId: conversation.id,
          beforeSeq: 2,
          limit: 5,
        },
      );
      expect(first.messages.map((row) => row.seq)).toEqual([1]);
      expect(first.hasMore).toBe(false);

      const mark = await world.call<ConversationResults["read"]>(
        "conversations",
        "read",
        {
          conversationId: conversation.id,
          seq: 4,
        },
      );
      expect(mark.conversation).toMatchObject({ readSeq: 4, unread: 1 });
      // Never back, and never past the newest row.
      const back = await world.call<ConversationResults["read"]>(
        "conversations",
        "read",
        {
          conversationId: conversation.id,
          seq: 1,
        },
      );
      expect(back.conversation.readSeq).toBe(4);
      const past = await world.call<ConversationResults["read"]>(
        "conversations",
        "read",
        {
          conversationId: conversation.id,
          seq: 999,
        },
      );
      expect(past.conversation).toMatchObject({ readSeq: 6, unread: 0 });
      void replies;
    } finally {
      await world.stop();
    }
  });

  it("creates a project-free general bot in agent_home and migrates home when switching steward", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push(turn.input);
          turn.say("Got it.");
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      // Omitting projectId and projectIds places the bot in Ada's agent_home.
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          name: "General",
          agentIds: [ada.id],
        },
      );
      world.client.wire.subscribe(`conversations.${conversation.id}`);
      expect(conversation.projectId).toBe(ada.homeProjectId);
      expect(conversation.projectIds).toEqual([ada.homeProjectId]);
      expect(conversation.stewardId).toBe(ada.id);

      const first = await world.send({
        conversationId: conversation.id,
        text: "First topic with Ada",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const adaSession = await world.session(conversation.id, ada.id);
      expect(world.core(adaSession)?.cwd).toBe(ada.home);

      // Switching steward to Bob moves the general chat to Bob's agent_home instead of refusing not_your_home.
      const swapped = await world.call<ConversationResults["setSteward"]>(
        "conversations",
        "setSteward",
        {
          conversationId: conversation.id,
          agentId: bob.id,
        },
      );
      expect(swapped.conversation.stewardId).toBe(bob.id);
      expect(swapped.conversation.projectId).toBe(bob.homeProjectId);
      expect(swapped.conversation.projectIds).toEqual([bob.homeProjectId]);
      expect(
        swapped.conversation.participants.map((one) => one.agentId),
      ).toEqual([bob.id]);

      const second = await world.send({
        conversationId: conversation.id,
        text: "Continue with Bob",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      const bobSession = await world.session(conversation.id, bob.id);
      expect(world.core(bobSession)?.cwd).toBe(bob.home);
      // Bob's new session is given every message, including what Ada answered.
      expect(told[1]).toContain("Every message of this conversation");
      expect(told[1]).toContain("First topic with Ada");
      expect(told[1]).toContain("Got it.");
      expect(told[1]).toContain("Continue with Bob");

      // After clearing context, switching back to Ada starts clean without pre-clear history.
      await world.call("conversations", "resetContext", {
        conversationId: conversation.id,
      });
      await world.call("conversations", "setSteward", {
        conversationId: conversation.id,
        agentId: ada.id,
      });
      const third = await world.send({
        conversationId: conversation.id,
        text: "Brand new chapter",
      });
      await world.settled(
        conversation.id,
        expectPresent(third.replies[0]).id,
        "done",
      );
      expect(told[2]).toContain("Brand new chapter");
      expect(told[2]).not.toContain("First topic with Ada");
      expect(told[2]).not.toContain("Continue with Bob");
      expect(told[2]).not.toContain("The conversation so far:");
    } finally {
      await world.stop();
    }
  });

  it("retracts an empty stopped turn back for editing and unclaims its attachments, while keeping non-empty stops", async () => {
    let speakBeforeAbort = false;
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (speakBeforeAbort) {
            turn.say("partial output");
          }
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => resolve());
          });
        }),
      ),
    });
    try {
      const { agent, conversation } = await world.chat();
      // Attach a file so we verify unclaim allows re-sending it after retraction.
      const uploaded = await world.call<ConversationResults["attach"]>(
        "conversations",
        "attach",
        {
          conversationId: conversation.id,
          uploadId: "att-1",
          name: "note.txt",
          contentType: "text/plain",
          index: 0,
          last: true,
          data: Buffer.from("hello").toString("base64"),
        },
      );
      expect(uploaded.attachment?.id).toBe("att-1");

      const first = await world.send({
        conversationId: conversation.id,
        text: "typo message",
        attachments: ["att-1"],
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "working",
      );
      await world.call("conversations", "stop", {
        conversationId: conversation.id,
        messageId: expectPresent(first.replies[0]).id,
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "stopped",
      );

      const retracted = await world.call<ConversationResults["retract"]>(
        "conversations",
        "retract",
        {
          conversationId: conversation.id,
          messageId: first.message.id,
        },
      );
      expect(retracted.retracted).toBe(true);
      expect(retracted.message?.text).toBe("typo message");
      expect(world.timeline(conversation.id)).toEqual([]);

      // Re-sending with the same unclaimed attachment succeeds; with keepMessage: true only the
      // empty stopped reply is removed.
      const second = await world.send({
        conversationId: conversation.id,
        text: "fixed message",
        attachments: ["att-1"],
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "working",
      );
      await world.call("conversations", "stop", {
        conversationId: conversation.id,
        messageId: expectPresent(second.replies[0]).id,
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "stopped",
      );
      const kept = await world.call<ConversationResults["retract"]>(
        "conversations",
        "retract",
        {
          conversationId: conversation.id,
          messageId: second.message.id,
          keepMessage: true,
        },
      );
      expect(kept).toEqual({ retracted: true });
      expect(world.timeline(conversation.id).map((row) => row.text)).toEqual([
        "fixed message",
      ]);

      // A reply that already emitted partial text is never retracted.
      speakBeforeAbort = true;
      const third = await world.send({
        conversationId: conversation.id,
        text: "keep partial",
      });
      await world.settled(
        conversation.id,
        expectPresent(third.replies[0]).id,
        "working",
      );
      const sessionId = await world.session(conversation.id, agent.id);
      await until(() => {
        const streaming = world.core(sessionId)?.streaming as
          | { role?: string; content?: { type?: string; text?: string }[] }
          | undefined;
        return (
          streaming?.role === "assistant" &&
          streaming.content?.some(
            (part) => part.type === "text" && part.text === "partial output",
          ) === true
        );
      }, "partial output before stop");
      await world.call("conversations", "stop", {
        conversationId: conversation.id,
        messageId: expectPresent(third.replies[0]).id,
      });
      await world.settled(
        conversation.id,
        expectPresent(third.replies[0]).id,
        "stopped",
      );
      const notRetracted = await world.call<ConversationResults["retract"]>(
        "conversations",
        "retract",
        {
          conversationId: conversation.id,
          messageId: third.message.id,
        },
      );
      expect(notRetracted).toEqual({ retracted: false });
      expect(world.timeline(conversation.id).map((row) => row.text)).toEqual([
        "fixed message",
        "keep partial",
        "partial output",
      ]);
    } finally {
      await world.stop();
    }
  });
});
