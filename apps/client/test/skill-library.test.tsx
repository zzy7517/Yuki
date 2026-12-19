import { expect, open, test } from "nsh/test";
import { control } from "../src/components/tokens";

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
  | "check-gone"
  | "stubborn";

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

/** Whether a chip on a row is lit, as assistive technologies have it. */
const lit = (app: App, selector: string): boolean =>
  app.accessibility(selector)?.selected === true;

test("the list says what each skill is, where it came from and who is ticked, and marks what asks to be looked at", async () => {
  const app = await page();
  const texts = app.texts();
  // Four, as the header counts them, with whose rows are shown and the two ways of adding
  // beside it.
  expect(texts.slice(2, 6)).toEqual(["Skills", "4", "All agents", "New skill"]);
  expect(texts).toContain(
    "Keep skills in one place and tick the agents whose new sessions read them",
  );
  /** One row's texts, from its name to the next row's (whose tile's letter is a text of its own), or to what follows the list. */
  const row = (name: string, next?: string) =>
    texts.slice(
      texts.indexOf(name),
      next === undefined
        ? texts.indexOf("In your agents")
        : texts.indexOf(next) - 1,
    );
  expect(row("release-notes", "deploy")).toEqual([
    "release-notes",
    // A conflict in a project's folder counts, though the project's placements are not in the list's own.
    "Conflict",
    "Write release notes from the commits",
    "Local folder",
    "All",
    "Ada",
    "Lin",
    "Bob",
    "Rex",
    "Zoe",
  ]);
  expect(row("deploy", "tidy")).toEqual([
    "deploy",
    "Changed here",
    "Update ready",
    "Conflict",
    "Copy",
    "Ship a service step by step",
    "acme/deploy-skill",
    "All",
    "Ada",
    "Lin",
    "Bob",
    "Rex",
    "Zoe",
  ]);
  // One that is fine says nothing beyond what it is.
  expect(row("tidy", "old-notes")).toEqual([
    "tidy",
    "Tidy a repository before a release",
    "acme/tidy",
    "All",
    "Ada",
    "Lin",
    "Bob",
    "Rex",
    "Zoe",
  ]);
  expect(row("old-notes")).toEqual([
    "old-notes",
    "Folder gone",
    "No description",
    "Local folder",
    "All",
    "Ada",
    "Lin",
    "Bob",
    "Rex",
    "Zoe",
  ]);
  // Who is ticked is each chip's own light; two that cannot be are dimmed, with why.
  expect(lit(app, "id:skill-chip-s-notes-ada")).toBe(true);
  expect(lit(app, "id:skill-chip-s-notes-bob")).toBe(false);
  expect(app.accessibility("id:skill-chip-s-notes-rex")?.disabled).toBe(true);
  expect(lit(app, "id:skill-chip-s-notes-all")).toBe(false);
  expect(lit(app, "id:skill-chip-s-deploy-all")).toBe(false);
  // The pane has one primary button.
  expect(app.count("label:Add skill")).toBe(1);
  expect(app.count("label:New skill")).toBe(1);
});

test("a chip on a row ticks that agent for that skill, there on the row; one that cannot be takes no press; All gives it to those that can", async () => {
  const app = await page();
  await app.press("id:skill-chip-s-notes-bob");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["ada","bob"]}'),
  );
  // Shown at once, and still once the list says it. Lin is not: All is not lit.
  await app.waitUntil(() => lit(app, "id:skill-chip-s-notes-bob"));
  expect(lit(app, "id:skill-chip-s-notes-lin")).toBe(false);
  expect(lit(app, "id:skill-chip-s-notes-all")).toBe(false);
  // A runtime the host has no skills folder for.
  await expect(app.press("id:skill-chip-s-notes-rex")).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(count(app, "skills.setAgents")).toBe(1);
  // All gives it to the three that can be ticked, and not to the two that cannot; lit then.
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    called(
      app,
      'skills.setAgents {"id":"s-notes","agents":["ada","lin","bob"]}',
    ),
  );
  await app.waitUntil(() => lit(app, "id:skill-chip-s-notes-all"));
  // Pressed again, it takes it from all of them.
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":[]}'),
  );
  await app.waitUntil(() => !lit(app, "id:skill-chip-s-notes-ada"));
  // A skill given to nobody.
  await app.press("id:skill-chip-s-tidy-all");
  await app.waitUntil(() =>
    called(
      app,
      'skills.setAgents {"id":"s-tidy","agents":["ada","lin","bob"]}',
    ),
  );
});

