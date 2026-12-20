import { expect, open, test } from "nsh/test";

// A Leader the host says cannot be one (`AgentView.canLead` false: no Leader session can be
// opened on its runtime confined to the host's tools, as with Mistral Vibe) over the scripted
// host of fixtures/leader-unsupported.tsx. Where a Leader is chosen such an agent or runtime is
// left out, saying why; one already chosen is said not to work, where it was chosen and in the
// chat it would answer, and another is chosen from there. Nothing is switched for the person,
// and a Worker's choice is as it was. A free chat is not offered as the Leader's chat while its
// own agent cannot be a Leader.

const fixture = "./fixtures/leader-unsupported.tsx";
type App = Awaited<ReturnType<typeof open>>;

async function page(address: string, width = 1440, height = 900) {
  const app = await open(fixture, {
    width,
    height,
    locale: "en-US",
    urlScheme: `eta://fixture/${address}`,
  });
  return app;
}
/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));
const REASON = "Cannot be a Leader: its tools cannot be limited";
/** The reason as a list's row says it, under its name. */
const SAID = "Cannot be a Leader";
/**
 * Where a row named `name` is followed at once by a line that starts as `next` (a row says
 * what it is under its name): the last such row, or -1.
 */
const rowSaying = (app: App, name: string, next: string) =>
  app
    .texts()
    .findLastIndex(
      (text, at, texts) =>
        text === name && (texts[at + 1] ?? "").startsWith(next),
    );

test("the Leader's picker leaves out an agent that cannot be a Leader, saying why, and a Worker's keeps it", async () => {
  const app = await page("picker");
  // The home's Leader is Vibe Worker, which cannot be one: the picker says so of its row.
  await app.press("id:runtime-picker >> nth=0");
  await app.waitFor("role:radio[Ada]");
  expect(rowSaying(app, "Vibe Worker", REASON)).toBeGreaterThan(-1);
  expect(rowSaying(app, "Pi", REASON)).toBeGreaterThan(-1);
  // It cannot be chosen.
  expect(app.enabled("role:radio[Vibe Worker]")).toBe(false);
  expect(app.enabled("role:radio[Pi]")).toBe(false);
  expect(app.texts().includes("picked:")).toBe(true);
  // Those that can be a Leader are chosen as before.
  expect(app.enabled("role:radio[Ada]")).toBe(true);
  expect(app.enabled("role:radio[Ivy]")).toBe(true);
  await app.press("role:radio[Ivy]");
  await app.waitFor("text:picked:ivy");
  await app.waitUntil(() => !app.shows("role:radio[Ada]"));

  // A Worker's picker is as it was: the same agent is offered, with nothing against it.
  await app.press("id:runtime-picker >> nth=1");
  await app.waitFor("role:radio[Vibe Worker]");
  expect(app.texts().join("\n")).not.toContain(REASON);
  expect(app.enabled("role:radio[Vibe Worker]")).toBe(true);
  expect(app.enabled("role:radio[Pi]")).toBe(true);
  await app.press("role:radio[Vibe Worker]");
  await app.waitFor("text:picked:vibe");
  await app.dispose();
});

