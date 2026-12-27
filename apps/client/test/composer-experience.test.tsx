import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { resolveComposerBarLayout } from "../src/pages/chat/composer-action-bar";
import {
  createComposerTypingGuard,
  isComposerTypingActive,
  resetComposerTypingGuardForTest,
  TYPING_GUARD_WINDOW_MS,
} from "../src/pages/chat/composer-typing-guard";

const fixture = "./fixtures/composer-experience.tsx";
const input = "id:editor";

test("resolveComposerBarLayout degrades by priority from wide desktop to split pane to ultra-narrow", () => {
  const base = {
    hasAttach: true,
    hasMention: true,
    hasAgentPicker: true,
    hasSendMode: true,
    hasDictation: true,
    hasInlineStop: true,
    hasContextEntry: true,
  };

  // Wide desktop: everything stays inline, `+` is direct attach without overflow menu.
  const wide = resolveComposerBarLayout({
    ...base,
    width: 720,
    phone: false,
  });
  expect(wide.inlineSendMode).toBe(true);
  expect(wide.inlineMention).toBe(true);
  expect(wide.inlineDictation).toBe(true);
  expect(wide.foldContextInMenu).toBe(false);
  expect(wide.useOverflowMenu).toBe(false);
  expect(wide.showPlus).toBe(true);

  // Split narrow pane: lowest-priority dictation folds into `+` menu first.
  const split = resolveComposerBarLayout({
    ...base,
    width: 400,
    phone: false,
  });
  expect(split.inlineSendMode).toBe(true);
  expect(split.inlineMention).toBe(true);
  expect(split.inlineDictation).toBe(false);
  expect(split.useOverflowMenu).toBe(true);

  // Narrow phone with agent picker + send mode + inline stop: mention & dictation fold into `+`.
  const narrowPhone = resolveComposerBarLayout({
    ...base,
    width: 356,
    phone: true,
  });
  expect(narrowPhone.inlineSendMode).toBe(true);
  expect(narrowPhone.inlineMention).toBe(false);
  expect(narrowPhone.inlineDictation).toBe(false);
  expect(narrowPhone.useOverflowMenu).toBe(true);

  // Ultra-narrow split pane (< 340px): sendMode, mention, dictation & context all fold into `+`,
  // keeping Tier 0 (`+`, agent picker, primary CTA) on one clean single row.
  const ultraNarrow = resolveComposerBarLayout({
    ...base,
    width: 312,
    phone: true,
  });
  expect(ultraNarrow.inlineSendMode).toBe(false);
  expect(ultraNarrow.inlineMention).toBe(false);
  expect(ultraNarrow.inlineDictation).toBe(false);
  expect(ultraNarrow.foldContextInMenu).toBe(true);
  expect(ultraNarrow.useOverflowMenu).toBe(true);
  expect(ultraNarrow.showPlus).toBe(true);
});

test("typing guard protects the 800ms keystroke window and IME composition deterministically", () => {
  resetComposerTypingGuardForTest();
  let now = 10_000;
  const guard = createComposerTypingGuard({ now: () => now });
  try {
    expect(isComposerTypingActive(now)).toBe(false);

    guard.setFocused(true);
    guard.noteKeystroke();
    expect(guard.isTyping()).toBe(true);
    expect(isComposerTypingActive(now)).toBe(true);

    now += TYPING_GUARD_WINDOW_MS - 1;
    expect(guard.isTyping()).toBe(true);
    expect(isComposerTypingActive(now)).toBe(true);

    now += 1;
    expect(guard.isTyping()).toBe(false);
    expect(isComposerTypingActive(now)).toBe(false);

    // IME composing keeps the guard active regardless of elapsed time.
    guard.setComposing(true);
    now += 5000;
    expect(guard.isTyping()).toBe(true);
    expect(isComposerTypingActive(now)).toBe(true);

    guard.setComposing(false);
    expect(guard.isTyping()).toBe(false);
    expect(isComposerTypingActive(now)).toBe(false);
  } finally {
    guard.dispose();
    resetComposerTypingGuardForTest();
  }
});

