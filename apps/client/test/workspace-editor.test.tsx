import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// A file in the workspace panel's editor, nsh's `Editor` (docs/workspace/README.md): read-only
// as a preview and as the disk's copy in a comparison, writable from the Files tab and once the
// reader presses Edit under a preview; with its line numbers, on the line a reference named,
// where the reader last was; its drafts, its undo history and its place kept apart from every
// other file's; and the keys that are not the editor's (saving, a card's Enter) behaving as they
// did with the text field it replaces. What a host lets be read or written is the host's own
// (`apps/host/test/workspace-edit.test.ts`).

type App = Awaited<ReturnType<typeof open>>;

const fixture = "./fixtures/workspace-editor.tsx";
/** The panel's editor, and what a screen reader calls it where it can be written in. */
const file = "id:workspace-file";
const contents = "label:File contents";
const panel = "id:workspace-panel";
const notes = "# Notes\n\n- first\n- second";
/** As many lines as the host previews a file at (`apps/host/src/tasks/workspace-files.ts`). */
const hugeLines = 8000;

/** A line of `src/app.ts`, as the fixture's host has it; the file is 240 of them. */
const appLine = (at: number) =>
  `export const value${at} = ${at} * 2; // line ${at}`;
const appLines = 240;
const appText = () =>
  `${Array.from({ length: appLines }, (_, at) => appLine(at)).join("\n")}\n`;

const openAt = (width = 1000, height = 800, pane = 0) =>
  open(fixture, {
    width,
    height,
    locale: "en-US",
    platform: "web",
    ...(pane ? { storage: { pane: String(pane) } } : {}),
  });

/** What was asked of the host, as the fixture's one line says it (nothing asked: `Sent:`). */
const sent = (app: App) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

/** Opens a file from the Files tab: in the editor, where the host lets it be written. */
async function openFile(app: App, path: string) {
  await app.press("label:Files");
  await app.waitFor(`label:${path}`);
  await app.press(`label:${path}`);
  await app.waitFor(file);
}

/** The last tab stop on the panel, including when the file is read-only. */
async function focusEditor(app: App) {
  await app.keyboard.press("shift+tab");
  await app.wait(40);
}

/** Whether a line of the open file is drawn in the editor's viewport. */
function inView(app: App, line: string) {
  const row = app.layout(`text:${line}`);
  if (!row) {
    return false;
  }
  const box = expectPresent(app.layout(file));
  return row.y >= box.y - 1 && row.y + row.height <= box.y + box.height + 1;
}

/** A line's top edge, from the top of the editor's viewport. */
function fromTop(app: App, line: string) {
  return (
    expectPresent(app.layout(`text:${line}`)).y -
    expectPresent(app.layout(file)).y
  );
}

test("a file the host will not write shows with its line numbers, and nothing changes it", async () => {
  const app = await openAt();
  await openFile(app, "src/locked.txt");
  // Its words, each with its number, and why it cannot be written; no editor is offered.
  expect(app.value(file)).toBe("sealed line one\nsealed line two");
  expect(app.texts()).toContain("1");
  expect(app.texts()).toContain("2");
  expect(app.texts()).not.toContain("3");
  expect(app.texts()).toContain(
    "Read only. Check permissions, encoding, line endings and host version.",
  );
  expect(app.shows(contents)).toBe(false);
  expect(app.shows(`${panel} >> label:Edit`)).toBe(false);
  expect(app.shows(`${panel} >> label:Save`)).toBe(false);
  // Typing, keys, pasting and undo leave the file as it is on disk.
  await focusEditor(app);
  for (const key of "typed") {
    await app.keyboard.press(key);
  }
  await app.keyboard.press("enter");
  await app.keyboard.press("backspace");
  await expect(app.paste(file, { text: "pasted" })).rejects.toThrow(
    "not editable",
  );
  await app.keyboard.press("mod+z");
  expect(app.value(file)).toBe("sealed line one\nsealed line two");
  expect(app.texts()).not.toContain("Unsaved");
  expect(sent(app)).toBe("Sent: file src/locked.txt");
  // What is selected can still be copied out of it.
  await app.keyboard.press("ctrl+home");
  await app.keyboard.press("shift+down");
  await app.keyboard.press("mod+c");
  expect(app.clipboard()).toContain("sealed line one");
});

