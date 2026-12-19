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
  expect(app.texts()).toContain(
    "Gemini 0% 5h · 42% wk  |  Claude/GPT 0% 5h · 0% wk",
  );
  expect(app.texts()).toContain("Cursor Models 17%  |  Other Models 3%");
  expect(app.texts()).toContain("--");
  expect(app.texts()).toContain("12% 5h · 28% wk");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:Gemini 0% 5h · 45% wk  |  Claude/GPT 0% 5h · 0% wk");
});
test("compact readings open actual reset times and keep the composer available", async () => {
  const app = await workspace(390);
  await app.waitFor("text:42%");
  expect(app.shows("id:eta-editor")).toBe(true);
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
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
  await app.press("label:Settings");
  await app.waitFor("label:Usage");
  await app.press("label:Usage");
  await app.waitFor("label:Use Magpie");
  await app.press("label:Use Magpie");
  await app.waitUntil(
    () => app.accessibility("label:Use Magpie")?.checked === "true",
  );
});