test("empty composer pulls back latest held message with ArrowUp and Escape before stopping reply", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
    platform: "macos",
  });
  await app.waitFor(input);

  await app.press("label:Queue two");
  await app.waitFor("id:composer-held-queue");
  expect(app.shows("label:Queued message: first queued task")).toBe(true);
  expect(app.shows("label:Queued message: second queued task")).toBe(true);

  // Compact single-row queue item stays tight vertically on desktop.
  const firstRow = expectPresent(
    app.layout("label:Queued message: first queued task"),
  );
  expect(firstRow.height).toBeLessThanOrEqual(48);

  // Focus empty editor and press ArrowUp -> recalls the LATEST held message (held-2).
  await app.type(input, "x");
  await app.keyboard.press("backspace");
  await app.keyboard.press("up");
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("second queued task"),
  );
  expect(app.shows("label:Queued message: second queued task")).toBe(false);
  expect(app.texts().join("\n")).toContain('"messageId":"held-2"');
  expect(app.texts().join("\n")).not.toContain("conversations.stop");

  // Non-empty editor: ArrowUp does NOT recall held-1.
  await app.keyboard.press("up");
  expect(app.shows("label:Queued message: first queued task")).toBe(true);

  // Clear editor, then press Escape during active IME composition -> must NOT recall or stop.
  await app.clear(input);
  await app.compose(input, "ni");
  await app.keyboard.press("escape");
  expect(app.shows("label:Queued message: first queued task")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("conversations.stop");
  await app.compose(input, "");

  // With IME idle and box empty, Escape recalls held-1 instead of stopping the reply.
  await app.clear(input);
  await app.keyboard.press("escape");
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("first queued task"),
  );
  expect(app.shows("label:Queued message: first queued task")).toBe(false);
  expect(app.texts().join("\n")).toContain('"messageId":"held-1"');
  expect(app.texts().join("\n")).not.toContain("conversations.stop");

  // Once queue is empty and box is cleared, Escape stops the running reply as before.
  await app.clear(input);
  await app.keyboard.press("escape");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("conversations.stop"),
  );
});

test("send mode clearly distinguishes Steer (Immediate) and Queue (Next turn) and updates recipient bar", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
    platform: "macos",
  });
  await app.waitFor("label:How to send");

  // Default is Steer -> recipient status says joins current turn.
  expect(app.shows("text:Joins Ada's current turn")).toBe(true);

  // Switch to Queue -> menu distinguishes Immediate vs Next turn, recipient status updates.
  await app.press("label:How to send");
  await app.waitFor("text:Immediate");
  await app.waitFor("text:Next turn");
  await app.press("label:Queue");
  await app.waitFor("text:Queued · waits for Ada to finish");
});

test("narrow split pane folds secondary controls into + overflow menu and keeps single-row bounds", async () => {
  const app = await open(fixture, {
    width: 330,
    height: 760,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/narrow?width=330",
  });
  await app.waitFor("label:More actions");

  // Ultra-narrow width (< 340px) folds `@` mention, SendMode, and Context into the `+` overflow menu.
  expect(app.shows("label:Mention a member or file")).toBe(false);
  expect(app.shows("id:composer-agent-picker")).toBe(true);

  const actionsBox = expectPresent(app.layout("id:composer-actions"));
  const pickerBox = expectPresent(app.layout("id:composer-agent-picker"));
  const stopBox = expectPresent(
    app.layout("id:conversation-composer >> label:Stop reply"),
  );
  expect(actionsBox.x).toBeGreaterThanOrEqual(0);
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(330);
  expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(stopBox.x + 1);

  // Opening `+` overflow menu exposes Attach files, Mention, Steer/Queue, and Context; Escape closes it cleanly.
  await app.press("label:More actions");
  await app.waitFor("label:Attach files");
  expect(app.shows("label:Mention a member or file")).toBe(true);
  expect(app.shows("label:Context")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Attach files"));
  expect(app.texts().join("\n")).not.toContain("conversations.stop");
});

test("arriving question card during active typing or IME composition stays docked without stealing focus or keys", async () => {
  resetComposerTypingGuardForTest();
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor(input);

  // User is actively typing in the composer.
  await app.type(input, "drafting ");
  await app.press("label:Arrive question");
  await app.waitFor("text:Approve running migrations?");

  // Quiet docked notice appears while editor keeps focus and typing continues uninterrupted.
  await app.waitFor("id:composer-typing-guard-notice");
  await app.compose(input, "中文");
  await app.keyboard.press("1");
  // Question card must NOT have been answered by pressing `1` during active typing/composition.
  expect(app.shows("text:Approve running migrations?")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("inbox.answer");

  // Commit IME composition and keep typing into editor.
  await app.compose(input, "");
  await app.type(input, "ok");
  expect(app.value(input)).toContain("drafting ");
  expect(app.value(input)).toContain("ok");
  expect(app.texts().join("\n")).not.toContain("inbox.answer");
});
