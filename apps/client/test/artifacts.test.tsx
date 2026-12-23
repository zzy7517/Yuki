import { buildMenu } from "@yuki/client-contracts/composer-menu";
import { expect, open, test } from "nsh/test";
import {
  extractArtifactCitations,
  formatArtifactAnnotation,
  splitMarkdownBlocks,
} from "../src/pages/chat/artifact-annotation";
import {
  artifactHtmlDocument,
  artifactSvgDocument,
} from "../src/pages/chat/widgets/artifact-webview";
import {
  hasArtifactDrafts,
  registerArtifactDraft,
  touchArtifactDrafts,
} from "../src/services/artifacts";

const fixture = "./fixtures/artifacts.tsx";

type App = Awaited<ReturnType<typeof open>>;

const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => text.split("\n"))
    .filter((line) => line.length > 0);

test("hides Artifacts navigation and widget save button when host omits artifacts.* ops", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.waitFor("label:Projects");
  expect(app.shows("label:Artifacts")).toBe(false);

  // Open the chat and verify widget save-as-artifact is gated off
  await app.press("text:Architecture Review");
  await app.waitFor("text:Published the updated architecture plan.");
  expect(app.shows("label:Save as artifact")).toBe(false);
  app.dispose();
});

test("opens ArtifactCard into CenterArtifactTab across preview, source, diff, and HTML modes", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("id:artifact-card-art-plan");

  // Open Markdown artifact card
  await app.press("id:artifact-card-art-plan >> label:Open");
  await app.waitFor("id:center-artifact-view-art-plan");
  await app.waitFor("id:artifact-markdown-preview");
  await app.waitFor("text:Updated section with SSH recovery details.");

  // Switch to Source mode
  await app.press("id:center-artifact-view-art-plan >> text:Source");
  await app.waitFor("id:artifact-source-line-1");

  // Switch to Diff mode and verify artifacts.diff RPC + WorkspaceDiff render
  await app.press("id:center-artifact-view-art-plan >> text:Diff");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("artifacts.diff ")),
  );
  await app.waitFor("text:Updated section with SSH recovery details.");

  // Return to main chat tab and open HTML artifact card
  await app.press("id:center-tab-main");
  await app.waitFor("id:artifact-card-art-dash");
  await app.press("id:artifact-card-art-dash >> label:Open");
  await app.waitFor("id:center-artifact-view-art-dash");
  await app.waitFor("id:artifact-webview-html");
  app.dispose();
});

test("show_widget Save as artifact calls artifacts.createFromWidget with fallbackCode", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("label:Save as artifact");

  await app.press("label:Save as artifact");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("artifacts.createFromWidget ") &&
        line.includes("Quick Calculator Widget"),
    ),
  );
  await app.waitFor("label:Open in tab");
  app.dispose();
});

test("V2 Markdown block annotation detects stale version and sends formatted feedback", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("id:artifact-card-art-plan");
  await app.press("id:artifact-card-art-plan >> label:Open");
  await app.waitFor("id:artifact-md-annotate-1");

  // Click block annotate button on paragraph block
  await app.press("id:artifact-md-annotate-1");
  await app.waitFor("id:artifact-annotation-box");
  await app.type("label:Artifact feedback", "Please clarify retry timeout");

  // Attempting to close tab with unsent draft prompts ConfirmDialog
  await app.press("id:center-tab-close-artifact:art-plan");
  await app.waitFor("text:Discard unsent annotation?");
  await app.press("label:Cancel >> nth=1");

  // Simulate live v3 update while annotation draft targets v2 -> stale warning appears
  await app.press("label:fixture-bump-v3");
  await app.waitFor("id:artifact-annotation-stale");

  // Send feedback via conversations.send
  await app.press("label:Send feedback");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("conversations.send ") &&
        line.includes("[Artifact Annotation]") &&
        line.includes("Please clarify retry timeout") &&
        line.includes("expected_version=2"),
    ),
  );
  app.dispose();
});