test("a skill's dialog ticks the agents and saves the whole list, says why one cannot be ticked, and who reads it all the same", async () => {
  const app = await page();
  await openSkill(app, "release-notes");
  // What it is, and where it came from.
  expect(app.texts()).toContain("Write release notes from the commits");
  expect(app.texts()).toContain("/home/dev/skills/release-notes");
  const tick = (name: string) =>
    app.accessibility(`role:dialog >> label:${name}`);
  expect(tick("Ada")).toMatchObject({ checked: "true", disabled: false });
  expect(tick("Lin")).toMatchObject({ checked: "false", disabled: false });
  expect(tick("Bob")).toMatchObject({ checked: "false", disabled: false });
  // Two that cannot be ticked, each with its reason right under it.
  expect(tick("Rex")).toMatchObject({ checked: "false", disabled: true });
  expect(tick("Zoe")).toMatchObject({ checked: "false", disabled: true });
  // Each box is beside the name it is ticked for, on a row of its own: not over it.
  const beside = (name: string) => {
    const box = app.layout(`role:dialog >> label:${name}`)!;
    // The first of its name in the dialog: the one in the list of agents.
    const said = app.layout(`role:dialog >> text:${name} >> nth=0`)!;
    return Math.abs(box.y + box.height / 2 - (said.y + said.height / 2));
  };
  for (const name of ["Ada", "Lin", "Bob", "Rex", "Zoe"])
    expect(beside(name)).toBeLessThan(4);
  const texts = app.texts();
  expect(texts.lastIndexOf("No skills folder for this runtime")).toBe(
    texts.lastIndexOf("Rex") + 1,
  );
  expect(texts.lastIndexOf("On another machine")).toBe(
    texts.lastIndexOf("Zoe") + 1,
  );
  // Lin is not ticked, but reads it all the same: one skills folder for the runtime on this machine.
  expect(texts).toContain(
    "Lin read it too. They share a skills folder with a ticked agent",
  );
  expect(texts).toContain(
    "New sessions of the ticked agents read it. Sessions already open do not",
  );
  // One that cannot be ticked takes no press, and makes no call.
  await expect(app.press("role:dialog >> label:Rex")).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(count(app, "skills.setAgents")).toBe(0);
  await app.press("role:dialog >> label:Bob");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["ada","bob"]}'),
  );
  await app.waitUntil(() => tick("Bob")?.checked === "true");
  // The controls stand still while the list is saved, then take the next.
  await app.waitUntil(() => app.enabled("role:dialog >> label:Ada"));
  await app.press("role:dialog >> label:Ada");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["bob"]}'),
  );
  await app.waitUntil(() => tick("Ada")?.checked === "false");
  // Nothing else is said to read it now.
  await app.waitUntil(
    () =>
      !app.shows(
        "text:Lin read it too. They share a skills folder with a ticked agent",
      ),
  );
  // Closed, the row's chips say who is ticked now.
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await app.waitUntil(() => lit(app, "id:skill-chip-s-notes-bob"));
  expect(lit(app, "id:skill-chip-s-notes-ada")).toBe(false);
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

