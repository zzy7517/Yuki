import { expect, open, test } from "nsh/test";
import {
  diffRowsOfHunk,
  openUiFrom,
  openUiToMarkdown,
  parseUnifiedPatchHunks,
  sanitizeWorkspacePath,
} from "../src/plugins";
import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  parseOpenUiLang,
} from "@yuki/client-contracts";

const fixture = "./fixtures/generative-ui.tsx";

test("openUiFrom extracts streaming and completed render_ui blocks and parses unified patches", () => {
  const streaming = openUiFrom(
    {
      type: "tool",
      id: "call-1",
      name: "render_ui",
      status: "running",
      input: {
        title: "Diff Guide",
        code: 'root = Walkthrough("Diff Guide", null, [])',
      },
    },
    "Fallback",
  );
  expect(streaming?.streaming).toBe(true);
  expect(streaming?.title).toBe("Diff Guide");

  const completed = openUiFrom(
    {
      type: "tool",
      id: "call-2",
      name: "mcp__yuki__render_ui",
      status: "completed",
      input: { title: "Short" },
      details: {
        title: "Full Walkthrough",
        code: 'root = Walkthrough("Full Walkthrough", "Summary", [Text("hello")])',
      },
    },
    "Fallback",
  );
  expect(completed?.streaming).toBe(false);
  expect(completed?.title).toBe("Full Walkthrough");

  const { hunks, plus, minus } = parseUnifiedPatchHunks(
    "@@ -10,2 +10,3 @@ fn()\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;",
  );
  expect(plus).toBe(2);
  expect(minus).toBe(1);
  expect(hunks).toHaveLength(1);
  const rows = diffRowsOfHunk(hunks[0]!);
  expect(rows[1]?.sign).toBe("-");
  expect(rows[2]?.sign).toBe("+");
  expect(rows[2]?.compare).toBe("const b = 2;");

  const md = openUiToMarkdown(
    "Test",
    evaluateOpenUiProgram(parseOpenUiLang(completed!.code), YUKI_OPENUI_LIBRARY)
      .root,
    completed!.code,
  );
  expect(md).toContain("# Full Walkthrough");
  expect(md).toContain("hello");

  // Workspace path sanitizer blocks traversal, absolute paths, and .git
  expect(sanitizeWorkspacePath("./src/auth/verify.ts")).toBe(
    "src/auth/verify.ts",
  );
  expect(sanitizeWorkspacePath("../etc/passwd")).toBeUndefined();
  expect(sanitizeWorkspacePath("/etc/passwd")).toBeUndefined();
  expect(sanitizeWorkspacePath("C:/Windows/win.ini")).toBeUndefined();
  expect(sanitizeWorkspacePath(".git/HEAD")).toBeUndefined();
});

test("OpenUiView renders inline DiffHunk + Annotations, resolves live DiffRef, toggles $state, and fires host actions", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1200,
    height: 1600,
    locale: "en-US",
  });

  await app.waitFor("id:openui-walkthrough");
  expect(app.texts()).toContain("Fix concurrent publish race");
  expect(app.texts().filter((t) => t === "Why changed")).toHaveLength(1);
  expect(app.texts()).toContain(
    "Parallel publishes for the same artifactId previously raced on rename.",
  );

  // Live DiffRef resolved through host wire op, anchored once on new line 88
  await app.waitFor("text:if (v === 0) return false;");
  expect(app.texts().filter((t) => t === "Invariant")).toHaveLength(1);

  // Collapse section 1, then toggle reactive $state: section stays collapsed and DiffRef is NOT refetched!
  await app.press("label:1. Store write lock");
  expect(app.shows("text:Serialized rename")).toBe(false);

  expect(app.shows("label:Show extra note")).toBe(true);
  await app.press("label:Show extra note");
  await app.waitFor("label:Hide extra note");
  expect(app.shows("text:Serialized rename")).toBe(false);

  const resolveCalls = app
    .texts()
    .flatMap((t) => t.split("\n"))
    .filter((line) => line.startsWith("call:generativeUi.resolveDiff:"));
  expect(resolveCalls).toHaveLength(1);

  // Host actions (@OpenDiff and @ToAssistant) fire cleanly
  await app.press("label:Open store.ts");
  await app.press("label:Draft test request");
  await app.waitUntil(() =>
    app
      .texts()
      .some((t) => t.includes("openFile:apps/host/src/artifacts/store.ts:143")),
  );
  await app.waitUntil(() =>
    app
      .texts()
      .some((t) =>
        t.includes("draft:Please add a concurrency test for store.ts"),
      ),
  );

  app.dispose();
});
