import { isExecutingRunStatus } from "@yuki/client-contracts";
import type { BoardTaskView } from "@yuki/client-contracts";
import type { light } from "../../components/theme";

export type ThemeColors = typeof light;

export type ConstellationId =
  | "ursa-major"
  | "cassiopeia"
  | "orion"
  | "cygnus"
  | "lyra";

export type StarState =
  | "lit"
  | "review"
  | "running"
  | "failed"
  | "waiting"
  | "unlit";

export interface RealStarSpec {
  id: string;
  constId: ConstellationId;
  zh: string;
  en: string;
  bayer: string;
  /** Normalized x offset relative to astrolabe center (1.0 = outer bezel radius). */
  nx: number;
  /** Normalized y offset relative to astrolabe center (1.0 = outer bezel radius). */
  ny: number;
  /** Real apparent visual magnitude (smaller = brighter star). */
  mag: number;
}

export interface ConstellationSpec {
  id: ConstellationId;
  zh: string;
  en: string;
  latin: string;
  subZh: string;
  subEn: string;
  labelPos: readonly [number, number];
  /** Gentle rotation target (degrees) placing this constellation in prime view. */
  focusAngleDeg: number;
  edges: readonly (readonly [string, string])[];
}

export interface ProjectedStar {
  id: string;
  constId: ConstellationId | "outer-ring";
  zh: string;
  en: string;
  bayer: string;
  nx: number;
  ny: number;
  mag: number;
  state: StarState;
  task: BoardTaskView | undefined;
  overflow: boolean;
}

export interface ConstellationSummary {
  spec: ConstellationSpec;
  lit: number;
  total: number;
  complete: boolean;
  running: number;
  attention: number;
}

export interface AstrolabeProjection {
  stars: ProjectedStar[];
  starById: Map<string, ProjectedStar>;
  constellations: ConstellationSummary[];
  litCount: number;
  realStarTotal: number;
  completedConstellations: number;
  attentionStars: ProjectedStar[];
  runningCount: number;
}

export const CONSTELLATIONS: readonly ConstellationSpec[] = [
  {
    id: "ursa-major",
    zh: "大熊座",
    en: "Ursa Major",
    latin: "URSA MAJOR",
    subZh: "北斗七星",
    subEn: "Big Dipper",
    labelPos: [-0.78, -0.74],
    focusAngleDeg: 22,
    edges: [
      ["uma-alkaid", "uma-mizar"],
      ["uma-mizar", "uma-alioth"],
      ["uma-alioth", "uma-megrez"],
      ["uma-megrez", "uma-phecda"],
      ["uma-phecda", "uma-merak"],
      ["uma-merak", "uma-dubhe"],
      ["uma-dubhe", "uma-megrez"],
    ],
  },
  {
    id: "cassiopeia",
    zh: "仙后座",
    en: "Cassiopeia",
    latin: "CASSIOPEIA",
    subZh: "北天 W 冠",
    subEn: "Northern W",
    labelPos: [0.46, -0.9],
    focusAngleDeg: -26,
    edges: [
      ["cas-caph", "cas-schedar"],
      ["cas-schedar", "cas-gamma"],
      ["cas-gamma", "cas-ruchbah"],
      ["cas-ruchbah", "cas-segin"],
    ],
  },
  {
    id: "orion",
    zh: "猎户座",
    en: "Orion",
    latin: "ORION",
    subZh: "冬夜参宿",
    subEn: "Winter Hunter",
    labelPos: [0.92, -0.54],
    focusAngleDeg: -64,
    edges: [
      ["ori-betelgeuse", "ori-bellatrix"],
      ["ori-betelgeuse", "ori-alnitak"],
      ["ori-bellatrix", "ori-mintaka"],
      ["ori-alnitak", "ori-alnilam"],
      ["ori-alnilam", "ori-mintaka"],
      ["ori-alnitak", "ori-saiph"],
      ["ori-mintaka", "ori-rigel"],
      ["ori-saiph", "ori-rigel"],
    ],
  },
  {
    id: "cygnus",
    zh: "天鹅座",
    en: "Cygnus",
    latin: "CYGNUS",
    subZh: "北十字星翼",
    subEn: "Northern Cross",
    labelPos: [-1.1, 0.08],
    focusAngleDeg: 70,
    edges: [
      ["cyg-deneb", "cyg-sadr"],
      ["cyg-sadr", "cyg-albireo"],
      ["cyg-gienah", "cyg-sadr"],
      ["cyg-sadr", "cyg-fawaris"],
    ],
  },
  {
    id: "lyra",
    zh: "天琴座",
    en: "Lyra",
    latin: "LYRA",
    subZh: "织女星域",
    subEn: "Vega Lyre",
    labelPos: [0.08, 0.88],
    focusAngleDeg: 162,
    edges: [
      ["lyr-vega", "lyr-sheliak"],
      ["lyr-sheliak", "lyr-sulafat"],
      ["lyr-sulafat", "lyr-delta"],
      ["lyr-delta", "lyr-zeta"],
      ["lyr-zeta", "lyr-sheliak"],
    ],
  },
];

