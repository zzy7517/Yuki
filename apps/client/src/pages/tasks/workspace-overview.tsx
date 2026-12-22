import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import type {
  BoardTaskStatus,
  BoardTaskView,
  ProjectView,
  TranscriptSection,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  PanResponder,
  reduceMotion,
  Scroll,
  signal,
  View,
} from "nsh";
import activeStation from "../../../assets/workstations/active.webp";
import faultStation from "../../../assets/workstations/fault.webp";
import idleStation from "../../../assets/workstations/idle.webp";
import reviewStation from "../../../assets/workstations/review.webp";
import vacantStation from "../../../assets/workstations/vacant.webp";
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
  Selectable,
  SmoothScroll,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { curve, hoverFade, motion } from "../../components/motion";
import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import { StatusDot } from "../../components/status-dot";
import { media } from "../../components/theme";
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
import { clock, followSession, useHost } from "../../services/host";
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
const podHudHeight = 64;
const agentFigureWidth = 144;
const agentFigureHeight = 92;
const stationRise = 128;
const sectorBadgeWidth = 168;
const sectorBadgeHeight = 24;
const fiberColumnWidth = 52;
const hubColumnWidth = 116;
const hubRowHeight = 48;
const streamRowHeight = 56;
const streamRowGap = 8;
const tokenBarHeight = 8;
const eventStripHeight = 32;
const tabletFloorHeight = 440;

// Leave a clear channel between adjacent nameplates, even down the oblique axis.
const DECK_UX = 0.88;
const DECK_UY = -0.08;
const DECK_VX = 0.1;
const DECK_VY = 0.72;
const SLAB_DEPTH = 12;
const PAD_U = 120;
const PAD_V = 56;
const STEP_U = 208;
const STEP_V = 236;
const SECTOR_PAD_U = 44;
const SECTOR_TOP_V = 204;
const SECTOR_BOT_V = 28;
const SECTOR_GAP_V = 48;
const WING_GAP_U = 24;

const ZOOM_MIN = 0.56;
const ZOOM_MAX = 1.72;
const ZOOM_STEP = 0.12;
const PAN_DRAG_THRESHOLD = 4;
// PanResponder reports points per second. Bound a fast flick to a quarter viewport.
const INERTIA_MIN_SPEED = 150;
const INERTIA_SECONDS = 0.16;
const CAMERA_GLIDE_MS = 280;

interface IsoSector {
  id: string;
  name: string;
  machineName: string | undefined;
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
  originX: number;
  originY: number;
  width: number;
  height: number;
}

function isOpenOverviewTask(task: BoardTaskView): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

function isActivelyRunning(task: BoardTaskView): boolean {
  return task.status === "in_progress" && isExecutingRunStatus(task.runStatus);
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
  // Traverse each direction independently. Walking back down from an ancestor
  // would also select parallel work that does not depend on the focus.
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const ids = new Set(tasks.map((t) => t.id));
  for (const task of tasks) {
    const upstream = (task.dependsOn ?? []).map((edge) => edge.taskId);
    if (task.parentId) upstream.push(task.parentId);
    parents.set(
      task.id,
      upstream.filter((id) => ids.has(id)),
    );
    for (const id of upstream) {
      const list = children.get(id) ?? [];
      list.push(task.id);
      children.set(id, list);
    }
  }
  const chain = new Set<string>();
  for (const edges of [parents, children]) {
    const reachable = new Set([focusId]);
    for (const id of reachable) {
      chain.add(id);
      for (const next of edges.get(id) ?? []) reachable.add(next);
    }
  }
  return chain;
}

