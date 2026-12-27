/*
 * The second step of naming a chat (`conversations/title.ts`): an agent tidies the title the
 * first message gave it, once, when one was chosen in the settings. Its own session, its own
 * spending, and never a hand-typed name written over.
 */
import { expectPresent } from "../../../test/expect-present";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import type {
  ChatNamingSettings,
  ConversationResults,
  ConversationUsage,
} from "@yuki/client-contracts";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { describe, expect, it } from "vitest";
import type { Settings } from "../src/settings";
import { inboundText, type ChannelMark } from "../src/channels/mark";
import { namingSettings, saveChatSettings } from "../src/conversations/title";
import {
  refused,
  registryOf,
  runtimeOf,
  section,
  until,
  type Turn,
  World,
} from "./world";

/** What a tidy is asked, as the runtime sees it: the prompt a title is asked for with. */
const ASKED_FOR_A_TITLE = "You name a chat from its first message";

/** A scripted Claude: a chat's replies say something short, a tidy says what the test tells it. */
function claude(answer: string | (() => string)): {
  runtime: ReturnType<typeof runtimeOf>;
  asked: string[];
} {
  const asked: string[] = [];
  const turn: Turn = (asking: ScriptedTurn) => {
    if (!asking.input.includes(ASKED_FOR_A_TITLE)) {
      asking.say("Here you go.");
      return;
    }
    asked.push(asking.input);
    asking.say(typeof answer === "function" ? answer() : answer);
  };
  return { runtime: runtimeOf("claude", turn), asked };
}

/** Something the host kept in `settings`, as a page reads it. */
const settingsOf = (one: World): ChatNamingSettings | undefined =>
  section<ChatNamingSettings>(one.client, "conversations", "settings");

/** The chat's row in the sidebar. */
const nameOf = (one: World, conversationId: string): string | undefined =>
  one.conversations().find((chat) => chat.id === conversationId)?.name;

/** A moment for what runs after a message to have had its say. */
const settle = (ms = 120): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("the naming settings", () => {
  it("publishes global ADHD mode independently of title settings and skips naming sessions", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      prompts.push([turn.options.appendSystemPrompt, turn.input].join("\n"));
      turn.say("A short title");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Ada");
      const patch = (change: Record<string, unknown>) =>
        world.call<ConversationResults["setSettings"]>(
          "conversations",
          "setSettings",
          change,
        );
      const naming = { mode: "refined", agentId: agent.id, model: "saved" };
      expect((await patch(naming)).settings.adhdMode).toBe(false);
      expect((await patch({ adhdMode: true })).settings).toEqual({
        ...naming,
        adhdMode: true,
      });
      await expect(
        patch({ adhdMode: "false", mode: "session" }),
      ).rejects.toThrow();
      await expect(
        patch({ adhdMode: false, mode: "invalid" }),
      ).rejects.toThrow();
      expect((await patch({ mode: "off" })).settings).toEqual({
        ...naming,
        mode: "off",
        adhdMode: true,
      });
      expect(settingsOf(world)?.adhdMode).toBe(true);
      await world.call("conversations", "tryTitle", { agentId: agent.id });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(ASKED_FOR_A_TITLE);
      expect(prompts[0]).not.toContain("i-have-adhd");
    } finally {
      await world.stop();
    }
  });

  it("follow the session when the host was never told otherwise", () => {
    expect(namingSettings({ get: () => undefined })).toEqual({
      mode: "session",
      agentId: null,
      model: null,
    });
    // What was kept is not what the settings offer: the default stands.
    expect(namingSettings({ get: () => ({ mode: "shout" }) }).mode).toBe(
      "session",
    );
    expect(namingSettings({ get: () => 7 }).mode).toBe("session");
  });

  it("keep what a caller asked for, and refuse what they do not offer", () => {
    const kept = new Map<string, unknown>();
    const settings: Pick<Settings, "get" | "set" | "transaction"> = {
      get: (key) => kept.get(key),
      set: (key, value) => void kept.set(key, value),
      transaction: (work) => work(),
    };
    expect(saveChatSettings(settings, { mode: "refined" })).toEqual({
      adhdMode: false,
      mode: "refined",
      agentId: null,
      model: null,
    });
    // A field left out keeps what it had.
    expect(saveChatSettings(settings, { agentId: "a-1" })).toEqual({
      adhdMode: false,
      mode: "refined",
      agentId: "a-1",
      model: null,
    });
    expect(() => saveChatSettings(settings, { mode: "loud" })).toThrow(
      /mode is one of/u,
    );
    expect(() => saveChatSettings(settings, { agentId: 4 })).toThrow(
      /agentId is an id/u,
    );
    // What was refused changed nothing.
    expect(namingSettings(settings)).toEqual({
      mode: "refined",
      agentId: "a-1",
      model: null,
    });
  });
});