/**
 * 29 authentic astronomical stars ordered along the unlocking progression:
 * Ursa Major (Big Dipper, Dubhe -> Alkaid) -> Cassiopeia -> Orion -> Cygnus -> Lyra.
 */
export const REAL_STARS: readonly RealStarSpec[] = [
  // 1. Ursa Major (Big Dipper) — bowl to handle tip
  {
    id: "uma-dubhe",
    constId: "ursa-major",
    zh: "天枢",
    en: "Dubhe",
    bayer: "α UMa",
    nx: -0.24,
    ny: -0.52,
    mag: 1.79,
  },
  {
    id: "uma-merak",
    constId: "ursa-major",
    zh: "天璇",
    en: "Merak",
    bayer: "β UMa",
    nx: -0.26,
    ny: -0.22,
    mag: 2.34,
  },
  {
    id: "uma-phecda",
    constId: "ursa-major",
    zh: "天玑",
    en: "Phecda",
    bayer: "γ UMa",
    nx: -0.54,
    ny: -0.18,
    mag: 2.41,
  },
  {
    id: "uma-megrez",
    constId: "ursa-major",
    zh: "天权",
    en: "Megrez",
    bayer: "δ UMa",
    nx: -0.6,
    ny: -0.42,
    mag: 3.32,
  },
  {
    id: "uma-alioth",
    constId: "ursa-major",
    zh: "玉衡",
    en: "Alioth",
    bayer: "ε UMa",
    nx: -0.82,
    ny: -0.51,
    mag: 1.76,
  },
  {
    id: "uma-mizar",
    constId: "ursa-major",
    zh: "开阳",
    en: "Mizar",
    bayer: "ζ UMa",
    nx: -1.04,
    ny: -0.58,
    mag: 2.23,
  },
  {
    id: "uma-alkaid",
    constId: "ursa-major",
    zh: "摇光",
    en: "Alkaid",
    bayer: "η UMa",
    nx: -1.28,
    ny: -0.44,
    mag: 1.85,
  },

  // 2. Cassiopeia (Northern W)
  {
    id: "cas-caph",
    constId: "cassiopeia",
    zh: "王良一",
    en: "Caph",
    bayer: "β Cas",
    nx: 0.14,
    ny: -0.78,
    mag: 2.28,
  },
  {
    id: "cas-schedar",
    constId: "cassiopeia",
    zh: "王良四",
    en: "Schedar",
    bayer: "α Cas",
    nx: 0.3,
    ny: -0.62,
    mag: 2.24,
  },
  {
    id: "cas-gamma",
    constId: "cassiopeia",
    zh: "策",
    en: "Navi",
    bayer: "γ Cas",
    nx: 0.48,
    ny: -0.75,
    mag: 2.15,
  },
  {
    id: "cas-ruchbah",
    constId: "cassiopeia",
    zh: "阁道三",
    en: "Ruchbah",
    bayer: "δ Cas",
    nx: 0.64,
    ny: -0.6,
    mag: 2.66,
  },
  {
    id: "cas-segin",
    constId: "cassiopeia",
    zh: "阁道二",
    en: "Segin",
    bayer: "ε Cas",
    nx: 0.8,
    ny: -0.79,
    mag: 3.35,
  },

  // 3. Orion (Winter Hunter)
  {
    id: "ori-betelgeuse",
    constId: "orion",
    zh: "参宿四",
    en: "Betelgeuse",
    bayer: "α Ori",
    nx: 0.62,
    ny: -0.4,
    mag: 0.5,
  },
  {
    id: "ori-bellatrix",
    constId: "orion",
    zh: "参宿五",
    en: "Bellatrix",
    bayer: "γ Ori",
    nx: 1.16,
    ny: -0.34,
    mag: 1.64,
  },
  {
    id: "ori-alnitak",
    constId: "orion",
    zh: "参宿一",
    en: "Alnitak",
    bayer: "ζ Ori",
    nx: 0.78,
    ny: 0.12,
    mag: 1.74,
  },
  {
    id: "ori-alnilam",
    constId: "orion",
    zh: "参宿二",
    en: "Alnilam",
    bayer: "ε Ori",
    nx: 0.9,
    ny: 0.05,
    mag: 1.69,
  },
  {
    id: "ori-mintaka",
    constId: "orion",
    zh: "参宿三",
    en: "Mintaka",
    bayer: "δ Ori",
    nx: 1.02,
    ny: -0.02,
    mag: 2.25,
  },
  {
    id: "ori-saiph",
    constId: "orion",
    zh: "参宿六",
    en: "Saiph",
    bayer: "κ Ori",
    nx: 0.7,
    ny: 0.58,
    mag: 2.07,
  },
  {
    id: "ori-rigel",
    constId: "orion",
    zh: "参宿七",
    en: "Rigel",
    bayer: "β Ori",
    nx: 1.2,
    ny: 0.52,
    mag: 0.18,
  },

  // 4. Cygnus (Northern Cross)
  {
    id: "cyg-deneb",
    constId: "cygnus",
    zh: "天津四",
    en: "Deneb",
    bayer: "α Cyg",
    nx: -1.22,
    ny: 0.24,
    mag: 1.25,
  },
  {
    id: "cyg-sadr",
    constId: "cygnus",
    zh: "天津一",
    en: "Sadr",
    bayer: "γ Cyg",
    nx: -0.9,
    ny: 0.44,
    mag: 2.23,
  },
  {
    id: "cyg-gienah",
    constId: "cygnus",
    zh: "天津九",
    en: "Gienah",
    bayer: "ε Cyg",
    nx: -0.72,
    ny: 0.16,
    mag: 2.48,
  },
  {
    id: "cyg-albireo",
    constId: "cygnus",
    zh: "辇道增七",
    en: "Albireo",
    bayer: "β Cyg",
    nx: -0.54,
    ny: 0.68,
    mag: 3.05,
  },
  {
    id: "cyg-fawaris",
    constId: "cygnus",
    zh: "天津二",
    en: "Fawaris",
    bayer: "δ Cyg",
    nx: -1.14,
    ny: 0.7,
    mag: 2.86,
  },

  // 5. Lyra (Vega Lyre)
  {
    id: "lyr-vega",
    constId: "lyra",
    zh: "织女一",
    en: "Vega",
    bayer: "α Lyr",
    nx: -0.14,
    ny: 0.46,
    mag: 0.03,
  },
  {
    id: "lyr-sheliak",
    constId: "lyra",
    zh: "渐台二",
    en: "Sheliak",
    bayer: "β Lyr",
    nx: 0.08,
    ny: 0.62,
    mag: 3.52,
  },
  {
    id: "lyr-sulafat",
    constId: "lyra",
    zh: "渐台三",
    en: "Sulafat",
    bayer: "γ Lyr",
    nx: 0.3,
    ny: 0.56,
    mag: 3.25,
  },
  {
    id: "lyr-delta",
    constId: "lyra",
    zh: "渐台一",
    en: "Delta Lyr",
    bayer: "δ Lyr",
    nx: 0.28,
    ny: 0.76,
    mag: 4.22,
  },
  {
    id: "lyr-zeta",
    constId: "lyra",
    zh: "织女增一",
    en: "Zeta Lyr",
    bayer: "ζ Lyr",
    nx: 0.06,
    ny: 0.79,
    mag: 4.34,
  },
];

