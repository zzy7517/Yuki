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
