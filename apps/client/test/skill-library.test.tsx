import { expect, open, test } from "nsh/test";

// Settings › Skills over the host of `fixtures/skill-library.tsx`: what the list says of each
// skill; a skill's dialog (the agents ticked, with the whole list saved; where it is placed and
// how it stands, with the two ways out of a conflict; what can be done with it); the two ways of
// adding one; the editor; and the same on a phone and in Chinese. The market of eta's plugin
// pages is nowhere in it (`skills-settings-entry.test.tsx` holds that).

const fixture = "./fixtures/skill-library.tsx";

type App = Awaited<ReturnType<typeof open>>;
type Variant =
  | "full"
  | "empty"
  | "missing"
  | "no-places"
  | "check-failed"
  | "check-gone";

async function page(
  options: {
    width?: number;
    variant?: Variant;
    locale?: "en-US" | "zh-CN";
  } = {},
) {
  const width = options.width ?? 1280;
  const app = await open(fixture, {
    // A phone is touched; a computer has a mouse and hover.
    platform: width < 600 ? undefined : "linux",
    width,
    height: width < 600 ? 844 : 900,
    locale: options.locale ?? "en-US",
    urlScheme: `eta://fixture/${options.variant ?? "full"}`,
  });
  await app.waitFor(
    options.locale === "zh-CN" ? "label:添加技能" : "label:Add skill",
  );
  return app;
}

/** The calls made so far, each as the fixture writes it: `<target>.<action> <json>`. */
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const called = (app: App, call: string) => calls(app).includes(call);
const count = (app: App, prefix: string) =>
  calls(app).filter((call) => call.startsWith(prefix)).length;

/** Opens a skill's dialog from its row. */
async function openSkill(app: App, name: string, where = "Where it is") {
  await app.press(`label:${name}`);
  // A section every skill's dialog has, on a phone too, where the file is edited from the header.
  await app.waitFor(`text:${where}`);
}

/** The add dialog's primary button: the list's own "Add skill" is still under it, and the dialog itself is named for its title, which is the same words. */
const add = "role:dialog >> label:Add skill";

test("the list says what each skill is, where it came from and who is ticked, and marks what asks to be looked at", async () => {
  const app = await page();
  const texts = app.texts();
  // Four, as the header counts them.
  expect(texts.slice(0, 4)).toEqual([
    "Features: skills on, plugins off",
    "",
    "Skills",
    "4",
  ]);
  expect(texts).toContain(
    "Keep skills in one place and tick the agents whose new sessions read them",
  );
  /** One row's texts, from its name to the next row's (or the button's). */
  const row = (name: string, next?: string) =>
    texts.slice(
      texts.indexOf(name),
      next === undefined ? texts.indexOf("Add skill") : texts.indexOf(next),
    );
  // Where a git skill came from is shortened to owner/repo.
  expect(row("release-notes", "deploy")).toEqual([
    "release-notes",
    "Write release notes from the commits",
    "Local folder · Ada",
    // A conflict in a project's folder counts, though the project's placements are not in the list's own.
    "Conflict",
  ]);
  expect(row("deploy", "tidy")).toEqual([
    "deploy",
    "Ship a service step by step",
    "acme/deploy-skill · Ada, Bob",
    "Changed here",
    "Update ready",
    "Conflict",
    "Copy",
  ]);
  // One that is fine says nothing beyond what it is.
  expect(row("tidy", "old-notes")).toEqual([
    "tidy",
    "Tidy a repository before a release",
    "acme/tidy · No agent ticked",
  ]);
  expect(row("old-notes")).toEqual([
    "old-notes",
    "No description",
    "Local folder · No agent ticked",
    "Folder gone",
  ]);
  // Each row opens its skill, and the pane has one primary button.
  expect(app.count("label:Add skill")).toBe(1);
  expect(app.count("role:button")).toBe(5);
});