export function starStateOfTask(task: BoardTaskView): StarState {
  if (task.status === "done") return "lit";
  if (
    task.status === "blocked" ||
    (task.status === "in_progress" && task.runStatus === "failed")
  ) {
    return "failed";
  }
  const needsReview =
    !task.archivedAt &&
    task.status === "in_review" &&
    (!task.subtasks?.total || !!task.runsWithChildren);
  if (task.status === "in_review" || needsReview) return "review";
  if (task.status === "in_progress" && isExecutingRunStatus(task.runStatus)) {
    return "running";
  }
  return "waiting";
}

function openTaskRank(state: StarState): number {
  switch (state) {
    case "review":
      return 0;
    case "failed":
      return 1;
    case "running":
      return 2;
    case "waiting":
      return 3;
    case "lit":
      return 4;
    case "unlit":
      return 5;
  }
}

/**
 * Deterministically maps real workspace tasks onto the 29 real astronomical stars:
 * - Completed (`done`) tasks stably lock into stars from earliest completed first so a lit star
 *   does not drift as newer tasks finish.
 * - Open tasks occupy the frontier right after the lit stars, with attention/running stars first.
 * - Cancelled tasks are omitted; tasks beyond 29 expand onto a clean outer celestial ring.
 */
export function projectAstrolabe(
  tasks: readonly BoardTaskView[],
): AstrolabeProjection {
  const active = tasks.filter((t) => t.status !== "cancelled");
  const doneTasks = active
    .filter((t) => t.status === "done")
    .sort((a, b) => a.updatedAt - b.updatedAt || a.number - b.number);
  const openTasks = active
    .filter((t) => t.status !== "done")
    .sort((a, b) => {
      const diff =
        openTaskRank(starStateOfTask(a)) - openTaskRank(starStateOfTask(b));
      return diff !== 0 ? diff : a.number - b.number;
    });
  const ordered = [...doneTasks, ...openTasks];

  const stars: ProjectedStar[] = REAL_STARS.map((spec, idx) => {
    const task = ordered[idx];
    return {
      ...spec,
      state: task ? starStateOfTask(task) : "unlit",
      task,
      overflow: false,
    };
  });

  // Overflow tasks beyond the 29 named constellation stars form a tidy outer ring.
  const overflowCount = Math.max(0, ordered.length - REAL_STARS.length);
  for (let i = 0; i < overflowCount; i += 1) {
    const task = ordered[REAL_STARS.length + i]!;
    const ang = -Math.PI / 2 + (i / Math.max(1, overflowCount)) * Math.PI * 2;
    stars.push({
      id: `outer-${task.id}`,
      constId: "outer-ring",
      zh: `深空 #${task.number}`,
      en: `Deep Sky #${task.number}`,
      bayer: `#${task.number}`,
      nx: Math.cos(ang) * 1.18,
      ny: Math.sin(ang) * 1.18,
      mag: 2.6,
      state: starStateOfTask(task),
      task,
      overflow: true,
    });
  }

  const starById = new Map<string, ProjectedStar>();
  for (const star of stars) starById.set(star.id, star);

  const constellations: ConstellationSummary[] = CONSTELLATIONS.map((spec) => {
    const members = stars.filter((s) => s.constId === spec.id);
    const lit = members.filter((s) => s.state === "lit").length;
    const running = members.filter((s) => s.state === "running").length;
    const attention = members.filter(
      (s) => s.state === "review" || s.state === "failed",
    ).length;
    return {
      spec,
      lit,
      total: members.length,
      complete: members.length > 0 && lit === members.length,
      running,
      attention,
    };
  });

  const realStars = stars.filter((s) => !s.overflow);
  const litCount = realStars.filter((s) => s.state === "lit").length;
  const completedConstellations = constellations.filter(
    (c) => c.complete,
  ).length;
  const attentionStars = stars.filter(
    (s) => s.state === "review" || s.state === "failed",
  );
  const runningCount = stars.filter((s) => s.state === "running").length;

  return {
    stars,
    starById,
    constellations,
    litCount,
    realStarTotal: REAL_STARS.length,
    completedConstellations,
    attentionStars,
    runningCount,
  };
}

