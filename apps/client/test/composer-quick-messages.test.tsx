import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/composer-quick-messages.tsx";
const trigger = "id:composer-quick-messages-trigger";
const editor = "id:editor";

const openFixture = (
  mode: string,
  options: { width?: number; height?: number; locale?: "en-US" | "zh-CN" } = {},
) =>
  open(fixture, {
    platform: "web",
    width: options.width ?? 1024,
    height: options.height ?? 720,
    locale: options.locale ?? "en-US",
    urlScheme: `yuki://fixture/${mode}`,
  });

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("opens picker, searches, inserts without overwriting draft, and sends immediately without clearing draft", async () => {
  const app = await openFixture("populated");
  await app.waitFor(trigger);

  // Start with an existing draft in the editor.
  await app.type(editor, "Context first");

  // Open quick messages popover and filter by body term.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  expect(app.shows("id:quick-message-option-qm-review")).toBe(true);
  expect(app.shows("id:quick-message-option-qm-test")).toBe(true);

  await app.type("label:Search quick messages", "failures");
  await app.waitUntil(() => !app.shows("id:quick-message-option-qm-review"));
  expect(app.shows("id:quick-message-option-qm-test")).toBe(true);

  // Clicking the row inserts and preserves the existing draft.
  await app.press("id:quick-message-option-qm-test >> label:Run tests");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));
  expect(callsOf(app)).not.toContain("conversations.send");

  // Open again and use direct send on the first item: sends immediately without wiping draft.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.press("id:quick-message-send-qm-review");
  await app.waitUntil(() => callsOf(app).includes("conversations.send"));
  expect(callsOf(app)).toContain("Please review this diff carefully.");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));

  // Existing draft (original + inserted) is still intact and can be sent normally.
  await app.press("label:Send");
  await app.waitUntil(() =>
    callsOf(app).includes(
      "Run the targeted unit tests and summarize failures.",
    ),
  );
  expect(callsOf(app)).toContain("Context first");
  app.dispose();
});

test("supports keyboard selection in the picker and Escape dismissal", async () => {
  const app = await openFixture("populated");
  await app.waitFor(trigger);

  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.keyboard.press("arrowDown");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));

  // Send inserted second item to verify keyboard selection picked item #2.
  await app.press("label:Send");
  await app.waitUntil(() =>
    callsOf(app).includes(
      "Run the targeted unit tests and summarize failures.",
    ),
  );

  // Reopen and dismiss with Escape via the dismissable stack.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));
  app.dispose();
});

test("direct-sending /clear and /goal pause runs local commands without wiping unsent draft", async () => {
  const app = await openFixture("slash");
  await app.waitFor(trigger);
  await app.type(editor, "Keep my unsent draft");

  // Direct-send /clear executes resetContext without clearing draft.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.press("id:quick-message-send-qm-clear");
  await app.waitUntil(() =>
    callsOf(app).includes("conversations.resetContext"),
  );
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));
  expect(app.texts()).toContain("Keep my unsent draft");

  // Direct-send /goal pause controls the session goal rather than sending plain text.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.keyboard.press("arrowDown");
  await app.press("id:quick-message-send-qm-pause-goal");
  await app.waitUntil(() => callsOf(app).includes("sessions.setGoal"));
  expect(callsOf(app)).not.toContain("conversations.send");
  expect(app.texts()).toContain("Keep my unsent draft");
  app.dispose();
});

test("evaluates routing on the quick message itself rather than an unrelated draft", async () => {
  const app = await openFixture("group");
  await app.waitFor(trigger);

  // An unknown mention sitting in the draft must NOT block direct-sending a valid quick message.
  await app.type(editor, "@Ghost draft");
  await app.waitFor("id:composer-nameless");

  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.press("id:quick-message-send-qm-plain");
  await app.waitUntil(() => callsOf(app).includes("conversations.send"));
  expect(callsOf(app)).toContain("Share a brief progress update.");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));

  // A quick message addressing a busy agent falls back to insertion rather than misrouting.
  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  await app.keyboard.press("arrowDown");
  await app.keyboard.press("arrowDown");
  await app.press("id:quick-message-send-qm-busy");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));
  expect(callsOf(app)).not.toContain("@Bo please inspect this.");
  expect(app.texts().join("\n")).toContain("please inspect this.");
  app.dispose();
});

test("disables direct send while rewinding and ignores Shift+Enter", async () => {
  const app = await openFixture("rewinding");
  await app.waitFor("id:rewind-banner");

  await app.press(trigger);
  await app.waitFor("id:quick-messages-popover");
  expect(app.enabled("id:quick-message-send-qm-review")).toBe(false);
  expect(app.shows("text:Enter inserts")).toBe(true);
  await app.keyboard.press("shift+enter");
  // Neither sent nor inserted.
  expect(callsOf(app)).not.toContain("conversations.send");
  expect(app.shows("id:quick-messages-popover")).toBe(true);
  app.dispose();
});

test("empty state links directly to Quick messages settings when writable, and hides link on read-only hosts", async () => {
  const app = await openFixture("empty");
  await app.waitFor(trigger);
  await app.press(trigger);
  await app.waitFor("id:quick-messages-picker-empty");
  await app.press("label:Configure in Settings");
  await app.waitFor("text:Settings: Quick messages");
  await app.waitUntil(() => !app.shows("id:quick-messages-popover"));
  app.dispose();

  const ro = await openFixture("readonly");
  await ro.waitFor(trigger);
  await ro.press(trigger);
  await ro.waitFor("id:quick-messages-picker-empty");
  expect(ro.shows("label:Configure in Settings")).toBe(false);
  ro.dispose();
});

test("does not conflict with slash commands in the composer", async () => {
  const app = await openFixture("populated");
  await app.waitFor(editor);
  await app.type(editor, "/review");
  await app.waitUntil(() => callsOf(app).includes("conversations.commands"));
  expect(app.shows("id:quick-messages-popover")).toBe(false);
  app.dispose();
});

test("hides quick messages trigger on older hosts without quickMessages.list", async () => {
  const app = await openFixture("old");
  await app.waitFor(editor);
  expect(app.shows(trigger)).toBe(false);
  app.dispose();
});

test("opens as a bottom sheet on phone layout", async () => {
  const app = await openFixture("populated", {
    width: 390,
    height: 844,
    locale: "zh-CN",
  });
  await app.waitFor(trigger);
  await app.press(trigger);
  await app.waitFor("id:quick-messages-sheet");
  await app.press("id:quick-message-send-qm-review");
  await app.waitUntil(() => callsOf(app).includes("conversations.send"));
  expect(callsOf(app)).toContain("Please review this diff carefully.");
  app.dispose();
});