test("a skill's dialog ticks the agents and saves the whole list, says why one cannot be ticked, and who reads it all the same", async () => {
  const app = await page();
  await openSkill(app, "release-notes");
  // What it is, and where it came from.
  expect(app.texts()).toContain("Write release notes from the commits");
  expect(app.texts()).toContain("/home/dev/skills/release-notes");
  const tick = (name: string) => app.accessibility(`label:${name}`);
  expect(tick("Ada")).toMatchObject({ checked: "true", disabled: false });
  expect(tick("Lin")).toMatchObject({ checked: "false", disabled: false });
  expect(tick("Bob")).toMatchObject({ checked: "false", disabled: false });
  // Two that cannot be ticked, each with its reason right under it.
  expect(tick("Rex")).toMatchObject({ checked: "false", disabled: true });
  expect(tick("Zoe")).toMatchObject({ checked: "false", disabled: true });
  const texts = app.texts();
  expect(texts.indexOf("No skills folder for this runtime")).toBe(
    texts.indexOf("Rex") + 1,
  );
  expect(texts.indexOf("On another machine")).toBe(texts.indexOf("Zoe") + 1);
  // Lin is not ticked, but reads it all the same: one skills folder for the runtime on this machine.
  expect(texts).toContain(
    "Lin read it too. They share a skills folder with a ticked agent",
  );
  expect(texts).toContain(
    "New sessions of the ticked agents read it. Sessions already open do not",
  );
  // One that cannot be ticked takes no press, and makes no call.
  await expect(app.press("label:Rex")).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(count(app, "skills.setAgents")).toBe(0);

  // A tick sends the whole list as it stands after it.
  await app.press("label:Bob");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["ada","bob"]}'),
  );
  await app.waitUntil(() => tick("Bob")?.checked === "true");
  // The controls stand still while the list is saved, then take the next.
  await app.waitUntil(() => app.enabled("label:Ada"));
  await app.press("label:Ada");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["bob"]}'),
  );
  await app.waitUntil(() => tick("Ada")?.checked === "false");
  // Nothing else was said to read it now.
  await app.waitUntil(
    () =>
      !app.shows(
        "text:Lin read it too. They share a skills folder with a ticked agent",
      ),
  );
  // Closed, the list's row says who is ticked now.
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.texts()).toContain("Local folder · Bob");
});

test("the dialog says where a skill is placed and how it stands, and a conflict has the two ways out", async () => {
  const app = await page();
  await openSkill(app, "deploy");
  const texts = app.texts();
  const where = texts.indexOf("Where it is");
  expect(texts.slice(where, where + 13)).toEqual([
    "Where it is",
    // Something of the name stands where it should: what, and the two choices.
    "Conflict",
    "Claude Code",
    "/home/dev/.claude/skills/deploy",
    "Ada",
    "A folder of that name is already there. Yuki did not put it",
    "Use the library's",
    "Keep what's there",
    // A copy does not follow the library, and says so.
    "Copy",
    "Codex",
    "/home/dev/.codex/skills/deploy",
    "Bob",
    "A copy does not follow the library. It is written again when the skill is saved or updated",
  ]);
  // Given to a project: the project's name, and the same choice there.
  const projects = texts.indexOf("Projects");
  expect(texts.slice(projects, projects + 7)).toEqual([
    "Projects",
    "Notes",
    "Kept as it was",
    "Codex",
    "/home/dev/notes/.yuki/skills/deploy",
    "What stands there was kept. The library's skill is not placed here",
    "Use the library's",
  ]);
  // Nothing is chosen until one is.
  expect(count(app, "skills.resolve")).toBe(0);

  // Each choice goes back with the placement's own key, as it came.
  await app.press("label:Keep what's there");
  await app.waitUntil(() =>
    called(
      app,
      'skills.resolve {"id":"s-deploy","where":"user:claude","choice":"keep"}',
    ),
  );
  await app.waitFor("text:Kept as it was");
  expect(app.texts()).toContain(
    "What stands there was kept. The library's skill is not placed here",
  );
  expect(app.shows("label:Keep what's there")).toBe(false);
  // Kept, the library's is still one press away: the agent's placement, then the project's.
  await app.press("label:Use the library's >> nth=0");
  await app.waitUntil(() =>
    called(
      app,
      'skills.resolve {"id":"s-deploy","where":"user:claude","choice":"library"}',
    ),
  );
  await app.waitUntil(() => app.count("label:Use the library's") === 1);
  await app.press("label:Use the library's");
  await app.waitUntil(() =>
    called(
      app,
      'skills.resolve {"id":"s-deploy","where":"project:p-notes:codex","choice":"library"}',
    ),
  );
  await app.waitUntil(() => app.count("label:Use the library's") === 0);
  // Placed for both now: a link in the agent's folder and in the project's.
  expect(app.count("text:Linked")).toBe(2);
});

