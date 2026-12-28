import { border, control, icon, sizes, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { paneLimits } from "../src/app/pane-width";

import { PRODUCT } from "../src/product";

/** The wordmark the sidebar draws (`src/product.ts`): the name as it is written, alone. */
const WORDMARK = PRODUCT;

const fixture = "./fixtures/sidebar-alignment.tsx";

const rightEdge = (box: { x: number; width: number }) => box.x + box.width;

test("desktop sidebar aligns every trailing control and compact section nav icon onto the 16px guides", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor(`text:${WORDMARK}`);
  await app.waitFor("text:Design review");

  const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
  expect(sidebar).not.toBeNull();
  expect(sidebar.width).toBe(sizes.sidebar);

  const innerRight = sidebar.x + sidebar.width - border.hair;
  const rightGuide = innerRight - space[16];
  const leftGuide = sidebar.x + space[16];

  const name = expectPresent(app.layout(`text:${WORDMARK}`));
  expect(app.shows("id:sidebar-mark")).toBe(false);
  expect(app.shows("text:SETSUNA")).toBe(false);

  const collapseIcon = expectPresent(app.layout("id:sidebar-collapse-icon"));
  const freeChatsButton = expectPresent(app.layout("id:free-chats-trigger"));
  expect(app.shows("label:Captain")).toBe(false);
  expect(app.shows("label:Tasks >> text:1")).toBe(false);
  expect(app.shows("id:desktop-sidebar >> text:Free chats")).toBe(false);
  const paletteIcon = expectPresent(app.layout("id:sidebar-palette-icon"));
  const newTopicIcon = expectPresent(
    app.layout("id:sidebar-new-topic-project"),
  );
  const groupTimeNow = expectPresent(app.layout("text:now"));
  const groupTimeMinutes = expectPresent(app.layout("text:29m"));

  const trailingBoxes = [
    collapseIcon,
    paletteIcon,
    newTopicIcon,
    groupTimeNow,
    groupTimeMinutes,
  ];
  for (const box of trailingBoxes) {
    expect(box).not.toBeNull();
    expect(Math.abs(rightEdge(box) - rightGuide)).toBeLessThanOrEqual(1);
  }
  expect(collapseIcon.width).toBe(icon.md);
  expect(paletteIcon.width).toBe(icon.sm);
  expect(newTopicIcon.width).toBe(icon.sm);

  const rightEdges = trailingBoxes.map(rightEdge);
  expect(Math.max(...rightEdges) - Math.min(...rightEdges)).toBeLessThanOrEqual(
    1,
  );

  // Full hit targets stay intact and clear of the sidebar border / PaneHandle grip.
  const collapseButton = expectPresent(app.layout("label:Collapse sidebar"));
  const newTopicButton = expectPresent(app.layout("label:New topic in eta"));
  expect(collapseButton.width).toBe(control.md);
  expect(collapseButton.height).toBe(control.md);
  expect(freeChatsButton.width).toBe(control.md);
  expect(freeChatsButton.height).toBe(control.md);
  expect(freeChatsButton.x).toBeLessThan(collapseButton.x);
  expect(Math.abs(freeChatsButton.y - collapseButton.y)).toBeLessThanOrEqual(1);
  expect(newTopicButton.width).toBe(control.sm);
  expect(newTopicButton.height).toBe(control.sm);
  expect(innerRight - rightEdge(collapseButton)).toBeGreaterThanOrEqual(8);
  expect(innerRight - rightEdge(newTopicButton)).toBeGreaterThanOrEqual(8);

  // The name and compact navigation icons start on the same guide; Settings lives in the window bottom bar.
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  const inboxIcon = expectPresent(app.layout("id:sidebar-nav-icon-pending"));
  expect(app.shows("id:sidebar-nav-icon-tasks")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-pr")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-routines")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-plugins")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-settings")).toBe(false);
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  expect(app.shows("text:All")).toBe(false);
  expect(app.shows("label:Chats")).toBe(false);
  expect(app.shows("label:Groups")).toBe(false);

  for (const box of [
    name,
    expectPresent(app.layout("id:sidebar-nav-icon-projects")),
    inboxIcon,
  ]) {
    expect(box).not.toBeNull();
    expect(Math.abs(box.x - leftGuide)).toBeLessThanOrEqual(1);
  }
  expect(app.count("text:eta")).toBe(1);

  // Collapsed mode keeps the expand button centered inside the 64px rail and renders no footer Settings button.
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  const collapsedSidebar = expectPresent(app.layout("id:desktop-sidebar"));
  const expandButton = expectPresent(app.layout("label:Expand sidebar"));
  expect(collapsedSidebar.width).toBe(sizes.rail);
  const railCenter =
    collapsedSidebar.x + (collapsedSidebar.width - border.hair) / 2;
  const expandCenter = expandButton.x + expandButton.width / 2;
  expect(Math.abs(expandCenter - railCenter)).toBeLessThanOrEqual(1);

  // Expanding again restores the aligned right column.
  await app.press("label:Expand sidebar");
  await app.waitFor("id:sidebar-collapse-icon");
  const restoredIcon = expectPresent(app.layout("id:sidebar-collapse-icon"));
  const restoredEdge = rightEdge(restoredIcon);
  expect(Math.abs(restoredEdge - rightGuide)).toBeLessThanOrEqual(1);
});

