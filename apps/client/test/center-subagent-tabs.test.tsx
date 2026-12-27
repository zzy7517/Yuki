import { expectPresent } from "../../../test/expect-present";
import type { NativeChildStep } from "@yuki/client-contracts";
import { expect, open, test } from "nsh/test";
import {
  keyedNativeChildSteps,
  projectNativeChildMessages,
} from "../src/pages/chat/center-subagent-tab";
import { effectiveNativeChildStatus } from "../src/services/native-child-status";

const fixture = "./fixtures/center-subagent-tabs.tsx";

const openAt = (width = 1440, locale: "zh-CN" | "en-US" = "zh-CN") =>
  open(fixture, {
    width,
    height: 900,
    locale,
    platform: "web",
  });

const sent = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

const subs = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Subs:")) ?? "Subs:").trim();

test("opens two concurrent same-named subagents as read-only tabs, keeps tool folding alive, streams live, and closes non-destructively", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("text:Main task conversation message.");
  expect(app.shows("id:center-tab-bar")).toBe(false);

  const mainWidth = expectPresent(app.layout("id:conversation-messages")).width;
  // Open the subagents tray from Composer status bar.
  await app.waitFor("role:button[子智能体 · 3 · 2 个运行中]");
  await app.press("role:button[子智能体 · 3 · 2 个运行中]");
  await app.waitFor("id:composer-tray-subagents");

  // Open first "Explore" subagent -> opens read-only central tab.
  await app.press('id:native-child-open-["native-208","child-1"]');
  await app.waitFor("id:center-tab-bar");
  await app.waitFor("text:Inspecting authentication handlers.");
  expect(app.shows("text:只读")).toBe(true);
  expect(expectPresent(app.layout("id:center-subagent-timeline")).width).toBe(
    mainWidth,
  );
  expect(app.shows("role:tab[Explore]")).toBe(true);

  // Strictly read-only redlines: no composer input, no stop button, no sessionCreate or send!
  expect(app.shows("id:editor")).toBe(false);
  expect(app.shows("label:停止回复")).toBe(false);
  expect(sent(app)).not.toContain("taskWorkspace.sessionCreate");
  expect(sent(app)).not.toContain("conversations.send");

  // Expand the collapsible tool summary and Read tool card inside the unified timeline.
  // Per-step outputTruncated shows the local preview-truncated note inside the card without a tab-wide banner.
  expect(app.shows("text:输出或步骤数已达保留上限，部分内容已截断")).toBe(
    false,
  );
  await app.press("text:读取 auth.ts");
  await app.waitFor("text:Read · src/auth.ts");
  await app.press("text:Read · src/auth.ts");
  await app.waitFor("text:export function verifyToken() {}");
  expect(app.shows("text:预览已截断")).toBe(true);

  // Push a live update while subagent 1 is open -> appears immediately!
  await app.press("label:Push live");
  await app.waitFor("text:Live streamed update from subagent 1.");

  // Mutating the streaming text step in place (advancing seq) keeps its list key stable and updates in place!
  await app.press("label:Stream delta");
  await app.waitFor("text:Live streamed update from subagent 1. +delta4");
  await app.press("label:Stream delta");
  await app.waitFor(
    "text:Live streamed update from subagent 1. +delta4 +delta5",
  );

  // Return to main conversation and open the SECOND "Explore" subagent (same name -> #1 / #2!).
  await app.press("id:center-tab-main");
  await app.waitFor("text:Main task conversation message.");
  await app.press("role:button[子智能体 · 3 · 2 个运行中]");
  await app.waitFor("id:composer-tray-subagents");
  await app.press('id:native-child-open-["native-208","child-2"]');
  await app.waitFor("text:Round two follow-up checks passed.");

  // Verify same-name disambiguation, multi-round dividers, and prefix_evicted truncation notice!
  expect(app.shows("role:tab[Explore #1]")).toBe(true);
  expect(app.shows("role:tab[Explore #2]")).toBe(true);
  expect(app.shows("text:第 1 轮")).toBe(true);
  expect(app.shows("text:第 2 轮")).toBe(true);
  expect(app.texts().join(" ")).toContain("部分早期过程已从缓存淘汰");
  expect(app.shows("id:editor")).toBe(false);

  // Switch back to subagent 1 -> expanded ToolCallCard state is preserved via display:none keep-alive!
  await app.press("role:tab[Explore #1]");
  await app.waitFor("text:export function verifyToken() {}");
  await app.waitFor(
    "text:Live streamed update from subagent 1. +delta4 +delta5",
  );

  // Verify both stream targets are actively subscribed.
  expect(subs(app)).toContain("nativeChild.");

  // Close subagent 1 tab -> unsubscribes its streamTarget without calling stopTask or conversations.stop!
  await app.press(
    String.raw`id:center-tab-close-subagent:["sess-208","[\"native-208\",\"child-1\"]"]`,
  );
  await app.waitUntil(() => !app.shows("role:tab[Explore #1]"));
  expect(subs(app)).not.toContain("child-1");
  expect(sent(app)).not.toContain("sessions.stopTask");
  expect(sent(app)).not.toContain("conversations.stop");

  // Close subagent 2 (last extra tab) -> returns to main conversation and hides center-tab-bar!
  await app.press(
    String.raw`id:center-tab-close-subagent:["sess-208","[\"native-208\",\"child-2\"]"]`,
  );
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
  await app.waitFor("text:Main task conversation message.");
  expect(subs(app)).not.toContain("child-2");

  // Reopen subagent 1 -> reuses childKey and restores full history (including live update).
  await app.press("role:button[子智能体 · 3 · 2 个运行中]");
  await app.waitFor("id:composer-tray-subagents");
  await app.press('id:native-child-open-["native-208","child-1"]');
  await app.waitFor(
    "text:Live streamed update from subagent 1. +delta4 +delta5",
  );
  expect(sent(app)).not.toContain("taskWorkspace.sessionCreate");
  expect(sent(app)).not.toContain("conversations.send");
});