test("skills are found where pointed at, on the library's computer, chosen from what was found and brought in; one new skill opens", async () => {
  const app = await page();
  await app.press("label:Add skill");
  const where = "label:Where to look";
  await app.waitFor(where);
  // Nothing to add until somewhere was looked at.
  expect(app.enabled(add)).toBe(false);
  // Walked to with the browser that adds a project, which here says what it chooses for a skill.
  await app.press("label:Choose folder");
  await app.waitFor("label:skills");
  expect(app.texts()).toContain("Copies into the library · ~");
  await app.press("label:skills");
  await app.wait(300);
  await app.waitFor("label:release-notes");
  // A file is no folder of a skill, and chooses nothing.
  await app.press("label:notes.md");
  await app.waitFor("text:A file is not a folder of a skill");
  await app.press("label:Choose folder");
  await app.waitUntil(() => app.value(where) === "/home/dev/skills");
  await app.press("label:Find");
  await app.waitUntil(() =>
    called(app, 'skills.probe {"where":"/home/dev/skills"}'),
  );
  // The library already has the one skill in it: said so, and not chosen.
  await app.waitFor("text:Already in the library");
  expect(app.enabled(add)).toBe(false);
  // Typed over instead: a skill's own folder is one skill, chosen when so few are found.
  await app.clear(where);
  await app.type(where, "/home/dev/skills/new-one");
  await app.press("label:Find");
  await app.waitUntil(() =>
    called(app, 'skills.probe {"where":"/home/dev/skills/new-one"}'),
  );
  await app.waitFor("text:1 found in /home/dev/skills/new-one");
  expect(app.enabled(add)).toBe(true);
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"folder","path":"/home/dev/skills/new-one"},"keys":[""]}',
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
  expect(app.texts().slice(0, 5)).toContain("5");
});

test("a repository is looked in, and a skill is brought in from where it is in it", async () => {
  const app = await page();
  await app.press("label:Add skill");
  const where = "label:Where to look";
  await app.type(where, "https://github.com/acme/kit.git");
  await app.press("label:Find");
  await app.waitUntil(() =>
    called(app, 'skills.probe {"where":"https://github.com/acme/kit.git"}'),
  );
  await app.waitFor("text:1 found in acme/kit");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"git","url":"https://github.com/acme/kit.git","ref":null},"keys":["kit"]}',
    ),
  );
  await app.waitFor("text:Edit SKILL.md");
  expect(app.texts()).toContain("kit");
  expect(app.texts()).toContain("https://github.com/acme/kit.git · kit");
  await app.press("label:Close");
  await app.waitUntil(() => app.count("role:dialog") === 0);

  // A bare repository: its top folder is the skill.
  await app.press("label:Add skill");
  await app.type(where, "https://github.com/acme/bare");
  await app.press("label:Find");
  await app.waitFor("text:1 found in acme/bare");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"git","url":"https://github.com/acme/bare","ref":null},"keys":[""]}',
    ),
  );
});

test("where the folders cannot be walked there is no folder browser, and a path can still be typed", async () => {
  const app = await page({ variant: "no-places" });
  await app.press("label:Add skill");
  await app.waitFor("label:Where to look");
  expect(app.shows("label:Choose folder")).toBe(false);
  await app.type("label:Where to look", "/home/dev/skills/new-one");
  await app.press("label:Find");
  await app.waitFor("text:1 found in /home/dev/skills/new-one");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"folder","path":"/home/dev/skills/new-one"},"keys":[""]}',
    ),
  );
});

