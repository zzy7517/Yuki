/*
 * N4 Swarm 0084 & Postmortem 132/160 + T07 Host resource service helper for
 * `blood-n4-n5-integration.test.ts`. Operates strictly on isolated temp dirs and DBs.
 */
import { systemNoticeOf } from "@yuki/client-contracts";
import type { Store } from "@yuki/host-core/store";
import { ConversationQueue } from "../../src/conversations/queue";
import { Conversations, Timeline } from "../../src/conversations/store";
import { MachineResourceService } from "../../src/machine-resources";
import { SshHosts } from "../../src/ssh/hosts";
import { pendingFor } from "../../src/swarms/core";
import { applyDelivery, SwarmStore } from "../../src/swarms/store";
import type { SwarmStateRecord } from "../../src/swarms/types";

export { isValidMachineResources } from "../../src/machine-resources";

export async function samplePrimaryResources(input: {
  readonly store: Store;
  readonly wire: ConstructorParameters<typeof SshHosts>[1]["wire"];
  readonly sessions: ConstructorParameters<
    typeof MachineResourceService
  >[0]["sessions"];
  readonly localDaemon: ConstructorParameters<
    typeof MachineResourceService
  >[0]["localDaemon"];
  readonly dataDir: string;
  readonly sshConfigDir: string;
  readonly diskPath: string;
}) {
  const service = new MachineResourceService({
    primaryId: "primary-blood-cp1",
    store: input.store,
    ssh: new SshHosts(input.store, {
      wire: input.wire,
      dataDir: input.dataDir,
      configDir: input.sshConfigDir,
      warn: () => undefined,
    }),
    sessions: input.sessions,
    localDaemon: input.localDaemon,
    diskPath: input.diskPath,
    timer: false,
  });
  return service.sampleMachine("primary-blood-cp1");
}

export interface Swarm0084Verification {
  readonly rolledBackCallbackRan: boolean;
  readonly rowAbsentAfterRollback: boolean;
  readonly deliveryCommitted: boolean;
  readonly notice: ReturnType<typeof systemNoticeOf>;
  readonly participantFound: boolean;
  readonly queuedReplies: number;
  readonly pausedAfterReload: boolean;
  readonly lastReadAfterReload: number;
  readonly postStopPendingSeqs: number[];
}

/**
 * Exercises Postmortems 132 & 160 on a real migrated `0084` SQLite DB:
 * same-tx rollback + same-tx commit (`message` + `conversation_input` + `swarm_delivery`),
 * client `systemNoticeOf` parsing (`kind: "swarmDelivery"`), and Full Stop board-tail
 * suppression across disk reload + post-stop human wake delivery.
 */
