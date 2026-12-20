import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// A project's row in the sidebar and the composer of its main chat say the same of who answers
// the chat: the project's Leader, or another executor picked for the chat (ADR-0009).
// `fixtures/leader-workspace.tsx` with "leader-sync": "api" and "bare" are on the SSH host "dev"
// and follow the home Leader, the Codex configuration there; "web" is there too, its main chat
// answered by another configuration (grok-4.7).

const fixture = "./fixtures/leader-workspace.tsx";
const side = "id:desktop-sidebar >> ";
const input = "id:eta-editor";
const flags =
  "direct-project-switchable-single-leader-first-picker-runtime-mode-leader-sync";
/** What the composer of a main chat says of who answers it. */
const composer = "id:runtime-picker >> ";
const codex = "gpt-6.3-astra · high · dev";
const grok = "grok-4.7 · high · dev";
const rowModel = (project: string, model: string) =>
  side + "label:" + project + " >> text:" + model;
const draftKey = (project: string) =>
  "eta.composer.v2." +
  JSON.stringify(["http://example.invalid", "project:" + project]);
/** A main chat's own choice before its first message, as the app keeps it. */
const choice = (agentId: string) =>
  JSON.stringify({
    doc: null,
    uploads: {},
    outgoing: [],
    pendingAgentId: agentId,
  });

async function workspace(
  options: { conversation?: string; storage?: Record<string, string> } = {},
) {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    ...(options.storage ? { storage: options.storage } : {}),
    urlScheme: `eta://fixture/leader${flags}/${
      options.conversation
        ? `?conversation=${encodeURIComponent(options.conversation)}`
        : ""
    }`,
  });
  await app.waitFor("label:api");
  return app;
}
/** The host was asked for these, in order. */
const calls = (app: App, start: string) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []))
    .filter((call) => call.startsWith(start));
/** The Grok configuration, picked for the chat through the composer's own picker. */
async function pickGrok(app: App) {
  await app.press("id:runtime-picker");
  await app.type("label:Search agents and runtimes", "grok");
  await app.press("label:Grok Build");
  await app.waitFor("label:Apply");
  await app.type("label:Model", "grok-4.7");
  await app.press("label:Apply");
  await app.waitFor(composer + "text:" + grok);
}

test("with the Leader answering, the project's row says what it said, before the first message and after it", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(app.shows("id:project-leader-runtime-api")).toBe(true);
  await app.type(input, "Hello, Leader");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  // The chat is made with the Leader answering, and the row goes on saying so.
  await app.waitFor("text:Nothing running");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
});

test("a main chat another executor answers: the project's row says what the composer says", async () => {
  const app = await workspace({ conversation: "main-web" });
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("web", "grok-4.7"))).toBe(true);
  expect(app.shows("id:project-leader-runtime-web")).toBe(true);
  expect(app.shows(rowModel("web", "gpt-6.3-astra"))).toBe(false);
  // What is sent goes to the one both name.
  await app.type(input, "Still you?");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  expect(calls(app, "call:conversations.send")[0]).toContain(
    '"expectedAgentId":"grok-lead"',
  );
});

test("handed back to the Leader from the composer, the row follows at once", async () => {
  const app = await workspace({ conversation: "main-web" });
  await app.waitFor(composer + "text:" + grok);
  await app.waitFor(rowModel("web", "grok-4.7"));
  await app.press("id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.type("label:Model", "gpt-6.3-astra");
  await app.press("label:Apply");
  await app.waitUntil(
    () => calls(app, "call:conversations.switchProjectAgent").length === 1,
  );
  await app.waitFor(rowModel("web", "gpt-6.3-astra"));
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("web", "grok-4.7"))).toBe(false);
});

test("another executor picked before the first message: the row says so at once, and follows the Leader back", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  await app.waitFor(rowModel("api", "grok-4.7"));
  // The pick is the chat's own: the project's Leader is not asked of.
  expect(calls(app, "call:projects.")).toEqual([]);
  await app.press("id:runtime-picker");
  await app.press("label:Follow Leader");
  await app.waitFor(composer + "text:" + codex);
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
});

test("a choice an earlier run kept: the row says so when the app opens, that page closed", async () => {
  const app = await workspace({
    conversation: "project:bare",
    storage: { [draftKey("api")]: choice("grok-lead") },
  });
  await app.waitFor(rowModel("api", "grok-4.7"));
  expect(app.shows(rowModel("bare", "gpt-6.3-astra"))).toBe(true);
  // Opening that page, its composer says the same.
  await app.press(side + "label:api");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("api", "grok-4.7"))).toBe(true);
});
