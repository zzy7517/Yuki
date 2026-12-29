import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { describe, expect, it } from "vitest";
import {
  OPERATION_ACTIONS,
  STATE_TARGET_SECTIONS,
  isKnownStateTarget,
  sectionsOfStateTarget,
  swarmDeliveryKinds,
  systemNoticeOf,
  type OperationArgsOf,
  type OperationCall,
  type OperationResultOf,
  type StateListItemOf,
  type StateSectionPayloadOf,
  type SwarmChangedEvent,
  type SwarmChannelView,
  type SwarmCountsView,
  type SwarmDeliveryKind,
  type SwarmDoneView,
  type SwarmEdgeView,
  type SwarmGetResult,
  type SwarmInfoView,
  type SwarmMemberRole,
  type SwarmMemberState,
  type SwarmMemberView,
  type SwarmPlanGoal,
  type SwarmPlanThread,
  type SwarmPlanView,
  type SwarmPostKind,
  type SwarmPostView,
  type SwarmSnapshotView,
  type SwarmSummaryMemberView,
  type SwarmSummaryView,
  type SwarmWorkspaceStrategy,
} from "../src/index";

function describeGetResult(result: SwarmGetResult): string {
  if (result.unchanged === true) {
    return `unchanged:${result.etag}`;
  }
  if (result.swarm === null) {
    return "missing";
  }
  return `snapshot:${result.swarm.id}:${result.etag}`;
}

