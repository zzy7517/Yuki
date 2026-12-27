import { expect, open, test } from "nsh/test";

const viewport = { width: 800, height: 600, locale: "en-US" };
const search = "label:Search or run a command";

async function palette() {
  const app = await open("./fixtures/command-palette.tsx", viewport);
  await app.press("Open palette");
  await app.waitFor("id:command-palette");
  return app;
}

test("with nothing typed, the palette lists the commands", async () => {
  const app = await palette();
  expect(app.shows("text:Commands")).toBe(true);
  expect(app.shows("id:palette-row:2")).toBe(true);
  expect(app.shows("id:palette-row:3")).toBe(false);
  expect(app.accessibility("id:palette-rows")?.role).toBe("listbox");
  expect(app.accessibility("id:palette-row:0")?.role).toBe("option");
  expect(app.accessibility("id:palette-row:0")?.selected).toBe(true);
  expect(app.accessibility("id:palette-row:1")?.selected).toBe(false);
});

test("a query narrows the list to the chats and tasks it names", async () => {
  const app = await palette();
  await app.type(search, "garden");
  expect(app.shows("text:Chats")).toBe(true);
  expect(app.shows("text:Tasks")).toBe(true);
  expect(app.shows("text:Garden")).toBe(true);
  expect(app.shows("text:Sort the garden")).toBe(true);
  expect(app.shows("text:#34")).toBe(true);
  expect(app.count("id:palette-row:2")).toBe(0);
  expect(app.accessibility("id:palette-row:1")?.name).toBe(
    "Sort the garden #34",
  );
  await app.press("id:palette-row:1");
  await app.waitFor("text:ran task t2");
});

test("a task is found by its number, and Return runs it", async () => {
  const app = await palette();
  await app.type(search, "#12");
  expect(app.shows("text:Rewrite the readme")).toBe(true);
  expect(app.shows("text:#12")).toBe(true);
  expect(app.count("id:palette-row:1")).toBe(0);
  await app.submit(search);
  await app.waitFor("text:ran task t1");
  await app.waitUntil(() => !app.shows("id:command-palette"));
});

test("it says so when nothing matches", async () => {
  const app = await palette();
  await app.type(search, "zzz");
  expect(app.shows("text:Nothing matches")).toBe(true);
  expect(app.shows("id:palette-row:0")).toBe(false);
});

test("a heading takes no row, so the commands start at their count", async () => {
  const app = await palette();
  await app.type(search, "e");
  expect(app.count("id:palette-row:6")).toBe(1);
  expect(app.shows("id:palette-row:7")).toBe(false);
  for (let step = 0; step < 4; step++) {
    await app.keyboard.press("down");
  }
  expect(app.accessibility("id:palette-row:4")?.selected).toBe(true);
  await app.submit(search);
  await app.waitFor("text:ran search");
});

test("the arrow keys move the chosen row, and the field keeps the words", async () => {
  const app = await palette();
  await app.keyboard.press("down");
  expect(app.accessibility("id:palette-row:1")?.selected).toBe(true);
  expect(app.accessibility("id:palette-row:0")?.selected).toBe(false);
  await app.keyboard.press("end");
  expect(app.accessibility("id:palette-row:2")?.selected).toBe(true);
  await app.keyboard.press("home");
  expect(app.accessibility("id:palette-row:0")?.selected).toBe(true);
  await app.type(search, "Se");
  expect(app.value(search)).toBe("Se");
  expect(app.accessibility("id:palette-row:0")?.selected).toBe(true);
});

test("Return runs the chosen command and closes the palette", async () => {
  const app = await palette();
  await app.keyboard.press("down");
  expect(app.accessibility("id:palette-row:1")?.selected).toBe(true);
  await app.submit(search);
  await app.waitFor("text:ran settings");
  await app.waitUntil(() => !app.shows("id:command-palette"));
});

test("mod+k opens the palette, and Escape closes it", async () => {
  const app = await open("./fixtures/command-palette.tsx", viewport);
  expect(app.shows("id:command-palette")).toBe(false);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-palette"));
});

test("F6 walks the focus areas in order and wraps around", async () => {
  const app = await open("./fixtures/command-palette.tsx", viewport);
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:sidebar");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:timeline");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:composer");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:panel");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:sidebar");
  await app.keyboard.press("shift+f6");
  await app.waitFor("text:focus:panel");
  expect(app.shows("text:focus:stray")).toBe(false);
});

test("F6 skips an area that is not there", async () => {
  const app = await open("./fixtures/command-palette.tsx", viewport);
  await app.press("Hide panel");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:sidebar");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:timeline");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:composer");
  await app.keyboard.press("f6");
  await app.waitFor("text:focus:sidebar");
  expect(app.shows("text:focus:panel")).toBe(false);
  expect(app.shows("text:focus:stray")).toBe(false);
});

test("choosing an IME candidate does not navigate or run a command", async () => {
  const app = await palette();
  await app.compose(search, "garden");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.shows("id:command-palette")).toBe(true);
  expect(app.value(search)).toBe("garden");
  expect(app.accessibility("id:palette-row:0")?.selected).toBe(true);
  await app.keyboard.press("down");
  expect(app.accessibility("id:palette-row:1")?.selected).toBe(true);
});

test("a linked project name finds its chat once", async () => {
  const app = await palette();
  await app.type(search, "beta");
  expect(app.count("text:Kitchen")).toBe(1);
  await app.submit(search);
  await app.waitFor("text:ran group g1");
});

test("a task is found by any project name, alone or combined with title and #number", async () => {
  const app = await palette();
  await app.type(search, "omi");
  expect(app.shows("text:Rewrite the readme")).toBe(true);
  expect(app.shows("text:Sort the garden")).toBe(false);
  await app.clear(search);
  await app.type(search, "orion readme #12");
  expect(app.shows("text:Rewrite the readme")).toBe(true);
  await app.clear(search);
  await app.type(search, "omi #34");
  expect(app.shows("text:Nothing matches")).toBe(true);
  await app.clear(search);
  await app.type(search, "orion");
  await app.submit(search);
  await app.waitFor("text:ran task t1");
});