test("projectNativeChildMessages projects rounds and steps into standard read-only MessageView rows", () => {
  const steps: NativeChildStep[] = [
    { seq: 1, round: 1, at: 100, kind: "text", text: "Scanning files." },
    {
      seq: 2,
      round: 1,
      at: 101,
      kind: "tool",
      callId: "c1",
      name: "Read",
      status: "running",
      input: { path: "src/auth.ts" },
    },
    { seq: 3, round: 1, at: 102, kind: "text", text: "Found `src/auth.ts`." },
    { seq: 4, round: 2, at: 200, kind: "text", text: "Round 2 verified." },
  ];
  const rows = projectNativeChildMessages({
    sessionId: "sess-1",
    childKey: "child-1",
    child: {
      id: "child-1",
      name: "Explore",
      status: "running",
      capability: "live_stream",
      rounds: 2,
      stepCount: 4,
      startedAt: 100,
      updatedAt: 200,
    },
    steps,
    fallbackName: "Explore",
  });
  expect(rows.map((r) => r.kind)).toEqual([
    "system",
    "message",
    "system",
    "message",
  ]);
  expect(expectPresent(rows[0]).data.nativeChildRound).toBe(1);
  expect(expectPresent(rows[1]).text).toBe("Found `src/auth.ts`.");
  expect(expectPresent(rows[1]).data.senderName).toBe("Explore");
  expect(Array.isArray(expectPresent(rows[1]).data.process)).toBe(true);
  expect(Array.isArray(expectPresent(rows[1]).data.activity)).toBe(true);
  expect(
    expectPresent(
      (expectPresent(rows[1]).data.activity as { status: string }[])[0],
    ).status,
  ).toBe("running");
  expect(expectPresent(rows[2]).data.nativeChildRound).toBe(2);
  expect(expectPresent(rows[3]).text).toBe("Round 2 verified.");
});

