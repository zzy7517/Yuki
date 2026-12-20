import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// The project Leader's runtime, said twice: by the project's row in the sidebar (its mark and its
// model), and by the composer of its main chat (the same mark and model, then the thinking level
// and the machine, which only the composer has). `fixtures/leader-workspace.tsx` with
// "leader-sync": "api" and "bare" are on the SSH host "dev" and follow the home Leader, a Codex
// configuration on that host; "grok-lead" is another configuration there and "Devon" a named
// agent. "web" is on that host too, with a main chat that the Grok configuration answers. Before
// its first message a main chat may keep a choice of who answers it, apart from the Leader
// (ADR-0009); that choice is this chat's, and it is let go of once the Leader is what was chosen,
// so that the chat goes on following the Leader. Where another executor than the Leader answers,
// the composer says so: a mark beside its control, and in the picker who is who.

const fixture = "./fixtures/leader-workspace.tsx";
const side = "id:desktop-sidebar >> ";
const input = "id:eta-editor";
const origin = "http://example.invalid";
const leaderSync =
  "direct-project-switchable-single-leader-first-picker-runtime-mode-leader-sync";
/** What the composer of a main chat says of who answers it. */
const composer = "id:runtime-picker >> ";
const codex = "gpt-6.3-astra · high · dev";
const grok = "grok-4.7 · high · dev";
/** The mark beside the composer's control while another executor than the Leader answers. */
const ownPick = "This chat’s pick";
/** The picker's note on who is who. */
const note = "id:executor-note >> ";
const codexTitle = "Codex · gpt-6.3-astra · high · dev";
const grokTitle = "Grok Build · grok-4.7 · high · dev";
const scope =
  "Choosing here changes who answers this chat. The project’s Leader stays as it is.";
const rowModel = (project: string, model: string) =>
  side + "label:" + project + " >> text:" + model;
const draftKey = (project: string) =>
  "eta.composer.v2." + JSON.stringify([origin, "project:" + project]);
/** A main chat's own choice, as the app keeps it. */
const choice = (agentId: string) =>
  JSON.stringify({
    doc: null,
    uploads: {},
    outgoing: [],
    pendingAgentId: agentId,
  });
type Kept = {
  pendingAgentId?: string;
  doc: unknown;
};
const kept = (app: App, project: string): Kept =>
  JSON.parse(app.storage()[draftKey(project)] ?? "{}") as Kept;

async function workspace(
  options: {
    conversation?: string;
    address?: string;
    storage?: Record<string, string>;
    width?: number;
  } = {},
) {
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: 900,
    locale: "en-US",
    ...(options.storage ? { storage: options.storage } : {}),
    urlScheme: `eta://fixture/leader${options.address ?? leaderSync}/${
      options.conversation
        ? `?conversation=${encodeURIComponent(options.conversation)}`
        : ""
    }`,
  });
  // A phone with a chat open shows no list; the caller waits for the page there.
  if ((options.width ?? 1440) >= 600) await app.waitFor("label:api");
  return app;
}
/** The host was asked for these, in order. */
const calls = (app: App, start: string) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []))
    .filter((call) => call.startsWith(start));
/** The page before a project's first message, opened from the project's row. */
async function pending(app: App, project: string) {
  await app.press(side + "label:" + project);
  await app.waitFor("text:~/workspace/" + project);
}
/** The chat the first message made is open (its page says what is running in the project). */
const opened = (app: App) => app.shows("text:Nothing running");
/** The configuration asked for, picked from a runtime editor opened on a search. */
async function applyRuntime(app: App, model: string) {
  await app.type("label:Search agents and runtimes", "grok");
  await app.press("label:Grok Build");
  await app.waitFor("label:Apply");
  await app.type("label:Model", model);
  await app.press("label:Apply");
}
/** The composer's picker, where a person picks the Grok configuration for this chat alone. */
async function pickGrok(app: App) {
  await app.press("id:runtime-picker");
  await applyRuntime(app, "grok-4.7");
  await app.waitFor(composer + "text:" + grok);
  await app.waitUntil(() => kept(app, "api").pendingAgentId === "grok-lead");
}
/** The project's settings: its Leader's configuration is chosen there, and following restored. */
async function projectSettings(app: App) {
  await app.press("label:Project settings…");
  await app.waitFor("text:Following Leader");
}
/** The project's settings, opened from the menu at the end of its row (a chat has no button for them). */
async function rowSettings(app: App, project: string) {
  const row = app.layout(side + "label:" + project)!;
  for (let nth = 0; ; nth++) {
    const at = app.layout(side + "label:Project actions >> nth=" + nth);
    if (!at) throw new Error("no actions menu beside " + project);
    if (at.y >= row.y && at.y + at.height <= row.y + row.height) {
      await app.press(side + "label:Project actions >> nth=" + nth);
      await app.press("label:Project settings…");
      await app.waitUntil(
        () =>
          app.shows("text:Following Leader") ||
          app.shows("text:Project override"),
      );
      return;
    }
  }
}

