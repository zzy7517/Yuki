import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// The creator the workspace opens where a Leader is to be had (the home's chooser, a project's
// chat and its settings where nobody on the machine can be its Leader) makes an agent that is
// seated as the Leader, or offered as one: its form is a Leader's. On fixtures/leader-workspace.tsx
// with "vibe-rows" in the address: no agent yet, Claude Code and Codex not installed, Mistral
// Vibe installed and unable to be a Leader, and a runtime after it in the list that can. A
// Leader's creator passes Mistral Vibe by and does not offer it, saying why; the creator of any
// other agent opens on it, as it did.

const fixture = "./fixtures/leader-workspace.tsx";
/** The sidebar's own rows, apart from whatever the chat beside it names the same. */
const side = "id:desktop-sidebar >> ";
/** The reason as a list's row says it, under its name. */
const SAID = "Cannot be a Leader";

async function workspace(address: string) {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: `eta://fixture/leader${address}/`,
  });
  await app.waitFor("label:site");
  return app;
}
/** Where a row named `name` is followed at once by a line that starts as `next`, or -1. */
const rowSaying = (app: App, name: string, next: string) =>
  app
    .texts()
    .findLastIndex(
      (text, at, texts) =>
        text === name && (texts[at + 1] ?? "").startsWith(next),
    );
/**
 * The creator that opened is a Leader's form: it opens on the first runtime that can be a
 * Leader, passing Mistral Vibe by though it is installed, and offers Mistral Vibe last, saying
 * why it cannot be chosen.
 */
async function expectLeadersCreator(app: App) {
  await app.waitFor("text:Later runtime");
  await app.press("label:Runtime");
  await app.waitFor("label:Mistral Vibe");
  expect(rowSaying(app, "Mistral Vibe", SAID)).toBeGreaterThan(-1);
  const texts = app.texts();
  expect(texts.lastIndexOf("Later runtime")).toBeLessThan(
    texts.lastIndexOf("Mistral Vibe"),
  );
  expect(app.enabled("label:Mistral Vibe")).toBe(false);
  expect(
    app.texts().includes("Cannot be a Leader: its tools cannot be limited"),
  ).toBe(false);
}

test("the home's creator is a Leader's form: Mistral Vibe is passed by and not offered, saying why", async () => {
  const app = await workspace("-no-custom-global-home-pick-vibe-rows");
  await app.waitFor("text:Choose a Leader");
  await app.press("role:button[New agent…]");
  await expectLeadersCreator(app);
  await app.dispose();
});

test("a project's chat, where nobody can be its Leader, opens a creator that is a Leader's form", async () => {
  const app = await workspace("-no-custom-vibe-rows");
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:bare`);
  await app.waitFor("label:Choose Leader");
  await app.press("label:Choose Leader");
  await app.waitFor("text:No agent on This computer yet");
  await app.press("role:button[New agent…]");
  await expectLeadersCreator(app);
  await app.dispose();
});

test("a project's settings, where nobody can be its Leader, opens a creator that is a Leader's form", async () => {
  const app = await workspace("-no-custom-vibe-rows");
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.waitFor("label:Project settings…");
  await app.press("label:Project settings…");
  await app.waitFor("role:combobox[Leader]");
  await app.press("role:combobox[Leader]");
  await app.waitFor("role:button[New agent…]");
  await app.press("role:button[New agent…]");
  await expectLeadersCreator(app);
  await app.dispose();
});

test("the creator of any other agent opens as it did: on Mistral Vibe, which it offers", async () => {
  const app = await workspace("-no-custom-vibe-rows");
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:New chat in Free chats`);
  await app.waitFor("text:Name and model");
  await app.waitFor("text:Mistral Vibe");
  expect(app.shows("text:Later runtime")).toBe(false);
  await app.press("label:Runtime");
  await app.waitFor("label:Codex");
  expect(app.enabled("label:Mistral Vibe")).toBe(true);
  expect(rowSaying(app, "Mistral Vibe", SAID)).toBe(-1);
  expect(app.texts().join("\n")).not.toContain("Cannot be a Leader");
  await app.dispose();
});
