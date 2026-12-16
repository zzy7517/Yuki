import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/chat-usage.tsx";

test("chat members sidebar separates current context from cumulative spend with cost and cache hit rate", async () => {
  const desktop = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await desktop.waitFor("text:Chat cumulative");
  const dTexts = desktop.texts();
  expect(dTexts).toContain("110.0k tok · $0.4150+ · 76% cache");
  expect(dTexts).toContain("Context");
  expect(dTexts).toContain("32%");
  expect(dTexts).toContain("10%");
  expect(dTexts.join(" ")).toContain("Spent 98.0k tok · $0.4150 · 76% cache");
  expect(dTexts.join(" ")).toContain("Spent 12.0k tok · 1 unpriced");
});

test("phone conversation info shows chat cumulative total and per-member spend alongside context", async () => {
  const phone = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
  });
  await phone.waitFor("text:Chat cumulative");
  const pTexts = phone.texts();
  expect(pTexts).toContain("110.0k tok · $0.4150+ · 76% cache");
  expect(pTexts).toContain("Idle · 32%");
  expect(pTexts).toContain("Idle · 10%");
  expect(pTexts).toContain("Spent 98.0k tok · $0.4150 · 76% cache");
  expect(pTexts).toContain("Spent 12.0k tok · 1 unpriced");
});

test("a single member has one bill, context and no empty plan or action menu", async () => {
  const app = await open(fixture, { width: 834, height: 900, locale: "en-US" });
  await app.waitFor("text:Chat cumulative");
  expect(app.texts()).toContain("32%");
  expect(app.texts().join(" ")).not.toContain("Spent ");
  expect(app.texts()).not.toContain("Steps 0/0");
  expect(app.shows("label:Inspect")).toBe(false);
  expect(app.shows("label:Actions for Ada")).toBe(false);
});