test("a main chat before its first message says of the Leader what the project's row says, and the thinking level and the machine besides", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(app.shows("id:project-leader-runtime-api")).toBe(true);
  expect(app.shows(composer + "id:runtime-picker-mark")).toBe(true);
  // The row has the mark and the model only.
  expect(app.shows(side + "label:api >> text:high")).toBe(false);
  expect(app.shows(side + "label:api >> text:dev")).toBe(false);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
  expect(kept(app, "api").pendingAgentId).toBeUndefined();
  // With the Leader answering there is nothing to tell apart: no mark, and no note in the picker.
  expect(app.shows("text:" + ownPick)).toBe(false);
  await app.press("id:runtime-picker");
  await app.waitFor("label:Choose runtime and model");
  expect(app.shows("id:executor-note")).toBe(false);
  await app.keyboard.press("Escape");
});

/** The mark beside the composer's control (`PromptComposerActions`'s row). */
const pickBeside = "id:composer-actions >> text:" + ownPick;
/** As read on the wide layouts: what the control and its model take when nothing squeezes them. */
let whole = 0;
let modelWidth = 0;
const grokSpoken =
  grokTitle + ". This chat’s pick. The project’s Leader is " + codexTitle + ".";
/** What the picker says of who is who. */
async function saysWhoIsWho(app: App) {
  await app.waitFor("id:executor-note");
  expect(app.shows("id:executor-note-chat >> text:" + grokTitle)).toBe(true);
  expect(app.shows("id:executor-note-leader >> text:" + codexTitle)).toBe(true);
  expect(app.shows("text:" + scope)).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("id:executor-note")).toBe(false);
}

test("another executor picked before the first message: the composer marks it as this chat’s pick, and the picker says who is who", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  // The composer shows the pick and says it is the chat's own; the row still says the Leader.
  expect(app.shows(pickBeside)).toBe(true);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(app.shows("label:" + grokSpoken)).toBe(true);
  await app.press("id:runtime-picker");
  await app.waitFor("id:executor-note");
  expect(app.shows(note + "text:This chat")).toBe(true);
  expect(app.shows("id:executor-note-chat >> text:" + grokTitle)).toBe(true);
  expect(app.shows("id:executor-note-leader >> text:" + codexTitle)).toBe(true);
  expect(app.shows("text:" + scope)).toBe(true);
  expect(app.shows("label:Follow Leader")).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("id:executor-note")).toBe(false);
  // The first message goes to the pick, and the project's Leader is not asked of.
  await app.type(input, "With Grok, for this chat");
  await app.press("label:Send");
  await app.waitUntil(() => opened(app));
  const sent = calls(app, "call:conversations.sendProjectMain")[0];
  expect(sent).toContain('"expectedAgentId":"grok-lead"');
  expect(sent).toContain('"expectedLeaderId":"codex-lead"');
  expect(calls(app, "call:projects.")).toEqual([]);
  // The chat made is answered by the pick, and still says so.
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(pickBeside)).toBe(true);
});

