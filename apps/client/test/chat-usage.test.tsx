import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/chat-usage.tsx";

test("composer status bar scopes usage to the active agent and resets when switching to an agent with no usage yet", async () => {
  const desktop = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await desktop.waitFor("id:composer-metric-usage");
  const adaTexts = desktop.texts();
  expect(adaTexts).toContain("98.0K tok · $0.4150 · Cache 76%");
  expect(desktop.shows("id:composer-metric-context")).toBe(true);
  expect(desktop.shows("id:composer-metric-context >> text:32%")).toBe(false);
  expect(
    desktop.shows(
      "id:composer-metric-context >> label:Context 32% · 64.0K / 200.0K tokens",
    ),
  ).toBe(true);
  // Old multi-member cumulative sum is never duplicated in the right sidebar or composer.
  expect(adaTexts).not.toContain("Chat cumulative");
  expect(adaTexts.join(" ")).not.toContain("110.0K tok");

  // Switching to Bo shows only Bo's own usage and context.
  await desktop.press("label:Use Bo");
  await desktop.waitUntil(() =>
    desktop.shows("id:composer-metric-usage >> text:12.0K tok"),
  );
  expect(
    desktop.shows(
      "id:composer-metric-context >> label:Context 10% · 10.0K / 100.0K tokens",
    ),
  ).toBe(true);
  expect(desktop.texts().join(" ")).not.toContain("98.0K tok");

  // Switching to Cy (no usage in this chat yet) clears the previous agent's usage.
  await desktop.press("label:Use Cy");
  await desktop.waitUntil(() => !desktop.shows("id:composer-metric-usage"));
  expect(desktop.shows("id:composer-metric-context")).toBe(false);
});

test("phone folds cost and cache hit rate in composer bar and keeps conversation info sheet clean", async () => {
  const phone = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
  });
  await phone.waitFor("id:composer-metric-usage");
  expect(phone.shows("id:composer-metric-usage >> text:98.0K tok")).toBe(true);
  expect(phone.shows("id:composer-metric-usage >> text:Cache")).toBe(false);
  expect(phone.shows("id:composer-metric-context")).toBe(true);
  expect(phone.shows("id:composer-metric-context >> text:32%")).toBe(false);
  expect(
    phone.shows(
      "id:composer-metric-context >> label:Context 32% · 64.0K / 200.0K tokens",
    ),
  ).toBe(true);
  expect(phone.texts()).not.toContain("Chat cumulative");
  expect(phone.shows("id:info-member-ada")).toBe(true);
  expect(phone.shows("id:info-member-bo")).toBe(false);
});
