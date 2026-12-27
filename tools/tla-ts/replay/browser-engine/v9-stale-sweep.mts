// Replays V9 (stale idle sweep closes a tab in use) of docs/tla-ts-findings.md.
// Lead E7-5 (stale sweep): sweepIdleTabs() computes toReap once (engine.ts:463-474) and then closes each
// with no re-check (engine.ts:475-480). Scenario: two idle tabs due; the first close is parked on its
// Target.closeTarget reply; meanwhile tab B gains a viewer (or is in an agent navigation).

import { BrowserEngine } from "../../../../packages/browser-engine/src/engine.ts";
import type { EngineEvent } from "../../../../packages/browser-engine/src/types.ts";
import { describeError, run, Hold, makeMockServer } from "./helpers.mts";

async function sweepScenario(
  variant: "viewer" | "agent-navigate",
): Promise<void> {
  console.log(`=== sweep with two idle tabs; mid-sweep: ${variant} on B ===`);
  let now = 1000;
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const engine = new BrowserEngine({
    mode: "attach",
    attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
    socketFactory: async () => server.createSocket(),
    // large sweep interval so the setInterval (engine.ts:1437) never fires inside this script
    idle: { tabIdleTimeoutMs: 5000, tabSweepIntervalMs: 3_600_000 },
    now: () => now,
    onEvent: (event) => {
      events.push(event);
    },
  });
  const a = await engine.openTab();
  const b = await engine.openTab();
  now += 6000; // both are past tabIdleTimeoutMs
  const label = (tabId: string): string =>
    tabId === a.tabId ? "A" : tabId === b.tabId ? "B" : tabId;

  const holdA = new Hold();
  server.onCommand("Target.closeTarget", async (call) => {
    if (call.params?.targetId === a.targetId) {
      holdA.enter();
      await holdA.promise;
    }
    return { success: true };
  });
  // B's navigation never loads: Page.navigate replies, no load event follows.
  server.onCommand("Page.navigate", (call) => ({
    frameId: call.sessionId === "sess_2" ? "frame_sess_2" : "main",
    loaderId: "loader-2",
  }));

  const tabB = engine.getTab(b.tabId);
  const sweep = engine.sweepIdleTabs();
  await holdA.entered; // A is deleted+disposed and parked on Target.closeTarget; B is next in toReap
  console.log(
    "mid-sweep, A parked on Target.closeTarget: listTabs =",
    engine
      .listTabs()
      .map((t) => label(t.tabId))
      .join(","),
  );

  let pending: Promise<readonly string[]> | null = null;
  if (variant === "viewer") {
    await tabB.attachScreencast("viewer-1", { onFrame: () => {} });
  } else {
    pending = tabB.navigate("https://next.test/slow", { actor: "agent" }).then(
      (value) => ["resolved", JSON.stringify(value)] as const,
      (error: unknown) => ["rejected", describeError(error)] as const,
    );
    // let navigate() get past the Page.navigate reply and park on its load waiter
    for (let i = 0; i < 2000 && !tabB.info().loading; i += 1) {
      await Promise.resolve();
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  now += 1000; // B was just used: a fresh sweep would no longer select it
  console.log(
    `B now: viewerCount=${String(tabB.viewerCount())} controller=${tabB.controller()} idleFor=${String(now - tabB.lastActivityAt())}ms (timeout 5000ms)`,
  );

  holdA.release();
  const reaped = await sweep;
  console.log("sweepIdleTabs() returned:", JSON.stringify(reaped.map(label)));
  console.log(
    "listTabs after sweep:",
    engine
      .listTabs()
      .map((t) => label(t.tabId))
      .join(",") || "(none)",
  );
  console.log(
    "tabClosed events:",
    JSON.stringify(
      events
        .filter((e) => e.type === "tabClosed")
        .map((e) =>
          e.type === "tabClosed" ? `${label(e.tabId)}:${e.reason}` : "",
        ),
    ),
  );
  if (pending !== null) {
    // A surviving navigation can now finish normally.
    server.emitEvent(
      "Page.lifecycleEvent",
      { name: "load", frameId: "frame_sess_2", loaderId: "loader-2" },
      "sess_2",
    );
    server.emitEvent("Page.loadEventFired", {}, "sess_2");
    console.log("B's navigate() settled:", JSON.stringify(await pending));
  }
  console.log("B isDisposed:", tabB.isDisposed());
  await engine.close();
}

async function main(): Promise<void> {
  await sweepScenario("viewer");
  await sweepScenario("agent-navigate");
}

run(main);