test("a file a chat cited is a preview until the reader presses Edit, and then the same editor writes", async () => {
  const app = await openAt();
  await app.press("label:Cite app.ts:1");
  await app.waitFor(file);
  expect(app.value(file)).toBe(appText());
  // Writable on disk, but a preview: nothing typed goes in, and nothing is unsaved.
  await focusEditor(app);
  for (const key of "notyet") {
    await app.keyboard.press(key);
  }
  await app.keyboard.press("enter");
  expect(app.value(file)).toBe(appText());
  expect(app.texts()).not.toContain("Unsaved");
  expect(sent(app)).toBe("Sent: file src/app.ts");
  // Edit: the same editor, with the same words, now writing.
  await app.press(`${panel} >> label:Edit`);
  await app.waitFor(contents);
  expect(app.value(contents)).toBe(appText());
  await app.type(contents, "now ");
  expect(app.value(contents)).toBe(`now ${appText()}`);
  await app.waitFor("text:Unsaved");
});

test("editing marks the file unsaved; Save and Mod+S send the whole text, and the caret stays", async () => {
  const app = await openAt();
  await openFile(app, "src/notes.md");
  await app.waitFor(contents);
  // Nothing goes to the host until it is asked for.
  expect(sent(app)).toBe("Sent: file src/notes.md");
  expect(app.enabled(`${panel} >> label:Save`)).toBe(false);
  // The caret is at the top of the file: that is where the first words go.
  await app.type(contents, "draft ");
  await app.waitFor("text:Unsaved");
  expect(app.value(contents)).toBe(`draft ${notes}`);
  await app.press(`${panel} >> label:Save`);
  await app.waitUntil(() => sent(app).includes("saved src/notes.md"));
  // The whole text as it was typed, with no line break at its end: the file had none.
  expect(sent(app)).toContain(
    `saved src/notes.md ${JSON.stringify(`draft ${notes}`)}`,
  );
  await app.waitUntil(() => !app.shows("text:Unsaved"));
  expect(app.value(contents)).toBe(`draft ${notes}`);
  // Saving did not move the caret: the next words go where the last ones did.
  await app.type(contents, "more");
  await app.waitUntil(() => app.value(contents) === `draft more${notes}`);
  // The keyboard saves too, with the editor's own keys about (undo, select all). The Save
  // button names that key, as the web on a PC writes it.
  expect(app.shows("text:Ctrl+S")).toBe(true);
  await app.keyboard.press("mod+s");
  await app.waitUntil(() =>
    sent(app).includes(
      `saved src/notes.md ${JSON.stringify(`draft more${notes}`)}`,
    ),
  );
  // Undo takes back an edit that was saved as one that was not: the file is unsaved again.
  await app.paste(contents, { text: " and more" });
  await app.keyboard.press("mod+s");
  await app.waitUntil(() => sent(app).includes('"draft more and more'));
  await app.keyboard.press("mod+z");
  await app.waitFor("text:Unsaved");
  expect(app.value(contents)).toBe(`draft more${notes}`);
});

test("a cited line opens in view, and another citation of the open file moves there", async () => {
  const app = await openAt();
  await app.press("label:Cite app.ts:200");
  await app.waitFor(file);
  // The cited line is on screen, and the first lines of the file are not.
  await app.waitUntil(() => inView(app, appLine(199)));
  expect(app.layout(`text:${appLine(0)}`)).toBeNull();
  expect(app.shows(contents)).toBe(false);
  // Another reference to the open file, to its first line: the view moves there.
  await app.press("label:Cite app.ts:1");
  await app.waitUntil(() => inView(app, appLine(0)));
  expect(app.layout(`text:${appLine(199)}`)).toBeNull();
});

test("pressing Edit keeps the reader where the preview had them", async () => {
  const app = await openAt();
  await app.press("label:Cite app.ts:200");
  await app.waitFor(file);
  await app.waitUntil(() => inView(app, appLine(199)));
  const cited = fromTop(app, appLine(199));
  const first = fromTop(app, appLine(190));
  await app.press(`${panel} >> label:Edit`);
  await app.waitFor(contents);
  // The same lines are in the editor, as far from its top edge as before, and the caret is on
  // the cited line.
  await app.wait(100);
  expect(fromTop(app, appLine(199))).toBe(cited);
  expect(fromTop(app, appLine(190))).toBe(first);
  await app.type(contents, "X");
  expect(app.value(contents)).toContain(`X${appLine(199)}`);
});

