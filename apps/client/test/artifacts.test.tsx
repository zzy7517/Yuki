import { readOverWire } from "../src/services/downloads";
import { buildMenu } from "@yuki/client-contracts/composer-menu";
import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import {
  extractArtifactCitations,
  formatArtifactAnnotation,
  splitMarkdownBlocks,
} from "../src/pages/chat/artifact-annotation";
import { upsertArtifactTab } from "../src/pages/chat/center-tabs-state";
import {
  artifactHtmlDocument,
  artifactSvgDocument,
} from "../src/pages/chat/widgets/artifact-webview";
import {
  clearArtifactKv,
  countScopedArtifacts,
  hasArtifactDrafts,
  hasLiveArtifactsList,
  isArtifactDeleted,
  readArtifactBytes,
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

  // Open the chat and verify widget & message save-as-artifact are gated off
  await app.press("text:Architecture Review");
  await app.waitFor("text:Published the updated architecture plan.");
  expect(app.shows("label:Save as artifact")).toBe(false);
  expect(app.shows("label:Save reply as artifact")).toBe(false);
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
    network: {
      "GET http://example.invalid/artifacts/art-img/v1/screenshot.png": {
        headers: { "content-type": "image/png" },
        body: "picture bytes",
      },
    },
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
  await app.waitFor("id:artifact-image-stage >> id:picture-image");
  await app.press("label:1:1");
  await app.press("label:Fullscreen");
  await app.waitFor("id:fullscreen-image-ground");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:fullscreen-image-ground"));
  expect(app.shows("label:Fit")).toBe(true);
  await app.press("label:Fit");
  expect(app.shows("label:1:1")).toBe(true);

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

  // CJK adjacency, brackets, and backticks are extracted while email-like prefixes are ignored
  const cjkCitations = extractArtifactCitations(
    "请看@artifact:art-plan的改动、(@artifact:art-2)、`@artifact:art-3`和[@artifact:art-4]，忽略foo@artifact:nope和a.b@artifact:nope2",
  );
  expect(cjkCitations.map((c) => c.artifactId)).toEqual([
    "art-plan",
    "art-2",
    "art-3",
    "art-4",
  ]);

  // Explicitly passing version: undefined unpins an existing artifact tab back to latest
  const pinned = upsertArtifactTab([], {
    artifactId: "art-plan",
    title: "Plan",
    version: 2,
    mode: "preview",
  });
  expect((pinned.tabs[0] as { version?: number }).version).toBe(2);
  const unpinned = upsertArtifactTab(pinned.tabs, {
    artifactId: "art-plan",
    version: undefined,
    mode: "preview",
  });
  expect((unpinned.tabs[0] as { version?: number }).version).toBeUndefined();
});

test("Pin/Unpin metadata push does NOT reload text or unmount ArtifactViewer", async () => {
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
  await app.waitFor("id:artifact-markdown-preview");

  const readsBefore = calls(app).filter((line) =>
    line.startsWith("artifacts.readText "),
  ).length;
  expect(readsBefore).toBe(1);

  await app.press("id:center-artifact-view-art-plan >> label:Artifact actions");
  await app.waitFor("text:Unpin artifact");
  await app.press("text:Unpin artifact");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("artifacts.updateMeta ")),
  );
  expect(app.shows("id:artifact-markdown-preview")).toBe(true);
  const readsAfter = calls(app).filter((line) =>
    line.startsWith("artifacts.readText "),
  ).length;
  expect(readsAfter).toBe(readsBefore);
  app.dispose();
});

