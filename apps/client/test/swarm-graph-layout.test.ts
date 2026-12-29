import type {
  SwarmEdgeView,
  SwarmMemberView,
  SwarmPostView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  buildSwarmGraphSvg,
  computeEdgesUpTo,
  curveForEdge,
  layoutSwarmGraph,
  placeGraphLabels,
  sampleBezierFlight,
  SWARM_GRAPH_DEFAULT_HEIGHT,
  SWARM_GRAPH_DEFAULT_WIDTH,
  type GraphPalette,
} from "../src/pages/chat/swarm/swarm-graph-layout";

function makeMember(
  overrides: Partial<SwarmMemberView> & { name: string },
): SwarmMemberView {
  return {
    role: overrides.name === "coordinator" ? "coordinator" : "worker",
    conversationId: `conv-${overrides.name}`,
    agentId: `agent-${overrides.name}`,
    runtime: "codex",
    model: null,
    parent: overrides.name === "coordinator" ? null : "coordinator",
    group: null,
    state: "waiting",
    done: false,
    posts: 0,
    lastPostAt: null,
    activity: null,
    unread: 0,
    brief: null,
    channels: ["main"],
    workdir: null,
    joinedAt: 1000,
    ...overrides,
  };
}

function makePost(
  overrides: Partial<SwarmPostView> & { seq: number; agent: string },
): SwarmPostView {
  return {
    text: `post ${String(overrides.seq)}`,
    time: 1000 + overrides.seq * 1000,
    to: [],
    refs: [],
    ...overrides,
  };
}

function makeSnapshot(input?: {
  members?: SwarmMemberView[];
  posts?: SwarmPostView[];
  edges?: SwarmEdgeView[];
  done?: SwarmSnapshotView["swarm"]["done"];
}): SwarmSnapshotView {
  const members = input?.members ?? [
    makeMember({ name: "coordinator", role: "coordinator", parent: null }),
    makeMember({ name: "api", state: "working" }),
    makeMember({ name: "web", state: "waiting", done: true }),
  ];
  const posts = input?.posts ?? [];
  const edges = input?.edges ?? [];
  return {
    etag: "etag-1",
    me: "coordinator",
    swarm: {
      id: "sw_0123456789",
      title: "Login audit",
      coordinatorConversationId: "conv-coordinator",
      createdAt: 1000,
      updatedAt: 2000,
      done: input?.done ?? null,
      counts: {
        members: members.filter((m) => m.state !== "killed").length,
        working: members.filter((m) => m.state === "working").length,
        waiting: members.filter((m) => m.state === "waiting").length,
        blocked: members.filter((m) => m.state === "blocked").length,
        starting: members.filter((m) => m.state === "starting").length,
        stopped: members.filter((m) => m.state === "stopped").length,
        done: members.filter(
          (m) => m.role === "worker" && m.state !== "killed" && m.done,
        ).length,
        workers: members.filter(
          (m) => m.role === "worker" && m.state !== "killed",
        ).length,
      },
      stalls: 0,
      asks: [],
    },
    members,
    posts,
    total: posts.length,
    edges,
    channels: [{ name: "main" }],
    plan: null,
  };
}

const TEST_PALETTE: GraphPalette = {
  ink: "var(--test-ink)",
  warning: "var(--test-warning)",
};

function readAttr(tag: string, name: string): string {
  const found = new RegExp(`${name}="([^"]+)"`, "u").exec(tag);
  return found?.[1] ?? "";
}

