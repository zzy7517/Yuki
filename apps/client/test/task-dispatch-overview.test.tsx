import type { ViewLayout } from "nsh/test";
import { expect, open, test } from "nsh/test";

const workspaceFixture = "./fixtures/task-dispatch-overview.tsx";
const pageFixture = "./fixtures/task-dispatch-page.tsx";

function overlaps(a: ViewLayout, b: ViewLayout): boolean {
  return (
    a.x < b.x + b.width - 1 &&
    a.x + a.width > b.x + 1 &&
    a.y < b.y + b.height - 1 &&
    a.y + a.height > b.y + 1
  );
}

test("navigates from Global Leader right rail into the desktop multi-project dispatch overview, opens a task chat, and returns", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?controls=1",
  });
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:task-dispatch-overview");

  // Overview is the default view on global Tasks; Board, List, Plan remain switchable.
  expect(app.accessibility("label:总览")?.selected).toBe(true);
  expect(app.shows("label:看板")).toBe(true);
  expect(app.shows("label:列表")).toBe(true);
  expect(app.shows("label:计划")).toBe(true);

  // Only real project sectors remain.
  expect(app.shows("text:调度总枢")).toBe(false);
  expect(app.shows("id:dispatch-sector-p-setsuna")).toBe(true);
  expect(app.shows("id:dispatch-sector-p-layerfs")).toBe(true);
  expect(app.shows("id:dispatch-sector-p-orca")).toBe(true);

  // Select station #182, verify inspector details & relations, enter task chat, and return.
  await app.press("id:dispatch-station-t-182");
  await app.waitFor("id:dispatch-selected-card");
  expect(app.shows("label:父任务 #180")).toBe(true);
  expect(app.shows("label:前置 #181")).toBe(true);
  expect(app.shows("label:下游 #183")).toBe(true);

  await app.press("label:进入任务对话");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  await app.press("label:返回");
  await app.waitFor("id:task-dispatch-overview");

  // Live reassignment updates runtime mark and status in place without losing the overview.
  expect(app.shows("id:station-runtime-t-191-claude")).toBe(true);
  await app.press("label:Simulate reassign t-191");
  await app.waitFor("id:station-runtime-t-191-cursor");
  expect(app.shows("id:station-runtime-t-191-claude")).toBe(false);
});

test("keeps all sectors and long-title workstations free of overlap, distinguishes real running state, and highlights connected chains", async () => {
  for (const scheme of ["dark", "light"] as const) {
    const app = await open(pageFixture, {
      width: 1440,
      height: 900,
      locale: "en-US",
      colorScheme: scheme,
    });
    await app.waitFor("id:task-dispatch-overview");

    // Strictly distinguishes active runs (`t-180`, `t-191`) from failed (`t-184`), queued (`t-201`),
    // review (`t-182`), blocked (`t-192`), and waiting (`t-183`) tasks.
    expect(app.shows("label:Active 2")).toBe(true);
    expect(app.shows("label:Needs you 3")).toBe(true);
    expect(app.viewStyle("id:run-dot:t-180")).not.toBeNull();
    expect(app.viewStyle("id:run-dot:t-191")).not.toBeNull();
    for (const nonRunning of [
      "t-181",
      "t-182",
      "t-183",
      "t-184",
      "t-190",
      "t-192",
      "t-193",
      "t-201",
      "t-202",
    ]) {
      expect(app.viewStyle(`id:run-dot:${nonRunning}`)).toBeNull();
    }

    expect(app.shows("id:dispatch-device-vacant-t-193")).toBe(true);
    expect(app.shows("id:dispatch-device-fault-t-192")).toBe(true);
    expect(app.shows("id:dispatch-device-fault-t-184")).toBe(true);
    // Runtime marks match assigned executors; unassigned #193 draws none.
    expect(app.shows("id:station-runtime-t-180-codex")).toBe(true);
    expect(app.shows("id:station-runtime-t-182-cursor")).toBe(true);
    expect(app.shows("id:station-runtime-t-184-claude")).toBe(true);
    expect(app.shows("id:station-runtime-t-201-grok")).toBe(true);
    expect(app.shows("id:station-runtime-t-193-codex")).toBe(false);

    // Completed (`done`) tasks (`t-181`, `t-190`) are excluded from the live overview deck and
    // facet bar for focus and performance.
    expect(app.shows("id:dispatch-facet-done")).toBe(false);
    expect(app.shows("id:dispatch-station-t-181")).toBe(false);
    expect(app.shows("id:dispatch-station-t-190")).toBe(false);

    // Every open workstation and sector nameplate sits cleanly without overlapping another.
    const stationIds = [
      "t-180",
      "t-182",
      "t-183",
      "t-184",
      "t-191",
      "t-192",
      "t-193",
      "t-201",
      "t-202",
    ];
    const stationBoxes = stationIds.map((id) => {
      const box = app.layout(`id:dispatch-station-${id}`);
      expect(box).not.toBeNull();
      return { id, box: box! };
    });
    for (let i = 0; i < stationBoxes.length; i += 1) {
      for (let j = i + 1; j < stationBoxes.length; j += 1) {
        expect(overlaps(stationBoxes[i]!.box, stationBoxes[j]!.box)).toBe(
          false,
        );
      }
    }
    for (const secId of ["p-setsuna", "p-layerfs", "p-orca"]) {
      const secBox = app.layout(`id:dispatch-sector-${secId}`)!;
      expect(secBox).not.toBeNull();
      for (const st of stationBoxes) {
        expect(overlaps(secBox, st.box)).toBe(false);
      }
    }

    // Selecting #182 highlights its open connected family (#180, #182, #183) and dims unrelated stations.
    await app.press("id:dispatch-station-t-182");
    await app.waitFor("id:dispatch-selected-card");
    for (const inChain of ["t-180", "t-182", "t-183"]) {
      expect(
        app.viewStyle(`id:dispatch-station-${inChain}`)?.effectiveOpacity,
      ).toBe(1);
    }
    for (const unrelated of ["t-191", "t-201"]) {
      expect(
        app.viewStyle(`id:dispatch-station-${unrelated}`)!.effectiveOpacity,
      ).toBeLessThan(1);
    }

    app.dispose();
  }
});

