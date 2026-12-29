import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { SwarmGetResult, SwarmSnapshotView } from "@yuki/client-contracts";
import { SwarmService } from "../src/swarms/service";
import type {
  SwarmActor,
  SwarmBlockedKind,
  SwarmConversationInspection,
  SwarmDeliveryPayload,
  SwarmMemberProbe,
  SwarmRuntimeAdapter,
  SwarmStartChatInput,
  SwarmStartChatResult,
  SwarmWorkingCopyInput,
  SwarmWorkingCopyResult,
} from "../src/swarms/types";

class AsksFakeAdapter implements SwarmRuntimeAdapter {
  readonly eligible = new Set<string>(["coord-conv"]);
  readonly inspections = new Map<string, SwarmConversationInspection>();
  readonly probes = new Map<string, SwarmMemberProbe>();
  readonly deliveries: {
    conversationId: string;
    payload: SwarmDeliveryPayload;
  }[] = [];
  nextChat = 1;

  constructor() {
    this.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-1",
    });
    this.probes.set("coord-conv", makeProbe("idle"));
  }

  canSwarm(conversationId: string): boolean {
    return this.eligible.has(conversationId);
  }

  inspectConversation(
    conversationId: string,
  ): SwarmConversationInspection | undefined {
    return this.inspections.get(conversationId);
  }

  probeMember(conversationId: string): SwarmMemberProbe {
    return this.probes.get(conversationId) ?? makeProbe("idle");
  }

  async createMemberChat(
    input: SwarmStartChatInput,
  ): Promise<SwarmStartChatResult> {
    const id = `conv-${String(this.nextChat)}`;
    this.nextChat += 1;
    const agentId = `agent-${input.memberName}`;
    this.eligible.add(id);
    this.inspections.set(id, {
      agentId,
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: input.cwd,
      projectId: "proj-1",
    });
    this.probes.set(id, makeProbe("idle"));
    return {
      conversationId: id,
      agentId,
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
    };
  }

  deliverMessage(
    conversationId: string,
    _agentId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean {
    this.deliveries.push({ conversationId, payload });
    commitDelivery?.();
    return true;
  }

  async stopMemberChat(): Promise<void> {}

  archiveMemberChat(): boolean {
    return true;
  }

  async switchMemberModel(
    _conversationId: string,
    _agentId: string,
    model: string,
  ): Promise<{ readonly model: string }> {
    return { model };
  }

  async prepareWorkingCopy(
    input: SwarmWorkingCopyInput,
  ): Promise<SwarmWorkingCopyResult> {
    return { cwd: input.baseCwd };
  }
}

function makeProbe(
  status: SwarmMemberProbe["status"],
  blockedKind?: SwarmBlockedKind,
): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy: status === "working",
    hasActiveSession: true,
    hasCompletedTurn: true,
    status,
    ...(blockedKind !== undefined ? { blockedKind } : {}),
  };
}

const coordActor: SwarmActor = {
  kind: "conversation",
  conversationId: "coord-conv",
  agentId: "agent-coord",
};

const youActor: SwarmActor = { kind: "you" };

const tempDirs: string[] = [];
const services: SwarmService[] = [];

function requireSnapshot(res: SwarmGetResult): SwarmSnapshotView {
  if ("members" in res) {
    return res;
  }
  throw new Error("expected full swarm snapshot");
}