test("what the library refuses is said where it was looked, with the host's own words where they are the reason, and the dialog stays", async () => {
  const app = await page();
  await app.press("label:Add skill");
  const where = "label:Where to look";
  await app.type(where, "/home/dev/skills/no-skill");
  await app.press("label:Find");
  await app.waitUntil(() =>
    app.texts().includes("/home/dev/skills/no-skill has no SKILL.md"),
  );
  // Git: why an address is not one is the host's to say, under the sentence.
  await app.clear(where);
  await app.type(where, "not-an-address");
  await app.press("label:Find");
  await app.waitFor("text:That is not a git address");
  expect(app.texts()).toContain("not-an-address is not an address");
  await app.clear(where);
  await app.type(where, "https://github.com/acme/fails");
  await app.press("label:Find");
  await app.waitFor("text:Git could not fetch it");
  expect(app.texts()).toContain(
    "git did not fetch it: fatal: repository not found",
  );
  expect(app.count("role:dialog")).toBe(1);
  // Cancel is the way out, and adds nothing.
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(count(app, "skills.probe")).toBe(3);
  expect(count(app, "skills.install")).toBe(0);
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
  // The dialog stands as tall as its text. (The skill's dialog behind lists the same file
  // under the same name: the editor's field is the second.)
  expect(app.layout(`${editor} >> nth=1`)!.height).toBeGreaterThanOrEqual(200);
  expect(app.layout("label:Save")!.y).toBeLessThan(900);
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
  // Its mark stands right beside its name.
  expect(texts.indexOf("Changed here")).toBe(
    texts.indexOf("release-notes") + 1,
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
    "Add one from a folder or a repository, bring in one your agents already have, make a new one, or take one from Discover below",
  );
  expect(empty.enabled("label:Add skill")).toBe(true);
  expect(empty.count("label:Bring in")).toBe(2);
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
  // Another file of a folder is read on a page of its own over the skill's page: from the top
  // of the screen to its edges, with the way back in its header.
  await app.press("label:release-notes");
  await app.waitFor("text:Where it is");
  await app.waitUntil(
    () => app.count("id:skill-file-reference/notes.md") === 1,
  );
  await app.press("id:skill-file-reference/notes.md");
  await app.waitUntil(
    () => app.value("label:reference/notes.md") === "# Notes\n\n- one\n",
  );
  // As wide as the screen, and down to its bottom edge: laid as the editor's page is, over the
  // skill's, not inside it where the list of files stands.
  const reader = app.layout("label:reference/notes.md >> nth=0")!;
  expect(reader.x).toBe(0);
  expect(reader.width).toBe(390);
  expect(reader.y + reader.height).toBe(844);
  expect(reader.y).toBeLessThan(140);
  const wayBack = app.layout("label:Back >> nth=2")!;
  expect(wayBack.y).toBeGreaterThanOrEqual(reader.y);
  expect(wayBack.y).toBeLessThan(reader.y + 48);
  await app.press("label:Done");
  await app.waitUntil(() => app.count("label:Done") === 0);
  // Back returns to the list again.
  await app.press("label:Back >> nth=1");
  await app.waitUntil(() => app.count("label:Back") === 1);
  expect(app.texts().slice(0, 4)).toContain("4");
  // Adding is a page too, with the way back in its header.
  await app.press("label:Add skill");
  await app.waitFor("label:Where to look");
  expect(app.count("label:Back")).toBe(2);
  expect(app.enabled(add)).toBe(false);
  // A phone's fields are for a finger.
  expect(app.layout("label:Where to look")!.height).toBe(44);
});

/** Whether a face on a found row is lit (its agent already reads it), as it is drawn. */
const faceLit = (app: App, id: string): boolean =>
  app.viewStyle(`id:${id}`)?.opacity === 1;
/** Whether a menu row is ticked, as assistive technologies have it. */
const ticked = (app: App, selector: string): boolean =>
  String(app.accessibility(selector)?.checked) === "true";
/** What the picker says, from its title. */
const pickerSays = (app: App, length: number): string[] => {
  const texts = app.texts();
  return texts.slice(
    texts.indexOf("Who gets it"),
    texts.indexOf("Who gets it") + length,
  );
};
/** What "In your agents" says, up to Discover. */
const foundSays = (app: App): string[] => {
  const texts = app.texts();
  return texts.slice(
    texts.indexOf("In your agents"),
    texts.indexOf("Discover"),
  );
};
const foundHint =
  "Skills in the agents' own skills folders. Brought in, the library keeps it and a link stands where it was";

test("what the agents have of their own is listed under the library, each saying who already reads it, and brought in one at a time or all at once", async () => {
  const app = await page();
  const texts = app.texts();
  expect(foundSays(app)).toEqual([
    "In your agents",
    "2",
    "Select",
    "Bring all in",
    foundHint,
    "P",
    "pdf",
    "Read PDFs and answer questions about them",
    "In Claude Code, Codex",
    "/home/dev/.claude/skills/pdf",
    "Bring in",
    "L",
    "lint",
    "In ~/.agents/skills",
    "/home/dev/.agents/skills/lint",
    "Bring in",
  ]);
  // Who already reads it is on each row, as the agents' faces: lit for those that read it and
  // faded for the rest. Ada, Lin and Bob read `pdf`; Zoe's Claude Code is on another computer,
  // and Rex's runtime has no folder here. Nobody's runtime folder holds `lint`.
  expect(app.accessibility("role:text >> nth=0")?.label).toBe(
    "Already has it: Ada, Lin, Bob",
  );
  expect(app.accessibility("role:text >> nth=1")?.label ?? "").toBe("");
  for (const id of ["ada", "lin", "bob"]) {
    expect(faceLit(app, `skill-has-pdf-${id}`)).toBe(true);
    expect(faceLit(app, `skill-has-lint-${id}`)).toBe(false);
  }
  expect(faceLit(app, "skill-has-pdf-rex")).toBe(false);
  expect(faceLit(app, "skill-has-pdf-zoe")).toBe(false);
  // Brought in as its menu opens: nobody else is asked for.
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bring in");
  await app.waitUntil(() =>
    called(
      app,
      'skills.importSkill {"key":"/home/dev/.agents/skills/lint","agents":[]}',
    ),
  );
  await app.waitFor("text:lint is in the library now");
  // In the library now, and out from under it.
  await app.waitUntil(() => app.count("label:Bring in") === 1);
  await app.press("label:Bring all in");
  await app.waitUntil(() =>
    called(app, 'skills.importSkill {"key":"/home/dev/.claude/skills/pdf"}'),
  );
  // Several as the host would have them: said as one.
  await app.waitFor("text:1 brought in");
  await app.waitUntil(() => app.count("label:Bring all in") === 0);
  // The agents that read it are ticked, on its row.
  await app.waitUntil(() => lit(app, "id:skill-chip-s-pdf-bob"));
  expect(app.texts().slice(0, 5)).toContain("6");
});

