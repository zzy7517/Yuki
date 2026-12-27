import { expect, open } from "nsh/test";
import { test } from "./async-test";

const fixture = "./fixtures/center-tabs.tsx";

const openAt = async (
  scenario = "navigation",
  platform: "web" | "macos" | "windows" | "linux" = "web",
) =>
  open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform,
    storage: { scenario },
  });

test("workspace search opens the matching line, F12 follows a definition and Back restores the caller", async () => {
  const app = await openAt();
  await app.waitFor("id:workspace-files-search");
  await app.press("id:workspace-files-search");
  expect(app.shows("label:Search contents")).toBe(true);
  await app.press("label:Search contents");
  await app.type("label:Search in workspace", "check");
  await app.keyboard.press("enter");
  await app.waitFor("label:src/login.ts:2");
  await app.press("label:src/login.ts:2");
  await app.waitFor("id:center-file-view-src/login.ts >> id:workspace-file");
  await app.keyboard.press("f12");
  await app.waitFor("id:center-file-view-src/check.ts >> id:workspace-file");
  await app.keyboard.press("alt+f7");
  await app.waitFor("id:center-file-view-src/check.ts >> label:src/login.ts:2");
  await app.press("id:center-file-view-src/check.ts >> label:Go back");
  await app.waitFor("id:center-file-view-src/login.ts >> label:Edit");
  await app.press("id:center-file-view-src/login.ts >> label:Edit");
  await app.type("id:center-file-view-src/login.ts >> id:workspace-file", "X");
  expect(
    app.value("id:center-file-view-src/login.ts >> id:workspace-file"),
  ).toContain("await Xcheck(");
});

test("the keyboard can select a different workspace search result without the mouse", async () => {
  const app = await openAt();
  await app.waitFor("label:Search files");
  await app.keyboard.press("ctrl+shift+f");
  await app.waitFor("label:Search in workspace");
  await app.type("label:Search in workspace", "check(");
  await app.keyboard.press("enter");
  await app.waitFor("label:src/check.ts:1");
  await app.waitFor("label:src/login.ts:2");
  // Tab past Search into the list, then move to the second result.
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:center-file-view-src/login.ts >> id:workspace-file");
});

test("both JetBrains macOS Back shortcuts retrace repeated Cmd+B jumps into an unsaved caller", async () => {
  const app = await openAt("navigation", "macos");
  await app.waitFor("label:src/login.ts");
  await app.keyboard.press("cmd+shift+o");
  await app.waitFor("label:Filter files");
  await app.type("label:Filter files", "login");
  await app.press("label:src/login.ts");
  const caller = "id:center-file-view-src/login.ts >> label:File contents";
  await app.waitFor(caller);
  await app.type(caller, "check();\n");
  await app.keyboard.press("mod+up");
  await app.keyboard.press("right");
  await app.keyboard.press("mod+b");
  const check = "id:center-file-view-src/check.ts";
  await app.waitFor(`${check} >> id:workspace-file`);
  await app.keyboard.press("down");
  await app.keyboard.press("mod+left");
  for (let i = 0; i < 11; i++) {
    await app.keyboard.press("right");
  }
  await app.keyboard.press("mod+b");
  await app.waitFor("id:center-file-view-src/validate.ts >> id:workspace-file");
  // Looking up the declaration under the caret again must not consume a Back step.
  await app.keyboard.press("right");
  await app.keyboard.press("mod+b");
  await app.keyboard.press("cmd+alt+left");
  await app.waitFor(`${check} >> label:Go to definition`);
  // The caret is inside validate again. A repeated jump and back must not lose the earlier caller.
  await app.keyboard.press("mod+b");
  await app.waitFor("id:center-file-view-src/validate.ts >> label:Go back");
  await app.keyboard.press("cmd+[");
  await app.waitFor(`${check} >> label:Go back`);
  await app.keyboard.press("cmd+alt+left");
  await app.waitFor(caller);
  await app.type(caller, "X");
  expect(app.value(caller)).toContain("cXheck();");
  expect(app.enabled("id:center-file-view-src/login.ts >> label:Go back")).toBe(
    false,
  );
  await app.keyboard.press("mod+z");
  expect(app.value(caller)).toContain("check();");
});

