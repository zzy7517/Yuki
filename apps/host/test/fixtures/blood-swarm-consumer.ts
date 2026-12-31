// Run by the Blood migration test (`postmortem 140`) against its temporary Host database.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { systemNoticeOf } from "@yuki/client-contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  assert.equal(typeof value, "string");
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  assert.equal(typeof value, "number");
  return typeof value === "number" ? value : 0;
}

function queryPendingReplies(db: DatabaseSync): Record<string, unknown>[] {
  const rows: unknown[] = db
    .prepare(
      `SELECT m.id, m.conversation_id, m.agent_id, m.reply_to_id
         FROM message m
         JOIN conversation c ON c.id = m.conversation_id
        WHERE m.author = 'agent'
          AND m.status = 'queued'
          AND c.task_id IS NULL
        ORDER BY m.seq ASC`,
    )
    .all();
  return rows.filter((row) => isRecord(row));
}

function queryPendingLanes(db: DatabaseSync): Record<string, unknown>[] {
  const rows: unknown[] = db
    .prepare(
      `SELECT DISTINCT c.task_id AS taskId, ci.reviewer_id AS agentId, c.id AS conversationId
         FROM conversation_input ci
         JOIN conversation c ON c.id = ci.conversation_id
        WHERE c.task_id IS NOT NULL`,
    )
    .all();
  return rows.filter((row) => isRecord(row));
}

const path = process.argv[2];
assert.ok(path !== undefined);
const db = new DatabaseSync(path);
try {
  const replies = queryPendingReplies(db);
  assert.equal(replies.length, 1);
  const reply = replies[0];
  assert.ok(reply);
  const replyId = asString(reply.id);
  const convId = asString(reply.conversation_id);
  const agentId = asString(reply.agent_id);
  assert.equal(convId, "conv-wa");
  assert.equal(agentId, "ag-a");

  const participant = db
    .prepare(
      "SELECT 1 FROM participant WHERE conversation_id = ? AND agent_id = ?",
    )
    .get(convId, agentId);
  assert.ok(participant !== undefined);

  const wake: unknown = db
    .prepare(
      "SELECT id, author, text, data FROM message WHERE conversation_id = ? AND seq > 0 ORDER BY seq ASC LIMIT 1",
    )
    .get(convId);
  assert.ok(isRecord(wake));
  const wakeData: unknown =
    typeof wake.data === "string" && wake.data !== ""
      ? JSON.parse(wake.data)
      : undefined;
  assert.deepEqual(
    systemNoticeOf({
      text: asString(wake.text),
      data: isRecord(wakeData) ? wakeData : {},
    }),
    {
      kind: "swarmDelivery",
      swarmId: "sw_0000000042",
      swarmTitle: "Real Schema Swarm",
      deliveryKind: "wake",
      postSeqs: [2, 3],
      from: "coordinator",
      body: "real wake body",
    },
  );
  assert.equal(reply.reply_to_id, wake.id);

  const pendingBefore = db
    .prepare("SELECT 1 FROM message WHERE id = ? AND status = 'queued'")
    .get(replyId);
  assert.ok(pendingBefore !== undefined);
  const updated = db
    .prepare(
      "UPDATE message SET status = 'working' WHERE id = ? AND status = 'queued'",
    )
    .run(replyId);
  assert.equal(updated.changes, 1);
  const pendingAfter = db
    .prepare("SELECT 1 FROM message WHERE id = ? AND status = 'queued'")
    .get(replyId);
  assert.equal(pendingAfter, undefined);

  const lanes = queryPendingLanes(db);
  assert.equal(lanes.length, 1);
  const lane = lanes[0];
  assert.ok(lane);
  assert.equal(lane.taskId, "t-42");
  assert.equal(lane.agentId, null);
  const chat = asString(lane.conversationId);
  const input: unknown = db
    .prepare(
      "SELECT seq, message_id FROM conversation_input WHERE conversation_id = ? AND reviewer_id IS NULL ORDER BY seq ASC LIMIT 1",
    )
    .get(chat);
  assert.ok(isRecord(input) && typeof input.message_id === "string");
  const inputMsg: unknown = db
    .prepare("SELECT text FROM message WHERE id = ?")
    .get(input.message_id);
  assert.ok(isRecord(inputMsg));
  assert.equal(inputMsg.text, "coord wake");
  db.prepare(
    "DELETE FROM conversation_input WHERE conversation_id = ? AND reviewer_id IS NULL AND seq <= ?",
  ).run(chat, asNumber(input.seq));
} finally {
  db.close();
}

// Neither consumer should pick up an already started turn on restart.
const reopened = new DatabaseSync(path);
try {
  assert.deepEqual(queryPendingReplies(reopened), []);
  assert.deepEqual(queryPendingLanes(reopened), []);
} finally {
  reopened.close();
}