test("a Leader's runtime form does not apply a runtime that cannot be a Leader, and says why", async () => {
  const app = await page("form");
  // Opened on Mistral Vibe: why it cannot be a Leader is said under the field, in full, and
  // the form cannot be applied as it is.
  await app.waitFor("role:button[Apply]");
  expect(app.texts().join("\n")).toContain(REASON);
  expect(app.enabled("role:button[Apply]")).toBe(false);
  await app.press("label:Runtime");
  // Offered after the ones that can be a Leader, each saying why it cannot in a few words
  // (its name stays readable beside them). The form's own field names Mistral Vibe too: the
  // row that says why is the item's.
  const vibe = rowSaying(app, "Mistral Vibe", SAID);
  expect(vibe).toBeGreaterThan(-1);
  expect(rowSaying(app, "Pi", SAID)).toBeGreaterThan(-1);
  const texts = app.texts();
  const claude = texts.lastIndexOf("Claude Code");
  expect(claude).toBeGreaterThan(-1);
  expect(vibe).toBeGreaterThan(claude);
  expect(texts.lastIndexOf("Codex")).toBeGreaterThan(claude);
  // Mistral Vibe is the configuration's own: its item stays readable, as an agent's own
  // runtime does. Nothing can be made of it until another is chosen.
  expect(app.enabled("label:Mistral Vibe")).toBe(true);
  expect(app.enabled("label:Claude Code")).toBe(true);
  expect(app.enabled("label:Codex")).toBe(true);
  expect(app.enabled("label:Pi")).toBe(false);
  expect(
    calls(app).some((call) => call.startsWith("call:agents.resolveRuntime")),
  ).toBe(false);

  // Claude Code chosen: it is applied, and no configuration is asked of Mistral Vibe.
  await app.press("label:Claude Code");
  await app.waitUntil(() => app.enabled("role:button[Apply]"));
  await app.press("role:button[Apply]");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith(
        'call:agents.resolveRuntime {"machineId":"m-home","runtime":"claude"',
      ),
    ),
  );
  expect(
    calls(app).filter((call) => call.startsWith("call:agents.resolveRuntime")),
  ).toEqual([
    'call:agents.resolveRuntime {"machineId":"m-home","runtime":"claude","model":null,"thinkingLevel":null}',
  ]);
  await app.dispose();
});

test("a project whose Leader cannot be one says so above its chat and in its settings, and another is chosen there", async () => {
  const app = await page("project");
  await app.waitFor("id:project-notice-leader-runtime");
  const words = app.texts().join("\n");
  expect(words).toContain("Vibe Worker cannot be a Leader");
  expect(words).toContain("Mistral Vibe cannot be limited to them");
  // Said in the project's settings too.
  expect(words).toContain("Vibe Worker cannot be a Leader. Choose another");
  // Nothing is switched on the person's behalf: the Leader is still Vibe Worker until chosen.
  expect(calls(app).some((call) => call.startsWith("call:projects."))).toBe(
    false,
  );
  // The list offers those that can be a Leader; the one chosen cannot be picked again.
  await app.press("role:combobox[Choose Leader]");
  await app.waitFor("role:option[Ada]");
  expect(app.shows("role:option[Vibe Worker]")).toBe(true);
  expect(app.enabled("role:option[Vibe Worker]")).toBe(false);
  await app.press("role:option[Ada]");
  await app.waitUntil(() =>
    calls(app).includes(
      'call:projects.setLeader {"projectId":"solo","agentId":"ada"}',
    ),
  );
  await app.waitUntil(() => !app.shows("id:project-notice-leader-runtime"));
  await app.waitFor("text:Ada is the Leader now");
  await app.waitUntil(() =>
    app.texts().every((text) => !text.includes("cannot be a Leader")),
  );
  await app.dispose();
});

test("the home's Leader that cannot be one is said above its chat, and is changed from there", async () => {
  const app = await page("home");
  await app.waitFor("id:home-notice-leader-runtime");
  expect(app.texts().join("\n")).toContain("Vibe Worker cannot be a Leader");
  // Said in the Leader's settings too, where it was chosen.
  expect(app.texts().join("\n")).toContain(
    "Vibe Worker cannot be a Leader. Choose another",
  );
  expect(
    calls(app).some((call) => call.startsWith("call:conversations.")),
  ).toBe(false);
  await app.press("id:runtime-picker >> nth=0");
  await app.waitFor("role:radio[Ada]");
  expect(app.enabled("role:radio[Vibe Worker]")).toBe(false);
  await app.press("role:radio[Ada]");
  await app.waitUntil(() =>
    calls(app).includes(
      'call:conversations.switchGlobalLeader {"conversationId":"home","previousAgentId":"vibe","agentId":"ada"}',
    ),
  );
  // Said no more, above the chat and in the settings.
  await app.waitUntil(() => !app.shows("id:home-notice-leader-runtime"));
  await app.waitUntil(() =>
    app.texts().every((text) => !text.includes("cannot be a Leader")),
  );
  await app.dispose();
});