test("in-file navigation resolves draft declarations and keeps the editor undo stack", async () => {
  const app = await openAt();
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  const file = "label:File contents";
  await app.waitFor(file);
  await app.paste(file, { text: "localName();\nfunction localName() {}\n" });
  await app.keyboard.press("ctrl+home");
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.enabled("label:Go back"));
  await app.type(file, "X");
  expect(app.value(file)).toContain("function XlocalName()");
  await app.keyboard.press("mod+z");
  await app.keyboard.press("ctrl+alt+left");
  await app.type(file, "Y");
  expect(app.value(file)).toContain("YlocalName();");
  expect(app.enabled("label:Go back")).toBe(false);
});

test("ambiguous definitions wait for a choice and a late search cannot change tabs", async () => {
  const app = await openAt("slowSearch");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  const file = "label:File contents";
  await app.waitFor(file);
  await app.paste(file, {
    text: "same();\nfunction same() {}\nfunction same() {}\ncheck();\n",
  });
  await app.keyboard.press("ctrl+home");
  await app.keyboard.press("mod+b");
  await app.waitFor("label:src/login.ts:2");
  expect(app.shows("label:src/login.ts:3")).toBe(true);
  expect(app.enabled("label:Go back")).toBe(false);
  await app.press("label:src/login.ts:3");
  await app.keyboard.press("down");
  await app.keyboard.press("home");
  await app.keyboard.press("mod+b");
  await app.waitFor("text:Go to definition · check");
  await app.press("label:README.md");
  await app.waitFor("id:center-file-view-README.md >> id:workspace-file");
  await app.press("label:Finish search");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("search finished")),
  );
  expect(app.shows("id:center-file-view-README.md >> id:workspace-file")).toBe(
    true,
  );
  expect(app.shows("id:center-file-view-src/check.ts")).toBe(false);
});

test("old hosts retain file name filtering without code lookup actions", async () => {
  const app = await openAt("legacy");
  await app.waitFor("label:Search files");
  await app.keyboard.press("ctrl+shift+n");
  await app.waitFor("label:Filter files");
  expect(app.shows("label:Search contents")).toBe(false);
  await app.type("label:Filter files", "login");
  await app.press("label:src/login.ts");
  await app.waitFor("label:File contents");
  expect(app.shows("label:Go to definition")).toBe(false);
});

for (const platform of ["windows", "linux", "web"] as const) {
  test(`JetBrains file search, text search and Back share the current directory on ${platform}`, async () => {
    const app = await openAt("navigation", platform);
    await app.waitFor("label:Search files");
    await app.keyboard.press("ctrl+shift+n");
    await app.waitFor("label:Filter files");
    await app.type("label:Filter files", "login");
    await app.press("label:src/login.ts");
    await app.waitFor("label:File contents");
    await app.keyboard.press("mod+shift+f");
    await app.waitFor("label:Search in workspace");
    await app.clear("label:Search in workspace");
    await app.type("label:Search in workspace", "validate");
    await app.keyboard.press("enter");
    await app.waitFor("label:src/check.ts:2");
    await app.press("label:src/check.ts:2");
    await app.waitFor("id:center-file-view-src/check.ts >> label:Go back");
    await app.keyboard.press("ctrl+alt+left");
    await app.waitFor(
      "id:center-file-view-src/login.ts >> label:Go to definition",
    );
  });
}

test("Mod-click follows the word under the pointer", async () => {
  const app = await openAt();
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("label:File contents");
  await app.paste("label:File contents", { text: "check\n" });
  await app.waitFor("text:check");
  await app.keyboard.down("mod");
  await app.press("text:check");
  await app.keyboard.up("mod");
  await app.waitFor("id:center-file-view-src/check.ts >> label:Go back");
});

test("a saved Mac keymap replaces all five actions and releases both default aliases", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
    storage: {
      scenario: "navigation",
      "yuki.workspace.shortcuts.v1": JSON.stringify({
        files: "cmd+1",
        workspaceSearch: "cmd+2",
        definition: "cmd+3",
        references: "cmd+4",
        codeBack: "cmd+5",
      }),
    },
  });
  await app.waitFor("label:Search files");
  await app.keyboard.press("cmd+shift+o");
  expect(app.shows("label:Filter files")).toBe(false);
  await app.keyboard.press("cmd+1");
  await app.waitFor("label:Filter files");
  await app.keyboard.press("cmd+2");
  await app.waitFor("label:Search in workspace");
  await app.type("label:Search in workspace", "check");
  await app.keyboard.press("enter");
  await app.waitFor("label:src/login.ts:2");
  await app.press("label:src/login.ts:2");
  const caller = "id:center-file-view-src/login.ts >> id:workspace-file";
  const callee = "id:center-file-view-src/check.ts >> id:workspace-file";
  await app.waitFor(caller);
  await app.keyboard.press("cmd+b");
  await app.keyboard.press("f12");
  expect(app.shows(caller)).toBe(true);
  await app.keyboard.press("cmd+3");
  await app.waitFor(callee);
  await app.keyboard.press("cmd+[");
  await app.keyboard.press("cmd+alt+left");
  expect(app.shows(callee)).toBe(true);
  await app.keyboard.press("cmd+4");
  await app.waitFor("id:center-file-view-src/check.ts >> label:src/login.ts:2");
  await app.keyboard.press("cmd+5");
  await app.waitFor(caller);
  // The mounted file pane rebinds without a reload, even with an open search.
  await app.press("label:Reset keys");
  await app.keyboard.press("cmd+1");
  expect(app.shows("label:Search in workspace")).toBe(true);
  await app.keyboard.press("cmd+shift+o");
  await app.waitFor("label:Filter files");
});