export function normalizeAngleRad(rad: number): number {
  const tau = Math.PI * 2;
  return ((rad % tau) + tau) % tau;
}

export function shortestAngleDelta(fromRad: number, toRad: number): number {
  const diff = toRad - fromRad;
  return Math.atan2(Math.sin(diff), Math.cos(diff));
}

export function rotateSkyPoint(
  nx: number,
  ny: number,
  angleRad: number,
  cx: number,
  cy: number,
  radius: number,
): { x: number; y: number } {
  const lx = nx * radius;
  const ly = ny * radius;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  return {
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  };
}

export function formatSiderealReadout(angleRad: number): {
  lst: string;
  azimuth: string;
} {
  const normDeg = (normalizeAngleRad(angleRad) * 180) / Math.PI;
  const totalMins = Math.floor((normDeg / 360) * 24 * 60);
  const hours = String(Math.floor(totalMins / 60)).padStart(2, "0");
  const mins = String(totalMins % 60).padStart(2, "0");
  return {
    lst: `${hours}h ${mins}m`,
    azimuth: `${normDeg.toFixed(1).padStart(5, "0")}°`,
  };
}

interface AmbientStar {
  dx: number;
  dy: number;
  r: number;
  op: number;
  flare: boolean;
  tone: "ink" | "blue" | "warning";
}