test("supports facet filtering, executor hub filtering, zoom/locate/reset, unblocking, and switching to Board, List, Plan, and Archived", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1",
  });
  await app.waitFor("id:task-dispatch-overview");

  expect(app.shows("id:dispatch-light-t-191")).toBe(false);
  // Zoom in, locate a sector, and reset view back to 100%.
  expect(app.texts()).toContain("100%");
  await app.press("label:Zoom in");
  expect(app.texts()).toContain("112%");
  await app.drag("id:dispatch-floor-canvas", { x: 32, y: 24 });
  await app.press("id:dispatch-locate-p-orca");
  await app.waitFor("label:Reset view");
  await app.press("label:Reset view");
  expect(app.texts()).toContain("100%");

  // Facet filter narrows stations and stream together.
  await app.press("id:dispatch-facet-active");
  expect(app.shows("id:dispatch-station-t-191")).toBe(true);
  expect(app.shows("id:dispatch-station-t-192")).toBe(false);
  await app.press("id:dispatch-facet-active");
  expect(app.shows("id:dispatch-station-t-192")).toBe(true);

  // Unblock a blocked task directly from the inspector.
  await app.press("id:dispatch-station-t-192");
  await app.waitFor("label:Stop waiting, start now");
  await app.press("label:Stop waiting, start now");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("tasks.removeDependency")),
  );

  // Executor hub filter coordinates with the header FilterBar.
  await app.press("label:Filter by Kai");
  expect(app.shows("id:dispatch-station-t-182")).toBe(true);
  expect(app.shows("id:dispatch-station-t-191")).toBe(false);
  await app.press("label:Filter by Kai");
  expect(app.shows("id:dispatch-station-t-191")).toBe(true);

  // Board, List, Plan, and Archived remain intact.
  await app.press("label:Board");
  await app.waitFor("label:In progress · 4");
  await app.press("label:List");
  await app.waitFor("text:Not part of anything");
  await app.press("label:Plan");
  await app.waitFor("text:#180 · 2 steps to go");
  await app.press("label:Overview");
  await app.waitFor("id:task-dispatch-overview");
  await app.press("label:Archived 1");
  await app.waitFor("text:Initial task board prototype");
  await app.press("label:Back to board");
  await app.waitFor("id:task-dispatch-overview");
});