test("the screenshot: a main chat another executor answers says so beside the Leader the project's row shows", async () => {
  const app = await workspace({ conversation: "main-web" });
  await app.waitFor(composer + "text:" + grok);
  // The row says of the Leader what the Leader runs; the composer says of the chat what the chat
  // is answered by, and that the two are not one.
  expect(app.shows(rowModel("web", "gpt-6.3-astra"))).toBe(true);
  expect(app.shows("id:project-leader-runtime-web")).toBe(true);
  expect(app.shows(composer + "id:runtime-picker-mark")).toBe(true);
  expect(app.shows(pickBeside)).toBe(true);
  expect(app.shows("label:" + grokSpoken)).toBe(true);
  // Its picker says who is who.
  await app.press("id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  await saysWhoIsWho(app);
  // What is sent goes to the chat's executor. The Leader is not changed, nor is the chat.
  await app.type(input, "Still you, Grok?");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  const sent = calls(app, "call:conversations.send")[0];
  expect(sent).toContain('"conversationId":"main-web"');
  expect(sent).toContain('"expectedAgentId":"grok-lead"');
  expect(calls(app, "call:projects.")).toEqual([]);
  expect(calls(app, "call:conversations.switch")).toEqual([]);
});

test("switching projects: each main chat's composer says its own executor, marked only where that is not the Leader", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows("text:" + ownPick)).toBe(false);
  await pending(app, "bare");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows("text:" + ownPick)).toBe(false);
  await app.press(side + "label:web");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(pickBeside)).toBe(true);
  expect(app.shows(rowModel("web", "gpt-6.3-astra"))).toBe(true);
  await pending(app, "api");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows("text:" + ownPick)).toBe(false);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  // Each goes where its composer says.
  await app.type(input, "To the Leader of api");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  expect(calls(app, "call:conversations.send")[0]).toContain(
    '"expectedAgentId":"codex-lead"',
  );
});

test("the Leader changing hands the existing main chat over: nothing is left to tell apart", async () => {
  const app = await workspace({ conversation: "main-web" });
  await app.waitFor(pickBeside);
  // The home Leader is the chat's executor now: the composer says the same as the row, unmarked.
  await app.press("label:Home Leader to Grok");
  await app.waitFor(rowModel("web", "grok-4.7"));
  await app.waitUntil(() => !app.shows("text:" + ownPick));
  expect(app.shows(composer + "text:" + grok)).toBe(true);
  // And the Codex one again: the chat goes with its Leader.
  await app.press("label:Home Leader to Codex");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows("text:" + ownPick)).toBe(false);
  expect(app.shows(rowModel("web", "gpt-6.3-astra"))).toBe(true);
});

test("a Leader set in the project's settings takes the main chat along, to a configuration or to a named agent", async () => {
  const app = await workspace({ conversation: "main-web" });
  await app.waitFor(pickBeside);
  // Set to the chat's own executor.
  await rowSettings(app, "web");
  await app.press("id:runtime-picker");
  await applyRuntime(app, "grok-4.7");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"web","previousAgentId":"codex-lead","agentId":"grok-lead"}',
      ).length === 1,
  );
  await app.press(side + "label:web");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows("text:" + ownPick)).toBe(false);
  expect(app.shows(rowModel("web", "grok-4.7"))).toBe(true);
  // Then to a named agent, who is the Leader and answers the chat: no picker, and no mark.
  await rowSettings(app, "web");
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"web","previousAgentId":"grok-lead","agentId":"devon"}',
      ).length === 1,
  );
  await app.press(side + "label:web");
  await app.waitFor("id:composer-agent-name >> text:Devon");
  expect(app.shows("text:" + ownPick)).toBe(false);
  expect(app.shows("id:runtime-picker")).toBe(false);
});

test("a pick that is not the Leader stands when the Leader changes to someone else, and the first message still goes to it", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  // The project's Leader becomes a third agent in the project's settings.
  await projectSettings(app);
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"api","previousAgentId":"codex-lead","agentId":"devon"}',
      ).length === 1,
  );
  await pending(app, "api");
  await app.waitFor(pickBeside);
  expect(app.shows(composer + "text:" + grok)).toBe(true);
  expect(kept(app, "api").pendingAgentId).toBe("grok-lead");
  // The picker names the new Leader.
  await app.press("id:runtime-picker");
  await app.waitFor("id:executor-note");
  expect(app.shows("id:executor-note-chat >> text:" + grokTitle)).toBe(true);
  expect(
    app.shows("id:executor-note-leader >> text:Devon · Codex · model · dev"),
  ).toBe(true);
  await app.keyboard.press("Escape");
  await app.type(input, "Grok anyway");
  await app.press("label:Send");
  await app.waitUntil(() => opened(app));
  const sent = calls(app, "call:conversations.sendProjectMain")[0];
  expect(sent).toContain('"expectedAgentId":"grok-lead"');
  expect(sent).toContain('"expectedLeaderId":"devon"');
});