function createAmbientStars(count: number): readonly AmbientStar[] {
  let seed = 20261223;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const out: AmbientStar[] = [];
  for (let i = 0; i < count; i += 1) {
    const inBand = i < Math.floor(count * 0.44);
    let dx: number;
    let dy: number;
    if (inBand) {
      const along = (next() - 0.5) * 2.1;
      const across = (next() + next() + next() - 1.5) * 0.36;
      const ca = Math.cos(-0.58);
      const sa = Math.sin(-0.58);
      dx = along * ca - across * sa;
      dy = along * sa + across * ca;
    } else {
      const a = next() * Math.PI * 2;
      const rad = Math.sqrt(next()) * 1.15;
      dx = Math.cos(a) * rad;
      dy = Math.sin(a) * rad;
    }
    const mag = next();
    const tone: AmbientStar["tone"] =
      mag > 0.9 ? "warning" : mag > 0.72 ? "blue" : "ink";
    out.push({
      dx,
      dy,
      r: mag > 0.96 ? 1.85 : mag > 0.84 ? 1.25 : 0.75,
      op: 0.14 + next() * 0.44,
      flare: mag > 0.96,
      tone,
    });
  }
  return out;
}

const AMBIENT_STARS = createAmbientStars(240);
const ROMAN_NUMERALS = [
  "XII",
  "I",
  "II",
  "III",
  "IV",
  "V",
  "VI",
  "VII",
  "VIII",
  "IX",
  "X",
  "XI",
] as const;

function starPath4(x: number, y: number, outer: number, inner: number): string {
  const ox = outer;
  const ix = inner * 0.4;
  return `M${x.toFixed(1)} ${(y - ox).toFixed(1)} Q${(x + ix).toFixed(1)} ${(y - ix).toFixed(1)} ${(x + ox).toFixed(1)} ${y.toFixed(1)} Q${(x + ix).toFixed(1)} ${(y + ix).toFixed(1)} ${x.toFixed(1)} ${(y + ox).toFixed(1)} Q${(x - ix).toFixed(1)} ${(y + ix).toFixed(1)} ${(x - ox).toFixed(1)} ${y.toFixed(1)} Q${(x - ix).toFixed(1)} ${(y - ix).toFixed(1)} ${x.toFixed(1)} ${(y - ox).toFixed(1)}Z`;
}

function diamondPath(x: number, y: number, r: number): string {
  return `M${x.toFixed(1)} ${(y - r).toFixed(1)} L${(x + r).toFixed(1)} ${y.toFixed(1)} L${x.toFixed(1)} ${(y + r).toFixed(1)} L${(x - r).toFixed(1)} ${y.toFixed(1)}Z`;
}

export function starToneColor(state: StarState, c: ThemeColors): string {
  switch (state) {
    case "review":
      return c.warning;
    case "failed":
      return c.red;
    case "running":
      return c.blue;
    case "lit":
      return c.ink;
    case "waiting":
      return c.muted;
    case "unlit":
      return c.faint;
  }
}

export interface AstrolabeSvgOptions {
  width: number;
  height: number;
  radius: number;
  angleRad: number;
  projection: AstrolabeProjection;
  filter: ConstellationId | "all";
  selectedId: string;
  colors: ThemeColors;
}

/**
 * Generates the theme-aware celestial astrolabe SVG (supports both dark observatory and light
 * astronomical parchment themes using only `ThemeColors` tokens).
 */
