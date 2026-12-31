import { icon } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const fixture = "./fixtures/task-pin-ui.tsx";
const side = "id:desktop-sidebar >> ";
const rgba = (hex: string) => `${hex.toLowerCase()}ff`;

test("sidebar classic and tasks modes sort pinned rows first, show restrained 12px pin marks only on pinned tasks, and support single-item pin context menu", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=sidebar",
  });
  await app.waitFor(`${side}id:project-task-t-pinned`);

  // Classic mode: pinned #202 and pinned #204 appear above newer unpinned #201.
  expect(
    expectPresent(app.layout(`${side}id:project-task-t-pinned`)).y,
  ).toBeLessThan(
    expectPresent(app.layout(`${side}id:project-task-t-recent`)).y,
  );
  expect(
    expectPresent(app.layout(`${side}id:project-task-t-child`)).y,
  ).toBeLessThan(
    expectPresent(app.layout(`${side}id:project-task-t-recent`)).y,
  );
  // Pin mark is 12px and shown only on actually pinned tasks.
  const pinMark = expectPresent(app.layout(`${side}id:task-pin-mark-t-pinned`));
  expect(pinMark.width).toBe(icon.sm);
  expect(pinMark.height).toBe(icon.sm);
  expect(app.shows(`${side}id:task-pin-mark-t-recent`)).toBe(false);
  expect(app.shows(`${side}id:task-pin-mark-t-parent`)).toBe(false);

  // Right-click on unpinned active task opens single-item pin menu and calls tasks.update.
  await app.rightClick(`${side}id:project-task-t-recent`);
  await app.waitFor("label:置顶");
  expect(app.accessibility(`${side}id:project-task-t-recent`)?.expanded).toBe(
    true,
  );
  expect(app.shows("label:取消置顶")).toBe(false);
  expect(app.shows("label:晚点再看")).toBe(false);
  await app.press("label:置顶");
  await app.waitFor(
    'id:rpc-log >> text:tasks.update:{"taskId":"t-recent","pinned":true}',
  );
  await app.waitFor(`${side}id:task-pin-mark-t-recent`);

  // Right-click again offers 取消置顶.
  await app.rightClick(`${side}id:project-task-t-recent`);
  await app.waitFor("label:取消置顶");
  await app.press("label:取消置顶");
  await app.waitFor(
    'id:rpc-log >> text:tasks.update:{"taskId":"t-recent","pinned":false}',
  );
  expect(app.shows(`${side}id:task-pin-mark-t-recent`)).toBe(false);

  // Right-click on a later task does not open any pin menu.
  expect(
    app.accessibility(`${side}id:project-task-t-later`)?.expanded ?? null,
  ).toBeNull();
  await app.rightClick(`${side}id:project-task-t-later`);
  await app.wait(100);
  expect(app.shows("label:置顶")).toBe(false);
  expect(app.shows("label:取消置顶")).toBe(false);

  // Tasks mode: parent bubbles up via pinned child, child shows pin mark, unpinned parent does NOT.
  await app.press("label:Tasks mode");
  await app.waitFor(`${side}id:project-task-t-parent`);
  expect(
    expectPresent(app.layout(`${side}id:project-task-t-parent`)).y,
  ).toBeLessThan(
    expectPresent(app.layout(`${side}id:project-task-t-recent`)).y,
  );
  expect(app.shows(`${side}id:task-pin-mark-t-child`)).toBe(true);
  expect(app.shows(`${side}id:task-pin-mark-t-parent`)).toBe(false);

  app.dispose();
});

test("sidebar hides pin context menu when host does not advertise tasks.update", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=sidebar&canUpdate=0",
  });
  await app.waitFor(`${side}id:project-task-t-recent`);
  expect(
    app.accessibility(`${side}id:project-task-t-recent`)?.expanded ?? null,
  ).toBeNull();
  await app.rightClick(`${side}id:project-task-t-recent`);
  await app.wait(100);
  expect(app.shows("label:置顶")).toBe(false);
  expect(app.shows("label:取消置顶")).toBe(false);
  app.dispose();
});