test("handles single-task, empty-board, and narrow phone layouts cleanly without faking missing metrics", async () => {
  // Single task: shows real metrics for #101.
  const single = await open(workspaceFixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/?tasksOnly=1&scenario=single",
  });
  await single.waitFor("id:dispatch-station-t-101");
  expect(single.shows("id:dispatch-kpi-panel")).toBe(true);
  expect(single.texts()).toContain("48.6 tok/s");
  single.dispose();

  // Empty board: shows standard EmptyState with New task CTA.
  const empty = await open(workspaceFixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/?tasksOnly=1&scenario=empty",
  });
  await empty.waitFor("text:No tasks yet");
  expect(empty.shows("label:New task")).toBe(true);
  empty.dispose();

  // Narrow phone layout: renders project sector strip + practical list and filters by sector tap.
  const phone = await open(pageFixture, {
    width: 390,
    height: 844,
    locale: "zh-CN",
    colorScheme: "dark",
  });
  await phone.waitFor("id:phone-sector-strip");
  expect(
    phone.shows(
      "text:Stream incremental checkpoint deltas during active turns",
    ),
  ).toBe(true);
  expect(phone.shows("text:Orchestrate multi-project dispatch pipeline")).toBe(
    true,
  );
  await phone.press("id:phone-sector-strip >> label:定位到 LayerFS");
  expect(
    phone.shows(
      "text:Stream incremental checkpoint deltas during active turns",
    ),
  ).toBe(true);
  expect(phone.shows("text:Orchestrate multi-project dispatch pipeline")).toBe(
    false,
  );
  phone.dispose();

  // Tasks without usage data omit the KPI telemetry block entirely instead of faking numbers,
  // and stations support keyboard activation.
  const noUsage = await open("./fixtures/run-line.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await noUsage.waitFor("id:task-dispatch-overview");
  expect(noUsage.shows("id:dispatch-kpi-panel")).toBe(false);
  await noUsage.press("id:dispatch-station-t1");
  await noUsage.waitFor("id:dispatch-selected-card");
  await noUsage.press("label:Clear selection");
  expect(noUsage.shows("id:dispatch-selected-card")).toBe(false);
  noUsage.dispose();
});

test("work lights follow execution, with one directional signal per observed event and no replay", async () => {
  const app = await open(pageFixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    clock: {},
    urlScheme: "yuki://fixture/?scenario=single&controls=1",
  });
  await app.clock?.pause();
  const lit = () => app.shows("id:dispatch-light-t-101");
  const flash = (kind: string) =>
    app.viewStyle(`id:dispatch-${kind}-t-101`) !== null;
  await app.waitFor("id:dispatch-station-t-101");
  expect(lit()).toBe(true);
  expect(app.shows("id:dispatch-device-active-t-101")).toBe(true);
  expect(flash("start")).toBe(false);
  const initial = app.layout("id:dispatch-station-t-101");
  await app.press("label:queued");
  expect(lit()).toBe(false);
  expect(app.shows("id:dispatch-device-idle-t-101")).toBe(true);
  expect(app.shows("label:Active 0")).toBe(true);
  expect(app.shows("text:Offline")).toBe(true);
  expect(app.layout("id:dispatch-station-t-101")).toEqual(initial);
  await app.press("label:running");
  expect(lit()).toBe(true);
  expect(flash("start")).toBe(true);
  await app.clock?.runFor(700);
  expect(flash("start")).toBe(false);
  await app.press("label:Tool result");
  expect(flash("tool")).toBe(true);
  await app.setLifecycle("background");
  expect(lit()).toBe(false);
  expect(flash("tool")).toBe(false);
  await app.setLifecycle("active");
  expect(lit()).toBe(true);
  expect(flash("tool")).toBe(false);
  expect(flash("start")).toBe(false);
  await app.press("label:completed");
  expect(lit()).toBe(false);
  expect(app.shows("id:dispatch-device-review-t-101")).toBe(true);
  expect(flash("result")).toBe(true);
  await app.clock?.runFor(900);
  expect(flash("result")).toBe(false);
  expect(lit()).toBe(false);
  expect(app.layout("id:dispatch-station-t-101")).toEqual(initial);
});

test("reduced motion retains the run state without lights or event travel", async () => {
  const app = await open(pageFixture, {
    width: 1440,
    height: 900,
    reducedMotion: true,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/?scenario=single&controls=1",
  });
  await app.waitFor("id:dispatch-station-t-101");
  await app.press("label:queued");
  await app.press("label:running");
  expect(app.shows("id:run-dot:t-101")).toBe(true);
  expect(app.shows("id:dispatch-device-active-t-101")).toBe(true);
  expect(app.shows("id:dispatch-light-t-101")).toBe(false);
  expect(app.shows("id:dispatch-start-t-101")).toBe(false);
  await app.press("label:Tool result");
  expect(app.shows("id:dispatch-tool-t-101")).toBe(false);
});

test("long Chinese titles keep their footprint with the sidebar and unrelated branches dim", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "light",
    urlScheme: "yuki://fixture/?scenario=long",
  });
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:dispatch-station-t-182");
  const station = "id:dispatch-station-t-182";
  const before = app.layout(station);
  expect(before).not.toBeNull();
  await app.press(station);
  expect(app.layout(station)).toEqual(before);
  expect(
    app.shows(
      "id:dispatch-selected-card >> text:验证多项目并行执行时的跨机器检查点与长中文任务标题不会挤压工位或覆盖状态灯",
    ),
  ).toBe(true);
  expect(
    app.viewStyle("id:dispatch-station-t-184")?.effectiveOpacity,
  ).toBeLessThan(1);
});
