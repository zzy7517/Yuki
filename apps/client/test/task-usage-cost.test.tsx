import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-usage-cost.tsx";

test("multi-round non-parent task preserves cost, unpriced +, and cache hit rate across desktop, tablet, and phone", async () => {
  // Desktop
  const desktop = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await desktop.waitFor("text:Usage");
  const dTexts = desktop.texts();
  expect(dTexts).toContain("130.0k");
  expect(dTexts).toContain("$0.4200+");
  expect(dTexts).toContain("80%");
  expect(dTexts).toContain("Cost");
  expect(dTexts).toContain("$0.2400");
  expect(dTexts).toContain("$0.1800");
  expect(dTexts).toContain("Unpriced");
  expect(dTexts.join(" ")).toContain(
    "6 req · Subagents included · 20,500 tok · $0.0500",
  );

  // Tablet
  const tablet = await open(fixture, {
    width: 900,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await tablet.waitFor("text:$0.4200+");
  expect(tablet.texts()).toContain("80%");

  // Phone
  const phone = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
  });
  await phone.waitFor("text:130.0k tok");
  expect(phone.texts().join(" ")).toContain("$0.4200+");
  expect(phone.texts().join(" ")).toContain("80% cache");
});
