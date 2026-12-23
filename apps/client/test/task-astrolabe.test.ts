import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { light, palette, sandDark } from "../src/components/theme";
import {
  type AstrolabeLabelInput,
  boxesOverlap,
  buildAstrolabeInnerRingSvg,
  buildAstrolabeMaterSvg,
  buildAstrolabeSvg,
  buildAstrolabeWheelSvg,
  CONSTELLATIONS,
  formatSiderealReadout,
  layoutAstrolabeLabels,
  normalizeAngleRad,
  projectAstrolabe,
  REAL_STARS,
  rotateSkyPoint,
  shortestAngleDelta,
} from "../src/pages/tasks/astrolabe-sky";

function makeTask(
  overrides: Partial<BoardTaskView> & { id: string; number: number },
): BoardTaskView {
  return {
    title: `Task #${overrides.number}`,
    status: "todo",
    createdAt: 1000,
    updatedAt: 1000 + overrides.number,
    ...overrides,
  } as BoardTaskView;
}

test("maps completed tasks stably onto real astronomical constellations and puts open tasks on the frontier", () => {
  expect(CONSTELLATIONS.length).toBe(5);
  expect(REAL_STARS.length).toBe(29);

  const tasks: BoardTaskView[] = [
    makeTask({ id: "t-done-1", number: 10, status: "done", updatedAt: 2000 }),
    makeTask({ id: "t-done-2", number: 11, status: "done", updatedAt: 3000 }),
    makeTask({ id: "t-rev", number: 12, status: "in_review", updatedAt: 4000 }),
    makeTask({
      id: "t-run",
      number: 13,
      status: "in_progress",
      runStatus: "running",
      updatedAt: 5000,
    }),
    makeTask({
      id: "t-fail",
      number: 14,
      status: "in_progress",
      runStatus: "failed",
      updatedAt: 6000,
    }),
    makeTask({
      id: "t-drop",
      number: 15,
      status: "cancelled",
      updatedAt: 7000,
    }),
  ];

  const proj = projectAstrolabe(tasks);
  expect(proj.litCount).toBe(2);
  expect(proj.stars[0]?.id).toBe("uma-dubhe");
  expect(proj.stars[0]?.state).toBe("lit");
  expect(proj.stars[0]?.task?.id).toBe("t-done-1");
  expect(proj.stars[1]?.id).toBe("uma-merak");
  expect(proj.stars[1]?.state).toBe("lit");
  expect(proj.stars[1]?.task?.id).toBe("t-done-2");
  // Frontier orders review -> failed -> running
  expect(proj.stars[2]?.state).toBe("review");
  expect(proj.stars[2]?.task?.id).toBe("t-rev");
  expect(proj.stars[3]?.state).toBe("failed");
  expect(proj.stars[3]?.task?.id).toBe("t-fail");
  expect(proj.stars[4]?.state).toBe("running");
  expect(proj.stars[4]?.task?.id).toBe("t-run");
  // Cancelled task is excluded; remaining real stars stay unlit
  expect(proj.stars.some((s) => s.task?.id === "t-drop")).toBe(false);
  expect(proj.stars[5]?.state).toBe("unlit");
  expect(proj.attentionStars.length).toBe(2);
  expect(proj.runningCount).toBe(1);

  // Completing 7 tasks unlocks all of Ursa Major (Big Dipper)
  const sevenDone = Array.from({ length: 7 }, (_, i) =>
    makeTask({
      id: `d-${i}`,
      number: i + 1,
      status: "done",
      updatedAt: 1000 + i * 100,
    }),
  );
  const fullDipper = projectAstrolabe(sevenDone);
  const uma = fullDipper.constellations.find((c) => c.spec.id === "ursa-major");
  expect(uma?.complete).toBe(true);
  expect(uma?.lit).toBe(7);
  expect(fullDipper.completedConstellations).toBe(1);
});

test("places tasks beyond 29 on an outer celestial ring without dropping any task", () => {
  const many = Array.from({ length: 33 }, (_, i) =>
    makeTask({
      id: `m-${i}`,
      number: i + 1,
      status: i < 29 ? "done" : "in_progress",
      runStatus: i >= 29 ? "running" : undefined,
      updatedAt: 1000 + i,
    }),
  );
  const proj = projectAstrolabe(many);
  expect(proj.stars.length).toBe(33);
  expect(proj.completedConstellations).toBe(5);
  expect(proj.stars.filter((s) => s.overflow).length).toBe(4);
});

test("computes polar rotation, shortest angular path, sidereal readout, and theme-tokenized SVG", () => {
  const p = rotateSkyPoint(1, 0, Math.PI / 2, 100, 100, 50);
  expect(Math.round(p.x)).toBe(100);
  expect(Math.round(p.y)).toBe(150);

  expect(
    Math.abs(normalizeAngleRad(-Math.PI / 2) - Math.PI * 1.5),
  ).toBeLessThan(1e-5);
  expect(
    Math.abs(shortestAngleDelta(0.1, Math.PI * 2 - 0.1) - -0.2),
  ).toBeLessThan(1e-5);

  const readout = formatSiderealReadout(Math.PI);
  expect(readout.lst).toBe("12h 00m");
  expect(readout.azimuth).toBe("180.0°");

  const proj = projectAstrolabe([
    makeTask({ id: "t-1", number: 1, status: "done" }),
    makeTask({ id: "t-2", number: 2, status: "in_review" }),
  ]);
  for (const theme of [palette("dark"), sandDark, light]) {
    const svg = buildAstrolabeSvg({
      width: 1200,
      height: 760,
      radius: 300,
      angleRad: 0.4,
      projection: proj,
      filter: "all",
      selectedId: "uma-merak",
      colors: theme,
    });
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg.includes(theme.warning)).toBe(true);
    // Pure vector Roman numerals & shapes: zero `<text>` font dependencies for usvg/native stability.
    expect(svg.includes("<text")).toBe(false);

    const mater = buildAstrolabeMaterSvg({
      width: 1200,
      height: 760,
      radius: 260,
      colors: theme,
    });
    const wheel = buildAstrolabeWheelSvg({
      size: 1440,
      radius: 260,
      projection: proj,
      filter: "all",
      selectedId: "uma-merak",
      colors: theme,
    });
    const inner = buildAstrolabeInnerRingSvg({
      size: 180,
      radius: 260,
      colors: theme,
    });
    for (const layer of [mater, wheel, inner]) {
      expect(layer.startsWith("<svg ")).toBe(true);
      expect(layer.endsWith("</svg>")).toBe(true);
      expect(layer.includes("<text")).toBe(false);
    }
    expect(wheel.includes(theme.warning)).toBe(true);
    expect(wheel.includes('cx="50%" cy="50%" r="50%"')).toBe(true);
  }
});

