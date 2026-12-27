import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";

// Settings › Update: what it says in each of its states, and that it says the same in every
// skin and every layout (docs/DESIGN.md §3: a skin changes how it looks, never what it lists).
// The one action, "Update and restart host", is behind a question that names what the restart would
// end.

const fixture = "./fixtures/update-settings.tsx";

/** What the section says in each state: the words every skin and layout must show. */
const words: Record<string, string[]> = {
  "up-to-date": ["main · a1b2c3d", "No new commits"],
  behind: [
    "main · a1b2c3d",
    "3 new commits",
    "What's new",
    "Inbox: fold the title",
    "Fix the phone sheet",
    "Add the update of the checkout",
    "Remote program on SSH hosts",
    "buildbox",
    "lab",
    "old-node",
    "far",
    "Update waiting for its sessions to end",
    "Another build; changed at the next connection",
    "Not connected",
  ],
  failed: ["main · a1b2c3d", "Couldn't check for updates"],
  blocked: [
    "main · a1b2c3d",
    "This checkout can't be updated from here",
    "changes not committed",
    "src/a.ts\nsrc/b.ts",
  ],
  // Behind its upstream, and not to be updated from here all the same: the host cannot say
  // whether an update is going on. Said with what to do about it, and without the button.
  "status-unreadable": [
    "main · a1b2c3d",
    "Can't update for now",
    "can't read its update status file",
    "take that file away and check again",
  ],
  none: ["Not checked yet"],
};

for (const [layout, width, height] of [
  ["desktop", 1280, 800],
  ["tablet", 1024, 900],
  ["phone", 390, 844],
] as const) {
  for (const standing of Object.keys(words)) {
    test(`${standing}: the same words in every skin (${layout})`, async () => {
      const orders: Record<string, string[]> = {};
      for (const skin of testThemes) {
        const app = await open(fixture, {
          platform: "linux",
          width,
          height,
          locale: "en-US",
          clock: {},
          storage: {
            page: "settings",
            layout,
            standing,
            ...themeStorage(skin),
          },
        });
        await app.waitFor("id:update-checkout");
        const texts = app.texts();
        for (const word of expectPresent(words[standing])) {
          expect(texts.some((line) => line.includes(word))).toBe(true);
        }
        orders[skin] = texts.filter((line) =>
          expectPresent(words[standing]).includes(line),
        );
        // The action is offered only where an update can be brought.
        expect(app.shows("label:Update and restart host")).toBe(
          standing === "behind",
        );
        app.dispose();
      }
      const baseline = expectPresent(orders[expectPresent(testThemes[0])]);
      for (const skin of testThemes) {
        expect(orders[skin]).toEqual(baseline);
      }
    });
  }
}

test("behind: the question names what the restart would end, and the answer starts the update", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: { page: "settings", layout: "desktop", standing: "behind" },
  });
  await app.waitFor("label:Update and restart host");
  expect(app.shows("id:sent")).toBe(true);
  await app.press("label:Update and restart host");
  await app.waitFor("text:Update the host to b2c3d4e and restart it?");
  // What would be stopped, named; what goes on, said so.
  expect(app.shows("text:Task #7 Tidy the inbox")).toBe(true);
  expect(app.shows("text:Reply Standup")).toBe(true);
  expect(app.shows("text:/Runs on SSH hosts keep going/")).toBe(true);
  expect(app.shows("text:/data is backed up first/")).toBe(true);
  // The loud way is to wait; restarting over the work is plain.
  expect(app.shows("label:Wait for them, then restart")).toBe(true);
  expect(app.shows("label:Restart now")).toBe(true);
  await app.press("label:Restart now");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("upgrade.start")),
  );
  expect(app.texts().find((line) => line.includes("upgrade.start"))).toBe(
    'upgrade.start {"force":true}',
  );
  // The question is gone.
  expect(app.shows("text:Update the host to b2c3d4e and restart it?")).toBe(
    false,
  );
});

test("behind: waiting for the work starts the update without force", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: { page: "settings", layout: "desktop", standing: "behind" },
  });
  await app.waitFor("label:Update and restart host");
  await app.press("label:Update and restart host");
  await app.waitFor("text:Update the host to b2c3d4e and restart it?");
  await app.press("label:Wait for them, then restart");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("upgrade.start")),
  );
  expect(app.texts().find((line) => line.includes("upgrade.start"))).toBe(
    'upgrade.start {"force":false}',
  );
});

test("macOS: distinguish the app, the connected host and a legacy checkout", async () => {
  const app = await open(fixture, {
    platform: "macos",
    locale: "zh-CN",
    clock: {},
    storage: { page: "connected" },
    network: { "*/upgrade/status": { status: 204 } },
  });
  await app.waitFor("id:update-checkout");
  expect(app.texts()).toContain("应用版本 0.1.0 · 构建号 1");
  expect(app.texts()).toContain("主服务");
  expect(app.texts()).toContain("http://fixture.invalid");
  expect(app.texts().join(" ")).not.toContain("private-token");
  expect(app.texts()).toContain("无法确认主机正在运行的提交");
  expect(app.shows("text:/主机检出 · main · a1b2c3d/")).toBe(true);
  await app.press("label:更新并重启主机");
  await app.waitFor("text:将主机更新到 b2c3d4e 并重启？");
});

test("status-unreadable: said in the page's language as not for now, with what to do", async () => {
  const app = await open(fixture, {
    platform: "linux",
    locale: "zh-CN",
    clock: {},
    storage: {
      page: "settings",
      layout: "phone",
      standing: "status-unreadable",
    },
  });
  await app.waitFor("id:update-checkout");
  // Not "cannot be updated from here": the checkout is fine, and this goes away.
  expect(app.texts()).toContain("暂时不能更新");
  expect(app.shows("text:/把这个文件拿走再检查一次/")).toBe(true);
  expect(app.shows("text:/upgrade-status.json/")).toBe(true);
  expect(app.shows("label:更新并重启主机")).toBe(false);
  app.dispose();
});
