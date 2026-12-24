// Replays V13 (stale select popup after navigation) of docs/tla-ts-findings.md.
// Lead L6-1 (stale select popup).
// A mouse-down probe runs Runtime.evaluate -> objectId, then Runtime.callFunctionOn (tab.ts:1695-1725).
// After that await the code re-checks only isDisposed() (tab.ts:1726), not whether a navigation happened
// since, then registers the popup (tab.ts:1771-1778) and emits onSelectPopup (tab.ts:1779-1784).

import { CdpConnection } from "../../../../packages/browser-engine/src/cdp.ts";
import { CdpSession } from "../../../../packages/browser-engine/src/cdp-session.ts";
import { BrowserTab } from "../../../../packages/browser-engine/src/tab.ts";
import type { SelectPopupInfo } from "../../../../packages/browser-engine/src/types.ts";
import {
  describeError,
  run,
  Hold,
  makeMockServer,
  settle,
} from "./helpers.mts";

const SELECT_DETAILS = {
  result: {
    type: "object",
    value: {
      bounds: { x: 10, y: 10, width: 120, height: 30 },
      multiple: false,
      options: [
        { index: 0, label: "A" },
        { index: 1, label: "B" },
      ],
    },
  },
};

async function scenario(emulation: "none" | "probe" | "answer"): Promise<void> {
  console.log(`=== emulation: ${emulation} ===`);
  const server = makeMockServer();
  const popups: SelectPopupInfo[] = [];
  let navigations = 0;
  let evaluates = 0;
  let navigated = false;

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
    onSelectPopup: (popup) => {
      popups.push(popup);
    },
  });

  // Each probe's Runtime.evaluate gets its own remote object id (obj-1, obj-2, ...).
  server.onCommand("Runtime.evaluate", () => {
    evaluates += 1;
    return { result: { type: "object", objectId: `obj-${String(evaluates)}` } };
  });
  const probe = new Hold();
  let probes = 0;
  server.onCommand("Runtime.callFunctionOn", async (call) => {
    // The probe's declaration (tab.ts:1698-1724) is the one that measures getBoundingClientRect.
    const isProbe =
      typeof call.params?.functionDeclaration === "string" &&
      call.params.functionDeclaration.includes("getBoundingClientRect");
    if (isProbe) {
      probes += 1;
      if (probes === 2) {
        probe.enter(); // park the second probe's callFunctionOn
        await probe.promise;
      }
    }
    // EMULATION (not engine code): after a navigation Chromium has discarded the previous document,
    // so its remote objects no longer resolve.
    const stale = navigated && call.params?.objectId !== undefined;
    // "probe": the browser rejects the in-flight probe call; "answer": only the client's later answer is rejected.
    if (
      (emulation === "probe" && isProbe && stale) ||
      (emulation === "answer" && !isProbe && stale)
    ) {
      throw new Error("Cannot find context with specified id");
    }
    return SELECT_DETAILS;
  });
  const emit = server.emitEvent.bind(server);
  server.emitEvent = (method, params = {}, sessionId) => {
    if (method === "Page.frameNavigated") {
      navigations += 1;
      navigated = true;
    }
    emit(method, params, sessionId);
  };
  const wire = (from: number): string[] =>
    server.calls
      .slice(from)
      .map(
        (c) =>
          `${c.method}${c.params?.objectId !== undefined ? `(${String(c.params.objectId)})` : ""}`,
      );

  await tab.initialize();

  // 1. An earlier popup is registered, to show that the navigation does clear what is registered.
  await tab.dispatchHumanInput({ kind: "mouse", action: "down", x: 10, y: 10 });
  console.log("1 first mouse-down: popups emitted =", popups.length);

  // 2. Second probe parked inside Runtime.callFunctionOn.
  const down = tab.dispatchHumanInput({
    kind: "mouse",
    action: "down",
    x: 10,
    y: 10,
  });
  await probe.entered;
  const mark = server.calls.length;
  console.log("2 second probe parked in:", wire(mark - 1)[0]);

  // 3. Navigation lands while the probe is in flight.
  server.emitEvent(
    "Page.frameNavigated",
    { frame: { id: "frame_sess_1", url: "https://next.test/page2" } },
    "sess-tab",
  );
  console.log(
    "3 Page.frameNavigated(new document) delivered -> wire:",
    JSON.stringify(wire(mark)),
  );

  // 4. Probe resumes.
  probe.release();
  await down;
  await settle();
  const last = popups.at(-1);
  console.log(
    "4 probe resumed: popups emitted =",
    popups.length,
    "| popups emitted after navigation #",
    navigations,
    "=",
    String(popups.length - 1),
    "| new popup:",
    JSON.stringify(
      last === undefined
        ? null
        : {
            popupId: `${last.popupId.slice(0, 6)}...`,
            options: last.options.length,
          },
    ),
  );

  // 5. The client answers the popup it was just shown.
  if (last === undefined) {
    throw new Error("no popup was emitted");
  }
  const answer = await tab.respondToSelectPopup(last.popupId, [1]).then(
    (value) => `resolved ${String(value)}`,
    (error: unknown) => `rejected ${describeError(error)}`,
  );
  console.log("5 respondToSelectPopup(that popup, [1]):", answer);
  console.log("   wire since the navigation:", JSON.stringify(wire(mark)));

  tab.dispose();
  session.dispose();
  conn.close();
}

async function main(): Promise<void> {
  await scenario("none");
  await scenario("answer");
  await scenario("probe");
}

run(main);
