// Replays V17 (host-side idle sweep) of docs/tla-ts-findings.md.
// Lead 5 (survey L2e): TaskBrowsers.sweepIdleTabs() (browser.ts:1021-1042) is the only code that
// reaps idle ssh/client tabs from the host side, and nothing in production calls it.
// REAL: TaskBrowsers, createSshBrowserNode, createWire. FAKE: the daemon, the clock, socket 1.
// The "no caller" half is a grep (see FINDINGS.md); this script is the "what the call does" half.
import { browserEventTarget } from "../../../../packages/client-contracts/src/index.ts";
import { flush, makeFakeDaemon, makeHarness } from "./_fakes.mts";

const OWNER = "task-a";
const h = makeHarness();
const daemon = makeFakeDaemon({ machineId: "mach-a", label: "Mac" });
h.browsers.registerSshNode(daemon.rpc);
const { browser } = await h.browsers.open(OWNER, undefined, {
  url: "https://example.com",
});
const id = browser.browserId as string;
h.wire.subscribe(1, browserEventTarget(id));
const events: string[] = [];
h.wire.attachSink((addressed) => {
  const frame = addressed.frame as Record<string, any>;
  if (frame.type === "event") {
    events.push(
      `${String(frame.name)}${frame.name === "closed" ? ` reason=${String(frame.data.reason)}` : ""}`,
    );
  }
});

const timers = (): string =>
  JSON.stringify(
    (process.getActiveResourcesInfo?.() ?? []).filter(
      (r) => r === "Timeout" || r === "Immediate",
    ),
  );

console.log(
  `(1) one ssh tab open, unviewed, idle: list() -> ${JSON.stringify((await h.browsers.list(OWNER, undefined)).browsers.map((b) => b.browserId))}`,
);
console.log(
  `    timers held by this process: ${timers()}   (TaskBrowsers owns none; the only sweep interval it passes goes to the local engine)`,
);
h.clock.set(h.clock.now() + 46 * 60_000);
for (let i = 0; i < 5; i += 1) {
  await flush();
}
console.log(
  `(2) 46 minutes later on the clock (tab idle timeout is 45): list() -> ${JSON.stringify((await h.browsers.list(OWNER, undefined)).browsers.map((b) => b.browserId))}; daemon was asked ${JSON.stringify(daemon.requests)}; wire ${JSON.stringify(events.splice(0))}`,
);
daemon.requests.length = 0;
const reaped = await h.browsers.sweepIdleTabs();
console.log(
  `(3) somebody calls browsers.sweepIdleTabs(): reaped ${JSON.stringify(reaped)}; list() -> ${JSON.stringify((await h.browsers.list(OWNER, undefined)).browsers.map((b) => b.browserId))}; daemon was asked ${JSON.stringify(daemon.requests)}; wire ${JSON.stringify(events.splice(0))}`,
);
await h.browsers.dispose();
h.wire.dispose();