function displayStateLabel(task: BoardTaskView): string {
  if (isWaiting(task)) return uiText("waitingForPrerequisites");
  if (task.status === "in_progress") {
    if (task.runStatus === "failed") return uiText("failed");
    if (task.runStatus === "interrupted") return uiText("taskRunStopped");
    if (task.runStatus === "queued")
      return uiText(
        task.queueReason === "machine_offline"
          ? "machineOffline"
          : "taskRunQueued",
      );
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
    if (!isActivelyRunning(task)) return "muted";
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
    // Order by topological level first, then task number, laid out into two columns
    const ordered = [...raw].sort(
      (a, b) =>
        (levels.get(a.id) ?? 0) - (levels.get(b.id) ?? 0) ||
        a.number - b.number,
    );
    const cols = ordered.length <= 1 ? 1 : 2;
    const rows = Math.max(1, Math.ceil(ordered.length / cols));
    const uSpan = SECTOR_PAD_U * 2 + (cols - 1) * STEP_U + PAD_U;
    const vSpan = SECTOR_TOP_V + SECTOR_BOT_V + (rows - 1) * STEP_V + PAD_V;
    return { key, ordered, cols, uSpan, vSpan };
  });

  // Pack the taller projects first. Only structural changes move a station.
  const leftDrafts: typeof sectorDrafts = [];
  const rightDrafts: typeof sectorDrafts = [];
  let leftV = 0;
  let rightV = 0;
  for (const draft of sectorDrafts.sort((a, b) => b.vSpan - a.vSpan)) {
    if (leftV <= rightV) {
      leftDrafts.push(draft);
      leftV += draft.vSpan + SECTOR_GAP_V;
    } else {
      rightDrafts.push(draft);
      rightV += draft.vSpan + SECTOR_GAP_V;
    }
  }
  const slabInset = 16;
  const leftWingU = Math.max(0, ...leftDrafts.map((d) => d.uSpan));
  const rightWingU = Math.max(0, ...rightDrafts.map((d) => d.uSpan));
  const rightStartU = slabInset + leftWingU + (rightWingU ? WING_GAP_U : 0);
  const slabU = rightStartU + rightWingU + slabInset;
  const slabV =
    2 * slabInset + Math.max(0, Math.max(leftV, rightV) - SECTOR_GAP_V);

  // Compute screen bounding box for oblique slab corners:
  // (0,0), (slabU, 0), (0, slabV), (slabU, slabV)
  const topRise = Math.abs(slabU * DECK_UY);
  const maxX = slabU * DECK_UX + slabV * DECK_VX;
  const maxY = slabV * DECK_VY;

  const originX = 16;
  const originY = Math.ceil(topRise) + 20;
  const width = Math.ceil(maxX + originX * 2);
  const height = Math.ceil(maxY + originY + SLAB_DEPTH + 16);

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
    originX,
    originY,
    width,
    height,
  };
}

type DeckColors = ReturnType<ReturnType<typeof colors>>;

const devices = {
  active: activeStation,
  fault: faultStation,
  review: reviewStation,
  idle: idleStation,
  vacant: vacantStation,
};

// The tool tip and front rail are anchored in the 144 × 92 station render.
const toolCenterX = 92;
const toolCenterY = 52;
const railCenterX = 76;
const railCenterY = 80;

