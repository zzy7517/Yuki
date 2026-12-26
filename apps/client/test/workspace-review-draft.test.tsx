import { expect, open, test as registerTest } from "nsh/test";

// nsh awaits async test bodies although its generated signature declares a void callback.
const test: (name: string, body: () => Promise<void>) => void = registerTest;

const fixture = async (variant = "") =>
  open("./composer-fixture.tsx", {
    platform: "macos",
    width: 720,
    height: 800,
    clock: { time: 1000 },
    urlScheme: `yuki://fixture/review-draft/${variant}`,
  });

const action = "label:Fix checks";
const input = "id:editor";

test("a blank composer receives an editable prompt without leading blank lines", async () => {
  const app = await fixture();
  await app.press(action);
  await app.type(input, " (retry)");
  expect(app.texts().join("\n")).not.toContain("sent [");
  await app.keyboard.press("enter");
  await app.waitFor(
    String.raw`text:sent ["alpha","Please fix #383\nCheck suite (retry)","steer",[]]`,
  );
});

test("a task review appends to its own execution chat, preserving text and files without sending", async () => {
  const app = await fixture("task-chat");
  await app.type(input, "keep this ");
  await app.paste(input, { files: ["test/composer-fixture.tsx"] });
  await app.waitFor("label:File composer-fixture.tsx");
  await app.keyboard.press("mod+a");
  await app.press(action);
  const screen = () => app.texts().join("\n");
  expect(screen()).toContain("keep this");
  expect(screen()).toContain("Please fix #383");
  expect(screen()).not.toContain("sent [");
  await app.press("label:Switch");
  expect(app.shows(action)).toBe(false);
  expect(screen()).not.toContain("Please fix #383");
  await app.press("label:Switch");
  await app.waitFor("label:File composer-fixture.tsx");
  await app.keyboard.press("enter");
  await app.waitFor("text:attachments composer-fixture.tsx");
  expect(screen()).toContain(
    JSON.stringify("keep this \n\nPlease fix #383\nCheck suite"),
  );
});

test("a review prompt in a chat can be undone separately from typing", async () => {
  const app = await fixture();
  await app.type(input, "keep");
  await app.press(action);
  expect(app.texts().join("\n")).toContain("Please fix #383");
  await app.keyboard.press("mod+z");
  await app.keyboard.press("enter");
  await app.waitFor(String.raw`text:sent ["alpha","keep","steer",[]]`);
});

test("a second mounted copy of the same conversation cannot receive the prompt", async () => {
  const app = await fixture("other-layout");
  await app.type("id:main-layout >> id:editor", "main");
  await app.press(action);
  await app.keyboard.press("enter");
  await app.waitFor(
    String.raw`text:sent ["alpha","main\n\nPlease fix #383\nCheck suite","steer",[]]`,
  );
});

test("foreign workspaces, read-only chats and hosts without send have no review action", async () => {
  for (const variant of ["foreign", "read-only", "no-send"]) {
    const app = await fixture(variant);
    await app.waitFor(input);
    expect(app.shows(action)).toBe(false);
  }
});
