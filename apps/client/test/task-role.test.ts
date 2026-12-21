import type { MessageView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  resolveTaskMessageRole,
  senderWithRole,
  type TaskRoleContext,
} from "../src/pages/chat/task-role";

const msg = (id: string, fields: Partial<MessageView> = {}): MessageView => ({
  id,
  conversationId: "c1",
  seq: 1,
  kind: "message",
  author: "agent",
  agentId: "xiaowan",
  text: "hello",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: id,
  replyToId: null,
  data: {},
  createdAt: 1000,
  updatedAt: 1000,
  ...fields,
});

test("explicit taskRole separates Leader and Executor even when agentId is identical", () => {
  const ctx: TaskRoleContext = {
    isTask: true,
    executorId: "xiaowan",
    leaderIds: ["xiaowan"],
  };
  expect(
    resolveTaskMessageRole(msg("r1", { data: { taskRole: "executor" } }), ctx),
  ).toBe("executor");
  expect(
    resolveTaskMessageRole(
      msg("l1", { data: { taskRole: "leader", joined: ["xiaowan"] } }),
      ctx,
      { steered: true },
    ),
  ).toBe("leader");
  // Cross-worker / reviewer explicit roles are never coerced to Leader or Executor.
  expect(
    resolveTaskMessageRole(msg("w1", { data: { taskRole: "worker" } }), ctx),
  ).toBeUndefined();
  expect(
    resolveTaskMessageRole(
      msg("rev1", { data: { taskRole: "reviewer" } }),
      ctx,
    ),
  ).toBeUndefined();
});

test("legacy task rows without taskRole separate same-ID Leader steers from Executor replies and progress notes", () => {
  const ctx: TaskRoleContext = {
    isTask: true,
    executorId: "xiaowan",
    leaderIds: ["xiaowan"],
  };
  // Task run reply -> executor.
  expect(
    resolveTaskMessageRole(msg("r1", { data: { taskRunId: "run-105" } }), ctx),
  ).toBe("executor");
  // Executor progress note -> executor.
  expect(
    resolveTaskMessageRole(msg("c1", { data: {} }), ctx, { progress: true }),
  ).toBe("executor");
  // External steered comment with same agentId -> leader.
  expect(
    resolveTaskMessageRole(
      msg("l1", { data: { joined: ["xiaowan"], woke: [] } }),
      ctx,
      { steered: true },
    ),
  ).toBe("leader");
  // Post-run missed/queued comment with same agentId -> leader.
  expect(resolveTaskMessageRole(msg("l2", { data: { joined: [] } }), ctx)).toBe(
    "leader",
  );
  expect(
    resolveTaskMessageRole(msg("l3", { data: { delivery: "queue" } }), ctx),
  ).toBe("leader");
  // Legacy cross-worker prefix is never misclassified.
  expect(
    resolveTaskMessageRole(
      msg("w1", { text: "[Worker #104 → #105, not a user instruction]\nHi" }),
      ctx,
    ),
  ).toBeUndefined();
});

test("different executor and non-task chats resolve roles without false positives", () => {
  const diffCtx: TaskRoleContext = {
    isTask: true,
    executorId: "cursor-devbox",
    leaderIds: ["xiaowan"],
  };
  expect(
    resolveTaskMessageRole(
      msg("r1", { agentId: "cursor-devbox", data: { taskRunId: "run-96" } }),
      diffCtx,
    ),
  ).toBe("executor");
  expect(
    resolveTaskMessageRole(
      msg("l1", {
        agentId: "xiaowan",
        data: { joined: ["cursor-devbox"], woke: [] },
      }),
      diffCtx,
      { steered: true },
    ),
  ).toBe("leader");
  expect(
    resolveTaskMessageRole(
      msg("other", { agentId: "bob", data: { joined: ["cursor-devbox"] } }),
      diffCtx,
      { steered: true },
    ),
  ).toBeUndefined();

  // Ordinary non-task chat adds no task role badge.
  expect(
    resolveTaskMessageRole(msg("m1", { data: {} }), { isTask: false }),
  ).toBeUndefined();
  expect(resolveTaskMessageRole(msg("m2", { data: {} }))).toBeUndefined();

  // Accessible name preserves real name and appends localized role.
  expect(senderWithRole("Xiaowan", "leader")).toBe("Xiaowan · Leader");
  expect(senderWithRole("Xiaowan", "executor")).toBe("Xiaowan · Executor");
  expect(senderWithRole("Xiaowan", undefined)).toBe("Xiaowan");
});