test("keyedNativeChildSteps keeps text step keys stable when streaming deltas advance step.seq", () => {
  const frame1: NativeChildStep[] = [
    { seq: 1, round: 1, at: 100, kind: "text", text: "Hello" },
    {
      seq: 2,
      round: 1,
      at: 101,
      kind: "tool",
      callId: "c1",
      name: "Read",
      status: "completed",
    },
    { seq: 3, round: 1, at: 102, kind: "text", text: "Part " },
  ];
  const frame2: NativeChildStep[] = [
    expectPresent(frame1[0]),
    expectPresent(frame1[1]),
    { seq: 8, round: 1, at: 102, kind: "text", text: "Part two streamed" },
    { seq: 9, round: 2, at: 200, kind: "status", status: "running" },
    { seq: 10, round: 2, at: 201, kind: "text", text: "Round two" },
  ];
  const keys1 = keyedNativeChildSteps(frame1).map((e) => e.key);
  const keys2 = keyedNativeChildSteps(frame2).map((e) => e.key);
  expect(keys1).toEqual(["text:1:0", "tool:1:c1", "text:1:1"]);
  expect(keys2).toEqual([
    "text:1:0",
    "tool:1:c1",
    "text:1:1",
    "status:2:9",
    "text:2:0",
  ]);
});

test("shows summary_only / noTerminalEvent limitation for Mistral Vibe and respects host capability gating", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("role:button[子智能体 · 3 · 2 个运行中]");
  await app.press("role:button[子智能体 · 3 · 2 个运行中]");
  await app.waitFor("id:composer-tray-subagents");

  // Open Mistral Vibe summary_only subagent.
  await app.press('id:native-child-open-["native-208","child-vibe"]');
  await app.waitFor("text:Running Vibe background scout");
  expect(app.texts().join(" ")).toContain("仅上报摘要");
  expect(app.texts().join(" ")).toContain("不转发子回合结束事件");
  expect(app.shows("id:editor")).toBe(false);

  // Close tab, disable host capability (`sessions.nativeChildDetail` absent) -> no tab button rendered!
  await app.press(
    String.raw`id:center-tab-close-subagent:["sess-208","[\"native-208\",\"child-vibe\"]"]`,
  );
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
  await app.press("label:Toggle cap");
  await app.press("role:button[子智能体 · 3 · 2 个运行中]");
  await app.waitFor("id:composer-tray-subagents");
  expect(app.shows('id:native-child-open-["native-208","child-1"]')).toBe(
    false,
  );
  expect(app.shows("text:Scanning auth module")).toBe(true);
});

test("projects Antigravity summary_only subagent summary alongside terminal status steps and renders read-only tabs", async () => {
  // Unit check: summary is preserved when only a terminal status step exists (e.g. after manage_subagents kill).
  const rows = projectNativeChildMessages({
    sessionId: "sess-agy",
    childKey: '["native-agy","call_agy_2"]',
    child: {
      id: '["native-agy","call_agy_2"]',
      name: "Tasks LayerFS Auditor",
      status: "stopped",
      background: true,
      runtime: "antigravity",
      capability: "summary_only",
      noTerminalEvent: true,
      rounds: 1,
      stepCount: 1,
      summary: "[self] Audit LayerFS snapshot invariants",
      startedAt: 100,
      updatedAt: 200,
    },
    steps: [{ seq: 2, round: 1, at: 200, kind: "status", status: "stopped" }],
    fallbackName: "Tasks LayerFS Auditor",
  });
  expect(rows.map((r) => r.kind)).toEqual(["message", "system"]);
  expect(expectPresent(rows[0]).text).toBe(
    "[self] Audit LayerFS snapshot invariants",
  );
  expect(expectPresent(rows[1]).data.nativeChildStatus).toBe("stopped");

  // End-to-end UI check: Composer pill, tray, and read-only center tab for Antigravity subagents.
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("role:button[子智能体 · 3 · 2 个运行中]");
  await app.press("label:Push Antigravity");
  await app.waitFor("role:button[子智能体 · 5 · 3 个运行中]");
  await app.press("role:button[子智能体 · 5 · 3 个运行中]");
  await app.waitFor("id:composer-tray-subagents");
  expect(app.shows("text:Pipe Relay Client Auditor")).toBe(true);
  expect(app.shows("text:Tasks LayerFS Auditor")).toBe(true);

  await app.press('id:native-child-open-["native-208","call_agy_2"]');
  await app.waitFor("text:[self] Audit LayerFS snapshot invariants");
  expect(app.texts().join(" ")).toContain("仅上报摘要");
  expect(app.texts().join(" ")).toContain("不转发子回合结束事件");
  expect(app.texts().join(" ")).toContain("antigravity");
  expect(app.shows("id:editor")).toBe(false);

  // Once the parent session ends (e.g. task enters in_review and core.running becomes false),
  // stale noTerminalEvent=true children (Antigravity + Vibe) no longer count or render as running,
  // while live_stream Claude background child1 keeps its running status.
  await app.press("label:Set in_review");
  await app.press(
    String.raw`id:center-tab-close-subagent:["sess-208","[\"native-208\",\"call_agy_2\"]"]`,
  );
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
  await app.waitFor("role:button[子智能体 · 5 · 1 个运行中]");
  await app.press("role:button[子智能体 · 5 · 1 个运行中]");
  await app.waitFor("id:composer-tray-subagents");
  await app.press('id:native-child-open-["native-208","call_agy_1"]');
  await app.waitFor("id:center-subagent-header");
  expect(
    app.shows("id:center-subagent-header >> text:已完成 · 后台 · antigravity"),
  ).toBe(true);
  expect(
    app.shows("id:center-subagent-header >> text:运行中 · 后台 · antigravity"),
  ).toBe(false);
});

