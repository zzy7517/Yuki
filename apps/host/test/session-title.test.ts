import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it, vi } from "vitest";
import type { RawEvent } from "@botiverse/oar";
import { sessionTitle } from "../src/sessions/title";
import { cleanSessionTitle } from "../src/conversations/naming";
import { puppet, registryOf, until, World, type Say } from "./world";

function frame(
  type: string,
  native: Say,
  sessionId = "root",
  agentPath: string[] = [],
): RawEvent {
  return {
    kind: "frame",
    sessionId,
    agentPath,
    seq: 0,
    receivedAt: 1,
    body: { type, native, events: [] },
  } as RawEvent;
}

describe("native session titles", () => {
  it("reads a Codex thread on resume and ignores broadcasts and children", () => {
    const read = (record: RawEvent) => sessionTitle("codex", "root", record);
    const update = { threadId: "root", threadName: "New title" };
    expect(
      read(
        frame("thread/resume", { thread: { id: "root", name: "Saved title" } }),
      ),
    ).toBe("Saved title");
    expect(read(frame("thread/name/updated", update))).toBe("New title");
    expect(
      read(frame("thread/name/updated", { ...update, threadId: "other" })),
    ).toBeUndefined();
    expect(read(frame("thread/name/updated", update, "child"))).toBeUndefined();
    expect(
      read(frame("thread/name/updated", update, "root", ["child"])),
    ).toBeUndefined();
    expect(
      read(
        frame("thread/start", { thread: { id: "root", preview: "preview" } }),
      ),
    ).toBeUndefined();
  });

  it("takes only ACP session metadata, never a tool's title", () => {
    const read = (update: Say) =>
      sessionTitle(
        "kimi",
        "root",
        frame(String(update.sessionUpdate), { sessionId: "root", update }),
      );
    expect(
      read({ sessionUpdate: "session_info_update", title: "Project setup" }),
    ).toBe("Project setup");
    expect(
      read({ sessionUpdate: "session_info_update", title: null }),
    ).toBeUndefined();
    expect(
      read({ sessionUpdate: "tool_call", title: "Write file" }),
    ).toBeUndefined();
    // Claude and Codex use their own native title frames, never ACP session_info_update.
    expect(
      sessionTitle(
        "claude",
        "root",
        frame("session_info_update", {
          sessionId: "root",
          update: {
            sessionUpdate: "session_info_update",
            title: "Should ignore",
          },
        }),
      ),
    ).toBeUndefined();
    expect(
      sessionTitle(
        "codex",
        "root",
        frame("session_info_update", {
          sessionId: "root",
          update: {
            sessionUpdate: "session_info_update",
            title: "Should ignore",
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("preserves punctuation and bounds a single line by code points", () => {
    expect(cleanSessionTitle("  [UI]\n  修复\0登录？  ")).toBe(
      "[UI] 修复 登录？",
    );
    expect(cleanSessionTitle("...")).toBeUndefined();
    expect(cleanSessionTitle("𠮷".repeat(62))).toBe(`${"𠮷".repeat(60)}…`);
  });
});

const claudeTitle = (title: string) => ({
  type: "system",
  subtype: "session_title_changed",
  session_id: "native-1",
  title,
});

describe("following a session in the chat list", () => {
  it("skips the configured naming agent when the runtime names the chat", async () => {
    const p = puppet("claude");
    const launch = vi.spyOn(p.runtime, "session");
    const one = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const { agent, conversation } = await one.chat();
      await one.call("conversations", "setSettings", { agentId: agent.id });
      p.play((emit, send) => {
        send(claudeTitle("Native name"));
        emit({ kind: "text_delta", text: "Done", messageId: "one" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      const sent = await one.send({
        conversationId: conversation.id,
        text: "Find the bug",
      });
      await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(
        one.conversations().find((item) => item.id === conversation.id)?.name,
      ).toBe("Native name");
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        one.host.store.value(
          "SELECT count(*) FROM session WHERE purpose = 'naming'",
        ),
      ).toBe(0);
    } finally {
      await one.stop();
    }
  });

  it("shows a fallback before the title, tracks changes after the turn, and respects a rename", async () => {
    const p = puppet("claude");
    const launch = vi.spyOn(p.runtime, "session");
    const one = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const {
        conversation: { id },
      } = await one.chat();
      const chat = () => one.conversations().find((c) => c.id === id);
      let report!: (native: Say) => void;
      p.play((emit, send) => {
        report = send;
        send(claudeTitle("Ada · Old host label"));
        send(claudeTitle("  "));
        emit({ kind: "text_delta", text: "Hello", messageId: "one" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      const sent = await one.send({
        conversationId: id,
        text: "Fix the login bug",
      });
      await one.settled(id, expectPresent(sent.replies[0]).id, "done");
      expect(chat()).toMatchObject({
        name: "Fix the login bug",
        nameSource: "derived",
      });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(expectPresent(launch.mock.calls[0])[1].name).toBeUndefined();
      report(claudeTitle("Login repair"));
      await until(() => chat()?.name === "Login repair", "the session title");
      expect(chat()?.nameSource).toBe("session");
      report(claudeTitle("Login and logout"));
      await until(
        () => chat()?.name === "Login and logout",
        "the updated session title",
      );
      await one.call("conversations", "setSettings", { mode: "off" });
      report(claudeTitle("While disabled"));
      expect(
        one.host.store.value("SELECT name FROM conversation WHERE id = ?", id),
      ).toBe("Login and logout");
      await one.call("conversations", "setSettings", { mode: "session" });
      await one.call("conversations", "update", {
        conversationId: id,
        name: "My title",
      });
      report(claudeTitle("Late title"));
      expect(
        one.host.store.get(
          "SELECT name, name_source FROM conversation WHERE id = ?",
          id,
        ),
      ).toEqual({ name: "My title", name_source: "user" });
    } finally {
      await one.stop();
    }
  });

  it("reads a Codex title already reported at open, then ignores a replaced session", async () => {
    const p = puppet("codex");
    const original = p.session.rawEvents;
    let later!: () => void;
    vi.spyOn(p.session, "rawEvents").mockImplementation((receive, cursor) => {
      if (cursor?.afterSeq === -1 && cursor.sessionId === p.session.id) {
        receive(
          frame(
            "thread/resume",
            { thread: { id: p.session.id, name: "Existing thread" } },
            p.session.id,
          ),
        );
      }
      later = () => {
        receive(
          frame(
            "thread/name/updated",
            { threadId: p.session.id, threadName: "Stale" },
            p.session.id,
          ),
        );
      };
      return original(receive, cursor);
    });
    const one = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const {
        conversation: { id },
      } = await one.chat("Ada", "codex");
      p.play((emit) => {
        emit({ kind: "text_delta", text: "Hello", messageId: "one" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      const sent = await one.send({
        conversationId: id,
        text: "First message",
      });
      await one.settled(id, expectPresent(sent.replies[0]).id, "done");
      expect(one.conversations().find((c) => c.id === id)?.name).toBe(
        "Existing thread",
      );
      one.host.store.run(
        "UPDATE participant SET session_id = NULL WHERE conversation_id = ?",
        id,
      );
      later();
      expect(
        one.host.store.value("SELECT name FROM conversation WHERE id = ?", id),
      ).toBe("Existing thread");
    } finally {
      await one.stop();
    }
  });

  it("names a project's chat from the title of the turn in it, however many agents are recorded there", async () => {
    const p = puppet("claude");
    const one = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const ada = await one.agent("Ada");
      const bob = await one.agent("Bob");
      const { project } = await one.project();
      // Two agents are recorded in this historical project topic, and the turn addresses Ada
      // explicitly (projects no longer have a default runtime recipient). While it follows its
      // session, the title of the turn in it is the chat's.
      const topic = await one.legacyGroup(project.id, [ada.id, bob.id]);
      p.play((emit, send) => {
        send(claudeTitle("Typed errors"));
        emit({ kind: "text_delta", text: "Hello", messageId: "one" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      const sent = await one.send({
        conversationId: topic.id,
        text: "Hi",
        mentions: [ada.id],
      });
      await one.settled(topic.id, expectPresent(sent.replies[0]).id, "done");
      await until(
        () =>
          one.conversations().find((c) => c.id === topic.id)?.name ===
          "Typed errors",
        "the session title",
      );
    } finally {
      await one.stop();
    }
  });
  it.each(["off", "derived", "refined"])(
    "respects an explicit %s setting",
    async (mode) => {
      const p = puppet("claude");
      const one = await World.start({ runtimes: registryOf(p.runtime) });
      try {
        const { conversation } = await one.chat();
        await one.call("conversations", "setSettings", { mode });
        p.play((emit, send) => {
          send(claudeTitle("Unwanted title"));
          emit({ kind: "text_delta", text: "Hello", messageId: "one" });
          emit({ kind: "turn_ended", outcome: { kind: "completed" } });
        });
        const sent = await one.send({
          conversationId: conversation.id,
          text: "First message",
        });
        await one.settled(
          conversation.id,
          expectPresent(sent.replies[0]).id,
          "done",
        );
        expect(
          one.conversations().find((c) => c.id === conversation.id)?.name,
        ).toBe(mode === "off" ? conversation.name : "First message");
      } finally {
        await one.stop();
      }
    },
  );
});