test("deleting the last artifact empties the list without ghost fallback and marks ArtifactCard deleted", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/single",
  });
  await app.waitFor("id:desktop-sidebar >> label:Artifacts");
  await app.press("id:desktop-sidebar >> label:Artifacts");
  await app.waitFor("id:artifact-library-row-art-plan");

  await app.press("id:artifact-library-row-art-plan >> label:Artifact actions");
  await app.waitFor("text:Delete artifact");
  await app.press("text:Delete artifact");
  await app.waitFor("text:No artifacts yet");
  expect(app.shows("id:artifact-library-row-art-plan")).toBe(false);

  // Navigate to the chat and verify ArtifactCard reflects the deleted state
  await app.press("text:Architecture Review");
  await app.waitFor("id:artifact-card-art-plan");
  await app.waitFor("id:artifact-card-art-plan >> text:Artifact deleted");
  expect(app.shows("id:artifact-card-art-plan >> label:Open")).toBe(false);
  app.dispose();
});

test("open annotation draft allows Compare and View latest without blocking version switches", async () => {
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

  // Open annotation on v2, then bump live version to v3
  await app.press("id:artifact-md-annotate-1");
  await app.waitFor("id:artifact-annotation-box");
  await app.press("label:fixture-bump-v3");
  await app.waitFor("id:artifact-annotation-stale");
  await app.waitFor("id:artifact-newer-banner");

  // Compare from the newer-version banner works while annotation box stays open
  await app.press("id:artifact-newer-banner >> label:Compare");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("artifacts.diff ") &&
        line.includes('"fromVersion":2') &&
        line.includes('"toVersion":3'),
    ),
  );
  expect(app.shows("id:artifact-annotation-box")).toBe(true);

  // Switch back to Preview and verify v3 content is loaded (unpinned to latest)
  await app.press("id:center-artifact-view-art-plan >> text:Preview");
  await app.waitFor("text:Version 3 after review.");
  app.dispose();
});

test("reply-actions Save reply as artifact calls artifacts.createFromMessage and shows Open toast", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("id:save-message-artifact-m-2");

  await app.press("label:Save reply as artifact");
  await app.waitUntil(() =>
    calls(app).some(
      (line) =>
        line.startsWith("artifacts.createFromMessage ") &&
        line.includes('"messageId":"m-2"'),
    ),
  );
  await app.waitFor("text:Saved as artifact");
  app.dispose();
});

test("clearArtifactKv uses atomic artifacts.kvClear and falls back sequentially; Relay reads reject premature EOF and missing readChunk", async () => {
  const modernCalls: string[] = [];
  await clearArtifactKv(
    {
      can: (op) => op === "artifacts.kvClear",
      call: async (target, action, args) => {
        modernCalls.push(`${target}.${action}:${JSON.stringify(args)}`);
        return { ok: true, kvBytes: 0 } as never;
      },
    },
    "art-dash",
  );
  expect(modernCalls).toEqual(['artifacts.kvClear:{"artifactId":"art-dash"}']);

  const legacyCalls: string[] = [];
  await clearArtifactKv(
    {
      can: (op) => op === "artifacts.kvList" || op === "artifacts.kvDelete",
      call: async (target, action, args) => {
        legacyCalls.push(`${target}.${action}:${JSON.stringify(args)}`);
        if (action === "kvList") {
          return { entries: { a: 1, b: 2 }, kvBytes: 12 } as never;
        }
        return { ok: true, kvBytes: 0 } as never;
      },
    },
    "art-dash",
  );
  expect(legacyCalls).toEqual([
    'artifacts.kvList:{"artifactId":"art-dash"}',
    'artifacts.kvDelete:{"artifactId":"art-dash","key":"a"}',
    'artifacts.kvDelete:{"artifactId":"art-dash","key":"b"}',
  ]);

  // Premature EOF over Wire throws instead of silently truncating
  await expect(
    readOverWire({
      artifact: { artifactId: "art-1", version: 1 },
      readArtifact: async () => ({
        data: "",
        offset: 0,
        nextOffset: 0,
        size: 100,
        contentType: "text/plain",
        name: "a.txt",
        done: false,
      }),
    }),
  ).rejects.toThrow("Unexpected empty chunk");

  // Relay connection without artifacts.readChunk fails fast
  await expect(
    readArtifactBytes(
      {
        address: signal({
          origin: "https://relay.invalid",
          relay: {
            url: "wss://relay.invalid",
            relayHostId: "host-1",
            relayEpoch: 1,
            hostName: "studio",
            hostX25519PubB64: "",
            hostEd25519PubB64: "",
            directOrigins: [],
            deviceId: "dev-1",
            deviceEd25519PubB64: "",
            deviceEd25519PrivatePkcs8B64: "",
            resumeBundle: {
              epoch: 1,
              sessionId: "s-1",
              resumeToken: "t-1",
            } as never,
            mode: "relay-only",
          },
        }),
        can: () => false,
        call: async () => {
          throw new Error("should not call");
        },
      },
      "art-1",
      1,
      "a.txt",
    ),
  ).rejects.toThrow("artifacts.readChunk");
});