test("Bring in asks first who gets it: those that already read it stand ticked and take no press; one that cannot be given it says why; a press ticks, and the last row brings it in for the ones ticked", async () => {
  const app = await page();
  await app.waitFor("label:Bring in");
  // `lint` is in no runtime's own folder, so nobody is said to read it: Ada, Lin and Bob can be
  // given it, and start unticked; Rex's runtime has no skills folder here and Zoe is on another
  // machine, and each says so.
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  expect(pickerSays(app, 9)).toEqual([
    "Who gets it",
    "Ada",
    "Lin",
    "Bob",
    "Rex",
    "No skills folder for this runtime",
    "Zoe",
    "On another machine",
    "Bring in",
  ]);
  for (const name of ["Ada", "Lin", "Bob"]) {
    expect(app.accessibility(`role:menu >> label:${name}`)).toMatchObject({
      role: "menuitem",
      checked: "false",
      disabled: false,
    });
  }
  expect(app.accessibility("role:menu >> label:Rex")).toMatchObject({
    disabled: true,
    description: "No skills folder for this runtime",
  });
  expect(app.accessibility("role:menu >> label:Zoe")).toMatchObject({
    disabled: true,
    description: "On another machine",
  });
  // Closed without its last row: nothing is brought in, and the tick is not kept.
  await app.press("role:menu >> label:Ada");
  expect(ticked(app, "role:menu >> label:Ada")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(count(app, "skills.importSkill")).toBe(0);
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  expect(ticked(app, "role:menu >> label:Ada")).toBe(false);
  // Ada is asked for: she is ticked, and the host says so.
  await app.press("role:menu >> label:Ada");
  await app.press("role:menu >> label:Bring in");
  await app.waitUntil(() =>
    called(
      app,
      'skills.importSkill {"key":"/home/dev/.agents/skills/lint","agents":["ada"]}',
    ),
  );
  await app.waitFor("text:lint is in the library now, for Ada");

  // `pdf`: Ada, Lin and Bob already read it, and stay ticked whatever is asked; nothing else
  // is ticked, so nothing else is asked for. What it ended ticked for is said.
  await app.waitUntil(() => app.count("label:Bring in") === 1);
  await app.press("label:Bring in");
  await app.waitFor("role:menu");
  const reads = "Reads it in its own skills folder";
  expect(pickerSays(app, 12)).toEqual([
    "Who gets it",
    "Ada",
    reads,
    "Lin",
    reads,
    "Bob",
    reads,
    "Rex",
    "No skills folder for this runtime",
    "Zoe",
    "On another machine",
    "Bring in",
  ]);
  for (const name of ["Ada", "Lin", "Bob"])
    expect(app.accessibility(`role:menu >> label:${name}`)).toMatchObject({
      checked: "true",
      disabled: true,
      description: reads,
    });
  await app.press("role:menu >> label:Bring in");
  await app.waitUntil(() =>
    called(
      app,
      'skills.importSkill {"key":"/home/dev/.claude/skills/pdf","agents":[]}',
    ),
  );
  await app.waitFor("text:pdf is in the library now, for Ada, Lin, Bob");
});

test("Select picks several to bring in together, each as the host would have it; what could not be is said in the host's words, and with nothing left to pick in, picking is over", async () => {
  const app = await page({ variant: "stubborn" });
  await app.waitFor("label:Bring in");
  await app.press("label:Select");
  expect(foundSays(app).slice(0, 7)).toEqual([
    "In your agents",
    "2",
    "Done",
    foundHint,
    "Select all",
    "0 picked",
    "Bring in",
  ]);
  expect(app.enabled("label:Bring in")).toBe(false);
  await app.press("label:pdf");
  await app.press("label:lint");
  await app.waitUntil(() => app.texts().includes("2 picked"));
  // Every row picked, "Select all" takes them all off, and puts them back.
  expect(ticked(app, "label:Select all")).toBe(true);
  await app.press("label:Select all");
  await app.waitUntil(() => app.texts().includes("0 picked"));
  expect(ticked(app, "label:pdf")).toBe(false);
  await app.press("label:Select all");
  await app.waitUntil(() => app.texts().includes("2 picked"));
  await app.press("label:Bring in");
  await app.waitUntil(() =>
    called(app, 'skills.importSkill {"key":"/home/dev/.claude/skills/pdf"}'),
  );
  await app.waitUntil(() =>
    called(app, 'skills.importSkill {"key":"/home/dev/.agents/skills/lint"}'),
  );
  await app.waitFor("text:1 brought in");
  await app.waitFor("text:lint's folder could not be read");
  // `pdf` came in as the host would have it: ticked for those who read it.
  await app.waitUntil(() => lit(app, "id:skill-chip-s-pdf-lin"));
  // The one that could not be is still there to pick, and nothing is picked.
  await app.waitUntil(() => app.texts().includes("0 picked"));
  expect(foundSays(app).slice(0, 4)).toEqual([
    "In your agents",
    "1",
    "Done",
    foundHint,
  ]);
  await app.press("label:Done");
  expect(foundSays(app).slice(0, 4)).toEqual([
    "In your agents",
    "1",
    "Select",
    "Bring all in",
  ]);

  // With nothing left, picking ends by itself.
  const all = await page();
  await all.press("label:Select");
  await all.press("label:Select all");
  await all.press("label:Bring in");
  await all.waitUntil(() => count(all, "skills.importSkill") === 2);
  await all.waitFor("text:2 brought in");
  await all.waitUntil(() => all.count("label:Done") === 0);
  expect(all.count("label:Select")).toBe(0);
  expect(all.texts().slice(0, 5)).toContain("6");
});

test("Select all tracks only Bob's visible rows and preserves hidden selections", async () => {
  const app = await page();
  await app.waitFor("label:Bring in");
  await app.press("label:Select");
  await app.press("label:lint");
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(app.shows("label:lint")).toBe(false);
  expect(ticked(app, "label:Select all")).toBe(false);
  await app.press("label:Select all");
  await app.waitFor("text:2 picked");
  expect(ticked(app, "label:pdf")).toBe(true);
  await app.press("label:Select all");
  await app.waitFor("text:1 picked");
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:All agents");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(ticked(app, "label:lint")).toBe(true);
  expect(ticked(app, "label:pdf")).toBe(false);
});

test("the page can show one agent's rows: the skills ticked for it and the ones it already reads; each choice says how many, and an agent with none says so", async () => {
  const app = await page();
  await app.waitFor("label:Bring in");
  // Six rows: four of the library and two the agents already have.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  const menu = app.texts();
  expect(menu.slice(menu.lastIndexOf("All agents"))).toEqual([
    "All agents",
    "6",
    "Ada",
    "3",
    "Lin",
    "1",
    "Bob",
    "2",
    "Rex",
    "0",
    "Zoe",
    "0",
  ]);
  // Picking, and then shown an agent: with no row of theirs to pick in, picking is over.
  await app.press("label:Select");
  await app.press("label:pdf");
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  // Rex: nothing is ticked for it and it reads none, so the list says so and nothing is found.
  await app.press("role:menu >> label:Rex");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitFor("text:Rex has no skill");
  expect(app.count("label:release-notes")).toBe(0);
  expect(app.texts()).not.toContain("In your agents");
  expect(app.count("label:Select all")).toBe(0);
  // All the agents' again: the section is back, and not picking.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:All agents");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(app.count("label:Done")).toBe(0);
  expect(app.count("label:Select all")).toBe(0);
  // Rex again, to look at his empty list.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Rex");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitFor("text:Rex has no skill");
  // Nothing is counted where there is nothing.
  const rex = app.texts();
  expect(rex.slice(rex.indexOf("Skills"), rex.indexOf("Skills") + 2)).toEqual([
    "Skills",
    "Rex",
  ]);
  // Bob: one skill of the library is ticked for him, and he already reads `pdf`.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() => !app.shows("role:menu"));
  const bob = app.texts();
  expect(bob.slice(bob.indexOf("Skills"), bob.indexOf("Skills") + 3)).toEqual([
    "Skills",
    "1",
    "Bob",
  ]);
  expect(bob.slice(0, bob.indexOf("Discover"))).toContain("In your agents");
  expect(foundSays(app)[1]).toBe("1");
  // Every agent's again.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:All agents");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitUntil(
    () => app.texts()[app.texts().indexOf("Skills") + 2] === "All agents",
  );
});