function createAsksHarness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "setsuna-swarm-asks-"));
  tempDirs.push(dir);
  const adapter = new AsksFakeAdapter();
  let now = Date.UTC(2026, 11, 29, 0, 0, 0);
  const service = new SwarmService({
    dataDir: dir,
    adapter,
    now: () => now,
    timer: false,
  });
  services.push(service);

  const asksOf = (swarmId: string): number[] => {
    const snap = service.snapshot({ swarmId });
    if ("swarm" in snap && snap.swarm !== null) {
      return snap.swarm.asks;
    }
    throw new Error("expected full snapshot");
  };

  return {
    dir,
    adapter,
    service,
    asksOf,
    getNow: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterEach(() => {
  for (const service of services.splice(0)) {
    service.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenAsks & noteAnswer parity (Alma asks_test.go #25-#31)", () => {
  test("#25 TestAskIsOverOnceAnsweredInTheChat (and on the board)", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });

    // Coordinator asks @you (seq 2).
    const ask1 = h.service.post(coordActor, {
      text: "@you pick option A or B?",
    });
    expect(ask1.post.seq).toBe(2);
    await h.service.sweep(); // records seen[coordinator] = 2 & stoppedAt
    expect(h.asksOf(added.swarm)).toEqual([2]);

    // User-initiated turn in coordinator chat (not started by service) clears the ask.
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([]);

    // New @you post (seq 3) appears in asks, and posting as `you` on board clears it.
    const ask2 = h.service.post(coordActor, { text: "@you confirm deploy?" });
    expect(ask2.post.seq).toBe(3);
    expect(h.asksOf(added.swarm)).toEqual([3]);

    h.service.post(youActor, {
      swarmId: added.swarm,
      text: "@coordinator go ahead",
    });
    expect(h.asksOf(added.swarm)).toEqual([]);

    // Direct Setsuna hook `onUserChatMessage` also clears a new open ask immediately.
    const ask3 = h.service.post(coordActor, { text: "@you approve rollback?" });
    expect(h.asksOf(added.swarm)).toEqual([ask3.post.seq]);
    h.service.onUserChatMessage("coord-conv");
    expect(h.asksOf(added.swarm)).toEqual([]);
  });

  test("#26 TestAskStaysThroughTurnsTheServiceStarts", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserActor: SwarmActor = {
      kind: "conversation",
      conversationId: added.added[0]?.conversationId ?? "",
      agentId: "agent-parser",
    };

    // Coordinator posts @you (seq 2).
    const ask = h.service.post(coordActor, { text: "@you need API key" });
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([ask.post.seq]);

    // Worker reports to @coordinator -> service delivers batch to coordinator (sets promptedAt).
    h.service.post(parserActor, { text: "@coordinator tests green" });
    h.advance(4000);
    await h.service.sweep();
    expect(
      h.adapter.deliveries.some((d) => d.conversationId === "coord-conv"),
    ).toBe(true);

    // Coordinator starts working within ownTurnMs (30s) -> ask hidden while working...
    h.advance(1000);
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([]);

    // ...and REAPPEARS once coordinator goes idle again!
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([ask.post.seq]);
  });

  test("#27 TestAskByAWorker: cleared by coordinator reply OR user turn in coordinator chat", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserActor: SwarmActor = {
      kind: "conversation",
      conversationId: added.added[0]?.conversationId ?? "",
      agentId: "agent-parser",
    };

    // Branch A: worker asks @you -> coordinator replies to @parser -> ask cleared.
    const askA = h.service.post(parserActor, {
      text: "@you should I migrate v1?",
    });
    expect(h.asksOf(added.swarm)).toEqual([askA.post.seq]);

    h.service.post(coordActor, { text: "@parser yes, migrate v1" });
    expect(h.asksOf(added.swarm)).toEqual([]);

    // Branch B: worker asks @you again -> user starts turn in coordinator chat -> ask cleared.
    const askB = h.service.post(parserActor, {
      text: "@you what about v2?",
    });
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([askB.post.seq]);

    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([]);
  });

  test("#28 TestOnlyQuestionsAsk: [done] never asks, working hides until idle, end() clears", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor: SwarmActor = {
      kind: "conversation",
      conversationId: parserConv,
      agentId: "agent-parser",
    };

    // [done] post mentioning @you NEVER appears in asks.
    h.service.post(parserActor, {
      text: "@coordinator @you [done] all tests pass",
    });
    expect(h.asksOf(added.swarm)).toEqual([]);

    // Reopen worker, then worker posts @you while working -> hidden until idle.
    h.service.post(coordActor, { text: "@parser check lint too" });
    h.adapter.probes.set(parserConv, makeProbe("working"));
    const question = h.service.post(parserActor, {
      text: "@you keep strict mode?",
    });
    expect(h.asksOf(added.swarm)).toEqual([]);

    h.adapter.probes.set(parserConv, makeProbe("idle"));
    expect(h.asksOf(added.swarm)).toEqual([question.post.seq]);

    // End() clears open asks.
    await h.service.end(youActor, { swarmId: added.swarm });
    expect(h.asksOf(added.swarm)).toEqual([]);
  });

  test("#29 TestAskAnsweredOnTheCard: blocked(ask) clears, blocked(approve) keeps", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });

    // Case 1: working -> blocked(approve) -> working -> idle KEEPS open ask.
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    const ask1 = h.service.post(coordActor, { text: "@you confirm schema?" });

    h.adapter.probes.set("coord-conv", makeProbe("blocked", "approve"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([ask1.post.seq]);

    // Case 2: working -> blocked(ask) -> working -> idle CLEARS open ask.
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("blocked", "ask"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([]);

    // Case 3: direct `onNativeAskAnswered` hook also clears an open ask.
    const ask2 = h.service.post(coordActor, { text: "@you choose region?" });
    expect(h.asksOf(added.swarm)).toEqual([ask2.post.seq]);
    h.service.onNativeAskAnswered("coord-conv");
    expect(h.asksOf(added.swarm)).toEqual([]);
  });

  test("#30 TestLimitIsNoQuestion: usage_limit/disconnected map to stopped with blocked=0", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor: SwarmActor = {
      kind: "conversation",
      conversationId: parserConv,
      agentId: "agent-parser",
    };

    // Post an @you ask from parser to prove openAsks runs BEFORE blocked->stopped remap.
    const ask = h.service.post(parserActor, {
      text: "@you retry after quota?",
    });

    // usage_limit -> state "stopped", counts.blocked = 0, counts.stopped = 1, ask still open.
    h.adapter.probes.set(parserConv, makeProbe("blocked", "usage_limit"));
    const limitSnap = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(limitSnap.members.find((m) => m.name === "parser")?.state).toBe(
      "stopped",
    );
    expect(limitSnap.swarm.counts.blocked).toBe(0);
    expect(limitSnap.swarm.counts.stopped).toBe(1);
    expect(limitSnap.swarm.asks).toEqual([ask.post.seq]);

    // disconnected -> state "stopped", counts.blocked = 0, counts.stopped = 1.
    h.adapter.probes.set(parserConv, makeProbe("blocked", "disconnected"));
    const discSnap = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(discSnap.members.find((m) => m.name === "parser")?.state).toBe(
      "stopped",
    );
    expect(discSnap.swarm.counts.blocked).toBe(0);
    expect(discSnap.swarm.counts.stopped).toBe(1);

    // approve -> state "blocked", counts.blocked = 1.
    h.adapter.probes.set(parserConv, makeProbe("blocked", "approve"));
    const approveSnap = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(approveSnap.members.find((m) => m.name === "parser")?.state).toBe(
      "blocked",
    );
    expect(approveSnap.swarm.counts.blocked).toBe(1);

    // unspecified blockedKind -> state "blocked", counts.blocked = 1.
    h.adapter.probes.set(parserConv, makeProbe("blocked"));
    const bareSnap = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(bareSnap.members.find((m) => m.name === "parser")?.state).toBe(
      "blocked",
    );
    expect(bareSnap.swarm.counts.blocked).toBe(1);
  });

  test("#31 TestAnsweredOutlivesARestart: Member.answered persisted across reload", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });

    const ask = h.service.post(coordActor, { text: "@you confirm release?" });
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([ask.post.seq]);

    // User answers in coordinator chat -> answered persisted to swarm.json.
    h.adapter.probes.set("coord-conv", makeProbe("working"));
    await h.service.sweep();
    h.adapter.probes.set("coord-conv", makeProbe("idle"));
    await h.service.sweep();
    expect(h.asksOf(added.swarm)).toEqual([]);

    // Dispose and reload into a brand-new SwarmService instance.
    h.service.dispose();
    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();

    const snap = reloaded.snapshot({ swarmId: added.swarm });
    expect("swarm" in snap && snap.swarm !== null).toBe(true);
    if ("swarm" in snap && snap.swarm !== null) {
      expect(snap.swarm.asks).toEqual([]);
    }
  });

  test("Red-team P1 #10: stallText & stallTick use remapped states so usage_limit/disconnected are not labeled waiting-on-user", async () => {
    const h = createAsksHarness();
    const added = await h.service.add(coordActor, {
      name: "limited",
      brief: "work",
    });
    const limitedConv = added.added[0]?.conversationId ?? "";
    const askWorker = await h.service.add(coordActor, {
      name: "asker",
      brief: "ask",
    });
    const askerConv = askWorker.added[0]?.conversationId ?? "";

    // limited hit usage_limit (remapped to stopped); asker is genuinely blocked on approve.
    h.adapter.probes.set(limitedConv, makeProbe("blocked", "usage_limit"));
    h.adapter.probes.set(askerConv, makeProbe("blocked", "approve"));

    for (let i = 0; i < 10; i += 1) {
      h.advance(30_000);
      await h.service.sweep();
    }

    const snap = requireSnapshot(h.service.snapshot({ swarmId: added.swarm }));
    const stall = snap.posts.find((p) => p.kind === "stall");
    expect(stall).toBeDefined();
    expect(stall?.text).toContain("asker (waiting on the user)");
    expect(stall?.text).not.toContain("limited (waiting on the user)");

    // When EVERY live member is remapped to stopped (usage_limit / disconnected), stallTick emits zero further stalls.
    const countBefore = snap.posts.filter((p) => p.kind === "stall").length;
    h.adapter.probes.set("coord-conv", makeProbe("blocked", "disconnected"));
    h.adapter.probes.set(askerConv, makeProbe("blocked", "usage_limit"));
    for (let i = 0; i < 30; i += 1) {
      h.advance(60_000);
      await h.service.sweep();
    }
    const snapAfter = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(snapAfter.posts.filter((p) => p.kind === "stall")).toHaveLength(
      countBefore,
    );
  });
});