test("isArtifactDeleted ignores stale hello snapshot (version 0) and reacts to live delete/restore", () => {
  const makeSummary = (
    id: string,
    archivedAt: number | null = null,
  ): {
    id: string;
    archivedAt: number | null;
  } => ({ id, archivedAt });

  const state = signal<{
    targets: Record<
      string,
      { sections: Record<string, unknown>; revisions: {}; version: number }
    >;
  }>({
    targets: {
      // Static `hello` eager snapshot (`version: 0`) before live subscription lands.
      artifacts: {
        sections: { list: [makeSummary("art-old")] },
        revisions: {},
        version: 0,
      },
    },
  });
  const fakeHost = {
    state,
    section: <T,>(target: string, key: string): T | undefined =>
      state().targets[target]?.sections[key] as T | undefined,
  };

  // Newly created artifact absent from stale `hello` snapshot is NOT treated as deleted.
  expect(hasLiveArtifactsList(fakeHost as never)).toBe(false);
  expect(isArtifactDeleted(fakeHost as never, "art-new")).toBe(false);
  expect(isArtifactDeleted(fakeHost as never, "art-old")).toBe(false);

  // Subscribed live snapshot arrives (`version: 1`) containing both artifacts.
  state.set({
    targets: {
      artifacts: {
        sections: { list: [makeSummary("art-old"), makeSummary("art-new")] },
        revisions: {},
        version: 1,
      },
    },
  });
  expect(hasLiveArtifactsList(fakeHost as never)).toBe(true);
  expect(isArtifactDeleted(fakeHost as never, "art-new")).toBe(false);

  // Live soft-delete removes `art-new` from subscribed list -> deleted becomes true.
  state.set({
    targets: {
      artifacts: {
        sections: { list: [makeSummary("art-old")] },
        revisions: {},
        version: 2,
      },
    },
  });
  expect(isArtifactDeleted(fakeHost as never, "art-new")).toBe(true);

  // Restore brings `art-new` back -> deleted becomes false again.
  state.set({
    targets: {
      artifacts: {
        sections: { list: [makeSummary("art-old"), makeSummary("art-new")] },
        revisions: {},
        version: 3,
      },
    },
  });
  expect(isArtifactDeleted(fakeHost as never, "art-new")).toBe(false);

  // Archived entry reports deleted, and stale `artifacts.<id>` (`version: 0`) does not falsely delete.
  state.set({
    targets: {
      artifacts: {
        sections: { list: [makeSummary("art-archived", 1234)] },
        revisions: {},
        version: 0,
      },
      "artifacts.art-stale": {
        sections: { meta: null },
        revisions: {},
        version: 0,
      },
      "artifacts.art-gone": {
        sections: { meta: null },
        revisions: {},
        version: 1,
      },
    },
  });
  expect(isArtifactDeleted(fakeHost as never, "art-archived")).toBe(true);
  expect(isArtifactDeleted(fakeHost as never, "art-stale")).toBe(false);
  expect(isArtifactDeleted(fakeHost as never, "art-gone")).toBe(true);

  // countScopedArtifacts filters by scope and ignores archived artifacts with zero RPCs.
  const scopedHost = {
    can: (op: string) => op === "artifacts.list",
    section: <T,>(target: string, key: string): T | undefined =>
      target === "artifacts" && key === "list"
        ? ([
            { id: "a1", taskId: "t1", conversationId: "c1", archivedAt: null },
            { id: "a2", taskId: "t1", conversationId: "c1", archivedAt: 100 },
            { id: "a3", taskId: null, conversationId: "c1", archivedAt: null },
          ] as unknown as T)
        : undefined,
  };
  expect(countScopedArtifacts(scopedHost as never, { taskId: "t1" })).toBe(1);
  expect(
    countScopedArtifacts(scopedHost as never, { conversationId: "c1" }),
  ).toBe(2);
  expect(countScopedArtifacts(scopedHost as never, { taskId: "t2" })).toBe(0);
});

