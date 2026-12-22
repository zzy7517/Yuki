import { expect, open, test } from "nsh/test";

test("Modal opens and closes via Close button", async () => {
  const app = await open("./fixtures/ui-dialog.tsx", {
    width: 800,
    height: 600,
    locale: "en-US",
  });
  expect(app.shows("text:Dialog body")).toBe(false);
  await app.press("Open modal");
  expect(app.shows("text:Dialog body")).toBe(true);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Dialog body"));
});

test("Modal recovers interactivity when onClose keeps it mounted", async () => {
  const app = await open("./fixtures/ui-dialog.tsx", {
    width: 800,
    height: 600,
    locale: "en-US",
  });
  await app.press("Open guarded modal");
  await app.waitFor("text:Clicks: 0");
  // First Close is rejected by onClose; the modal stays mounted and must remain interactive.
  await app.press("label:Close");
  await app.wait(200);
  expect(app.shows("text:Clicks: 0")).toBe(true);
  await app.press("label:Count click");
  await app.waitFor("text:Clicks: 1");
  // Second Close actually unmounts the modal.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Clicks: 1"));
});