test("inactive file refresh after returning to the app keeps the caller's caret and keyboard focus", async () => {
  const app = await openAt("navigation", "macos");
  await app.waitFor("label:Search files");
  await app.keyboard.press("cmd+shift+f");
  await app.waitFor("label:Search in workspace");
  await app.type("label:Search in workspace", "validate");
  await app.keyboard.press("enter");
  await app.waitFor("label:src/check.ts:2");
  await app.press("label:src/check.ts:2");
  const caller = "id:center-file-view-src/check.ts";
  const callee = "id:center-file-view-src/validate.ts";
  await app.waitFor(`${caller} >> id:workspace-file`);
  await app.keyboard.press("right");
  await app.keyboard.press("cmd+b");
  await app.waitFor(`${callee} >> id:workspace-file`);
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.press(`${callee} >> label:Go back`);
  await app.waitUntil(() =>
    app
      .texts()
      .some(
        (line) => line.split("taskWorkspace.file src/check.ts").length >= 3,
      ),
  );
  await app.waitFor(`${caller} >> label:Edit`);
  await app.keyboard.press("cmd+b");
  await app.waitFor(`${callee} >> id:workspace-file`);
  await app.keyboard.press("cmd+[");
  await app.waitFor(`${caller} >> label:Edit`);
  await app.press(`${caller} >> label:Edit`);
  await app.type(`${caller} >> id:workspace-file`, "X");
  expect(app.value(`${caller} >> id:workspace-file`)).toContain(
    "return vXalidate(",
  );
});

test("a partial search lets the reader confirm a single definition", async () => {
  const app = await openAt("partialSearch");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("label:File contents");
  await app.paste("label:File contents", { text: "check();\n" });
  await app.keyboard.press("ctrl+home");
  await app.keyboard.press("ctrl+b");
  await app.waitFor("text:Only part of the workspace or results is shown");
  expect(app.enabled("label:Go back")).toBe(false);
  await app.press("label:src/check.ts:1");
  await app.waitFor("id:center-file-view-src/check.ts >> label:Go back");
});

test("moving away from a pending definition leaves the reader in place", async () => {
  const app = await openAt("slowSearch");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("label:File contents");
  await app.paste("label:File contents", { text: "check();\n" });
  await app.keyboard.press("ctrl+home");
  await app.keyboard.press("ctrl+b");
  await app.waitFor("text:Go to definition · check");
  await app.keyboard.press("ctrl+b");
  expect(app.texts().join(" ").split("taskWorkspace.search").length - 1).toBe(
    1,
  );
  await app.keyboard.press("down");
  await app.press("label:Finish search");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("search finished")),
  );
  expect(app.shows("id:center-file-view-src/check.ts")).toBe(false);
  expect(app.enabled("label:Go back")).toBe(false);
});

test("ordinary file switches leave the code jump history alone", async () => {
  const app = await openAt();
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("label:File contents");
  await app.press("label:README.md");
  const back = "id:center-file-view-README.md >> label:Go back";
  await app.waitFor(back);
  expect(app.enabled(back)).toBe(false);
});

test("file searches yield to a modal and Escape closes it first", async () => {
  const app = await openAt();
  await app.waitFor("label:Open dialog");
  await app.press("label:Open dialog");
  await app.waitFor("text:In front");
  await app.keyboard.press("ctrl+shift+f");
  expect(app.shows("label:Search in workspace")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:In front"));
  await app.keyboard.press("ctrl+shift+n");
  await app.waitFor("label:Filter files");
});