test("a skill placed for nobody says so, and one whose folder is gone says what is left to do", async () => {
  const app = await page();
  await openSkill(app, "tidy");
  expect(app.texts()).toContain("Not placed for any agent yet");
  expect(app.texts()).toContain("git@github.com:acme/tidy.git · skills/tidy");
  const gone = await page();
  await openSkill(gone, "old-notes");
  const texts = gone.texts();
  expect(texts).toContain(
    "Its folder is gone from the library. Add it again, or remove it here",
  );
  expect(texts).toContain(
    "The top of SKILL.md could not be read, so it goes by its folder's name and says nothing of itself",
  );
  // Nothing of it can be written.
  expect(gone.enabled("label:Edit")).toBe(false);
  // Where it should stand could not be written: the system's own words.
  expect(texts).toContain("Could not be placed");
  expect(texts).toContain(
    "EACCES: permission denied, mkdir '/home/dev/.claude/skills'",
  );
  // But it can be taken out of the library.
  expect(gone.enabled("label:Remove")).toBe(true);
});

test("a skill is added from a folder on the library's computer, typed or walked to, and the new skill opens", async () => {
  const app = await page();
  await app.press("label:Add skill");
  await app.waitFor(
    "text:A folder with a SKILL.md in it, on the computer the library is on",
  );
  // Nothing to add until a folder is named.
  expect(app.enabled(add)).toBe(false);
  // Walked to with the browser that adds a project, which here says what it chooses for a skill.
  await app.press("label:Choose folder");
  await app.waitFor("label:skills");
  expect(app.texts()).toContain("Copies into the library · ~");
  await app.press("label:skills");
  await app.wait(300);
  await app.waitFor("label:release-notes");
  expect(app.texts()).toContain("Copies into the library · ~/skills");
  // A file is no folder of a skill, and chooses nothing.
  await app.press("label:notes.md");
  await app.waitFor("text:A file is not a folder of a skill");
  await app.press("label:Choose folder");
  await app.waitUntil(() => app.value("label:Folder") === "/home/dev/skills");
  expect(app.enabled(add)).toBe(true);
  // Typed over instead.
  await app.clear("label:Folder");
  await app.type("label:Folder", "/home/dev/skills/new-one");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.add {"source":"folder","path":"/home/dev/skills/new-one"}',
    ),
  );
  // The add dialog closes on the new skill's own, which says where it came from.
  await app.waitFor("text:Edit SKILL.md");
  expect(app.count("role:dialog")).toBe(1);
  expect(app.texts()).toContain("new-one");
  expect(app.texts()).toContain("/home/dev/skills/new-one");
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.count("label:release-notes")).toBe(1);
  // And it is one more in the list.
  expect(app.texts().slice(0, 4)).toContain("5");
});

test("a skill is added from a git address, with the sub-folder and the branch sent only when given", async () => {
  const app = await page();
  await app.press("label:Add skill");
  await app.press("label:Git");
  await app.waitFor("text:Branch or tag");
  expect(app.texts()).toContain(
    "Both are optional. Left empty, the repository's top folder is taken at its current head",
  );
  expect(app.enabled(add)).toBe(false);
  await app.type("label:Git address", "https://github.com/acme/kit.git");
  await app.type("label:Sub-folder in the repository", "skills/kit");
  await app.type("label:Branch or tag", "main");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.add {"source":"git","url":"https://github.com/acme/kit.git","ref":"main","subPath":"skills/kit"}',
    ),
  );
  await app.waitFor("text:Edit SKILL.md");
  expect(app.texts()).toContain("kit");
  expect(app.texts()).toContain(
    "https://github.com/acme/kit.git · main · skills/kit",
  );
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);

  // Left empty, the two are not sent at all: the repository decides.
  await app.press("label:Add skill");
  await app.press("label:Git");
  await app.type("label:Git address", "https://github.com/acme/bare");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.add {"source":"git","url":"https://github.com/acme/bare"}',
    ),
  );
});