test("layoutSwarmGraph places coordinator centered, workers on ring 1, helpers on outer rings, and omits killed members", () => {
  const snapshot = makeSnapshot({
    members: [
      makeMember({ name: "coordinator", role: "coordinator", parent: null }),
      makeMember({ name: "api", parent: "coordinator", state: "working" }),
      makeMember({ name: "web", parent: "coordinator", state: "waiting" }),
      makeMember({ name: "helper-a", parent: "api", state: "working" }),
      makeMember({ name: "helper-b", parent: "api", state: "waiting" }),
      makeMember({ name: "removed", parent: "coordinator", state: "killed" }),
    ],
    edges: [
      { from: "coordinator", to: "api", count: 1, last: 1 },
      { from: "api", to: "helper-a", count: 2, last: 3 },
    ],
  });

  const layout = layoutSwarmGraph(
    snapshot,
    SWARM_GRAPH_DEFAULT_WIDTH,
    SWARM_GRAPH_DEFAULT_HEIGHT,
  );
  const repeat = layoutSwarmGraph(
    snapshot,
    SWARM_GRAPH_DEFAULT_WIDTH,
    SWARM_GRAPH_DEFAULT_HEIGHT,
  );

  expect(layout.nodes).toEqual(repeat.nodes);
  expect(layout.nodeByName.has("removed")).toBe(false);
  expect(layout.nodeByName.has("you")).toBe(false);

  const coord = layout.nodeByName.get("coordinator");
  const api = layout.nodeByName.get("api");
  const web = layout.nodeByName.get("web");
  const helperA = layout.nodeByName.get("helper-a");
  const helperB = layout.nodeByName.get("helper-b");

  expect(coord).toBeDefined();
  expect(api).toBeDefined();
  expect(web).toBeDefined();
  expect(helperA).toBeDefined();
  expect(helperB).toBeDefined();

  if (!coord || !api || !web || !helperA || !helperB) {
    return;
  }

  // Coordinator sits at center with radius 22.
  expect(coord.role).toBe("coordinator");
  expect(coord.x).toBe(SWARM_GRAPH_DEFAULT_WIDTH / 2);
  expect(coord.y).toBe(SWARM_GRAPH_DEFAULT_HEIGHT / 2 + 8);
  expect(coord.r).toBe(22);

  // Workers sit on ring 1 (r=18); helpers fan out farther from center (r=14).
  expect(api.role).toBe("worker");
  expect(api.r).toBe(18);
  expect(web.r).toBe(18);
  expect(helperA.r).toBe(14);
  expect(helperB.r).toBe(14);

  const apiDist = Math.hypot(api.x - coord.x, api.y - coord.y);
  const helperADist = Math.hypot(helperA.x - coord.x, helperA.y - coord.y);
  const helperBDist = Math.hypot(helperB.x - coord.x, helperB.y - coord.y);
  expect(helperADist).toBeGreaterThan(apiDist);
  expect(helperBDist).toBeGreaterThan(apiDist);
  expect(
    Math.hypot(helperA.x - helperB.x, helperA.y - helperB.y),
  ).toBeGreaterThan(1);
});

test("layoutSwarmGraph includes the you node at top only when posts or edges involve you", () => {
  const withoutYou = layoutSwarmGraph(makeSnapshot());
  expect(withoutYou.nodeByName.has("you")).toBe(false);

  const viaPost = layoutSwarmGraph(
    makeSnapshot({
      posts: [makePost({ seq: 1, agent: "coordinator", to: ["you"] })],
    }),
  );
  const youFromPost = viaPost.nodeByName.get("you");
  expect(youFromPost).toBeDefined();
  expect(youFromPost?.role).toBe("you");
  expect(youFromPost?.x).toBe(SWARM_GRAPH_DEFAULT_WIDTH / 2);
  expect(youFromPost?.y).toBe(32);
  expect(youFromPost?.r).toBe(16);

  const viaEdge = layoutSwarmGraph(
    makeSnapshot({
      edges: [{ from: "you", to: "api", count: 1, last: 2 }],
    }),
  );
  expect(viaEdge.nodeByName.has("you")).toBe(true);
});

test("curveForEdge separates bidirectional edges on opposite sides of the chord", () => {
  const layout = layoutSwarmGraph(makeSnapshot());
  const api = layout.nodeByName.get("api");
  const web = layout.nodeByName.get("web");
  expect(api).toBeDefined();
  expect(web).toBeDefined();
  if (!api || !web) {
    return;
  }

  const forward = curveForEdge(api, web);
  const backward = curveForEdge(web, api);

  // Control points lie on opposite sides of the chord midpoint.
  const dx = web.x - api.x;
  const dy = web.y - api.y;
  const forwardCross = dx * (forward.qy - api.y) - dy * (forward.qx - api.x);
  const backwardCross = dx * (backward.qy - api.y) - dy * (backward.qx - api.x);
  expect(forwardCross * backwardCross).toBeLessThan(0);
  expect(
    Math.hypot(forward.qx - backward.qx, forward.qy - backward.qy),
  ).toBeGreaterThan(1);

  // Curve endpoints are trimmed outside both node discs.
  expect(Math.hypot(forward.x0 - api.x, forward.y0 - api.y)).toBeGreaterThan(
    api.r,
  );
  expect(Math.hypot(forward.x1 - web.x, forward.y1 - web.y)).toBeGreaterThan(
    web.r,
  );
});

