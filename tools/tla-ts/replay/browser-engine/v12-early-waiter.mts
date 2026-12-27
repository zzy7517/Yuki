// Replays V12 (stale load event resolves a navigation early) of docs/tla-ts-findings.md.
// Lead L4-1 (early waiter): navigate() registers its load waiter before sending Page.navigate
// (tab.ts:748 vs 750). The Page.loadEventFired listener has no frame/loader check (tab.ts:2370-2372), and the
// frameStoppedLoading / navigatedWithinDocument listeners pass anything when frameId === expectedFrameId or
// expectedFrameId is undefined (tab.ts:2373-2397). So an event left over from the previous document settles
// the new navigation's waiter.

import { CdpConnection } from "../../../../packages/browser-engine/src/cdp.ts";
import { CdpSession } from "../../../../packages/browser-engine/src/cdp-session.ts";
import { BrowserTab } from "../../../../packages/browser-engine/src/tab.ts";
import {
  describeError,
  run,
  makeMockServer,
  settle,
  type FakeCdpServer,
} from "./helpers.mts";

async function makeTab(
  server: FakeCdpServer,
): Promise<{ conn: CdpConnection; session: CdpSession; tab: BrowserTab }> {
  const conn = new CdpConnection(server.createSocket());
  const session = new CdpSession(conn, "sess-tab");
  const tab = new BrowserTab({
    tabId: "tab_1",
    targetId: "tgt_1",
    scope: "default",
    contextKey: "default",
    session,
    defaultViewport: { width: 1280, height: 800, dpr: 1 },
    allowedUploadRoots: [],
  });
  await tab.initialize();
  return { conn, session, tab };
}

const settled = (p: Promise<unknown>): Promise<readonly string[]> =>
  p.then(
    (value) => ["resolved", JSON.stringify(value)] as const,
    (error: unknown) => ["rejected", describeError(error)] as const,
  );

// The new document: Page.navigate is accepted, then nothing else arrives for it.
const newDocumentPending = (): Record<string, unknown> => ({
  frameId: "main-frame",
  loaderId: "loader-NEW",
});

async function a_staleLoadEvent(): Promise<void> {
  console.log(
    "=== (a) stale Page.loadEventFired (previous document) arrives after Page.navigate was accepted ===",
  );
  const server = makeMockServer();
  let url = "https://old.test/";
  server.onCommand("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "main-frame" } },
  }));
  server.onCommand("Page.getNavigationHistory", () => ({
    currentIndex: 0,
    entries: [{ id: 1, url, title: "" }],
  }));
  server.onCommand("Page.navigate", (call) => {
    url = String(call.params?.url);
    return newDocumentPending();
  });
  const { conn, session, tab } = await makeTab(server);
  console.log("mainFrameId =", tab.mainFrameId());

  const nav = settled(
    tab.navigate("https://new.test/page", { timeoutMs: 200 }),
  );
  await settle(200); // Page.navigate replied; the waiter is the only thing keeping navigate() pending
  console.log(
    "new document still loading: info().loading =",
    tab.info().loading,
    "| navigate() still pending",
  );
  server.emitEvent("Page.loadEventFired", {}, "sess-tab"); // left over from the previous document
  const early = await Promise.race([nav, settle(200)]);
  if (early) {
    console.log(
      "after the stale loadEventFired: navigate()",
      early[0],
      "after 0ms ->",
      early[1],
    );
  } else {
    server.emitEvent(
      "Page.lifecycleEvent",
      { name: "load", ...newDocumentPending() },
      "sess-tab",
    );
    console.log("waited for the new loader:", ...(await nav));
  }
  session.dispose();
  conn.close();
}

async function b_control(): Promise<void> {
  console.log("=== (b) control: same, no stale event ===");
  const server = makeMockServer();
  server.onCommand("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "main-frame" } },
  }));
  server.onCommand("Page.navigate", newDocumentPending);
  const { conn, session, tab } = await makeTab(server);
  const started = Date.now();
  const outcome = await settled(
    tab.navigate("https://new.test/page", { timeoutMs: 150 }),
  );
  console.log(
    `navigate() ${outcome[0]} after ${String(Date.now() - started)}ms ->`,
    outcome[1],
  );
  session.dispose();
  conn.close();
}

async function c_staleFrameStoppedSameFrame(): Promise<void> {
  console.log(
    "=== (c) variant: Page.frameStoppedLoading for the main frame id (same id before and after a navigation), stale ===",
  );
  const server = makeMockServer();
  server.onCommand("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "main-frame" } },
  }));
  server.onCommand("Page.navigate", newDocumentPending);
  const { conn, session, tab } = await makeTab(server);
  const nav = settled(
    tab.navigate("https://new.test/page", { timeoutMs: 200 }),
  );
  await settle(200);
  server.emitEvent(
    "Page.frameStoppedLoading",
    { frameId: "main-frame" },
    "sess-tab",
  );
  console.log("navigate()", ...(await nav));
  session.dispose();
  conn.close();
}

async function d_childFrameWhenMainFrameUnknown(): Promise<void> {
  console.log(
    "=== (d) variant: #mainFrameId unknown (Page.getFrameTree returned nothing) and Page.navigate returned no frameId -> a CHILD frame's frameStoppedLoading settles the waiter ===",
  );
  const server = makeMockServer();
  server.onCommand("Page.getFrameTree", () => ({}));
  server.onCommand("Page.navigate", () => ({}));
  const { conn, session, tab } = await makeTab(server);
  console.log("mainFrameId =", tab.mainFrameId());
  const nav = settled(
    tab.navigate("https://new.test/page", { timeoutMs: 200 }),
  );
  await settle(200);
  server.emitEvent(
    "Page.frameStoppedLoading",
    { frameId: "iframe-child-7" },
    "sess-tab",
  );
  console.log("navigate()", ...(await nav));
  session.dispose();
  conn.close();
}

async function e_childFrameFiltered(): Promise<void> {
  console.log(
    "=== (e) control: same child-frame event WITH a known main frame id is filtered (tab.ts:2375-2381) ===",
  );
  const server = makeMockServer();
  server.onCommand("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "main-frame" } },
  }));
  server.onCommand("Page.navigate", newDocumentPending);
  const { conn, session, tab } = await makeTab(server);
  const nav = settled(
    tab.navigate("https://new.test/page", { timeoutMs: 150 }),
  );
  await settle(200);
  server.emitEvent(
    "Page.frameStoppedLoading",
    { frameId: "iframe-child-7" },
    "sess-tab",
  );
  console.log("navigate()", ...(await nav));
  session.dispose();
  conn.close();
}

async function main(): Promise<void> {
  await a_staleLoadEvent();
  await b_control();
  await c_staleFrameStoppedSameFrame();
  await d_childFrameWhenMainFrameUnknown();
  await e_childFrameFiltered();
}

run(main);