test("task header places pin button left of later button on desktop, toggles selected tone, and moves into popover on phone", async () => {
  const c = palette("dark");
  const desktop = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 700,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=header&taskId=t-recent",
  });
  await desktop.waitFor("id:task-pin-button");
  await desktop.waitFor("id:task-later-button");

  const pinBox = expectPresent(desktop.layout("id:task-pin-button"));
  const laterBox = expectPresent(desktop.layout("id:task-later-button"));
  expect(pinBox.x + pinBox.width).toBeLessThanOrEqual(laterBox.x);
  expect(pinBox.height).toBe(laterBox.height);
  expect(desktop.accessibility("id:task-pin-button")?.name).toBe("置顶");
  expect(
    desktop.viewStyle("id:task-pin-button")?.backgroundColor ?? null,
  ).toBeNull();

  // Clicking toggles pinned on with subtle selected background fill even after pointer leaves.
  await desktop.press("id:task-pin-button");
  await desktop.waitFor(
    'id:rpc-log >> text:tasks.update:{"taskId":"t-recent","pinned":true}',
  );
  await desktop.hover("label:Select recent");
  expect(desktop.accessibility("id:task-pin-button")?.name).toBe("取消置顶");
  expect(desktop.viewStyle("id:task-pin-button")?.backgroundColor).toBe(
    rgba(c.selected),
  );

  // Non-pinnable statuses hide the pin button.
  await desktop.press("label:Select later");
  await desktop.waitUntil(() => !desktop.shows("id:task-pin-button"));
  await desktop.press("label:Select done");
  expect(desktop.shows("id:task-pin-button")).toBe(false);
  await desktop.press("label:Select archived");
  expect(desktop.shows("id:task-pin-button")).toBe(false);
  desktop.dispose();

  // Phone / compact layout moves pin toggle into the title Popover.
  const phone = await open(fixture, {
    platform: "macos",
    width: 390,
    height: 844,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=header&layout=phone&taskId=t-recent",
  });
  await phone.waitFor("label:任务详情");
  expect(phone.shows("id:task-pin-button")).toBe(false);
  await phone.press("label:任务详情");
  await phone.waitFor("id:task-pin-popover-button");
  await phone.press("id:task-pin-popover-button");
  await phone.waitFor(
    'id:rpc-log >> text:tasks.update:{"taskId":"t-recent","pinned":true}',
  );

  // Non-pinnable task hides pin button inside phone Popover too.
  await phone.press("label:Select later");
  await phone.press("label:任务详情");
  await phone.wait(100);
  expect(phone.shows("id:task-pin-popover-button")).toBe(false);
  phone.dispose();
});

test("overview, leader panel, and task workspace list render restrained pin marks and aligned sorting", async () => {
  // Overview
  const overview = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=overview",
  });
  await overview.waitFor("id:overview-pin-mark-t-pinned");
  expect(
    expectPresent(overview.layout("id:overview-row-t-pinned")).y,
  ).toBeLessThan(expectPresent(overview.layout("id:overview-row-t-recent")).y);
  expect(overview.shows("id:overview-pin-mark-t-recent")).toBe(false);
  overview.dispose();

  // Leader right panel
  const leader = await open(fixture, {
    platform: "macos",
    width: 390,
    height: 800,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=leader",
  });
  await leader.waitFor("id:leader-task-pin-mark-t-pinned");
  expect(
    expectPresent(leader.layout("id:leader-task-row-t-pinned")).y,
  ).toBeLessThan(expectPresent(leader.layout("id:leader-task-row-t-recent")).y);
  expect(leader.shows("id:leader-task-pin-mark-t-recent")).toBe(false);
  leader.dispose();

  // Task workspace list (parent group & status group)
  const list = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "zh-CN",
    colorScheme: "dark",
    urlScheme: "yuki://fixture/?view=list",
  });
  await list.waitFor("text:Parent with pinned child");
  // Unpinned parent bubbled up by pinned child does not draw parent pin mark.
  expect(list.shows("id:task-group-pin-mark-t-parent")).toBe(false);
  // Orphans place pinned #202 above unpinned #201.
  expect(expectPresent(list.layout("text:Older pinned task")).y).toBeLessThan(
    expectPresent(list.layout("text:Recent unpinned task")).y,
  );
  await list.press("label:By status");
  await list.waitFor("text:Older pinned task");
  expect(expectPresent(list.layout("text:Older pinned task")).y).toBeLessThan(
    expectPresent(list.layout("text:Recent unpinned task")).y,
  );
  list.dispose();
});