describe("a chat named through an agent", () => {
  it("is tidied once, and the agent's answer is cleaned into a title", async () => {
    const agent = claude('标题： "Login bug fix."');
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { conversation } = await one.chat();
      const availableAgents = one.agents();
      const agentId = expectPresent(availableAgents[0]).id;
      const { settings } = await one.call<ConversationResults["setSettings"]>(
        "conversations",
        "setSettings",
        { mode: "refined", agentId },
      );
      expect(settings.mode).toBe("refined");
      expect(settingsOf(one)?.agentId).toBe(agentId);

      const first = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "Login bug fix",
        "the title the agent tidied",
      );
      expect(
        one.conversations().find((chat) => chat.id === conversation.id)
          ?.nameSource,
      ).toBe("model");
      await one.settled(conversation.id, first.message.id, "done");
      expect(agent.asked).toHaveLength(1);
      expect(agent.asked[0]).toContain("Fix the login bug");

      // A second message is not a second tidy: a chat is tidied once.
      const second = await one.send({
        conversationId: conversation.id,
        text: "Something else entirely",
      });
      await one.settled(conversation.id, second.message.id, "done");
      await settle();
      expect(agent.asked).toHaveLength(1);
      expect(nameOf(one, conversation.id)).toBe("Login bug fix");
    } finally {
      await one.stop();
    }
  });

  it("is not tidied when no agent was chosen, and not named at all when off", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const ada = (await one.chat()).conversation;
      await one.call("conversations", "setSettings", { mode: "derived" });
      const derived = await one.send({
        conversationId: ada.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, ada.id) === "Fix the login bug",
        "the derived title",
      );
      await one.settled(ada.id, derived.message.id, "done");
      expect(agent.asked).toHaveLength(0);

      // Off: not even the free step.
      const project = await one.project();
      const bob = await one.agent("Bob");
      const chat = await one.conversation(project.project.id, [bob.id]);
      const before = chat.name;
      await one.call("conversations", "setSettings", { mode: "off" });
      const sent = await one.send({
        conversationId: chat.id,
        text: "Fix the login bug",
      });
      await one.settled(chat.id, sent.message.id, "done");
      await settle();
      expect(nameOf(one, chat.id)).toBe(before);
    } finally {
      await one.stop();
    }
  });

  it("asks once after a completed turn without a session title", async () => {
    const model = claude("Fallback title");
    const one = await World.start({ runtimes: registryOf(model.runtime) });
    try {
      const { agent, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "session",
        agentId: agent.id,
      });
      for (const text of ["Fix the login bug", "More context"]) {
        const sent = await one.send({ conversationId: conversation.id, text });
        await one.settled(
          conversation.id,
          expectPresent(sent.replies[0]).id,
          "done",
        );
        await until(
          () => nameOf(one, conversation.id) === "Fallback title",
          "fallback title",
        );
      }
      expect(model.asked).toHaveLength(1);
      expect(model.asked[0]).toContain("Fix the login bug");
    } finally {
      await one.stop();
    }
  });

  it("keeps the derived title when the agent fails, and says so once", async () => {
    const asked: string[] = [];
    const failing = runtimeOf("claude", (turn) => {
      if (!turn.input.includes(ASKED_FOR_A_TITLE)) {
        turn.say("Here you go.");
        return;
      }
      asked.push(turn.input);
      throw new Error("the model is not signed in");
    });
    const one = await World.start({ runtimes: registryOf(failing) });
    try {
      const { agent, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: agent.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      // The reply the message woke is not held up by the tidy that failed.
      const reply = await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(reply.text).toBe("Here you go.");
      await settle();
      expect(nameOf(one, conversation.id)).toBe("Fix the login bug");
      expect(
        one.logs.filter((line) => line.startsWith("[naming]")),
      ).toHaveLength(1);
      expect(asked).toHaveLength(1);

      // Tried is kept: the next message does not ask again.
      const after = await one.send({
        conversationId: conversation.id,
        text: "And again",
      });
      await one.settled(conversation.id, after.message.id, "done");
      await settle();
      expect(asked).toHaveLength(1);
    } finally {
      await one.stop();
    }
  });

  it("stops waiting after a while, and keeps what it had", async () => {
    const one = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (!turn.input.includes(ASKED_FOR_A_TITLE)) {
            turn.say("Here you go.");
            return;
          }
          // Never answers: the host has to stop waiting by itself.
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
        }),
      ),
      namingTimeoutMs: 80,
    });
    try {
      const { agent, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: agent.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      await until(
        () => one.logs.some((line) => line.startsWith("[naming]")),
        "the tidy to time out",
      );
      expect(nameOf(one, conversation.id)).toBe("Fix the login bug");
      expect(
        one.host.store.all(
          "SELECT retired FROM session WHERE purpose = 'naming'",
        ),
      ).toEqual([{ retired: 1 }]);
    } finally {
      await one.stop();
    }
  });

  it("drops what it answered when a person renamed the chat meanwhile", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const one = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (!turn.input.includes(ASKED_FOR_A_TITLE)) {
            turn.say("Here you go.");
            return;
          }
          turn.say("A tidier title");
          // Held until the test renamed the chat: what it answers is written after that.
          await gate;
        }),
      ),
    });
    try {
      const { agent, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: agent.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      // The reply is done while the tidy is still out: the chat waits for neither.
      await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      await until(
        () => nameOf(one, conversation.id) === "Fix the login bug",
        "the derived title",
      );
      await one.call("conversations", "update", {
        conversationId: conversation.id,
        name: "Hand-picked",
      });
      release();
      await settle(200);
      expect(nameOf(one, conversation.id)).toBe("Hand-picked");
    } finally {
      await one.stop();
    }
  });

  it("keeps nothing of the session it named the chat in", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "A tidier title",
        "the tidied title",
      );
      await one.settled(conversation.id, sent.message.id, "done");

      // The chat's own side is the one it points at, and the only session it has.
      const members = one.members(conversation.id);
      expect(members).toHaveLength(1);
      const chatSession = expectPresent(expectPresent(members[0]).sessionId);
      expect(chatSession).not.toBeNull();
      // The tidy is a session of its own, retired and belonging to no chat's side.
      const naming = one.host.store.all(
        "SELECT id, conversation_id, task_id FROM session WHERE purpose = 'naming' AND retired = 1",
      );
      expect(naming).toHaveLength(1);
      expect(expectPresent(naming[0]).conversation_id).toBe(conversation.id);
      expect(expectPresent(naming[0]).task_id).toBeNull();
      expect(expectPresent(naming[0]).id).not.toBe(chatSession);
      // The chat's own transcript holds the conversation, never the words of a tidy.
      const said = one
        .transcript(chatSession)
        .map((row) => JSON.stringify(row.message));
      expect(said.some((one) => one.includes(ASKED_FOR_A_TITLE))).toBe(false);

      // Clearing the chat's context clears its side, and nothing else.
      const cleared = await one.call<ConversationResults["resetContext"]>(
        "conversations",
        "resetContext",
        // The chat's agent shares what it learned with the project's other chats: clearing
        // its context there is said to reach all of them.
        { conversationId: conversation.id, scope: "project" },
      );
      expect(cleared.cleared).toBe(1);
    } finally {
      await one.stop();
    }
  });

  it("is taken from the content again when the user asks for it", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "A tidier title",
        "the tidied title",
      );
      await one.settled(conversation.id, sent.message.id, "done");

      // A name the user typed stays until they ask for the content's name again.
      await one.call("conversations", "update", {
        conversationId: conversation.id,
        name: "Hand-picked",
      });
      expect(nameOf(one, conversation.id)).toBe("Hand-picked");
      const { conversation: again } = await one.call<
        ConversationResults["regenerateName"]
      >("conversations", "regenerateName", {
        conversationId: conversation.id,
      });
      // The call returns as soon as the derived title is written, without waiting for the model.
      expect(again.name).toBe("Fix the login bug");
      expect(again.nameSource).toBe("derived");
      await until(
        () => nameOf(one, conversation.id) === "A tidier title",
        "the title taken again",
      );
      expect(
        one.conversations().find((chat) => chat.id === conversation.id)
          ?.nameSource,
      ).toBe("model");
      // The one tidy is free again, so the agent is asked a second time.
      expect(agent.asked).toHaveLength(2);
    } finally {
      await one.stop();
    }
  });

  it("is named from its content whoever is recorded in it, in a project's chat", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const ada = await one.agent("Ada");
      const bob = await one.agent("Bob");
      const project = await one.project();
      // Two agents are recorded in this chat of the project, and the turn is the Leader's. A
      // project's chat is no group of members (`docs/project-leader.md` §1.1): what names a
      // chat is not how many agents were ever named in it.
      const topic = await one.legacyGroup(project.project.id, [ada.id, bob.id]);
      const sent = await one.send({
        conversationId: topic.id,
        text: "Fix the login bug",
        mentions: [ada.id],
      });
      await one.settled(topic.id, expectPresent(sent.replies[0]).id, "done");
      const { conversation } = await one.call<
        ConversationResults["regenerateName"]
      >("conversations", "regenerateName", {
        conversationId: topic.id,
      });
      expect(conversation).toMatchObject({
        name: "Fix the login bug",
        nameSource: "derived",
      });
    } finally {
      await one.stop();
    }
  });

  it("answers a sample without writing anything, when asked to try", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      const before = nameOf(one, conversation.id);
      const tried = await one.call<ConversationResults["tryTitle"]>(
        "conversations",
        "tryTitle",
        { agentId: ada.id },
      );
      expect(tried.title).toBe("A tidier title");
      expect(tried.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(tried.error).toBeUndefined();
      // Nothing was named by it: no title written, and the session it ran in is gone.
      expect(nameOf(one, conversation.id)).toBe(before);
      expect(
        one.host.store.all(
          "SELECT retired FROM session WHERE purpose = 'naming'",
        ),
      ).toEqual([{ retired: 1 }]);
    } finally {
      await one.stop();
    }
  });

  it("pays for itself, in the chat's own spending", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "A tidier title",
        "the tidied title",
      );
      await one.settled(conversation.id, sent.message.id, "done");
      // Two requests: the reply, and the tidy. Both are the chat's.
      await until(
        () =>
          (section<ConversationUsage>(
            one.client,
            `conversations.${conversation.id}`,
            "usage",
          )?.requests ?? 0) === 2,
        "the tidy to be counted",
      );
      // What it spent is the chat's, and belongs to no task (`session.task_id` is null).
      const spending = one.host.store.all(
        "SELECT session.task_id AS task_id, session.purpose AS purpose FROM usage JOIN session ON session.id = usage.session_id WHERE usage.conversation_id = ?",
        conversation.id,
      );
      expect(spending.map((row) => row.purpose).sort()).toEqual([
        "chat",
        "naming",
      ]);
      expect(spending.every((row) => row.task_id === null)).toBe(true);
    } finally {
      await one.stop();
    }
  });

  it("gives the naming session no chat tools and none of the agent's instructions", async () => {
    const opened: SessionOptions[] = [];
    const prompts: string[] = [];
    const base = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      if (turn.input.includes(ASKED_FOR_A_TITLE)) {
        turn.say("Login bug fix");
      } else {
        turn.say("Here you go.");
      }
    });
    const observed: Runtime = {
      ...base,
      session: (installation, options) => {
        opened.push(options);
        return base.session(installation, options);
      },
    };
    const one = await World.start({ runtimes: registryOf(observed) });
    try {
      const { agent: ada } = await one.call<{ agent: { id: string } }>(
        "agents",
        "create",
        {
          name: "Ada",
          runtime: "claude",
          instructions: "ALWAYS ANSWER IN STRICT JSON ONLY",
        },
      );
      const project = await one.project();
      const conversation = await one.conversation(project.project.id, [ada.id]);
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "Login bug fix",
        "the tidied title",
      );
      await one.settled(conversation.id, sent.message.id, "done");

      const namingOpen = opened.find((opt) => opt.name?.includes("naming"));
      const chatOpen = opened.find(
        (opt) => opt.name?.includes("naming") !== true,
      );
      expect(chatOpen).toBeDefined();
      expect(namingOpen).toBeDefined();
      // The chat session gets the agent's instructions and conversation tools; the naming one gets neither.
      expect(expectPresent(chatOpen).appendSystemPrompt).toContain(
        "ALWAYS ANSWER IN STRICT JSON ONLY",
      );
      expect(expectPresent(chatOpen).mcpServers?.length ?? 0).toBeGreaterThan(
        0,
      );
      expect(expectPresent(namingOpen).appendSystemPrompt).toBeUndefined();
      expect(expectPresent(namingOpen).mcpServers).toBeUndefined();
      const namingPromptSent = prompts.find((p) =>
        p.includes(ASKED_FOR_A_TITLE),
      );
      expect(namingPromptSent).toBeDefined();
      expect(namingPromptSent).not.toContain(
        "ALWAYS ANSWER IN STRICT JSON ONLY",
      );
    } finally {
      await one.stop();
    }
  });

  it("does not block later calls on the same connection while regenerating, so a manual rename wins CAS", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let count = 0;
    const one = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (!turn.input.includes(ASKED_FOR_A_TITLE)) {
            turn.say("Here you go.");
            return;
          }
          count++;
          if (count === 1) {
            turn.say("First tidy");
            return;
          }
          started();
          turn.say("Second tidy");
          await gate;
        }),
      ),
    });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "First tidy",
        "initial refined title",
      );
      await one.settled(conversation.id, sent.message.id, "done");

      // Regenerate returns immediately with the derived title while the second tidy is still gated.
      const { conversation: immediate } = await one.call<
        ConversationResults["regenerateName"]
      >("conversations", "regenerateName", { conversationId: conversation.id });
      expect(immediate.name).toBe("Fix the login bug");
      expect(immediate.nameSource).toBe("derived");
      await entered;

      // On the exact same connection, a manual rename runs immediately while the tidy is in flight.
      await one.call("conversations", "update", {
        conversationId: conversation.id,
        name: "Hand-picked while tidying",
      });
      expect(nameOf(one, conversation.id)).toBe("Hand-picked while tidying");

      release();
      await settle(150);
      expect(nameOf(one, conversation.id)).toBe("Hand-picked while tidying");
    } finally {
      release();
      await one.stop();
    }
  });

  it("skips refining a file-only first message instead of sending an empty prompt", async () => {
    const agent = claude("Hallucinated title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      await one.call("conversations", "attach", {
        conversationId: conversation.id,
        uploadId: "up-csv",
        name: "quarterly.csv",
        contentType: "text/csv",
        index: 0,
        last: true,
        data: Buffer.from("a,b\n1,2\n").toString("base64"),
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "",
        attachments: ["up-csv"],
      });
      await until(
        () => nameOf(one, conversation.id) === "quarterly.csv",
        "the filename derived title",
      );
      await one.settled(conversation.id, sent.message.id, "done");
      await settle();
      expect(nameOf(one, conversation.id)).toBe("quarterly.csv");
      expect(agent.asked).toHaveLength(0);
    } finally {
      await one.stop();
    }
  });

  it("refuses regenerateName when nothing can name the chat, leaving name_source intact", async () => {
    const agent = claude("Refined title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      // Brand-new chat with no user messages: refused, and still auto-names on its first message.
      await refused(
        one.call("conversations", "regenerateName", {
          conversationId: conversation.id,
        }),
        "nothing_to_name_by",
      );
      expect(
        one.conversations().find((c) => c.id === conversation.id)?.nameSource,
      ).toBe("agent");
      const first = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "Refined title",
        "auto-naming still runs after refused regenerateName",
      );
      await one.settled(conversation.id, first.message.id, "done");

      // Picture-only chat with a manual name: refused, manual name and source untouched, no model call.
      const project = await one.project();
      const picChat = await one.legacyTopic(project.project.id);
      await one.call("conversations", "attach", {
        conversationId: picChat.id,
        uploadId: "up-pic",
        name: "shot.png",
        contentType: "image/png",
        index: 0,
        last: true,
        data: Buffer.from("\x89PNG\r\n\x1a\n").toString("base64"),
      });
      const picSent = await one.send({
        conversationId: picChat.id,
        text: "",
        attachments: ["up-pic"],
        mentions: [ada.id],
      });
      await one.settled(picChat.id, picSent.message.id, "done");
      await one.call("conversations", "update", {
        conversationId: picChat.id,
        name: "Logo draft",
      });
      const askedBefore = agent.asked.length;
      await refused(
        one.call("conversations", "regenerateName", {
          conversationId: picChat.id,
        }),
        "nothing_to_name_by",
      );
      await settle();
      expect(nameOf(one, picChat.id)).toBe("Logo draft");
      expect(
        one.conversations().find((c) => c.id === picChat.id)?.nameSource,
      ).toBe("user");
      expect(agent.asked).toHaveLength(askedBefore);
    } finally {
      await one.stop();
    }
  });

  it("does not prompt or leak a session that finished opening after the timeout", async () => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let prompted = false;
    let disposed = false;
    const base = runtimeOf("claude", () => {
      prompted = true;
    });
    const slowOpen: Runtime = {
      ...base,
      session: async (installation, options) => {
        await openGate;
        const inner = await base.session(installation, options);
        return {
          ...inner,
          prompt: (...args) => {
            prompted = true;
            return inner.prompt(...args);
          },
          dispose: async () => {
            disposed = true;
            await inner.dispose();
          },
        };
      },
    };
    const one = await World.start({
      runtimes: registryOf(slowOpen),
      namingTimeoutMs: 60,
    });
    try {
      const { agent: ada } = await one.chat();
      const tried = await one.call<ConversationResults["tryTitle"]>(
        "conversations",
        "tryTitle",
        { agentId: ada.id },
      );
      expect(tried.title).toBeNull();
      expect(tried.error).toMatch(/did not answer within/u);
      expect(
        one.host.store.all(
          "SELECT retired FROM session WHERE purpose = 'naming'",
        ),
      ).toEqual([{ retired: 1 }]);

      // Even after the slow open eventually resolves, the prompt is never sent and the session is disposed.
      releaseOpen();
      await until(() => disposed, "late opened naming session to be disposed");
      expect(prompted).toBe(false);
    } finally {
      releaseOpen();
      await one.stop();
    }
  });

  it("keeps an in-flight naming session running when the chat's context is cleared", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const namingStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const one = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (!turn.input.includes(ASKED_FOR_A_TITLE)) {
            turn.say("Here you go.");
            return;
          }
          entered();
          await gate;
          turn.say("Survived clear");
        }),
      ),
    });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      await namingStarted;

      const cleared = await one.call<ConversationResults["resetContext"]>(
        "conversations",
        "resetContext",
        // The chat's agent shares what it learned with the project's other chats: clearing
        // its context there is said to reach all of them.
        { conversationId: conversation.id, scope: "project" },
      );
      expect(cleared.cleared).toBe(1);

      release();
      await until(
        () => nameOf(one, conversation.id) === "Survived clear",
        "in-flight naming turn finishes after clearConversation",
      );
    } finally {
      release();
      await one.stop();
    }
  });

  it("retires and hides orphaned naming sessions left behind on startup", async () => {
    const agent = claude("A tidier title");
    const first = await World.start({ runtimes: registryOf(agent.runtime) });
    const dataDir = first.dataDir;
    const { agent: ada, conversation } = await first.chat();
    // Simulate a crash mid-oneshot: an unretired naming row left in SQLite.
    first.host.store.run(
      "INSERT INTO session (id, agent_id, conversation_id, task_id, purpose, runtime, native_id, cwd, model, retired, created_at, updated_at, last_seq) VALUES ('orphan-naming', ?, ?, NULL, 'naming', 'claude', NULL, ?, NULL, 0, 1, 1, 0)",
      ada.id,
      conversation.id,
      dataDir,
    );
    await first.halt();

    const second = await World.start({
      runtimes: registryOf(agent.runtime),
      dataDir,
    });
    try {
      expect(
        second.host.store.all(
          "SELECT retired FROM session WHERE id = 'orphan-naming'",
        ),
      ).toEqual([{ retired: 1 }]);
      second.client.wire.subscribe("sessions.orphan-naming");
      await settle();
      expect(second.core("orphan-naming")).toBeUndefined();
    } finally {
      await second.stop();
    }
  });

  it("distinguishes an empty answer from an agent failure in tryTitle", async () => {
    const empty = claude("...！？");
    const one = await World.start({ runtimes: registryOf(empty.runtime) });
    try {
      const { agent: ada } = await one.chat();
      const blank = await one.call<ConversationResults["tryTitle"]>(
        "conversations",
        "tryTitle",
        { agentId: ada.id },
      );
      expect(blank.title).toBeNull();
      expect(blank.error).toBeUndefined();
    } finally {
      await one.stop();
    }

    const broken = runtimeOf("claude", () => {
      throw new Error("the model is not signed in");
    });
    const two = await World.start({ runtimes: registryOf(broken) });
    try {
      const { agent: ada } = await two.chat();
      const failed = await two.call<ConversationResults["tryTitle"]>(
        "conversations",
        "tryTitle",
        { agentId: ada.id },
      );
      expect(failed.title).toBeNull();
      expect(failed.error).toContain("the model is not signed in");
    } finally {
      await two.stop();
    }
  });

  it("names a chat whose first message arrived through a channel, without the platform header", async () => {
    const agent = claude("Login bug fix");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { agent: ada, conversation } = await one.chat();
      await one.call("conversations", "setSettings", {
        mode: "refined",
        agentId: ada.id,
      });
      const mark: ChannelMark = {
        channelId: "ch-1",
        platform: "telegram",
        senderId: "42",
        senderName: "Alice",
        replyTo: "42",
      };
      const sent = await one.host.product.engine.send({
        conversationId: conversation.id,
        text: inboundText(mark, "Fix the login bug\non mobile"),
        channel: mark,
      });
      await until(
        () => nameOf(one, conversation.id) === "Login bug fix",
        "channel message to name and tidy the chat",
      );
      await one.settled(conversation.id, sent.message.id, "done");
      expect(agent.asked).toHaveLength(1);
      expect(agent.asked[0]).toContain("Fix the login bug\non mobile");
      expect(agent.asked[0]).not.toContain("[telegram]");
      expect(agent.asked[0]).not.toContain("> Fix");
    } finally {
      await one.stop();
    }
  });
});
