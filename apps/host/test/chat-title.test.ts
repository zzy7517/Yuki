/*
 * The second step of naming a chat (`conversations/title.ts`): an agent tidies the title the
 * first message gave it, once, when one was chosen in the settings. Its own session, its own
 * spending, and never a hand-typed name written over.
 */
import type {
  ChatNamingSettings,
  ConversationResults,
  ConversationUsage,
} from "@eta/client-contracts";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { describe, expect, it } from "vitest";
import type { Settings } from "../src/settings";
import { namingSettings, saveNamingSettings } from "../src/conversations/title";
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
  new Promise((resolve) => setTimeout(resolve, ms));

/** Rows of the host's own tables, which a page does not read. */
function rows<T extends Record<string, unknown>>(
  one: World,
  sql: string,
  ...params: (string | number | null)[]
): T[] {
  return one.host.store.all<T>(sql, ...params);
}

describe("the naming settings", () => {
  it("are derived titles when the host was never told otherwise", () => {
    expect(namingSettings({ get: () => undefined })).toEqual({
      mode: "derived",
      agentId: null,
      model: null,
    });
    // What was kept is not what the settings offer: the default stands.
    expect(namingSettings({ get: () => ({ mode: "shout" }) }).mode).toBe(
      "derived",
    );
    expect(namingSettings({ get: () => 7 }).mode).toBe("derived");
  });

  it("keep what a caller asked for, and refuse what they do not offer", () => {
    const kept = new Map<string, unknown>();
    const settings: Pick<Settings, "get" | "set" | "transaction"> = {
      get: (key) => kept.get(key),
      set: (key, value) => void kept.set(key, value),
      transaction: (work) => work(),
    };
    expect(saveNamingSettings(settings, { mode: "refined" })).toEqual({
      mode: "refined",
      agentId: null,
      model: null,
    });
    // A field left out keeps what it had.
    expect(saveNamingSettings(settings, { agentId: "a-1" })).toEqual({
      mode: "refined",
      agentId: "a-1",
      model: null,
    });
    expect(() => saveNamingSettings(settings, { mode: "loud" })).toThrow(
      /mode is one of/,
    );
    expect(() => saveNamingSettings(settings, { agentId: 4 })).toThrow(
      /agentId is an id/,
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
    const agent = claude('标题： "Fix the login bug."');
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const { conversation } = await one.chat();
      const { settings } = await one.call<ConversationResults["setSettings"]>(
        "conversations",
        "setSettings",
        { mode: "refined", agentId: (await one.agents())[0]!.id },
      );
      expect(settings.mode).toBe("refined");
      expect(settingsOf(one)?.agentId).toBe((await one.agents())[0]!.id);

      const first = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await until(
        () => nameOf(one, conversation.id) === "Fix the login bug",
        "the title the agent tidied",
      );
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
      expect(nameOf(one, conversation.id)).toBe("Fix the login bug");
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
        sent.replies[0]!.id,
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
          await new Promise<void>((resolve) =>
            turn.signal.addEventListener("abort", () => resolve()),
          );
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
      await one.settled(conversation.id, sent.replies[0]!.id, "done");
      await until(
        () => one.logs.some((line) => line.startsWith("[naming]")),
        "the tidy to time out",
      );
      expect(nameOf(one, conversation.id)).toBe("Fix the login bug");
      expect(
        rows<{ retired: number }>(
          one,
          "SELECT retired FROM session WHERE purpose = 'naming'",
        ),
      ).toEqual([{ retired: 1 }]);
    } finally {
      await one.stop();
    }
  });

  it("drops what it answered when a person renamed the chat meanwhile", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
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
      await one.settled(conversation.id, sent.replies[0]!.id, "done");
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
      const chatSession = members[0]!.sessionId!;
      expect(chatSession).not.toBeNull();
      // The tidy is a session of its own, retired and belonging to no chat's side.
      const naming = rows<{
        id: string;
        conversation_id: string;
        task_id: null;
      }>(
        one,
        "SELECT id, conversation_id, task_id FROM session WHERE purpose = 'naming' AND retired = 1",
      );
      expect(naming).toHaveLength(1);
      expect(naming[0]!.conversation_id).toBe(conversation.id);
      expect(naming[0]!.task_id).toBeNull();
      expect(naming[0]!.id).not.toBe(chatSession);
      // The chat's own transcript holds the conversation, never the words of a tidy.
      const said = one
        .transcript(chatSession)
        .map((row) => JSON.stringify(row.message));
      expect(said.some((one) => one.includes(ASKED_FOR_A_TITLE))).toBe(false);

      // Clearing the chat's context clears its side, and nothing else.
      const cleared = await one.call<ConversationResults["resetContext"]>(
        "conversations",
        "resetContext",
        { conversationId: conversation.id },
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
      await until(
        () => nameOf(one, conversation.id) === "A tidier title",
        "the title taken again",
      );
      expect(again.nameSource).toBe("model");
      // The one tidy is free again, so the agent is asked a second time.
      expect(agent.asked).toHaveLength(2);
    } finally {
      await one.stop();
    }
  });

  it("is not named from its content when it is a group", async () => {
    const agent = claude("A tidier title");
    const one = await World.start({ runtimes: registryOf(agent.runtime) });
    try {
      const ada = await one.agent("Ada");
      const bob = await one.agent("Bob");
      const project = await one.project();
      const group = await one.conversation(project.project.id, [
        ada.id,
        bob.id,
      ]);
      await refused(
        one.call("conversations", "regenerateName", {
          conversationId: group.id,
        }),
        "not_a_chat",
      );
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
        rows<{ retired: number }>(
          one,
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
      const spending = rows<{ task_id: string | null; purpose: string }>(
        one,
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
});