export function verifySwarm0084DeliveryAndStopAll(input: {
  readonly root: string;
  readonly repoDir: string;
  readonly store: Store;
  readonly nowMs: number;
}): Swarm0084Verification {
  const swarmId = "sw_0000004507";
  const workerConvId = "conv-swarm-worker-1";
  input.store.run(
    "INSERT INTO conversation (id, kind, name, project_id, swarm_id, created_at, updated_at) VALUES (?, 'group', ?, ?, ?, ?, ?)",
    workerConvId,
    "Swarm Worker A",
    "proj-1",
    swarmId,
    input.nowMs,
    input.nowMs,
  );
  input.store.run(
    "INSERT INTO participant (conversation_id, agent_id, invited_at) VALUES (?, ?, ?)",
    workerConvId,
    "agent-acp",
    input.nowMs,
  );

  const swarmStore = new SwarmStore(input.root, () => undefined, input.store);
  const conversations = new Conversations(input.store);
  const timeline = new Timeline(input.store);
  const queue = new ConversationQueue(input.store);
  const isoNow = new Date(input.nowMs).toISOString();

  const swarmState: SwarmStateRecord = {
    id: swarmId,
    title: "N4N5 Integration Swarm",
    taskId: "task-1",
    projectId: "proj-1",
    cwd: input.repoDir,
    machineId: "primary-blood-cp1",
    paused: false,
    nextSeq: 4,
    createdAt: isoNow,
    updatedAt: isoNow,
    channels: [{ name: "main" }],
    monitor: { alerts: 0 },
    members: new Map([
      [
        "coordinator",
        {
          name: "coordinator",
          role: "coordinator",
          conversationId: "conv-chat-1",
          agentId: "agent-acp",
          runtime: "acp.mock",
          channels: ["main"],
          cwd: input.repoDir,
          lastReadSeq: 3,
          joinedAt: isoNow,
        },
      ],
      [
        "worker-a",
        {
          name: "worker-a",
          role: "worker",
          conversationId: workerConvId,
          agentId: "agent-acp",
          runtime: "acp.mock",
          channels: ["main"],
          cwd: input.repoDir,
          lastReadSeq: 0,
          joinedAt: isoNow,
        },
      ],
    ]),
  };

  let rolledBackCallbackRan = false;
  try {
    input.store.transaction(() => {
      swarmStore.recordDelivery(swarmId, workerConvId, 3, 0, () => {
        rolledBackCallbackRan = true;
      });
      throw new Error("injected-0084-rollback");
    });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== "injected-0084-rollback"
    ) {
      throw error;
    }
  }
  const rowAfterRollback = input.store.get(
    "SELECT woke_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
    swarmId,
    workerConvId,
  );

  let deliveryCommitted = false;
  input.store.transaction(() => {
    const wakeMsg = timeline.append({
      conversationId: workerConvId,
      kind: "system",
      author: "system",
      text: "@worker-a handle post 2 and 3",
      data: {
        event: "swarm_delivery",
        swarmId,
        swarmTitle: swarmState.title,
        deliveryKind: "wake",
        postSeqs: [2, 3],
        from: "coordinator",
      },
    });
    const replyMsg = timeline.append({
      conversationId: workerConvId,
      kind: "message",
      author: "agent",
      agentId: "agent-acp",
      status: "queued",
      replyToId: wakeMsg.id,
      text: "",
    });
    input.store.run(
      "INSERT INTO conversation_input (conversation_id, message_id, reply_id) VALUES (?, ?, ?)",
      workerConvId,
      wakeMsg.id,
      replyMsg.id,
    );
    swarmStore.recordDelivery(swarmId, workerConvId, 3, 0, () => {
      deliveryCommitted = true;
    });
  });

  const workerRow = timeline.after(workerConvId, 0)[0];
  if (workerRow === undefined) {
    throw new Error("Expected committed swarm delivery message");
  }
  const notice = systemNoticeOf(workerRow);
  const participantFound =
    conversations.participant(workerConvId, "agent-acp") !== undefined;
  const queuedReplies = queue.replies().length;

  const boardTail = swarmState.nextSeq - 1;
  swarmState.paused = true;
  for (const member of swarmState.members.values()) {
    applyDelivery(member, boardTail, 0);
  }
  swarmStore.saveState(swarmState);

  const posts = [
    {
      seq: 2,
      agent: "coordinator",
      to: ["worker-a"],
      text: "pre-stop mention 2",
      time: isoNow,
    },
    {
      seq: 3,
      agent: "coordinator",
      to: ["worker-a"],
      text: "pre-stop mention 3",
      time: isoNow,
    },
    {
      seq: 4,
      agent: "you",
      to: ["worker-a"],
      text: "post-stop human wake",
      time: new Date(input.nowMs + 1000).toISOString(),
    },
  ];
  for (const post of posts) {
    swarmStore.appendPost(swarmId, post);
  }

  const reloaded = swarmStore
    .loadAll()
    .find((entry) => entry.state.id === swarmId);
  if (reloaded === undefined) {
    throw new Error("Expected reloaded swarm state");
  }
  swarmStore.restoreDeliveries(reloaded.state);
  const loadedWorker = reloaded.state.members.get("worker-a");
  if (loadedWorker === undefined) {
    throw new Error("Expected worker-a after reload");
  }
  const pausedAfterReload = reloaded.state.paused === true;
  const lastReadAfterReload = loadedWorker.lastReadSeq;
  reloaded.state.paused = false;
  const postStopPendingSeqs = pendingFor(loadedWorker, reloaded.posts).map(
    (post) => post.seq,
  );

  return {
    rolledBackCallbackRan,
    rowAbsentAfterRollback: rowAfterRollback === undefined,
    deliveryCommitted,
    notice,
    participantFound,
    queuedReplies,
    pausedAfterReload,
    lastReadAfterReload,
    postStopPendingSeqs,
  };
}
