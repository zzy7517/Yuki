import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/composer-tone.tsx";
const input = "id:editor";
const composer = "id:conversation-composer";

test("desktop with right sidebar closed shows agent switcher, speed, current-agent usage, cache hit and context ring, and right panel does not duplicate agent cards", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/idle",
  });
  await app.waitFor("id:composer-status-bar");

  // Sidebar is closed initially, yet agent switcher & telemetry are visible right in the composer.
  expect(app.shows("label:展开面板")).toBe(true);
  expect(app.shows("id:panel-strip")).toBe(false);
  expect(app.shows("id:composer-agent-picker")).toBe(true);
  expect(app.shows("id:composer-metric-rate")).toBe(true);
  expect(app.texts()).toContain("114.2M tok · $1.285 · Cache 98%");
  expect(app.shows("id:composer-metric-context")).toBe(true);
  expect(app.shows("id:composer-metric-context >> text:64%")).toBe(false);
  expect(
    app.shows(
      "id:composer-metric-context >> label:上下文 64% · 128.0K / 200.0K tokens",
    ),
  ).toBe(true);

  // Toggle right sidebar open: no duplicate member usage card, composer stays aligned without overlap.
  await app.press("label:展开面板");
  await app.waitFor("id:artifact-list-panel");
  expect(app.shows("id:composer-status-bar")).toBe(true);
  expect(app.shows("id:participant-ada")).toBe(false);
  expect(app.texts()).not.toContain("聊天累计");
  const openBox = expectPresent(app.layout(composer));
  expect(openBox.x + openBox.width).toBeLessThanOrEqual(1280);

  await app.press("label:收起面板");
  await app.waitFor("label:展开面板");
  expect(app.shows("id:composer-status-bar")).toBe(true);
});

test("switching agent resets in-chat usage and metrics to the new agent without carrying old agent usage", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/idle",
  });
  await app.waitFor("id:composer-metric-usage");
  expect(app.texts()).toContain("114.2M tok · $1.285 · Cache 98%");
  expect(app.shows("id:composer-metric-context")).toBe(true);
  expect(app.shows("id:composer-metric-context >> text:64%")).toBe(false);

  // Switch active agent from Ada to Bo via the composer agent picker.
  await app.press("id:composer-agent-picker");
  await app.waitFor("label:Bo");
  await app.press("label:Bo");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes(
        'conversations.switchProjectAgent {"conversationId":"conv-a","previousAgentId":"ada","agentId":"bo"}',
      ),
  );

  // Before Bo has any usage or session, Ada's old usage/context/rate must not appear in-chat.
  expect(app.shows("id:composer-metric-usage")).toBe(false);
  expect(app.shows("id:composer-metric-context")).toBe(false);
  expect(app.shows("id:composer-metric-rate")).toBe(false);

  // Once Bo replies, only Bo's own usage and context show up (Ada's 114.2M stays out of chat bar).
  await app.press("label:Record Bo reply");
  await app.waitFor("id:composer-metric-usage");
  expect(app.texts()).toContain("12.0K tok · $0.0300");
  expect(app.texts()).not.toContain("114.2M tok · $1.285 · Cache 98%");
  expect(app.shows("id:composer-metric-context")).toBe(true);
  expect(app.shows("id:composer-metric-context >> text:8%")).toBe(false);
  expect(
    app.shows(
      "id:composer-metric-context >> label:上下文 8% · 16.0K / 200.0K tokens",
    ),
  ).toBe(true);
});

test("active session steps, subagents, and native goal expand from the composer status bar", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/details",
  });
  await app.waitFor("id:composer-status-bar");

  await app.press("label:Steps 1/2");
  await app.waitFor("id:composer-tray-steps");
  expect(app.texts()).toContain("Audit composer layout");

  await app.press("label:Subagents · 1");
  await app.waitFor("id:composer-tray-subagents");
  expect(app.texts()).toContain("UI verifier");
  expect(app.texts()).toContain("Completed · Background · mini");

  await app.press("label:Goal");
  await app.waitFor("id:composer-tray-goal");
  expect(app.texts()).toContain("Goal: Ship Tone composer");
  await app.press("label:Pause");
  await app.waitUntil(() =>
    app.texts().join("\n").includes('"status":"paused"'),
  );
});