test("on a phone the picker is a sheet from the bottom, titled, and every row is a finger's; picking has its bar there too", async () => {
  const app = await page({ width: 390 });
  await app.waitFor("label:Bring in");
  // `pdf`, the first: three already read it, two cannot be given it.
  await app.press("label:Bring in >> nth=0");
  await app.waitFor("id:menu-grabber");
  const reads = "Reads it in its own skills folder";
  expect(pickerSays(app, 12)).toEqual([
    "Who gets it",
    "Ada",
    reads,
    "Lin",
    reads,
    "Bob",
    reads,
    "Rex",
    "No skills folder for this runtime",
    "Zoe",
    "On another machine",
    "Bring in",
  ]);
  const menu = app.layout("role:menu")!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
  for (const name of ["Ada", "Lin", "Bob", "Rex", "Zoe", "Bring in"]) {
    const row = app.layout(`role:menu >> label:${name}`)!;
    expect(row.height).toBeGreaterThanOrEqual(control.touch);
    expect(row.x + row.width).toBeLessThanOrEqual(390);
    // Every row is where a finger reaches: inside the sheet, which is on the screen.
    expect(row.y).toBeGreaterThanOrEqual(0);
    expect(row.y + row.height).toBeLessThanOrEqual(844);
  }
  // The row that cannot be ticked takes no press; Close brings nothing in.
  expect(app.enabled("role:menu >> label:Rex")).toBe(false);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:menu-grabber"));
  expect(count(app, "skills.importSkill")).toBe(0);
  // Picking: its bar is inside the screen.
  await app.press("label:Select");
  expect(app.layout("label:Done")!.x).toBeGreaterThan(0);
  await app.press("label:Select all");
  await app.press("label:Bring in");
  await app.waitUntil(() => count(app, "skills.importSkill") === 2);
  await app.waitUntil(() => app.count("label:Done") === 0);
});

