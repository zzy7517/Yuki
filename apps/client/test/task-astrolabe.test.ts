import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { light, sandDark } from "../src/components/theme";
import {
  buildAstrolabeSvg,
  CONSTELLATIONS,
  formatSiderealReadout,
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
  for (const palette of [sandDark, light]) {
    const svg = buildAstrolabeSvg({
      width: 1200,
      height: 760,
      radius: 300,
      angleRad: 0.4,
      projection: proj,
      filter: "all",
      selectedId: "uma-merak",
      colors: palette,
    });
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg.includes(palette.warning)).toBe(true);
    expect(svg.includes("XII")).toBe(true);
  }
});
