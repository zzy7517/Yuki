// Replays V11 (grandchild popup neither adopted nor closed) of docs/tla-ts-findings.md.
// Lead E7-4 (grandchild popup opened while its opener is mid-adoption is neither adopted nor closed).
// Sequence on the REAL BrowserEngine:
//   1. openTab(A)                                                   -> tgt_1 registered
//   2. Target.targetCreated(popup_1, opener tgt_1)                  -> engine.ts:693 maps popup_1 -> childTabId,
//                                                                      adoption parked in Target.attachToTarget (engine.ts:935)
//   3. Target.targetCreated(grandchild_1, opener popup_1)           -> engine.ts:688-702: opener mapped but not in #tabs -> nothing
//   4. release the adoption                                          -> popup_1 adopted; grandchild_1 never mentioned again

import { BrowserEngine } from "../../../../packages/browser-engine/src/engine.ts";
import type { EngineEvent } from "../../../../packages/browser-engine/src/types.ts";
import { run, Hold, makeMockServer, settle } from "./helpers.mts";

async function main(): Promise<void> {
  const server = makeMockServer();
  const events: EngineEvent[] = [];
  const engine = new BrowserEngine({
    mode: "attach",
    attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
    socketFactory: async () => server.createSocket(),
    idle: { tabIdleTimeoutMs: 0 },
    onEvent: (event) => {
      events.push(event);
    },
  });

  const parked = new Hold();
  let sessionSeq = 10;
  server.onCommand("Target.attachToTarget", async (call) => {
    if (call.params?.targetId === "popup_1") {
      parked.enter();
      await parked.promise;
      return { sessionId: "sess_popup" };
    }
    return { sessionId: `sess_${String(sessionSeq++)}` };
  });
  const opened = (): string[] =>
    events
      .filter((e) => e.type === "tabOpened")
      .map((e) =>
        e.type === "tabOpened"
          ? `${e.tab.targetId}${e.isPopup ? "(popup)" : ""}`
          : "",
      );

  const a = await engine.openTab();
  console.log("1 A =", a.tabId, "target", a.targetId);

  server.emitEvent("Target.targetCreated", {
    targetInfo: { type: "page", openerId: a.targetId, targetId: "popup_1" },
  });
  await parked.entered;
  console.log(
    "2 popup_1: adoption parked in Target.attachToTarget; attachToTarget calls so far =",
    JSON.stringify(
      server.calls
        .filter((c) => c.method === "Target.attachToTarget")
        .map((c) => c.params?.targetId),
    ),
  );

  server.emitEvent("Target.targetCreated", {
    targetInfo: { type: "page", openerId: "popup_1", targetId: "grandchild_1" },
  });
  const mark = server.calls.length;
  console.log(
    "3 grandchild_1 targetCreated(opener popup_1) delivered while popup_1 is mapped (engine.ts:693) but not registered in #tabs (engine.ts:980)",
  );

  parked.release();
  await settle(200);

  console.log("4 tabOpened events:", JSON.stringify(opened()));
  console.log(
    "   listTabs:",
    engine
      .listTabs()
      .map((t) => `${t.tabId}/${t.targetId}`)
      .join(", "),
  );
  console.log(
    "   commands sent after the grandchild's targetCreated:",
    JSON.stringify(
      server.calls
        .slice(mark)
        .map((c) => `${c.method} ${String(c.params?.targetId ?? "")}`.trim()),
    ),
  );
  console.log(
    "   any command mentioning grandchild_1:",
    server.calls.some((c) => c.params?.targetId === "grandchild_1"),
  );
  console.log(
    "   closeTarget calls so far:",
    JSON.stringify(
      server.calls
        .filter((c) => c.method === "Target.closeTarget")
        .map((c) => c.params?.targetId),
    ),
  );

  // Later targetCreated for a registered opener IS adopted: shows the miss is specific to the window.
  server.emitEvent("Target.targetCreated", {
    targetInfo: { type: "page", openerId: "popup_1", targetId: "grandchild_2" },
  });
  await settle(200);
  console.log(
    "   [contrast] grandchild_2 opened after popup_1 was adopted -> tabOpened:",
    JSON.stringify(opened()),
    "listTabs:",
    engine.listTabs().length,
  );

  await engine.close();
}

run(main);
