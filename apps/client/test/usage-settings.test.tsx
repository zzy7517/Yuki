import { test } from "./async-test";
import { expect, open } from "nsh/test";
import { FIXED_USAGE_NOW } from "./fixtures/usage-settings";

const fixture = "./fixtures/usage-settings.tsx";

function openUsage(options: {
  width: number;
  height: number;
  locale?: "en-US" | "zh-CN";
  platform?: "web";
  urlScheme?: string;
  time?: number;
}) {
  return open(fixture, {
    width: options.width,
    height: options.height,
    locale: options.locale ?? "en-US",
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.urlScheme !== undefined && options.urlScheme !== ""
      ? { urlScheme: options.urlScheme }
      : {}),
    clock: { time: options.time ?? FIXED_USAGE_NOW },
  });
}

test("Settings › Usage links range, include cache reads toggle, cross-filters, and custom pricing on desktop", async () => {
  const app = await openUsage({
    width: 768,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("text:Overview");

  // Default 7d range shows combined 7d tokens (220.0k), partial cost ($0.4700+), Donut token mix,
  // stacked trends, unpriced banner, and both agents.
  const initialTexts = app.texts();
  expect(initialTexts).toContain("220.0k");
  expect(initialTexts).toContain("$0.4700+");
  expect(initialTexts).toContain("Usage activity");
  expect(initialTexts).toContain("Token mix");
  expect(initialTexts).toContain("Usage by model");
  expect(initialTexts).toContain("Usage by agent");
  expect(initialTexts).toContain("1 unpriced model(s)");
  expect(initialTexts).toContain("local-ft-model");
  expect(initialTexts).toContain("Ada");
  expect(initialTexts).toContain("Bo");

  await app.press("label:By model");
  await app.waitFor("text:claude-opus-5");
  await app.press("label:Cost");
  await app.waitFor("text:Cost ↓");
  await app.press("label:By provider");
  await app.waitFor("label:zhipuai");
  await app.press("label:zhipuai");
  await app.waitFor("text:Provider: zhipuai");
  await app.press("label:Remove Provider: zhipuai");
  await app.press("label:Tokens");
  await app.press("label:By agent");

  // Switching to 24h links KPIs, 24h bar matrix, Donut ring, AND agent list (only Ada ran today: 110.0k, $0.3500).
  await app.press("label:24h");
  await app.waitFor("text:110.0k");
  await app.waitFor("text:$0.3500");
  expect(app.texts()).toContain("Hourly breakdown in local time");
  expect(app.texts()).not.toContain("220.0k");

  // Clicking today's active 24h bar opens the inline Day breakdown drawer, and switching to 7d closes it.
  await app.press(String.raw`label:/2026-11-27 19:00.*110\.0k/`);
  await app.waitFor("label:Day breakdown");

  // Toggling Include cache reads off updates headline from 110.0k -> 35.0k (excluding 75k cacheRead).
  await app.press("label:Include cache reads");
  await app.waitFor("text:35.0k");
  await app.press("label:Include cache reads");
  await app.waitFor("text:110.0k");

  // Switching back to 7d closes the 24h day drawer and switches to the 7x24 dot bubble matrix.
  await app.press("label:7d");
  await app.waitFor("text:220.0k");
  expect(app.shows("label:Day breakdown")).toBe(false);
  expect(app.texts()).toContain("7×24 hourly rhythm in local time");
  // Clicking an active dot in 7x24 matrix opens the inline Day breakdown drawer for that day.
  await app.press(String.raw`label:/2026-11-25.*100\.0k/`);
  await app.waitFor("label:Day breakdown");
  // Switching to Cost while the drawer is open keeps unpriced models as "—" (never "$0.00+").
  await app.press("label:Cost");
  await app.waitFor("text:Cost ↓");
  expect(app.texts()).not.toContain("$0.00+");
  await app.press("label:Tokens");
  await app.press("label:Close day breakdown");
  await app.waitUntil(() => !app.shows("label:Day breakdown"));
  await app.press("label:Ada");
  await app.waitFor("text:Agent: Ada");
  expect(app.texts()).toContain("110.0k");

  // Clear filter chip restores full 7d view.
  await app.press("label:Remove Agent: Ada");
  await app.waitFor("text:220.0k");

  // Switching to 14d switches Activity Card to the 65-day calendar heatmap and includes the 10-day-old 50k bucket -> 270.0k!
  await app.press("label:14d");
  await app.waitFor("text:270.0k");
  expect(app.texts()).toContain(
    "65-day calendar heatmap · highlighted within range",
  );
  // Clicking today's calendar cell opens the inline Day breakdown drawer with RankedBars.
  await app.press(String.raw`label:/2026-11-27.*110\.0k/`);
  await app.waitFor("label:Day breakdown");
  expect(app.texts()).toContain("110.0k");
  // Switching 14d -> 30d shares the calendar grid and preserves the open day breakdown drawer.
  await app.press("label:30d");
  await app.waitFor("label:Day breakdown");
  // Closing the day breakdown drawer removes it cleanly.
  await app.press("label:Close day breakdown");
  await app.waitUntil(() => !app.shows("label:Day breakdown"));

  // Refresh pricing calls host operation and shows updated catalog count.
  await app.press("label:Refresh pricing");
  await app.waitFor("text:Pricing updated (425 models)");
});

test("Settings › Usage renders cleanly on phone and saves custom model price", async () => {
  const app = await openUsage({
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("text:220.0k");

  expect(app.layout("label:Cost")?.clipped).toBe(false);
  // Open Set price dialog for unpriced model from the warning banner
  await app.press("label:Set price >> nth=0");
  await app.waitFor("text:Custom model price");
  await app.type("label:Input ($ / 1M)", "2");
  await app.type("label:Output ($ / 1M)", "8");
  await app.press("label:Save price");
  await app.waitFor("text:Custom price saved");
  // Unpriced warning disappears and historical cost updates immediately!
  expect(app.texts()).not.toContain("1 unpriced model(s)");
  expect(app.texts()).toContain("Custom prices");
});

for (const width of [1440, 834, 390]) {
  test(`Host selection filters usage and agents together at ${width}`, async () => {
    const app = await openUsage({
      width,
      height: 900,
      locale: "en-US",
      urlScheme: "yuki://fixture/machines",
    });
    await app.waitFor("text:220.0k");
    expect(app.shows("label:View hosts")).toBe(true);
    await app.press("label:Ada");
    await app.waitFor("text:Agent: Ada");
    await app.press("role:tab[devbox]");
    await app.waitFor("text:$0.1200+");
    expect(app.texts()).not.toContain("Agent: Ada");
    expect(app.texts()).not.toContain("Ada");
    expect(app.texts()).toContain("Bo");
    expect(app.texts()).toContain("local-ft-model");
    if (width === 390) {
      await app.press("label:Back");
    }
    await app.press("label:Agents");
    await app.waitFor("label:Bo");
    expect(app.shows("label:Ada")).toBe(false);
    await app.press("role:tab[studio]");
    await app.waitFor("label:Ada");
    expect(app.shows("label:Bo")).toBe(false);
    if (width === 390) {
      await app.press("label:Back");
    }
    await app.press("label:Usage");
    await app.waitFor("text:$0.3500");
    expect(app.texts()).not.toContain("local-ft-model");
    await app.press("role:tab[All hosts]");
    await app.waitFor("text:220.0k");
    app.dispose();
  });
}

test("a legacy usage total is never attributed to a single host", async () => {
  const app = await openUsage({
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines-legacy",
  });
  await app.waitFor("text:110.0k");
  expect(app.texts()).toContain("Daily summary from host history");
  expect(app.texts()).toContain(
    "Hourly trend breakdown requires a newer host version",
  );
  await app.press("role:tab[devbox]");
  await app.waitFor("text:Select All hosts to view usage on this version");
  expect(app.texts()).not.toContain("110.0k");
});

test("Leader settings stay global when usage is filtered by host", async () => {
  const app = await openUsage({
    width: 390,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines-runtime-mode",
  });
  await app.press("role:tab[devbox]");
  await app.press("label:Back");
  await app.press("label:Leader");
  await app.waitFor("text:Default Leader");
  expect(app.shows("label:View hosts")).toBe(false);
  await app.press("label:Back");
  await app.press("label:Usage");
  await app.waitFor("text:$0.1200+");
});

const request = (app: Awaited<ReturnType<typeof open>>, method: string) => {
  const line = app
    .texts()
    .flatMap((item) => item.split("\n"))
    .find((item) => item.startsWith(`${method} `));
  return JSON.parse(line?.slice(method.length + 1) ?? "null");
};

test("the model ranking edits the saved price behind a provider alias", async () => {
  const app = await openUsage({
    width: 1280,
    height: 1200,
    urlScheme: "yuki://fixture/alias-writes",
  });
  try {
    await app.press("label:By model");
    await app.waitFor("text:claude-opus-5");
    // One edit action in the ranking and one in the saved price list.
    expect(app.count("label:Edit price")).toBe(2);
    await app.press("label:Edit price >> nth=0");
    await app.press("label:Save price");
    expect(request(app, "usage.setCustomPrice")).toEqual({
      provider: "anthropic",
      model: "Claude-Opus-5",
      input: 7,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    });
  } finally {
    app.dispose();
  }
});

test("filtered usage writes global prices and only changes the chosen Magpie machine", async () => {
  const app = await openUsage({
    width: 1280,
    height: 1200,
    urlScheme: "yuki://fixture/machines-writes",
  });
  await app.waitFor("text:Prices apply to all hosts");
  await app.press("role:tab[devbox]");
  expect(app.count("label:Use Magpie")).toBe(1);
  await app.press("label:Use Magpie");
  expect(request(app, "subscription.setMagpie")).toEqual({
    machineId: "remote",
    enabled: true,
  });
  await app.press("label:Set price >> nth=0");
  await app.waitFor("text:/Prices apply to all hosts.*recalculate/");
  await app.type("label:Input ($ / 1M)", "2");
  await app.type("label:Output ($ / 1M)", "8");
  await app.press("label:Save price");
  await app.waitFor("text:Custom price saved");
  expect(request(app, "usage.setCustomPrice")).toEqual({
    provider: "custom",
    model: "local-ft-model",
    input: 2,
    output: 8,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
  });
  app.dispose();
});

test("the new agent uses Runs on without changing the roster filter", async () => {
  const app = await openUsage({
    width: 1280,
    height: 900,
    urlScheme: "yuki://fixture/machines-writes",
  });
  await app.press("label:Agents");
  await app.press("role:tab[devbox]");
  await app.press("label:New");
  await app.waitFor("label:Runs on >> text:devbox");
  await app.press("label:Runs on");
  await app.press("role:menuitemradio[studio]");
  await app.type("label:Name", "New agent");
  await app.press("label:Next");
  await app.press("label:Create");
  await app.waitUntil(() => !app.shows("label:Runs on"));
  expect(request(app, "agents.create").machineId).toBe("local");
  expect(app.accessibility("role:tab[devbox]")?.selected).toBe(true);
  expect(app.shows("label:Bo")).toBe(true);
  app.dispose();
});
