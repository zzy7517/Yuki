import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/quick-messages-settings.tsx";

const page = (
  mode: string,
  options: {
    locale?: "en-US" | "zh-CN";
    width?: number;
    height?: number;
  } = {},
) =>
  open(fixture, {
    platform: "web",
    width: options.width ?? 1024,
    height: options.height ?? 760,
    locale: options.locale ?? "en-US",
    urlScheme: `yuki://fixture/${mode}`,
  });

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("empty state lets the user create a quick message with validation", async () => {
  const app = await page("empty");
  await app.waitFor("text:No quick messages yet");
  await app.press("label:New quick message");
  await app.waitFor("label:Add quick message");

  // Disabled until both title and message content are non-empty.
  expect(app.enabled("label:Add quick message")).toBe(false);
  await app.type("label:Title", "Run checks");
  expect(app.enabled("label:Add quick message")).toBe(false);
  await app.type("label:Message", "Run typecheck and targeted tests.");
  expect(app.enabled("label:Add quick message")).toBe(true);

  await app.press("label:Add quick message");
  await app.waitUntil(() => callsOf(app).includes("quickMessages.create"));
  expect(callsOf(app)).toContain('"title":"Run checks"');
  await app.waitFor("text:Run checks");
  await app.waitFor("text:Run typecheck and targeted tests.");
  app.dispose();
});

test("supports editing, reordering, and deleting quick messages with confirmation", async () => {
  const app = await page("populated");
  await app.waitFor("text:Code review");
  await app.waitFor("text:Summarize status");

  // Edit first item by clicking its row.
  await app.press("label:Code review >> nth=0");
  await app.waitFor("label:Save quick message");
  await app.type("label:Title", " PR");
  await app.press("label:Save quick message");
  await app.waitUntil(() => callsOf(app).includes("quickMessages.update"));
  await app.waitFor("text:Code review PR");

  // Move first item down via its row action menu.
  await app.press("label:Code review PR >> nth=1");
  await app.waitFor("label:Move down");
  await app.press("label:Move down");
  await app.waitUntil(() => callsOf(app).includes("quickMessages.reorder"));
  expect(callsOf(app)).toContain('"ids":["qm-2","qm-1"]');

  // Delete second item via confirmation dialog.
  await app.press("label:Code review PR >> nth=1");
  await app.waitFor("label:Delete");
  await app.press("label:Delete");
  await app.waitFor("label:Delete quick message");
  await app.press("label:Delete quick message");
  await app.waitUntil(() => callsOf(app).includes("quickMessages.delete"));
  await app.waitUntil(() => !app.shows("text:Code review PR"));
  expect(app.shows("text:Summarize status")).toBe(true);
  app.dispose();
});

test("renders Chinese copy and phone layout cleanly", async () => {
  const app = await page("populated", {
    locale: "zh-CN",
    width: 390,
    height: 844,
  });
  await app.waitFor("text:快捷消息");
  await app.waitFor("text:Code review");
  expect(app.shows("label:新建")).toBe(true);
  app.dispose();
});

test("hides quick message controls on older hosts without capability", async () => {
  const app = await page("old");
  await app.waitFor("text:This host does not support quick messages yet");
  expect(app.shows("label:New quick message")).toBe(false);
  expect(app.shows("label:New")).toBe(false);
  app.dispose();
});

test("validates emoji titles by Unicode code points without silent UTF-16 truncation", async () => {
  const app = await page("empty");
  await app.waitFor("label:New quick message");
  await app.press("label:New quick message");
  await app.waitFor("label:Add quick message");

  const eightyEmoji = "😀".repeat(80);
  await app.type("label:Title", eightyEmoji);
  await app.type("label:Message", "Emoji body");
  expect(app.enabled("label:Add quick message")).toBe(true);

  await app.type("label:Title", "😀");
  expect(app.enabled("label:Add quick message")).toBe(false);
  app.dispose();
});

test("shows localized error when deleting a quick message that was already removed", async () => {
  const app = await page("delete-fail", { locale: "zh-CN" });
  await app.waitFor("text:Code review");
  await app.press("label:Code review >> nth=1");
  await app.waitFor("label:删除");
  await app.press("label:删除");
  await app.waitFor("label:删除快捷消息");
  await app.press("label:删除快捷消息");
  await app.waitFor("text:这条快捷消息已不存在");
  app.dispose();
});