test("running state shows primary stop on empty draft, inline stop plus send while typing, and locks agent switching", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/running",
  });
  await app.waitFor("id:composer-status-bar");

  // Agent switcher is disabled while replying.
  expect(app.enabled("id:composer-agent-picker")).toBe(false);

  // Empty draft while running -> primary button is Stop reply (no Send button).
  expect(app.shows(`${composer} >> label:停止回复`)).toBe(true);
  expect(app.shows(`${composer} >> label:发送`)).toBe(false);

  // Typing a draft keeps inline Stop reply AND shows Send for steer/queue.
  await app.type(input, "补充一条要求");
  expect(app.shows(`${composer} >> label:发送`)).toBe(true);
  expect(app.shows(`${composer} >> label:停止回复`)).toBe(true);
  await app.press(`${composer} >> label:发送`);
  await app.waitUntil(() =>
    app.texts().join("\n").includes('"text":"补充一条要求"'),
  );

  // After draft clears, Stop reply is primary again and stops the conversation.
  await app.waitFor(`${composer} >> label:停止回复`);
  await app.press(`${composer} >> label:停止回复`);
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes('conversations.stop {"conversationId":"conv-a"}'),
  );
  // Once stopped, agent switcher unlocks and Send returns.
  await app.waitUntil(() => app.enabled("id:composer-agent-picker"));
  expect(app.shows(`${composer} >> label:发送`)).toBe(true);
});

test("missing metrics hide the status bar instead of fabricating zeros", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/empty-metrics",
  });
  await app.waitFor(composer);
  expect(app.shows("id:composer-status-bar")).toBe(false);
  expect(app.shows("id:composer-metric-context")).toBe(false);
  expect(app.shows("id:composer-metric-usage")).toBe(false);
  expect(app.shows("id:composer-metric-rate")).toBe(false);
});

test("switching conversations updates drafts, active agent and metrics cleanly", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/idle",
  });
  await app.waitFor(
    "id:composer-metric-context >> label:上下文 64% · 128.0K / 200.0K tokens",
  );
  await app.type(input, "草稿 A");
  await app.press("label:Switch chat");

  await app.waitFor(
    "id:composer-metric-context >> label:上下文 12% · 24.0K / 200.0K tokens",
  );
  expect(app.shows(`${composer} >> text:Bo`)).toBe(true);
  expect(app.shows("id:composer-metric-usage")).toBe(false);
  expect(app.value(input)).not.toContain("草稿 A");

  await app.press("label:Switch chat");
  await app.waitFor(
    "id:composer-metric-context >> label:上下文 64% · 128.0K / 200.0K tokens",
  );
  expect(app.shows(`${composer} >> text:Ada`)).toBe(true);
  expect(app.value(input)).toContain("草稿 A");
});

