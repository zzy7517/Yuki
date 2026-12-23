import { expect, open, test } from "nsh/test";

const workspaceFixture = "./fixtures/task-dispatch-overview.tsx";
const pageFixture = "./fixtures/task-dispatch-page.tsx";

test("navigates from Global Leader right rail into the rotatable Astrolabe overview, opens a task chat, and returns", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?controls=1",
  });
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:task-astrolabe-view");

  // Overview (Astrolabe) is the default view on global Tasks; Board, List, Plan remain switchable.
  expect(app.accessibility("label:总览")?.selected).toBe(true);
  expect(app.shows("label:看板")).toBe(true);
  expect(app.shows("label:列表")).toBe(true);
  expect(app.shows("label:计划")).toBe(true);
  expect(app.shows("id:astrolabe-yuki-core")).toBe(true);

  // Real constellations appear in the top sky filter bar.
  expect(app.shows("id:astrolabe-filter-ursa-major")).toBe(true);
  expect(app.shows("id:astrolabe-filter-cassiopeia")).toBe(true);
  expect(app.shows("id:astrolabe-filter-orion")).toBe(true);
  expect(app.shows("id:astrolabe-filter-cygnus")).toBe(true);
  expect(app.shows("id:astrolabe-filter-lyra")).toBe(true);

  // Select the first attention star (mapped right after the 2 done stars onto Phecda) and enter its task chat.
  await app.press("id:astrolabe-next-attention");
  await app.waitFor("id:astrolabe-focus-bar");
  await app.press("label:进入任务对话");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  await app.press("label:返回");
  await app.waitFor("id:task-astrolabe-view");
});

test("supports constellation filtering, rotation controls, reduced motion, and switching to Board, List, Plan, and Archived", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1",
  });
  await app.waitFor("id:task-astrolabe-view");

  // Filter to Ursa Major, rotate left/right, and realign via Yuki core.
  await app.press("id:astrolabe-filter-ursa-major");
  expect(app.accessibility("id:astrolabe-filter-ursa-major")?.selected).toBe(
    true,
  );
  await app.press("label:Rotate astrolabe right");
  await app.press("label:Rotate astrolabe left");
  await app.press("id:astrolabe-yuki-core");
  await app.press("id:astrolabe-filter-all");

  // Board, List, Plan, and Archived remain intact.
  await app.press("label:Board");
  await app.waitFor("label:In progress · 4");
  await app.press("label:List");
  await app.waitFor("text:Not part of anything");
  await app.press("label:Plan");
  await app.waitFor("text:#180 · 2 steps to go");
  await app.press("label:Overview");
  await app.waitFor("id:task-astrolabe-view");
  await app.press("label:Archived 1");
  await app.waitFor("text:Initial task board prototype");
  await app.press("label:Back to board");
  await app.waitFor("id:task-astrolabe-view");
});

test("handles dark and light themes, empty board, and narrow phone layout cleanly", async () => {
  for (const scheme of ["dark", "light"] as const) {
    const app = await open(pageFixture, {
      width: 1440,
      height: 900,
      locale: "en-US",
      colorScheme: scheme,
    });
    await app.waitFor("id:task-astrolabe-view");
    expect(app.shows("id:astrolabe-star-uma-dubhe")).toBe(true);
    app.dispose();
  }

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
});

