// Replays V7 (shared browser context released twice) of docs/tla-ts-findings.md.
// Lead E7-1 (double context release).
// Sequence on the REAL BrowserEngine (attach mode, fake socket, no I/O):
//   1. openTab(A) in a shared named isolated context            -> refCount 1 (engine.ts:1248-1253)
//   2. openTab(B) same context, parked inside tab.initialize()  -> refCount 2; B registered (engine.ts:980-984)
//   3. Target.targetDestroyed(B)                                 -> #closeTabInternal -> #releaseContext (#1, engine.ts:716-719, 1390-1392)
//   4. initialize() rejects (session disposed)                   -> catch -> #releaseContext (#2, engine.ts:992-1005)
// Refcount is private, so the observation is the wire: Target.disposeBrowserContext for the shared
// context while A is still registered, and exactly one such command ever.

import { BrowserEngine } from "../../../../packages/browser-engine/src/engine.ts";
import type { EngineEvent } from "../../../../packages/browser-engine/src/types.ts";
import {
  describeError,
  run,
  Hold,
  makeMockServer,
  settle,
} from "./helpers.mts";

const ATTACH = { target: "ws://127.0.0.1:9222/devtools/browser/mock" };

function newEngine(
  server: ReturnType<typeof makeMockServer>,
  events: EngineEvent[],
): BrowserEngine {
  return new BrowserEngine({
    mode: "attach",
    attach: ATTACH,
    socketFactory: async () => server.createSocket(),
    idle: { tabIdleTimeoutMs: 0 },
    onEvent: (event) => {
      events.push(event);
    },
  });
}

const disposers = (server: ReturnType<typeof makeMockServer>): string[] =>
  server.calls
    .filter((c) => c.method === "Target.disposeBrowserContext")
    .map((c) => String(c.params?.browserContextId));
const shortEvents = (events: EngineEvent[]): string[] =>
  events.map((e) =>
    e.type === "tabClosed" ? `${e.type}(${e.reason})` : e.type,
  );