test("spreads active tasks evenly around 360° despite 200+ historical done tasks, avoids duplicate #N names, and resolves all labels with zero overlap", () => {
  const historicalDone = Array.from({ length: 215 }, (_, i) =>
    makeTask({
      id: `done-${i + 1}`,
      number: i + 1,
      status: "done",
      updatedAt: 1000 + i,
    }),
  );
  const openTasks = Array.from({ length: 16 }, (_, i) =>
    makeTask({
      id: `open-${i + 1}`,
      number: 240 + i,
      status:
        i < 5
          ? "in_review"
          : i < 10
            ? "in_progress"
            : i === 10
              ? "blocked"
              : "todo",
      runStatus: i >= 5 && i < 8 ? "running" : i === 8 ? "failed" : undefined,
      updatedAt: 5000 + i,
    }),
  );

  const proj = projectAstrolabe([...historicalDone, ...openTasks]);
  expect(proj.litCount).toBe(29);
  expect(proj.completedConstellations).toBe(5);
  expect(proj.totalDoneCount).toBe(215);
  expect(proj.deepSkyDone.length).toBe(186);

  // Only the 29 named constellation stars + 16 active outer-ring stars are projected as interactive stars.
  const outerActive = proj.stars.filter((s) => s.overflow);
  expect(outerActive.length).toBe(16);

  // Outer stars carry pure `#N` labels (never `深空 #N` that would duplicate `#N` in the UI).
  for (const star of outerActive) {
    expect(star.zh).toBe(`#${star.task!.number}`);
    expect(star.en).toBe(`#${star.task!.number}`);
    expect(star.zh.includes("深空")).toBe(false);
  }

  // Active tasks must span the entire 360° ring evenly — never squeezed into a narrow right-side arc.
  const angles = outerActive
    .map((s) => normalizeAngleRad(Math.atan2(s.ny, s.nx)))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 0; i < angles.length; i += 1) {
    const next =
      i + 1 < angles.length ? angles[i + 1]! : angles[0]! + Math.PI * 2;
    gaps.push(next - angles[i]!);
  }
  const expectedStep = (Math.PI * 2) / outerActive.length;
  for (const step of gaps) {
    expect(Math.abs(step - expectedStep)).toBeLessThan(0.05);
  }

  // Verify collision-free label placement across 12 rotation angles on a standard desktop dome.
  const width = 1152;
  const height = 800;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width * 0.31, height * 0.34, 300);
  const coreRadius = 56;
  const coreBox = {
    x: cx - coreRadius,
    y: cy - coreRadius,
    width: coreRadius * 2,
    height: coreRadius * 2,
  };

  for (let step = 0; step < 12; step += 1) {
    const angleRad = (step * Math.PI) / 6;
    const inputs: AstrolabeLabelInput[] = [];
    for (const star of outerActive) {
      const pos = rotateSkyPoint(star.nx, star.ny, angleRad, cx, cy, radius);
      inputs.push({
        id: `star:${star.id}`,
        anchorX: pos.x,
        anchorY: pos.y,
        width: 148,
        height: 40,
        priority: star.state === "review" ? 10 : 12,
      });
    }
    for (const item of proj.constellations) {
      const pos = rotateSkyPoint(
        item.spec.labelPos[0],
        item.spec.labelPos[1],
        angleRad,
        cx,
        cy,
        radius,
      );
      inputs.push({
        id: `const:${item.spec.id}`,
        anchorX: pos.x,
        anchorY: pos.y,
        width: 128,
        height: 24,
        priority: 20,
        preferCentered: true,
      });
    }

    const placed = layoutAstrolabeLabels(inputs, {
      width,
      height,
      cx,
      cy,
      coreRadius,
    });
    const visible = [...placed.values()].filter((box) => box.visible);
    // All 16 active outer-ring tasks must stay visible at every angle.
    const visibleActive = outerActive.filter(
      (star) => placed.get(`star:${star.id}`)?.visible,
    );
    expect(visibleActive.length).toBe(16);

    // Strictly zero overlaps between any pair of visible labels, and zero overlap with Yuki core.
    for (let i = 0; i < visible.length; i += 1) {
      const a = visible[i]!;
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width).toBeLessThanOrEqual(width);
      expect(a.y + a.height).toBeLessThanOrEqual(height);
      expect(boxesOverlap(a, coreBox)).toBe(false);
      for (let j = i + 1; j < visible.length; j += 1) {
        expect(boxesOverlap(a, visible[j]!)).toBe(false);
      }
    }
  }
});