describe("swarm wire catalog and contract shapes", () => {
  it("keeps PROTOCOL_VERSION = 1 and exports swarm operation and state catalogs", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(OPERATION_ACTIONS.swarms).toEqual([
      "list",
      "get",
      "post",
      "kill",
      "end",
    ]);
    expect(STATE_TARGET_SECTIONS.swarms).toEqual(["list"]);
    expect(isKnownStateTarget("swarms")).toBe(true);
    expect(sectionsOfStateTarget("swarms")).toEqual(["list"]);
    expect(swarmDeliveryKinds).toEqual(["intro", "wake", "revive", "nudge"]);
  });

  it("carries all swarm RPC calls and results as plain JSON", () => {
    const calls: OperationCall<"swarms">[] = [
      {
        op: "call",
        target: "swarms",
        action: "list",
        requestId: "r1",
        args: { limit: 25 },
      },
      {
        op: "call",
        target: "swarms",
        action: "get",
        requestId: "r2",
        args: { conversationId: "c-coord", etag: "etag-1" },
      },
      {
        op: "call",
        target: "swarms",
        action: "post",
        requestId: "r3",
        args: {
          swarmId: "sw_0123456789",
          text: "@api status?",
          channel: "ops",
        },
      },
      {
        op: "call",
        target: "swarms",
        action: "kill",
        requestId: "r4",
        args: { swarmId: "sw_0123456789", name: "api" },
      },
      {
        op: "call",
        target: "swarms",
        action: "end",
        requestId: "r5",
        args: { swarmId: "sw_0123456789", summary: "All tasks merged." },
      },
    ];
    for (const call of calls) {
      const encoded = JSON.stringify(call);
      expect(JSON.parse(encoded)).toEqual(call);
    }

    const listArgs: OperationArgsOf<"swarms", "list"> = {};
    const getArgs: OperationArgsOf<"swarms", "get"> = {
      swarmId: "sw_0123456789",
    };
    expect(listArgs).toEqual({});
    expect(getArgs.swarmId).toBe("sw_0123456789");

    const roles: SwarmMemberRole[] = ["coordinator", "worker"];
    const states: SwarmMemberState[] = [
      "starting",
      "working",
      "waiting",
      "blocked",
      "stopped",
      "killed",
    ];
    const strategies: SwarmWorkspaceStrategy[] = ["inherit", "share", "branch"];
    const kinds: SwarmPostKind[] = [
      "brief",
      "done",
      "stall",
      "nudge",
      "system",
    ];
    expect(roles).toHaveLength(2);
    expect(states).toHaveLength(6);
    expect(strategies).toHaveLength(3);
    expect(kinds).toHaveLength(5);

    const counts: SwarmCountsView = {
      members: 2,
      working: 1,
      waiting: 1,
      blocked: 0,
      starting: 0,
      stopped: 0,
      done: 0,
      workers: 1,
    };
    const done: SwarmDoneView = {
      seq: 9,
      at: 1_700_000_900_000,
      summary: "All tasks merged.",
    };
    const summaryMember: SwarmSummaryMemberView = {
      name: "api",
      role: "worker",
      conversationId: "c-api",
      agentId: "agent-1",
      runtime: "claude",
      model: "sonnet",
      parent: "coordinator",
      group: null,
      state: "working",
      done: false,
      killed: false,
    };
    const summary: StateListItemOf<"swarms", "list"> = {
      id: "sw_0123456789",
      title: "Ship Swarm",
      coordinatorConversationId: "c-coord",
      conversationIds: ["c-coord", "c-api"],
      members: [summaryMember],
      done: null,
      counts,
      asks: [4],
      stalls: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_500_000,
    };
    const statePayload: StateSectionPayloadOf<"swarms", "list"> = [summary];
    const listResult: OperationResultOf<"swarms", "list"> = {
      swarms: statePayload,
    };
    expect(listResult.swarms).toHaveLength(1);

    const info: SwarmInfoView = {
      id: summary.id,
      title: summary.title,
      coordinatorConversationId: summary.coordinatorConversationId,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      done: null,
      counts,
      stalls: 0,
      asks: [4],
    };
    const member: SwarmMemberView = {
      name: "api",
      role: "worker",
      conversationId: "c-api",
      agentId: "agent-1",
      runtime: "claude",
      model: "sonnet",
      parent: "coordinator",
      group: null,
      state: "working",
      done: false,
      posts: 2,
      lastPostAt: 1_700_000_400_000,
      activity: "Running tests",
      unread: 1,
      brief: "Implement API routes",
      channels: ["main", "ops"],
      workdir: "/tmp/swarm/work/api",
      joinedAt: 1_700_000_100_000,
    };
    const post: SwarmPostView = {
      seq: 4,
      agent: "api",
      text: "@you #2 ready for review",
      time: 1_700_000_400_000,
      to: ["you"],
      all: false,
      channel: "ops",
      kind: "nudge",
      refs: [2],
    };
    const edge: SwarmEdgeView = {
      from: "api",
      to: "you",
      count: 1,
      last: 4,
    };
    const channel: SwarmChannelView = {
      name: "ops",
      archived: false,
      createdBy: "coordinator",
    };
    const goal: SwarmPlanGoal = {
      title: "Ship Swarm",
      line: "Parallel multi-agent board",
    };
    const thread: SwarmPlanThread = {
      id: "t1",
      title: "Backend",
      goal: "Host service & wire",
      tasks: ["api"],
    };
    const plan: SwarmPlanView = {
      goal,
      tasks: { api: "Implement API routes" },
      threads: [thread],
    };
    const snapshot: SwarmSnapshotView = {
      etag: "etag-2",
      me: "coordinator",
      swarm: info,
      members: [member],
      posts: [post],
      total: 4,
      edges: [edge],
      channels: [{ name: "main" }, channel],
      plan,
    };

    const getResults: OperationResultOf<"swarms", "get">[] = [
      { swarm: null },
      { unchanged: true, etag: "etag-2" },
      snapshot,
    ];
    expect(getResults.map((result) => describeGetResult(result))).toEqual([
      "missing",
      "unchanged:etag-2",
      "snapshot:sw_0123456789:etag-2",
    ]);

    const postResult: OperationResultOf<"swarms", "post"> = {
      post,
      etag: "etag-3",
    };
    const killResult: OperationResultOf<"swarms", "kill"> = {
      killed: ["api"],
      etag: "etag-4",
    };
    const endResult: OperationResultOf<"swarms", "end"> = {
      done,
      etag: "etag-5",
    };
    const event: SwarmChangedEvent = {
      swarmId: summary.id,
      conversationIds: summary.conversationIds,
    };
    const summaryRoundTrip: SwarmSummaryView = summary;
    for (const payload of [
      summaryRoundTrip,
      snapshot,
      postResult,
      killResult,
      endResult,
      event,
    ]) {
      const encoded = JSON.stringify(payload);
      expect(JSON.parse(encoded)).toEqual(payload);
    }
  });
});

