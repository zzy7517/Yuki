// Replays V10 (tab opened during closeAll is untracked) of docs/tla-ts-findings.md.
// Lead L9-1 (untracked live tab).
// node-runner.ts closeAllInternal: engines.clear() (989) -> await every engine.close() (995-999) -> tabs.clear() (1000).
// open() is not blocked in that window: `disposed` is only set by dispose() (2258) and openTail is free.
// REAL runner + REAL BrowserEngine underneath (attach mode: fake fetchImpl for /json/version, fake socket).

import { BrowserEngine } from "../../../../packages/browser-engine/src/engine.ts";
import { createBrowserNodeRunner } from "../../../../packages/browser-engine/src/node-runner.ts";
import type { BrowserEngineOptions } from "../../../../packages/browser-engine/src/types.ts";
import {
  describeError,
  run,
  Hold,
  makeMockServer,
  settle,
  type FakeCdpServer,
} from "./helpers.mts";

async function main(): Promise<void> {
  const hold = new Hold(); // parks engine 1's close on the Target.closeTarget of its live tab
  const sockets: FakeCdpServer[] = [];
  const engines: BrowserEngine[] = [];
  let now = 10_000;
  const closed: string[] = [];

  const fetchImpl = async (): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
  }> => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/fake",
        Browser: "Fake/1",
      }),
  });

  const runner = createBrowserNodeRunner({
    onFrame: () => {},
    onState: () => {},
    onClosed: (event) => {
      closed.push(`${event.browserId}:${event.reason}`);
    },
    createEngine: (engineOptions: BrowserEngineOptions) => {
      const isFirst = engines.length === 0;
      const engine = new BrowserEngine({
        ...engineOptions,
        fetchImpl,
        socketFactory: async () => {
          const server = makeMockServer();
          server.onCommand("Page.navigate", (call) => {
            server.emitEvent("Page.loadEventFired", {}, call.sessionId);
            return { frameId: "main" };
          });
          if (isFirst) {
            server.onCommand("Target.closeTarget", async (call) => {
              if (call.params?.targetId === "tgt_1") {
                hold.enter();
                await hold.promise;
              }
              return { success: true };
            });
          }
          sockets.push(server);
          return server.createSocket();
        },
      });
      engines.push(engine);
      return engine;
    },
    // 0 disables the idle-attach branch of tick() (node-runner.ts:2186-2197) so the path under test is closeAll("idle_timeout")
    browserIdleTimeoutMs: 0,
    tabIdleTimeoutMs: 0,
    unattendedMs: 1000,
    now: () => now,
  });
  const status = (): string => JSON.stringify(runner.status());

  const t1 = await runner.open({
    scope: "ws",
    mode: "attach",
    attachPort: 9222,
  });
  console.log(
    "1 open() t1:",
    t1.browserId,
    "| status",
    status(),
    "| engines created:",
    engines.length,
  );

  await runner.tick(now, false); // unattendedSince = now
  const ticking = runner.tick(now + 1000, false); // -> closeAll("idle_timeout")
  await hold.entered;
  console.log(
    "2 tick(): closeAll('idle_timeout') parked inside engine1.close() (Target.closeTarget of t1) | status",
    status(),
  );

  const t2 = await runner.open({
    scope: "ws",
    mode: "attach",
    attachPort: 9222,
  });
  console.log(
    "3 open() t2 during closeAll:",
    t2.browserId,
    "| hasTab(t2) =",
    runner.hasTab(t2.browserId),
    "| status",
    status(),
    "| engines created:",
    engines.length,
  );

  hold.release();
  await ticking;
  await settle(200);
  console.log(
    "4 closeAll finished: hasTab(t2) =",
    runner.hasTab(t2.browserId),
    "| hasLiveTabs() =",
    runner.hasLiveTabs(),
    "| hasInFlightCommands() =",
    runner.hasInFlightCommands(),
    "| status",
    status(),
  );
  console.log(
    "   onClosed events:",
    JSON.stringify(closed),
    "(nothing for t2)",
  );
  const engine2 = engines[1];
  if (engine2 === undefined) {
    throw new Error("engine 2 was not created");
  }
  console.log(
    "   engine2.isRunning() =",
    engine2.isRunning(),
    "| engine2.listTabs() =",
    engine2
      .listTabs()
      .map((t) => t.tabId)
      .join(","),
    "| tab t2 isDisposed() =",
    engine2.getTab(t2.browserId).isDisposed(),
  );
  try {
    await runner.command({
      browserId: t2.browserId,
      actor: "agent",
      command: { kind: "navigate", url: "https://example.test/" },
    });
    console.log("   command(t2): resolved");
  } catch (error: unknown) {
    console.log("   command(t2) ->", describeError(error));
  }
  // A later unattended sweep does not recover it either: nothing tracks t2, so nothing ever closes it.
  for (let i = 2; i <= 12; i += 1) {
    await runner.tick(now + 1000 * i, false);
  }
  console.log(
    "   after 12 more unattended ticks: engine2 tabs =",
    engine2
      .listTabs()
      .map((t) => t.tabId)
      .join(","),
    "| runner status",
    status(),
  );

  for (const engine of engines) {
    await engine.close();
  }
  console.log("cleanup done");
}

run(main);