test("where the folders cannot be walked there is no folder browser, and a path can still be typed", async () => {
  const app = await page({ variant: "no-places" });
  await app.press("label:Add skill");
  await app.waitFor(
    "text:A folder with a SKILL.md in it, on the computer the library is on",
  );
  expect(app.shows("label:Choose folder")).toBe(false);
  await app.type("label:Folder", "/home/dev/skills/new-one");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.add {"source":"folder","path":"/home/dev/skills/new-one"}',
    ),
  );
});

test("what the library refuses is said under the form, with the host's own words where they are the reason, and the dialog stays", async () => {
  const app = await page();
  await app.press("label:Add skill");
  // A name the library already has.
  await app.type("label:Folder", "/home/dev/skills/deploy");
  await app.press(add);
  await app.waitFor("text:A skill named deploy is already in the library");
  // The dialog stays, with what was typed.
  expect(app.value("label:Folder")).toBe("/home/dev/skills/deploy");
  expect(count(app, "skills.add")).toBe(1);
  // Typed over, what was refused goes with it.
  await app.clear("label:Folder");
  await app.type("label:Folder", "/home/dev/skills/no-skill");
  await app.waitUntil(
    () => !app.shows("text:A skill named deploy is already in the library"),
  );
  await app.press(add);
  await app.waitUntil(() =>
    app.texts().includes("/home/dev/skills/no-skill has no SKILL.md"),
  );
  // Git: why an address is not one is the host's to say, under the sentence.
  await app.press("label:Git");
  await app.type("label:Git address", "not-an-address");
  await app.press(add);
  await app.waitFor("text:That is not a git address");
  expect(app.texts()).toContain("not-an-address is not an address");
  await app.clear("label:Git address");
  await app.type("label:Git address", "https://github.com/acme/fails");
  await app.press(add);
  await app.waitFor("text:Git could not fetch it");
  expect(app.texts()).toContain(
    "git could not fetch it: fatal: repository not found",
  );
  expect(app.count("role:dialog")).toBe(1);
  // Cancel is the way out, and adds nothing.
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(count(app, "skills.add")).toBe(4);
});

test("SKILL.md is read into the editor and saved from it, by the button or Ctrl+S; a save the library refuses is said there", async () => {
  const app = await page();
  await openSkill(app, "release-notes");
  await app.press("label:Edit");
  await app.waitUntil(() => called(app, 'skills.read {"id":"s-notes"}'));
  const file =
    "---\nname: release-notes\ndescription: Write release notes\n---\n\n# Release notes\n\nList the commits.";
  const editor = "label:Edit SKILL.md";
  expect(app.value(editor)).toBe(file);
  // Nothing to save until something changed.
  expect(app.enabled("label:Save")).toBe(false);
  await app.type(editor, " Thanks.");
  expect(app.enabled("label:Save")).toBe(true);
  await app.press("label:Save");
  await app.waitUntil(() =>
    called(
      app,
      `skills.save ${JSON.stringify({ id: "s-notes", text: `${file} Thanks.` })}`,
    ),
  );
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("SKILL.md saved");
  await app.waitUntil(() => !app.enabled("label:Save"));
  expect(app.value(editor)).toBe(`${file} Thanks.`);

  // The shortcut saves too.
  await app.type(editor, " More.");
  await app.keyboard.press("mod+s");
  await app.waitUntil(() =>
    called(
      app,
      `skills.save ${JSON.stringify({ id: "s-notes", text: `${file} Thanks. More.` })}`,
    ),
  );
  await app.waitUntil(() => !app.enabled("label:Save"));

  // A name another skill goes by is refused when the file is saved; what was typed stays.
  await app.clear(editor);
  await app.type(editor, "---\nname: deploy\n---\nMine now.");
  await app.press("label:Save");
  await app.waitFor("text:A skill named deploy is already in the library");
  expect(app.value(editor)).toBe("---\nname: deploy\n---\nMine now.");

  // Cancel closes without asking; what was typed is not saved.
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 1);
  // Two saved, one refused; Cancel added none.
  expect(count(app, "skills.save")).toBe(3);
  // Closed, the list says the skill was changed here.
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  const texts = app.texts();
  expect(texts.indexOf("Changed here")).toBe(
    texts.indexOf("release-notes") + 3,
  );
});

