import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/composer-tone.tsx";
const input = "id:eta-editor";
const composer = "id:conversation-composer";

test("desktop with right sidebar closed shows model switcher, tokens, cache hit and context ring, and survives panel toggling", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("id:composer-model-switcher");
  await app.waitFor("id:composer-status-bar");

  // Sidebar is closed initially, yet key controls & telemetry are visible right in the composer.
  expect(app.shows("id:panel-strip")).toBe(true);
  expect(app.shows("id:composer-model-switcher >> text:gpt-5.2")).toBe(true);
  expect(app.shows("id:composer-model-switcher >> text:高")).toBe(true);
  expect(app.shows("id:composer-metric-rate")).toBe(true);
  expect(app.texts()).toContain("114.2M tok · $1.285 · 缓存命中 98%");
  expect(app.shows("id:composer-metric-context >> text:64%")).toBe(true);

  // Toggle right sidebar open and back closed: composer stays aligned without overlap.
  await app.press("id:panel-edge");
  await app.waitFor("id:group-status");
  expect(app.shows("id:composer-status-bar")).toBe(true);
  const openBox = app.layout(composer)!;
  expect(openBox.x + openBox.width).toBeLessThanOrEqual(1280);

  await app.press("id:panel-edge");
  await app.waitFor("id:panel-strip");
  expect(app.shows("id:composer-status-bar")).toBe(true);
});

test("model switcher searches models, updates model and thinking level, and reconciles unsupported effort", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("id:composer-model-switcher");

  // Open model switcher -> lazy loads runtime models (>6 triggers SearchField).
  await app.press("id:composer-model-switcher");
  await app.waitFor("label:搜索模型");
  await app.waitFor("id:composer-thinking-section");

  // Change thinking level directly to 超高 (xhigh).
  await app.press("id:composer-thinking-section >> label:超高");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes('agents.update {"agentId":"ada","thinkingLevel":"xhigh"}'),
  );
  expect(app.shows("id:composer-model-switcher >> text:超高")).toBe(true);

  // Search for GPT-5.1 Mini (which declares no efforts) -> reconciles thinkingLevel back to null.
  await app.type("label:搜索模型", "Mini");
  await app.waitFor("label:GPT-5.1 Mini");
  await app.press("label:GPT-5.1 Mini");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes(
        'agents.update {"agentId":"ada","model":"codex:gpt-5.1-mini","thinkingLevel":null}',
      ),
  );
  expect(app.shows("id:composer-model-switcher >> text:GPT-5.1 Mini")).toBe(
    true,
  );
  expect(app.shows("id:composer-model-switcher >> text:超高")).toBe(false);
});

test("running state shows primary stop on empty draft, inline stop plus send while typing, and locks model switching", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "eta://fixture/running",
  });
  await app.waitFor("id:composer-model-switcher");

  // Model switcher is disabled while replying.
  expect(app.enabled("id:composer-model-switcher")).toBe(false);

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
  // Once stopped, model switcher unlocks and Send returns.
  await app.waitUntil(() => app.enabled("id:composer-model-switcher"));
  expect(app.shows(`${composer} >> label:发送`)).toBe(true);
});

test("missing metrics hide the status bar instead of fabricating zeros, and read-only hosts render a non-interactive model label", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "en-US",
    platform: "web",
    urlScheme: "eta://fixture/empty-metrics-readonly",
  });
  await app.waitFor("id:composer-model-readonly");
  expect(app.shows("id:composer-model-switcher")).toBe(false);
  expect(app.shows("id:composer-status-bar")).toBe(false);
  expect(app.shows("id:composer-metric-context")).toBe(false);
  expect(app.shows("id:composer-metric-usage")).toBe(false);
  expect(app.shows("id:composer-metric-rate")).toBe(false);
});

test("switching conversations updates drafts, active model and metrics cleanly", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("id:composer-model-switcher >> text:gpt-5.2");
  await app.type(input, "草稿 A");
  await app.press("label:Switch chat");

  await app.waitFor("id:composer-model-switcher >> text:gpt-5.1-codex");
  expect(app.shows("id:composer-model-switcher >> text:中")).toBe(true);
  expect(app.shows("id:composer-metric-context >> text:12%")).toBe(true);
  expect(app.shows("id:composer-metric-usage")).toBe(false);
  expect(app.value(input)).not.toContain("草稿 A");

  await app.press("label:Switch chat");
  await app.waitFor("id:composer-model-switcher >> text:gpt-5.2");
  expect(app.value(input)).toContain("草稿 A");
});

test("narrow phone viewport folds secondary cache and cost details and keeps all controls inside bounds across skins", async () => {
  for (const variant of ["idle", "idle-dark", "idle-xp", "idle-win98"]) {
    const app = await open(fixture, {
      width: 390,
      height: 844,
      locale: "zh-CN",
      platform: "web",
      urlScheme: `eta://fixture/${variant}`,
    });
    await app.waitFor("id:composer-status-bar");
    // Narrow width folds cache hit rate and cost, keeping total tokens and context %.
    expect(app.shows("id:composer-metric-usage >> text:114.2M tok")).toBe(true);
    expect(app.shows("id:composer-metric-usage >> text:缓存命中")).toBe(false);
    expect(app.shows("id:composer-metric-context >> text:64%")).toBe(true);

    const actionsBox = app.layout("id:composer-actions")!;
    const statusBox = app.layout("id:composer-status-bar")!;
    const modelBox = app.layout("id:composer-model-switcher")!;
    const sendBox = app.layout(`${composer} >> label:发送`)!;
    for (const box of [actionsBox, statusBox, modelBox, sendBox]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    expect(modelBox.x + modelBox.width).toBeLessThanOrEqual(sendBox.x + 1);
  }
});

test("slash commands, IME composition guard, and multi-line drafts continue working in the upgraded composer", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 820,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor(input);

  // Slash command list opens and inserts cleanly.
  await app.type(input, "/cl");
  await app.waitFor("label:/clear");
  await app.press("label:/clear");
  expect(app.value(input)).toContain("/clear");
  await app.clear(input);

  // IME composing Enter does not send; Shift+Enter adds a newline.
  await app.type(input, "第一行");
  await app.compose(input, "zhongwen");
  await app.keyboard.press("enter");
  expect(app.texts().join("\n")).not.toContain("conversations.send");
  await app.compose(input, "");
  await app.keyboard.press("shift+enter");
  await app.type(input, "第二行");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    app.texts().join("\n").includes('"text":"第一行\\n第二行"'),
  );
});
