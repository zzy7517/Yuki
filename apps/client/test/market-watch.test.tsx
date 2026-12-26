import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/market-watch.tsx";
const prefs = "yuki.market-watch.http://example.invalid";
const all = "text:watch=BTCUSDT,ETHUSDT,SOLUSDT";
const viewport = {
  platform: "web",
  width: 1280,
  height: 900,
  locale: "en-US",
} as const;

test("switching symbols and intervals changes the candles and restores the selection on reopen", async () => {
  const app = await open(fixture, viewport);
  await app.waitFor("text:O 102");
  await app.press("id:market-symbol-ETHUSDT");
  await app.waitFor("text:O 202");
  await app.press("label:1H");
  await app.waitFor("text:O 212");
  expect(app.shows("text:O 202")).toBe(false);
  await app.waitUntil(() => app.storage()[prefs]?.includes("1H") === true);
  const storage = app.storage();
  app.dispose();

  const restored = await open(fixture, { ...viewport, storage });
  await restored.waitFor("text:O 212");
  await restored.press("id:market-remove-ETHUSDT");
  await restored.waitFor("text:watch=BTCUSDT,SOLUSDT");
  expect(restored.shows("id:market-symbol-ETHUSDT")).toBe(false);
  await restored.press("id:market-add");
  await restored.type("label:Search contracts", "xrp");
  await restored.waitFor("id:market-result-XRPUSDT");
  await restored.press("id:market-result-XRPUSDT");
  await restored.waitFor("text:O 412");
  expect(restored.shows("label:Search contracts")).toBe(false);
  expect(restored.shows("id:market-symbol-XRPUSDT")).toBe(true);
  restored.dispose();
});

test("a delayed chart cannot replace the next selection", async () => {
  const app = await open(fixture, {
    ...viewport,
    urlScheme: "yuki://fixture/slow-bars",
  });
  await app.waitFor("text:Loading chart…");
  await app.press("id:market-symbol-ETHUSDT");
  await app.waitFor("text:O 202");
  await app.press("label:Release snapshot");
  await app.waitFor("text:BTC request finished");
  expect(app.shows("text:O 102")).toBe(false);
  expect(app.shows("text:O 202")).toBe(true);
  app.dispose();
});

test("a streamed quote survives the older snapshot that fills the rest of the list", async () => {
  const app = await open(fixture, {
    ...viewport,
    urlScheme: "yuki://fixture/hold",
  });
  await app.waitFor(all);
  await app.press("label:Push quote");
  await app.waitFor("text:107.75");
  await app.press("label:Release snapshot");
  await app.waitFor("text:-2.50%");
  expect(app.shows("text:107.75")).toBe(true);
  app.dispose();
});

test("the sidebar watches just the selected symbol and respects opting out", async () => {
  const app = await open(fixture, viewport);
  await app.waitFor(all);
  await app.press("id:market-symbol-ETHUSDT");
  await app.press("label:Switch view");
  await app.waitFor("text:watch=ETHUSDT");
  await app.waitFor("id:market-line >> text:-2.50%");
  expect(app.shows("text:stops=0")).toBe(true);
  await app.press("label:Switch view");
  await app.waitFor(all);
  await app.press("id:market-sidebar-toggle");
  await app.press("label:Switch view");
  await app.waitUntil(() => app.texts().includes("watch="));
  expect(app.shows("text:stops=1")).toBe(true);
  expect(app.shows("id:market-line")).toBe(false);
  app.dispose();
});

test("an old contract snapshot stays out of the Leader quote until a fresh tick arrives", async () => {
  const app = await open(fixture, {
    ...viewport,
    urlScheme: "yuki://fixture/stale",
  });
  await app.waitFor("text:Quotes delayed");
  await app.press("label:Switch view");
  await app.waitFor("id:market-line >> text:Quotes delayed");
  expect(app.shows("id:market-line >> text:102")).toBe(false);
  await app.press("label:Push quote");
  await app.waitFor("id:market-line >> text:107.75");
  app.dispose();
});

test("an empty watchlist remains empty and can be repopulated from contract search", async () => {
  const app = await open(fixture, viewport);
  await app.waitFor(all);
  for (const symbol of ["ETHUSDT", "SOLUSDT", "BTCUSDT"])
    await app.press("id:market-remove-" + symbol);
  await app.waitFor("text:Add a symbol to start watching prices");
  await app.waitUntil(
    () => app.storage()[prefs]?.includes('"symbols":[]') === true,
  );
  const storage = app.storage();
  app.dispose();
  const restored = await open(fixture, { ...viewport, storage });
  await restored.waitFor("text:Add a symbol to start watching prices");
  await restored.press("id:market-add");
  await restored.type("label:Search contracts", "btc");
  await restored.press("id:market-result-BTCUSDT");
  await restored.waitFor("text:watch=BTCUSDT");
  await restored.waitFor("id:market-chart");
  restored.dispose();
});

test("manual refresh recovers quotes and candles after independent failures", async () => {
  const app = await open(fixture, {
    ...viewport,
    urlScheme: "yuki://fixture/error",
  });
  await app.waitFor("text:Quotes delayed");
  await app.waitFor("text:Couldn’t update the chart");
  expect(app.shows("id:market-chart")).toBe(false);
  await app.press("id:market-refresh");
  await app.waitFor("text:O 102");
  await app.waitFor("text:+1.25%");
  expect(app.shows("text:Quotes delayed")).toBe(false);
  expect(app.shows("text:Couldn’t update the chart")).toBe(false);
  app.dispose();
});
