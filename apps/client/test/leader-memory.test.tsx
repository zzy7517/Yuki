import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/leader-memory.tsx";

test("renders two isolated groups: long-term memory (Mastra/EverOS only) and independent SQLite raw log index", async () => {
  const app = await open(fixture, {
    width: 1050,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("id:memory-long-term-group");
  expect(app.shows("id:memory-log-index-group")).toBe(true);

  // Saved personal long-term observations stay readable while long-term memory is off
  await app.waitFor("label:Personal memory");
  await app.press("label:Personal memory");
  await app.waitFor("text:Saved observation");
  await app.press("label:Personal memory");

  // Long-term service dropdown ONLY offers Mastra and EverOS (SQLite is decoupled)
  await app.press("label:Memory service");
  await app.waitFor("label:Mastra · Local storage");
  await app.waitFor("label:EverOS Cloud");
  expect(app.shows("label:SQLite · Raw log index")).toBe(false);
  expect(app.shows("label:SQLite · Raw log plugin")).toBe(false);
  // Dismiss menu by selecting Mastra (already chosen)
  await app.press("label:Mastra · Local storage");

  // SQLite raw log index can be enabled independently without choosing any model or API key
  expect(app.enabled("label:Long-term memory")).toBe(false);
  expect(app.enabled("label:SQLite raw log index")).toBe(true);
  await app.waitFor("text:Disabled");
  await app.press("label:SQLite raw log index");
  await app.waitFor("text:Active");
  // Long-term memory remains off until configured
  expect(app.enabled("label:Long-term memory")).toBe(false);

  // Now configure Mastra model, test connection, and enable long-term memory alongside SQLite
  await app.press("label:Memory model");
  const option = "devbox · Codex · test · low · Dev";
  await app.waitFor(`label:${option}`);
  await app.press(`label:${option}`);
  await app.waitFor(`text:${option}`);
  await app.press("label:Test connection");
  await app.waitFor("text:Connected");
  await app.press("label:Long-term memory");

  // Both Mastra long-term memory AND SQLite raw log index are active simultaneously
  expect(app.shows("text:Active")).toBe(true);
  expect(app.shows("label:Personal memory")).toBe(false);

  // Switching long-term provider to EverOS turns off long-term memory but leaves SQLite Active
  await app.press("label:Memory service");
  await app.waitFor("label:EverOS Cloud");
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:Get a key");
  expect(app.shows("label:Memory model")).toBe(false);
  expect(app.enabled("label:Test connection")).toBe(false);
  expect(app.shows("text:Active")).toBe(true);

  // Sync error state surfaces cleanly on the SQLite card and clears on toggle
  await app.press("label:Simulate log index failure");
  await app.waitFor("text:Sync error");
  await app.press("label:SQLite raw log index");
  await app.waitFor("text:Disabled");
});

test("a phone renders both isolated groups in Chinese and switches to EverOS key form cleanly", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "zh-CN" });
  await app.waitFor("id:memory-long-term-group");
  expect(app.shows("id:memory-log-index-group")).toBe(true);
  expect(app.shows("text:长期记忆（偏好与决定）")).toBe(true);
  expect(app.shows("text:历史日志索引（SQLite）")).toBe(true);
  expect(app.shows("text:未启用")).toBe(true);

  await app.press("label:SQLite 原始日志索引");
  await app.waitFor("text:运行中");

  await app.waitFor("label:记忆服务");
  await app.press("label:记忆服务");
  await app.waitFor("label:EverOS Cloud");
  expect(app.shows("label:SQLite · 原始日志索引")).toBe(false);
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:获取密钥");
  expect(app.shows("label:保存密钥")).toBe(true);
  expect(app.shows("text:运行中")).toBe(true);
  // Older host without memory.overview gracefully falls back instead of rendering the document browser
  expect(app.shows("id:memory-document-browser")).toBe(false);
});

const browserFixture = "./fixtures/memory-browser.tsx";

