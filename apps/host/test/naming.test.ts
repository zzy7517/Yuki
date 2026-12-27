/*
 * What a chat is called (`conversations/naming.ts`, `conversations/title.ts`): the title the first
 * message gives it by rule, and how a name the user typed is never written over. The two-step
 * naming's second step (an agent tidying the title) has its own file (`chat-title.test.ts`).
 */
import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import {
  DERIVED_TITLE_MAX,
  deriveFromFiles,
  deriveFromMessage,
  deriveTitle,
  messageWords,
  namingPrompt,
  REFINED_TITLE_MAX,
  tidyTitle,
} from "../src/conversations/naming";
import { registryOf, runtimeOf, until, World } from "./world";

/** A turn that answers something short: what a chat's reply says does not name it. */
const SAID = runtimeOf("claude", (turn) => {
  turn.say("Here you go.");
});

/** A host with one runtime that answers, and nothing else of its own. */
const started = (): Promise<World> =>
  World.start({ runtimes: registryOf(SAID) });

/** A base64 file of a few bytes, as a client sends one. */
const base64 = (text: string): string => Buffer.from(text).toString("base64");

/** The name the sidebar shows for a chat. */
function nameOf(one: World, conversationId: string): string | undefined {
  return one.conversations().find((chat) => chat.id === conversationId)?.name;
}

/** Wait for a chat's row to read a name, and give it as it then reads. */
async function named(
  one: World,
  conversationId: string,
  expected: string,
): Promise<void> {
  await until(
    () => nameOf(one, conversationId) === expected,
    `the chat to be called ${JSON.stringify(expected)} (it reads ${JSON.stringify(nameOf(one, conversationId))})`,
  );
}