test("narrow phone viewport folds secondary cache and cost details and keeps all controls inside bounds across skins", async () => {
  for (const variant of ["idle", "idle-dark"]) {
    const app = await open(fixture, {
      width: 390,
      height: 844,
      locale: "zh-CN",
      platform: "web",
      urlScheme: `yuki://fixture/${variant}`,
    });
    await app.waitFor("id:composer-status-bar");
    // Narrow width folds cache hit rate and cost, keeping total tokens and context ring.
    expect(app.shows("id:composer-metric-usage >> text:114.2M tok")).toBe(true);
    expect(app.shows("id:composer-metric-usage >> text:Cache")).toBe(false);
    expect(app.shows("id:composer-metric-context")).toBe(true);
    expect(app.shows("id:composer-metric-context >> text:64%")).toBe(false);

    const actionsBox = expectPresent(app.layout("id:composer-actions"));
    const statusBox = expectPresent(app.layout("id:composer-status-bar"));
    const switchBox = expectPresent(app.layout("id:composer-agent-picker"));
    const sendBox = expectPresent(app.layout(`${composer} >> label:发送`));
    for (const box of [actionsBox, statusBox, switchBox, sendBox]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    expect(switchBox.x + switchBox.width).toBeLessThanOrEqual(sendBox.x + 1);
  }
});

test("slash commands, IME composition guard, and multi-line drafts continue working in the upgraded composer", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/idle",
  });
  await app.waitFor(input);

  // Slash command list opens and inserts cleanly.
  await app.type(input, "/cl");
  await app.waitFor("label:/clear");
  await app.press("label:/clear");
  expect(app.value(input)).toContain("/clear");
  await app.clear(input);
  expect(app.value(input)).toBe("");

  // IME composing Enter does not send; Shift+Enter adds a newline.
  await app.type(input, "第一行");
  await app.compose(input, "中文");
  await app.keyboard.press("enter");
  expect(app.texts().join("\n")).not.toContain("conversations.send");
  expect(app.texts()).toContain("第一行中文");
  await app.keyboard.press("shift+enter");
  await app.type(input, "第二行");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    app.texts().join("\n").includes(String.raw`"text":"第一行中文\n第二行"`),
  );
});

test("context sources are requested explicitly and can be filtered without mixing in cumulative usage", async () => {
  const app = await open(fixture, {
    width: 1100,
    height: 820,
    locale: "en-US",
    platform: "macos",
    urlScheme: "yuki://fixture/details",
  });
  await app.waitFor("id:composer-token-meter");
  await app.hover("id:composer-metric-context");
  await app.waitFor("id:composer-tray-usage");
  expect(app.texts().join("")).not.toContain("sessions.breakdown");
  await app.press("label:Context sources");
  await app.waitFor("id:context-sources");
  expect(app.texts().join("")).toContain(
    'sessions.breakdown {"session":"sess-ada"}',
  );
  await app.press("label:Memory files · 8,000");
  expect(app.texts()).toContain("AGENTS.md");
  await app.press("label:On demand");
  expect(app.texts()).not.toContain("Memory files");
  expect(app.texts()).toContain("MCP tools");
  await app.press("id:composer-tray-usage >> label:Back");
  expect(app.shows("id:context-sources")).toBe(false);
  await app.press("label:Steps 1/2");
  await app.press("id:composer-tray-steps >> label:Stop");
  expect(app.texts().join("")).toContain(
    'sessions.stopTask {"session":"sess-ada","taskId":"step-2"}',
  );
});

test("unavailable context sources retain the live reading and totals", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
    urlScheme: "yuki://fixture/details-empty",
  });
  await app.waitFor("id:composer-token-meter");
  await app.press("id:composer-token-meter");
  await app.press("label:Context sources");
  await app.waitFor("text:No source details from this session");
  expect(app.texts()).toContain("114.2M tokens");
  expect(app.shows("id:context-sources")).toBe(false);
});

test("non-Claude sessions display host-injected sources and hide runtime breakdown refresh", async () => {
  const app = await open(fixture, {
    width: 1100,
    height: 820,
    locale: "en-US",
    platform: "macos",
    urlScheme: "yuki://fixture/details-host-only",
  });
  await app.waitFor("id:composer-token-meter");
  await app.hover("id:composer-metric-context");
  await app.waitFor("id:composer-tray-usage");
  await app.press("label:Context sources");
  await app.waitFor("id:host-context-sources");
  const all = app.texts().join("\n");
  expect(all).toContain("Host-injected sources");
  expect(all).toContain("Instructions");
  expect(all).toContain("MCP servers");
  expect(all).toContain("does not report per-item token breakdown");
  expect(all).not.toContain("Refresh runtime breakdown");
  expect(all).not.toContain("Query runtime breakdown");
});