test("a named executor picked for the chat is marked the same way, before and after the first message", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.waitFor(composer + "text:Devon · model · dev");
  expect(app.shows(pickBeside)).toBe(true);
  expect(
    app.shows(
      "label:Devon · Codex · model · dev. This chat’s pick. The project’s Leader is " +
        codexTitle +
        ".",
    ),
  ).toBe(true);
  await app.press("id:runtime-picker");
  await app.waitFor("id:executor-note");
  expect(
    app.shows("id:executor-note-chat >> text:Devon · Codex · model · dev"),
  ).toBe(true);
  expect(app.shows("id:executor-note-leader >> text:" + codexTitle)).toBe(true);
  await app.keyboard.press("Escape");
  await app.type(input, "Devon, for this chat");
  await app.press("label:Send");
  await app.waitUntil(() => opened(app));
  expect(calls(app, "call:conversations.sendProjectMain")[0]).toContain(
    '"expectedAgentId":"devon"',
  );
  // The chat made is answered by Devon, and says it is Devon who answers, not the Leader.
  await app.waitFor("id:composer-agent-name >> text:Devon");
  expect(app.shows("id:composer-agent-name >> text:" + ownPick)).toBe(true);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
});

test("the mark sits beside the control where the composer is wide enough for both, and on a line of its own above it where it is not", async () => {
  // Wide: a desktop and a wide tablet.
  for (const width of [1000, 1440]) {
    const app = await workspace({ width, conversation: "main-web" });
    await app.waitFor(pickBeside);
    const control = app.layout("id:runtime-picker")!;
    const model = app.layout(composer + "text:" + grok)!;
    const mark = app.layout("text:" + ownPick)!;
    expect([model.clipped, mark.clipped]).toEqual([false, false]);
    expect(mark.x).toBeGreaterThanOrEqual(control.x + control.width);
    // The control keeps its whole width: as wide as its content.
    whole = control.width;
    modelWidth = model.width;
  }
  // Narrow: a tablet with the lists beside it, and a phone.
  for (const width of [700, 390]) {
    const app = await workspace({ width, conversation: "main-web" });
    await app.waitFor("text:" + ownPick);
    expect(app.shows(pickBeside)).toBe(false);
    const control = app.layout("id:runtime-picker")!;
    const model = app.layout(composer + "text:" + grok)!;
    const mark = app.layout("text:" + ownPick)!;
    expect([model.clipped, mark.clipped]).toEqual([false, false]);
    // Above the control's row.
    expect(mark.y + mark.height).toBeLessThanOrEqual(control.y);
    expect([control.width, model.width]).toEqual([whole, modelWidth]);
  }
});

test("on a phone the sheet says who is who, read whole", async () => {
  const app = await workspace({
    width: 390,
    conversation: "main-web",
  });
  await app.waitFor("text:" + ownPick);
  await app.press("id:runtime-picker");
  await app.waitFor("id:executor-note");
  expect(app.shows("id:executor-note-chat >> text:" + grokTitle)).toBe(true);
  expect(
    app.layout("id:executor-note-chat >> text:" + grokTitle)!.clipped,
  ).toBe(false);
  expect(
    app.layout("id:executor-note-leader >> text:" + codexTitle)!.clipped,
  ).toBe(false);
  expect(app.shows("text:" + scope)).toBe(true);
});

test("on a phone a named executor answering an existing main chat is marked once, beside its name", async () => {
  const app = await workspace({
    width: 390,
    conversation: "project:api",
  });
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.type(input, "Devon, for this chat");
  await app.press("label:Send");
  await app.waitUntil(
    () => calls(app, "call:conversations.sendProjectMain").length === 1,
  );
  await app.waitFor("id:composer-agent-name >> text:" + ownPick);
  // Beside the name, in the control's own row: not once more on a line above it.
  const mark = app.layout("id:composer-agent-name >> text:" + ownPick)!;
  const actions = app.layout("id:composer-actions")!;
  expect([mark.clipped, mark.y >= actions.y]).toEqual([false, true]);
  expect(app.texts().filter((text) => text === ownPick)).toHaveLength(1);
});

