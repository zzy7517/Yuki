import type {
  SwarmEdgeView,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMemberView,
  SwarmPostView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";

/** Default viewport dimensions for the Swarm communication graph (on the 4px grid). */
export const SWARM_GRAPH_DEFAULT_WIDTH = 640;
export const SWARM_GRAPH_DEFAULT_HEIGHT = 440;

const MIN_VIEWPORT_WIDTH = 160;
const MIN_VIEWPORT_HEIGHT = 160;
const CENTER_Y_OFFSET = 8;
const HORIZ_MARGIN_WIDTH = 92;
const NODE_EDGE_PADDING = 12;
const MIN_RING_RADIUS = 40;
const YOU_TOP_OFFSET = 32;

const COORD_RADIUS = 22;
const WORKER_RADIUS = 18;
const HELPER_RADIUS = 14;
const YOU_RADIUS = 16;

const EDGE_START_PAD = 3;
const EDGE_END_PAD = 4;
const EDGE_BEND_RATIO = 0.14;
const RECENCY_WINDOW_SEQS = 24;
const DEFAULT_FLIGHT_STEPS = 12;
const FLIGHT_FADE_START = 0.85;

const LABEL_HEIGHT = 16;
const LABEL_OFFSET = 8;
const LABEL_VERTICAL_GAP = 4;
const LABEL_MIN_WIDTH = 32;
const LABEL_MAX_WIDTH = 144;
const VIEWPORT_INSET = 4;
const CURVE_SAMPLE_STEPS = 20;

export interface GraphNode {
  name: string;
  role: SwarmMemberRole | "you";
  conversationId: string;
  x: number;
  y: number;
  r: number;
  state: SwarmMemberState | "you";
  done: boolean;
}

export interface GraphCurve {
  from: string;
  to: string;
  x0: number;
  y0: number;
  qx: number;
  qy: number;
  x1: number;
  y1: number;
}

export type GraphLabelAlign = "center" | "left" | "right";

export interface GraphLabel {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  align: GraphLabelAlign;
  crossed: boolean;
}

export interface GraphFlightKeyframes {
  translateX: number[];
  translateY: number[];
  opacity: number[];
}

export interface GraphPalette {
  ink: string;
  warning: string;
}

export interface SwarmGraphLayout {
  width: number;
  height: number;
  nodes: GraphNode[];
  nodeByName: ReadonlyMap<string, GraphNode>;
  labels: GraphLabel[];
}

interface OrderedMember {
  member: SwarmMemberView;
  depth: number;
}

function clamp(value: number, minValue: number, maxValue: number): number {
  return Math.max(minValue, Math.min(maxValue, value));
}

function quadPoint(
  curve: GraphCurve,
  t: number,
): { readonly x: number; readonly y: number } {
  const u = 1 - t;
  return {
    x: u * u * curve.x0 + 2 * u * t * curve.qx + t * t * curve.x1,
    y: u * u * curve.y0 + 2 * u * t * curve.qy + t * t * curve.y1,
  };
}

function orderLiveMembers(
  members: readonly SwarmMemberView[],
): OrderedMember[] {
  const live = members.filter((member) => member.state !== "killed");
  const liveByName = new Map<string, SwarmMemberView>();
  for (const member of live) {
    liveByName.set(member.name, member);
  }

  const roots: SwarmMemberView[] = [];
  const children = new Map<string, SwarmMemberView[]>();
  for (const member of live) {
    const parent = member.parent;
    if (
      member.role === "coordinator" ||
      parent === null ||
      parent === "" ||
      !liveByName.has(parent)
    ) {
      roots.push(member);
    } else {
      const list = children.get(parent);
      if (list !== undefined) {
        list.push(member);
      } else {
        children.set(parent, [member]);
      }
    }
  }

  roots.sort((a, b) => {
    const aCoord = a.role === "coordinator" ? 0 : 1;
    const bCoord = b.role === "coordinator" ? 0 : 1;
    return aCoord - bCoord;
  });

  const ordered: OrderedMember[] = [];
  const visited = new Set<string>();

  function walk(member: SwarmMemberView, depth: number): void {
    if (visited.has(member.name)) {
      return;
    }
    visited.add(member.name);
    ordered.push({ member, depth });
    const kids = children.get(member.name);
    if (kids !== undefined) {
      for (const child of kids) {
        walk(child, depth + 1);
      }
    }
  }

  for (const root of roots) {
    const startDepth = root.role === "coordinator" ? 0 : 1;
    walk(root, startDepth);
  }

  // Defensive fallback if an isolated cycle existed among live workers.
  for (const member of live) {
    if (!visited.has(member.name)) {
      walk(member, 1);
    }
  }

  return ordered;
}

function hasUserParticipation(snapshot: SwarmSnapshotView): boolean {
  for (const post of snapshot.posts) {
    if (post.agent === "you" || post.to.includes("you")) {
      return true;
    }
  }
  for (const edge of snapshot.edges) {
    if (edge.from === "you" || edge.to === "you") {
      return true;
    }
  }
  return false;
}

/**
 * Computes the quadratic Bézier curve from node `a` to node `b`, trimmed outside both discs
 * and bent to the left of the chord so opposite directions (`a -> b` vs `b -> a`) separate cleanly.
 */
export function curveForEdge(a: GraphNode, b: GraphNode): GraphCurve {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    return {
      from: a.name,
      to: b.name,
      x0: a.x,
      y0: a.y,
      qx: a.x,
      qy: a.y,
      x1: b.x,
      y1: b.y,
    };
  }
  const ux = dx / length;
  const uy = dy / length;
  const x0 = a.x + ux * (a.r + EDGE_START_PAD);
  const y0 = a.y + uy * (a.r + EDGE_START_PAD);
  const x1 = b.x - ux * (b.r + EDGE_END_PAD);
  const y1 = b.y - uy * (b.r + EDGE_END_PAD);
  const mx = (x0 + x1) / 2;
  const my = (y0 + y1) / 2;
  const bend = length * EDGE_BEND_RATIO;
  return {
    from: a.name,
    to: b.name,
    x0,
    y0,
    qx: mx - uy * bend,
    qy: my + ux * bend,
    x1,
    y1,
  };
}