describe("systemNoticeOf swarm_delivery events", () => {
  it("parses all four valid delivery kinds and normalizes optional sender", () => {
    const cases: {
      deliveryKind: SwarmDeliveryKind;
      swarmTitle: string;
      postSeqs: number[];
      fromInput?: string | null;
      expectedFrom: string | null;
      text: string;
      expectedBody: string;
    }[] = [
      {
        deliveryKind: "intro",
        swarmTitle: "Ship Swarm",
        postSeqs: [],
        fromInput: "coordinator",
        expectedFrom: "coordinator",
        text: "  You joined as @api.  ",
        expectedBody: "You joined as @api.",
      },
      {
        deliveryKind: "wake",
        swarmTitle: "Ship Swarm",
        postSeqs: [3, 4],
        fromInput: "web",
        expectedFrom: "web",
        text: "#3 @api need schema\n#4 @api also status codes",
        expectedBody: "#3 @api need schema\n#4 @api also status codes",
      },
      {
        deliveryKind: "revive",
        swarmTitle: "Ship Swarm",
        postSeqs: [7],
        expectedFrom: null,
        text: "Session restarted. Catch up from #7.",
        expectedBody: "Session restarted. Catch up from #7.",
      },
      {
        deliveryKind: "nudge",
        swarmTitle: "",
        postSeqs: [],
        fromInput: null,
        expectedFrom: null,
        text: "Board has been quiet for 3 minutes.",
        expectedBody: "Board has been quiet for 3 minutes.",
      },
    ];

    for (const item of cases) {
      const data: Record<string, unknown> = {
        event: "swarm_delivery",
        swarmId: "sw_0123456789",
        swarmTitle: item.swarmTitle,
        deliveryKind: item.deliveryKind,
        postSeqs: item.postSeqs,
      };
      if (item.fromInput !== undefined) {
        data.from = item.fromInput;
      }
      expect(systemNoticeOf({ text: item.text, data })).toEqual({
        kind: "swarmDelivery",
        swarmId: "sw_0123456789",
        swarmTitle: item.swarmTitle,
        deliveryKind: item.deliveryKind,
        postSeqs: item.postSeqs,
        from: item.expectedFrom,
        body: item.expectedBody,
      });
    }

    expect(
      systemNoticeOf({
        text: "Check #2",
        data: {
          event: "swarm_delivery",
          swarmId: "sw_0123456789",
          swarmTitle: "Ship Swarm",
          deliveryKind: "wake",
          postSeqs: [2],
          from: "",
        },
      }),
    ).toEqual({
      kind: "swarmDelivery",
      swarmId: "sw_0123456789",
      swarmTitle: "Ship Swarm",
      deliveryKind: "wake",
      postSeqs: [2],
      from: null,
      body: "Check #2",
    });
  });

  it("falls back to plain text notice when swarm_delivery payload is malformed", () => {
    const text = "Swarm board update (#3)";
    const base: Record<string, unknown> = {
      event: "swarm_delivery",
      swarmId: "sw_0123456789",
      swarmTitle: "Ship Swarm",
      deliveryKind: "wake",
      postSeqs: [3],
      from: "api",
    };

    const malformedMutations: Record<string, unknown>[] = [
      { swarmId: undefined },
      { swarmId: "" },
      { swarmId: "   " },
      { swarmId: 123 },
      { swarmTitle: undefined },
      { swarmTitle: null },
      { swarmTitle: 42 },
      { deliveryKind: undefined },
      { deliveryKind: "ping" },
      { deliveryKind: 1 },
      { postSeqs: undefined },
      { postSeqs: null },
      { postSeqs: "3" },
      { postSeqs: [0] },
      { postSeqs: [-1] },
      { postSeqs: [1.5] },
      { postSeqs: [Number.NaN] },
      { postSeqs: [1, "2"] },
      { from: 42 },
      { from: true },
      { from: ["api"] },
    ];

    for (const override of malformedMutations) {
      expect(systemNoticeOf({ text, data: { ...base, ...override } })).toEqual({
        kind: "text",
        text,
      });
    }
  });
});