test("desktop sidebar keeps trailing controls aligned in zh-CN locale", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
  });
  await app.waitFor(`text:${WORDMARK}`);
  await app.waitFor("text:Design review");

  const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
  const rightGuide = sidebar.x + sidebar.width - border.hair - space[16];
  const leftGuide = sidebar.x + space[16];

  const trailingBoxes = [
    expectPresent(app.layout("id:sidebar-collapse-icon")),
    expectPresent(app.layout("id:sidebar-palette-icon")),
    expectPresent(app.layout("id:sidebar-new-topic-project")),
    expectPresent(app.layout("text:刚刚")),
    expectPresent(app.layout("text:29 分钟")),
  ];

  for (const box of trailingBoxes) {
    expect(box).not.toBeNull();
    expect(Math.abs(rightEdge(box) - rightGuide)).toBeLessThanOrEqual(1);
  }

  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-tasks")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-settings")).toBe(false);
  expect(app.shows("id:desktop-sidebar >> label:设置")).toBe(false);
  for (const box of [
    expectPresent(app.layout(`text:${WORDMARK}`)),
    expectPresent(app.layout("id:sidebar-nav-icon-projects")),
    expectPresent(app.layout("id:sidebar-nav-icon-pending")),
  ]) {
    expect(box).not.toBeNull();
    expect(Math.abs(box.x - leftGuide)).toBeLessThanOrEqual(1);
  }
});

test("sidebar mode switch and inbox action align with row edges and content", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("./fixtures/inbox-sidebar.tsx", {
      platform: "web",
      width: 1440,
      height: 900,
      locale: "zh-CN",
      colorScheme,
      urlScheme: "yuki://fixture/inbox-sidebar/single-leader",
    });
    await app.waitFor("role:tab[项目]");
    const check = (width: number) => {
      const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
      expect(sidebar.width).toBe(width);
      const header = expectPresent(app.layout("id:chat-list-head"));
      const projectsTab = expectPresent(app.layout("role:tab[项目]"));
      const tasks = expectPresent(
        app.layout("id:chat-list-head >> label:任务"),
      );
      const search = expectPresent(app.layout("label:搜索和命令"));
      const more = expectPresent(app.layout("label:再显示 1 条"));
      const preview = expectPresent(
        app.layout("id:sidebar-inbox-section >> label:#480 Row 1"),
      );
      const left = sidebar.x + space[16];
      expect(preview.x).toBe(sidebar.x + space[8]);
      expect(projectsTab.x).toBe(preview.x);
      expect(more.x).toBe(preview.x);
      expect(
        expectPresent(app.layout("id:chat-list-head >> text:项目")).x,
      ).toBe(left);
      expect(expectPresent(app.layout("text:再显示 1 条")).x).toBe(left);
      for (const page of ["projects", "artifacts", "schedules", "pending"]) {
        expect(expectPresent(app.layout(`id:sidebar-nav-icon-${page}`)).x).toBe(
          left,
        );
      }
      for (const button of [projectsTab, tasks, search]) {
        expect(button.height).toBe(control.sm);
        expect(button.y + button.height / 2).toBe(header.y + header.height / 2);
      }
    };
    expect(app.shows("role:button[项目]")).toBe(true);
    expect(app.accessibility("role:tab[项目]")?.selected).toBe(true);
    check(sizes.sidebar);
    await app.drag("label:调整侧栏宽度", { x: -40 });
    await app.press("id:chat-list-head >> label:任务");
    expect(app.accessibility("role:tab[任务]")?.selected).toBe(true);
    await app.press("role:button[项目]");
    expect(app.accessibility("role:button[项目]")?.selected).toBe(true);
    expect(app.accessibility("role:tab[任务]")?.selected).toBe(true);
    await app.press("role:tab[项目]");
    expect(app.accessibility("role:button[项目]")?.selected).toBe(true);
    expect(app.accessibility("role:tab[项目]")?.selected).toBe(true);
    check(paneLimits.sidebar.min);
    await app.drag("label:调整侧栏宽度", { x: 200 });
    check(paneLimits.sidebar.max);
    await app.press("label:收起侧栏");
    expect(app.shows("role:tab[项目]")).toBe(false);
    expect(app.shows("label:再显示 1 条")).toBe(false);
    app.dispose();
  }
});
