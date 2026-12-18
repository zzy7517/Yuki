import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";

// The update's own screen: the six steps while the update is under way, what the current step
// waits for, the host away, the way back; and how each ending is said, with the way on. The same
// in every skin and layout (docs/DESIGN.md §3).

const fixture = "./fixtures/update-settings.tsx";

const steps = [
  "Wait for work",
  "Fetch",
  "Install dependencies",
  "Build",
  "Restart",
  "Check",
];

for (const [layout, width, height] of [
  ["desktop", 1280, 800],
  ["tablet", 1024, 900],
  ["phone", 390, 844],
] as const) {
  test(`under way: the steps and the tail of the log, the same in every skin (${layout})`, async () => {
    const orders: Record<string, string[]> = {};
    for (const skin of paletteIds) {
      const app = await open(fixture, {
        platform: "linux",
        width,
        height,
        locale: "en-US",
        clock: {},
        storage: {
          page: "overlay",
          layout,
          "eta.appearance.palette": skin,
        },
      });
      await app.waitFor("text:Updating Yuki");
      expect(
        app.shows("text:/The host goes on serving until the restart/"),
      ).toBe(true);
      expect(app.shows("text:/pnpm install --frozen-lockfile/")).toBe(true);
      for (const step of steps) expect(app.count(`text:${step}`)).toBe(1);
      orders[skin] = app.texts().filter((line) => steps.includes(line));
      // The host still serves: the update can be ended from here.
      expect(app.shows("label:Cancel update")).toBe(true);
      app.dispose();
    }
    const baseline = orders[paletteIds[0]!]!;
    for (const skin of paletteIds) expect(orders[skin]).toEqual(baseline);
    expect(baseline).toEqual(steps);
  });
}

test("under way, installing: the steps before are done, the one at hand is marked", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: { page: "overlay", layout: "desktop" },
  });
  await app.waitFor("text:Updating Yuki");
  for (const id of [
    "waiting",
    "fetching",
    "installing",
    "building",
    "restarting",
    "verifying",
  ])
    expect(app.shows(`id:upgrade-step-${id}`)).toBe(true);
  // How long it has been, and that the window comes back by itself.
  expect(app.shows("text:/reconnects by itself when the host is back/")).toBe(
    true,
  );
  expect(app.shows("text:/1:3/")).toBe(true);
  // Cancel ends it while the host still serves.
  await app.press("label:Cancel update");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("upgrade.cancel")),
  );
  expect(app.texts().find((line) => line.includes("upgrade.cancel"))).toBe(
    "upgrade.cancel {}",
  );
});

test("under way, waiting: what it waits for is named", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: { page: "overlay", layout: "desktop", phase: "waiting" },
  });
  await app.waitFor("text:Waiting for: Task #7 Tidy the inbox; Reply Standup");
});

test("the host away: said so, still trying, and nothing to cancel", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: {
      page: "overlay",
      layout: "desktop",
      phase: "restarting",
      unreachable: "1",
    },
  });
  await app.waitFor("text:/Still trying to reconnect/");
  expect(app.shows("label:Cancel update")).toBe(false);
});

test("the way back is drawn as nothing done yet", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    clock: {},
    storage: { page: "overlay", layout: "desktop", phase: "rolling-back" },
  });
  await app.waitFor("text:/didn't hold. Putting a1b2c3d back./");
});

const endings: Record<
  string,
  { title: string; body?: string; button: string }
> = {
  failed: {
    title: "The update failed. Nothing changed",
    button: "Back to Yuki",
  },
  "rolled-back": {
    title: "The update to b2c3d4e didn't hold",
    body: "went back to a1b2c3d and restored its data from the backup",
    button: "Back to Yuki",
  },
  cancelled: {
    title: "Update cancelled",
    body: "Nothing changed. The host stayed on a1b2c3d.",
    button: "Back to Yuki",
  },
  lost: {
    title: "The update stopped partway",
    body: "The host is running a1b2c3d",
    button: "Back to Yuki",
  },
  broken: {
    title: "The host needs a hand",
    body: "update to b2c3d4e failed, and putting a1b2c3d back failed too",
    button: "Back to Yuki",
  },
  done: {
    title: "Updated to b2c3d4e",
    body: "The page is about to load the new version.",
    button: "Reload",
  },
};

for (const [state, words] of Object.entries(endings)) {
  test(`how it ended (${state}): said in a sentence, with the way on`, async () => {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 800,
      locale: "en-US",
      clock: {},
      storage: {
        page: "overlay",
        layout: "desktop",
        state,
        error: state === "lost" ? "1" : "",
      },
    });
    await app.waitFor(`text:${words.title}`);
    if (words.body !== undefined)
      expect(app.shows(`text:/${words.body}/`)).toBe(true);
    // An ending is not under way: no step is marked failed save the one it stopped at.
    expect(app.shows("label:Cancel update")).toBe(false);
    await app.press(`label:${words.button}`);
    // The way on puts the screen away: the steps are gone with it.
    await app.waitUntil(() => !app.shows(`text:${steps[0]!}`));
  });
}