test("a new skill is made from its name and what it is for, and opens in the editor; a name taken is refused there", async () => {
  const app = await page();
  await app.press("label:New skill");
  await app.waitFor("role:dialog");
  await app.type("label:Name", "release-notes");
  await app.press("label:Make skill");
  await app.waitUntil(() =>
    app
      .texts()
      .some(
        (text) =>
          text.includes("release-notes") &&
          text.includes("already in the library"),
      ),
  );
  // Refused by the host, and said there.
  expect(count(app, "skills.create")).toBe(1);
  await app.clear("label:Name");
  await app.type("label:Name", "deploy-notes");
  await app.type("label:What it is for", "Write deploy notes");
  await app.press("label:Make skill");
  await app.waitUntil(() =>
    called(
      app,
      'skills.create {"name":"deploy-notes","description":"Write deploy notes"}',
    ),
  );
  // The editor opens on its file.
  await app.waitUntil(() => called(app, 'skills.read {"id":"s-deploy-notes"}'));
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  // Its row says it was made here.
  const texts = app.texts();
  const made = texts.indexOf("Made here");
  expect(texts.slice(made - 2, made + 1)).toEqual([
    "deploy-notes",
    "Write deploy notes",
    "Made here",
  ]);
});

test("the skill's folder lists its other files, read as they are; its own file opens in the editor", async () => {
  const app = await page();
  await openSkill(app, "release-notes");
  await app.waitUntil(
    () => app.count("id:skill-file-reference/notes.md") === 1,
  );
  await app.press("id:skill-file-SKILL.md");
  await app.waitUntil(() => called(app, 'skills.read {"id":"s-notes"}'));
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 1);
  await app.press("id:skill-file-reference/notes.md");
  await app.waitUntil(() =>
    called(app, 'skills.readFile {"id":"s-notes","path":"reference/notes.md"}'),
  );
  await app.waitUntil(
    () => app.value("label:reference/notes.md") === "# Notes\n\n- one\n",
  );
  // As tall as its text, to be read in. (The dialog's title says the path too.)
  expect(
    app.layout("label:reference/notes.md >> nth=1")!.height,
  ).toBeGreaterThanOrEqual(200);
  expect(app.texts()).toContain(
    "Read only: the skill's own file is the one that is edited",
  );
  await app.press("label:Done");
  await app.waitUntil(() => app.count("role:dialog") === 1);
});