test("renders the Memory Document Browser with scope switching, notes lifecycle, transcript reader, Markdown copy, and zero internal jargon", async () => {
  const app = await open(browserFixture, {
    width: 1120,
    height: 820,
    platform: "macos",
    locale: "zh-CN",
  });

  await app.waitFor("id:memory-document-browser");
  await app.waitFor("id:memory-browser-storage-bar");
  await app.waitFor(
    String.raw`id:memory-browser-storage-bar >> text:/memory-log\.db/`,
  );
  await app.waitFor("text:2 条记住的事");
  await app.waitFor("text:2 份对话记录");
  await app.waitFor("text:192 KB");

  // Strict no-jargon rule on the document browser surface
  expect(app.shows("text:L0")).toBe(false);
  expect(app.shows("text:L1")).toBe(false);
  expect(app.shows("text:L2")).toBe(false);
  expect(app.shows("text:hot_cache")).toBe(false);
  expect(app.shows("text:session_index")).toBe(false);

  // Personal scope is selected by default
  await app.waitFor("text:默认使用简洁中文回答");
  await app.waitFor("text:* 用户偏好简洁中文交流，避免暴露底层实现细节。");

  // Inline source evidence lookup for a note
  await app.press("label:查看当时原文");
  await app.waitFor("text:以后跟我沟通一律用简洁中文，不要堆砌技术术语。");
  await app.press("label:收起原文");
  expect(app.shows("text:以后跟我沟通一律用简洁中文，不要堆砌技术术语。")).toBe(
    false,
  );

  // Add a manual note
  await app.press("label:+ 手动记一条");
  await app.waitFor("id:memory-browser-add-form");
  await app.type("label:标题或主题", "排障风格");
  await app.type("label:记住的内容", "先定位根因再动手修改代码");
  await app.press("label:保存");
  await app.waitFor("text:先定位根因再动手修改代码");
  await app.waitFor("text:3 条记住的事");

  // Remove a note, switch to Removed (N), and restore it
  await app.press("label:移除 >> nth=0");
  await app.waitFor("label:已移除 (2)");
  await app.press("label:已移除 (2)");
  await app.waitFor("text:之前喜欢长篇输出");
  await app.press("label:一键恢复 >> nth=0");
  await app.waitFor("label:已移除 (1)");
  await app.press("label:已移除 (1)");

  // Switch scope to project Setsuna in the left sidebar
  await app.press("id:memory-browser-scope-sidebar >> label:Setsuna");
  await app.waitFor("text:统一使用 squash merge，提交前必须通过 CI");
  expect(app.shows("text:默认使用简洁中文回答")).toBe(false);

  // Conversations tab: search, open built-in transcript reader, expand tool, load more, and go back
  await app.press("label:对话记录");
  await app.waitFor("text:记忆文档浏览器交互对齐");
  await app.type("label:搜索对话记录", "squash");
  await app.waitFor("text:统一使用 squash merge，提交前必须通过 CI");
  await app.press("label:记忆文档浏览器交互对齐 >> nth=0");
  await app.waitFor("id:memory-browser-session-reader");
  await app.waitFor("text:已记录，后续 PR 均遵循 squash merge 规范。");
  // Tool call starts collapsed and opens on demand
  expect(app.shows('text:{"path":"docs/subsystems/memory.md"}')).toBe(false);
  await app.press("label:工具调用 · read_file");
  await app.waitFor('text:{"path":"docs/subsystems/memory.md"}');
  // Paginate transcript to load page 2
  await app.press("label:加载更多消息");
  await app.waitFor("text:这是分页加载出来的第二页消息内容。");
  await app.press("label:返回列表");
  await app.waitFor("id:memory-browser-sessions-tab");

  // Full Markdown document tab: live preview + copy button
  await app.press("label:整篇文档 (MD)");
  await app.waitFor("id:memory-browser-markdown-tab");
  await app.waitFor("id:memory-browser-markdown-tab >> text:/# Setsuna/");
  await app.press("label:复制整篇 Markdown");
  await app.waitFor("label:已复制");
});

test("renders the Memory Document Browser cleanly on phones in English with scope picker", async () => {
  const app = await open(browserFixture, {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    storage: { mode: "phone" },
  });
  await app.waitFor("id:memory-document-browser");
  await app.waitFor("text:2 saved notes");
  await app.waitFor("text:2 conversations");
  expect(app.shows("text:L0")).toBe(false);
  expect(app.shows("text:L1")).toBe(false);
  expect(app.shows("text:L2")).toBe(false);

  await app.press("label:Memory scope");
  await app.waitFor("label:Setsuna");
  await app.press("label:Setsuna");
  await app.waitFor("text:统一使用 squash merge，提交前必须通过 CI");

  await app.press("label:Full document (MD)");
  await app.waitFor("label:Copy full Markdown");
});