/** A moment for the naming that runs after a message to have had its say. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 120);
  });

describe("the title a first message gives a chat", () => {
  it("is the words of the first line, without the markdown that shaped them", () => {
    expect(deriveTitle("# Fix the login bug")).toBe("Fix the login bug");
    expect(deriveTitle("##   Ship it  ")).toBe("Ship it");
    expect(deriveTitle("> quoted words")).toBe("quoted words");
    expect(deriveTitle("- a bullet")).toBe("a bullet");
    expect(deriveTitle("1. a numbered line")).toBe("a numbered line");
    expect(deriveTitle("* **Ship** the `docs` to _the site_")).toBe(
      "Ship the docs to the site",
    );
    expect(deriveTitle("see [the diff](https://example.com/x) please")).toBe(
      "see the diff please",
    );
    expect(deriveTitle("![a chart](chart.png) sold better")).toBe(
      "a chart sold better",
    );
    expect(deriveTitle("keep snake_case as it is")).toBe(
      "keep snake_case as it is",
    );
    expect(deriveTitle("Fix Array<string> parsing")).toBe(
      "Fix Array<string> parsing",
    );
    expect(deriveTitle("Check x < 10 && y > 5")).toBe("Check x < 10 && y > 5");
    expect(deriveTitle("Why does Map<K, V> need two")).toBe(
      "Why does Map<K, V> need two",
    );
    expect(deriveTitle("Say <b>hello</b> <span>world</span>")).toBe(
      "Say hello world",
    );
    expect(deriveTitle("line one<br>line two")).toBe("line oneline two");
    // A component is words, not a tag.
    expect(deriveTitle("the <Card> component overflows")).toBe(
      "the <Card> component overflows",
    );
  });

  it("skips what a code fence holds, and what is nothing but mentions", () => {
    expect(deriveTitle("```\nconst x = 1;\n```\nWhat does this do?")).toBe(
      "What does this do?",
    );
    expect(deriveTitle("~~~ts\ncode\n~~~")).toBeUndefined();
    expect(deriveTitle("@ada @bob\nExplain the diff")).toBe("Explain the diff");
    expect(deriveTitle("@ada")).toBeUndefined();
    expect(deriveTitle("   \n\t\n")).toBeUndefined();
  });

  it(`keeps ${DERIVED_TITLE_MAX} code points and one ellipsis, never two`, () => {
    const long = "a".repeat(40);
    const title = expectPresent(deriveTitle(long));
    expect([...title]).toHaveLength(DERIVED_TITLE_MAX + 1);
    expect(title.endsWith("…")).toBe(true);
    expect(title.includes("….")).toBe(false);
    expect(deriveTitle("b".repeat(DERIVED_TITLE_MAX))).toBe(
      "b".repeat(DERIVED_TITLE_MAX),
    );
    // An ellipsis the message already ended with is not kept twice.
    const ended = `${"c".repeat(40)}…`;
    expect([...expectPresent(deriveTitle(ended))]).toHaveLength(
      DERIVED_TITLE_MAX + 1,
    );
  });

  it("is a slash command as it was typed, and a file's name when nothing was said", () => {
    expect(deriveTitle("/compact")).toBe("/compact");
    expect(deriveTitle("  /review the diff ")).toBe("/review the diff");
    expect(deriveTitle("/skill")).toBe("/skill");
    expect(
      deriveFromFiles([
        { name: "shot.png", contentType: "image/png" },
        { name: "report.csv", contentType: "text/csv" },
      ]),
    ).toBe("report.csv");
    // A picture names nothing: a message of pictures alone leaves the chat as it is.
    expect(
      deriveFromFiles([{ name: "shot.png", contentType: "image/png" }]),
    ).toBeUndefined();
    expect(
      deriveFromMessage({
        text: "",
        data: {
          attachments: [{ name: "shot.png", contentType: "image/png" }],
        },
      }),
    ).toBeUndefined();
    expect(
      deriveFromMessage({
        text: "  ",
        data: {
          attachments: [{ name: "notes.md", contentType: "text/markdown" }],
        },
      }),
    ).toBe("notes.md");
    // A message from an external channel carries a header line that is not the title.
    expect(
      deriveFromMessage({
        text: "[telegram] Alice (42)\n> Fix the login bug\n> on mobile",
        data: { channel: { platform: "telegram" } },
      }),
    ).toBe("Fix the login bug");
    expect(
      messageWords({
        text: "[telegram] Alice (42)\n> Fix the login bug\n> on mobile",
        data: { channel: { platform: "telegram" } },
      }),
    ).toBe("Fix the login bug\non mobile");
    expect(messageWords({ text: "Plain words", data: {} })).toBe("Plain words");
  });
});

describe("a title a model answered", () => {
  it("loses its label, its quotes, its brackets and its full stop", () => {
    expect(tidyTitle("Title: Fix the login bug.")).toBe("Fix the login bug");
    expect(tidyTitle("标题：修好登录问题。")).toBe("修好登录问题");
    expect(tidyTitle('"Fix the login bug"')).toBe("Fix the login bug");
    expect(tidyTitle("“修好登录问题”")).toBe("修好登录问题");
    expect(tidyTitle("「修好登录问题」")).toBe("修好登录问题");
    expect(tidyTitle("(Fix the login bug)")).toBe("Fix the login bug");
    expect(tidyTitle("Fix the login bug\nand more of an answer")).toBe(
      "Fix the login bug",
    );
    expect(tidyTitle("**Fix the login bug**")).toBe("Fix the login bug");
    expect(tidyTitle('"标题：修好登录问题"')).toBe("修好登录问题");
    expect(tidyTitle("**Title: Fix the login bug**")).toBe("Fix the login bug");
    expect(tidyTitle('"**Fix the login bug**"')).toBe("Fix the login bug");
  });

  it("says nothing when it says nothing, and is cut at one line", () => {
    expect(tidyTitle("")).toBeUndefined();
    expect(tidyTitle("   \n  ")).toBeUndefined();
    expect(tidyTitle("。！？…")).toBeUndefined();
    expect(tidyTitle('""')).toBeUndefined();
    const long = expectPresent(tidyTitle("d".repeat(90)));
    expect([...long]).toHaveLength(REFINED_TITLE_MAX + 1);
    expect(long.endsWith("…")).toBe(true);
  });

  it("is asked in Multica's words: the title alone, few words, its own language", () => {
    const prompt = namingPrompt("Fix the login bug");
    expect(prompt).toContain("the title alone");
    expect(prompt).toContain("fewer than eight");
    expect(prompt).toMatch(/language/u);
    expect(prompt).toContain("Fix the login bug");
  });
});

describe("a chat of one", () => {
  it("is named after its first message, and not after the next one", async () => {
    const one = await started();
    try {
      const { conversation } = await one.chat();
      // A chat of one in an agent's own directory is called after the agent, until it is named.
      expect(conversation.name).not.toBe("");

      const first = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await named(one, conversation.id, "Fix the login bug");
      await one.settled(conversation.id, first.message.id, "done");

      const second = await one.send({
        conversationId: conversation.id,
        text: "And now something else entirely",
      });
      await one.settled(conversation.id, second.message.id, "done");
      await settle();
      expect(nameOf(one, conversation.id)).toBe("Fix the login bug");
    } finally {
      await one.stop();
    }
  });

  it("is named after the file it carries when it carries no words", async () => {
    const one = await started();
    try {
      const { conversation } = await one.chat();
      await one.call("conversations", "attach", {
        conversationId: conversation.id,
        uploadId: "up-1",
        name: "quarterly.csv",
        contentType: "text/csv",
        index: 0,
        last: true,
        data: base64("a,b\n1,2\n"),
      });
      await one.send({
        conversationId: conversation.id,
        text: "",
        attachments: ["up-1"],
      });
      await named(one, conversation.id, "quarterly.csv");
    } finally {
      await one.stop();
    }
  });

  it("keeps its agent's name when the first message is a picture alone", async () => {
    const one = await started();
    try {
      const { conversation } = await one.chat();
      const before = conversation.name;
      await one.call("conversations", "attach", {
        conversationId: conversation.id,
        uploadId: "up-2",
        name: "screenshot.png",
        contentType: "image/png",
        index: 0,
        last: true,
        // The bytes of a picture are nothing to the host: only its type is.
        data: base64("\x89PNG\r\n\x1a\n"),
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "",
        attachments: ["up-2"],
      });
      await one.settled(conversation.id, sent.message.id, "done");
      await settle();
      expect(nameOf(one, conversation.id)).toBe(before);
    } finally {
      await one.stop();
    }
  });

  it("keeps a name its user gave it, whatever is said afterwards", async () => {
    const one = await started();
    try {
      const { conversation } = await one.chat();
      await one.call("conversations", "update", {
        conversationId: conversation.id,
        name: "My own name",
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Fix the login bug",
      });
      await one.settled(conversation.id, sent.message.id, "done");
      await settle();
      expect(nameOf(one, conversation.id)).toBe("My own name");
    } finally {
      await one.stop();
    }
  });
});

describe("a project's chat where two agents are recorded", () => {
  it("is named after its first message, as any chat of the project is", async () => {
    const one = await started();
    try {
      const ada = await one.agent("Ada");
      const bob = await one.agent("Bob");
      const project = await one.project();
      // How many agents were named in a project's chat says nothing about it
      // (`docs/project-leader.md` §1.1): it takes its name from what is said in it as any chat does.
      const topic = await one.legacyGroup(project.project.id, [ada.id, bob.id]);
      const sent = await one.send({
        conversationId: topic.id,
        text: "Fix the login bug",
        mentions: [ada.id],
      });
      await one.settled(topic.id, sent.message.id, "done");
      await settle();
      expect(nameOf(one, topic.id)).toBe("Fix the login bug");
    } finally {
      await one.stop();
    }
  });
});
