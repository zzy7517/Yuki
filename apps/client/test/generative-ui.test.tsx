import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import {
  diffInlineTokens,
  diffRowsOfHunk,
  evaluateOpenUiCached,
  openUiFrom,
  openUiToMarkdown,
  parseOpenUiCached,
  parseUnifiedPatchHunks,
  sanitizeWorkspacePath,
} from "../src/plugins";
import { computeNearViewportIds } from "../src/pages/chat/timeline-visibility";
import { widgetDocument } from "../src/pages/chat/widgets/widget-document";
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
  const rows = diffRowsOfHunk(expectPresent(hunks[0]));
  expect(rows[1]?.sign).toBe("-");
  expect(rows[2]?.sign).toBe("+");
  expect(rows[2]?.compare).toBe("const b = 2;");

  const { code } = expectPresent(completed);
  const { root } = evaluateOpenUiProgram(
    parseOpenUiLang(code),
    YUKI_OPENUI_LIBRARY,
  );
  const md = openUiToMarkdown("Test", root, code);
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

  // Finalized OpenUI parse/evaluate/diff helpers reuse bounded LRU caches across reopenings.
  const cachedCode = 'root = Walkthrough("Cached", "Desc", [Text("ok")])';
  const parsedA = parseOpenUiCached(cachedCode, false);
  const parsedB = parseOpenUiCached(cachedCode, false);
  expect(parsedB).toBe(parsedA);
  const evalA = evaluateOpenUiCached(cachedCode, parsedA);
  const evalB = evaluateOpenUiCached(cachedCode, parsedB);
  expect(evalB).toBe(evalA);
  // Streaming parses never pollute or alias the finalized cache.
  const streamingParsed = parseOpenUiCached(cachedCode, true);
  expect(streamingParsed).not.toBe(parsedA);

  const patch = "@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;";
  expect(parseUnifiedPatchHunks(patch, 1)).toBe(
    parseUnifiedPatchHunks(patch, 1),
  );
  const row = {
    old: 1,
    new: null,
    sign: "-" as const,
    text: "const x = 1;",
    compare: "const x = 2;",
  };
  expect(diffInlineTokens(row)).toBe(diffInlineTokens(row));
});

test("computeNearViewportIds gates offscreen history and widgetDocument inlines initial payload safely", () => {
  const rowIds = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];

  // Initial bottom-anchored mount activates only the tail 3 rows before List reports viewability.
  const initialTail = computeNearViewportIds({
    rowIds,
    visibleIds: undefined,
    fallbackAll: false,
  });
  expect([...(initialTail ?? [])]).toEqual(["m5", "m6", "m7"]);

  // Saved anchor mount activates rows around the anchor rather than the entire transcript.
  const aroundAnchor = computeNearViewportIds({
    rowIds,
    visibleIds: undefined,
    fallbackAll: false,
    anchorId: "m3",
  });
  expect([...(aroundAnchor ?? [])]).toEqual(["m1", "m2", "m3", "m4", "m5"]);

  // Reported visible rows include +/-1 pre-warm neighbor buffer.
  const reported = computeNearViewportIds({
    rowIds,
    visibleIds: new Set(["m4"]),
    fallbackAll: false,
  });
  expect([...(reported ?? [])]).toEqual(["m3", "m4", "m5"]);

  // Fallback when a host never reports viewability unlocks all rows.
  expect(
    computeNearViewportIds({
      rowIds,
      visibleIds: undefined,
      fallbackAll: true,
    }),
  ).toBeNull();

  // widgetDocument embeds initial theme + content for zero-RTT handoff while escaping </script>.
  const doc = widgetDocument("tok-1", {
    theme: { mode: "dark", colors: { "--color-text-primary": "#fff" } },
    content: { html: "<div>hi</div><script>alert(1)</script>", final: true },
  });
  expect(doc).toContain('sandbox="allow-scripts"');
  expect(doc).not.toContain("allow-same-origin");
  expect(doc).not.toContain("<script>alert(1)</script>");
  expect(doc).toContain(String.raw`\u003c/script\u003e`);
  expect(doc).toContain('port.postMessage({ kind: "theme"');
  expect(doc).toContain('port.postMessage({ kind: "content"');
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

  const resolveCalls = () =>
    app
      .texts()
      .flatMap((t) => t.split("\n"))
      .filter((line) => line.startsWith("call:generativeUi.resolveDiff:"));
  expect(resolveCalls()).toHaveLength(1);

  // Remounting OpenUiView (reopening the conversation) reuses the host-scoped DiffRef cache with 0 extra RPCs.
  await app.press("label:Remount OpenUi");
  await app.waitFor("text:if (v === 0) return false;");
  expect(resolveCalls()).toHaveLength(1);

  // Offscreen DiffRef does not fire RPC until the row enters the viewport buffer.
  expect(app.shows("text:export const deferredLoaded = 1;")).toBe(false);
  expect(app.shows("label:Drawing Deferred Chart…")).toBe(false);

  await app.press("label:Reveal offscreen row");
  await app.waitFor("text:export const deferredLoaded = 1;");
  expect(resolveCalls()).toHaveLength(2);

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

test("offscreen Widget does not arm startup timeout until scrolled near the viewport", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1200,
    height: 1600,
    locale: "en-US",
    clock: {},
  });

  // Even past the 8s startup timeout, the offscreen widget never mounts or fails.
  await expectPresent(app.clock).runFor(9000);
  expect(app.shows("text:Deferred Chart unavailable")).toBe(false);
  expect(app.shows("label:Drawing Deferred Chart…")).toBe(false);

  // Once revealed near the viewport, it mounts, shows drawing state, and arms timeout normally.
  await app.press("label:Reveal offscreen row");
  await expectPresent(app.clock).runFor(350);
  expect(app.shows("label:Drawing Deferred Chart…")).toBe(true);
  await expectPresent(app.clock).runFor(8000);
  expect(app.shows("text:Deferred Chart unavailable")).toBe(true);

  app.dispose();
});

test("OpenUI patch preserves annotations across file gaps and prefers new line numbers", async () => {
  const app = await open("./fixtures/openui-diff.tsx", {
    width: 390,
    height: 800,
    locale: "en-US",
  });
  const top = (text: string): number =>
    expectPresent(app.layout(`text:${text}`)).y;
  expect(app.shows("id:openui-patch")).toBe(true);
  expect(top("Summary")).toBeLessThan(top("oldFirst"));
  expect(top("Replacement")).toBeGreaterThan(top("newFirst"));
  expect(top("Replacement")).toBeLessThan(top("shared"));
  expect(top("Deletion")).toBeGreaterThan(top("removed"));
  expect(top("Deletion")).toBeLessThan(top("inserted"));
  expect(top("Addition")).toBeGreaterThan(top("inserted"));
  expect(top("Outside")).toBeGreaterThan(top("Addition"));
});

test("OpenUI tables preserve zero values and metrics when their section reopens", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 520,
    height: 2400,
    locale: "en-US",
  });
  const section = "label:Review totals";
  await app.waitFor(section);
  expect(app.shows("text:Files changed")).toBe(true);
  expect(app.shows("text:+1")).toBe(true);
  expect(app.shows("text:Changes per file")).toBe(true);
  expect(app.shows("text:Lines")).toBe(true);
  expect(app.shows("text:store.ts")).toBe(true);
  await app.press(section);
  expect(app.shows("text:store.ts")).toBe(false);
  await app.press(section);
  expect(app.shows("text:index.ts")).toBe(true);
  expect(app.shows("text:0")).toBe(true);
});
