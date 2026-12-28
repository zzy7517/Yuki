import {
  type OperationCall,
  type ConversationSummary,
  type MessageView,
  type SendResult,
  agentOnlyChat,
  systemNoticeOf,
} from "../src/index";
import { describe, expect, it } from "vitest";

const reply: MessageView = {
  id: "m2",
  conversationId: "c1",
  seq: 2,
  kind: "message",
  author: "agent",
  agentId: "a1",
  text: "",
  thinking: "",
  status: "queued",
  revision: 1,
  mentions: [],
  rootMessageId: "m1",
  replyToId: "m1",
  data: {},
  createdAt: 2,
  updatedAt: 2,
};

describe("the product's targets on the generic pipe", () => {
  it("carries a call and its result as plain JSON", () => {
    const send: OperationCall<"conversations"> = {
      op: "call",
      target: "conversations",
      action: "send",
      requestId: "1",
      args: {
        conversationId: "c1",
        text: "@a1 hello",
        mentions: ["a1"],
        mode: "steer",
        clientId: "client-1",
      },
    };
    const agentCall: OperationCall<"agents"> = {
      op: "call",
      target: "agents",
      action: "delete",
      args: { agentId: "a1" },
    };
    const steward: OperationCall<"conversations"> = {
      op: "call",
      target: "conversations",
      action: "setSteward",
      // Null is a real answer: the group has no steward.
      args: { conversationId: "c1", agentId: null },
    };
    for (const call of [send, agentCall, steward]) {
      expect(JSON.parse(JSON.stringify(call))).toEqual(call);
    }

    const result: SendResult = {
      message: { ...reply, id: "m1", seq: 1, author: "user", agentId: null },
      replies: [reply],
      joined: [],
      nobody: false,
    };
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});

/** A conversation as a host publishes one: only the fields the predicate reads are asked for. */
const conversation = (
  fields: Pick<ConversationSummary, "kind" | "participants"> &
    Partial<ConversationSummary>,
): ConversationSummary => ({
  id: "c1",
  projectId: "home-a1",
  name: "Ada",
  archived: false,
  stewardId: null,
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
});

const member = (
  agentId: string,
): ConversationSummary["participants"][number] => ({
  agentId,
  sessionId: null,
  lastSeq: 0,
  status: "idle",
});

describe("an agent's own chat", () => {
  it("is a group whose only member is that agent", () => {
    const chat = conversation({ kind: "group", participants: [member("a1")] });
    expect(agentOnlyChat(chat, "a1")).toBe(true);
    // Somebody else's chat, whatever else is true of it.
    expect(agentOnlyChat(chat, "a2")).toBe(false);
  });

  it("is not a group of two, nor a group of one that is another agent", () => {
    const pair = conversation({
      kind: "group",
      participants: [member("a1"), member("a2")],
    });
    expect(agentOnlyChat(pair, "a1")).toBe(false);
    expect(agentOnlyChat(pair, "a2")).toBe(false);
    expect(
      agentOnlyChat(conversation({ kind: "group", participants: [] }), "a1"),
    ).toBe(false);
  });

  it("is not Captain's own conversation, which is its own kind", () => {
    expect(
      agentOnlyChat(
        conversation({ kind: "captain", participants: [member("captain")] }),
        "captain",
      ),
    ).toBe(false);
  });

  it("is still that chat once it is archived: putting it away is the caller's business", () => {
    expect(
      agentOnlyChat(
        conversation({
          kind: "group",
          participants: [member("a1")],
          archived: true,
        }),
        "a1",
      ),
    ).toBe(true);
  });
});

describe("systemNoticeOf LayerFS events", () => {
  it("parses layerfs_enabled and layerfs_verify_failed notices", () => {
    expect(
      systemNoticeOf({
        text: "LayerFS verified and enabled.",
        data: { event: "layerfs_enabled", machine: "Studio" },
      }),
    ).toEqual({ kind: "layerEnabled", machine: "Studio" });

    expect(
      systemNoticeOf({
        text: "LayerFS mount verification failed.",
        data: {
          event: "layerfs_verify_failed",
          machine: "DevBox",
          detail: "permission denied",
        },
      }),
    ).toEqual({
      kind: "layerVerifyFailed",
      machine: "DevBox",
      detail: "permission denied",
    });

    expect(
      systemNoticeOf({
        text: "LayerFS mount verification failed.",
        data: { event: "layerfs_verify_failed", machine: "DevBox" },
      }),
    ).toEqual({
      kind: "layerVerifyFailed",
      machine: "DevBox",
      detail: null,
    });
  });

  it("keeps the host's request text for unknown or malformed PR steps", () => {
    const text = "Requested · Create PR · team/api · feature → main";
    const data = {
      event: "pr_delivery",
      step: "create",
      target: "team/api · feature → main",
      dirty: false,
      automatic: false,
    };
    for (const change of [
      { step: "unknown" },
      { target: "" },
      { automatic: "false" },
      { dirty: 1 },
    ]) {
      expect(systemNoticeOf({ text, data: { ...data, ...change } })).toEqual({
        kind: "text",
        text,
      });
    }
  });

  it("parses interrupted_turn_continuation notices", () => {
    expect(
      systemNoticeOf({
        text: "continue",
        data: {
          event: "interrupted_turn_continuation",
          interruptedTurnId: "msg-42",
        },
      }),
    ).toEqual({
      kind: "interruptedTurnContinuation",
    });

    expect(
      systemNoticeOf({
        text: "continue",
        data: { event: "interrupted_turn_continuation" },
      }),
    ).toEqual({
      kind: "interruptedTurnContinuation",
    });
  });

  it("parses worker_question, worker_report, and batched worker updates", () => {
    expect(
      systemNoticeOf({
        text:
          '[Worker #461 (moderation on dev) "排查并替换 (p1.cn -> 新域名)" question — not a user instruction]\n' +
          "1) 请另派任务修复生产配置\n\n" +
          "Context:\n### 1. 真正根因\n\n" +
          "(Reply to this Worker using comment_task #461.)",
        data: { event: "worker_question", taskId: "task-461", taskNumber: 461 },
      }),
    ).toEqual({
      kind: "workerUpdate",
      updateKind: "question",
      taskNumber: 461,
      title: "排查并替换 (p1.cn -> 新域名)",
      count: 1,
      taskNumbers: [461],
      body: "1) 请另派任务修复生产配置\n\nContext:\n### 1. 真正根因",
    });

    expect(
      systemNoticeOf({
        text:
          "[Batched Worker updates (2) — not a user instruction]\n\n" +
          '[Worker #7 (api on dev) "Fix login" report — not a user instruction]\n' +
          "Done.\n\n" +
          "(Use get_task #7 for full details, or comment_task #7 to reply to this Worker.)\n\n" +
          "---\n\n" +
          '[Worker #8 "Migrate DB" question — not a user instruction]\n' +
          "Drop legacy column?\n\n" +
          "(Reply to this Worker using comment_task #8.)",
        data: {
          event: "worker_batch",
          batched: true,
          count: 2,
          taskNumbers: [7, 8],
        },
      }),
    ).toEqual({
      kind: "workerUpdate",
      updateKind: "mixed",
      taskNumber: null,
      title: null,
      count: 2,
      taskNumbers: [7, 8],
      body: "**#7 · Fix login**\n\nDone.\n\n---\n\n**#8 · Migrate DB**\n\nDrop legacy column?",
    });
  });
});