test("sampleBezierFlight traces curve endpoints with monotonic eased progress and tail fade", () => {
  const layout = layoutSwarmGraph(makeSnapshot());
  const coord = layout.nodeByName.get("coordinator");
  const api = layout.nodeByName.get("api");
  expect(coord).toBeDefined();
  expect(api).toBeDefined();
  if (!coord || !api) {
    return;
  }

  const curve = curveForEdge(coord, api);
  const flight = sampleBezierFlight(curve);

  expect(flight.translateX.length).toBe(13);
  expect(flight.translateY.length).toBe(13);
  expect(flight.opacity.length).toBe(13);

  expect(flight.translateX[0]).toBeCloseTo(curve.x0, 5);
  expect(flight.translateY[0]).toBeCloseTo(curve.y0, 5);
  expect(flight.translateX[12]).toBeCloseTo(curve.x1, 5);
  expect(flight.translateY[12]).toBeCloseTo(curve.y1, 5);

  // Ease-out progression moves farther in the first half than in the second half.
  const chordDirX = curve.x1 - curve.x0;
  const chordDirY = curve.y1 - curve.y0;
  const projections = flight.translateX.map((x, index) => {
    const y = flight.translateY[index] ?? curve.y0;
    return (x - curve.x0) * chordDirX + (y - curve.y0) * chordDirY;
  });
  for (let index = 1; index < projections.length; index++) {
    expect(projections[index]).toBeGreaterThanOrEqual(
      projections[index - 1] ?? Number.NEGATIVE_INFINITY,
    );
  }
  const midProgress =
    ((projections[6] ?? 0) - (projections[0] ?? 0)) /
    ((projections[12] ?? 1) - (projections[0] ?? 0));
  expect(midProgress).toBeGreaterThan(0.7);

  // Opacity stays 1 through flight and fades smoothly to 0 at the end.
  expect(flight.opacity[0]).toBe(1);
  expect(flight.opacity[10]).toBe(1);
  expect(flight.opacity[11]).toBeGreaterThan(0);
  expect(flight.opacity[11]).toBeLessThan(1);
  expect(flight.opacity[12]).toBe(0);
});

test("buildSwarmGraphSvg scales stroke width by count, fades older edges, highlights you, and renders arrowheads", () => {
  const edges: SwarmEdgeView[] = [
    { from: "coordinator", to: "api", count: 1, last: 2 },
    { from: "api", to: "web", count: 8, last: 30 },
    { from: "coordinator", to: "you", count: 2, last: 30 },
  ];
  const snapshot = makeSnapshot({
    posts: [makePost({ seq: 30, agent: "coordinator", to: ["you"] })],
    edges,
  });
  const layout = layoutSwarmGraph(snapshot);
  const svg = buildSwarmGraphSvg(layout, edges, 30, TEST_PALETTE);

  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
  expect(svg).toContain('viewBox="0 0 640 440"');

  const pathMatches = [...svg.matchAll(/<path [^>]*>/gu)].map(
    (match) => match[0],
  );
  const polyMatches = [...svg.matchAll(/<polygon [^>]*>/gu)].map(
    (match) => match[0],
  );
  expect(pathMatches.length).toBe(3);
  expect(polyMatches.length).toBe(3);

  const oldPath = pathMatches[0] ?? "";
  const busyRecentPath = pathMatches[1] ?? "";
  const youPath = pathMatches[2] ?? "";

  // Frequency scaling: count=8 produces thicker stroke than count=1.
  expect(Number(readAttr(busyRecentPath, "stroke-width"))).toBeGreaterThan(
    Number(readAttr(oldPath, "stroke-width")),
  );
  expect(Number(readAttr(oldPath, "stroke-width"))).toBe(1);

  // Recency fade: last=2 at topSeq=30 is more faded than last=30.
  expect(Number(readAttr(busyRecentPath, "stroke-opacity"))).toBeGreaterThan(
    Number(readAttr(oldPath, "stroke-opacity")),
  );

  // Color tokens: normal edges use palette.ink, edges touching "you" use palette.warning.
  expect(readAttr(oldPath, "stroke")).toBe(TEST_PALETTE.ink);
  expect(readAttr(busyRecentPath, "stroke")).toBe(TEST_PALETTE.ink);
  expect(readAttr(youPath, "stroke")).toBe(TEST_PALETTE.warning);
  expect(readAttr(polyMatches[2] ?? "", "fill")).toBe(TEST_PALETTE.warning);
});

