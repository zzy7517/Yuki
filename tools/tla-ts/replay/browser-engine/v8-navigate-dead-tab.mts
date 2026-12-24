// Replays V8 (navigate resolves on a dead tab) of docs/tla-ts-findings.md.
// Lead L4-2 (navigate succeeds on a dead tab).
// navigate() awaits loadWaiter.promise (tab.ts:778) and reads only outcome.timedOut (tab.ts:779-781).
// dispose() resolves pending waiters with {timedOut:false, cancelled:true} (tab.ts:1545-1549, 2364-2366).

import { CdpConnection } from "../../../../packages/browser-engine/src/cdp.ts";
import { CdpSession } from "../../../../packages/browser-engine/src/cdp-session.ts";
import { BrowserEngine } from "../../../../packages/browser-engine/src/engine.ts";
import type { EngineEvent } from "../../../../packages/browser-engine/src/types.ts";
import { BrowserTab } from "../../../../packages/browser-engine/src/tab.ts";
import {
  describeError,
  run,
  Hold,
  makeMockServer,
  settle,
  type FakeCdpServer,
} from "./helpers.mts";

type Outcome = readonly string[];

const settled = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    (value) => ["resolved", JSON.stringify(value)] as const,
    (error: unknown) => ["rejected", describeError(error)] as const,
  );

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 2000 && !predicate(); i += 1) {
    await Promise.resolve();
  }
  if (!predicate()) {
    throw new Error(`timeout waiting for ${label}`);
  }
}

function makeTab(server: FakeCdpServer): {
  conn: CdpConnection;
  session: CdpSession;
  tab: BrowserTab;
} {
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
  return { conn, session, tab };
}

// The new document never finishes loading: Page.navigate replies, no load event follows.
const neverLoads = (): { frameId: string; loaderId: string } => ({
  frameId: "main-frame",
  loaderId: "loader-2",
});

async function a_disposeDuringWaiter(): Promise<void> {
  console.log(
    "=== (a) tab.dispose() while navigate() waits for the load event ===",
  );
  const server = makeMockServer();
  server.onCommand("Page.navigate", neverLoads);
  const { conn, session, tab } = makeTab(server);
  await tab.initialize();
  const nav = settled(tab.navigate("https://next.test/home"));
  await until(
    () =>
      tab.info().loading &&
      server.calls.some((c) => c.method === "Page.navigate"),
    "navigate waiting",
  );
  await settle();
  console.log(
    "navigate() is parked on loadWaiter.promise: loading =",
    tab.info().loading,
  );
  tab.dispose();
  const outcome = await nav;
  console.log("after tab.dispose(): navigate()", outcome[0], "->", outcome[1]);
  console.log("tab.isDisposed() =", tab.isDisposed());
  session.dispose();
  conn.close();
}

async function b_disposeBeforeNavigate(): Promise<void> {
  console.log(
    "=== (b) control: navigate() called on an already disposed tab ===",
  );
  const server = makeMockServer();
  const { conn, session, tab } = makeTab(server);
  await tab.initialize();
  tab.dispose();
  console.log(
    "navigate()",
    ...(await settled(tab.navigate("https://next.test/home"))),
  );
  session.dispose();
  conn.close();
}

async function c_disposeDuringCommand(): Promise<void> {
  console.log(
    "=== (c) condition: tab.dispose() while the Page.navigate command itself is still in flight ===",
  );
  const server = makeMockServer();
  const hold = new Hold();
  server.onCommand("Page.navigate", async () => {
    hold.enter();
    await hold.promise;
    return neverLoads();
  });
  const { conn, session, tab } = makeTab(server);
  await tab.initialize();
  const nav = settled(tab.navigate("https://next.test/home"));
  await hold.entered;
  tab.dispose();
  console.log("navigate()", ...(await nav));
  hold.release();
  session.dispose();
  conn.close();
}

async function d_engineClosesTab(
  reasonCase: "explicit" | "target_destroyed",
): Promise<void> {
  console.log(
    `=== (d) engine level: ${reasonCase === "explicit" ? "engine.closeTab()" : "Target.targetDestroyed"} while a direct caller's tab.navigate() waits ===`,
  );
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const order: string[] = [];
  const engine = new BrowserEngine({
    mode: "attach",
    attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
    socketFactory: async () => server.createSocket(),
    idle: { tabIdleTimeoutMs: 0 },
    onEvent: (event) => {
      events.push(event);
      if (event.type === "tabClosed") {
        order.push(`tabClosed(${event.reason})`);
      }
    },
  });
  server.onCommand("Page.navigate", (call) =>
    call.sessionId === "sess_1" ? { frameId: "frame_sess_1" } : neverLoads(),
  );
  const info = await engine.openTab();
  const tab = engine.getTab(info.tabId);
  server.onCommand("Page.navigate", neverLoads);
  const nav = settled(tab.navigate("https://next.test/home")).then((value) => {
    order.push("navigate() settled");
    return value;
  });
  await until(() => tab.info().loading, "navigate waiting");
  await settle();
  if (reasonCase === "explicit") {
    await engine.closeTab(info.tabId);
  } else {
    server.emitEvent("Target.targetDestroyed", { targetId: tab.targetId });
    await settle();
  }
  const outcome = await nav;
  console.log("order:", JSON.stringify(order));
  console.log("navigate()", outcome[0], "->", outcome[1]);
  console.log(
    "engine.listTabs():",
    engine.listTabs().length,
    "| tab.isDisposed():",
    tab.isDisposed(),
  );
  await engine.close();
}

async function main(): Promise<void> {
  await a_disposeDuringWaiter();
  await b_disposeBeforeNavigate();
  await c_disposeDuringCommand();
  await d_engineClosesTab("explicit");
  await d_engineClosesTab("target_destroyed");
}

run(main);
