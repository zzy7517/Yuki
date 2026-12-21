import { executorOf } from "@yuki/client-contracts";
import type {
  BoardTaskStatus,
  BoardTaskView,
  ProjectView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  PanResponder,
  reduceMotion,
  Scroll,
  signal,
  View,
} from "nsh";
import type { Layout } from "../../components";
import {
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { curve, hoverFade, motion } from "../../components/motion";
import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import { StatusDot } from "../../components/status-dot";
import {
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  sheen,
  space,
  weight,
} from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { projectsOf } from "../../services/bindings";
import { clock, useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  formatCost,
  formatHitRateValue,
  hitRateValue,
  tokens,
} from "../../usage";
import {
  dependentsOf,
  isWaiting,
  planLevels,
  runUnderWay,
  taskExecutorRuntime,
} from "./facts";
import {
  statusName,
  SubtaskSegments,
  subtasksOf,
  TaskGlyph,
  taskNeedsAttention,
  TaskRunLine,
  TaskStatus,
  tones,
} from "./status";
import { cardUsage, useLiveRate } from "./usage";
import { visibleStatuses } from "./workspace-board";

type QuickFacet = "all" | "active" | "attention" | "waiting";

/** Named layout constants, all strictly on the 4px design grid (`design-grid`). */
const rightPanelWidth = 424;
const podHudWidth = 164;
const podHudHeight = 56;
const agentFigureWidth = 48;
const agentFigureHeight = 52;
const sectorBadgeWidth = 176;
const sectorBadgeHeight = 24;
const nexusBadgeWidth = 148;
const nexusBadgeHeight = 40;
const fiberColumnWidth = 36;
const hubColumnWidth = 116;
const hubRowHeight = 48;
const streamRowHeight = 56;
const streamRowGap = 8;
const tokenBarHeight = 8;
const eventStripHeight = 32;
const tabletFloorHeight = 440;
const nexusPulseSize = 84;

/**
 * Asymmetric 2.5D tactical factory deck projection (matching industrial isometric perspective):
 * `u` runs right-and-slightly-up; `v` runs down-and-slightly-right, filling a widescreen viewport
 * with zero wasted corner triangles so left wings, central honeycomb core, and right wings all show at once.
 */
const DECK_UX = 0.88;
const DECK_UY = -0.09;
const DECK_VX = 0.16;
const DECK_VY = 0.72;
const SLAB_DEPTH = 16;
const PAD_DEPTH = 8;
const PAD_U = 112;
const PAD_V = 80;
const STEP_U = 204;
const STEP_V = 160;
const SECTOR_PAD_U = 24;
const SECTOR_TOP_V = 128;
const SECTOR_BOT_V = 24;
const SECTOR_GAP_V = 56;
const SPINE_U = 164;
const WING_GAP_U = 28;

const ZOOM_MIN = 0.56;
const ZOOM_MAX = 1.72;
const ZOOM_STEP = 0.12;
const PAN_DRAG_THRESHOLD = 4;
const INERTIA_MIN_SPEED = 0.15;
const INERTIA_FACTOR = 160;
const CAMERA_GLIDE_MS = 280;
const NEXUS_PULSE_MS = 2400;

interface IsoSector {
  id: string;
  name: string;
  machineName: string | undefined;
  project: ProjectView | undefined;
  tasks: BoardTaskView[];
  u: number;
  v: number;
  uSpan: number;
  vSpan: number;
  activeCount: number;
  attentionCount: number;
}

interface IsoStation {
  task: BoardTaskView;
  sectorId: string;
  u: number;
  v: number;
  /** Screen-space center of the 3D isometric workstation pad top face. */
  cx: number;
  cy: number;
}

interface IsoScene {
  sectors: IsoSector[];
  stations: IsoStation[];
  stationById: Map<string, IsoStation>;
  slabU: number;
  slabV: number;
  coreU: number;
  coreV: number;
  originX: number;
  originY: number;
  width: number;
  height: number;
}

function isOpenOverviewTask(task: BoardTaskView): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

function isActivelyRunning(task: BoardTaskView): boolean {
  return task.status === "in_progress" && runUnderWay(task);
}

function needsIntervention(task: BoardTaskView): boolean {
  return (
    taskNeedsAttention(task) ||
    task.status === "blocked" ||
    (task.status === "in_progress" && task.runStatus === "failed")
  );
}

function matchesFacet(task: BoardTaskView, facet: QuickFacet): boolean {
  switch (facet) {
    case "all":
      return true;
    case "active":
      return isActivelyRunning(task);
    case "attention":
      return needsIntervention(task);
    case "waiting":
      return (
        isWaiting(task) ||
        (task.status === "in_progress" && task.runStatus === "queued")
      );
  }
}

function executorLabelOf(
  task: BoardTaskView,
  agentOf: (id: string) => { name: string; runtime: string } | undefined,
): string {
  const id = executorOf(task);
  if (!id) return uiText("unassigned");
  const found = agentOf(id);
  if (found) return found.name;
  if (id.startsWith("runtime:")) {
    const rt = id.slice("runtime:".length);
    return rt ? runtimeName(rt) : uiText("unassigned");
  }
  return uiText("taskDeletedAgent");
}

function connectedChain(
  focusId: string,
  tasks: readonly BoardTaskView[],
): ReadonlySet<string> {
  if (!focusId) return new Set();
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  const ids = new Set(tasks.map((one) => one.id));
  for (const task of tasks) {
    if (task.parentId && ids.has(task.parentId)) link(task.parentId, task.id);
    for (const dep of task.dependsOn ?? []) {
      if (ids.has(dep.taskId)) link(dep.taskId, task.id);
    }
  }
  const visited = new Set<string>([focusId]);
  const queue = [focusId];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

function displayStateLabel(task: BoardTaskView): string {
  if (isWaiting(task)) return uiText("waitingForPrerequisites");
  if (task.status === "in_progress") {
    if (task.runStatus === "failed") return uiText("failed");
    if (task.runStatus === "interrupted") return uiText("taskRunStopped");
    if (task.runStatus === "queued") return uiText("taskRunQueued");
    if (task.runStatus === "completed") return uiText("taskRunDone");
  }
  return statusName(task.status);
}

function displayStateTone(
  task: BoardTaskView,
): "faint" | "ink" | "blue" | "warning" | "red" | "green" | "muted" {
  if (isWaiting(task)) return "muted";
  if (task.status === "in_progress") {
    if (task.runStatus === "failed") return "red";
    if (!runUnderWay(task)) return "muted";
    return "blue";
  }
  return tones[task.status];
}

function projectIso(
  u: number,
  v: number,
  originX: number,
  originY: number,
): { x: number; y: number } {
  return {
    x: originX + u * DECK_UX + v * DECK_VX,
    y: originY + u * DECK_UY + v * DECK_VY,
  };
}

function fmtPt(pt: { x: number; y: number }, dy = 0): string {
  return `${pt.x.toFixed(1)},${(pt.y + dy).toFixed(1)}`;
}

/**
 * Deterministic 2.5D isometric scene builder: arranges project sectors into two angled wings
 * flanking a central Honeycomb Dispatch Reactor spine, projecting every pad onto screen coordinates.
 */
function buildIsoScene(
  tasks: readonly BoardTaskView[],
  projects: readonly ProjectView[],
  machineNameOf: (id: string | null | undefined) => string | undefined,
): IsoScene {
  const projectMap = new Map(
    projects
      .filter((entry) => entry.kind === "project")
      .map((entry) => [entry.id, entry]),
  );
  const buckets = new Map<string, BoardTaskView[]>();
  for (const task of tasks) {
    const pids = projectsOf(task).filter((id) => projectMap.has(id));
    const bucketKey = pids[0] ?? "__standalone__";
    const list = buckets.get(bucketKey);
    if (list) list.push(task);
    else buckets.set(bucketKey, [task]);
  }

  const orderedKeys = [...buckets.keys()].sort((a, b) => {
    if (a === "__standalone__") return 1;
    if (b === "__standalone__") return -1;
    const pa = projectMap.get(a)?.name ?? a;
    const pb = projectMap.get(b)?.name ?? b;
    return pa.localeCompare(pb);
  });

  // Compute local grid dimensions (max 2 columns in `u` per sector so wings stay balanced)
  const sectorDrafts = orderedKeys.map((key) => {
    const raw = [...(buckets.get(key) ?? [])].sort(
      (a, b) => a.number - b.number || a.id.localeCompare(b.id),
    );
    const localIds = new Set(raw.map((one) => one.id));
    const { levels } = planLevels(
      raw.map((one) => ({
        id: one.id,
        dependsOn: [
          ...(one.parentId && localIds.has(one.parentId)
            ? [{ taskId: one.parentId }]
            : []),
          ...(one.dependsOn ?? [])
            .filter((edge) => localIds.has(edge.taskId))
            .map((edge) => ({ taskId: edge.taskId })),
        ],
      })),
    );
    // Order by topological level first, then task number, laid out into 2-column honeycomb bays
    const ordered = [...raw].sort(
      (a, b) =>
        (levels.get(a.id) ?? 0) - (levels.get(b.id) ?? 0) ||
        a.number - b.number,
    );
    const cols = ordered.length <= 1 ? 1 : 2;
    const rows = Math.max(1, Math.ceil(ordered.length / cols));
    const uSpan = SECTOR_PAD_U * 2 + (cols - 1) * STEP_U + PAD_U;
    const vSpan = SECTOR_TOP_V + SECTOR_BOT_V + (rows - 1) * STEP_V + PAD_V;
    return { key, ordered, cols, rows, uSpan, vSpan };
  });

  // Split sectors into Left Wing (even indices) and Right Wing (odd indices) around Central Spine
  const leftDrafts = sectorDrafts.filter((_, idx) => idx % 2 === 0);
  const rightDrafts = sectorDrafts.filter((_, idx) => idx % 2 === 1);

  const slabInset = 24;
  const leftWingU =
    leftDrafts.length > 0 ? Math.max(...leftDrafts.map((d) => d.uSpan)) : 0;
  const rightWingU =
    rightDrafts.length > 0 ? Math.max(...rightDrafts.map((d) => d.uSpan)) : 0;

  const spineStartU = slabInset + (leftWingU > 0 ? leftWingU + WING_GAP_U : 0);
  const rightStartU = spineStartU + SPINE_U + (rightWingU > 0 ? WING_GAP_U : 0);

  let leftCursorV = slabInset;
  for (const d of leftDrafts) {
    leftCursorV += d.vSpan + SECTOR_GAP_V;
  }
  const leftTotalV = leftDrafts.length > 0 ? leftCursorV - SECTOR_GAP_V : 220;

  let rightCursorV = slabInset;
  for (const d of rightDrafts) {
    rightCursorV += d.vSpan + SECTOR_GAP_V;
  }
  const rightTotalV = rightDrafts.length > 0 ? rightCursorV - SECTOR_GAP_V : 0;

  const contentV = Math.max(260, leftTotalV, rightTotalV);
  const slabU =
    rightWingU > 0
      ? rightStartU + rightWingU + slabInset
      : spineStartU + SPINE_U + slabInset;
  const slabV = contentV + slabInset;

  // Compute screen bounding box for oblique slab corners:
  // (0,0), (slabU, 0), (0, slabV), (slabU, slabV)
  const topRise = Math.abs(slabU * DECK_UY);
  const maxX = slabU * DECK_UX + slabV * DECK_VX;
  const maxY = slabV * DECK_VY;

  const padLeft = 36;
  const padRight = 44;
  const padTop = Math.round(topRise) + 72;
  const padBottom = SLAB_DEPTH + 28;

  const originX = padLeft;
  const originY = padTop;
  const width = Math.round(maxX + padLeft + padRight);
  const height = Math.round(maxY + padTop + padBottom);

  const coreU = spineStartU + SPINE_U / 2;
  const coreV = slabV * 0.44;

  const sectors: IsoSector[] = [];
  const stations: IsoStation[] = [];
  const stationById = new Map<string, IsoStation>();

  const placeWing = (
    drafts: typeof sectorDrafts,
    baseU: number,
    wingMaxU: number,
  ) => {
    const wingSpanV =
      drafts.reduce((acc, d) => acc + d.vSpan, 0) +
      Math.max(0, drafts.length - 1) * SECTOR_GAP_V;
    let curV = Math.max(slabInset, Math.round((slabV - wingSpanV) / 2));
    for (const d of drafts) {
      const secU = baseU + Math.round((wingMaxU - d.uSpan) / 2);
      const secV = curV;
      const proj =
        d.key === "__standalone__" ? undefined : projectMap.get(d.key);

      d.ordered.forEach((task, index) => {
        const col = index % d.cols;
        const r = Math.floor(index / d.cols);
        const su = secU + SECTOR_PAD_U + col * STEP_U;
        const sv = secV + SECTOR_TOP_V + r * STEP_V;
        const center = projectIso(
          su + PAD_U / 2,
          sv + PAD_V / 2,
          originX,
          originY,
        );
        const st: IsoStation = {
          task,
          sectorId: d.key,
          u: su,
          v: sv,
          cx: center.x,
          cy: center.y,
        };
        stations.push(st);
        stationById.set(task.id, st);
      });

      sectors.push({
        id: d.key,
        name: proj?.name ?? uiText("dispatchUnassignedSector"),
        machineName: proj ? machineNameOf(proj.machineId) : undefined,
        project: proj,
        tasks: d.ordered,
        u: secU,
        v: secV,
        uSpan: d.uSpan,
        vSpan: d.vSpan,
        activeCount: d.ordered.filter(isActivelyRunning).length,
        attentionCount: d.ordered.filter(needsIntervention).length,
      });

      curV += d.vSpan + SECTOR_GAP_V;
    }
  };

  placeWing(leftDrafts, slabInset, leftWingU);
  placeWing(rightDrafts, rightStartU, rightWingU);

  // Sort stations back-to-front by `(u + v)` so isometric painter's algorithm stacks cleanly!
  stations.sort((a, b) => a.u + a.v - (b.u + b.v));

  return {
    sectors,
    stations,
    stationById,
    slabU,
    slabV,
    coreU,
    coreV,
    originX,
    originY,
    width,
    height,
  };
}

/** Draws an extruded 3D isometric slab or pad polygon at `(u, v, uSpan, vSpan)` with `depth`. */
function isoExtrudedBoxSvg(opts: {
  u: number;
  v: number;
  uSpan: number;
  vSpan: number;
  depth: number;
  originX: number;
  originY: number;
  topFill: string;
  topOpacity?: string;
  leftFill: string;
  rightFill: string;
  stroke: string;
  strokeWidth?: string;
  edgeLight?: string;
  specularColor?: string;
  innerAccent?: string;
  glowFilter?: boolean;
  castShadowColor?: string;
}): string {
  const { u, v, uSpan, vSpan, depth, originX, originY } = opts;
  const pTop = projectIso(u, v, originX, originY);
  const pRight = projectIso(u + uSpan, v, originX, originY);
  const pBottom = projectIso(u + uSpan, v + vSpan, originX, originY);
  const pLeft = projectIso(u, v + vSpan, originX, originY);

  const leftWall = `${fmtPt(pTop)} ${fmtPt(pLeft)} ${fmtPt(pLeft, depth)} ${fmtPt(pTop, depth)}`;
  const frontWall = `${fmtPt(pLeft)} ${fmtPt(pBottom)} ${fmtPt(pBottom, depth)} ${fmtPt(pLeft, depth)}`;
  const rightWall = `${fmtPt(pBottom)} ${fmtPt(pRight)} ${fmtPt(pRight, depth)} ${fmtPt(pBottom, depth)}`;
  const topFace = `${fmtPt(pTop)} ${fmtPt(pRight)} ${fmtPt(pBottom)} ${fmtPt(pLeft)}`;

  const shadowPoly = opts.castShadowColor
    ? `<polygon points="${fmtPt(pTop, depth + 4)} ${fmtPt(pRight, depth + 5)} ${fmtPt(pBottom, depth + 7)} ${fmtPt(pLeft, depth + 5)}" fill="${opts.castShadowColor}" fill-opacity="0.28"/>`
    : "";

  const insetU = Math.min(10, uSpan * 0.14);
  const insetV = Math.min(8, vSpan * 0.14);
  const iTop = projectIso(u + insetU, v + insetV, originX, originY);
  const iRight = projectIso(u + uSpan - insetU, v + insetV, originX, originY);
  const iBottom = projectIso(
    u + uSpan - insetU,
    v + vSpan - insetV,
    originX,
    originY,
  );
  const iLeft = projectIso(u + insetU, v + vSpan - insetV, originX, originY);

  const innerPlate = opts.innerAccent
    ? `<polygon points="${fmtPt(iTop)} ${fmtPt(iRight)} ${fmtPt(iBottom)} ${fmtPt(iLeft)}" fill="none" stroke="${opts.innerAccent}" stroke-opacity="0.34" stroke-width="0.9"/>`
    : "";

  const specularRim = opts.specularColor
    ? `<polyline points="${fmtPt(pLeft)} ${fmtPt(pTop)} ${fmtPt(pRight)}" fill="none" stroke="${opts.specularColor}" stroke-opacity="0.28" stroke-width="1.1" stroke-linecap="round"/>`
    : "";

  const glowAttr = opts.glowFilter ? ' filter="url(#glow-soft)"' : "";
  const edgeGlow = opts.edgeLight
    ? `<polyline points="${fmtPt(pLeft, 1.5)} ${fmtPt(pBottom, 1.5)} ${fmtPt(pRight, 1.5)}" fill="none" stroke="${opts.edgeLight}" stroke-opacity="0.38" stroke-width="4.5" stroke-linecap="round"${glowAttr}/>
       <polyline points="${fmtPt(pLeft, 1.5)} ${fmtPt(pBottom, 1.5)} ${fmtPt(pRight, 1.5)}" fill="none" stroke="${opts.edgeLight}" stroke-width="2" stroke-linecap="round"/>`
    : "";

  return `
    ${shadowPoly}
    <polygon points="${leftWall}" fill="${opts.leftFill}" stroke="${opts.stroke}" stroke-opacity="0.55" stroke-width="0.8"/>
    <polygon points="${frontWall}" fill="${opts.leftFill}" stroke="${opts.stroke}" stroke-opacity="0.65" stroke-width="0.8"/>
    <polygon points="${rightWall}" fill="${opts.rightFill}" stroke="${opts.stroke}" stroke-opacity="0.55" stroke-width="0.8"/>
    <polygon points="${topFace}" fill="${opts.topFill}" fill-opacity="${opts.topOpacity ?? "1"}" stroke="${opts.stroke}" stroke-width="${opts.strokeWidth ?? "1.1"}"/>
    ${innerPlate}
    ${specularRim}
    ${edgeGlow}
  `;
}

/** Draws an extruded 3D isometric hexagon centered at screen `(cx, cy)` with `rx, ry, depth`. */
function isoHexCellSvg(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  depth: number,
  topFill: string,
  sideFill: string,
  stroke: string,
  glowColor?: string,
  specularColor?: string,
  bloom = false,
): string {
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i < 6; i += 1) {
    const a = (Math.PI / 3) * i;
    pts.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  const topPoly = pts.map((p) => fmtPt(p)).join(" ");
  const skirt = `${fmtPt(pts[0]!)} ${fmtPt(pts[1]!)} ${fmtPt(pts[2]!)} ${fmtPt(pts[3]!)} ${fmtPt(pts[3]!, depth)} ${fmtPt(pts[2]!, depth)} ${fmtPt(pts[1]!, depth)} ${fmtPt(pts[0]!, depth)}`;
  const innerPoly = pts
    .map(
      (p) =>
        `${(cx + (p.x - cx) * 0.68).toFixed(1)},${(cy + (p.y - cy) * 0.68).toFixed(1)}`,
    )
    .join(" ");
  const topSpec = specularColor
    ? `<polyline points="${fmtPt(pts[3]!)} ${fmtPt(pts[4]!)} ${fmtPt(pts[5]!)} ${fmtPt(pts[0]!)}" fill="none" stroke="${specularColor}" stroke-opacity="0.26" stroke-width="1"/>`
    : "";
  const glowAttr = bloom ? ' filter="url(#glow-soft)"' : "";
  const glow = glowColor
    ? `<polyline points="${fmtPt(pts[0]!, 1.5)} ${fmtPt(pts[1]!, 1.5)} ${fmtPt(pts[2]!, 1.5)} ${fmtPt(pts[3]!, 1.5)}" fill="none" stroke="${glowColor}" stroke-opacity="0.45" stroke-width="3.6" stroke-linecap="round"${glowAttr}/>
       <polyline points="${fmtPt(pts[0]!, 1.5)} ${fmtPt(pts[1]!, 1.5)} ${fmtPt(pts[2]!, 1.5)} ${fmtPt(pts[3]!, 1.5)}" fill="none" stroke="${glowColor}" stroke-width="1.8" stroke-linecap="round"/>`
    : "";
  return `
    <polygon points="${skirt}" fill="${sideFill}" stroke="${stroke}" stroke-opacity="0.6" stroke-width="0.8"/>
    <polygon points="${topPoly}" fill="${topFill}" stroke="${stroke}" stroke-width="1.2"/>
    <polygon points="${innerPoly}" fill="none" stroke="${glowColor ?? stroke}" stroke-opacity="0.52" stroke-width="0.9"/>
    ${topSpec}
    ${glow}
  `;
}

/**
 * Original Setsuna Mini-Mech / Futuristic Agent Unit standing upright on its isometric hex ring.
 * Layered metallic chassis shading, holographic base projection & luminous visor reflect real state.
 */
function standingAgentSvg(
  c: ReturnType<ReturnType<typeof colors>>,
  accent: string,
  accentFill: string,
  assigned: boolean,
  active: boolean,
  review: boolean,
  faulted: boolean,
): string {
  if (!assigned) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${agentFigureWidth}" height="${agentFigureHeight}" viewBox="0 0 64 84">
      <ellipse cx="32" cy="70" rx="18" ry="8" fill="none" stroke="${c.faint}" stroke-opacity="0.65" stroke-width="1.1" stroke-dasharray="3 3"/>
      <polygon points="32,43 42,48 42,58 32,63 22,58 22,48" fill="${c.surface}" fill-opacity="0.58" stroke="${c.faint}" stroke-width="1.1" stroke-dasharray="2 2"/>
    </svg>`;
  }
  const visorColor = faulted
    ? c.red
    : review
      ? c.warning
      : active
        ? c.blue
        : c.mutedInk;
  const crownHalo = active
    ? `<ellipse cx="32" cy="13.5" rx="12" ry="4.2" fill="none" stroke="${c.blue}" stroke-opacity="0.45" stroke-width="3"/>
       <ellipse cx="32" cy="13.5" rx="11" ry="3.8" fill="none" stroke="${c.blue}" stroke-width="1.5"/>
       <ellipse cx="32" cy="13.5" rx="5.5" ry="1.8" fill="${c.blue}" fill-opacity="0.55"/>`
    : review
      ? `<polygon points="32,6 38,13 32,18 26,13" fill="${c.warning}" fill-opacity="0.35"/>
         <polygon points="32,8 36.5,13 32,16.8 27.5,13" fill="${c.warning}"/>`
      : faulted
        ? `<path d="M28,9 L36,17 M36,9 L28,17" stroke="${c.red}" stroke-width="2.2" stroke-linecap="round"/>`
        : `<circle cx="32" cy="13" r="2.4" fill="${c.faint}"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${agentFigureWidth}" height="${agentFigureHeight}" viewBox="0 0 64 84">
    <defs>
      <radialGradient id="ag-base" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.45"/>
        <stop offset="70%" stop-color="${accent}" stop-opacity="0.14"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="ag-body" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${c.selected}"/>
        <stop offset="55%" stop-color="${c.surface}"/>
        <stop offset="100%" stop-color="${c.canvas}"/>
      </linearGradient>
      <linearGradient id="ag-head" x1="15%" y1="0%" x2="85%" y2="100%">
        <stop offset="0%" stop-color="${c.surface}"/>
        <stop offset="100%" stop-color="${c.canvas}"/>
      </linearGradient>
    </defs>
    <ellipse cx="32" cy="71" rx="24" ry="10.5" fill="url(#ag-base)"/>
    <ellipse cx="32" cy="71" rx="18.5" ry="8" fill="${accentFill}" fill-opacity="0.72" stroke="${accent}" stroke-width="1.3"/>
    <ellipse cx="32" cy="71" rx="12" ry="5" fill="none" stroke="${accent}" stroke-opacity="0.6" stroke-width="0.9"/>
    <ellipse cx="32" cy="68" rx="9" ry="3.5" fill="${c.ink}" fill-opacity="0.22"/>
    <path d="M22,66 L24,47 C24,44 40,44 40,47 L42,66 C38,69 26,69 22,66 Z" fill="url(#ag-body)" stroke="${c.strong}" stroke-width="1.3" stroke-linejoin="round"/>
    <path d="M26,53 L38,53 L36,62 L28,62 Z" fill="${accentFill}" stroke="${accent}" stroke-width="1.1"/>
    <rect x="17" y="21" width="30" height="23" rx="10" fill="url(#ag-head)" stroke="${c.strong}" stroke-width="1.4"/>
    <path d="M22,23 L42,23" stroke="${c.ink}" stroke-opacity="0.25" stroke-width="1" stroke-linecap="round"/>
    <rect x="21" y="27" width="22" height="10" rx="5" fill="${c.canvas}" stroke="${accent}" stroke-opacity="0.5" stroke-width="0.9"/>
    <circle cx="27.5" cy="32" r="3.8" fill="${visorColor}" fill-opacity="0.25"/>
    <circle cx="36.5" cy="32" r="3.8" fill="${visorColor}" fill-opacity="0.25"/>
    <circle cx="27.5" cy="32" r="2.3" fill="${visorColor}"/>
    <circle cx="36.5" cy="32" r="2.3" fill="${visorColor}"/>
    <line x1="32" y1="16" x2="32" y2="21" stroke="${c.strong}" stroke-width="1.5"/>
    ${crownHalo}
  </svg>`;
}

/**
 * Full 2.5D Isometric Factory Slab + Honeycomb Matrix + Sector Bays + 3D Workstation Pads + Conduits SVG.
 * Uses directional metallic gradients, recessed sector trays, corner L-brackets, and selective Gaussian bloom.
 */
function renderIsoDeckSvg(
  c: ReturnType<ReturnType<typeof colors>>,
  scene: IsoScene,
  tasks: readonly BoardTaskView[],
  focusId: string,
  chain: ReadonlySet<string>,
  focusedSector: string,
): string {
  const { slabU, slabV, originX, originY, width, height, coreU, coreV } = scene;
  const hasFocus = chain.size > 0;
  const corePt = projectIso(coreU, coreV, originX, originY);
  const anyActive = tasks.some(isActivelyRunning);
  const anyAlert = tasks.some(needsIntervention);
  const coreAccent = anyActive ? c.blue : anyAlert ? c.warning : c.strong;
  const parts: string[] = [];

  // Shared SVG lighting, metallic surface gradients, floating shadow & selective bloom filters
  parts.push(`
    <defs>
      <pattern id="bg-honeycomb" width="56" height="32" patternUnits="userSpaceOnUse">
        <path d="M9,0 L27,0 L36,16 L27,32 L9,32 L0,16 Z M36,16 L56,16" fill="none" stroke="${c.border}" stroke-opacity="0.3" stroke-width="0.7"/>
      </pattern>
      <radialGradient id="deck-ambient" cx="${((corePt.x / Math.max(1, width)) * 100).toFixed(1)}%" cy="${((corePt.y / Math.max(1, height)) * 100).toFixed(1)}%" r="58%">
        <stop offset="0%" stop-color="${coreAccent}" stop-opacity="${anyActive ? "0.18" : "0.09"}"/>
        <stop offset="48%" stop-color="${c.blue}" stop-opacity="0.04"/>
        <stop offset="100%" stop-color="${c.canvas}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="slab-top-grad" x1="8%" y1="0%" x2="92%" y2="100%">
        <stop offset="0%" stop-color="${c.selected}" stop-opacity="0.72"/>
        <stop offset="42%" stop-color="${c.surface}" stop-opacity="0.96"/>
        <stop offset="100%" stop-color="${c.canvas}" stop-opacity="0.98"/>
      </linearGradient>
      <linearGradient id="slab-wall-left" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="${c.selected}"/>
        <stop offset="100%" stop-color="${c.canvas}"/>
      </linearGradient>
      <linearGradient id="slab-wall-right" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${c.surface}"/>
        <stop offset="100%" stop-color="${c.canvas}"/>
      </linearGradient>
      <linearGradient id="sector-tray-grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${c.canvas}" stop-opacity="0.82"/>
        <stop offset="100%" stop-color="${c.surface}" stop-opacity="0.56"/>
      </linearGradient>
      <radialGradient id="core-energy-grad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${coreAccent}" stop-opacity="0.52"/>
        <stop offset="65%" stop-color="${coreAccent}" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="${coreAccent}" stop-opacity="0"/>
      </radialGradient>
      <filter id="glow-soft" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="3.2" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>
      <filter id="deck-shadow" x="-10%" y="-10%" width="120%" height="130%">
        <feGaussianBlur stdDeviation="14"/>
      </filter>
    </defs>
    <rect x="0" y="0" width="${width}" height="${height}" fill="url(#bg-honeycomb)"/>
    <rect x="0" y="0" width="${width}" height="${height}" fill="url(#deck-ambient)"/>
  `);

  // Soft floating architectural shadow beneath the main isometric chassis
  const sTop = projectIso(0, 0, originX, originY);
  const sRight = projectIso(slabU, 0, originX, originY);
  const sBottom = projectIso(slabU, slabV, originX, originY);
  const sLeft = projectIso(0, slabV, originX, originY);
  parts.push(
    `<polygon points="${fmtPt(sTop, SLAB_DEPTH + 10)} ${fmtPt(sRight, SLAB_DEPTH + 12)} ${fmtPt(sBottom, SLAB_DEPTH + 16)} ${fmtPt(sLeft, SLAB_DEPTH + 12)}" fill="${c.ink}" fill-opacity="0.18" filter="url(#deck-shadow)"/>`,
  );

  // 1. Main 3D Extruded Machined Isometric Factory Platform Slab
  parts.push(
    isoExtrudedBoxSvg({
      u: 0,
      v: 0,
      uSpan: slabU,
      vSpan: slabV,
      depth: SLAB_DEPTH,
      originX,
      originY,
      topFill: "url(#slab-top-grad)",
      leftFill: "url(#slab-wall-left)",
      rightFill: "url(#slab-wall-right)",
      stroke: c.strong,
      strokeWidth: "1.3",
      specularColor: c.ink,
    }),
  );

  // 2. Refined Etched Isometric Coordinate Grid Lines onto the tilted Factory Slab
  const gridStep = 64;
  for (let gu = gridStep; gu < slabU; gu += gridStep) {
    const a = projectIso(gu, 0, originX, originY);
    const b = projectIso(gu, slabV, originX, originY);
    parts.push(
      `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${c.border}" stroke-opacity="0.32" stroke-width="0.7"/>`,
    );
  }
  for (let gv = gridStep; gv < slabV; gv += gridStep) {
    const a = projectIso(0, gv, originX, originY);
    const b = projectIso(slabU, gv, originX, originY);
    parts.push(
      `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${c.border}" stroke-opacity="0.32" stroke-width="0.7"/>`,
    );
  }

  // 3. Recessed Project Sector Isometric Bays with Machined Corner L-Brackets
  const bracketLen = 18;
  for (const sec of scene.sectors) {
    const chosen = focusedSector === sec.id;
    const secStroke = sec.attentionCount
      ? c.warning
      : sec.activeCount
        ? c.blue
        : chosen
          ? c.ink
          : c.strong;
    const pTop = projectIso(sec.u, sec.v, originX, originY);
    const pRight = projectIso(sec.u + sec.uSpan, sec.v, originX, originY);
    const pBottom = projectIso(
      sec.u + sec.uSpan,
      sec.v + sec.vSpan,
      originX,
      originY,
    );
    const pLeft = projectIso(sec.u, sec.v + sec.vSpan, originX, originY);

    // 4 machined corner brackets
    const bTopU = projectIso(sec.u + bracketLen, sec.v, originX, originY);
    const bTopV = projectIso(sec.u, sec.v + bracketLen, originX, originY);
    const bRightU = projectIso(
      sec.u + sec.uSpan - bracketLen,
      sec.v,
      originX,
      originY,
    );
    const bRightV = projectIso(
      sec.u + sec.uSpan,
      sec.v + bracketLen,
      originX,
      originY,
    );
    const bBotU = projectIso(
      sec.u + sec.uSpan - bracketLen,
      sec.v + sec.vSpan,
      originX,
      originY,
    );
    const bBotV = projectIso(
      sec.u + sec.uSpan,
      sec.v + sec.vSpan - bracketLen,
      originX,
      originY,
    );
    const bLeftU = projectIso(
      sec.u + bracketLen,
      sec.v + sec.vSpan,
      originX,
      originY,
    );
    const bLeftV = projectIso(
      sec.u,
      sec.v + sec.vSpan - bracketLen,
      originX,
      originY,
    );

    parts.push(`
      <polygon points="${fmtPt(pTop)} ${fmtPt(pRight)} ${fmtPt(pBottom)} ${fmtPt(pLeft)}" fill="url(#sector-tray-grad)" stroke="${secStroke}" stroke-opacity="${chosen ? "0.85" : "0.38"}" stroke-width="${chosen ? "1.6" : "1"}"/>
      <polyline points="${fmtPt(bTopV)} ${fmtPt(pTop)} ${fmtPt(bTopU)}" fill="none" stroke="${secStroke}" stroke-opacity="0.88" stroke-width="1.8" stroke-linecap="round"/>
      <polyline points="${fmtPt(bRightU)} ${fmtPt(pRight)} ${fmtPt(bRightV)}" fill="none" stroke="${secStroke}" stroke-opacity="0.88" stroke-width="1.8" stroke-linecap="round"/>
      <polyline points="${fmtPt(bBotU)} ${fmtPt(pBottom)} ${fmtPt(bBotV)}" fill="none" stroke="${secStroke}" stroke-opacity="0.88" stroke-width="1.8" stroke-linecap="round"/>
      <polyline points="${fmtPt(bLeftV)} ${fmtPt(pLeft)} ${fmtPt(bLeftU)}" fill="none" stroke="${secStroke}" stroke-opacity="0.88" stroke-width="1.8" stroke-linecap="round"/>
    `);
  }

  // 4. Central Honeycomb Reactor Core & Dual-Layer Radial Buses to each Sector Bay
  for (const sec of scene.sectors) {
    const targetU = sec.u < coreU ? sec.u + sec.uSpan : sec.u;
    const targetV = sec.v + sec.vSpan / 2;
    const midPt = projectIso(coreU, targetV, originX, originY);
    const endPt = projectIso(targetU, targetV, originX, originY);
    const secActive = sec.activeCount > 0;
    const secAlert = sec.attentionCount > 0;
    const busTone = secAlert ? c.warning : secActive ? c.blue : c.strong;
    const secInFocus = !hasFocus || sec.tasks.some((t) => chain.has(t.id));
    if ((secActive || secAlert) && secInFocus) {
      parts.push(
        `<polyline points="${fmtPt(corePt)} ${fmtPt(midPt)} ${fmtPt(endPt)}" fill="none" stroke="${busTone}" stroke-opacity="0.24" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow-soft)"/>`,
      );
    }
    parts.push(`
      <polyline points="${fmtPt(corePt)} ${fmtPt(midPt)} ${fmtPt(endPt)}" fill="none" stroke="${busTone}" stroke-opacity="${secInFocus ? "0.78" : "0.16"}" stroke-width="${secActive || secAlert ? "1.8" : "1.1"}" stroke-dasharray="${secActive ? "" : "4 3"}" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${endPt.x.toFixed(1)}" cy="${endPt.y.toFixed(1)}" r="4.5" fill="${busTone}" fill-opacity="${secInFocus ? "0.24" : "0.08"}"/>
      <circle cx="${endPt.x.toFixed(1)}" cy="${endPt.y.toFixed(1)}" r="2.4" fill="${busTone}" fill-opacity="${secInFocus ? "0.92" : "0.22"}"/>
    `);
  }

  // Surrounding Honeycomb Cell Matrix below/around the Core reflecting open tasks (up to 8)
  const hexRingOffsets: [number, number][] = [
    [-46, 48],
    [0, 56],
    [46, 48],
    [-46, 78],
    [0, 86],
    [46, 78],
    [-23, 108],
    [23, 108],
  ];
  hexRingOffsets.forEach(([dx, dy], idx) => {
    const sample = tasks[idx];
    const cellTone = !sample
      ? undefined
      : needsIntervention(sample)
        ? c.warning
        : isActivelyRunning(sample)
          ? c.blue
          : undefined;
    const cellFill = !sample
      ? c.canvas
      : needsIntervention(sample)
        ? c.warningFill
        : isActivelyRunning(sample)
          ? c.blueFill
          : c.surface;
    parts.push(
      isoHexCellSvg(
        corePt.x + dx,
        corePt.y + dy,
        19,
        10.5,
        5,
        cellFill,
        c.selected,
        cellTone ?? c.border,
        cellTone,
        c.ink,
        Boolean(cellTone),
      ),
    );
  });

  // Main Elevated 3D Hexagonal Dispatch Reactor Core with Radial Energy Field
  parts.push(
    `<ellipse cx="${corePt.x.toFixed(1)}" cy="${corePt.y.toFixed(1)}" rx="64" ry="34" fill="url(#core-energy-grad)"/>`,
  );
  parts.push(
    isoHexCellSvg(
      corePt.x,
      corePt.y,
      42,
      23,
      10,
      anyActive ? c.blueFill : c.surface,
      c.selected,
      coreAccent,
      coreAccent,
      c.ink,
      anyActive || anyAlert,
    ),
  );
  parts.push(`
    <ellipse cx="${corePt.x.toFixed(1)}" cy="${corePt.y.toFixed(1)}" rx="20" ry="10.5" fill="${coreAccent}" fill-opacity="0.22" stroke="${coreAccent}" stroke-width="1.2"/>
    <ellipse cx="${corePt.x.toFixed(1)}" cy="${corePt.y.toFixed(1)}" rx="10" ry="5.2" fill="${coreAccent}" fill-opacity="0.45" filter="url(#glow-soft)"/>
    <circle cx="${corePt.x.toFixed(1)}" cy="${corePt.y.toFixed(1)}" r="4.2" fill="${coreAccent}"/>
  `);

  // 5. Dual-Layer Task Relationship Conduits along the Isometric Floor
  const drawnPairs = new Set<string>();
  for (const task of tasks) {
    const to = scene.stationById.get(task.id);
    if (!to) continue;

    for (const dep of task.dependsOn ?? []) {
      const from = scene.stationById.get(dep.taskId);
      if (!from || from.task.id === to.task.id) continue;
      drawnPairs.add(`${from.task.id}->${to.task.id}`);
      const inChain =
        hasFocus && chain.has(from.task.id) && chain.has(to.task.id);
      const dimmed = hasFocus && !inChain;
      const tone =
        dep.state === "cancelled"
          ? c.red
          : dep.state === "resolved"
            ? c.green
            : c.blue;
      const stroke = inChain
        ? tone
        : dep.state === "cancelled"
          ? c.red
          : c.warning;
      const dash = dep.state === "waiting" ? ' stroke-dasharray="5 3"' : "";
      const elbow = projectIso(
        to.u + PAD_U / 2,
        from.v + PAD_V / 2,
        originX,
        originY,
      );
      const polyPts = `${from.cx.toFixed(1)},${from.cy.toFixed(1)} ${elbow.x.toFixed(1)},${elbow.y.toFixed(1)} ${to.cx.toFixed(1)},${to.cy.toFixed(1)}`;
      if (inChain) {
        parts.push(
          `<polyline points="${polyPts}" fill="none" stroke="${tone}" stroke-opacity="0.34" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow-soft)"/>`,
        );
      }
      parts.push(
        `<polyline points="${polyPts}" fill="none" stroke="${stroke}" stroke-opacity="${dimmed ? "0.14" : inChain ? "0.98" : "0.72"}" stroke-width="${inChain ? "2.2" : "1.4"}"${dash} stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      parts.push(
        `<circle cx="${elbow.x.toFixed(1)}" cy="${elbow.y.toFixed(1)}" r="4" fill="${stroke}" fill-opacity="${dimmed ? "0.08" : "0.22"}"/>`,
        `<circle cx="${elbow.x.toFixed(1)}" cy="${elbow.y.toFixed(1)}" r="2.2" fill="${stroke}" fill-opacity="${dimmed ? "0.16" : "0.9"}"/>`,
      );
    }

    if (task.parentId) {
      const from = scene.stationById.get(task.parentId);
      if (from && !drawnPairs.has(`${task.parentId}->${to.task.id}`)) {
        const inChain =
          hasFocus && chain.has(from.task.id) && chain.has(to.task.id);
        const dimmed = hasFocus && !inChain;
        const stroke = inChain ? c.blue : c.strong;
        const elbow = projectIso(
          from.u + PAD_U / 2,
          to.v + PAD_V / 2,
          originX,
          originY,
        );
        const polyPts = `${from.cx.toFixed(1)},${from.cy.toFixed(1)} ${elbow.x.toFixed(1)},${elbow.y.toFixed(1)} ${to.cx.toFixed(1)},${to.cy.toFixed(1)}`;
        if (inChain) {
          parts.push(
            `<polyline points="${polyPts}" fill="none" stroke="${c.blue}" stroke-opacity="0.3" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow-soft)"/>`,
          );
        }
        parts.push(
          `<polyline points="${polyPts}" fill="none" stroke="${stroke}" stroke-opacity="${dimmed ? "0.12" : inChain ? "0.96" : "0.56"}" stroke-width="${inChain ? "2" : "1.2"}" stroke-dasharray="3 3" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    }
  }

  // 6. 3D Extruded Isometric Workstation Pads (sorted back-to-front with bevel lighting & selective bloom)
  for (const st of scene.stations) {
    const t = st.task;
    const selected = focusId === t.id;
    const dimmed = hasFocus && !chain.has(t.id);
    const active = isActivelyRunning(t);
    const failed =
      t.status === "blocked" ||
      (t.status === "in_progress" && t.runStatus === "failed");
    const review = t.status === "in_review";
    const accent = failed
      ? c.red
      : review
        ? c.warning
        : active
          ? c.blue
          : c.strong;
    const topFill = selected
      ? c.selected
      : failed
        ? c.redFill
        : review
          ? c.warningFill
          : active
            ? c.blueFill
            : c.canvas;
    const luminous = selected || active || failed || review;
    parts.push(
      `<g opacity="${dimmed ? "0.32" : "1"}">${isoExtrudedBoxSvg({
        u: st.u,
        v: st.v,
        uSpan: PAD_U,
        vSpan: PAD_V,
        depth: PAD_DEPTH,
        originX,
        originY,
        topFill,
        leftFill: c.selected,
        rightFill: c.surface,
        stroke: selected ? c.ink : accent,
        strokeWidth: selected ? "1.8" : "1.2",
        edgeLight: luminous ? accent : undefined,
        specularColor: c.ink,
        innerAccent: accent,
        glowFilter: luminous,
        castShadowColor: c.ink,
      })}</g>`,
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join("")}</svg>`;
}

function useTotalLiveRate(tasks: () => readonly BoardTaskView[]) {
  const host = useHost();
  const resynced = new Set<string>();
  const sessionIds = computed(() => {
    const set = new Set<string>();
    for (const task of tasks()) {
      const sid =
        task.usage?.liveSessionId ?? task.usageWithSubtasks?.liveSessionId;
      if (sid && isActivelyRunning(task)) set.add(sid);
    }
    return [...set];
  });
  effect(() => {
    for (const sid of sessionIds()) {
      if (resynced.has(sid)) continue;
      resynced.add(sid);
      void host.call("sessions", "resync", { session: sid }).catch(() => {});
    }
  });
  return () => {
    let sum = 0;
    let count = 0;
    for (const sid of sessionIds()) {
      const rate = host.section<{ tokensPerSec?: number }>(
        `sessions.${sid}`,
        "metrics",
      )?.tokensPerSec;
      if (rate && Number.isFinite(rate) && rate > 0) {
        sum += rate;
        count += 1;
      }
    }
    return count > 0 ? Math.round(sum * 10) / 10 : undefined;
  };
}

/**
 * Standing Agent Unit + Horizontal Billboard HUD Callout above each 3D Isometric Workstation Pad.
 * Preserves crisp horizontal non-tilted text AND exact `TaskRunLine` -> `title` DOM ordering.
 */
function IsoWorkstationOverlay(props: {
  station: IsoStation;
  allTasks: readonly BoardTaskView[];
  selected: boolean;
  dimmed: boolean;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const task = () => props.station.task;
  const running = () => isActivelyRunning(task());
  const failed = () =>
    task().status === "blocked" ||
    (task().status === "in_progress" && task().runStatus === "failed");
  const review = () => task().status === "in_review";
  const waiting = () =>
    isWaiting(task()) ||
    (task().status === "in_progress" && task().runStatus === "queued");

  const floatAnim = createMotion({ initial: { translateY: 0 } });
  effect(() => {
    if (!running() || reduceMotion()) {
      floatAnim.stop();
      return;
    }
    void floatAnim.play({
      keyframes: { translateY: [0, -3, 0] },
      duration: motion.undoSpread,
      easing: motion.open,
      iterations: "infinite",
    });
  });
  cleanup(() => floatAnim.stop());

  const accentColor = () => {
    if (failed()) return c().red;
    if (review()) return c().warning;
    if (running()) return c().blue;
    if (task().status === "done") return c().green;
    return c().strong;
  };

  const accentFill = () => {
    if (failed()) return c().redFill;
    if (review()) return c().warningFill;
    if (running()) return c().blueFill;
    if (task().status === "done") return c().greenFill;
    return c().surface;
  };

  const runtimeId = () => {
    const id = taskExecutorRuntime(task(), host.agent);
    return id && runtimeHasMark(id) ? id : undefined;
  };

  const executorName = () => executorLabelOf(task(), host.agent);

  const nonRunningAction = () => {
    const cur = task();
    if (isWaiting(cur) && cur.waitingOn?.[0]) {
      return uiText("taskWaitingForNumber", {
        number: cur.waitingOn[0].number,
      });
    }
    if (cur.status === "in_review") {
      const deps = dependentsOf(cur, [...props.allTasks]).length;
      return deps > 0
        ? `${statusName(cur.status)} · ${uiText("taskLetGo", { count: deps })}`
        : statusName(cur.status);
    }
    if (cur.subtasks?.total) {
      return `${statusName(cur.status)} · ${cur.subtasks.done}/${cur.subtasks.total}`;
    }
    return statusName(cur.status);
  };

  const figureSrc = () =>
    `data:image/svg+xml,${encodeURIComponent(
      standingAgentSvg(
        c(),
        accentColor(),
        accentFill(),
        Boolean(executorOf(task())),
        running(),
        review(),
        failed(),
      ),
    )}`;

  const cx = () => Math.round(props.station.cx);
  const cy = () => Math.round(props.station.cy);

  return (
    <View
      testID={`dispatch-station-${task().id}`}
      role="button"
      accessibilityLabel={uiText("dispatchStationLabel", {
        number: task().number,
        title: task().title,
        status: statusName(task().status),
        executor: executorName(),
      })}
      accessibilityState={{ selected: props.selected }}
      onPress={() => {
        if (props.selected) props.onOpen(task().id);
        else props.onSelect(task().id);
      }}
      focusVisibleStyle={focusRing(c())}
      style={{
        position: "absolute",
        left: cx() - Math.round(podHudWidth / 2),
        top: cy() - agentFigureHeight - space[24],
        width: podHudWidth,
        alignItems: "center",
        opacity: props.dimmed ? opacity.disabled : 1,
        cursor: "pointer",
        ...(reduceMotion()
          ? {}
          : {
              transitionProperty: "opacity",
              transitionDuration: motion.hover,
              transitionTimingFunction: curve(motion.open),
            }),
      }}
    >
      {/* Crisp Horizontal Billboard HUD Pill (never tilted by perspective!) */}
      <View
        hoverStyle={{
          borderColor: c().ink,
          boxShadow: shadow().float,
        }}
        style={{
          width: podHudWidth,
          minHeight: podHudHeight,
          paddingHorizontal: space[8],
          paddingVertical: space[4],
          borderRadius: radius.md,
          borderWidth: props.selected ? border.thick : border.hair,
          borderColor: props.selected ? c().ink : accentColor(),
          backgroundColor: props.selected ? c().selected : c().canvas,
          backgroundImage: sheen,
          boxShadow: props.selected ? shadow().float : shadow().card,
          gap: space[2],
          ...(reduceMotion()
            ? {}
            : {
                transitionProperty:
                  "background-color, border-color, box-shadow",
                transitionDuration: motion.hover,
                transitionTimingFunction: curve(motion.open),
              }),
        }}
      >
        {/* Top row: RuntimeMark + #number + Executor + Quick Open */}
        <View style={{ ...row, gap: space[4], minWidth: 0 }}>
          <If when={runtimeId()}>
            {(rt) => (
              <RuntimeMark
                runtime={rt()}
                size={icon.sm}
                testID={`station-runtime-${task().id}-${rt()}`}
              />
            )}
          </If>
          <Label variant="caption" tone="muted" mono style={{ flexShrink: 0 }}>
            {`#${task().number}`}
          </Label>
          <Label
            variant="caption"
            tone="mutedInk"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {executorName()}
          </Label>
          <View
            testID={`station-open-${task().id}`}
            role="button"
            accessibilityLabel={uiText("taskCardOpenTask", {
              number: task().number,
            })}
            onPress={() => props.onOpen(task().id)}
            hoverStyle={{ backgroundColor: c().selected }}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              width: space[16],
              height: space[16],
              borderRadius: radius.sm,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <Icon name="arrowRight" size={icon.sm} tone="muted" />
          </View>
        </View>

        {/* Action / Run status line strictly BEFORE title so `stateAbove(title)` matches `runLine` */}
        <If
          when={task().status === "in_progress"}
          else={
            <View style={{ ...row, gap: space[4], minWidth: 0 }}>
              <If
                when={waiting()}
                else={<TaskGlyph status={task().status} size={icon.sm} />}
              >
                <Icon name="lock" size={icon.sm} tone="muted" />
              </If>
              <Label
                variant="caption"
                tone={waiting() ? "muted" : tones[task().status]}
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {nonRunningAction()}
              </Label>
            </View>
          }
        >
          <TaskRunLine task={task()} variant="caption" />
        </If>

        {/* Horizontal Task Title */}
        <Label
          variant="small"
          weight={props.selected ? weight.strong : weight.medium}
          lines={1}
          style={{ minWidth: 0 }}
        >
          {task().title}
        </Label>
      </View>

      {/* Standing Mini-Mech / Agent Figure planted on the 3D Isometric Pad */}
      <View
        style={
          running() && !reduceMotion()
            ? { marginTop: -space[4], transform: floatAnim.transform }
            : { marginTop: -space[4] }
        }
      >
        <Image
          src={figureSrc()}
          fadeDuration={0}
          style={{ width: agentFigureWidth, height: agentFigureHeight }}
        />
      </View>
    </View>
  );
}

/**
 * Right-side Telemetry & Fiber-Routed Executor-to-Task Panel:
 * 1. Real Aggregated KPI Telemetry Grid & Token Mix Bar (omitted when no token data exists)
 * 2. Selected Workstation Inspector Card (or Needs-Attention Priority Banner)
 * 3. Fiber-Routed Executor Hubs -> Live Task Stream Cards (Bezier fiber links connecting executors to tasks)
 */
function DispatchTelemetryPanel(props: {
  layout: Layout;
  tasks: readonly BoardTaskView[];
  selectedTask: BoardTaskView | undefined;
  activeExecutor: string;
  totalRate: number | undefined;
  onSelectTask: (id: string) => void;
  onClearSelection: () => void;
  onOpenTask: (id: string) => void;
  onToggleExecutor: (agentId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const canUpdate = () => host.can("tasks.update");
  const canRemoveDep = () => host.can("tasks.removeDependency");

  const projectNames = computed(
    () =>
      new Map(
        host
          .projects()
          .filter((p) => p.kind === "project")
          .map((p) => [p.id, p.name]),
      ),
  );

  // Aggregate real board-wide token metrics (only from tasks with real `usage.tokens`, never faked!)
  const boardMetrics = computed(() => {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let total = 0;
    let cost = 0;
    let hasCost = false;
    let unpriced = 0;
    let repRead = 0;
    let repPrompt = 0;
    let runs = 0;
    let withData = 0;

    for (const t of props.tasks) {
      const u = t.usage;
      if (!u) continue;
      runs += u.runs;
      if (!u.tokens) continue;
      withData += 1;
      input += u.tokens.input;
      output += u.tokens.output;
      cacheRead += u.tokens.cacheRead;
      cacheWrite += u.tokens.cacheWrite;
      total += u.tokens.total;
      if (
        u.tokens.cost !== null &&
        u.tokens.cost !== undefined &&
        u.tokens.cost > 0
      ) {
        cost += u.tokens.cost;
        hasCost = true;
      }
      unpriced += u.tokens.unpriced ?? 0;
      repRead += u.tokens.cacheReportedRead ?? 0;
      repPrompt += u.tokens.cacheReportedPrompt ?? 0;
    }
    if (withData === 0) return undefined;
    const hit = hitRateValue(repRead, repPrompt);
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      total,
      cost: hasCost ? cost : undefined,
      unpriced,
      hit,
      runs,
    };
  });

  const attentionList = computed(() =>
    [...props.tasks]
      .filter(needsIntervention)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number),
  );

  // Stream tasks ordered: needs attention first, then actively running, then waiting/todo, then done
  const streamTasks = computed(() => {
    const rank = (t: BoardTaskView) => {
      if (needsIntervention(t)) return 0;
      if (isActivelyRunning(t)) return 1;
      if (t.status === "todo" || t.status === "in_progress") return 2;
      if (t.status === "backlog") return 3;
      return 4;
    };
    return [...props.tasks].sort(
      (a, b) => rank(a) - rank(b) || b.number - a.number,
    );
  });

  // Executor hubs on the left of the Fiber Routing Graph
  const executorHubs = computed(() => {
    const map = new Map<
      string,
      {
        id: string;
        filterId: string;
        name: string;
        runtime: string | undefined;
        namedAgent: boolean;
        running: number;
        total: number;
      }
    >();
    for (const t of streamTasks()) {
      const rawId = executorOf(t);
      const key = rawId || "__unassigned__";
      const agent = rawId ? host.agent(rawId) : undefined;
      const rt = taskExecutorRuntime(t, host.agent);
      const cur = map.get(key) ?? {
        id: key,
        filterId: rawId ?? "",
        name: executorLabelOf(t, host.agent),
        runtime: rt && runtimeHasMark(rt) ? rt : undefined,
        namedAgent: Boolean(agent && !agent.runtimeOnly),
        running: 0,
        total: 0,
      };
      cur.total += 1;
      if (isActivelyRunning(t)) cur.running += 1;
      map.set(key, cur);
    }
    return [...map.values()];
  });

  // Curved Bezier Fiber SVG connecting Executor Hubs (left) -> Task Stream Cards (right)
  const fiberSvg = computed(() => {
    const hubs = executorHubs();
    const cards = streamTasks();
    const hubPitch = hubRowHeight + streamRowGap;
    const cardPitch = streamRowHeight + streamRowGap;
    const svgHeight = Math.max(
      hubs.length * hubPitch,
      cards.length * cardPitch,
      hubRowHeight,
    );
    const hubY = new Map<string, number>();
    hubs.forEach((h, idx) => {
      hubY.set(h.id, idx * hubPitch + Math.round(hubRowHeight / 2));
    });

    const selId = props.selectedTask?.id ?? "";
    const paths = cards.map((t, idx) => {
      const key = executorOf(t) || "__unassigned__";
      const sy = hubY.get(key) ?? Math.round(hubRowHeight / 2);
      const ey = idx * cardPitch + Math.round(streamRowHeight / 2);
      const chosen = selId === t.id;
      const dim = Boolean(selId) && !chosen;
      const active = isActivelyRunning(t);
      const stroke =
        t.status === "blocked" || t.runStatus === "failed"
          ? c().red
          : t.status === "in_review"
            ? c().warning
            : active
              ? c().blue
              : c().strong;
      const mx = Math.round(fiberColumnWidth / 2);
      const d = `M0,${sy} C${mx},${sy} ${mx},${ey} ${fiberColumnWidth},${ey}`;
      const halo =
        (chosen || active) && !dim
          ? `<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="0.28" stroke-width="${chosen ? "5.5" : "4"}" stroke-linecap="round"/>`
          : "";
      const dot = !dim
        ? `<circle cx="${fiberColumnWidth - 2}" cy="${ey}" r="${chosen ? "2.4" : "1.8"}" fill="${stroke}" fill-opacity="${chosen ? "1" : "0.85"}"/>`
        : "";
      return `${halo}<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="${dim ? "0.16" : chosen ? "1" : "0.74"}" stroke-width="${chosen ? "2.2" : active ? "1.6" : "1.1"}" stroke-linecap="round"/>${dot}`;
    });

    return {
      height: svgHeight,
      src: `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${fiberColumnWidth}" height="${svgHeight}" viewBox="0 0 ${fiberColumnWidth} ${svgHeight}">${paths.join("")}</svg>`,
      )}`,
    };
  });

  const selectedLiveRate = useLiveRate(() => {
    const t = props.selectedTask;
    if (!t || !isActivelyRunning(t)) return undefined;
    return cardUsage(t)?.brief.liveSessionId;
  });

  const byId = computed(
    () => new Map(host.tasks().map((one) => [one.id, one])),
  );
  const openIds = computed(() => new Set(props.tasks.map((one) => one.id)));
  const navigateLinked = (id: string) => {
    if (openIds().has(id)) props.onSelectTask(id);
    else props.onOpenTask(id);
  };

  async function changeStatus(task: BoardTaskView, status: BoardTaskStatus) {
    if (task.status === status || task.subtasks?.total) return;
    await host.action(() =>
      host.optimistic(task.id, { status }, () =>
        host.call("tasks", "update", { taskId: task.id, status }),
      ),
    );
  }

  async function unblockNow(task: BoardTaskView) {
    const cancelled = (task.waitingOn ?? []).filter(
      (edge) => edge.state === "cancelled" && edge.via === null,
    );
    if (!cancelled.length) return;
    await host.action(async () => {
      for (const edge of cancelled) {
        await host.call("tasks", "removeDependency", {
          taskId: task.id,
          dependsOn: edge.taskId,
        });
      }
    });
  }

  return (
    <Compact>
      <View
        testID="dispatch-inspector"
        style={{
          width: props.layout === "desktop" ? rightPanelWidth : "100%",
          flexShrink: 0,
          borderLeftWidth: props.layout === "desktop" ? border.hair : 0,
          borderTopWidth: props.layout === "desktop" ? 0 : border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          minHeight: 0,
        }}
      >
        <SmoothScroll style={grow}>
          <View style={{ padding: space[12], gap: space[12] }}>
            {/* 1. Real KPI Telemetry Grid & Token Mix Bar (strictly omitted when no token data) */}
            <If when={boardMetrics()}>
              {(m) => {
                const cacheSum = () => m().cacheRead + m().cacheWrite;
                const denom = () =>
                  Math.max(1, m().input + m().output + cacheSum());
                return (
                  <View
                    testID="dispatch-kpi-panel"
                    style={{
                      padding: space[12],
                      borderRadius: radius.lg,
                      borderWidth: border.hair,
                      borderColor: c().border,
                      backgroundColor: c().canvas,
                      backgroundImage: sheen,
                      boxShadow: shadow().card,
                      gap: space[8],
                    }}
                  >
                    <View style={{ gap: space[8] }}>
                      <View style={{ ...row, gap: space[8] }}>
                        <View
                          style={{
                            flex: 1,
                            padding: space[8],
                            borderRadius: radius.md,
                            backgroundColor: c().surface,
                            gap: space[2],
                          }}
                        >
                          <Label variant="caption" tone="muted" lines={1}>
                            {uiText("dispatchMetricTokens")}
                          </Label>
                          <Label
                            variant="subtitle"
                            weight={weight.strong}
                            mono
                            lines={1}
                          >
                            {tokens(m().total)}
                          </Label>
                        </View>
                        <If when={props.totalRate}>
                          {(rate) => (
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricRate")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                tone="green"
                                mono
                                lines={1}
                              >
                                {uiText("usageRate", {
                                  rate: rate().toFixed(1),
                                })}
                              </Label>
                            </View>
                          )}
                        </If>
                      </View>
                      <If when={m().cost !== undefined || m().hit !== null}>
                        <View style={{ ...row, gap: space[8] }}>
                          <If when={m().cost !== undefined}>
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricCost")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                tone="warning"
                                mono
                                lines={1}
                              >
                                {formatCost(
                                  m().cost!,
                                  m().unpriced,
                                  formatLocale(),
                                )}
                              </Label>
                            </View>
                          </If>
                          <If when={m().hit !== null}>
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricCache")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                mono
                                lines={1}
                              >
                                {formatHitRateValue(m().hit!)}
                              </Label>
                            </View>
                          </If>
                        </View>
                      </If>
                    </View>

                    {/* Proportional 4-series Token Distribution Bar */}
                    <View
                      style={{
                        ...row,
                        height: tokenBarHeight,
                        borderRadius: radius.pill,
                        overflow: "hidden",
                        backgroundColor: c().selected,
                        gap: space[1],
                      }}
                    >
                      <If when={m().input > 0}>
                        <View
                          style={{
                            flex: m().input / denom(),
                            height: "100%",
                            backgroundColor: c().chartInput,
                          }}
                        />
                      </If>
                      <If when={m().output > 0}>
                        <View
                          style={{
                            flex: m().output / denom(),
                            height: "100%",
                            backgroundColor: c().chartOutput,
                          }}
                        />
                      </If>
                      <If when={m().cacheWrite > 0}>
                        <View
                          style={{
                            flex: m().cacheWrite / denom(),
                            height: "100%",
                            backgroundColor: c().chartCacheWrite,
                          }}
                        />
                      </If>
                      <If when={m().cacheRead > 0}>
                        <View
                          style={{
                            flex: m().cacheRead / denom(),
                            height: "100%",
                            backgroundColor: c().chartCacheRead,
                          }}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </If>

            {/* 2. Selected Workstation Inspector Card */}
            <If when={props.selectedTask}>
              {(sel) => {
                const usage = () => cardUsage(sel());
                const tok = () => usage()?.brief.tokens;
                const parentTask = () =>
                  sel().parentId ? byId().get(sel().parentId!) : undefined;
                const children = () => subtasksOf(host.tasks(), sel());
                const dependents = () => dependentsOf(sel(), host.tasks());
                const cancelledPrereq = () =>
                  sel().status === "blocked"
                    ? sel().waitingOn?.find(
                        (edge) =>
                          edge.state === "cancelled" && edge.via === null,
                      )
                    : undefined;
                const rt = () => {
                  const id = taskExecutorRuntime(sel(), host.agent);
                  return id && runtimeHasMark(id) ? id : undefined;
                };
                const projectName = () =>
                  projectNames().get(sel().projectId ?? "") ??
                  uiText("dispatchUnassignedSector");

                return (
                  <View
                    testID="dispatch-selected-card"
                    style={{
                      padding: space[12],
                      borderRadius: radius.lg,
                      borderWidth: border.hair,
                      borderColor: c().strong,
                      backgroundColor: c().canvas,
                      backgroundImage: sheen,
                      boxShadow: shadow().float,
                      gap: space[8],
                    }}
                  >
                    <View
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        gap: space[8],
                      }}
                    >
                      <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                        <Label variant="small" weight={weight.strong} mono>
                          {`#${sel().number}`}
                        </Label>
                        <TaskStatus task={sel()} />
                      </View>
                      <Button
                        label={uiText("dispatchClearSelection")}
                        tooltip={uiText("dispatchClearSelection")}
                        icon="close"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        onPress={props.onClearSelection}
                      />
                    </View>

                    <Label variant="body" weight={weight.strong}>
                      {sel().title}
                    </Label>

                    <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
                      <View style={{ ...row, gap: space[4] }}>
                        <Icon name="folder" size={icon.sm} tone="muted" />
                        <Label variant="caption" tone="mutedInk">
                          {projectName()}
                        </Label>
                      </View>
                      <View style={{ ...row, gap: space[4] }}>
                        <If
                          when={rt()}
                          else={
                            <Icon name="robot" size={icon.sm} tone="muted" />
                          }
                        >
                          {(runtime) => (
                            <RuntimeMark runtime={runtime()} size={icon.sm} />
                          )}
                        </If>
                        <Label variant="caption" tone="ink">
                          {executorLabelOf(sel(), host.agent)}
                        </Label>
                      </View>
                      <If when={tok()}>
                        {(totals) => (
                          <Label variant="caption" tone="muted" mono>
                            {uiText("usageTok", {
                              count: tokens(totals().total),
                            })}
                          </Label>
                        )}
                      </If>
                      <If when={selectedLiveRate()}>
                        {(rate) => (
                          <Label variant="caption" tone="green" mono>
                            {uiText("usageRate", { rate: rate().toFixed(1) })}
                          </Label>
                        )}
                      </If>
                    </View>

                    <If when={children().length > 0}>
                      <View style={{ ...row, gap: space[8] }}>
                        <SubtaskSegments
                          subtasks={children()}
                          width={space[12]}
                          gap={space[2]}
                        />
                        <Label variant="caption" tone="muted">
                          {`${sel().subtasks?.done ?? 0}/${sel().subtasks?.total ?? children().length}`}
                        </Label>
                      </View>
                    </If>

                    <If when={canRemoveDep() ? cancelledPrereq() : undefined}>
                      {(prereq) => (
                        <View
                          style={{
                            padding: space[8],
                            borderRadius: radius.md,
                            backgroundColor: c().redFill,
                            gap: space[8],
                          }}
                        >
                          <Label variant="caption" tone="red">
                            {uiText("taskBlockedReason", {
                              title: prereq().title,
                            })}
                          </Label>
                          <Button
                            label={uiText("stopWaitingStartNow")}
                            tone="plain"
                            size={control.sm}
                            onPress={() => void unblockNow(sel())}
                          />
                        </View>
                      )}
                    </If>

                    <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                      <Button
                        label={uiText("dispatchOpenTaskChat")}
                        icon="arrowRight"
                        tone="plain"
                        size={control.md}
                        onPress={() => props.onOpenTask(sel().id)}
                      />
                      <If when={canUpdate() && !sel().subtasks?.total}>
                        <ActionMenu
                          label={uiText("status")}
                          value={statusName(sel().status)}
                        >
                          <Each of={visibleStatuses}>
                            {(st) => (
                              <ActionItem
                                label={statusName(st())}
                                checked={sel().status === st()}
                                onSelect={() => void changeStatus(sel(), st())}
                              />
                            )}
                          </Each>
                        </ActionMenu>
                      </If>
                    </View>

                    <If
                      when={
                        Boolean(parentTask()) ||
                        (sel().dependsOn?.length ?? 0) > 0 ||
                        dependents().length > 0 ||
                        children().length > 0
                      }
                    >
                      <View
                        style={{
                          ...row,
                          gap: space[4],
                          flexWrap: "wrap",
                          paddingTop: space[4],
                          borderTopWidth: border.hair,
                          borderColor: c().border,
                        }}
                      >
                        <If when={parentTask()}>
                          {(p) => (
                            <Button
                              label={uiText("dispatchParentLink", {
                                number: p().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(p().id)}
                            />
                          )}
                        </If>
                        <Each
                          of={sel().dependsOn ?? []}
                          key={(edge) => edge.taskId}
                        >
                          {(edge) => (
                            <Button
                              label={uiText("dispatchPrerequisiteLink", {
                                number: edge().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(edge().taskId)}
                            />
                          )}
                        </Each>
                        <Each
                          of={dependents().slice(0, 3)}
                          key={(dep) => dep.id}
                        >
                          {(dep) => (
                            <Button
                              label={uiText("dispatchDependentLink", {
                                number: dep().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(dep().id)}
                            />
                          )}
                        </Each>
                        <Each
                          of={children().slice(0, 3)}
                          key={(child) => child.id}
                        >
                          {(child) => (
                            <Button
                              label={uiText("dispatchSubtaskLink", {
                                number: child().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(child().id)}
                            />
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                );
              }}
            </If>

            {/* 3. Needs-Your-Attention Compact Alert Strip (when items await user review/unblock) */}
            <If when={attentionList().length > 0 && !props.selectedTask}>
              <View
                testID="dispatch-attention-list"
                style={{
                  padding: space[12],
                  borderRadius: radius.lg,
                  borderWidth: border.hair,
                  borderColor: c().warningLine,
                  backgroundColor: c().warningFill,
                  gap: space[8],
                }}
              >
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Caption text={uiText("dispatchAttentionTitle")} />
                  <Label variant="caption" tone="warning" mono>
                    {String(attentionList().length)}
                  </Label>
                </View>
                <Each of={attentionList().slice(0, 3)} key={(item) => item.id}>
                  {(item) => (
                    <View
                      style={{
                        ...row,
                        gap: space[8],
                        justifyContent: "space-between",
                      }}
                    >
                      <View
                        role="button"
                        accessibilityLabel={`#${item().number} ${item().title}`}
                        onPress={() => props.onSelectTask(item().id)}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          flex: 1,
                          minWidth: 0,
                          gap: space[8],
                          cursor: "pointer",
                        }}
                      >
                        <TaskGlyph status={item().status} size={icon.sm} />
                        <Label
                          variant="small"
                          weight={weight.medium}
                          lines={1}
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {`#${item().number} ${item().title}`}
                        </Label>
                      </View>
                      <Button
                        label={uiText("taskCardOpenTask", {
                          number: item().number,
                        })}
                        tooltip={uiText("dispatchOpenTaskChat")}
                        icon="arrowRight"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        onPress={() => props.onOpenTask(item().id)}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* 4. Fiber-Routed Executor Hubs -> Task Stream Graph */}
            <View testID="dispatch-fiber-stream" style={{ gap: space[8] }}>
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Caption text={uiText("dispatchExecutorsTitle")} />
                <Caption text={uiText("dispatchTaskStreamTitle")} />
              </View>

              <View style={{ ...row, alignItems: "flex-start" }}>
                {/* Left Sub-column: Executor / Runtime Hub Nodes */}
                <View
                  testID="dispatch-executors-list"
                  style={{
                    width: hubColumnWidth,
                    flexShrink: 0,
                    gap: streamRowGap,
                  }}
                >
                  <Each of={executorHubs()} key={(hub) => hub.id}>
                    {(hub) => {
                      const activeFilter = () =>
                        Boolean(hub().filterId) &&
                        props.activeExecutor === hub().filterId;
                      return (
                        <View
                          role="button"
                          accessibilityLabel={uiText(
                            "dispatchFilterByExecutor",
                            { name: hub().name },
                          )}
                          accessibilityState={{ selected: activeFilter() }}
                          onPress={() => {
                            if (hub().filterId) {
                              props.onToggleExecutor(hub().filterId);
                            }
                          }}
                          hoverStyle={{ backgroundColor: c().selectedSoft }}
                          focusVisibleStyle={focusRing(c(), "inset")}
                          style={{
                            ...row,
                            height: hubRowHeight,
                            paddingHorizontal: space[8],
                            gap: space[8],
                            borderRadius: radius.md,
                            borderWidth: border.hair,
                            borderColor: activeFilter() ? c().ink : c().border,
                            backgroundColor: activeFilter()
                              ? c().selected
                              : c().canvas,
                            cursor: hub().filterId ? "pointer" : "default",
                          }}
                        >
                          <If
                            when={hub().namedAgent}
                            else={
                              <If
                                when={hub().runtime}
                                else={
                                  <Icon
                                    name="robot"
                                    size={icon.md}
                                    tone="muted"
                                  />
                                }
                              >
                                {(rt) => (
                                  <RuntimeMark
                                    runtime={rt()}
                                    size={avatar.sm}
                                  />
                                )}
                              </If>
                            }
                          >
                            <AgentFace id={hub().id} size={avatar.sm} />
                          </If>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Label
                              variant="small"
                              weight={weight.medium}
                              lines={1}
                            >
                              {hub().name}
                            </Label>
                            <Label variant="caption" tone="muted" mono>
                              {hub().running > 0
                                ? `${hub().running}/${hub().total}`
                                : String(hub().total)}
                            </Label>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                {/* Center Sub-column: Curved Bezier Fiber Routing Conduits */}
                <View
                  style={{
                    width: fiberColumnWidth,
                    height: fiberSvg().height,
                    flexShrink: 0,
                  }}
                >
                  <Image
                    src={fiberSvg().src}
                    fadeDuration={0}
                    style={{
                      width: fiberColumnWidth,
                      height: fiberSvg().height,
                      pointerEvents: "none",
                    }}
                  />
                </View>

                {/* Right Sub-column: Compact Industrial Task Stream Cards */}
                <View style={{ flex: 1, minWidth: 0, gap: streamRowGap }}>
                  <Each of={streamTasks()} key={(item) => item.id}>
                    {(item) => {
                      const chosen = () => props.selectedTask?.id === item().id;
                      const active = () => isActivelyRunning(item());
                      const fail = () =>
                        item().status === "blocked" ||
                        (item().status === "in_progress" &&
                          item().runStatus === "failed");
                      const tok = () => cardUsage(item())?.brief.tokens?.total;
                      const model = () => cardUsage(item())?.brief.model;
                      const pName = () =>
                        projectNames().get(item().projectId ?? "");
                      return (
                        <View
                          hoverStyle={{
                            borderColor: c().strong,
                            backgroundColor: c().selectedSoft,
                          }}
                          style={{
                            ...row,
                            height: streamRowHeight,
                            paddingHorizontal: space[8],
                            gap: space[8],
                            borderRadius: radius.md,
                            borderWidth: chosen() ? border.thick : border.hair,
                            borderColor: chosen()
                              ? c().ink
                              : fail()
                                ? c().red
                                : item().status === "in_review"
                                  ? c().warning
                                  : active()
                                    ? c().blue
                                    : c().border,
                            backgroundColor: chosen()
                              ? c().selected
                              : c().canvas,
                            backgroundImage:
                              chosen() || active() ? sheen : undefined,
                            ...hoverFade(),
                          }}
                        >
                          <View
                            role="button"
                            accessibilityLabel={`#${item().number} ${item().title}`}
                            onPress={() => {
                              if (chosen()) props.onOpenTask(item().id);
                              else props.onSelectTask(item().id);
                            }}
                            focusVisibleStyle={focusRing(c(), "inset")}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              justifyContent: "center",
                              gap: space[2],
                              cursor: "pointer",
                            }}
                          >
                            <View
                              style={{
                                ...row,
                                justifyContent: "space-between",
                                gap: space[4],
                              }}
                            >
                              <Label
                                variant="small"
                                weight={weight.medium}
                                lines={1}
                                style={{ flex: 1, minWidth: 0 }}
                              >
                                {item().title}
                              </Label>
                              <If when={tok()}>
                                {(val) => (
                                  <Label
                                    variant="caption"
                                    tone="mutedInk"
                                    mono
                                    style={{ flexShrink: 0 }}
                                  >
                                    {tokens(val())}
                                  </Label>
                                )}
                              </If>
                            </View>
                            <View
                              style={{
                                ...row,
                                justifyContent: "space-between",
                                gap: space[4],
                              }}
                            >
                              <Label
                                variant="caption"
                                tone="muted"
                                lines={1}
                                style={{ flex: 1, minWidth: 0 }}
                              >
                                {[`#${item().number}`, pName(), model()]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </Label>
                              <Label
                                variant="caption"
                                tone={displayStateTone(item())}
                                style={{ flexShrink: 0 }}
                              >
                                {displayStateLabel(item())}
                              </Label>
                            </View>
                          </View>
                          <Button
                            label={uiText("taskCardOpenTask", {
                              number: item().number,
                            })}
                            tooltip={uiText("dispatchOpenTaskChat")}
                            icon="arrowRight"
                            iconOnly
                            tone="ghost"
                            size={control.sm}
                            onPress={() => props.onOpenTask(item().id)}
                          />
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </View>
          </View>
        </SmoothScroll>
      </View>
    </Compact>
  );
}

/**
 * Global Multi-Project 2.5D Isometric Honeycomb & Industrial Factory Overview.
 * Excludes completed tasks for clean live focus and high performance, and drives
 * pan/zoom/inertia directly on the GPU compositor layer via `createMotion` + `PanResponder`.
 */
export function TaskWorkspaceOverview(props: {
  layout: Layout;
  items: BoardTaskView[];
  selected?: string;
  activeExecutor: string;
  onToggleExecutor: (agentId: string) => void;
  onOpen: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const facet = signal<QuickFacet>("all");
  const focusedId = signal("");
  const focusedSector = signal("");
  const viewport = signal({ width: 0, height: 0 });
  const zoomDisplay = signal(100);
  const cameraMoved = signal(false);
  const dragging = signal(false);

  const cameraMotion = createMotion({
    initial: { translateX: 0, translateY: 0, scale: 1 },
  });
  const nexusPulse = createMotion({
    initial: { scale: 1, opacity: opacity.disabled },
  });
  cleanup(() => {
    cameraMotion.stop();
    nexusPulse.stop();
  });

  let camX = 0;
  let camY = 0;
  let camScale = 1;
  let dragStartX = 0;
  let dragStartY = 0;

  // Exclude completed & cancelled tasks so the live deck stays fast and focused on active work.
  const openItems = computed(() => props.items.filter(isOpenOverviewTask));

  const effectiveFocusId = () => {
    const candidate = focusedId() || props.selected || "";
    return openItems().some((one) => one.id === candidate) ? candidate : "";
  };

  const selectedTask = computed(() =>
    openItems().find((one) => one.id === effectiveFocusId()),
  );

  const visibleItems = computed(() =>
    openItems().filter((task) => matchesFacet(task, facet())),
  );

  const structureShape = computed(() => {
    const pKeys = host
      .projects()
      .filter((p) => p.kind === "project")
      .map((p) => `${p.id}:${p.name}:${p.machineId ?? ""}`)
      .join(",");
    const tKeys = visibleItems()
      .map(
        (t) =>
          `${t.id}:${t.number}:${projectsOf(t).join("+")}:${t.parentId ?? ""}:${(t.dependsOn ?? []).map((e) => e.taskId).join(".")}`,
      )
      .join("|");
    return `${pKeys}##${tKeys}`;
  });

  const scene = computed(() => {
    structureShape();
    return buildIsoScene(visibleItems(), host.projects(), (id) =>
      id ? host.names.machine?.(id) : undefined,
    );
  });

  const liveById = computed(
    () => new Map(visibleItems().map((one) => [one.id, one])),
  );

  const chain = computed(() =>
    connectedChain(effectiveFocusId(), visibleItems()),
  );

  const totalRate = useTotalLiveRate(() => openItems());

  const counts = computed(() => ({
    all: openItems().length,
    active: openItems().filter(isActivelyRunning).length,
    attention: openItems().filter(needsIntervention).length,
    waiting: openItems().filter(
      (t) =>
        isWaiting(t) ||
        (t.status === "in_progress" && t.runStatus === "queued"),
    ).length,
  }));

  effect(() => {
    if (counts().active <= 0 || reduceMotion()) {
      nexusPulse.stop();
      nexusPulse.reset();
      return;
    }
    void nexusPulse.play({
      keyframes: {
        scale: [0.92, 1.18, 0.92],
        opacity: [0.2, 0.5, 0.2],
      },
      duration: NEXUS_PULSE_MS,
      easing: "easeInOut",
      iterations: "infinite",
    });
  });

  const recentEvents = computed(() =>
    [...openItems()]
      .sort(
        (a, b) =>
          (b.lastActivityAt ?? b.runStartedAt ?? b.updatedAt) -
          (a.lastActivityAt ?? a.runStartedAt ?? a.updatedAt),
      )
      .slice(0, 4),
  );

  const overflowsViewport = computed(() => {
    const { width, height } = viewport();
    if (width <= 0 || height <= 0) return false;
    return scene().width > width || scene().height > height;
  });

  const fitScale = computed(() => {
    const { width, height } = viewport();
    const sw = scene().width;
    const sh = scene().height;
    if (width <= 0 || height <= 0 || sw <= 0 || sh <= 0) return 1;
    return Math.min(1, width / sw, height / sh);
  });

  effect(() => {
    cameraMotion.scale.set(camScale * fitScale());
  });

  function clampCamera(x: number, y: number, s: number) {
    const visual = s * fitScale();
    const maxX = Math.max(240, Math.round(scene().width * visual * 0.65));
    const maxY = Math.max(240, Math.round(scene().height * visual * 0.65));
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  }

  function syncCameraFlags() {
    const pct = Math.round(camScale * 100);
    if (zoomDisplay() !== pct) zoomDisplay.set(pct);
    const moved =
      Math.abs(camX) > 1 ||
      Math.abs(camY) > 1 ||
      Math.abs(camScale - 1) > 0.005;
    if (cameraMoved() !== moved) cameraMoved.set(moved);
  }

  function applyCamera(
    targetX: number,
    targetY: number,
    targetScale: number,
    animate: boolean,
  ) {
    const ns = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, targetScale));
    const clamped = clampCamera(targetX, targetY, ns);
    const base = fitScale();
    const prevX = camX;
    const prevY = camY;
    const prevScale = camScale * base;
    camX = clamped.x;
    camY = clamped.y;
    camScale = ns;
    const nextScale = camScale * base;
    syncCameraFlags();

    if (animate && !reduceMotion()) {
      void cameraMotion.play({
        keyframes: {
          translateX: [prevX, camX],
          translateY: [prevY, camY],
          scale: [prevScale, nextScale],
        },
        duration: CAMERA_GLIDE_MS,
        easing: motion.open,
      });
    } else {
      cameraMotion.stop();
      cameraMotion.translateX.set(camX);
      cameraMotion.translateY.set(camY);
      cameraMotion.scale.set(nextScale);
    }
  }

  function stepZoom(delta: number) {
    const next = Math.round((camScale + delta) * 100) / 100;
    applyCamera(camX, camY, next, true);
  }

  function resetCamera() {
    focusedSector.set("");
    applyCamera(0, 0, 1, true);
  }

  function locateSector(sector: IsoSector) {
    if (focusedSector() === sector.id) {
      focusedSector.set("");
      applyCamera(0, 0, camScale, true);
      return;
    }
    focusedSector.set(sector.id);
    const pt = projectIso(
      sector.u + sector.uSpan / 2,
      sector.v + sector.vSpan / 2,
      scene().originX,
      scene().originY,
    );
    const visual = camScale * fitScale();
    const { width: vw, height: vh } = viewport();
    const centerShiftX = overflowsViewport()
      ? vw / 2 - pt.x * visual
      : (scene().width / 2 - pt.x) * visual;
    const centerShiftY = overflowsViewport()
      ? vh / 2 - pt.y * visual
      : (scene().height / 2 - pt.y) * visual;
    applyCamera(centerShiftX, centerShiftY, camScale, true);
  }

  function selectStation(id: string) {
    focusedId.set(focusedId() === id ? "" : id);
  }

  const panResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_, gesture) =>
      Math.hypot(gesture.dx, gesture.dy) > PAN_DRAG_THRESHOLD,
    onPanResponderGrant: () => {
      cameraMotion.stop();
      dragStartX = camX;
      dragStartY = camY;
      dragging.set(true);
    },
    onPanResponderMove: (_, gesture) => {
      const clamped = clampCamera(
        dragStartX + gesture.dx,
        dragStartY + gesture.dy,
        camScale,
      );
      camX = clamped.x;
      camY = clamped.y;
      cameraMotion.translateX.set(camX);
      cameraMotion.translateY.set(camY);
      syncCameraFlags();
    },
    onPanResponderRelease: (_, gesture) => {
      dragging.set(false);
      const speed = Math.hypot(gesture.vx, gesture.vy);
      if (!reduceMotion() && speed > INERTIA_MIN_SPEED) {
        applyCamera(
          camX + gesture.vx * INERTIA_FACTOR,
          camY + gesture.vy * INERTIA_FACTOR,
          camScale,
          true,
        );
      }
    },
    onPanResponderTerminate: () => {
      dragging.set(false);
    },
  });

  // Memoized independently of camera pan/zoom so dragging & zooming never re-encode the SVG!
  const deckSvgSrc = computed(
    () =>
      `data:image/svg+xml,${encodeURIComponent(
        renderIsoDeckSvg(
          c(),
          scene(),
          visibleItems(),
          effectiveFocusId(),
          chain(),
          focusedSector(),
        ),
      )}`,
  );

  const facetOptions = (): {
    id: QuickFacet;
    label: string;
    count: number;
    tone: "ink" | "blue" | "warning" | "muted";
  }[] => [
    {
      id: "active",
      label: uiText("dispatchFilterActive"),
      count: counts().active,
      tone: counts().active > 0 ? "blue" : "muted",
    },
    {
      id: "attention",
      label: uiText("dispatchFilterAttention"),
      count: counts().attention,
      tone: counts().attention > 0 ? "warning" : "muted",
    },
    {
      id: "waiting",
      label: uiText("dispatchFilterWaiting"),
      count: counts().waiting,
      tone: "muted",
    },
    {
      id: "all",
      label: uiText("dispatchFilterAll"),
      count: counts().all,
      tone: "ink",
    },
  ];

  const coreScreen = () =>
    projectIso(scene().coreU, scene().coreV, scene().originX, scene().originY);

  return (
    <View
      testID="task-dispatch-overview"
      style={{
        ...grow,
        backgroundColor: c().canvas,
      }}
    >
      {/* Top Industrial Status Counters & Sector Camera Bar */}
      <View
        testID="dispatch-telemetry-bar"
        style={{
          ...row,
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          flexShrink: 0,
        }}
      >
        {/* Prominent Numeric Status Counters (clickable as instant facet filters) */}
        <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
          <Each of={facetOptions()} key={(opt) => opt.id}>
            {(opt) => {
              const active = () => facet() === opt().id;
              return (
                <View
                  testID={`dispatch-facet-${opt().id}`}
                  role="button"
                  accessibilityLabel={`${opt().label} ${opt().count}`}
                  accessibilityState={{ selected: active() }}
                  onPress={() =>
                    facet.set(active() && opt().id !== "all" ? "all" : opt().id)
                  }
                  hoverStyle={{ backgroundColor: c().selectedSoft }}
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    height: control.md,
                    paddingHorizontal: space[8],
                    gap: space[4],
                    borderRadius: radius.md,
                    borderWidth: border.hair,
                    borderColor: active() ? c().ink : "transparent",
                    backgroundColor: active() ? c().selected : "transparent",
                    backgroundImage: active() ? sheen : undefined,
                    cursor: "pointer",
                    ...hoverFade(),
                  }}
                >
                  <Label
                    variant="subtitle"
                    weight={weight.strong}
                    tone={opt().tone}
                    mono
                  >
                    {String(opt().count)}
                  </Label>
                  <Label
                    variant="small"
                    weight={active() ? weight.strong : weight.regular}
                    tone={active() ? "ink" : "mutedInk"}
                  >
                    {opt().label}
                  </Label>
                </View>
              );
            }}
          </Each>
        </View>

        {/* Sector Quick-Jump & Zoom / Reset Camera Controls */}
        <View style={{ ...row, gap: space[4], flexWrap: "wrap" }}>
          <If when={scene().sectors.length > 1}>
            <Each of={scene().sectors} key={(sec) => sec.id}>
              {(sec) => {
                const chosen = () => focusedSector() === sec().id;
                return (
                  <View
                    testID={`dispatch-locate-${sec().id}`}
                    role="button"
                    accessibilityLabel={uiText("dispatchLocateSector", {
                      name: sec().name,
                    })}
                    accessibilityState={{ selected: chosen() }}
                    onPress={() => locateSector(sec())}
                    hoverStyle={{ backgroundColor: c().selectedSoft }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      height: control.sm,
                      paddingHorizontal: space[8],
                      gap: space[4],
                      borderRadius: radius.md,
                      borderWidth: border.hair,
                      borderColor: chosen() ? c().ink : c().border,
                      backgroundColor: chosen() ? c().selected : c().canvas,
                      backgroundImage: chosen() ? sheen : undefined,
                      cursor: "pointer",
                      ...hoverFade(),
                    }}
                  >
                    <StatusDot
                      color={
                        sec().attentionCount > 0
                          ? c().warning
                          : sec().activeCount > 0
                            ? c().blue
                            : c().faint
                      }
                      running={sec().activeCount > 0}
                    />
                    <Label
                      variant="caption"
                      tone={chosen() ? "ink" : "mutedInk"}
                      weight={chosen() ? weight.strong : weight.regular}
                    >
                      {sec().name}
                    </Label>
                    <Label variant="caption" tone="muted" mono>
                      {String(sec().tasks.length)}
                    </Label>
                  </View>
                );
              }}
            </Each>
          </If>

          <View
            style={{
              ...row,
              gap: space[2],
              paddingHorizontal: space[4],
              height: control.sm,
              borderRadius: radius.md,
              borderWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().canvas,
              backgroundImage: sheen,
            }}
          >
            <Button
              label={uiText("dispatchZoomOut")}
              tooltip={uiText("dispatchZoomOut")}
              icon="back"
              iconOnly
              tone="ghost"
              size={control.sm}
              disabled={zoomDisplay() <= Math.round(ZOOM_MIN * 100)}
              onPress={() => stepZoom(-ZOOM_STEP)}
            />
            <Label variant="caption" tone="mutedInk" mono>
              {`${zoomDisplay()}%`}
            </Label>
            <Button
              label={uiText("dispatchZoomIn")}
              tooltip={uiText("dispatchZoomIn")}
              icon="plus"
              iconOnly
              tone="ghost"
              size={control.sm}
              disabled={zoomDisplay() >= Math.round(ZOOM_MAX * 100)}
              onPress={() => stepZoom(ZOOM_STEP)}
            />
          </View>
          <If when={cameraMoved() || Boolean(focusedSector())}>
            <Button
              label={uiText("dispatchResetView")}
              tone="plain"
              size={control.sm}
              onPress={resetCamera}
            />
          </If>
        </View>
      </View>

      {/* Main Widescreen Split: Left ~65% GPU-Composited 2.5D Isometric Deck + Right ~35% Telemetry & Fiber Graph */}
      <View
        style={{
          ...grow,
          flexDirection: props.layout === "desktop" ? "row" : "column",
          alignItems: "stretch",
        }}
      >
        {/* Left GPU-Composited 2.5D Isometric Factory Viewport */}
        <View
          style={
            props.layout === "desktop"
              ? { ...grow, backgroundColor: c().canvas }
              : {
                  height: tabletFloorHeight,
                  flexShrink: 0,
                  backgroundColor: c().canvas,
                }
          }
        >
          <If
            when={openItems().length > 0}
            else={
              <View
                testID="dispatch-empty-active"
                style={{
                  ...grow,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: space[24],
                }}
              >
                <Label variant="small" tone="muted">
                  {uiText("dispatchNoActiveTasks")}
                </Label>
              </View>
            }
          >
            <View
              {...panResponder.panHandlers}
              onLayout={({ bounds }) => {
                const { width, height } = bounds.size;
                const prev = viewport();
                if (
                  Math.abs(prev.width - width) > 1 ||
                  Math.abs(prev.height - height) > 1
                ) {
                  viewport.set({ width, height });
                }
              }}
              onWheel={(event) => {
                if (event.modifiers.control || event.modifiers.platform) {
                  const factor = Math.exp(-event.delta.y * 0.0025);
                  applyCamera(camX, camY, camScale * factor, false);
                } else {
                  applyCamera(
                    camX - event.delta.x,
                    camY - event.delta.y,
                    camScale,
                    false,
                  );
                }
              }}
              style={{
                ...grow,
                overflow: "hidden",
                alignItems: overflowsViewport() ? "flex-start" : "center",
                justifyContent: overflowsViewport() ? "flex-start" : "center",
                cursor: dragging() ? "grabbing" : "grab",
              }}
            >
              <View
                testID="dispatch-floor-canvas"
                style={{
                  position: "relative",
                  width: scene().width,
                  height: scene().height,
                  transformOrigin: overflowsViewport() ? "top left" : "center",
                  transform: cameraMotion.transform,
                }}
              >
                {/* 2.5D Isometric Slab, Honeycomb Matrix, Sector Bays, 3D Pads & Conduits */}
                <Image
                  src={deckSvgSrc()}
                  fadeDuration={0}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: scene().width,
                    height: scene().height,
                    pointerEvents: "none",
                  }}
                />

                {/* GPU-Composited Ambient Reactor Core Pulse Ring */}
                <If when={counts().active > 0 && !reduceMotion()}>
                  <View
                    style={{
                      position: "absolute",
                      left:
                        Math.round(coreScreen().x) -
                        Math.round(nexusPulseSize / 2),
                      top:
                        Math.round(coreScreen().y) -
                        Math.round(nexusPulseSize / 2),
                      width: nexusPulseSize,
                      height: nexusPulseSize,
                      borderRadius: radius.pill,
                      borderWidth: border.hair,
                      borderColor: c().blue,
                      pointerEvents: "none",
                      ...nexusPulse.style,
                    }}
                  />
                </If>

                {/* Central Honeycomb Reactor HUD Label */}
                <View
                  testID="dispatch-nexus-node"
                  style={{
                    position: "absolute",
                    left:
                      Math.round(coreScreen().x) -
                      Math.round(nexusBadgeWidth / 2),
                    top:
                      Math.round(coreScreen().y) - nexusBadgeHeight - space[24],
                    width: nexusBadgeWidth,
                    minHeight: nexusBadgeHeight,
                    paddingHorizontal: space[8],
                    paddingVertical: space[4],
                    borderRadius: radius.md,
                    borderWidth: border.hair,
                    borderColor: counts().active > 0 ? c().blue : c().strong,
                    backgroundColor: c().canvas,
                    backgroundImage: sheen,
                    boxShadow: shadow().float,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: space[2],
                    pointerEvents: "none",
                  }}
                >
                  <View style={{ ...row, gap: space[4] }}>
                    <StatusDot
                      color={counts().active > 0 ? c().blue : c().faint}
                      running={counts().active > 0}
                    />
                    <Label
                      variant="caption"
                      weight={weight.strong}
                      tone="ink"
                      lines={1}
                    >
                      {uiText("dispatchNexus")}
                    </Label>
                  </View>
                  <Label variant="caption" tone="muted" lines={1}>
                    {`${uiText("dispatchSectorsCount", { count: scene().sectors.length })} · ${uiText("dispatchStationsCount", { count: visibleItems().length })}`}
                  </Label>
                </View>

                {/* Horizontal Sector Nameplates cleanly above the top border of each Sector Bay */}
                <Each of={scene().sectors} key={(sec) => sec.id}>
                  {(sec) => {
                    const topLeft = () =>
                      projectIso(
                        sec().u + space[8],
                        sec().v,
                        scene().originX,
                        scene().originY,
                      );
                    return (
                      <View
                        testID={`dispatch-sector-${sec().id}`}
                        role="button"
                        accessibilityLabel={uiText("dispatchLocateSector", {
                          name: sec().name,
                        })}
                        onPress={() => locateSector(sec())}
                        hoverStyle={{
                          borderColor: c().ink,
                          backgroundColor: c().selected,
                        }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          position: "absolute",
                          left: Math.round(topLeft().x),
                          top:
                            Math.round(topLeft().y) -
                            sectorBadgeHeight -
                            space[4],
                          minWidth: sectorBadgeWidth,
                          height: sectorBadgeHeight,
                          ...row,
                          justifyContent: "space-between",
                          paddingHorizontal: space[8],
                          gap: space[8],
                          borderRadius: radius.sm,
                          borderWidth: border.hair,
                          borderColor:
                            sec().attentionCount > 0
                              ? c().warning
                              : sec().activeCount > 0
                                ? c().blue
                                : c().strong,
                          backgroundColor: c().surface,
                          backgroundImage: sheen,
                          boxShadow: shadow().control,
                          cursor: "pointer",
                          ...hoverFade(),
                        }}
                      >
                        <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                          <StatusDot
                            color={
                              sec().attentionCount > 0
                                ? c().warning
                                : sec().activeCount > 0
                                  ? c().blue
                                  : c().faint
                            }
                            running={sec().activeCount > 0}
                          />
                          <Label
                            variant="caption"
                            weight={weight.strong}
                            lines={1}
                          >
                            {sec().name}
                          </Label>
                          <If when={sec().machineName}>
                            {(mName) => (
                              <Label
                                variant="caption"
                                tone="muted"
                                mono
                                lines={1}
                              >
                                {mName()}
                              </Label>
                            )}
                          </If>
                        </View>
                        <Label variant="caption" tone="muted" mono>
                          {sec().activeCount > 0
                            ? `${sec().activeCount}/${sec().tasks.length}`
                            : String(sec().tasks.length)}
                        </Label>
                      </View>
                    );
                  }}
                </Each>

                {/* Standing Agents + Horizontal HUD Callout Pills per Workstation */}
                <Each of={scene().stations} key={(st) => st.task.id}>
                  {(st) => {
                    const live = () =>
                      liveById().get(st().task.id) ?? st().task;
                    const isSelected = () => effectiveFocusId() === live().id;
                    const isDimmed = () =>
                      chain().size > 0 && !chain().has(live().id);
                    return (
                      <IsoWorkstationOverlay
                        station={{ ...st(), task: live() }}
                        allTasks={openItems()}
                        selected={isSelected()}
                        dimmed={isDimmed()}
                        onSelect={selectStation}
                        onOpen={props.onOpen}
                      />
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          {/* Bottom Monospace Telemetry Event Log */}
          <If when={recentEvents().length > 0}>
            <View
              testID="dispatch-events-bar"
              style={{
                ...row,
                height: eventStripHeight,
                paddingHorizontal: space[16],
                gap: space[12],
                borderTopWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().surface,
                flexShrink: 0,
                overflow: "hidden",
              }}
            >
              <Caption text={uiText("dispatchRecentEvents")} />
              <Scroll
                horizontal
                scrollbar={false}
                style={{ flex: 1, minWidth: 0 }}
                contentStyle={{ ...row, gap: space[12] }}
              >
                <Each of={recentEvents()} key={(ev) => ev.id}>
                  {(ev) => {
                    const stamp = () =>
                      clock(
                        ev().lastActivityAt ??
                          ev().runStartedAt ??
                          ev().updatedAt,
                      );
                    return (
                      <View
                        role="button"
                        accessibilityLabel={`#${ev().number} ${ev().title}`}
                        onPress={() => selectStation(ev().id)}
                        hoverStyle={{ backgroundColor: c().selectedSoft }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          height: control.sm,
                          paddingHorizontal: space[8],
                          gap: space[4],
                          borderRadius: radius.sm,
                          backgroundColor:
                            effectiveFocusId() === ev().id
                              ? c().selected
                              : "transparent",
                          cursor: "pointer",
                        }}
                      >
                        <Label variant="caption" tone="faint" mono>
                          {stamp()}
                        </Label>
                        <TaskGlyph status={ev().status} size={icon.sm} />
                        <Label variant="caption" tone="mutedInk" mono>
                          {`#${ev().number}`}
                        </Label>
                        <Label variant="caption" tone="muted" lines={1}>
                          {`${executorLabelOf(ev(), host.agent)} · ${displayStateLabel(ev())}`}
                        </Label>
                      </View>
                    );
                  }}
                </Each>
              </Scroll>
            </View>
          </If>
        </View>

        {/* Right ~35% Telemetry KPIs + Selected Inspector + Fiber-Routed Stream */}
        <DispatchTelemetryPanel
          layout={props.layout}
          tasks={openItems()}
          selectedTask={selectedTask()}
          activeExecutor={props.activeExecutor}
          totalRate={totalRate()}
          onSelectTask={(id) => focusedId.set(id)}
          onClearSelection={() => focusedId.set("")}
          onOpenTask={props.onOpen}
          onToggleExecutor={props.onToggleExecutor}
        />
      </View>
    </View>
  );
}

/**
 * Compact horizontal project-sector telemetry bar for narrow phone viewports (`< 600`),
 * preserving live running/attention indicators and 1-tap project filtering above the task list.
 */
export function PhoneSectorStrip(props: {
  projects: ProjectView[];
  tasks: BoardTaskView[];
  selectedProject: string;
  onSelectProject: (id: string) => void;
}) {
  const c = colors();
  const stats = (projectId: string) => {
    const inSec = props.tasks.filter((t) => projectsOf(t).includes(projectId));
    const running = inSec.filter(isActivelyRunning).length;
    const attention = inSec.filter(needsIntervention).length;
    return { total: inSec.length, running, attention };
  };
  return (
    <View
      testID="phone-sector-strip"
      style={{
        borderBottomWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        paddingVertical: space[8],
        flexShrink: 0,
      }}
    >
      <Scroll
        horizontal
        scrollbar={false}
        contentStyle={{
          ...row,
          paddingHorizontal: space[12],
          gap: space[8],
        }}
      >
        <Each of={props.projects} key={(p) => p.id}>
          {(proj) => {
            const st = () => stats(proj().id);
            const chosen = () => props.selectedProject === proj().id;
            return (
              <View
                role="button"
                accessibilityLabel={uiText("dispatchLocateSector", {
                  name: proj().name,
                })}
                accessibilityState={{ selected: chosen() }}
                onPress={() => props.onSelectProject(proj().id)}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  ...row,
                  height: control.md,
                  paddingHorizontal: space[8],
                  gap: space[4],
                  borderRadius: radius.pill,
                  borderWidth: border.hair,
                  borderColor: chosen() ? c().ink : c().border,
                  backgroundColor: chosen() ? c().selected : c().canvas,
                  cursor: "pointer",
                }}
              >
                <StatusDot
                  color={
                    st().attention > 0
                      ? c().warning
                      : st().running > 0
                        ? c().blue
                        : c().faint
                  }
                  running={st().running > 0}
                />
                <Label
                  variant="caption"
                  weight={chosen() ? weight.strong : weight.medium}
                  tone={chosen() ? "ink" : "mutedInk"}
                >
                  {proj().name}
                </Label>
                <Label variant="caption" tone="muted" mono>
                  {String(st().total)}
                </Label>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