test("each file keeps its own draft, and undo does not reach into another file's", async () => {
  const app = await openAt();
  await openFile(app, "src/notes.md");
  await app.waitFor(contents);
  await app.type(contents, "notes draft ");
  await app.waitFor("text:Unsaved");
  await app.press("id:workspace-back");
  await openFile(app, "src/app.ts");
  await app.waitFor(contents);
  // The other file opens on its own words, clean.
  expect(app.value(contents)).toBe(appText());
  expect(app.texts()).not.toContain("Unsaved");
  await app.paste(contents, { text: "app draft " });
  await app.waitFor("text:Unsaved");
  // One undo takes back what was put in here: the file is as it was on disk. More undos change
  // nothing: this editor's history is this file's own, and held nothing from the other file.
  await app.keyboard.press("mod+z");
  await app.keyboard.press("mod+z");
  await app.keyboard.press("mod+z");
  await app.waitUntil(() => app.value(contents) === appText());
  expect(app.texts()).not.toContain("Unsaved");
  // The first file's draft is where it was left.
  await app.press("id:workspace-back");
  await app.press("label:Unsaved · src/notes.md");
  await app.waitFor(contents);
  expect(app.value(contents)).toBe(`notes draft ${notes}`);
});

test("a refused save keeps the draft beside the disk's version, and reloading gives the draft up for good", async () => {
  const app = await openAt();
  await openFile(app, "src/notes.md");
  await app.waitFor(contents);
  await app.type(contents, "mine");
  await app.waitFor("text:Unsaved");
  // The file changes on disk under the draft; the host will not write over it.
  await app.press("label:Change notes.md on disk");
  await app.press(`${panel} >> label:Save`);
  await app.waitFor("text:Draft kept. The file changed on disk.");
  expect(sent(app)).toContain("refused src/notes.md");
  expect(app.value(contents)).toBe(`mine${notes}`);
  expect(app.texts()).toContain("Unsaved");
  await app.press("label:Compare with disk");
  await app.waitFor("text:- changed by the agent");
  // The draft is still the editor's, above the disk's copy.
  expect(app.value(contents)).toBe(`mine${notes}`);
  expect(app.texts()).toContain("On disk");
  // Reload: the reader gives the draft up, saying so.
  await app.press(`${panel} >> label:Reload`);
  await app.waitFor("text:Discard your draft and reload from disk?");
  await app.press("label:Reload >> nth=1");
  const disk = "# Notes\n\n- changed by the agent";
  await app.waitUntil(() => app.value(contents) === disk);
  expect(app.texts()).not.toContain("Unsaved");
  // And it is given up: undo has nothing left to bring back.
  await app.keyboard.press("mod+z");
  await app.keyboard.press("mod+z");
  await app.wait(100);
  expect(app.value(contents)).toBe(disk);
  // The next save writes over what is on disk now, from its version.
  await focusEditor(app);
  await app.keyboard.press("ctrl+home");
  await app.type(contents, "again");
  await app.keyboard.press("mod+s");
  await app.waitUntil(() =>
    sent(app).includes(`saved src/notes.md ${JSON.stringify(`again${disk}`)}`),
  );
});

test("a reader comes back to the line they left, and again", async () => {
  const app = await openAt();
  await openFile(app, "src/app.ts");
  await focusEditor(app);
  await app.keyboard.press("ctrl+end");
  const last = appLine(appLines - 1);
  await app.waitUntil(() => inView(app, last));
  expect(app.layout(`text:${appLine(0)}`)).toBeNull();
  for (let visit = 0; visit < 2; visit++) {
    await app.press("id:workspace-back");
    await app.press("label:src/app.ts");
    await app.waitFor(file);
    // The lines they left are under their eyes again, not the top of the file; and where they
    // were does not drift away each time they return.
    await app.waitUntil(() => app.layout(`text:${last}`) !== null);
    expect(inView(app, last)).toBe(true);
    expect(app.layout(`text:${appLine(0)}`)).toBeNull();
    expect(inView(app, appLine(appLines - 12))).toBe(true);
  }
});

