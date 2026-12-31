import { inlineCodeLink } from "./inline-code-link";
import { expect, open, test } from "nsh/test";
import { fileReference, inWorkspace } from "../src/pages/chat/workspace-links";

function chat(scenario: string, reply: string, width = 1440) {
  return open("./fixtures/task-workspace.tsx", {
    width,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario, reply },
  });
}

type App = Awaited<ReturnType<typeof chat>>;

/** Whether a line of the open file is drawn in the editor's viewport. */
function lineInView(app: App, line: string) {
  const row = app.layout(`text:${line}`);
  const box = app.layout("id:workspace-file");
  if (!row || !box) {
    return false;
  }
  return row.y >= box.y - 1 && row.y + row.height <= box.y + box.height + 1;
}

test("GitHub references keep their link targets, custom wording and code", async () => {
  const pull = "https://github.com/owner/project/pull/83#issuecomment-42";
  const issue = "https://github.com/owner/project/issues/84";
  const app = await chat(
    "group",
    [
      `[PR #83](${pull})`,
      `[project#84](${issue})`,
      `[Review this patch](${pull})`,
      `[#45](${pull})`,
      `[other#83](${pull})`,
      `[PR #84](${issue})`,
      `[#83](https://github.com.example.org/owner/project/pull/83)`,
      `\`${pull}\``,
    ].join("\n\n"),
  );
  // TextView represents the inline icon as one object in its paragraph.
  const chip = (number: number) => `text:\ufffc owner/project #${number}`;
  await app.waitFor(chip(83));
  expect(app.shows("label:Pull request")).toBe(true);
  expect(app.shows("label:Issue")).toBe(true);
  for (const label of [
    "Review this patch",
    "#45",
    "other#83",
    "PR #84",
    "#83",
    pull,
  ]) {
    expect(app.shows(`text:${label}`)).toBe(true);
  }
  await app.press(chip(83), { position: { x: 52, y: 10 } });
  await app.press(chip(84), { position: { x: 52, y: 10 } });
  expect(app.openedUrls()).toEqual([pull, issue]);
  app.dispose();
});

test("an agent's file link opens the named project in the chat workspace", async () => {
  const app = await chat(
    "group",
    "[Server source](/server/src/login.ts#L2)\n\n[Docs](https://example.org/guide)",
  );
  await app.waitFor("text:Server source");
  expect(app.shows("id:workspace-panel")).toBe(true);
  await app.press("text:Server source");
  await app.waitFor("id:workspace-file");
  expect(app.texts()).toContain("Server file");
  expect(app.texts()).toContain("/server/src/login.ts");
  expect(app.shows("id:workspace-panel")).toBe(true);
  await app.press("id:center-tab-main");
  expect(app.openedUrls()).toEqual([]);
  await app.press("text:Docs");
  expect(app.openedUrls()).toEqual(["https://example.org/guide"]);
});

test("a task reference opens the file at the cited line even when git lists a change", async () => {
  const app = await chat("long", "`src/login.ts:129`", 390);
  await app.waitFor("text:src/login.ts:129");
  await app.press(inlineCodeLink("src/login.ts:129"));
  await app.waitFor("id:workspace-file");
  // The 129th line, as a preview: in the editor's viewport.
  await app.waitUntil(() => lineInView(app, "file line 128"));
  expect(app.texts().join(" ")).toContain("taskWorkspace.file src/login.ts");
  expect(app.openedUrls()).toEqual([]);
});

test("links in lists and inline code open in the task checkout even after viewing a different one", async () => {
  const app = await chat(
    "twins",
    "- [API](/w/api/src/login.ts:4:2)\n- src/login.ts:3\n- `README.md`",
  );
  await app.waitFor("text:API");
  await app.press("text:API");
  await app.waitFor("id:workspace-file");
  expect(app.texts()).toContain("/w/api/src/login.ts");
  await app.press("id:center-tab-main");
  expect(app.texts().join(" ")).toContain(
    "taskWorkspace.file api src/login.ts",
  );
  await app.press("text:src/login.ts:3");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("taskWorkspace.file web src/login.ts"),
  );
  expect(app.texts()).toContain("/w/web/src/login.ts");
  await app.press("id:center-tab-main");
  await app.press(`id:conversation-messages >> ${inlineCodeLink("README.md")}`);
  await app.waitUntil(() =>
    app.texts().join(" ").includes("taskWorkspace.file web README.md"),
  );
  expect(app.openedUrls()).toEqual([]);
});