test("a free chat is not offered as the Leader's chat while its agent cannot be a Leader, and is while it can", async () => {
  const app = await page("door");
  const button = "label:Use this chat for Leader";
  await app.waitFor(`${button} >> nth=1`);
  // The chat with Vibe Worker: said under the button, which cannot be pressed.
  expect(app.enabled(`${button} >> nth=0`)).toBe(false);
  expect(app.texts().join("\n")).toContain(
    "Vibe Worker cannot be a Leader: its tools cannot be limited",
  );
  // Nothing is asked of the host for it.
  expect(
    calls(app).some((call) => call.startsWith("call:conversations.")),
  ).toBe(false);
  // The chat with Ada is offered as it was, and the host is asked of it alone.
  expect(app.enabled(`${button} >> nth=1`)).toBe(true);
  await app.press(`${button} >> nth=1`);
  await app.waitUntil(() =>
    calls(app).includes(
      'call:conversations.setGlobalLeader {"conversationId":"free-ada"}',
    ),
  );
  expect(
    calls(app).filter((call) =>
      call.startsWith("call:conversations.setGlobalLeader"),
    ),
  ).toHaveLength(1);
  await app.dispose();
});

test("where the machine's agents cannot be Leaders, choosing one says so and offers the creator", async () => {
  const app = await page("project-all");
  await app.waitFor("id:project-notice-leader-runtime");
  expect(app.texts().join("\n")).toContain("Pi cannot be a Leader");
  await app.press("role:combobox[Choose Leader]");
  await app.waitFor("text:No agent on This computer can be a Leader yet");
  expect(app.shows("role:button[New agent…]")).toBe(true);
  expect(app.shows("role:option[Vibe Worker]")).toBe(false);
  await app.dispose();
});

test("a new project's Leader is not picked among those that cannot be one", async () => {
  // The device remembers Vibe Worker as the last Leader: the field opens on the first that can
  // be one, and the list says why the others cannot.
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "eta://fixture/field",
    storage: { "yuki.last-leader.v1": "vibe" },
  });
  await app.waitFor("id:leader-field >> text:Ada");
  await app.wait(500);
  expect(app.shows("id:leader-field >> text:Ada")).toBe(true);
  await app.press("label:Leader");
  await app.waitFor("role:option[Ada]");
  // Those that can be a Leader come first, by name; the others follow, each saying why.
  const texts = app.texts();
  expect(texts.indexOf("Ada")).toBeLessThan(texts.indexOf("Ivy"));
  expect(rowSaying(app, "Ivy", SAID)).toBe(-1);
  expect(rowSaying(app, "Pi", SAID)).toBeGreaterThan(texts.indexOf("Ivy"));
  expect(rowSaying(app, "Vibe Worker", SAID)).toBeGreaterThan(
    texts.indexOf("Ivy"),
  );
  expect(app.enabled("role:option[Vibe Worker]")).toBe(false);
  expect(app.enabled("role:option[Pi]")).toBe(false);
  expect(app.enabled("role:option[Ivy]")).toBe(true);
  await app.dispose();
});

test("a new project gets no Leader where the machine's agents cannot be one", async () => {
  const app = await page("field-all");
  await app.waitFor("id:leader-field >> text:No Leader yet");
  await app.wait(500);
  expect(app.shows("id:leader-field >> text:No Leader yet")).toBe(true);
  await app.press("label:Leader");
  await app.waitFor("text:No agent on This computer can be a Leader yet");
  // No creator was given to this field: there is nothing else to do here.
  expect(app.shows("role:button[New agent…]")).toBe(false);
  await app.dispose();
});

for (const [width, height] of [
  [1024, 768],
  [390, 844],
] as const) {
  test(`the project's notice that its Leader cannot be one is read at ${width}`, async () => {
    const app = await page("project", width, height);
    await app.waitFor("id:project-notice-leader-runtime");
    expect(app.texts().join("\n")).toContain("Vibe Worker cannot be a Leader");
    expect(app.shows("role:combobox[Choose Leader]")).toBe(true);
    await app.dispose();
  });
}
