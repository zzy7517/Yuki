import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// Settings' list of agents: where the host says what models an agent's runtime can run, the row
// offers them in a menu, with the way into the editor beside it; a change goes to the host at
// once. A runtime that names no models keeps the row it had. Over the scripted host of
// fixtures/agents-list.tsx.

const fixture = "./fixtures/agents-list.tsx";
/** The model menus, in the rows' order: cody's, then hy's. */
const codyMenu = "label:Model >> nth=0";
const hyMenu = "label:Model >> nth=1";

async function page(phone = false, locale = "en-US") {
  const app = await open(fixture, {
    width: phone ? 390 : 1024,
    height: 800,
    locale,
    storage: { phone: phone ? "1" : "0" },
  });
  // The machines have answered what they have to run an agent on: cody's row shows its model.
  await app.waitFor("text:Sonnet");
  return app;
}

test("a runtime that names its models has the menu on its row, with the editor beside it", async () => {
  const app = await page();
  // cody and hy offer their models; kai's Cursor CLI names none.
  expect(app.count("label:Model")).toBe(2);
  expect(app.count("label:Edit agent")).toBe(2);
  expect(app.texts()).toContain("Sonnet");
  expect(app.texts()).toContain("Hy");
  // The menu stands at the row's end, after the name and what runs the agent; the pencil after it.
  const menu = expectPresent(app.layout(codyMenu));
  const row = expectPresent(app.layout("label:cody, Idle"));
  expect(menu.x + menu.width).toBeGreaterThan(row.x + row.width - 80);
  expect(
    expectPresent(app.layout("label:Edit agent >> nth=0")).x,
  ).toBeGreaterThan(menu.x + menu.width);
  // The state is a dot beside the menu: kai's row alone keeps a lane with a word.
  expect(app.count("text:Idle")).toBe(1);
});

test("a choice from the row is kept with the host at once, and opens nothing", async () => {
  const app = await page();
  await app.press(codyMenu);
  await app.press("label:Opus");
  await app.waitFor(
    'text:Sent: agents.update {"agentId":"cody","model":"claude:opus"}',
  );
  expect(app.texts()).toContain("Opened: ");
  // The row itself is the way into the editor.
  await app.press("label:cody, Idle");
  expect(app.texts()).toContain("Opened: cody");
  // So is the pencil.
  await app.press("label:Edit agent >> nth=0");
  expect(app.texts()).toContain("Opened: cody");
});

test("the runtime's default is a choice, kept as no model", async () => {
  const app = await page();
  await app.press(codyMenu);
  await app.press("label:Runtime default");
  await app.waitFor('text:Sent: agents.update {"agentId":"cody","model":null}');
});

test("a level the new model does not take is cleared with the model, and said", async () => {
  const app = await page();
  // hy is on codex:hy with the level high; Plain takes none.
  await app.press(hyMenu);
  await app.press("label:Plain");
  await app.waitFor(
    'text:Sent: agents.update {"agentId":"hy","model":"codex:plain","thinkingLevel":null}',
  );
  expect(app.texts()).toContain(
    "The new model does not take high; set back to the model's default.",
  );
});

test("a runtime that names no models keeps its row, and the editor is the way in", async () => {
  const app = await page();
  // kai's row is as it was: the name, its state as a word, and a menu with the way in.
  expect(app.texts()).toContain("Cursor CLI");
  expect(app.count("text:Idle")).toBe(1);
  expect(app.count("label:kai")).toBe(2);
  await app.press("label:kai >> nth=0");
  expect(app.texts()).toContain("Opened: kai");
  await app.press("label:kai >> nth=1");
  await app.press("label:Edit");
  expect(app.texts()).toContain("Opened: kai");
});

test("on a phone the menu stands across the row under the name, and the row is the way in", async () => {
  const app = await page(true);
  const row = expectPresent(app.layout("label:hy, Idle"));
  const menu = expectPresent(app.layout(hyMenu));
  expect(menu.y).toBeGreaterThan(row.y + 20);
  expect(menu.x).toBe(row.x + 16);
  expect(menu.width).toBeGreaterThan(300);
  // No pencil on a phone: the row, with its caret, is the way in.
  expect(app.count("label:Edit agent")).toBe(0);
  await app.press("label:hy, Idle");
  expect(app.texts()).toContain("Opened: hy");
});

test("the row says the same in Chinese", async () => {
  const app = await page(false, "zh-CN");
  expect(app.count("label:编辑智能体")).toBe(2);
  await app.press("label:模型 >> nth=0");
  expect(app.count("label:默认模型")).toBe(1);
});