/**
 * Samples eased quadratic Bézier positions and tail opacity keyframes for a flowing mention dot,
 * ready to pass directly into `createMotion().play({ keyframes })`.
 */
export function sampleBezierFlight(
  curve: GraphCurve,
  steps = DEFAULT_FLIGHT_STEPS,
): GraphFlightKeyframes {
  const count = Math.max(1, Math.trunc(steps));
  const translateX: number[] = [];
  const translateY: number[] = [];
  const opacity: number[] = [];
  for (let index = 0; index <= count; index++) {
    const rawT = index / count;
    const easedT = 1 - (1 - rawT) ** 3;
    const point = quadPoint(curve, easedT);
    const fade =
      rawT > FLIGHT_FADE_START
        ? Math.max(0, (1 - rawT) / (1 - FLIGHT_FADE_START))
        : 1;
    translateX.push(point.x);
    translateY.push(point.y);
    opacity.push(fade);
  }
  return { translateX, translateY, opacity };
}

function estimateLabelWidth(name: string): number {
  let width = 0;
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x11_00 ? 12 : 7.2;
  }
  return clamp(Math.ceil(width + 8), LABEL_MIN_WIDTH, LABEL_MAX_WIDTH);
}

interface PlacedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface LabelCandidate {
  readonly ux: number;
  readonly uy: number;
  readonly x: number;
  readonly y: number;
  readonly align: GraphLabelAlign;
}