test("renders 215 done + 16 active tasks serenely in light and dark modes with static SVG layers, progressive hover/click disclosure, zero duplicate #N, and zero overlap", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const app = await open(workspaceFixture, {
      width: 1440,
      height: 900,
      platform: "macos",
      locale: "zh-CN",
      colorScheme: scheme,
      reducedMotion: true,
      urlScheme: "yuki://fixture/?tasksOnly=1&scenario=crowded",
    });
    await app.waitFor("id:task-astrolabe-view");

    // All three static SVG layers must be mounted with positive layout dimensions.
    for (const id of [
      "id:astrolabe-mater-svg",
      "id:astrolabe-wheel-svg",
      "id:astrolabe-inner-ring-svg",
    ]) {
      const box = app.layout(id);
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(100);
      expect(box!.height).toBeGreaterThan(100);
    }

    // Idle sky stays calm and uncluttered: no permanent per-task titles or duplicate `#N #N`.
    const idleTexts = app.texts();
    for (const line of idleTexts) {
      expect(/#\d+\s+#\d+/.test(line)).toBe(false);
    }
    expect(
      idleTexts.some((line) => line.includes("29/29 颗星 · 5/5 星座")),
    ).toBe(true);
    expect(app.shows("id:astrolabe-hover-pill")).toBe(false);
    expect(
      idleTexts.some((line) =>
        line.includes("bot 缓存改造：加载瘦身与冷启动优化"),
      ),
    ).toBe(false);

    // All 16 active outer-ring star hit-targets must be spread across BOTH left and right halves.
    const dome = app.layout("id:task-astrolabe-dome")!;
    const core = app.layout("id:astrolabe-yuki-core")!;
    expect(dome).not.toBeNull();
    expect(core).not.toBeNull();

    const activeNumbers = [
      247, 251, 267, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286,
      287,
    ];
    const starBoxes: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }> = [];
    for (const num of activeNumbers) {
      const box = app.layout(`id:astrolabe-star-outer-t-open-${num}`);
      expect(box).not.toBeNull();
      starBoxes.push(box!);
    }
    const domeMidX = dome.x + dome.width / 2;
    const onLeft = starBoxes.filter((b) => b.x + b.width / 2 < domeMidX);
    const onRight = starBoxes.filter((b) => b.x + b.width / 2 > domeMidX);
    expect(onLeft.length).toBeGreaterThanOrEqual(6);
    expect(onRight.length).toBeGreaterThanOrEqual(6);

    // Constellation labels must have zero overlaps with each other or the centered Yuki core.
    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) =>
      a.x < b.x + b.width &&
      a.x + a.width > b.x &&
      a.y < b.y + b.height &&
      a.y + a.height > b.y;

    const constBoxes: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }> = [];
    for (const cid of ["ursa-major", "cassiopeia", "orion", "cygnus", "lyra"]) {
      const box = app.layout(`id:astrolabe-constellation-label-${cid}`);
      expect(box).not.toBeNull();
      constBoxes.push(box!);
    }
    for (let i = 0; i < constBoxes.length; i += 1) {
      expect(overlaps(constBoxes[i]!, core)).toBe(false);
      for (let j = i + 1; j < constBoxes.length; j += 1) {
        expect(overlaps(constBoxes[i]!, constBoxes[j]!)).toBe(false);
      }
    }

    // Hovering a star progressively discloses ONLY that star's minimal `#N title` pill with 0 overlap.
    await app.hover("id:astrolabe-star-outer-t-open-247");
    await app.waitFor("id:astrolabe-hover-pill");
    const hoverBox = app.layout("id:astrolabe-hover-pill")!;
    expect(overlaps(hoverBox, core)).toBe(false);
    for (const cb of constBoxes) {
      expect(overlaps(hoverBox, cb)).toBe(false);
    }
    const hoverTexts = app.texts();
    expect(hoverTexts.some((t) => t === "#247")).toBe(true);
    expect(
      hoverTexts.some((t) => t.includes("bot 缓存改造：加载瘦身与冷启动优化")),
    ).toBe(true);
    for (const line of hoverTexts) {
      expect(/#\d+\s+#\d+/.test(line)).toBe(false);
    }

    // Clicking an outer-ring star opens the focus bar cleanly without duplicate `深空 · 深空` or `#247 #247`.
    await app.press("id:astrolabe-star-outer-t-open-247");
    await app.waitFor("id:astrolabe-focus-bar");
    const focusTexts = app.texts();
    expect(focusTexts.some((t) => t.includes("深空星环 · #247"))).toBe(true);
    for (const line of focusTexts) {
      expect(/#\d+\s+#\d+/.test(line)).toBe(false);
    }

    app.dispose();
  }
});