test("placeGraphLabels keeps every label inside viewport bounds and marks crossed labels", () => {
  const snapshot = makeSnapshot({
    members: [
      makeMember({ name: "coordinator", role: "coordinator", parent: null }),
      makeMember({ name: "alpha-long-worker-name", parent: "coordinator" }),
      makeMember({ name: "beta-worker", parent: "coordinator" }),
      makeMember({ name: "gamma-worker", parent: "coordinator" }),
      makeMember({ name: "delta-worker", parent: "coordinator" }),
    ],
    edges: [
      { from: "coordinator", to: "alpha-long-worker-name", count: 2, last: 2 },
      { from: "alpha-long-worker-name", to: "beta-worker", count: 1, last: 3 },
      { from: "beta-worker", to: "gamma-worker", count: 1, last: 4 },
      { from: "gamma-worker", to: "delta-worker", count: 1, last: 5 },
      { from: "delta-worker", to: "coordinator", count: 1, last: 6 },
    ],
  });

  const width = 320;
  const height = 240;
  const layout = layoutSwarmGraph(snapshot, width, height);
  expect(layout.labels.length).toBe(layout.nodes.length);

  for (const label of layout.labels) {
    expect(label.x).toBeGreaterThanOrEqual(4);
    expect(label.y).toBeGreaterThanOrEqual(4);
    expect(label.x + label.width).toBeLessThanOrEqual(width - 4);
    expect(label.y + label.height).toBeLessThanOrEqual(height - 4);
  }

  // Force a direct crossing over the center node by running edges across all four sides.
  const coord = layout.nodeByName.get("coordinator");
  expect(coord).toBeDefined();
  if (!coord) {
    return;
  }
  const denseCurves = [
    {
      from: "a",
      to: "b",
      x0: coord.x - 100,
      y0: coord.y + coord.r + 8,
      qx: coord.x,
      qy: coord.y + coord.r + 8,
      x1: coord.x + 100,
      y1: coord.y + coord.r + 8,
    },
    {
      from: "c",
      to: "d",
      x0: coord.x - 100,
      y0: coord.y - coord.r - 12,
      qx: coord.x,
      qy: coord.y - coord.r - 12,
      x1: coord.x + 100,
      y1: coord.y - coord.r - 12,
    },
    {
      from: "e",
      to: "f",
      x0: coord.x + coord.r + 16,
      y0: coord.y - 80,
      qx: coord.x + coord.r + 16,
      qy: coord.y,
      x1: coord.x + coord.r + 16,
      y1: coord.y + 80,
    },
    {
      from: "g",
      to: "h",
      x0: coord.x - coord.r - 16,
      y0: coord.y - 80,
      qx: coord.x - coord.r - 16,
      qy: coord.y,
      x1: coord.x - coord.r - 16,
      y1: coord.y + 80,
    },
  ];
  const crossedLabels = placeGraphLabels([coord], denseCurves, width, height);
  expect(crossedLabels[0]?.crossed).toBe(true);
});

