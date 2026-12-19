import { expect, open, test } from "nsh/test";
function workspace(width: number, offline = false) {
  return open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width,
    height: 820,
    urlScheme: `eta://fixture/leader/quota${offline ? "-offline" : ""}/?conversation=main-site`,
  });
}
test("the bottom strip separates both pools from independent accounts and refreshes", async () => {
  const app = await workspace(1440);
  await app.waitFor("id:subscription-bar");
  expect(app.texts()).toContain("Gemini wk");
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("Claude/GPT");
  expect(app.texts()).toContain("Cursor Models Billing cycle");
  expect(app.texts()).toContain("17%");
  expect(app.texts()).toContain("--");
  expect(app.texts()).toContain("28%");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:45%");
  await app.press("text:17%");
  await app.waitFor("text:Other Models");
  expect(app.texts()).toContain("3%");
});
test("switching chats and tasks on one machine keeps the same subscription", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1440,
    height: 820,
    urlScheme:
      "eta://fixture/quota-log-direct-project-single-leader/?conversation=main-site",
  });
  await app.waitFor("text:42%");
  const sidebar = "id:desktop-sidebar >> label:";
  await app.press(sidebar + "Expand site");
  for (const target of [
    "Pricing page",
    "#480 Ship the header",
    "#481 Price the page",
    "Pricing page",
  ]) {
    await app.press(sidebar + target);
    expect(app.texts()).toContain("42%");
    expect(app.texts()).toContain("refreshes:1");
  }
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:45%");
  expect(app.texts()).toContain("refreshes:2");
});
test("compact readings open actual reset times and keep the composer available", async () => {
  const app = await workspace(390);
  await app.waitFor("text:42%");
  expect(app.shows("id:eta-editor")).toBe(true);
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
  expect(app.texts()).toContain("Claude/GPT");
  expect(app.texts()).toContain("Resets");
  await app.press("text:5h >> nth=0");
  expect(app.texts().some((t) => t.startsWith("Resets "))).toBe(true);
  expect(app.texts()).toContain("0%");
});
test("offline the strip keeps its last sample and marks it offline", async () => {
  const app = await workspace(390, true);
  await app.waitFor("text:Offline");
  expect(app.texts()).toContain("42%");
});

test("the usage settings switch reflects the host's Magpie preference", async () => {
  const app = await workspace(1440);
  await app.waitFor("id:subscription-bar");
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
  await app.press("label:Settings");
  await app.waitFor("label:Usage");
  await app.press("label:Usage");
  await app.waitFor("label:Use Magpie");
  await app.press("label:Add custom price");
  await app.waitFor("text:Custom model price");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Custom model price"));
  await app.press("label:Use Magpie");
  await app.waitUntil(
    () => app.accessibility("label:Use Magpie")?.checked === "true",
  );
});

test("a delayed refresh stays with its machine and login, including expired and full windows", async () => {
  const app = await open("./fixtures/subscription-switch.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
  });
  await app.waitFor("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.press("label:Switch machine");
  await app.waitFor("text:100%");
  expect(app.texts()).not.toContain("42%");
  await app.press("label:Reject old");
  await app.press("text:100%");
  await app.waitFor("text:Expired");
  expect(app.texts().some((t) => t.includes("Last reading"))).toBe(true);
  expect(app.texts()).toContain("0%");
  expect(app.texts()).not.toContain("45%");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Expired"));
  await app.press("label:Refresh subscription usage");
  await app.press("label:Switch login");
  await app.press("label:Reject old");
  await app.waitFor("text:requests:5");
  expect(app.texts()).not.toContain("100%");
  expect(app.texts()).not.toContain("Could not refresh usage");
  await app.press("label:Switch machine");
  await app.waitFor("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.press("label:Reject old");
  await app.waitFor("text:Could not refresh usage");
  expect(app.texts()).toContain("42%");
});