test("new artifact card under stale hello snapshot stays openable without flashing deleted, then reflects delete and undo", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/stale-hello",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("id:artifact-card-art-plan");

  // Under stale `hello` snapshot (`version: 0`, empty list), card must NOT show "Artifact deleted",
  // and passive header/tab count reads must NOT fire duplicate `artifacts.list` RPCs.
  expect(app.shows("id:artifact-card-art-plan >> text:Artifact deleted")).toBe(
    false,
  );
  expect(calls(app).some((line) => line.startsWith("artifacts.list "))).toBe(
    false,
  );
  await app.waitFor("id:artifact-card-art-plan >> label:Open");

  // Clicking Open opens the center viewer cleanly without flashing "Artifact deleted".
  await app.press("id:artifact-card-art-plan >> label:Open");
  await app.waitFor("id:center-artifact-view-art-plan");
  expect(app.shows("id:artifact-viewer-deleted")).toBe(false);
  await app.waitFor("id:artifact-markdown-preview");

  // Return to main chat, activate live subscription, delete, and restore.
  await app.press("id:center-tab-main");
  await app.press("label:fixture-subscribe-live");
  expect(app.shows("id:artifact-card-art-plan >> text:Artifact deleted")).toBe(
    false,
  );

  await app.press("label:fixture-delete-plan");
  await app.waitFor("id:artifact-card-art-plan >> text:Artifact deleted");
  expect(app.shows("id:artifact-card-art-plan >> label:Open")).toBe(false);

  await app.press("label:fixture-restore-plan");
  await app.waitFor("id:artifact-card-art-plan >> label:Open");
  expect(app.shows("id:artifact-card-art-plan >> text:Artifact deleted")).toBe(
    false,
  );
  app.dispose();
});

test("ordinary chat right sidebar Artifacts tab shows live count, omits 0, and shows collapsed header count", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Architecture Review");
  await app.press("text:Architecture Review");
  await app.waitFor("id:panel-header-toggle");

  // Right panel Artifacts tab shows live count 4 for chat-1 and opens the scoped list.
  await app.waitFor("label:Panel >> label:Artifacts");
  await app.waitFor("label:Panel >> text:4");
  await app.press("label:Panel >> label:Artifacts");
  await app.waitFor("id:artifact-list-panel");
  await app.waitFor("id:artifact-list-row-art-plan");

  // Collapsing the right panel shows restrained artifact count on the header toggle button.
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel · 4 artifacts");
  await app.press("label:Show panel · 4 artifacts");
  await app.waitFor("id:artifact-list-panel");

  // Switching to a chat with 0 artifacts hides any redundant 0 on the Artifacts tab and collapsed button.
  await app.press("text:Empty Chat");
  await app.waitFor("label:Hide panel");
  expect(app.shows("label:Panel >> text:0")).toBe(false);
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  app.dispose();
});