test("a git skill is checked for updates where it stands, and one changed here is not updated without asking", async () => {
  const app = await page();
  await openSkill(app, "deploy");
  // What the last look found is already there: an update waits, and the commit it would bring.
  const actions = app.texts().indexOf("Actions");
  expect(app.texts().slice(actions, actions + 7)).toEqual([
    "Actions",
    "Edit SKILL.md",
    "Edit",
    "Check for updates",
    "Check",
    "An update is ready",
    "· a1b2c3d",
  ]);
  // Changed here, so updating asks first, and says where the changed copy goes.
  await app.press("label:Update");
  await app.waitFor("text:Replace the copy changed here?");
  expect(app.texts()).toContain(
    "What was changed in the library goes to the backups first. Then the update takes its place",
  );
  expect(count(app, "skills.applyUpdate")).toBe(0);
  // Cancelled, nothing is updated.
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("text:Replace the copy changed here?"));
  expect(count(app, "skills.applyUpdate")).toBe(0);
  expect(app.shows("label:Update")).toBe(true);
  // Confirmed, with the word that says the changed copy may go: the confirmation's own button,
  // over the dialog's that opened it.
  await app.press("label:Update");
  await app.waitFor("text:Replace the copy changed here?");
  expect(app.count("label:Update")).toBe(2);
  await app.press("label:Update >> nth=1");
  await app.waitUntil(() =>
    called(app, 'skills.applyUpdate {"id":"s-deploy","replaceEdited":true}'),
  );
  await app.waitFor("text:Up to date");
  expect(app.shows("label:Update")).toBe(false);
  expect(app.shows("text:Changed here")).toBe(false);

  // One not changed here is checked by hand, and updated at once.
  const other = await page();
  await openSkill(other, "tidy");
  expect(other.texts()).toContain("Up to date");
  expect(other.shows("label:Update")).toBe(false);
  await other.press("label:Check");
  await other.waitUntil(() =>
    called(other, 'skills.checkUpdate {"id":"s-tidy"}'),
  );
  await other.waitFor("text:An update is ready");
  expect(other.texts()).toContain("· f00d123");
  await other.press("label:Update");
  await other.waitUntil(() =>
    called(other, 'skills.applyUpdate {"id":"s-tidy"}'),
  );
  expect(other.shows("text:Replace the copy changed here?")).toBe(false);
  // A skill from a folder has no repository to ask.
  const folder = await page();
  await openSkill(folder, "release-notes");
  expect(folder.shows("label:Check")).toBe(false);
});

test("a look that failed, and a skill gone from its repository, are said where the check is, with nothing to update", async () => {
  const failed = await page({ variant: "check-failed" });
  await openSkill(failed, "tidy");
  await failed.press("label:Check");
  await failed.waitFor("text:The check failed");
  expect(failed.texts()).toContain(
    "· fatal: could not resolve host github.com",
  );
  expect(failed.shows("label:Update")).toBe(false);
  // Updating anyway is refused, and the host's words are said.
  const gone = await page({ variant: "check-gone" });
  await openSkill(gone, "deploy");
  await gone.press("label:Check");
  await gone.waitFor("text:It is no longer in the repository");
  expect(gone.shows("label:Update")).toBe(false);
});

test("removing a skill asks first, saying what goes and what stays", async () => {
  const app = await page();
  await openSkill(app, "tidy");
  // The way to it is quiet on the page: a plain button, with its object.
  await app.press("label:Remove");
  await app.waitFor("text:Remove tidy?");
  expect(app.texts()).toContain(
    "It leaves the library and every agent it was placed for. What Yuki did not put there stays",
  );
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("text:Remove tidy?"));
  expect(app.shows("label:tidy")).toBe(true);
  expect(count(app, "skills.remove")).toBe(0);
  // Confirmed: it leaves the library, and its dialog and row go with it.
  await app.press("label:Remove");
  await app.waitFor("text:Remove tidy?");
  await app.press("label:Remove skill");
  await app.waitUntil(() => called(app, 'skills.remove {"id":"s-tidy"}'));
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await app.waitUntil(() => !app.shows("label:tidy"));
  expect(app.texts().slice(0, 4)).toContain("3");
});

