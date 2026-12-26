import { expect, open, test } from "nsh/test";

const entry = "id:market-leader-entry";
const summary = "id:market-line";
const page = "id:market-watch-page";
const toggle = "label:Toggle chart operation";

function leader(enabled: boolean, width = 1440, stream = false) {
  return open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    width,
    height: 900,
    locale: "en-US",
    urlScheme: `yuki://fixture/direct-project-single-leader-global-home-bound-leader-panel${enabled ? "-market" : ""}${stream ? "-stream" : ""}/`,
  });
}

test("the global Leader stays free of market controls and calls on an old host", async () => {
  const app = await leader(false);
  await app.waitFor("id:leader-tasks");
  expect(app.shows(entry)).toBe(false);
  expect(app.texts().join(" ")).not.toContain("call:marketWatch.");
  app.dispose();
});

test("hiding the Leader panel releases its stream and showing it resumes the selected symbol", async () => {
  const app = await leader(true, 1440, true);
  const watches = () =>
    app
      .texts()
      .join("\n")
      .split("\n")
      .filter((call) => call.startsWith("call:marketWatch.watch "));
  const start = 'call:marketWatch.watch {"symbols":["BTCUSDT"]}';
  const stop = 'call:marketWatch.watch {"symbols":[]}';
  await app.waitFor(summary);
  await app.waitUntil(() => watches().length > 0);
  await app.press("label:Hide panel");
  await app.waitUntil(() => watches().includes(stop));
  expect(app.shows(entry)).toBe(false);
  await app.press("label:Show panel");
  await app.waitFor(summary);
  await app.waitUntil(() => watches().length >= 3);
  expect(watches()).toEqual([start, stop, start]);
  app.dispose();
});

test("the Leader quote opens Markets over the conversation and follows live operation changes", async () => {
  const app = await leader(true);
  await app.waitFor(`${summary} >> text:105.25`);
  expect(app.shows("id:desktop-sidebar >> label:Markets")).toBe(false);
  expect(app.shows(page)).toBe(false);
  await app.type("id:editor", "Keep this draft");
  await app.press(entry);
  await app.waitFor(page);
  await app.waitFor("id:market-symbol-ETHUSDT");
  expect(app.shows("id:market-add")).toBe(false);
  expect(app.shows("id:market-remove-ETHUSDT")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(page));
  await app.waitFor(summary);
  expect(app.texts().join(" ")).toContain("Keep this draft");
  await app.press(toggle);
  await app.waitUntil(() => !app.shows(entry));
  expect(app.shows("id:leader-tasks")).toBe(true);
  await app.press(toggle);
  await app.waitFor(`${summary} >> text:105.25`);
  app.dispose();
});

test("phone users open Markets from the global Leader's conversation info", async () => {
  const app = await leader(true, 390);
  await app.waitFor("label:Conversation info");
  await app.press("label:Conversation info");
  await app.waitFor(entry);
  await app.press(entry);
  await app.waitFor(page);
  await app.waitUntil(() => (app.layout(page)?.height ?? 0) > 800);
  expect(app.layout(page)?.width).toBe(390);
  expect(app.layout("id:market-symbol-ETHUSDT")?.clipped).toBe(false);
  app.dispose();
});
