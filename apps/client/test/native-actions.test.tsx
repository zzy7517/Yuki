import { expect, open, test } from "nsh/test";
const fixture = "./fixtures/native-actions.tsx";
const phone = { width: 390, height: 844, locale: "en-US" } as const;
test("fork from a reply supplies its id and creates a separate chat", async () => {
  const app = await open(fixture, phone);
  await app.waitFor("label:Fork");
  await app.press("label:Fork");
  await app.press("label:Create chat");
  expect(app.texts().join(" ")).toContain("sessions.fork first reply");
});
test("ask aside lives with attachments and never sends to the chat", async () => {
  const app = await open(fixture, phone);
  await app.press("label:Add to chat");
  await app.waitFor("label:Ask aside");
  expect(app.shows("label:Attach files")).toBe(true);
  await app.press("label:Ask aside");
  await app.waitFor("label:Question");
  await app.type("label:Question", "What?");
  await app.press("label:Send request");
  await app.waitFor("text:Aside What?");
  expect(app.texts().join(" ")).not.toContain("conversations.send");
});
test("native children and the current goal expand from the composer status bar", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Subagents · 1");
  await app.waitFor("text:Native reply");
  expect(app.texts()).toContain("Completed · Background · mini");
  expect(app.shows("label:Start subagent")).toBe(false);
  expect(app.shows("label:Session actions")).toBe(false);
  expect(app.shows("label:Actions for Ada")).toBe(false);
  expect(app.shows("label:Set goal")).toBe(false);
  await app.press("label:Goal");
  await app.waitFor("label:Pause");
  await app.press("label:Pause");
  expect(app.texts().join(" ")).toContain("sessions.setGoal first paused");
});
test("saving a voyage requires a separate confirmation and displays the path on the host", async () => {
  const app = await open(fixture, phone);
  await app.press("label:Chat actions");
  await app.press("label:Export run records");
  expect(app.texts().join(" ")).not.toContain("sessions.exportVoyage");
  await app.press("label:Save on host");
  await app.waitFor("text:Saved 3 records on the host\n/host/session.jsonl");
});

test("native goal controls are discoverable even without a CLI command catalog", async () => {
  const app = await open(fixture, phone);
  await app.type("id:eta-editor", "/go");
  await app.waitFor("label:/goal");
  await app.press("label:/goal");
  expect(app.texts().join(" ")).toContain("--tokens");
});

test("goal controls act on the current session without adding another message", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.type("id:eta-editor", "/goal pause");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("sessions.setGoal first paused"),
  );
  expect(app.texts().join(" ")).not.toContain("conversations.send");
});
