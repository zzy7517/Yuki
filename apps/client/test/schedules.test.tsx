import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/schedules.tsx";

type App = Awaited<ReturnType<typeof open>>;

const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => text.split("\n"))
    .filter((line) => line.length > 0);

test("hides Schedules navigation when host omits schedules capability", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.waitFor("label:Inbox");
  expect(app.shows("label:Schedules")).toBe(false);
  app.dispose();
});

test("lists schedules, supports pause/resume and opens run session from history", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("text:Daily repo check");

  await app.press("label:More");
  await app.waitFor("label:Pause");
  await app.press("label:Pause");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.pause ")),
  );

  await app.press("label:More");
  await app.waitFor("label:Resume");
  await app.press("label:Resume");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.resume ")),
  );

  await app.press("label:More");
  await app.waitFor("label:Run history");
  await app.press("label:Run history");
  await app.waitFor("label:Open session");
  await app.press("label:Open session");
  await app.waitFor("text:All checks green on main.");
  app.dispose();
});

test("creates a new schedule via the modal form", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("label:New schedule");
  await app.press("label:New schedule");
  await app.waitFor("label:Create");

  await app.type("label:Name", "Weekly audit");
  await app.type("label:Prompt", "Check open dependencies");
  await app.press("label:Create");

  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.create ")),
  );
  await app.waitFor("text:Weekly audit");
  app.dispose();
});

test("clicking a schedule Inbox row opens its standalone conversation", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:desktop-sidebar >> label:Daily repo check");
  await app.press("id:desktop-sidebar >> label:Daily repo check");
  await app.waitFor("text:All checks green on main.");
  expect(app.shows("id:task-chat")).toBe(false);
  app.dispose();
});