function WorkLight(props: { id: string }) {
  const c = colors();
  const sweep = createMotion();
  const beam = createMotion();
  const glow = computed(
    () =>
      `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48">
      <defs>
        <radialGradient id="arc">
          <stop stop-color="${media.foreground}"/>
          <stop offset=".14" stop-color="${c().blue}"/>
          <stop offset=".4" stop-color="${c().blue}" stop-opacity=".42"/>
          <stop offset="1" stop-color="${c().blue}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <circle cx="24" cy="24" r="24" fill="url(#arc)"/>
      <path d="M4 24L23 23L24 15L25 23L44 24L25 25L24 33L23 25Z" fill="${media.foreground}" opacity=".85"/>
    </svg>`,
      )}`,
  );
  void sweep.play({
    keyframes: {
      translateX: [-28, 28, -28],
      translateY: [2, -2, 2],
      opacity: [0.6, 1, 0.6],
    },
    duration: motion.workLight,
    easing: "easeInOut",
    iterations: "infinite",
    frameRate: 30,
  });
  void beam.play({
    keyframes: {
      scale: [0.5, 1, 0.72, 0.86, 0.5],
      opacity: [0.42, 1, 0.55, 0.88, 0.42],
    },
    duration: motion.workLight,
    easing: "easeInOut",
    iterations: "infinite",
    frameRate: 30,
  });
  cleanup(() => {
    sweep.stop();
    beam.stop();
  });
  return (
    <>
      <View
        style={{
          position: "absolute",
          left: toolCenterX - space[24],
          top: toolCenterY - space[24],
          pointerEvents: "none",
          ...beam.style,
        }}
      >
        <Image
          src={glow()}
          fadeDuration={0}
          style={{ width: space[48], height: space[48] }}
        />
      </View>
      <View
        testID={`dispatch-light-${props.id}`}
        style={{
          position: "absolute",
          left: railCenterX - space[12],
          top: railCenterY - space[4],
          width: space[24],
          height: space[8],
          pointerEvents: "none",
          ...sweep.style,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Image
          src={glow()}
          fadeDuration={0}
          style={{ position: "absolute", width: space[24], height: space[24] }}
        />
        <View
          style={{
            width: space[16],
            height: space[4],
            borderRadius: radius.pill,
            backgroundColor: media.foreground,
          }}
        />
      </View>
    </>
  );
}

function renderIsoDeckSvg(
  c: DeckColors,
  scene: IsoScene,
  tasks: readonly BoardTaskView[],
  focusId: string,
  chain: ReadonlySet<string>,
  focusedSector: string,
): string {
  const { slabU, slabV, originX, originY, width, height } = scene;
  const point = (u: number, v: number) => projectIso(u, v, originX, originY);
  const outline = (u: number, v: number, w: number, h: number) =>
    [point(u, v), point(u + w, v), point(u + w, v + h), point(u, v + h)]
      .map((pt) => fmtPt(pt))
      .join(" ");
  const slab = outline(0, 0, slabU, slabV);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <linearGradient id="metal" x1="0" y1="0" x2=".7" y2="1">
        <stop stop-color="${c.selected}"/><stop offset=".6" stop-color="${c.surface}"/><stop offset="1" stop-color="${c.canvas}"/>
      </linearGradient>
      <radialGradient id="spill">
        <stop stop-color="${c.blue}" stop-opacity=".36"/>
        <stop offset="1" stop-color="${c.blue}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="shadow">
        <stop stop-color="${media.backdrop}" stop-opacity=".75"/>
        <stop offset="1" stop-color="${media.backdrop}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <polygon points="${slab}" transform="translate(0 ${SLAB_DEPTH})" fill="${c.surface}" stroke="${c.strong}"/>
    <polygon points="${slab}" transform="translate(0 5)" fill="${c.canvas}" stroke="${c.strong}"/>
    <polygon points="${slab}" fill="url(#metal)" stroke="${c.strong}"/>`,
  ];
  for (const sec of scene.sectors) {
    const chosen = focusedSector === sec.id;
    const area = outline(sec.u, sec.v, sec.uSpan, sec.vSpan);
    parts.push(
      `<polygon points="${area}" fill="${c.selected}" fill-opacity=".36" stroke="${chosen ? c.blue : c.faint}" stroke-opacity="${chosen ? 1 : 0.42}" stroke-width="${chosen ? 2 : 1}"/>`,
    );
  }
  const grid = [];
  for (let u = 24; u < slabU; u += 24)
    grid.push(`M${fmtPt(point(u, 0))}L${fmtPt(point(u, slabV))}`);
  for (let v = 24; v < slabV; v += 24)
    grid.push(`M${fmtPt(point(0, v))}L${fmtPt(point(slabU, v))}`);
  parts.push(
    `<path d="${grid.join("")}" stroke="${c.faint}" stroke-opacity=".17" stroke-width=".8"/>`,
  );

  for (const station of scene.stations) {
    const working = isActivelyRunning(station.task) && executorOf(station.task);
    const tone = working ? c.blue : c.faint;
    parts.push(`<g transform="translate(${station.cx} ${station.cy}) rotate(-5)">
      <ellipse cy="16" rx="78" ry="24" fill="url(#shadow)"/>
      ${working ? '<ellipse cy="8" rx="84" ry="42" fill="url(#spill)"/>' : ""}
      <path d="M-66 -9v-12h12 M54 -21h12v12 M-66 14v12h12 M54 26h12V14" fill="none" stroke="${tone}" stroke-opacity=".65" stroke-width="1.5"/>
    </g>`);
  }

  // Enter the destination at the side of its base. Route vertical links
  // through the aisle so that labels cannot hide their direction.
  for (const task of tasks) {
    const to = scene.stationById.get(task.id);
    if (!to) continue;
    const link = (source: string, color: string, parent: boolean) => {
      const from = scene.stationById.get(source);
      if (!from || from === to) return;
      const highlighted = chain.has(source) && chain.has(task.id);
      const dim = focusId && !highlighted;
      const sign = from.u <= to.u ? 1 : -1;
      const endX = to.cx - sign * 60;
      const lane =
        parent && from.v !== to.v && task.dependsOn?.length ? -14 : 0;
      const endY = to.cy + sign * 5 + lane * DECK_VY;
      const via =
        from.v === to.v
          ? ""
          : `L${fmtPt(point(to.u + PAD_U / 2 - (sign * STEP_U) / 2, from.v + PAD_V / 2))} L${fmtPt(point(to.u + PAD_U / 2 - (sign * STEP_U) / 2, to.v + PAD_V / 2 + lane))}`;
      const d = `M${fmtPt({ x: from.cx, y: from.cy })} ${via} L${fmtPt({ x: endX, y: endY })}`;
      parts.push(`<g opacity="${dim ? 0.14 : highlighted ? 1 : 0.8}">
        <path d="${d}" fill="none" stroke="${c.canvas}" stroke-width="6" stroke-linejoin="round"/>
        <path d="${d}" fill="none" stroke="${color}" stroke-width="${highlighted ? 3 : 2}" ${parent ? 'stroke-dasharray="5 4"' : ""} stroke-linejoin="round"/>
        <path d="M${endX - sign * 12} ${endY - 4}l${sign * 7} 4l${-sign * 7} 5" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></g>`);
    };
    for (const edge of task.dependsOn ?? [])
      link(
        edge.taskId,
        edge.state === "cancelled"
          ? c.red
          : edge.state === "resolved"
            ? c.green
            : c.warning,
        false,
      );
    if (
      task.parentId &&
      !task.dependsOn?.some((edge) => edge.taskId === task.parentId)
    )
      link(task.parentId, c.blue, true);
  }
  return parts.join("") + "</svg>";
}