test("dormant Claude sessions display cached breakdown snapshot alongside host-injected sources", async () => {
  const app = await open(fixture, {
    width: 1100,
    height: 820,
    locale: "en-US",
    platform: "macos",
    urlScheme: "yuki://fixture/details-cached",
  });
  await app.waitFor("id:composer-token-meter");
  await app.hover("id:composer-metric-context");
  await app.waitFor("id:composer-tray-usage");
  await app.press("label:Context sources");
  await app.waitFor("id:host-context-sources");
  const all = app.texts().join("\n");
  expect(all).toContain("Last queried snapshot");
  expect(all).toContain("Session is idle. Showing the last queried snapshot");
  expect(all).toContain("Memory files");
  expect(all).toContain("Host-injected sources");
  expect(all).not.toContain("Refresh runtime breakdown");
});

test("hovering usage or context opens one interactive tray without moving the editor", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "en-US",
    platform: "macos",
    urlScheme: "yuki://fixture/details",
  });
  const tray = "id:composer-tray-usage";
  await app.waitFor("id:composer-token-meter");
  await app.press("label:Steps 1/2");
  await app.waitFor("id:composer-tray-steps");
  const before = app.layout(input);
  await app.hover("id:composer-metric-usage");
  await app.waitFor(tray);
  await app.wait(700);
  expect(app.texts().join("")).not.toContain("in 2,100,000 · out 180,000");
  expect(app.shows("id:composer-tray-steps")).toBe(true);
  expect(app.layout(input)).toEqual(before);
  expect(app.texts()).toContain("64% · 128.0K / 200.0K tokens");
  expect(app.texts()).toContain("114.2M tokens");
  expect(app.texts()).toContain("2.1M");
  expect(app.texts()).toContain("180.0K");
  expect(app.texts()).toContain("111.9M");
  await app.press("id:composer-token-meter");
  expect(app.count(tray)).toBe(1);
  await app.hover("label:Context sources");
  await app.wait(600);
  expect(app.texts().join("")).not.toContain("sessions.breakdown");
  await app.press("label:Context sources");
  await app.waitFor("id:context-sources");
  await app.hover("label:Switch chat");
  await app.waitUntil(() => !app.shows(tray));

  await app.hover("id:composer-metric-context");
  await app.waitFor(tray);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(tray));
  await app.press("id:composer-token-meter");
  expect(app.shows(tray)).toBe(false);
});

test("touch toggles the same usage tray and switching chats clears it", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
    urlScheme: "yuki://fixture/idle",
  });
  const meter = "id:composer-token-meter";
  const tray = "id:composer-tray-usage";
  await app.waitFor(meter);
  await app.press(meter);
  await app.waitFor(tray);
  const box = expectPresent(app.layout(tray));
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await app.press(meter);
  expect(app.shows(tray)).toBe(false);
  await app.press(meter);
  await app.waitFor(tray);
  await app.press("label:Switch chat");
  await app.waitFor(
    "id:composer-metric-context >> label:Context 12% · 24.0K / 200.0K tokens",
  );
  expect(app.shows(tray)).toBe(false);
  await app.press(meter);
  await app.waitFor(tray);
  expect(app.texts()).not.toContain("114.2M tokens");
});

test("composer usage pill and popover preserve tiny non-zero costs, integer <1000 counts, and omit last-checked timestamps", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "macos",
    urlScheme: "yuki://fixture/tiny-metrics",
  });
  await app.waitFor("id:composer-token-meter");
  expect(app.texts()).toContain("932 tok · $0.0007 · Cache 96%");
  expect(app.shows("id:composer-metric-context")).toBe(true);
  expect(app.shows("id:composer-metric-context >> text:28%")).toBe(false);

  await app.hover("id:composer-metric-context");
  await app.waitFor("id:composer-tray-usage");
  const joined = app.texts().join("\n");
  expect(joined).toContain("28% · 56.0K / 200.0K tokens");
  expect(joined).not.toContain("上次查询");
  expect(joined).toContain("932 tokens");
  expect(app.texts()).toContain("512");
  expect(app.texts()).toContain("240");
  expect(app.texts()).toContain("180");
  expect(joined).toContain("费用: $0.0007");
  expect(joined).toContain("缓存节省: $0.003");
});
