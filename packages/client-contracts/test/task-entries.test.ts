/**
 * A task's timeline entries, read through the one module that knows their shapes
 * (`src/tasks.ts`): what a writer writes, a reader has to read, and who a comment is for.
 */
import type { AttachmentView, CommentDelivery } from "../src/index";
import { describe, expect, it } from "vitest";
import {
  askedDelivery,
  commentData,
  commentEntry,
  commentForExecutor,
  commentNames,
  conversationData,
  conversationEntry,
  statusData,
  statusEntry,
  titleData,
  titleEntry,
} from "../src/index";

describe("a status entry", () => {
  it("reads back what the host wrote, reason and all", () => {
    const data = statusData({
      from: "in_progress",
      to: "in_review",
      reason: "dependency_cancelled",
    });
    expect(statusEntry(data)).toEqual({
      from: "in_progress",
      to: "in_review",
      reason: "dependency_cancelled",
    });
    expect(statusEntry(statusData({ from: "todo", to: "done" }))).toEqual({
      from: "todo",
      to: "done",
      reason: null,
    });
  });

  it("reads an entry with no status as no move at all", () => {
    expect(statusEntry({ status: "in_review" })).toBeUndefined();
    expect(statusEntry({})).toBeUndefined();
    expect(statusEntry({ from: "todo", to: "nowhere" })).toBeUndefined();
  });
});

describe("a title entry", () => {
  it("reads back what the host wrote", () => {
    expect(
      titleEntry(titleData({ from: "Greet", to: "Greet, twice" })),
    ).toEqual({ from: "Greet", to: "Greet, twice" });
  });

  it("reads an entry with no title as no rename", () => {
    expect(titleEntry({})).toBeUndefined();
    expect(titleEntry({ from: "Greet" })).toBeUndefined();
  });
});

describe("a conversation entry", () => {
  it("reads a link to a chat, and the link taken away", () => {
    expect(
      conversationEntry(conversationData({ from: null, to: "chat-1" })),
    ).toEqual({ from: null, to: "chat-1" });
    expect(
      conversationEntry(conversationData({ from: "chat-1", to: null })),
    ).toEqual({ from: "chat-1", to: null });
    expect(conversationEntry({ from: null, to: null })).toBeUndefined();
  });
});

describe("a comment entry", () => {
  const file: AttachmentView = {
    id: "file-1",
    name: "hello.txt",
    contentType: "text/plain",
    size: 6,
  } as AttachmentView;

  it("reads back what the host wrote, a steer when it says nothing", () => {
    // A comment that says nothing writes nothing, which the task's store reads as `{}`.
    expect(
      commentEntry(
        commentData({ delivery: "steer", mentions: [], files: [] }) ?? {},
      ),
    ).toEqual({ delivery: "steer", mentions: [], files: [], clientId: null });
    const written = commentData({
      delivery: "record",
      mentions: ["ada"],
      files: [file],
      clientId: "retry-1",
    });
    expect(commentEntry(written!)).toEqual({
      delivery: "record",
      mentions: ["ada"],
      files: [file],
      clientId: "retry-1",
    });
  });

  it("writes nothing for a comment that says nothing", () => {
    expect(
      commentData({ delivery: "steer", mentions: [], files: [] }),
    ).toBeUndefined();
  });

  it("takes an entry it does not know as a plain steer", () => {
    expect(commentEntry({ delivery: "later", mentions: "ada" })).toEqual({
      delivery: "steer",
      mentions: [],
      files: [],
      clientId: null,
    });
  });

  it("is the executor's own when it names nobody or names the executor", () => {
    const answerable = (delivery: CommentDelivery, mentions: string[]) =>
      commentForExecutor(commentEntry({ delivery, mentions }), "ada");
    expect(commentNames([], "ada")).toBe(true);
    expect(commentNames(["grace"], "ada")).toBe(false);
    expect(commentNames(["grace", "ada"], "ada")).toBe(true);
    expect(answerable("steer", [])).toBe(true);
    expect(answerable("steer", ["grace"])).toBe(false);
    expect(answerable("steer", ["grace", "ada"])).toBe(true);
    // A note is handed to nobody, the executor included.
    for (const delivery of ["steer", "queue", "restart", "record"] as const)
      expect(answerable(delivery, [])).toBe(delivery !== "record");
    expect(answerable("record", ["ada"])).toBe(false);
  });
});

describe("askedDelivery", () => {
  it("is a steer when a call does not say, and refuses a word it does not know", () => {
    expect(askedDelivery(undefined)).toBe("steer");
    expect(askedDelivery("queue")).toBe("queue");
    expect(() => askedDelivery("later")).toThrow(/delivery is/);
  });
});
