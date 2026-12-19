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
      for (const step of steps) {
        expect(app.count(`text:${step}`)).toBe(1);
      }
      orders[skin] = app.texts().filter((line) => steps.includes(line));
      // The host still serves: the update can be ended from here.
      expect(app.shows("label:Cancel update")).toBe(true);
      app.dispose();
    }
    const baseline = orders[paletteIds[0]!]!;
    for (const skin of paletteIds) {
      expect(orders[skin]).toEqual(baseline);
    }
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
  ]) {
    expect(app.shows(`id:upgrade-step-${id}`)).toBe(true);
  }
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
  await app.clock!.runFor(301000);
  expect(app.shows("text:/Check the host terminal/")).toBe(true);
  expect(app.shows("text:Updating Yuki")).toBe(true);
  expect(app.shows("id:upgrade-failed-restarting")).toBe(false);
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
    title: "Update failed",
    button: "Back to Yuki",
  },
  "rolled-back": {
    title: "The update to b2c3d4e didn't hold",
    body: "went back to a1b2c3d",
    button: "Back to Yuki",
  },
  cancelled: {
    title: "Update cancelled",
    body: "Nothing changed. The host stayed on a1b2c3d.",
    button: "Back to Yuki",
  },
  lost: {
    title: "The update stopped partway",
    body: "Check the current version",
    button: "Back to Yuki",
  },
  broken: {
    title: "The host needs a hand",
    body: "update to b2c3d4e failed, and putting a1b2c3d back failed too",
    button: "Back to Yuki",
  },
  done: {
    title: "Updated to b2c3d4e",
    button: "Back to Yuki",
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
    if (words.body !== undefined) {
      expect(app.shows(`text:/${words.body}/`)).toBe(true);
    }
    if (state === "cancelled" || state === "failed") {
      expect(app.shows("id:upgrade-failed-installing")).toBe(
        state === "failed",
      );
    }
    if (state === "done") {
      expect(app.shows("text:/about to load/")).toBe(false);
    }
    expect(app.shows("label:Cancel update")).toBe(false);
    await app.press(`label:${words.button}`);
    // The way on puts the screen away: the steps are gone with it.
    await app.waitUntil(() => !app.shows(`text:${steps[0]!}`));
  });
}

test("verified update: the success title and all six marks agree", async () => {
  const app = await open(fixture, {
    platform: "web",
    locale: "en-US",
    clock: {},
    storage: { page: "overlay", phase: "verifying", state: "done" },
  });
  await app.waitFor("text:Updated to b2c3d4e");
  expect(app.shows("id:upgrade-failed-verifying")).toBe(false);
  for (const phase of [
    "waiting",
    "fetching",
    "installing",
    "building",
    "restarting",
    "verifying",
  ]) {
    expect(app.shows(`id:upgrade-done-${phase}`)).toBe(true);
  }
});

const attempt = {
  id: "u1",
  from: "159c2bc",
  to: "5e6f53f",
  startedAt: 1,
  log: [],
};
const verifying = { ...attempt, state: "running", phase: "verifying" };
const done = {
  ...verifying,
  state: "done",
  log: ["update done: Yuki is on 5e6f53f"],
};
const watching = {
  platform: "web" as const,
  locale: "en-US",
  clock: {},
  storage: { page: "watch" },
  host: { handlers: { reloadAfterUpgrade: true } },
};

test("restart, disconnect, check, done: ask the page once, allow a manual retry", async () => {
  const replies = [
    { body: { ...verifying, phase: "restarting" } },
    { error: "connection reset" },
    { body: verifying },
  ];
  const app = await open(fixture, {
    ...watching,
    network: { "*/upgrade/status": () => replies.shift() ?? { body: done } },
  });
  await app.waitFor("text:Updating Yuki");
  await app.clock!.runFor(650);
  expect(app.shows("text:/Still trying to reconnect/")).toBe(true);
  await app.clock!.runFor(600);
  expect(app.shows("text:Updating Yuki")).toBe(true);
  expect(app.shows("text:/Still trying to reconnect/")).toBe(false);
  expect(app.host.calls().length).toBe(0);
  await app.clock!.runFor(600);
  await app.waitFor("text:Updated to 5e6f53f");
  expect(app.shows("id:upgrade-done-verifying")).toBe(true);
  expect(app.shows("label:Reload")).toBe(false);
  await app.clock!.runFor(1100);
  expect(app.host.calls()).toEqual([
    { name: "reloadAfterUpgrade", data: "u1" },
  ]);
  // Navigation didn't happen. Another poll must neither retry nor hide the instructions.
  await app.clock!.runFor(22000);
  expect(app.host.calls().length).toBe(1);
  expect(app.shows("text:/refresh this tab/")).toBe(true);
  await app.press("label:Reload");
  expect(app.host.calls().length).toBe(2);
});

