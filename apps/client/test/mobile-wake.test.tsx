import { expectPresent } from "../../../test/expect-present";
import { expect, open, type App, type Clock } from "nsh/test";
import { manualClock, test } from "./async-test";

// A phone that went to the background and came back: the workspace, once the app has been
// online, is not replaced by the connection page — the socket dropped, the retries gave up, the
// app woke up and reconnected, and what the user had open is still behind it. Only a cold start,
// or the user asking for another host, goes back to the connection page.

const fixture = "./fixtures/mobile-wake.tsx";

async function started() {
  return open(fixture, { width: 390, height: 844, locale: "en-US", clock: {} });
}

async function pairedPhone(): Promise<{ app: App; clock: Clock }> {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "android",
    clock: {},
  });
  await app.press("Greet");
  return { app, clock: manualClock(app) };
}

test("a silent relay is replaced promptly on foreground without clearing the list", async () => {
  const { app, clock } = await pairedPhone();
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await clock.runFor(4900);
  expect(app.shows("text:Attempts 1")).toBe(true);
  await clock.runFor(800);
  expect(app.shows("text:Attempts 2")).toBe(true);
  expect(app.shows("text:List retained")).toBe(true);
});

test("going offline stops relay retries and a new route reconnects immediately", async () => {
  const { app, clock } = await pairedPhone();
  await app.press("Drop");
  await app.setNetworkState({ kind: "none" });
  await clock.runFor(60_000);
  expect(app.shows("text:Attempts 1")).toBe(true);
  await app.setNetworkState({ kind: "wifi" });
  expect(app.shows("text:Attempts 2")).toBe(true);
  await app.press("Greet");
  await app.setNetworkState({ kind: "cellular" });
  await clock.runFor(5600);
  expect(app.shows("text:Attempts 3")).toBe(true);
});

test("a foreground phone keeps looking for the relay after five failures", async () => {
  const { app, clock } = await pairedPhone();
  await app.press("Drop");
  for (const delay of [500, 700, 1000, 1000, 2000]) {
    await clock.runFor(delay);
    await app.press("Drop");
  }
  await clock.runFor(3100);
  expect(app.shows("text:Attempts 7")).toBe(true);
  expect(app.shows("text:Paused no")).toBe(true);
  await app.press("Greet");
  await app.press("Drop");
  await clock.runFor(550);
  expect(app.shows("text:Attempts 8")).toBe(true);
});

test("background relay retries rest until foreground and resume on the same workspace", async () => {
  const { app, clock } = await pairedPhone();
  await app.setLifecycle("background");
  await clock.runFor(150_000);
  expect(app.shows("text:Paused yes")).toBe(true);
  expect(app.shows("text:Attempts 6")).toBe(true);
  await app.setLifecycle("active");
  expect(app.shows("text:Attempts 7")).toBe(true);
  expect(app.shows("text:Paused no")).toBe(true);
  expect(app.shows("text:List retained")).toBe(true);
});

test("a cold start is the connection page", async () => {
  const app = await started();
  expect(app.shows("text:Connection")).toBe(true);
  expect(app.shows("text:Workspace")).toBe(false);
});

test("after the host answers, the workspace is what is shown", async () => {
  const app = await started();
  await app.press("Greet");
  expect(app.shows("text:Workspace")).toBe(true);
  expect(app.shows("text:Connection")).toBe(false);
});

test("the retries giving up does not throw the workspace away", async () => {
  const app = await started();
  await app.press("Greet");
  await app.press("Drop");
  await expectPresent(app.clock).runFor(120_000);
  expect(app.shows("text:Paused yes")).toBe(true);
  expect(app.shows("text:Workspace")).toBe(true);
});

test("waking up and reconnecting keeps the workspace on screen", async () => {
  const app = await started();
  await app.press("Greet");
  await app.press("Drop");
  await expectPresent(app.clock).runFor(120_000);
  await app.press("Wake");
  // The wire starts over, so the app is not connected at this instant.
  expect(app.shows("text:Workspace")).toBe(true);
});

test("asking for another host goes back to the connection page", async () => {
  const app = await started();
  await app.press("Greet");
  await app.press("Switch host");
  expect(app.shows("text:Connection")).toBe(true);
});

for (const platform of [
  "android",
  "ios",
  "web",
  "windows",
  "macos",
  "linux",
] as const) {
  test(`paired ${platform} uses the same foreground retries and pauses offline`, async () => {
    const app = await open(fixture, {
      platform,
      clock: {},
      width: 900,
      height: 700,
      urlScheme: "yuki://fixture/relay",
    });
    const clock = manualClock(app);
    await app.press("Greet");
    await app.press("Drop");
    for (const delay of [500, 700, 1000, 1000, 2000, 3000]) {
      await clock.runFor(delay);
      await app.press("Drop");
    }
    expect(app.shows("text:Attempts 7")).toBe(true);
    await app.setNetworkState({ kind: "none" });
    await clock.runFor(30_000);
    expect(app.shows("text:Attempts 7")).toBe(true);
    await app.setNetworkState({ kind: "wifi" });
    expect(app.shows("text:Attempts 8")).toBe(true);
    expect(app.shows("text:List retained")).toBe(true);
  });
}

test("SSH keeps the shared retry schedule even without a public network signal", async () => {
  const app = await open(fixture, {
    platform: "macos",
    clock: {},
    width: 900,
    height: 700,
    urlScheme: "yuki://fixture/ssh",
  });
  const clock = manualClock(app);
  await app.press("Greet");
  await app.setNetworkState({ kind: "none" });
  await app.press("Drop");
  for (const delay of [500, 700, 1000, 1000, 2000, 3000]) {
    await clock.runFor(delay);
    await app.press("Drop");
  }
  expect(app.shows("text:Attempts 7")).toBe(true);
  expect(app.shows("text:List retained")).toBe(true);
});

test("revocation stays paused across network and foreground changes until explicit retry", async () => {
  const { app, clock } = await pairedPhone();
  await app.press("Revoke");
  expect(app.shows("text:Paused yes")).toBe(true);
  await app.setNetworkState({ kind: "cellular" });
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await clock.runFor(60_000);
  expect(app.shows("text:Attempts 1")).toBe(true);
  await app.press("Retry");
  expect(app.shows("text:Attempts 2")).toBe(true);
  expect(app.shows("text:List retained")).toBe(true);
});

test("SSH has time to fail over and complete relay hello without extending heartbeat", async () => {
  const app = await open(fixture, {
    platform: "macos",
    clock: {},
    width: 900,
    height: 700,
    urlScheme: "yuki://fixture/ssh",
  });
  const clock = manualClock(app);
  await clock.runFor(21_000);
  expect(app.shows("text:Attempts 1")).toBe(true);
  await app.press("Greet");
  await clock.runFor(25_500);
  expect(app.shows("text:Attempts 2")).toBe(true);
});