function scoreLabelCandidate(input: {
  candidate: LabelCandidate;
  nodeName: string;
  dx: number;
  dy: number;
  labelWidth: number;
  viewportWidth: number;
  viewportHeight: number;
  sampledPoints: readonly { readonly x: number; readonly y: number }[];
  allNodes: readonly GraphNode[];
  placedRects: ReadonlyMap<string, PlacedRect>;
}): { readonly cost: number; readonly crossed: boolean } {
  const {
    candidate,
    nodeName,
    dx,
    dy,
    labelWidth,
    viewportWidth,
    viewportHeight,
    sampledPoints,
    allNodes,
    placedRects,
  } = input;

  let cost = 3 * (1 - (dx * candidate.ux + dy * candidate.uy));
  let crossed = false;

  if (
    candidate.x < VIEWPORT_INSET ||
    candidate.y < VIEWPORT_INSET ||
    candidate.x + labelWidth > viewportWidth - VIEWPORT_INSET ||
    candidate.y + LABEL_HEIGHT > viewportHeight - VIEWPORT_INSET
  ) {
    cost += 1000;
  }

  for (const point of sampledPoints) {
    if (
      point.x > candidate.x - 3 &&
      point.x < candidate.x + labelWidth + 3 &&
      point.y > candidate.y - 1 &&
      point.y < candidate.y + LABEL_HEIGHT + 1
    ) {
      cost += 4;
      crossed = true;
    }
  }

  for (const other of allNodes) {
    if (other.name !== nodeName) {
      const ex = Math.max(
        candidate.x - other.x,
        0,
        other.x - (candidate.x + labelWidth),
      );
      const ey = Math.max(
        candidate.y - other.y,
        0,
        other.y - (candidate.y + LABEL_HEIGHT),
      );
      if (ex * ex + ey * ey < (other.r + 4) * (other.r + 4)) {
        cost += 200;
      }
    }
    const existing = placedRects.get(other.name);
    if (
      existing !== undefined &&
      candidate.x < existing.x + existing.width + 4 &&
      existing.x < candidate.x + labelWidth + 4 &&
      candidate.y < existing.y + existing.height &&
      existing.y < candidate.y + LABEL_HEIGHT
    ) {
      cost += 100;
    }
  }

  return { cost, crossed };
}

/**
 * Solves 4-direction minimum-cost label positions around each node, penalizing viewport clipping,
 * curve crossings, node disc overlaps, and label-to-label overlaps.
 */