test("a choice that the Leader then is is let go: the chat goes on following the Leader", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  // The choice is this chat's: the project's Leader is as it was.
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(calls(app, "call:projects.")).toEqual([]);
  // The home Leader is the Grok configuration: every project following it has it.
  await app.press("label:Home Leader to Grok");
  await app.waitFor(rowModel("api", "grok-4.7"));
  expect(app.shows(composer + "text:" + grok)).toBe(true);
  // The home Leader is the Codex one again.
  await app.press("label:Home Leader to Codex");
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
  expect(app.shows("text:Chat with codex · gpt-6.3-astra · high")).toBe(true);
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  // The first message goes to the Leader, as a chat of the project's goes to nobody else.
  await app.type(input, "Who leads here?");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  const sent = calls(app, "call:conversations.send")[0];
  expect(sent).toContain('{"projectId":"api","main":true,');
  // The Leader is named as the one who answers, and that is who the entry's Leader is.
  expect(sent).toContain('"expectedLeaderId":"codex-lead"');
  expect(sent).toContain('"expectedAgentId":"codex-lead"');
  expect(calls(app, "call:conversations.sendProjectMain")).toEqual([]);
});

test("the choice is let go though the page was not open while the Leader was what had been picked", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  // The person is elsewhere while the home Leader is the Grok configuration, then the Codex one.
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
  await app.press("label:Home Leader to Grok");
  await app.waitFor(rowModel("api", "grok-4.7"));
  await app.press("label:Home Leader to Codex");
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  await pending(app, "api");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
});

test("a choice an earlier run kept, which is the Leader when the app opens, is let go: the chat follows the Leader from there", async () => {
  const app = await workspace({
    address: leaderSync + "-home-grok",
    conversation: "project:api",
    storage: { [draftKey("api")]: choice("grok-lead") },
  });
  // As the earlier run left it: the choice and the Leader are one, and nothing says otherwise.
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("api", "grok-4.7"))).toBe(true);
  await app.press("id:runtime-picker");
  await app.waitFor("label:Choose runtime and model");
  expect(app.shows("label:Follow Leader")).toBe(false);
  await app.keyboard.press("Escape");
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  await app.press("label:Home Leader to Codex");
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
});

test("a chat's own choice that is not the Leader stands, across a restart, until the person follows the Leader", async () => {
  const first = await workspace({ conversation: "project:api" });
  await pickGrok(first);
  expect(first.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  const storage = first.storage();
  first.dispose();
  const app = await workspace({
    conversation: "project:api",
    storage,
  });
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows("text:Chat with grok · grok-4.7 · high")).toBe(true);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(kept(app, "api").pendingAgentId).toBe("grok-lead");
  // The way back to the Leader is where it was.
  await app.press("id:runtime-picker");
  await app.press("label:Follow Leader");
  await app.waitFor(composer + "text:" + codex);
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  expect(calls(app, "call:projects.")).toEqual([]);
});

test("each project's choice stays with it when the person switches projects", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  await pending(app, "bare");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
  expect(app.shows("text:Chat with codex · gpt-6.3-astra · high")).toBe(true);
  await app.type(input, "for bare");
  await pending(app, "api");
  await app.waitFor(composer + "text:" + grok);
  expect(app.value(input)).toBe("");
  await pending(app, "bare");
  await app.waitFor(composer + "text:" + codex);
  await app.waitUntil(() => app.value(input) === "for bare");
  expect(kept(app, "bare").pendingAgentId).toBeUndefined();
  expect(kept(app, "api").pendingAgentId).toBe("grok-lead");
});

test("a choice that is not the Leader is left alone by the host telling of its projects again", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  // The page is elsewhere: what was kept is only in storage.
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
  await app.press("label:Projects listed again");
  await app.press("label:Projects listed again");
  await pending(app, "api");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(kept(app, "api").pendingAgentId).toBe("grok-lead");
});

test("a project set on its own to the chosen agent, then left to follow the Leader again, has its chat follow too", async () => {
  const app = await workspace({
    conversation: "project:api",
    storage: { [draftKey("api")]: choice("grok-lead") },
  });
  await app.waitFor(composer + "text:" + grok);
  // In the project's settings it is set to the Grok configuration of its own.
  await projectSettings(app);
  await app.press("id:runtime-picker");
  await applyRuntime(app, "grok-4.7");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"api","previousAgentId":"codex-lead","agentId":"grok-lead"}',
      ).length === 1,
  );
  await app.waitFor(rowModel("api", "grok-4.7"));
  expect(app.shows("text:Project override")).toBe(true);
  // Then it follows the Leader again.
  await app.press("id:runtime-picker");
  await app.press("label:Follow Leader");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"api","previousAgentId":"grok-lead","agentId":null}',
      ).length === 1,
  );
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  await pending(app, "api");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
});

