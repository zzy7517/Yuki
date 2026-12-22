import { expect, open, test } from "nsh/test";

// Project settings no longer have a per-project default runtime configuration section.

const fixture = "./fixtures/leader-settings.tsx";

test("project settings omit the removed project default runtime picker", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/leader-settings-solo",
  });
  await app.waitFor("id:project-share-reports");
  expect(app.shows("id:runtime-picker")).toBe(false);
  expect(app.shows("text:Following Leader")).toBe(false);
  expect(app.shows("text:Project override")).toBe(false);
  await app.dispose();
});
