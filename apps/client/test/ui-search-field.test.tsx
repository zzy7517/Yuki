import { expect, open, test } from "nsh/test";

test("SearchField updates query and clears on clear button press", async () => {
  const app = await open("./fixtures/ui-search-field.tsx", {
    width: 600,
    height: 400,
    locale: "en-US",
  });
  expect(app.shows("text:q:")).toBe(true);
  await app.type("label:Search items", "eta");
  expect(app.shows("text:q:eta")).toBe(true);
  await app.press("label:Close");
  expect(app.shows("text:q:")).toBe(true);
});

test("standard desktop search clears on Escape and keeps the query in sync", async () => {
  const app = await open("./fixtures/ui-search-field.tsx", {
    width: 800,
    height: 600,
    platform: "linux",
  });
  await app.type("label:Search files", "readme");
  await app.waitFor("label:Clear files");
  expect(app.shows("text:q:readme")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("text:q:");
  expect(app.shows("label:Clear files")).toBe(false);
});