test("a fresh page reading an old success does not reload", async () => {
  const app = await open(fixture, {
    ...watching,
    network: { "*/upgrade/status": { body: done } },
  });
  await app.waitFor("id:sent");
  await app.clock!.runFor(23000);
  expect(app.shows("id:upgrade-overlay")).toBe(false);
  expect(app.host.calls().length).toBe(0);
});

test("a failed check rolls back, shows why and stays dismissed on the next poll", async () => {
  const rollback = {
    ...verifying,
    phase: "rolling-back",
    failedPhase: "verifying",
  };
  const replies = [verifying, rollback];
  const app = await open(fixture, {
    ...watching,
    network: {
      "*/upgrade/status": () => ({
        body: replies.shift() ?? {
          ...rollback,
          state: "rolled-back",
          error: "it stopped answering /up",
        },
      }),
    },
  });
  await app.waitFor("text:Updating Yuki");
  await app.clock!.runFor(650);
  expect(app.shows("text:/Putting 159c2bc back/")).toBe(true);
  await app.clock!.runFor(600);
  await app.waitFor("text:/went back to 159c2bc/");
  expect(app.shows("id:upgrade-failed-verifying")).toBe(true);
  expect(app.shows("text:it stopped answering /up")).toBe(true);
  await app.press("label:Back to Yuki");
  await app.clock!.runFor(22000);
  expect(app.shows("id:upgrade-overlay")).toBe(false);
  expect(app.host.calls().length).toBe(0);
});

test("a rejected page reload offers browser instructions without changing the host result", async () => {
  const app = await open(fixture, {
    ...watching,
    storage: { page: "overlay", phase: "verifying", state: "done" },
    host: {
      handlers: {
        reloadAfterUpgrade: () => {
          throw new Error("unavailable");
        },
      },
    },
  });
  await app.waitFor("text:Updated to b2c3d4e");
  await app.clock!.runFor(1100);
  expect(app.shows("text:/refresh this tab/")).toBe(true);
  expect(app.shows("id:upgrade-done-verifying")).toBe(true);
  expect(app.shows("label:Reload")).toBe(true);
});

for (const [name, result, title, failed] of [
  [
    "startup failure",
    { state: "rolled-back", phase: "rolling-back", failedPhase: "restarting" },
    "The update to 5e6f53f didn't hold",
    "restarting",
  ],
  [
    "legacy rollback",
    { state: "rolled-back", phase: "rolling-back" },
    "The update to 5e6f53f didn't hold",
    undefined,
  ],
  [
    "rollback failure",
    { state: "broken", phase: "rolling-back", failedPhase: "verifying" },
    "The host needs a hand",
    "verifying",
  ],
  [
    "check failure",
    { state: "failed", phase: "verifying" },
    "Update failed",
    "verifying",
  ],
  [
    "already current",
    { state: "done", phase: "fetching", to: attempt.from },
    "Up to date",
    undefined,
  ],
] as const) {
  test(`${name}: show only the known failure and never reload`, async () => {
    let first = true;
    const app = await open(fixture, {
      ...watching,
      network: {
        "*/upgrade/status": () => {
          const body = first
            ? { ...attempt, state: "running", phase: "fetching" }
            : { ...attempt, ...result };
          first = false;
          return { body };
        },
      },
    });
    await app.waitFor("text:Updating Yuki");
    await app.clock!.runFor(2300);
    expect(app.shows(`text:${title}`)).toBe(true);
    for (const phase of ["restarting", "verifying"]) {
      expect(app.shows(`id:upgrade-failed-${phase}`)).toBe(phase === failed);
    }
    expect(app.shows("id:upgrade-done-verifying")).toBe(false);
    expect(app.host.calls().length).toBe(0);
    await app.press("label:Back to Yuki");
    expect(app.shows("id:upgrade-overlay")).toBe(false);
  });
}

test("an empty status keeps watching for the next update", async () => {
  const replies = [{ status: 204 }, { body: verifying }];
  const app = await open(fixture, {
    ...watching,
    network: { "*/upgrade/status": () => replies.shift() ?? { body: done } },
  });
  await app.waitFor("id:sent");
  expect(app.shows("id:upgrade-overlay")).toBe(false);
  await app.clock!.runFor(20500);
  expect(app.shows("text:Updating Yuki")).toBe(true);
  await app.clock!.runFor(1200);
  expect(app.host.calls().length).toBe(1);
});