test("computeEdgesUpTo accumulates edges step-by-step for Replay and skips self-mentions", () => {
  const posts: SwarmPostView[] = [
    makePost({ seq: 1, agent: "coordinator", to: ["api", "web"] }),
    makePost({ seq: 2, agent: "api", to: ["web", "api"] }),
    makePost({ seq: 3, agent: "web", to: ["api"] }),
    makePost({ seq: 4, agent: "api", to: ["web"] }),
  ];

  expect(computeEdgesUpTo(posts, -1)).toEqual([]);
  expect(computeEdgesUpTo(posts, 0)).toEqual([
    { from: "coordinator", to: "api", count: 1, last: 1 },
    { from: "coordinator", to: "web", count: 1, last: 1 },
  ]);
  expect(computeEdgesUpTo(posts, 1)).toEqual([
    { from: "coordinator", to: "api", count: 1, last: 1 },
    { from: "coordinator", to: "web", count: 1, last: 1 },
    { from: "api", to: "web", count: 1, last: 2 },
  ]);
  expect(computeEdgesUpTo(posts, 3)).toEqual([
    { from: "coordinator", to: "api", count: 1, last: 1 },
    { from: "coordinator", to: "web", count: 1, last: 1 },
    { from: "api", to: "web", count: 2, last: 4 },
    { from: "web", to: "api", count: 1, last: 3 },
  ]);
});

test("layoutSwarmGraph keeps every node disc inside bounds on portrait phone viewports", () => {
  // 6 direct workers place `web` at theta=0 (right extreme) and `qa` at theta=PI (left extreme).
  const snapshot = makeSnapshot({
    members: [
      makeMember({ name: "coordinator", role: "coordinator", parent: null }),
      makeMember({ name: "api", parent: "coordinator", state: "working" }),
      makeMember({ name: "web", parent: "coordinator", state: "waiting" }),
      makeMember({ name: "auth", parent: "coordinator", state: "blocked" }),
      makeMember({ name: "docs", parent: "coordinator", state: "waiting" }),
      makeMember({ name: "qa", parent: "coordinator", state: "working" }),
      makeMember({ name: "ops", parent: "coordinator", state: "waiting" }),
      makeMember({ name: "web-h1", parent: "web", state: "working" }),
      makeMember({ name: "web-h2", parent: "web", state: "waiting" }),
      makeMember({ name: "qa-h1", parent: "qa", state: "working" }),
      makeMember({ name: "web-h1-sub", parent: "web-h1", state: "waiting" }),
    ],
    posts: [makePost({ seq: 1, agent: "coordinator", to: ["you"] })],
    edges: [
      { from: "coordinator", to: "web", count: 2, last: 2 },
      { from: "web", to: "web-h1", count: 1, last: 3 },
      { from: "web-h1", to: "web-h1-sub", count: 1, last: 4 },
      { from: "coordinator", to: "you", count: 1, last: 5 },
    ],
  });

  for (const [width, height] of [
    [360, 640],
    [366, 650],
    [160, 160],
  ] as const) {
    const layout = layoutSwarmGraph(snapshot, width, height);
    expect(layout.nodeByName.has("you")).toBe(true);
    expect(layout.nodes.length).toBe(12);

    for (const node of layout.nodes) {
      expect(node.x - node.r).toBeGreaterThanOrEqual(0);
      expect(node.x + node.r).toBeLessThanOrEqual(width);
      expect(node.y - node.r).toBeGreaterThanOrEqual(0);
      expect(node.y + node.r).toBeLessThanOrEqual(height);
    }
  }

  // Ring-1-only (no helpers) portrait phone layout also keeps worker discs inside bounds.
  const ring1Only = makeSnapshot({
    members: [
      makeMember({ name: "coordinator", role: "coordinator", parent: null }),
      makeMember({ name: "left-w", parent: "coordinator" }),
      makeMember({ name: "right-w", parent: "coordinator" }),
    ],
  });
  const ring1Layout = layoutSwarmGraph(ring1Only, 360, 640);
  for (const node of ring1Layout.nodes) {
    expect(node.x - node.r).toBeGreaterThanOrEqual(0);
    expect(node.x + node.r).toBeLessThanOrEqual(360);
    expect(node.y - node.r).toBeGreaterThanOrEqual(0);
    expect(node.y + node.r).toBeLessThanOrEqual(640);
  }
});