test("Global Artifact Library supports search, filters, open viewer, and delete with undo", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:desktop-sidebar >> label:Artifacts");
  await app.press("id:desktop-sidebar >> label:Artifacts");
  await app.waitFor("id:artifacts-page");
  await app.waitFor("id:artifact-library-row-art-plan");
  await app.waitFor("id:artifact-library-row-art-dash");

  // Filter by Pinned only
  await app.press("label:Pinned only");
  expect(app.shows("id:artifact-library-row-art-plan")).toBe(true);
  expect(app.shows("id:artifact-library-row-art-dash")).toBe(false);
  await app.press("label:Pinned only");
  await app.waitFor("id:artifact-library-row-art-dash");

  // Open image artifact in right detail viewer
  await app.press(
    "id:artifact-library-row-art-img >> label:Preview Screenshot v1",
  );
  await app.waitFor("id:center-artifact-view-art-img");
  await app.waitFor("id:artifact-image-stage");

  // Open SVG artifact and verify strict SVG sandbox frame
  await app.press(
    "id:artifact-library-row-art-svg >> label:System Diagram SVG v1",
  );
  await app.waitFor("id:center-artifact-view-art-svg");
  await app.waitFor("id:artifact-webview-svg");

  // Delete an artifact and undo from toast
  await app.press("id:artifact-library-row-art-dash >> label:Artifact actions");
  await app.waitFor("text:Delete artifact");
  await app.press("text:Delete artifact");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("artifacts.delete ") && line.includes("art-dash"),
    ),
  );
  await app.waitFor("label:Undo");
  await app.press("label:Undo");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("artifacts.restore ") && line.includes("art-dash"),
    ),
  );
  app.dispose();
});

test("pure helpers: Markdown block splitting, sandbox security invariants, draft registry, and @artifact menu", () => {
  const blocks = splitMarkdownBlocks(
    "# Title\n\nFirst paragraph line 1\nline 2\n\n```ts\nconst x = 1;\n```\n\n- item a\n- item b",
  );
  expect(blocks.map((b) => [b.kind, b.startLine, b.endLine])).toEqual([
    ["heading", 1, 1],
    ["paragraph", 3, 4],
    ["code", 6, 8],
    ["list", 10, 11],
  ]);

  const formatted = formatArtifactAnnotation({
    artifactId: "art-plan",
    title: "Architecture Plan",
    version: 2,
    kind: "markdown",
    startLine: 3,
    endLine: 4,
    snippet: "First paragraph line 1\nline 2",
    feedback: "Tighten wording",
  });
  expect(formatted).toContain("[Artifact Annotation]");
  expect(formatted).toContain("L3-L4");
  expect(formatted).toContain("expected_version=2");

  // Dual-layer HTML sandbox omits allow-same-origin and exposes window.yuki + window.sendPrompt
  const htmlDoc = artifactHtmlDocument("tok123");
  expect(htmlDoc).toContain('sandbox="allow-scripts allow-forms"');
  expect(htmlDoc).not.toContain("allow-same-origin");
  expect(htmlDoc).toContain("window");
  expect(htmlDoc).toContain("isTrusted");

  // SVG sandbox enforces sandbox="" and script-src 'none'
  const svgDoc = artifactSvgDocument("tok456");
  expect(svgDoc).toContain('sandbox=""');
  expect(svgDoc).toContain("script-src 'none'");

  // Draft registry tracks dirty state for auto-upgrade safety
  const fakeHost = {};
  let dirty = false;
  const dispose = registerArtifactDraft(fakeHost, "tab-1", () => dirty);
  expect(hasArtifactDrafts(fakeHost)).toBe(false);
  dirty = true;
  touchArtifactDrafts(fakeHost);
  expect(hasArtifactDrafts(fakeHost)).toBe(true);
  dispose();
  expect(hasArtifactDrafts(fakeHost)).toBe(false);

  // @artifact mention menu & citation extraction
  const menu = buildMenu({
    text: "Check @art:plan",
    members: [],
    files: ["README.md"],
    artifacts: [
      {
        id: "art-plan",
        title: "Architecture Plan",
        kind: "markdown",
        version: 2,
        filename: "architecture-plan.md",
        projectId: "proj-1",
        updatedAt: 100,
      },
    ],
    tasks: [],
    dismissed: false,
  });
  expect(menu?.items[0]).toMatchObject({
    kind: "artifact",
    artifactId: "art-plan",
    value: "@artifact:art-plan ",
  });

  const citations = extractArtifactCitations(
    "Please review @artifact:art-plan and @artifact:art-dash.",
    [
      {
        id: "art-plan",
        title: "Architecture Plan",
        kind: "markdown",
        currentVersion: 2,
        filename: "architecture-plan.md",
        contentType: "text/markdown",
        size: 100,
        sha256: "abc",
        summary: "",
        projectId: null,
        taskId: null,
        conversationId: null,
        originMessageId: null,
        createdBy: { kind: "agent", agentId: null },
        sourceMachineId: null,
        pinned: false,
        kvBytes: 0,
        archivedAt: null,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
  );
  expect(citations).toEqual([
    { artifactId: "art-plan", title: "Architecture Plan", version: 2 },
    { artifactId: "art-dash" },
  ]);
});