test("another link to the open file moves the preview and closing consumes the jump", async () => {
  const app = await chat(
    "longEdit",
    "[Start](./src/login.ts#L2)\n\n[Later](file:///w/task-2/src/login.ts#L129-L133)",
  );
  await app.waitFor("text:Start");
  await app.press("text:Start");
  await app.waitFor("id:workspace-file");
  await app.waitUntil(() => lineInView(app, "file line 1"));
  await app.press("id:center-tab-main");
  await app.press("text:Later");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
  await app.waitUntil(() => lineInView(app, "file line 128"));
  expect(app.shows("label:File contents")).toBe(false);
  await app.press("label:Close login.ts");
  await app.waitFor("label:src/login.ts");
  await app.press("label:Finish step");
  expect(app.shows("id:workspace-file")).toBe(false);
});

test("a second link preserves the unsaved words of the first file", async () => {
  const app = await chat(
    "edit",
    "[Login](src/login.ts)\n\n[Notes](docs/hello%20world.md)",
  );
  await app.waitFor("text:Login");
  await app.press("text:Login");
  await app.waitFor("id:workspace-file");
  expect(app.shows("id:center-file-view-src/login.ts")).toBe(true);
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "Draft only");
  await app.press("id:center-tab-main");
  await app.press("text:Notes");
  await app.waitFor("id:center-file-view-docs/hello world.md");
  await app.press("id:center-tab-main");
  await app.press("text:Login");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("Draft only");
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.save");
});

test("unbound absolute paths and traversal never open a file or a system URL", async () => {
  const app = await chat(
    "changes",
    "[Unbound](/w/task-20/src/login.ts)\n\n[Parent](%2e%2e/outside.txt)",
  );
  await app.waitFor("text:Unbound");
  await app.press("text:Unbound");
  await app.press("text:Parent");
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.file");
  expect(app.openedUrls()).toEqual([]);
});

test("a path in Chinese prose opens on a tablet and code examples stay plain", async () => {
  const app = await chat(
    "home",
    "见：src/设置.ts:2。\n\n`cat src/设置.ts`\n\n```ts\nsrc/example.ts\n```",
    960,
  );
  await app.waitFor("text:src/设置.ts:2");
  expect(app.spanStyle("text:src/设置.ts:2").underline).toBe(true);
  expect(app.spanStyle("text:cat src/设置.ts").underline).toBe(false);
  expect(app.spanStyle("text:src/example.ts").underline).toBe(false);
  await app.press("text:src/设置.ts:2");
  await app.waitFor("id:workspace-file");
  expect(app.shows("id:center-file-view-src/设置.ts")).toBe(true);
});

test("hosts without workspace calls keep inline paths as code and external links work", async () => {
  const app = await chat(
    "old",
    "`src/login.ts:2`\n\n[Docs](https://example.org/guide)",
  );
  await app.waitFor("text:src/login.ts:2");
  expect(app.spanStyle("text:src/login.ts:2").underline).toBe(false);
  await app.press("text:Docs");
  expect(app.openedUrls()).toEqual(["https://example.org/guide"]);
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.");
});

test("file references decode line numbers and match the closest whole workspace root", () => {
  expect(fileReference("./lib/a%20b.ts:12:4")).toEqual({
    path: "lib/a b.ts",
    line: 12,
  });
  expect(fileReference("file:///C:/Repo/a.ts#L4C3-L8C6")).toEqual({
    path: "C:/Repo/a.ts",
    line: 4,
  });
  expect(fileReference(String.raw`C:\Repo\src\file.ts:7`)).toEqual({
    path: "C:/Repo/src/file.ts",
    line: 7,
  });
  expect(
    inWorkspace({ path: "C:/Repo/src/file.ts" }, [String.raw`c:\repo`]),
  ).toEqual({
    index: 0,
    path: "src/file.ts",
  });
  const roots = ["/opt/repo", "/opt/repo/app/"];
  expect(inWorkspace({ path: "/opt/repo/app/readme.md" }, roots)).toEqual({
    index: 1,
    path: "readme.md",
  });
  expect(inWorkspace({ path: "/opt/repo-copy/readme.md" }, roots)).toBe(
    undefined,
  );
});

test("invalid references never become a workspace path", () => {
  for (const value of [
    "#heading",
    "https://example.org/a.txt",
    "mailto:user@example.org",
    "javascript:alert(1)",
    "../other.txt",
    "dir/%2e%2e/outside",
    "..%5Csecret",
    ".git/config",
    "file://other/path",
    "//host/a.txt",
    "bad%ZZ.md",
    "bad%00.md",
    "a.ts:0",
    "a.ts#L9999999999999999999999",
  ]) {
    expect(fileReference(value)).toBe(undefined);
  }
});

