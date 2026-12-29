/*
 * Headless test harness for `p6-ssh-disconnect-replay.test.ts`.
 * Wires real SQLite `SessionStore`, `TaskRunner`, `TaskRunStore`, `Live`, and a persistent
 * simulated SSH daemon ring buffer. Never touches `~/.yuki`.
 */
import { Live, type SessionRecord } from "../src/sessions";
import { SessionStore } from "../src/sessions/store";
import { BugReviews } from "../src/tasks/bug-review";
import { TaskRunner } from "../src/tasks/runner";
import { TaskRunStore } from "../src/tasks/runs";
import { TaskStore } from "../src/tasks/store";
import { PriceCatalog } from "../src/usage/pricing";
import { createFakeSession } from "./session-fold-replay-fixtures";
import type { World } from "./world";

export const REMOTE_MACHINE_ID = "ssh-p6-remote-1";
export const BASE_AT = 1_770_000_000_000;

type FakeEmitBody = Parameters<ReturnType<typeof createFakeSession>["emit"]>[0];
type FakeSession = ReturnType<typeof createFakeSession>["session"];

export interface RemoteDaemonHarness {
  readonly nativeId: string;
  readonly session: FakeSession;
  readonly emit: (body: FakeEmitBody, seq: number) => void;
  readonly getPromptCalls: () => number;
}

export function mustBeDefined<T>(
  value: T | null | undefined,
  label = "value",
): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

export function createTestSessionStore(world: World): SessionStore {
  return new SessionStore(
    world.host.store,
    () => BASE_AT,
    new PriceCatalog(),
    undefined,
  );
}

/**
 * Wraps the shared OAR fake session as a persistent SSH daemon ring buffer:
 * survives Host disconnect/restart, replays retained events from `seq = 1` on reattach
 * (simulating lost host ack), and counts exact prompt/deliver invocations.
 */
export function createRemoteDaemon(nativeId: string): RemoteDaemonHarness {
  const fake = createFakeSession(nativeId);
  let promptCalls = 0;
  const wrapped: FakeSession = {
    ...fake.session,
    prompt: async (input) => {
      promptCalls += 1;
      return fake.session.prompt(input);
    },
    deliver: async (input, options) => {
      promptCalls += 1;
      return fake.session.deliver(input, options);
    },
  };
  return {
    nativeId,
    session: wrapped,
    emit: (body, seq) => {
      fake.emit(body, { seq, receivedAt: BASE_AT + seq * 10 });
    },
    getPromptCalls: () => promptCalls,
  };
}

export interface HarnessCounters {
  launches: number;
  reattaches: number;
  commits: number;
  settlements: number;
}

export interface HarnessOptions {
  readonly world: World;
  readonly sessionsStore: SessionStore;
  readonly projectId: string;
  readonly projectName: string;
  readonly repoDir: string;
  readonly workerId: string;
  readonly daemon: RemoteDaemonHarness;
  readonly counters: HarnessCounters;
  readonly getStanding: () => "online" | "trying" | "down";
  readonly standingListeners: Set<() => void>;
}