test("task right workspace panel shows live Artifacts tab count, omits 0, and surfaces collapsed count in task header", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/tasks?variant=task-artifacts",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Deliver architecture report");
  await app.press("text:Deliver architecture report");

  // Task right workspace panel Artifacts tab shows count 2 and opens the task's artifact list.
  await app.waitFor("id:workspace-tab-artifacts");
  await app.waitFor("id:workspace-tab-artifacts-count");
  expect(app.shows("id:workspace-tab-artifacts >> text:2")).toBe(true);

  await app.press("id:workspace-tab-artifacts");
  await app.waitFor("id:artifact-list-panel");
  await app.waitFor("id:artifact-list-row-art-task-1");
  await app.waitFor("id:artifact-list-row-art-task-2");

  // Clicking a task artifact opens it in the central ArtifactViewer.
  await app.press("id:artifact-list-row-art-task-1 >> label:Task Spec v1");
  await app.waitFor("id:center-artifact-view-art-task-1");
  await app.waitFor("text:Task deliverable body.");

  // Collapsing the task right sidebar shows restrained count in the top-bar toggle button.
  await app.press("id:task-workspace-toggle");
  await app.waitUntil(() => !app.shows("id:workspace-panel"));
  await app.waitFor("label:Workspace · 2 artifacts");
  expect(app.shows("id:task-workspace-button >> text:2")).toBe(true);

  // Expanding restores the clean icon-only toggle; clearing artifacts hides redundant 0.
  await app.press("id:task-workspace-toggle");
  await app.waitFor("id:workspace-panel");
  await app.waitFor("label:Workspace");

  await app.press("label:fixture-clear-task-artifacts");
  await app.waitUntil(() => !app.shows("id:workspace-tab-artifacts-count"));

  // Adding a new artifact updates the tab count live back to 1.
  await app.press("label:fixture-add-task-artifact");
  await app.waitFor("id:workspace-tab-artifacts-count");
  expect(app.shows("id:workspace-tab-artifacts >> text:1")).toBe(true);
  app.dispose();
});

test("Workspace subscribes to live artifacts target on Wire hello when supported, and skips it on legacy hosts", async () => {
  const supported = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/wire-sub",
  });
  await supported.waitUntil(() =>
    calls(supported).includes('wire.subscribe {"target":"artifacts"}'),
  );
  supported.dispose();

  const legacy = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/wire-sub-legacy",
  });
  await legacy.waitUntil(() =>
    calls(legacy).includes('wire.subscribe {"target":"conversations"}'),
  );
  expect(calls(legacy).includes('wire.subscribe {"target":"artifacts"}')).toBe(
    false,
  );
  legacy.dispose();
});

test("exposes template and LAN controls only on capable hosts, never shares until explicitly started", async () => {
  for (const variant of ["basic", "interactive-remote", "interactive"]) {
    const interactive = variant !== "basic";
    const app = await open(fixture, {
      platform: "web",
      width: 1440,
      height: 900,
      locale: "en-US",
      urlScheme: `yuki://fixture/${variant}`,
    });
    try {
      await app.waitFor("id:desktop-sidebar >> label:Artifacts");
      await app.press("id:desktop-sidebar >> label:Artifacts");
      await app.waitFor("id:artifact-library-row-art-dash");
      expect(app.shows("label:New from template")).toBe(interactive);
      await app.press(
        "id:artifact-library-row-art-dash >> label:Artifact actions",
      );
      await app.waitFor("text:Delete artifact");
      expect(app.shows("text:Open in browser")).toBe(variant === "interactive");
      expect(app.shows("text:Share on local network")).toBe(interactive);
      if (variant !== "interactive") {
        continue;
      }
      await app.press("text:Share on local network");
      await app.waitFor("label:Start sharing");
      expect(calls(app).some((line) => line.includes('"action":"start"'))).toBe(
        false,
      );
      await app.press("label:Start sharing");
      await app.waitFor("label:Copy link");
      await app.press("label:Stop sharing");
      await app.waitUntil(() =>
        calls(app).some((line) => line.includes('"action":"stop"')),
      );
      await app.press("label:New from template");
      await app.waitFor("text:Whiteboard");
      await app.press("text:Whiteboard");
      await app.waitFor("id:center-artifact-view-art-starter");
      expect(
        calls(app).some(
          (line) =>
            line.startsWith("artifacts.createFromTemplate ") &&
            line.includes('"type":"whiteboard"'),
        ),
      ).toBe(true);
    } finally {
      app.dispose();
    }
  }
});