export function buildAstrolabeSvg(opts: AstrolabeSvgOptions): string {
  const {
    width,
    height,
    radius: R,
    angleRad,
    projection,
    filter,
    selectedId,
    colors: c,
  } = opts;
  const cx = width / 2;
  const cy = height / 2;
  const deg = (angleRad * 180) / Math.PI;
  const diag = Math.hypot(width, height) * 0.56;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(width)}" height="${Math.round(height)}" viewBox="0 0 ${width.toFixed(1)} ${height.toFixed(1)}">
    <defs>
      <radialGradient id="nebBlue">
        <stop offset="0%" stop-color="${c.blue}" stop-opacity="0.16"/>
        <stop offset="60%" stop-color="${c.blue}" stop-opacity="0.04"/>
        <stop offset="100%" stop-color="${c.blue}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="nebGold">
        <stop offset="0%" stop-color="${c.warning}" stop-opacity="0.14"/>
        <stop offset="60%" stop-color="${c.warning}" stop-opacity="0.03"/>
        <stop offset="100%" stop-color="${c.warning}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="haloGold">
        <stop offset="0%" stop-color="${c.warning}" stop-opacity="0.34"/>
        <stop offset="60%" stop-color="${c.warning}" stop-opacity="0.09"/>
        <stop offset="100%" stop-color="${c.warning}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="haloBlue">
        <stop offset="0%" stop-color="${c.blue}" stop-opacity="0.34"/>
        <stop offset="60%" stop-color="${c.blue}" stop-opacity="0.09"/>
        <stop offset="100%" stop-color="${c.blue}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="haloRed">
        <stop offset="0%" stop-color="${c.red}" stop-opacity="0.32"/>
        <stop offset="60%" stop-color="${c.red}" stop-opacity="0.08"/>
        <stop offset="100%" stop-color="${c.red}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="haloInk">
        <stop offset="0%" stop-color="${c.ink}" stop-opacity="0.22"/>
        <stop offset="60%" stop-color="${c.blue}" stop-opacity="0.06"/>
        <stop offset="100%" stop-color="${c.blue}" stop-opacity="0"/>
      </radialGradient>
    </defs>`,
  ];

  // Organic radial Milky Way cloud wash (stays softly anchored to viewport)
  parts.push(
    `<circle cx="${(width * 0.24).toFixed(1)}" cy="${(height * 0.74).toFixed(1)}" r="${(R * 0.95).toFixed(1)}" fill="url(#nebBlue)"/>`,
    `<circle cx="${(width * 0.56).toFixed(1)}" cy="${(height * 0.44).toFixed(1)}" r="${(R * 1.05).toFixed(1)}" fill="url(#nebBlue)"/>`,
    `<circle cx="${(width * 0.78).toFixed(1)}" cy="${(height * 0.24).toFixed(1)}" r="${(R * 0.85).toFixed(1)}" fill="url(#nebGold)"/>`,
  );

  // Fixed horizon crosshairs & cardinal pointers (astrolabe mater)
  parts.push(
    `<g transform="translate(${cx.toFixed(1)} ${cy.toFixed(1)})">
      <line x1="${(-width * 0.48).toFixed(1)}" y1="0" x2="${(width * 0.48).toFixed(1)}" y2="0" stroke="${c.faint}" stroke-opacity="0.16" stroke-width="0.75"/>
      <line x1="0" y1="${(-height * 0.48).toFixed(1)}" x2="0" y2="${(height * 0.48).toFixed(1)}" stroke="${c.faint}" stroke-opacity="0.16" stroke-width="0.75"/>
      <circle cx="0" cy="0" r="${(R + 34).toFixed(1)}" fill="none" stroke="${c.faint}" stroke-opacity="0.16" stroke-width="0.7" stroke-dasharray="1 6"/>
      <path d="${diamondPath(0, -(R + 2), 4.2)}" fill="${c.warning}" fill-opacity="0.82"/>
      <path d="${diamondPath(R + 2, 0, 3.6)}" fill="${c.warning}" fill-opacity="0.62"/>
      <path d="${diamondPath(0, R + 2, 3.6)}" fill="${c.warning}" fill-opacity="0.62"/>
      <path d="${diamondPath(-(R + 2), 0, 3.6)}" fill="${c.warning}" fill-opacity="0.62"/>
    </g>`,
  );

  // Rotating Celestial Wheel
  parts.push(
    `<g transform="translate(${cx.toFixed(1)} ${cy.toFixed(1)}) rotate(${deg.toFixed(2)})">`,
  );

  // 240 ambient background stars rotating with the celestial dome
  for (const s of AMBIENT_STARS) {
    const px = s.dx * diag;
    const py = s.dy * diag;
    const col =
      s.tone === "warning" ? c.warning : s.tone === "blue" ? c.blue : c.ink;
    parts.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${s.r.toFixed(2)}" fill="${col}" fill-opacity="${s.op.toFixed(2)}"/>`,
    );
    if (s.flare) {
      const arm = s.r * 3.8;
      parts.push(
        `<path d="M${(px - arm).toFixed(1)} ${py.toFixed(1)}H${(px + arm).toFixed(1)}M${px.toFixed(1)} ${(py - arm).toFixed(1)}V${(py + arm).toFixed(1)}" stroke="${col}" stroke-opacity="${(s.op * 0.65).toFixed(2)}" stroke-width="0.7"/>`,
      );
    }
  }

  // Astrolabe stereographic arcs & calibration rings
  parts.push(
    `<circle cx="${(R * 0.14).toFixed(1)}" cy="${(-R * 0.12).toFixed(1)}" r="${(R * 0.72).toFixed(1)}" fill="none" stroke="${c.blue}" stroke-opacity="0.2" stroke-width="0.8"/>`,
    `<circle cx="${(-R * 0.15).toFixed(1)}" cy="${(R * 0.1).toFixed(1)}" r="${(R * 0.6).toFixed(1)}" fill="none" stroke="${c.warning}" stroke-opacity="0.18" stroke-width="0.75" stroke-dasharray="6 8"/>`,
    `<ellipse cx="0" cy="0" rx="${(R * 1.14).toFixed(1)}" ry="${(R * 0.62).toFixed(1)}" transform="rotate(-18)" fill="none" stroke="${c.faint}" stroke-opacity="0.16" stroke-width="0.75"/>`,
    `<circle cx="0" cy="0" r="${(R * 0.24).toFixed(1)}" fill="none" stroke="${c.warning}" stroke-opacity="0.34" stroke-width="0.9"/>`,
    `<g transform="rotate(${(-deg * 1.45).toFixed(2)})">
      <circle cx="0" cy="0" r="${(R * 0.28).toFixed(1)}" fill="none" stroke="${c.blue}" stroke-opacity="0.28" stroke-width="0.75" stroke-dasharray="6 7"/>
      <path d="${diamondPath(0, -(R * 0.28), 2.5)}" fill="${c.blue}" fill-opacity="0.65"/>
      <path d="${diamondPath(0, R * 0.28, 2.5)}" fill="${c.blue}" fill-opacity="0.65"/>
    </g>`,
    `<circle cx="0" cy="0" r="${(R * 0.52).toFixed(1)}" fill="none" stroke="${c.faint}" stroke-opacity="0.2" stroke-width="0.75" stroke-dasharray="2 5"/>`,
    `<circle cx="0" cy="0" r="${R.toFixed(1)}" fill="none" stroke="${c.warning}" stroke-opacity="0.42" stroke-width="1.1"/>`,
    `<circle cx="0" cy="0" r="${(R + 4).toFixed(1)}" fill="none" stroke="${c.warning}" stroke-opacity="0.22" stroke-width="0.7"/>`,
  );

  // Outer bezel degree ticks & Roman numerals
  for (let d = 0; d < 360; d += 3) {
    const isMajor = d % 30 === 0;
    const isMid = d % 15 === 0;
    const len = isMajor ? 11 : isMid ? 6 : 3;
    const rad = (d * Math.PI) / 180;
    const x1 = Math.cos(rad) * (R + 4);
    const y1 = Math.sin(rad) * (R + 4);
    const x2 = Math.cos(rad) * (R + 4 + len);
    const y2 = Math.sin(rad) * (R + 4 + len);
    parts.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${c.warning}" stroke-opacity="${isMajor ? 0.52 : isMid ? 0.28 : 0.14}" stroke-width="${isMajor ? 1.1 : 0.7}"/>`,
    );
  }
  for (let i = 0; i < 12; i += 1) {
    const rad = ((-90 + i * 30) * Math.PI) / 180;
    const tx = Math.cos(rad) * (R + 23);
    const ty = Math.sin(rad) * (R + 23);
    parts.push(
      `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" dominant-baseline="central" fill="${c.warning}" fill-opacity="0.52" font-family="IBM Plex Mono, monospace" font-size="9.5">${ROMAN_NUMERALS[i]}</text>`,
    );
  }

  // Constellation edges
  for (const summary of projection.constellations) {
    const inFilter = filter === "all" || filter === summary.spec.id;
    const opScale = inFilter ? 1 : 0.14;
    for (const [aId, bId] of summary.spec.edges) {
      const a = projection.starById.get(aId);
      const b = projection.starById.get(bId);
      if (!a || !b) continue;
      const ax = a.nx * R;
      const ay = a.ny * R;
      const bx = b.nx * R;
      const by = b.ny * R;
      const bothLit = a.state === "lit" && b.state === "lit";
      const touchesSel =
        Boolean(selectedId) && (a.id === selectedId || b.id === selectedId);
      if (summary.complete && bothLit) {
        parts.push(
          `<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}" stroke="${c.warning}" stroke-opacity="${(0.68 * opScale).toFixed(2)}" stroke-width="1.5"/>`,
        );
      } else if (bothLit) {
        parts.push(
          `<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}" stroke="${touchesSel ? c.warning : c.ink}" stroke-opacity="${((touchesSel ? 0.78 : 0.45) * opScale).toFixed(2)}" stroke-width="${touchesSel ? 1.4 : 1.05}"/>`,
        );
      } else {
        parts.push(
          `<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}" stroke="${touchesSel ? c.warning : c.faint}" stroke-opacity="${((touchesSel ? 0.6 : 0.28) * opScale).toFixed(2)}" stroke-width="0.9" stroke-dasharray="3 5"/>`,
        );
      }
    }
  }

  // Sightline from Yuki center to selected star
  const selectedStar = selectedId
    ? projection.starById.get(selectedId)
    : undefined;
  if (selectedStar) {
    const sx = selectedStar.nx * R;
    const sy = selectedStar.ny * R;
    parts.push(
      `<line x1="0" y1="0" x2="${sx.toFixed(1)}" y2="${sy.toFixed(1)}" stroke="${starToneColor(selectedStar.state, c)}" stroke-opacity="0.35" stroke-width="0.9" stroke-dasharray="3 6"/>`,
    );
  }

  // Real stars & overflow stars
  const completeSet = new Set(
    projection.constellations
      .filter((item) => item.complete)
      .map((item) => item.spec.id),
  );
  for (const s of projection.stars) {
    const px = s.nx * R;
    const py = s.ny * R;
    const inFilter =
      filter === "all" || s.constId === filter || s.constId === "outer-ring";
    const op = inFilter ? 1 : 0.16;
    const isSel = selectedId === s.id;
    const isConstDone =
      s.constId !== "outer-ring" && completeSet.has(s.constId);
    const col =
      s.state === "lit" && isConstDone ? c.warning : starToneColor(s.state, c);
    const magBoost = Math.max(0, (3.6 - s.mag) * 1.1);
    const size = s.state === "lit" ? 6.2 + magBoost : 10;

    parts.push(`<g opacity="${op}">`);

    if (s.state === "review") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="24" fill="url(#haloGold)"/>`,
        `<path d="${diamondPath(px, py, 14)}" fill="none" stroke="${c.warning}" stroke-opacity="0.85" stroke-width="1"/>`,
      );
    } else if (s.state === "running") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="24" fill="url(#haloBlue)"/>`,
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="13" fill="none" stroke="${c.blue}" stroke-opacity="0.72" stroke-width="1" stroke-dasharray="12 5"/>`,
      );
    } else if (s.state === "failed") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="24" fill="url(#haloRed)"/>`,
        `<path d="M${(px - 11).toFixed(1)} ${(py - 11).toFixed(1)}L${(px - 5).toFixed(1)} ${(py - 5).toFixed(1)}M${(px + 11).toFixed(1)} ${(py + 11).toFixed(1)}L${(px + 5).toFixed(1)} ${(py + 5).toFixed(1)}M${(px + 11).toFixed(1)} ${(py - 11).toFixed(1)}L${(px + 5).toFixed(1)} ${(py - 5).toFixed(1)}M${(px - 11).toFixed(1)} ${(py + 11).toFixed(1)}L${(px - 5).toFixed(1)} ${(py + 5).toFixed(1)}" stroke="${c.red}" stroke-opacity="0.85" stroke-width="1.2"/>`,
      );
    } else if (s.state === "lit") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${(15 + magBoost * 2).toFixed(1)}" fill="${isConstDone ? "url(#haloGold)" : "url(#haloInk)"}"/>`,
      );
    }

    if (isSel) {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="19" fill="none" stroke="${col}" stroke-opacity="0.85" stroke-width="1" stroke-dasharray="3 3"/>`,
      );
    }

    if (s.state === "unlit") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.6" fill="${c.canvas}" stroke="${c.faint}" stroke-opacity="0.6" stroke-width="1" stroke-dasharray="2 2"/>`,
      );
    } else if (s.state === "waiting") {
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.8" fill="${c.canvas}" stroke="${c.muted}" stroke-width="1.35"/>`,
      );
    } else {
      parts.push(
        `<path d="${starPath4(px, py, size, size * 0.24)}" fill="${col}"/>`,
      );
    }

    parts.push("</g>");
  }

  parts.push("</g></svg>");
  return parts.join("");
}