export function createRemoteRunner(opts: HarnessOptions): {
  readonly runner: TaskRunner;
  readonly activeLives: Set<Live>;
} {
  const { world, sessionsStore, daemon, counters } = opts;
  const runs = new TaskRunStore(world.host.store);
  const activeLives = new Set<Live>();

  const runner = new TaskRunner({
    store: world.host.store,
    dataDir: world.dataDir,
    chats: {
      reserveReply: (cid, agentId, runId) => {
        const reply = world.host.product.engine.timeline.append({
          conversationId: cid,
          kind: "message",
          author: "agent",
          agentId,
          text: "",
          status: "queued",
          data: { runId },
        });
        return { reply, seen: reply.seq };
      },
      reviewChat: () => "",
    },
    reviews: new BugReviews(world.host.store),
    engine: world.host.product.engine,
    board: world.host.product.tasks.board,
    tasks: new TaskStore(world.host.store),
    branchPrefix: () => "yuki",
    cleanup: {
      releaseTask: async () => ({
        id: "c",
        trigger: "finished",
        startedAt: 0,
        finishedAt: 0,
        counts: { removed: 0, kept: 0, failed: 0 },
        rows: [],
      }),
      run: async () => ({
        id: "c",
        trigger: "linked",
        startedAt: 0,
        finishedAt: 0,
        counts: { removed: 0, kept: 0, failed: 0 },
        rows: [],
      }),
      taking: () => false,
      schedule: () => undefined,
    },
    runs,
    agents: {
      get: (id) =>
        id === opts.workerId
          ? {
              id: opts.workerId,
              name: "RemoteWorker",
              instructions: "",
              persona: "",
              runtime: "claude",
              model: "claude-opus-5",
              thinkingLevel: null,
              machineId: REMOTE_MACHINE_ID,
              systemRole: null,
              avatarSeed: null,
              avatarSeeds: [],
              createdAt: 0,
              updatedAt: 0,
            }
          : undefined,
    },
    attachments: world.host.product.attachments,
    machine: () => ({
      id: "primary-local",
      kind: "primary",
      name: "Local",
      status: "online",
      fingerprint: null,
      home: null,
      os: null,
      createdAt: 0,
      lastSeenAt: null,
    }),
    machineOf: (): never => {
      throw new Error("unexpected machineOf");
    },
    projects: {
      get: (id) =>
        id === opts.projectId
          ? {
              id: opts.projectId,
              name: opts.projectName,
              mode: "local",
              machineId: REMOTE_MACHINE_ID,
              archived: false,
              description: "",
              directories: [],
              repos: [],
              checkouts: [],
            }
          : undefined,
    },
    conversations: {
      get: (id) => world.host.product.engine.conversations.get(id),
    },
    sessions: {
      ensure: world.host.product.sessions.ensure.bind(
        world.host.product.sessions,
      ),
      open: world.host.product.sessions.open.bind(world.host.product.sessions),
      get: (id) => sessionsStore.get(id),
      resumeTask: async (session) => {
        counters.reattaches += 1;
        const persisted = mustBeDefined(
          sessionsStore.get(session.id),
          "persisted session",
        );
        const live = new Live({
          record: persisted,
          session: daemon.session,
          resumed: true,
          instructed: true,
          remote: true,
          skipBefore: persisted.remoteSeq ?? -1,
          underWay: true,
          warn: () => {},
          onCommit: (open, rows, fold, seq, requests, runId) => {
            counters.commits += 1;
            sessionsStore.append(open.record, rows, fold, seq, requests, runId);
          },
          onChange: () => {},
          onIdle: () => {},
          onContext: () => {},
        });
        activeLives.add(live);
        return {
          live,
          outcome: mustBeDefined(live.rejoined, "live.rejoined"),
        };
      },
      recoverUsage: async () => undefined,
      runOver: () => {
        counters.settlements += 1;
      },
      detachRemote: () => () => undefined,
      refusedOf: async () => ({ mcpServers: "unsupported" }),
      takesImages: async () => false,
      isDaemonHosted: () => false,
      isLocalBrokerOnline: () => false,
    },
    ssh: {
      machineOf: (machineId) =>
        machineId === REMOTE_MACHINE_ID ? { id: machineId } : undefined,
      standing: (machineId) =>
        machineId === REMOTE_MACHINE_ID ? opts.getStanding() : "down",
      onChange: (handler) => {
        opts.standingListeners.add(handler);
        return () => {
          opts.standingListeners.delete(handler);
        };
      },
    },
    runtimeLabel: (id) => id,
    isFreeChat: () => false,
    alreadyDelivered: () => false,
    post: () => undefined,
    warn: () => undefined,
    reactToResults: () => false,
  });

  return { runner, activeLives };
}

export function seedRemoteTaskSession(
  sessionsStore: SessionStore,
  params: {
    readonly sessionId: string;
    readonly nativeId: string;
    readonly taskId: string;
    readonly conversationId: string;
    readonly agentId: string;
    readonly cwd: string;
  },
): SessionRecord {
  const record: SessionRecord = {
    id: params.sessionId,
    agentId: params.agentId,
    conversationId: params.conversationId,
    projectId: null,
    taskId: params.taskId,
    purpose: "task",
    runtime: "claude",
    nativeId: params.nativeId,
    cwd: params.cwd,
    model: "claude-opus-5",
    retired: false,
    createdAt: BASE_AT,
    updatedAt: BASE_AT,
    lastSeq: 0,
    context: null,
    remoteSeq: null,
    chargedUsage: null,
    usageSeq: null,
  };
  sessionsStore.insert(record);
  return mustBeDefined(sessionsStore.get(record.id), "seeded session");
}