export function placeGraphLabels(
  nodes: readonly GraphNode[],
  allCurves: readonly GraphCurve[],
  width: number,
  height: number,
): GraphLabel[] {
  const sampledPoints: { readonly x: number; readonly y: number }[] = [];
  for (const curve of allCurves) {
    for (let step = 0; step <= CURVE_SAMPLE_STEPS; step++) {
      sampledPoints.push(quadPoint(curve, step / CURVE_SAMPLE_STEPS));
    }
  }

  const cx = width / 2;
  const cy = height / 2 + CENTER_Y_OFFSET;
  const sortedNodes = [...nodes].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const placedRects = new Map<string, PlacedRect>();
  const resolved = new Map<string, GraphLabel>();

  for (const node of sortedNodes) {
    const labelWidth = estimateLabelWidth(node.name);
    let dx = node.x - cx;
    let dy = node.y - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > 1) {
      dx /= dist;
      dy /= dist;
    } else {
      dx = 0;
      dy = 0;
    }

    const candidates: readonly LabelCandidate[] = [
      {
        ux: 0,
        uy: 1,
        x: node.x - labelWidth / 2,
        y: node.y + node.r + LABEL_VERTICAL_GAP,
        align: "center",
      },
      {
        ux: 1,
        uy: 0,
        x: node.x + node.r + LABEL_OFFSET,
        y: node.y - LABEL_HEIGHT / 2,
        align: "left",
      },
      {
        ux: -1,
        uy: 0,
        x: node.x - node.r - LABEL_OFFSET - labelWidth,
        y: node.y - LABEL_HEIGHT / 2,
        align: "right",
      },
      {
        ux: 0,
        uy: -1,
        x: node.x - labelWidth / 2,
        y: node.y - node.r - LABEL_VERTICAL_GAP - LABEL_HEIGHT,
        align: "center",
      },
    ];

    let bestCost = Number.POSITIVE_INFINITY;
    let bestChoice: GraphLabel | undefined = undefined;

    for (const candidate of candidates) {
      const { cost, crossed } = scoreLabelCandidate({
        candidate,
        nodeName: node.name,
        dx,
        dy,
        labelWidth,
        viewportWidth: width,
        viewportHeight: height,
        sampledPoints,
        allNodes: sortedNodes,
        placedRects,
      });

      if (cost < bestCost) {
        bestCost = cost;
        bestChoice = {
          name: node.name,
          x: candidate.x,
          y: candidate.y,
          width: labelWidth,
          height: LABEL_HEIGHT,
          align: candidate.align,
          crossed,
        };
      }
    }

    if (bestChoice !== undefined) {
      const clampedX = clamp(
        bestChoice.x,
        VIEWPORT_INSET,
        Math.max(VIEWPORT_INSET, width - VIEWPORT_INSET - bestChoice.width),
      );
      const clampedY = clamp(
        bestChoice.y,
        VIEWPORT_INSET,
        Math.max(VIEWPORT_INSET, height - VIEWPORT_INSET - bestChoice.height),
      );
      const finalLabel: GraphLabel = {
        ...bestChoice,
        x: clampedX,
        y: clampedY,
      };
      placedRects.set(node.name, {
        x: clampedX,
        y: clampedY,
        width: finalLabel.width,
        height: finalLabel.height,
      });
      resolved.set(node.name, finalLabel);
    }
  }

  const orderedLabels: GraphLabel[] = [];
  for (const node of nodes) {
    const label = resolved.get(node.name);
    if (label !== undefined) {
      orderedLabels.push(label);
    }
  }
  return orderedLabels;
}

/**
 * Lays out a Swarm snapshot radially: coordinator centered, direct workers on ring 1,
 * helpers fanned on outer rings, killed members excluded, and `"you"` at top when involved.
 */