test("a file ends at the bottom of the editor: its last line is the last row, with no room under it", async () => {
  const app = await openAt();
  await openFile(app, "src/app.ts");
  await focusEditor(app);
  await app.keyboard.press("ctrl+end");
  const last = appLine(appLines - 1);
  await app.waitUntil(() => inView(app, last));
  const box = expectPresent(app.layout(file));
  const row = expectPresent(app.layout(`text:${last}`));
  // One row under the file's last line of words: its empty last line, after its final line
  // break. The editor's own way leaves a blank row more, and lets the reader scroll on into
  // a whole screen of nothing, a short file clean out of the panel.
  expect(box.height - (row.y - box.y + row.height)).toBe(row.height);
});

test("a file longer than the host sends is read-only, and says it is cut", async () => {
  const app = await openAt();
  await openFile(app, "src/huge.txt");
  expect(app.value(file)?.split("\n").length).toBe(hugeLines);
  // Above, where the file cannot be written from, and under its last lines, as it was with
  // the list: the host sends no editable copy of a file it had to cut.
  expect(
    app
      .texts()
      .filter((text) => text === "Only the start of the file is shown"),
  ).toHaveLength(2);
  expect(app.shows(contents)).toBe(false);
  expect(app.shows(`${panel} >> label:Save`)).toBe(false);
  // Only the lines in view are drawn: the last of 8000 is not, until the reader gets to it.
  const last = `huge line ${hugeLines - 1}`;
  expect(app.layout(`text:${last}`)).toBeNull();
  await focusEditor(app);
  await app.keyboard.press("ctrl+end");
  await app.waitUntil(() => app.layout(`text:${last}`) !== null);
  expect(inView(app, last)).toBe(true);
  expect(app.layout("text:huge line 0")).toBeNull();
});

test("an empty file says so, and takes its first words", async () => {
  const app = await openAt();
  await openFile(app, "src/empty.txt");
  await app.waitFor(contents);
  await app.waitFor("text:Empty file");
  expect(app.value(contents)).toBe("");
  await app.type(contents, "hello");
  expect(app.value(contents)).toBe("hello");
  expect(app.shows("text:Empty file")).toBe(false);
});

test("an input method composing in the editor changes nothing until it commits", async () => {
  const app = await openAt();
  await openFile(app, "src/notes.md");
  await app.waitFor(contents);
  await app.compose(contents, "zhongwen");
  expect(app.value(contents)).toBe(notes);
  expect(app.texts()).not.toContain("Unsaved");
  await app.compose(contents, "");
  expect(app.value(contents)).toBe(notes);
});

test("with the editor's focus, Enter is a newline in the file and not a card's answer", async () => {
  const app = await openAt();
  await openFile(app, "src/notes.md");
  await app.waitFor(contents);
  await focusEditor(app);
  await app.keyboard.press("enter");
  // A newline in the file, and the Enter a card would have taken is not taken.
  await app.waitUntil(() => app.value(contents) === `\n${notes}`);
  expect(sent(app)).not.toContain("enter taken");
  // Somewhere else on the page, the same key is the card's.
  await app.press("id:workspace-back");
  await app.waitFor("label:Files");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent(app).includes("enter taken"));
});

test("the editor fills the panel and stays inside it, on a phone and beside a chat", async () => {
  // A phone: the panel is the page.
  const phone = await openAt(390, 844);
  await openFile(phone, "src/app.ts");
  const page = expectPresent(phone.layout(panel));
  const small = expectPresent(phone.layout(file));
  expect(small.x).toBeGreaterThanOrEqual(page.x);
  expect(small.x + small.width).toBeLessThanOrEqual(page.x + page.width);
  expect(small.height).toBeGreaterThan(300);
  expect(inView(phone, appLine(0))).toBe(true);
  expect(inView(phone, appLine(10))).toBe(true);
  expect(inView(phone, appLine(40))).toBe(false);
  // A desktop: the panel is a pane 400 points wide at the right of the chat.
  const desktop = await openAt(1440, 900, 400);
  await openFile(desktop, "src/app.ts");
  const pane = expectPresent(desktop.layout(panel));
  const wide = expectPresent(desktop.layout(file));
  expect(pane.width).toBe(400);
  expect(wide.x).toBe(pane.x);
  expect(wide.x + wide.width).toBe(pane.x + pane.width);
  expect(wide.height).toBeGreaterThan(300);
});
