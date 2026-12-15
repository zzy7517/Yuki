import { expect, open, test } from "nsh/test";
test("a member can fork, ask aside, or request JSON without sending a chat message", async () => {
  const app = await open("./fixtures/native-actions.tsx", {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:Session actions");
  expect(app.texts().join(" ")).not.toContain("sessions.nativeActions");
  await app.press("label:Session actions");
  await app.waitFor("label:Fork");
  await app.press("label:Fork");
  await app.press("label:Create chat");
  await app.waitFor("text:Open “Plan · fork” in your chat list to continue.");
  await app.press("label:Ask aside");
  await app.type("label:Question", "What?");
  await app.press("label:Send request");
  await app.waitFor("text:Aside What?");
  await app.press("label:JSON");
  await app.type("label:JSON prompt", "Value");
  await app.press("label:Send request");
  await app.waitFor('text:{"answer":"Value"}');
  expect(app.texts().join(" ")).toContain("sessions.structuredOutput first");
});

test("subagent results appear without sending them to the parent", async () => {
  const app = await open("./fixtures/native-actions.tsx", {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:Subagents · 1");
  await app.press("label:Subagents · 1");
  await app.waitFor("text:Native reply");
  expect(app.texts()).toContain("Completed · Background · mini");
  expect(app.texts()).toContain("Manually started · 0/2");
  expect(app.shows("label:Send report to chat")).toBe(false);
  await app.type("label:Task or follow-up", "Read the tests");
  await app.press("label:Start subagent");
  await app.waitFor("text:Test result");
  expect(app.shows("label:Send report to chat")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("conversations.send");
});

test("saving a voyage requires a separate confirmation and displays the path on the host", async () => {
  const app = await open("./fixtures/native-actions.tsx", {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:Session actions");
  await app.press("label:Session actions");
  await app.waitFor("label:Export OAR records");
  await app.press("label:Export OAR records");
  expect(app.texts().join(" ")).not.toContain("sessions.exportVoyage");
  await app.press("label:Save on host");
  await app.waitFor("text:Saved 3 records on the host\n/host/session.jsonl");
});