export function layoutSwarmGraph(
  snapshot: SwarmSnapshotView,
  width = SWARM_GRAPH_DEFAULT_WIDTH,
  height = SWARM_GRAPH_DEFAULT_HEIGHT,
): SwarmGraphLayout {
  const safeWidth =
    width > 0 ? Math.max(width, MIN_VIEWPORT_WIDTH) : SWARM_GRAPH_DEFAULT_WIDTH;
  const safeHeight =
    height > 0
      ? Math.max(height, MIN_VIEWPORT_HEIGHT)
      : SWARM_GRAPH_DEFAULT_HEIGHT;

  const cx = safeWidth / 2;
  const cy = safeHeight / 2 + CENTER_Y_OFFSET;

  const ordered = orderLiveMembers(snapshot.members);
  const ring1: SwarmMemberView[] = [];
  const helpersByParent = new Map<string, SwarmMemberView[]>();
  const nodes: GraphNode[] = [];
  let rings = 1;

  for (const { member, depth } of ordered) {
    if (member.role === "coordinator") {
      nodes.push({
        name: member.name,
        role: "coordinator",
        conversationId: member.conversationId,
        x: cx,
        y: cy,
        r: COORD_RADIUS,
        state: member.state,
        done: snapshot.swarm.done !== null,
      });
    } else if (depth <= 1) {
      ring1.push(member);
    } else {
      const parentName = member.parent ?? "";
      const list = helpersByParent.get(parentName);
      if (list !== undefined) {
        list.push(member);
      } else {
        helpersByParent.set(parentName, [member]);
      }
      rings = Math.max(rings, depth);
    }
  }

  const maxRy = Math.max(
    MIN_RING_RADIUS,
    Math.min(cy, safeHeight - cy) - WORKER_RADIUS - NODE_EDGE_PADDING,
  );
  const maxRx = Math.max(
    MIN_RING_RADIUS,
    safeWidth / 2 - WORKER_RADIUS - NODE_EDGE_PADDING,
  );
  const ry = Math.min(rings > 1 ? safeHeight * 0.4 : safeHeight * 0.345, maxRy);
  const rx = Math.min(
    maxRx,
    Math.max(ry * 0.8, Math.min(ry * 1.55, safeWidth / 2 - HORIZ_MARGIN_WIDTH)),
  );

  function ringPoint(
    depth: number,
    theta: number,
    nodeRadius: number,
  ): { readonly x: number; readonly y: number } {
    const scale = rings > 1 ? 0.62 + (0.38 * (depth - 1)) / (rings - 1) : 1;
    return {
      x: clamp(
        cx + rx * scale * Math.cos(theta),
        nodeRadius,
        safeWidth - nodeRadius,
      ),
      y: clamp(
        cy + ry * scale * Math.sin(theta),
        nodeRadius,
        safeHeight - nodeRadius,
      ),
    };
  }

  const angleByName = new Map<string, number>();

  for (const [index, member] of ring1.entries()) {
    const theta = -Math.PI / 2 + (2 * Math.PI * (index + 0.5)) / ring1.length;
    angleByName.set(member.name, theta);
    const point = ringPoint(1, theta, WORKER_RADIUS);
    nodes.push({
      name: member.name,
      role: "worker",
      conversationId: member.conversationId,
      x: point.x,
      y: point.y,
      r: WORKER_RADIUS,
      state: member.state,
      done: member.done,
    });
  }

  function placeHelpers(parentName: string, depth: number): void {
    const kids = helpersByParent.get(parentName);
    if (kids === undefined || kids.length === 0) {
      return;
    }
    const baseAngle = angleByName.get(parentName) ?? -Math.PI / 2;
    const spread = 0.42 / depth;
    for (const [index, child] of kids.entries()) {
      const theta = baseAngle + spread * (index - (kids.length - 1) / 2);
      angleByName.set(child.name, theta);
      const point = ringPoint(depth, theta, HELPER_RADIUS);
      nodes.push({
        name: child.name,
        role: "worker",
        conversationId: child.conversationId,
        x: point.x,
        y: point.y,
        r: HELPER_RADIUS,
        state: child.state,
        done: child.done,
      });
      placeHelpers(child.name, depth + 1);
    }
  }

  for (const worker of ring1) {
    placeHelpers(worker.name, 2);
  }

  if (hasUserParticipation(snapshot)) {
    nodes.push({
      name: "you",
      role: "you",
      conversationId: "",
      x: cx,
      y: YOU_TOP_OFFSET,
      r: YOU_RADIUS,
      state: "you",
      done: false,
    });
  }

  const nodeByName = new Map<string, GraphNode>();
  for (const node of nodes) {
    nodeByName.set(node.name, node);
  }

  const curves: GraphCurve[] = [];
  for (const edge of snapshot.edges) {
    const fromNode = nodeByName.get(edge.from);
    const toNode = nodeByName.get(edge.to);
    if (fromNode === undefined || toNode === undefined || fromNode === toNode) {
      continue;
    }
    curves.push(curveForEdge(fromNode, toNode));
  }

  const labels = placeGraphLabels(nodes, curves, safeWidth, safeHeight);
  return {
    width: safeWidth,
    height: safeHeight,
    nodes,
    nodeByName,
    labels,
  };
}

/**
 * Computes cumulative directed mention edges from `posts[0..inclusiveEndIndex]` for Replay mode,
 * preserving first-seen edge order and ignoring self-mentions.
 */