test("every repository is looked at at once, and every waiting update brought in; one changed here waits, and is said", async () => {
  const app = await page();
  // An update waits for `deploy` from the start.
  await app.waitFor("text:1 with an update ready");
  await app.press("label:Check for updates");
  await app.waitUntil(() => called(app, "skills.checkUpdates {}"));
  await app.press("label:Update 1");
  await app.waitUntil(() => called(app, "skills.updateAll {}"));
  await app.waitFor(
    "text:deploy: it was changed in the library since it was fetched",
  );
  await app.waitFor(
    "text:Each of these is opened by pressing it, and updated from there",
  );
  // The update still waits, and its mark with it.
  expect(app.count("text:Update ready")).toBe(1);
});

test("Discover adds a skill skills.sh lists, and says of one the library already has", async () => {
  const app = await page();
  await app.waitUntil(() => app.count("label:Add") === 2);
  expect(app.texts()).toContain("251956 installs");
  await app.press("label:Add >> nth=1");
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"git","url":"vercel-labs/agent-browser","ref":null},"keys":["agent-browser"]}',
    ),
  );
  // In the library now: Discover says so instead of Add, and its row is there.
  await app.waitUntil(() => app.count("label:Added") === 1);
  await app.waitFor("label:agent-browser");
  await app.type("label:Search skills.sh", "pdf");
  await app.waitUntil(() => app.count("label:Add") === 1);
  expect(app.shows("label:agent-browser")).toBe(true);
});

test("under the pointer a row can be updated or removed without being opened", async () => {
  const app = await page();
  expect(app.count("id:skill-row-actions")).toBe(0);
  await app.hover("label:tidy");
  await app.waitFor("id:skill-row-actions");
  await app.press("id:skill-row-actions >> label:Remove skill");
  await app.waitFor("text:Remove tidy?");
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(count(app, "skills.remove")).toBe(0);
  // Changed here: updating opens the skill, where it asks before anything is replaced.
  await app.hover("label:deploy");
  await app.waitFor("id:skill-row-actions");
  await app.press("id:skill-row-actions >> label:Update");
  await app.waitFor("text:Check for updates");
  expect(app.count("role:dialog")).toBe(1);
  expect(count(app, "skills.applyUpdate")).toBe(0);
});

test("says the same in Chinese", async () => {
  const app = await page({ locale: "zh-CN" });
  for (const text of [
    "技能",
    "技能放在一处，勾上要用它的智能体，新会话就能读到",
    "本地文件夹",
    "acme/deploy-skill",
    "acme/tidy",
    "全部",
    "在这里改过",
    "有更新",
    "冲突",
    "副本",
    "文件夹不见了",
    "没有描述",
    "新建技能",
    "添加技能",
    "智能体自己就有的",
    "选择",
    "全部带进来",
    "全部 Agent",
    "发现",
    "添加",
  ])
    expect(app.texts()).toContain(text);
  // Who is ticked is the chips' own light here too.
  expect(lit(app, "id:skill-chip-s-deploy-ada")).toBe(true);
  expect(lit(app, "id:skill-chip-s-deploy-bob")).toBe(true);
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