function useTotalLiveRate(tasks: () => readonly BoardTaskView[]) {
  const host = useHost();
  const sessionIds = computed(() => {
    const set = new Set<string>();
    for (const task of tasks()) {
      const sid =
        task.usage?.liveSessionId ?? task.usageWithSubtasks?.liveSessionId;
      if (sid && isActivelyRunning(task)) set.add(sid);
    }
    return [...set];
  });
  const totalRate = () => {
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
  return { sessionIds, totalRate };
}

/**
 * A horizontal task nameplate above a pre-rendered workcell.
 * Preserves crisp horizontal non-tilted text AND exact `TaskRunLine` -> `title` DOM ordering.
 */
function IsoWorkstationOverlay(props: {
  station: IsoStation;
  animate: boolean;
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
  const waiting = () => matchesFacet(task(), "waiting");

  const runtimeId = () => {
    const id = taskExecutorRuntime(task(), host.agentDisplay);
    return id && runtimeHasMark(id) ? id : undefined;
  };

  const executorName = () => executorLabelOf(task(), host.agentDisplay);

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

  const pose = computed((): keyof typeof devices => {
    if (!executorOf(task())) return "vacant";
    if (running()) return "active";
    if (failed()) return "fault";
    if (review()) return "review";
    return "idle";
  });

  const cx = () => Math.round(props.station.cx);
  const cy = () => Math.round(props.station.cy);

  return (
    <View
      testID={`dispatch-station-${task().id}`}
      role="button"
      accessibilityLabel={uiText("dispatchStationLabel", {
        number: task().number,
        title: task().title,
        status: displayStateLabel(task()),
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
        top: cy() - stationRise,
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
      {/* Keep the three lines level and stationary above the device. */}
      <View
        hoverStyle={{
          borderColor: c().ink,
          boxShadow: shadow().float,
        }}
        style={{
          width: podHudWidth,
          height: podHudHeight,
          justifyContent: "center",
          paddingHorizontal: space[8],
          paddingVertical: space[4],
          borderRadius: radius.sm,
          borderWidth: border.hair,
          borderColor: props.selected
            ? c().ink
            : running()
              ? c().blue
              : c().strong,
          backgroundColor: props.selected ? c().selected : c().surface,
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

      <View style={{ marginTop: space[4] }}>
        <Image
          testID={`dispatch-device-${pose()}-${task().id}`}
          accessibilityElementsHidden
          src={devices[pose()]}
          fadeDuration={0}
          style={{ width: agentFigureWidth, height: agentFigureHeight }}
        />
        <If when={pose() === "active" && props.animate}>
          <WorkLight id={task().id} />
        </If>
      </View>
    </View>
  );
}

interface FiberRoute {
  task: BoardTaskView;
  executor: string;
  sy: number;
  ey: number;
  dim: boolean;
}

type SignalKind = "start" | "tool" | "result";

// Sample the same cubic as the static path once. Only the small light moves.
function FiberLight(props: { route: FiberRoute; kind: SignalKind }) {
  const c = colors();
  const light = createMotion();
  const { sy, ey } = props.route;
  const frames = Array.from({ length: 17 }, (_, i) => {
    const time = (1 - Math.cos((Math.PI * i) / 16)) / 2;
    const t = props.kind === "start" ? 1 - time : time;
    return {
      translateX: fiberColumnWidth * (1.5 * t * (1 - t) + t * t * t),
      translateY: sy + (ey - sy) * t * t * (3 - 2 * t),
      scale: Math.min(1, (i + 1) / 3, (17 - i) / 3),
    };
  });
  void light.play({
    keyframes: frames,
    duration: motion.dispatchSignal,
    easing: "linear",
  });
  cleanup(() => light.stop());
  return (
    <View
      testID={`dispatch-${props.kind}-${props.route.task.id}`}
      style={{
        position: "absolute",
        left: -space[8],
        top: -space[8],
        width: space[16],
        height: space[16],
        pointerEvents: "none",
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: props.kind === "result" ? c().greenFill : c().blueFill,
        ...light.style,
      }}
    >
      <View
        style={{
          width: space[8],
          height: space[8],
          borderRadius: radius.pill,
          borderWidth: border.thick,
          borderColor: props.kind === "result" ? c().green : c().blue,
          backgroundColor: c().ink,
        }}
      />
    </View>
  );
}

function FiberEvents(props: { route: FiberRoute; animate: boolean }) {
  const host = useHost();
  const flashes = signal<{ kind: SignalKind }[]>([]);
  let previous:
    | {
        executor: string;
        running: boolean;
        session: string | null | undefined;
        seq: number | undefined;
        sy: number;
        ey: number;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    flashes.set([]);
  };
  cleanup(() => clearTimeout(timer));
  effect(() => {
    const { task, executor, sy, ey, dim } = props.route;
    if (!props.animate || dim || !executor) {
      previous = undefined;
      clear();
      return;
    }
    const running = isActivelyRunning(task);
    // Only the executor's own live session. A parent's aggregate can name a child.
    const session = running ? task.usage?.liveSessionId : undefined;
    const messages = session
      ? host.section<TranscriptSection>(`sessions.${session}`, "transcript")
          ?.messages
      : undefined;
    const seq = messages ? (messages.at(-1)?.seq ?? 0) : undefined;
    const before = previous;
    previous = { executor, running, session, seq, sy, ey };
    if (!before) return;
    if (
      before.executor !== executor ||
      before.sy !== sy ||
      before.ey !== ey ||
      before.running !== running
    )
      clear();
    let kind: SignalKind | undefined;
    if (running && (!before.running || before.executor !== executor))
      kind = "start";
    else if (
      before.executor === executor &&
      before.running &&
      task.runStatus === "completed"
    )
      kind = "result";
    else if (
      session &&
      session === before.session &&
      before.seq !== undefined &&
      seq !== undefined &&
      seq > before.seq
    ) {
      for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
        const entry = messages?.[i];
        if (!entry || entry.seq <= before.seq) break;
        const msg = entry.message;
        if (
          msg.role === "toolResult" ||
          (msg.role === "assistant" &&
            msg.content.some((block) => block.type === "toolCall"))
        ) {
          kind = "tool";
          break;
        }
      }
    }
    if (kind) {
      clearTimeout(timer);
      flashes.set([{ kind }]);
      timer = setTimeout(clear, motion.dispatchSignal);
    }
  });
  return (
    <Each of={flashes()}>
      {(flash) => <FiberLight route={props.route} kind={flash().kind} />}
    </Each>
  );
}

/**
 * Right-side Telemetry & Fiber-Routed Executor-to-Task Panel:
 * 1. Real Aggregated KPI Telemetry Grid & Token Mix Bar (omitted when no token data exists)
 * 2. Selected Workstation Inspector Card (or Needs-Attention Priority Banner)
 * 3. Fiber-Routed Executor Hubs -> Live Task Stream Cards (Bezier fiber links connecting executors to tasks)
 */
function DispatchTelemetryPanel(props: {
  animate: boolean;
  chain: ReadonlySet<string>;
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
      new Map([
        ...host.deletedProjects().map((p) => [p.id, p.name] as const),
        ...host
          .projects()
          .filter((p) => p.kind === "project")
          .map((p) => [p.id, p.name] as const),
      ]),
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

  // Keep both ends of a route still when a run changes state.
  const streamTasks = computed(() =>
    [...props.tasks].sort((a, b) => a.number - b.number),
  );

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
      const rt = taskExecutorRuntime(t, host.agentDisplay);
      const cur = map.get(key) ?? {
        id: key,
        filterId: rawId ?? "",
        name: executorLabelOf(t, host.agentDisplay),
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
  const fibers = computed(() => {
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

    const routes = cards.flatMap((task, idx) => {
      const executor = executorOf(task);
      if (!executor) return [];
      const sy = hubY.get(executor);
      if (sy === undefined) return [];
      return [
        {
          task,
          executor,
          sy,
          ey: idx * cardPitch + streamRowHeight / 2,
          dim: props.chain.size > 0 && !props.chain.has(task.id),
        },
      ];
    });
    return { routes, height: svgHeight };
  });

  const fiberSvg = computed(() => {
    const { routes, height: svgHeight } = fibers();
    const paths = routes.map(({ task: t, sy, ey, dim }) => {
      const chosen = props.chain.has(t.id);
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
          flex: props.layout === "desktop" ? undefined : 1,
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
                  const id = taskExecutorRuntime(sel(), host.agentDisplay);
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
                        <Selectable>
                          <Label variant="small" weight={weight.strong} mono>
                            {`#${sel().number}`}
                          </Label>
                        </Selectable>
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

                    <Selectable>
                      <Label variant="body" weight={weight.strong}>
                        {sel().title}
                      </Label>
                    </Selectable>

                    <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
                      <View style={{ ...row, gap: space[4] }}>
                        <Icon name="folder" size={icon.sm} tone="muted" />
                        <Selectable>
                          <Label variant="caption" tone="mutedInk">
                            {projectName()}
                          </Label>
                        </Selectable>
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
                        <Selectable>
                          <Label variant="caption" tone="ink">
                            {executorLabelOf(sel(), host.agentDisplay)}
                          </Label>
                        </Selectable>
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
                          <Selectable>
                            <Label variant="caption" tone="red">
                              {uiText("taskBlockedReason", {
                                title: prereq().title,
                              })}
                            </Label>
                          </Selectable>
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
                  <Each of={fibers().routes} key={(route) => route.task.id}>
                    {(route) => (
                      <FiberEvents route={route()} animate={props.animate} />
                    )}
                  </Each>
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

/** Global overview. Only an open task with an executing run powers a station. */
export function TaskWorkspaceOverview(props: {
  layout: Layout;
  items: BoardTaskView[];
  selected?: string;
  hidden?: boolean;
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
  cleanup(() => cameraMotion.stop());
  const visible = computed(
    () =>
      !props.hidden &&
      !props.selected &&
      lifecycle() !== "background" &&
      host.state().status === "open",
  );

  const animate = computed(() => visible() && !reduceMotion());

  let camX = 0;
  let camY = 0;
  let camScale = 1;
  let dragStartX = 0;
  let dragStartY = 0;

  // Exclude completed & cancelled tasks so the live deck stays fast and focused on active work.
  const openItems = computed(() => props.items.filter(isOpenOverviewTask));

  const visibleItems = computed(() =>
    openItems().filter((task) => matchesFacet(task, facet())),
  );

  const effectiveFocusId = computed(() => {
    const candidate = focusedId() || props.selected || "";
    return visibleItems().some((one) => one.id === candidate) ? candidate : "";
  });

  const selectedTask = computed(() =>
    visibleItems().find((one) => one.id === effectiveFocusId()),
  );

  const scene = computed(() =>
    buildIsoScene(visibleItems(), host.projects(), (id) =>
      id ? host.names.machine?.(id) : undefined,
    ),
  );

  const chain = computed(() =>
    connectedChain(effectiveFocusId(), visibleItems()),
  );

  const { sessionIds, totalRate } = useTotalLiveRate(visibleItems);

  const counts = computed(() => ({
    all: openItems().length,
    active: openItems().filter(isActivelyRunning).length,
    attention: openItems().filter(needsIntervention).length,
    waiting: openItems().filter((t) => matchesFacet(t, "waiting")).length,
  }));

  const recentEvents = computed(() =>
    [...visibleItems()]
      .sort(
        (a, b) =>
          (b.lastActivityAt ?? b.runStartedAt ?? b.updatedAt) -
          (a.lastActivityAt ?? a.runStartedAt ?? a.updatedAt),
      )
      .slice(0, 4),
  );

  const fitScale = computed(() => {
    const { width, height } = viewport();
    const sw = scene().width;
    const sh = scene().height;
    if (width <= 0 || height <= 0 || sw <= 0 || sh <= 0) return 1;
    return Math.min(1, width / sw, height / sh);
  });

  // The fitted overview of a large board may be tiny. Always allow zooming to actual size.
  const maxZoom = () => Math.max(ZOOM_MAX, 1 / fitScale());
  effect(() => {
    cameraMotion.scale.set(camScale * fitScale());
  });

  function clampCamera(x: number, y: number, s: number) {
    const visual = s * fitScale();
    const clampAxis = (offset: number, size: number, extent: number) => {
      const inset = (extent - size * fitScale()) / 2;
      const keep = Math.min(extent / 4, (size * visual) / 2);
      return Math.max(
        keep - inset - size * visual,
        Math.min(extent - inset - keep, offset),
      );
    };
    return {
      x: clampAxis(x, scene().width, viewport().width),
      y: clampAxis(y, scene().height, viewport().height),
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
    const ns = Math.max(ZOOM_MIN, Math.min(maxZoom(), targetScale));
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

  function zoomAroundCenter(scale: number, smooth: boolean) {
    const next = Math.max(ZOOM_MIN, Math.min(maxZoom(), scale));
    const factor = next / camScale;
    const cx = (scene().width * fitScale()) / 2;
    const cy = (scene().height * fitScale()) / 2;
    applyCamera(
      cx + (camX - cx) * factor,
      cy + (camY - cy) * factor,
      next,
      smooth,
    );
  }

  function stepZoom(delta: number) {
    const next = Math.round((camScale + delta) * 100) / 100;
    zoomAroundCenter(next, true);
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
    const centerShiftX = (scene().width * fitScale()) / 2 - pt.x * visual;
    const centerShiftY = (scene().height * fitScale()) / 2 - pt.y * visual;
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
        const seconds = Math.min(
          INERTIA_SECONDS,
          Math.min(viewport().width, viewport().height) / (4 * speed),
        );
        applyCamera(
          camX + gesture.vx * seconds,
          camY + gesture.vy * seconds,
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

  return (
    <View
      testID="task-dispatch-overview"
      style={{
        ...grow,
        backgroundColor: c().canvas,
      }}
    >
      {/* One subscription per live session supplies rates and tool entries. */}
      <Each of={visible() ? sessionIds() : []} key={(id) => id}>
        {(id) => {
          followSession(id);
          return <></>;
        }}
      </Each>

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
        <View
          style={{
            ...row,
            gap: space[4],
            flex: 1,
            minWidth: sectorBadgeWidth,
            justifyContent: "flex-end",
          }}
        >
          <If when={scene().sectors.length > 1}>
            <Scroll
              horizontal
              scrollbar={false}
              style={{ flexShrink: 1, minWidth: 0 }}
              contentStyle={{ ...row, gap: space[4] }}
            >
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
                        lines={1}
                        style={{ maxWidth: sectorBadgeWidth }}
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
            </Scroll>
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
              disabled={zoomDisplay() >= Math.round(maxZoom() * 100)}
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
            when={visibleItems().length > 0}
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
                  zoomAroundCenter(camScale * factor, false);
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
                cursor: dragging() ? "grabbing" : "grab",
              }}
            >
              <View
                testID="dispatch-floor-canvas"
                style={{
                  position: "absolute",
                  left: (viewport().width - scene().width * fitScale()) / 2,
                  top: (viewport().height - scene().height * fitScale()) / 2,
                  width: scene().width,
                  height: scene().height,
                  transformOrigin: "top left",
                  transform: cameraMotion.transform,
                }}
              >
                {/* Static floor and task relationships */}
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
                          width: Math.min(
                            sec().uSpan * DECK_UX - space[16],
                            sectorBadgeWidth + space[64],
                          ),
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
                        <View
                          style={{
                            ...row,
                            gap: space[4],
                            minWidth: 0,
                            flex: 1,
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
                            weight={weight.strong}
                            lines={1}
                            style={{ flexShrink: 1, minWidth: 0 }}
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
                                style={{ flexShrink: 1, minWidth: 0 }}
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

                {/* Mechanical workstations and task nameplates */}
                <Each of={scene().stations} key={(st) => st.task.id}>
                  {(st) => {
                    const live = () => st().task;
                    const isSelected = () => effectiveFocusId() === live().id;
                    const isDimmed = () =>
                      chain().size > 0 && !chain().has(live().id);
                    return (
                      <IsoWorkstationOverlay
                        station={st()}
                        animate={animate()}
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
                          {`${executorLabelOf(ev(), host.agentDisplay)} · ${displayStateLabel(ev())}`}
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
          tasks={visibleItems()}
          animate={animate()}
          chain={chain()}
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
