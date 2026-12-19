import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/usage-settings.tsx";

test("Settings › Usage links range, include cache reads toggle, cross-filters, and custom pricing on desktop", async () => {
  const app = await open(fixture, {
    width: 768,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("text:Overview");

  // Default 7d range shows combined 7d tokens (220.0k), partial cost ($0.4700+), unpriced banner, and both agents.
  const initialTexts = app.texts();
  expect(initialTexts).toContain("220.0k");
  expect(initialTexts).toContain("$0.4700+");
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

  // Switching to Today links KPIs AND agent list (only Ada ran today: 110.0k, $0.3500, no Bo).
  await app.press("label:Today");
  await app.waitFor("text:110.0k");
  expect(app.texts()).toContain("$0.3500");
  expect(app.texts()).not.toContain("220.0k");

  // Toggling Include cache reads off updates headline from 110.0k -> 35.0k (excluding 75k cacheRead).
  await app.press("label:Include cache reads");
  await app.waitFor("text:35.0k");
  await app.press("label:Include cache reads");
  await app.waitFor("text:110.0k");

  // Switching back to 7d and clicking Ada filters models/providers and displays filter chip.
  await app.press("label:7 days");
  await app.waitFor("text:220.0k");
  await app.press("label:Ada");
  await app.waitFor("text:Agent: Ada");
  expect(app.texts()).toContain("110.0k");

  // Clear filter chip restores full 7d view.
  await app.press("label:Remove Agent: Ada");
  await app.waitFor("text:220.0k");

  // Switching to 14 days includes the 10-day-old 50k bucket -> 270.0k!
  await app.press("label:14 days");
  await app.waitFor("text:270.0k");

  // Refresh pricing calls host operation and shows updated catalog count.
  await app.press("label:Refresh pricing");
  await app.waitFor("text:Pricing updated (425 models)");
});

test("Settings › Usage renders cleanly on phone and saves custom model price", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("text:220.0k");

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