test("an empty library says so and has the one button; one that did not load says that instead", async () => {
  const empty = await page({ variant: "empty" });
  expect(empty.texts()).toContain("No skills in the library yet");
  expect(empty.texts()).toContain(
    "Add one from a folder on this computer or from a git address",
  );
  expect(empty.enabled("label:Add skill")).toBe(true);
  // The host names the library's calls but has nothing under it.
  const missing = await page({ variant: "missing" });
  await missing.waitFor("text:Skills didn't load");
  expect(missing.texts()).toContain("This host doesn't have it.");
  expect(missing.shows("text:No skills in the library yet")).toBe(false);
});

test("on a phone a skill's dialog is a page of its own, with the way back and the edit in its header", async () => {
  const app = await page({ width: 390 });
  expect(app.count("label:Back")).toBe(1);
  await openSkill(app, "deploy");
  // The page's header: back at the left, the skill's name, the edit at the right.
  const back = app.layout("label:Back >> nth=1")!;
  const edit = app.layout("label:Edit")!;
  expect(back.x).toBeLessThan(16);
  expect(edit.x + edit.width).toBeGreaterThan(390 - 40);
  const middle = (box: { y: number; height: number }) => box.y + box.height / 2;
  expect(Math.abs(middle(edit) - middle(back))).toBeLessThan(1);
  // The edit is in the header alone: the actions below do not repeat it.
  expect(app.count("label:Edit")).toBe(1);
  expect(app.texts()).toContain(
    "A folder of that name is already there. Yuki did not put it",
  );
  expect(app.texts()).toContain(
    "A copy does not follow the library. It is written again when the skill is saved or updated",
  );
  // Back returns to the list.
  await app.press("label:Back >> nth=1");
  await app.waitUntil(() => app.count("label:Back") === 1);
  expect(app.texts().slice(0, 4)).toContain("4");
  // Adding is a page too, with the way back in its header.
  await app.press("label:Add skill");
  await app.waitFor(
    "text:A folder with a SKILL.md in it, on the computer the library is on",
  );
  expect(app.count("label:Back")).toBe(2);
  expect(app.enabled(add)).toBe(false);
  // A phone's fields are for a finger.
  expect(app.layout("label:Folder")!.height).toBe(44);
});

test("says the same in Chinese", async () => {
  const app = await page({ locale: "zh-CN" });
  for (const text of [
    "技能",
    "技能放在一处，勾上要用它的智能体，新会话就能读到",
    "本地文件夹 · Ada",
    "acme/deploy-skill · Ada, Bob",
    "acme/tidy · 未勾选智能体",
    "本地文件夹 · 未勾选智能体",
    "在这里改过",
    "有更新",
    "冲突",
    "副本",
    "文件夹不见了",
    "没有描述",
    "添加技能",
  ])
    expect(app.texts()).toContain(text);
  await openSkill(app, "deploy", "放在哪里");
  for (const text of [
    // How each placement stands, and the choices.
    "冲突",
    "副本",
    "留着原来的",
    "用资源库的",
    "那里已经有一个同名的文件夹，不是 Yuki 放的",
    "副本不会跟着资源库变，技能保存或更新时会重新写一份",
    "项目",
    "智能体",
    "放在哪里",
    "操作",
    "编辑 SKILL.md",
    "检查更新",
    "有可用的更新",
    "移除技能",
    "这种运行方式没有技能文件夹",
    "在另一台机器上",
    "勾上的智能体的新会话会读到它，已经打开的会话不会",
  ])
    expect(app.texts()).toContain(text);
  await app.press("label:关闭");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  // The rest of how a placement stands.
  await openSkill(app, "old-notes", "放在哪里");
  for (const text of [
    "出错",
    "文件夹不见了",
    "它的文件夹已经不在资源库里了。重新添加，或在这里移除",
  ])
    expect(app.texts()).toContain(text);
  await app.press("label:关闭");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await openSkill(app, "release-notes", "放在哪里");
  expect(app.texts()).toContain("链接");
});