async function sharedIsolatedWithDestroy(): Promise<void> {
  console.log(
    "=== scenario 1: shared named isolated context, sibling B destroyed inside initialize() ===",
  );
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const engine = newEngine(server, events);
  const hold = new Hold();
  let parked = false;
  server.onCommand("Log.enable", async (call) => {
    if (!parked && call.sessionId === "sess_2") {
      parked = true;
      hold.enter();
      await hold.promise;
    }
    return {};
  });
  const tabs = (): string =>
    engine
      .listTabs()
      .map((t) => `${t.tabId}@${t.contextKey}`)
      .join(", ");

  const a = await engine.openTab({ context: { isolated: "ws-a" } });
  const openingB = engine.openTab({ context: { isolated: "ws-a" } });
  openingB.catch(() => {});
  await hold.entered;
  console.log(
    "1-2 B parked inside tab.initialize(): listTabs =",
    tabs(),
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
  console.log(
    "   context so far:",
    server.calls.filter((c) => c.method === "Target.createBrowserContext")
      .length,
    "createBrowserContext",
  );

  server.emitEvent("Target.targetDestroyed", { targetId: "tgt_2" });
  console.log(
    "3 after targetDestroyed(tgt_2): listTabs =",
    tabs(),
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );

  hold.release();
  const outcome = await openingB.then(
    (t) => `resolved ${t.tabId}`,
    (error: unknown) => `rejected ${describeError(error)}`,
  );
  await settle();
  console.log("4 openTab(B) settled:", outcome);
  console.log(
    "   listTabs =",
    tabs(),
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
  console.log(
    "   sibling A: registered =",
    engine.listTabs().some((t) => t.tabId === a.tabId),
    "isDisposed =",
    engine.getTab(a.tabId).isDisposed(),
    "targetId =",
    engine.getTab(a.tabId).targetId,
  );
  console.log(
    "   commands touching tgt_2:",
    JSON.stringify(
      server.calls
        .filter((c) => c.params?.targetId === "tgt_2")
        .map((c) => c.method),
    ),
  );
  console.log("   events:", JSON.stringify(shortEvents(events)));
  const earlyDispose = disposers(server).length;

  // EMULATION of browser semantics (not engine code): CDP Target.disposeBrowserContext discards the
  // pages of that context, so Chromium would report targetDestroyed for A's target.
  if (earlyDispose > 0) {
    server.emitEvent("Target.targetDestroyed", { targetId: a.targetId });
    await settle();
    console.log(
      "   [browser emulation] pages of a disposed context are closed -> targetDestroyed(tgt_1): listTabs =",
      tabs(),
      "events:",
      JSON.stringify(shortEvents(events)),
    );
  }
  await engine.close();
  console.log(
    "   after engine.close(): disposeBrowserContext total =",
    disposers(server).length,
    "(the sibling's own close found no context record to release)",
  );
}

async function sharedIsolatedControl(): Promise<void> {
  console.log("=== control 1: same, no targetDestroyed ===");
  const server = makeMockServer();
  const engine = newEngine(server, []);
  const hold = new Hold();
  let parked = false;
  server.onCommand("Log.enable", async (call) => {
    if (!parked && call.sessionId === "sess_2") {
      parked = true;
      hold.enter();
      await hold.promise;
    }
    return {};
  });
  const a = await engine.openTab({ context: { isolated: "ws-a" } });
  const openingB = engine.openTab({ context: { isolated: "ws-a" } });
  await hold.entered;
  hold.release();
  const b = await openingB;
  console.log(
    "no targetDestroyed: A =",
    a.tabId,
    "B =",
    b.tabId,
    "| listTabs =",
    engine.listTabs().length,
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
  await engine.closeTab(a.tabId);
  console.log(
    "closeTab(A): disposeBrowserContext =",
    JSON.stringify(disposers(server)),
    "(shared context kept while B lives)",
  );
  await engine.close();
  console.log(
    "engine.close(): disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
}

async function incognitoParentPopup(): Promise<void> {
  console.log(
    "=== scenario 2: incognito parent, popup destroyed inside initialize() during adoption ===",
  );
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const engine = newEngine(server, events);
  const hold = new Hold();
  let parked = false;
  server.onCommand("Log.enable", async (call) => {
    if (!parked && call.sessionId === "sess_2") {
      parked = true;
      hold.enter();
      await hold.promise;
    }
    return {};
  });
  const parent = await engine.openTab({ context: "incognito" });
  server.emitEvent("Target.targetCreated", {
    targetInfo: {
      type: "page",
      openerId: parent.targetId,
      targetId: "popup_1",
    },
  });
  await hold.entered;
  console.log(
    "popup parked inside tab.initialize(): listTabs =",
    engine
      .listTabs()
      .map((t) => `${t.tabId}@${t.contextKey}`)
      .join(", "),
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
  server.emitEvent("Target.targetDestroyed", { targetId: "popup_1" });
  hold.release();
  await settle(200);
  console.log(
    "after targetDestroyed(popup_1): listTabs =",
    engine
      .listTabs()
      .map((t) => `${t.tabId}@${t.contextKey}`)
      .join(", "),
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
  console.log(
    "parent: isDisposed =",
    engine.getTab(parent.tabId).isDisposed(),
    "| events:",
    JSON.stringify(shortEvents(events)),
  );
  await engine.close();
  console.log(
    "after engine.close(): disposeBrowserContext =",
    JSON.stringify(disposers(server)),
  );
}

async function singleIncognitoTab(): Promise<void> {
  // Context with refCount 1: the second release finds no record, so the wire shows one dispose. Harmless variant.
  console.log(
    "=== control 2: single tab in its own incognito context, destroyed inside initialize() ===",
  );
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const engine = newEngine(server, events);
  const hold = new Hold();
  server.onCommand("Log.enable", async () => {
    hold.enter();
    await hold.promise;
    return {};
  });
  const opening = engine.openTab({ context: "incognito" });
  opening.catch(() => {});
  await hold.entered;
  server.emitEvent("Target.targetDestroyed", { targetId: "tgt_1" });
  hold.release();
  const outcome = await opening.then(
    () => "resolved",
    (error: unknown) => `rejected ${describeError(error)}`,
  );
  await settle();
  console.log(
    "openTab:",
    outcome,
    "| listTabs =",
    engine.listTabs().length,
    "| disposeBrowserContext =",
    JSON.stringify(disposers(server)),
    "| events:",
    JSON.stringify(shortEvents(events)),
  );
  await engine.close();
}

async function main(): Promise<void> {
  await sharedIsolatedWithDestroy();
  await sharedIsolatedControl();
  await incognitoParentPopup();
  await singleIncognitoTab();
}

run(main);
