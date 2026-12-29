// Run by the Blood migration test against its temporary Host database.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { systemNoticeOf } from "@yuki/client-contracts";
import { Store } from "@yuki/host-core/store";
import { ConversationQueue } from "../../src/conversations/queue";
import { Conversations, Timeline } from "../../src/conversations/store";

const path = process.argv[2];
assert.ok(path !== undefined);
const db = new DatabaseSync(path);
try {
  const store = new Store(db);
  const queue = new ConversationQueue(store);
  const timeline = new Timeline(store);
  const conversations = new Conversations(store);
  const replies = queue.replies();
  assert.equal(replies.length, 1);
  const reply = replies[0];
  assert.ok(reply);
  assert.equal(reply.conversation_id, "conv-wa");
  assert.equal(reply.agent_id, "ag-a");
  assert.ok(conversations.participant(reply.conversation_id, reply.agent_id));
  const wake = timeline.after(reply.conversation_id, 0)[0];
  assert.ok(wake);
  assert.deepEqual(systemNoticeOf(wake), {
    kind: "swarmDelivery",
    swarmId: "sw_0000000042",
    swarmTitle: "Real Schema Swarm",
    deliveryKind: "wake",
    postSeqs: [2, 3],
    from: "coordinator",
    body: "real wake body",
  });
  assert.equal(timeline.get(reply.id)?.replyToId, wake.id);
  assert.ok(queue.pending(reply.id));
  assert.ok(timeline.transition(reply.id, ["queued"], "working"));
  assert.ok(!queue.pending(reply.id));

  const lanes = queue.lanes();
  assert.equal(lanes.length, 1);
  const lane = lanes[0];
  assert.ok(lane);
  assert.equal(lane.taskId, "t-42");
  assert.equal(lane.agentId, null);
  const chat = conversations.taskChatId(lane.taskId);
  assert.ok(chat !== undefined);
  const input = queue.inputs(chat, lane.agentId)[0];
  assert.ok(input && input.message_id !== null);
  assert.equal(timeline.get(input.message_id)?.text, "coord wake");
  queue.consumed(chat, lane.agentId, input.seq);
} finally {
  db.close();
}

// Neither consumer should pick up an already started turn on restart.
const reopened = new DatabaseSync(path);
try {
  const queue = new ConversationQueue(new Store(reopened));
  assert.deepEqual(queue.replies(), []);
  assert.deepEqual(queue.lanes(), []);
} finally {
  reopened.close();
}