export function computeEdgesUpTo(
  posts: readonly SwarmPostView[],
  inclusiveEndIndex: number,
): SwarmEdgeView[] {
  if (posts.length === 0 || inclusiveEndIndex < 0) {
    return [];
  }
  const limit = Math.min(Math.trunc(inclusiveEndIndex), posts.length - 1);
  const edges: SwarmEdgeView[] = [];
  const byKey = new Map<string, SwarmEdgeView>();

  for (const post of posts.slice(0, limit + 1)) {
    for (const recipient of post.to) {
      if (recipient === "" || recipient === post.agent) {
        continue;
      }
      const key = `${post.agent}\0${recipient}`;
      const existing = byKey.get(key);
      if (existing !== undefined) {
        existing.count += 1;
        existing.last = Math.max(existing.last, post.seq);
      } else {
        const created: SwarmEdgeView = {
          from: post.agent,
          to: recipient,
          count: 1,
          last: post.seq,
        };
        edges.push(created);
        byKey.set(key, created);
      }
    }
  }

  return edges;
}

function fmt(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Builds the pure vector SVG markup for directed communication edges and arrowheads.
 * All colors are read exclusively from `palette` (zero hardcoded hex/rgb values).
 */
export function buildSwarmGraphSvg(
  layout: SwarmGraphLayout,
  visibleEdges: readonly SwarmEdgeView[],
  topSeq: number,
  palette: GraphPalette,
): string {
  const parts: string[] = [];

  for (const edge of visibleEdges) {
    const fromNode = layout.nodeByName.get(edge.from);
    const toNode = layout.nodeByName.get(edge.to);
    if (fromNode === undefined || toNode === undefined || fromNode === toNode) {
      continue;
    }

    const curve = curveForEdge(fromNode, toNode);
    const strokeWidth =
      1 + Math.min(1.75, Math.log2(Math.max(1, edge.count)) * 0.6);
    const recency = clamp(
      1 - Math.max(0, topSeq - edge.last) / RECENCY_WINDOW_SEQS,
      0,
      1,
    );
    const touchesYou = edge.from === "you" || edge.to === "you";
    const strokeColor = escapeXmlAttr(
      touchesYou ? palette.warning : palette.ink,
    );
    const strokeOpacity = touchesYou
      ? 0.24 + 0.56 * recency
      : 0.12 + 0.42 * recency;

    const pathData = `M ${fmt(curve.x0)} ${fmt(curve.y0)} Q ${fmt(curve.qx)} ${fmt(curve.qy)} ${fmt(curve.x1)} ${fmt(curve.y1)}`;
    parts.push(
      `<path d="${pathData}" fill="none" stroke="${strokeColor}" stroke-width="${fmt(strokeWidth)}" stroke-opacity="${fmt(strokeOpacity)}" stroke-linecap="round"/>`,
    );

    const tx = curve.x1 - curve.qx;
    const ty = curve.y1 - curve.qy;
    const tangentLength = Math.hypot(tx, ty);
    if (tangentLength > 0) {
      const nx = tx / tangentLength;
      const ny = ty / tangentLength;
      const headSize = 4.5 + strokeWidth;
      const leftX = curve.x1 - nx * headSize - ny * headSize * 0.55;
      const leftY = curve.y1 - ny * headSize + nx * headSize * 0.55;
      const rightX = curve.x1 - nx * headSize + ny * headSize * 0.55;
      const rightY = curve.y1 - ny * headSize - nx * headSize * 0.55;
      const points = `${fmt(curve.x1)},${fmt(curve.y1)} ${fmt(leftX)},${fmt(leftY)} ${fmt(rightX)},${fmt(rightY)}`;
      parts.push(
        `<polygon points="${points}" fill="${strokeColor}" fill-opacity="${fmt(strokeOpacity)}"/>`,
      );
    }
  }

  const w = fmt(layout.width);
  const h = fmt(layout.height);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${parts.join("")}</svg>`;
}
