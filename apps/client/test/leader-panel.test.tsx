import { expect, open, test } from "nsh/test";

const show = (mode = "", width = 1440) =>
  open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    width,
    height: 900,
    locale: "en-US",
    urlScheme:
      "eta://fixture/direct-project-single-leader-global-home-bound-leader-panel-" +
      mode +
      "/",
  });
const tasks = "id:leader-tasks >> ";
const btw = "label:Ask separately";
const ask = "label:Send request";
test("global tasks use proposal origin across projects and workers, update and open the existing detail", async () => {
  const app = await show();
  await app.waitFor(tasks + "text:Prepare release notes");
  expect(app.shows(tasks + "text:Review API schema")).toBe(true);
  for (const title of ["Manual task", "Linked later", "Ship the header"])
    expect(app.shows(tasks + "text:" + title)).toBe(false);
  expect(app.layout(tasks + "text:Update dependencies")!.y).toBeGreaterThan(
    app.layout(tasks + "text:Review API schema")!.y,
  );
  expect(app.shows(tasks + "text:Past release")).toBe(false);
  await app.press(tasks + "label:Archived 1");
  await app.waitFor(tasks + "text:Past release");
  await app.press("label:Complete release");
  await app.waitUntil(
    () =>
      app.layout(tasks + "text:Prepare release notes")!.y >
      app.layout(tasks + "text:Review API schema")!.y,
  );
  await app.type("id:eta-editor", "main draft");
  await app.press(tasks + "text:Prepare release notes");
  await app.waitFor("text:Prepare the release");
  await app.press("label:Back");
  await app.waitFor("id:task-page");
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitFor("id:leader-tasks");
  expect(app.texts().join(" ")).toContain("main draft");
});
test("BTW keeps two turns and its own draft across tabs without sending a chat message", async () => {
  const app = await show();
  await app.waitFor("label:BTW");
  await app.type("id:eta-editor", "main draft");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "Which color?");
  await app.keyboard.press("Enter");
  await app.waitFor("text:Use cobalt.");
  await app.type(btw, "Which was it?");
  await app.press("label:Tasks");
  await app.press("label:BTW");
  expect(app.value(btw)).toBe("Which was it?");
  await app.press(ask);
  await app.waitFor("text:The same color is cobalt.");
  expect(app.texts().join(" ")).toContain("main draft");
  expect(app.texts().join(" ")).not.toContain("call:conversations.send");
});
test("BTW ignores delayed replies after the target session changes", async () => {
  const app = await show("delayed");
  await app.waitFor("label:BTW");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "old question");
  await app.press(ask);
  await app.press("label:Replace BTW target");
  await app.press("label:Finish first message");
  await app.waitUntil(() => app.texts().join(" ").includes("new-session"));
  expect(app.shows("text:Use cobalt.")).toBe(false);
  expect(app.value(btw)).toBe("");
});
test("BTW retains the question on failure", async () => {
  const app = await show("failure");
  await app.waitFor("label:BTW");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "question");
  await app.press(ask);
  await app.waitFor("text:Question failed");
  expect(app.value(btw)).toBe("question");
});
test("phone info has tasks and an explicit unsupported BTW state", async () => {
  const app = await show("unsupported", 390);
  await app.waitFor("label:Conversation info");
  await app.press("label:Conversation info");
  await app.waitFor("id:leader-tasks");
  await app.press("label:BTW");
  await app.waitFor("text:This session doesn’t support BTW");
  expect(app.shows(btw)).toBe(false);
  expect(app.texts().join(" ")).not.toContain("call:sessions.sideQuestion");
});
test("toolbar and file links share the tab and protect edits across directories", async () => {
  const app = await show();
  await app.waitFor("label:Files");
  await app.press("id:chat-workspace-toggle");
  await app.waitFor("label:README.md");
  await app.press("label:README.md");
  await app.waitFor("id:workspace-diff");
  await app.press("text:release notes");
  await app.waitFor("id:workspace-file");
  await app.press("id:workspace-panel >> label:Edit");
  await app.type("label:File contents", "draft only");
  await app.press("label:Working directories");
  await app.press("text:duo · ~/duo/a");
  await app.waitUntil(() => app.texts().includes("/workspace/duo/a"));
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  await app.press("label:BTW");
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  expect(app.texts().join(" ")).toContain(
    '"conversationId":"main-site","directoryId":"dir-site"',
  );
  expect(app.texts().join(" ")).not.toContain("call:taskWorkspace.save");
});