test("a named Leader that is the chosen agent counts the same", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  // The named agent is picked for this chat alone.
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.waitFor(composer + "text:Devon · model · dev");
  await app.waitUntil(() => kept(app, "api").pendingAgentId === "devon");
  // The project's Leader is that agent.
  await projectSettings(app);
  await app.press("id:runtime-picker");
  await app.press("label:Devon");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"api","previousAgentId":"codex-lead","agentId":"devon"}',
      ).length === 1,
  );
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  // Then the project follows the Leader again.
  await app.press("id:runtime-picker");
  await app.press("label:Follow Leader");
  await app.waitUntil(
    () =>
      calls(
        app,
        'call:projects.setRuntime {"projectId":"api","previousAgentId":"devon","agentId":null}',
      ).length === 1,
  );
  await app.waitFor(rowModel("api", "gpt-6.3-astra"));
  await pending(app, "api");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:Devon")).toBe(false);
});

test("a main chat answered by another agent than its project's Leader keeps saying so, until the Leader is picked for it again", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await pickGrok(app);
  await app.type(input, "Start with Grok");
  await app.press("label:Send");
  await app.waitUntil(() => opened(app));
  // The chat was made with the one picked for it; the project's Leader did not change.
  expect(calls(app, "call:conversations.sendProjectMain")[0]).toContain(
    '"expectedAgentId":"grok-lead"',
  );
  expect(app.shows(composer + "text:" + grok)).toBe(true);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  expect(calls(app, "call:projects.")).toEqual([]);
  // The Leader's configuration is on the project's machine: picked in this chat's composer, it
  // hands the chat back to the Leader. The project's Leader is not touched.
  await app.press("id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.type("label:Model", "gpt-6.3-astra");
  await app.press("label:Apply");
  await app.waitUntil(
    () => calls(app, "call:conversations.switchProjectAgent").length === 1,
  );
  expect(calls(app, "call:conversations.switchProjectAgent")[0]).toContain(
    '"previousAgentId":"grok-lead","agentId":"codex-lead"',
  );
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
  expect(calls(app, "call:projects.")).toEqual([]);
});

test("a temporary model kept for the Leader is the composer's own, and goes with the message", async () => {
  const app = await workspace({
    conversation: "project:api",
    storage: {
      [draftKey("api")]: JSON.stringify({
        doc: null,
        uploads: {},
        outgoing: [],
        pendingModel: {
          agentId: "codex-lead",
          model: "codex:gpt-6.3-astra-pro",
        },
      }),
    },
  });
  await app.waitFor(composer + "text:gpt-6.3-astra-pro · high · dev");
  expect(app.shows(composer + "id:runtime-picker-mark")).toBe(true);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  await app.type(input, "With the other model");
  await app.press("label:Send");
  await app.waitUntil(() => calls(app, "call:conversations.send").length === 1);
  expect(calls(app, "call:conversations.send")[0]).toContain(
    '"modelOverride":"codex:gpt-6.3-astra-pro"',
  );
  expect(calls(app, "call:conversations.send")[0]).toContain(
    '"expectedLeaderId":"codex-lead"',
  );
});

test("the Leader changing reaches the composer at once, before the first message and after it", async () => {
  const app = await workspace({ conversation: "project:api" });
  await app.waitFor(composer + "text:" + codex);
  await app.press("label:Home Leader to Grok");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("api", "grok-4.7"))).toBe(true);
  await app.press("label:Home Leader to Codex");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
  // The chat exists and the Leader still answers it.
  await app.type(input, "Hello");
  await app.press("label:Send");
  await app.waitUntil(() => opened(app));
  await app.waitFor(composer + "text:" + codex);
  await app.press("label:Home Leader to Grok");
  await app.waitFor(composer + "text:" + grok);
  expect(app.shows(rowModel("api", "grok-4.7"))).toBe(true);
  await app.press("label:Home Leader to Codex");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(rowModel("api", "gpt-6.3-astra"))).toBe(true);
});

test("on a phone the page before the first message follows the Leader the same way", async () => {
  const app = await workspace({
    width: 390,
    address: leaderSync + "-home-grok",
    conversation: "project:api",
    storage: { [draftKey("api")]: choice("grok-lead") },
  });
  await app.waitFor(composer + "text:" + grok);
  await app.waitUntil(() => kept(app, "api").pendingAgentId === undefined);
  await app.press("label:Home Leader to Codex");
  await app.waitFor(composer + "text:" + codex);
  expect(app.shows(composer + "text:grok-4.7")).toBe(false);
});
