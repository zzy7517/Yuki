import { expect, open, test } from "nsh/test";
test("defer browser reload if workspace contains a local unsaved file", async () => {
  const app = await open("./fixtures/task-workspace.tsx", {
    urlScheme: "eta://fixture/?reviewUpgrade=1",
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario: "home" },
    clock: {},
    host: { handlers: { reloadAfterUpgrade: true } },
  });
  try {
    await app.waitFor("id:chat-workspace-toggle");
    await app.press("id:chat-workspace-toggle");
    await app.waitFor("label:src/login.ts");
    await app.press("label:src/login.ts");
    await app.waitFor("id:workspace-edit");
    await app.press("id:workspace-edit");
    await app.waitFor("label:File contents");
    await app.type("label:File contents", "keep me");
    await app.waitFor("text:Unsaved");
    await app.press("id:chat-workspace-toggle");
    await app.press("label:Check restart");
    expect(app.texts()).toContain("Blocked");
    await app.press("label:Finish upgrade");
    await app.clock!.runFor(1100);
    expect(app.host.calls()).toEqual([]);
    expect(app.shows("id:upgrade-overlay")).toBe(false);
    await app.press("id:chat-workspace-toggle");
    await app.waitFor("label:Unsaved · src/login.ts");
    await app.press("label:Unsaved · src/login.ts");
    await app.waitFor("text:Unsaved");
    await app.keyboard.press("mod+s");
    await app.waitFor("id:upgrade-done-verifying");
    await app.clock!.runFor(1100);
    expect(app.host.calls()).toEqual([
      { name: "reloadAfterUpgrade", data: "u1" },
    ]);
  } finally {
    app.dispose();
  }
});