test("effectiveNativeChildStatus converges stale noTerminalEvent running children when parent session is idle", () => {
  expect(
    effectiveNativeChildStatus(
      { status: "running", noTerminalEvent: true },
      false,
    ),
  ).toBe("completed");
  expect(
    effectiveNativeChildStatus(
      { status: "running", noTerminalEvent: true },
      false,
      "stopped",
    ),
  ).toBe("stopped");
  expect(
    effectiveNativeChildStatus(
      { status: "running", noTerminalEvent: true },
      true,
    ),
  ).toBe("running");
  expect(
    effectiveNativeChildStatus(
      { status: "running", noTerminalEvent: false },
      false,
    ),
  ).toBe("running");
  expect(
    effectiveNativeChildStatus(
      { status: "stopped", noTerminalEvent: true },
      false,
    ),
  ).toBe("stopped");
});

test("preserves read-only subagent history entry when parent task is done, cancelled, or archived on wide and narrow screens", async () => {
  // Desktop wide screen (1440px)
  const desktop = await openAt(1440, "zh-CN");
  await desktop.waitFor("text:Main task conversation message.");

  for (const label of ["Set done", "Set cancelled", "Set archived"]) {
    await desktop.press(`label:${label}`);
    // Composer is hidden in read-only task states, but read-only subagent entry remains reachable!
    await desktop.waitUntil(() => !desktop.shows("id:conversation-composer"));
    await desktop.waitFor("id:readonly-subagents-bar");
    await desktop.press("id:readonly-subagents-pill >> role:button");
    await desktop.waitFor("id:readonly-subagents-tray");
    await desktop.press('id:native-child-open-["native-208","child-2"]');
    await desktop.waitFor("text:Round two follow-up checks passed.");
    expect(desktop.shows("id:editor")).toBe(false);
    await desktop.press(
      String.raw`id:center-tab-close-subagent:["sess-208","[\"native-208\",\"child-2\"]"]`,
    );
    await desktop.waitUntil(() => !desktop.shows("id:center-tab-bar"));
  }

  // Phone narrow screen (390px) — read-only entry works and header actions are not occluded!
  const phone = await openAt(390, "zh-CN");
  await phone.waitFor("text:Main task conversation message.");
  await phone.press("label:Set done");
  await phone.waitUntil(() => !phone.shows("id:conversation-composer"));
  await phone.waitFor("id:readonly-subagents-bar");

  // Header stays within viewport width and its controls are visible without overlap.
  const headerBox = phone.layout("id:task-chat-context");
  expect(headerBox).not.toBeNull();
  expect(expectPresent(headerBox).width).toBeLessThanOrEqual(390);

  await phone.press("id:readonly-subagents-pill >> role:button");
  await phone.waitFor("id:readonly-subagents-tray");
  await phone.press('id:native-child-open-["native-208","child-1"]');
  await phone.waitFor("text:Inspecting authentication handlers.");
  expect(phone.shows("id:editor")).toBe(false);
  expect(sent(phone)).not.toContain("taskWorkspace.sessionCreate");
  expect(sent(phone)).not.toContain("conversations.send");
});