test("auto-refresh keeps a reference in edit mode even before typing", async () => {
  const app = await chat("edit", "[Login](src/login.ts)");
  await app.waitFor("text:Login");
  await app.press("text:Login");
  await app.waitFor("id:workspace-file");
  expect(app.shows("id:center-file-view-src/login.ts")).toBe(true);
  await app.waitFor("label:File contents");
  await app.press("label:Finish step");
  await app.waitUntil(
    () =>
      app.texts().join(" ").split("taskWorkspace.file src/login.ts").length >=
      3,
  );
  expect(app.shows("label:File contents")).toBe(true);

  // Switch back to the main tab while an agent step finishes, then return to the file tab:
  // the stale background file tab must automatically refresh upon reactivation.
  const readsBefore = app
    .texts()
    .join(" ")
    .split("taskWorkspace.file src/login.ts").length;
  await app.press("id:center-tab-main");
  await app.press("label:Finish step");
  await app.press("role:tab[login.ts]");
  await app.waitUntil(
    () =>
      app.texts().join(" ").split("taskWorkspace.file src/login.ts").length >
      readsBefore,
  );
});

test("a custom header alone keeps the chat workspace", async () => {
  const app = await chat(
    "group-header",
    "[Server source](/server/src/login.ts#L2)",
  );
  await app.waitFor("text:Custom header");
  await app.press("text:Server source");
  await app.waitFor("id:workspace-file");
  expect(app.texts()).toContain("Server file");
});

test("a parent workspace receives links without a custom header", async () => {
  const app = await chat("group-external", "`src/login.ts:42`");
  await app.waitFor("text:src/login.ts:42");
  await app.press(inlineCodeLink("src/login.ts:42"));
  await app.waitFor("text:Sent: src/login.ts#42");
  expect(app.shows("id:workspace-panel")).toBe(false);
});

test("an unavailable parent workspace cannot open links in the chat checkout", async () => {
  const app = await chat("group-disabled", "`src/login.ts:42`");
  await app.waitFor("text:src/login.ts:42");
  expect(app.shows("id:chat-workspace-toggle")).toBe(false);
  expect(app.spanStyle("text:src/login.ts:42").underline).toBe(false);
  expect(app.shows("id:workspace-panel")).toBe(false);
  expect(app.openedUrls()).toEqual([]);
});

test("a task screenshot opens from Markdown and Files even with a Git change", async () => {
  const app = await chat("pictures", "[Phone](/w/task-2/picker.png)");
  await app.waitFor("text:Phone");
  await app.press("text:Phone");
  await app.waitFor("id:workspace-image");
  expect(app.shows("label:File contents")).toBe(false);
  await app.press("id:workspace-image");
  await app.waitFor("id:picture-stage");
  await app.press("id:picture-stage");
  await app.press("label:Close");
  await app.press("label:Close picker.png");
  await app.press("label:Files");
  await app.waitFor("label:picker.png");
  await app.press("label:picker.png");
  await app.waitFor("id:workspace-image");
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.diff");
});

test("a late image cannot replace another file or a draft", async () => {
  const app = await chat(
    "pictures",
    "[Note](note.md) · [Slow](slow.png) · `old.png`",
  );
  await app.waitFor("text:Note");
  await app.press("text:Note");
  await app.waitFor("id:workspace-file");
  expect(app.shows("id:center-file-view-note.md")).toBe(true);
  await app.type("label:File contents", "Keep me");
  await app.press("id:center-tab-main");
  await app.press("text:Slow");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("taskWorkspace.file slow.png"),
  );
  await app.press("id:center-tab-main");
  await app.press(`id:conversation-messages >> ${inlineCodeLink("old.png")}`);
  await app.waitFor("text:Binary file");
  await app.press("label:Release image");
  await app.waitUntil(() => app.texts().join(" ").includes("slow answered"));
  expect(app.texts()).toContain("Binary file");
  expect(app.shows("id:workspace-image")).toBe(false);
  await app.press("role:tab[note.md]");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("Keep me");
});

test("a second task does not show a late picture at the same path", async () => {
  const app = await chat("pictures", "[Same](slow.png)");
  await app.waitFor("text:Same");
  await app.press("text:Same");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("taskWorkspace.file slow.png"),
  );
  await app.press("label:Switch task");
  await app.waitUntil(() => app.texts().join(" ").includes("#3 Build"));
  await app.press("text:Same");
  await app.waitFor("text:Binary file");
  await app.press("label:Release image");
  await app.waitUntil(() => app.texts().join(" ").includes("slow answered"));
  expect(app.texts()).toContain("Binary file");
  expect(app.shows("id:workspace-image")).toBe(false);
});

test("one central diff switches between the selected branch snapshot and working changes", async () => {
  const app = await chat("compare", "Review");
  await app.waitFor("id:workspace-panel >> label:Changes");
  await app.press("id:workspace-panel >> label:Changes");
  await app.waitFor("label:Committed · web/src/login.ts");
  await app.press("label:Committed · web/src/login.ts");
  await app.waitFor("text:web@origin/main src/login.ts");
  await app.press("label:web/src/login.ts");
  await app.waitFor("text:const user = await check(req.body.user);");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
  await app.press("label:Committed · web/src/login.ts");
  await app.waitFor("text:web@origin/main src/login.ts");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
});
