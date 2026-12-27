import { control } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// Settings › Skills: master-detail split view, selection switching, SKILL.md preview & editor
// (including unsaved-edit confirmation on dismiss), agent switches & rollback, placement conflict
// resolution, folder/git install, batch & per-skill updates, unified native sharing, Discover, and
// narrow-screen list -> detail -> Back preservation.

const fixture = "./fixtures/skill-library.tsx";

type App = Awaited<ReturnType<typeof open>>;
type Variant =
  | "full"
  | "empty"
  | "long"
  | "missing"
  | "no-places"
  | "check-failed"
  | "check-gone"
  | "stubborn"
  | "fail-write"
  | "read-race-fail";

async function page(
  options: {
    width?: number;
    variant?: Variant;
    locale?: "en-US" | "zh-CN";
  } = {},
) {
  const width = options.width ?? 1280;
  const app = await open(fixture, {
    platform: width < 600 ? undefined : "linux",
    width,
    height: width < 600 ? 844 : 900,
    locale: options.locale ?? "en-US",
    urlScheme: `yuki://fixture/${options.variant ?? "full"}`,
  });
  await app.waitFor(
    options.locale === "zh-CN" ? "label:添加技能" : "label:Add skill",
  );
  return app;
}

const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const called = (app: App, call: string) => calls(app).includes(call);
const count = (app: App, prefix: string) =>
  calls(app).filter((call) => call.startsWith(prefix)).length;

const add = "role:dialog >> label:Add skill";

const lit = (app: App, selector: string): boolean =>
  app.accessibility(selector)?.selected === true;
const sw = (app: App, selector: string): boolean =>
  String(app.accessibility(selector)?.checked) === "true";

async function selectSkill(app: App, id: string, where = "Where it is") {
  await app.press(`id:skill-row-${id}`);
  await app.waitFor(`text:${where}`);
}

test("wide split view shows compact skill rows on the left (~30%) and inline skill detail with SKILL.md preview on the right (~70%)", async () => {
  const app = await page();
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("# Release notes")),
  );

  const master = expectPresent(app.layout("id:library-master-pane"));
  const detail = expectPresent(app.layout("id:library-detail-pane"));
  expect(master.width).toBeGreaterThanOrEqual(360);
  expect(master.width).toBeLessThanOrEqual(420);
  expect(detail.x).toBeGreaterThanOrEqual(master.x + master.width);
  expect(detail.width).toBeGreaterThan(master.width * 2);

  expect(lit(app, "id:skill-row-s-notes")).toBe(true);
  expect(app.count("role:dialog")).toBe(0);
  expect(app.count("label:Add skill")).toBe(1);
  expect(app.count("label:New skill")).toBe(1);

  const texts = app.texts();
  expect(texts).toContain("Write release notes from the commits");
  expect(texts).toContain("/home/dev/skills/release-notes");
  expect(texts).toContain("Content");
  expect(texts).toContain("Enabled in 1 agent");

  // Copy SKILL.md copies its source text cleanly.
  await app.press("label:Copy SKILL.md");
  expect(app.clipboard()).toContain("# Release notes");

  // Clicking or using ArrowDown switches detail inline without stacking a dialog.
  await app.press("id:skill-row-s-deploy");
  await app.waitFor("text:Ship a service step by step");
  expect(lit(app, "id:skill-row-s-deploy")).toBe(true);
  expect(app.count("role:dialog")).toBe(0);
  expect(app.texts()).toContain("Changed here");
  expect(app.texts()).toContain("Update ready");

  await app.keyboard.press("ArrowDown");
  await app.waitFor("text:Tidy a repository before a release");
  expect(lit(app, "id:skill-row-s-tidy")).toBe(true);
});

test("agent switches and All chip save the whole list, explain blocked agents and shared folders, and roll back on failure", async () => {
  const app = await page();
  await app.waitFor("id:skill-chip-s-notes-ada");
  expect(sw(app, "id:skill-chip-s-notes-ada")).toBe(true);
  expect(sw(app, "id:skill-chip-s-notes-lin")).toBe(false);
  expect(sw(app, "id:skill-chip-s-notes-bob")).toBe(false);
  expect(app.accessibility("id:skill-chip-s-notes-rex")?.disabled).toBe(true);
  expect(app.accessibility("id:skill-chip-s-notes-zoe")?.disabled).toBe(true);

  const texts = app.texts();
  expect(texts).toContain("No skills folder for this runtime");
  expect(texts).toContain("On another machine");
  expect(texts).toContain(
    "Lin read it too. They share a skills folder with a ticked agent",
  );
  expect(texts).toContain(
    "New sessions of the ticked agents read it. Sessions already open do not",
  );

  await expect(app.press("id:skill-chip-s-notes-rex")).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(count(app, "skills.setAgents")).toBe(0);

  await app.press("id:skill-chip-s-notes-bob");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":["ada","bob"]}'),
  );
  await app.waitUntil(() => sw(app, "id:skill-chip-s-notes-bob"));
  expect(lit(app, "id:skill-chip-s-notes-all")).toBe(false);

  // All gives it to the three able agents (`ada`, `lin`, `bob`), leaving blocked ones out.
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    called(
      app,
      'skills.setAgents {"id":"s-notes","agents":["ada","lin","bob"]}',
    ),
  );
  await app.waitUntil(() => lit(app, "id:skill-chip-s-notes-all"));

  // Pressed again, All clears them all.
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-notes","agents":[]}'),
  );
  await app.waitUntil(() => !sw(app, "id:skill-chip-s-notes-ada"));

  // Write failure rolls back the switch immediately and shows the failure callout.
  const failing = await page({ variant: "fail-write" });
  await failing.waitFor("id:skill-chip-s-notes-bob");
  expect(sw(failing, "id:skill-chip-s-notes-bob")).toBe(false);
  await failing.press("id:skill-chip-s-notes-bob");
  await failing.waitFor("text:the skill's folder could not be linked");
  await failing.waitUntil(() => !sw(failing, "id:skill-chip-s-notes-bob"));
});

test("the detail pane shows placements and resolves conflicts for both agents and projects", async () => {
  const app = await page();
  await selectSkill(app, "s-deploy");
  const texts = app.texts();
  const where = texts.indexOf("Where it is");
  expect(texts.slice(where, where + 13)).toEqual([
    "Where it is",
    "Conflict",
    "Claude Code",
    "/home/dev/.claude/skills/deploy",
    "Ada",
    "A folder of that name is already there. Yuki did not put it",
    "Use the library's",
    "Keep what's there",
    "Copy",
    "Codex",
    "/home/dev/.codex/skills/deploy",
    "Bob",
    "A copy does not follow the source. It is written again when the skill is saved or updated",
  ]);
  const projects = texts.indexOf("Projects");
  expect(texts.slice(projects, projects + 7)).toEqual([
    "Projects",
    "Notes",
    "Kept as it was",
    "Codex",
    "/home/dev/notes/.yuki/skills/deploy",
    "What stands there was kept. Yuki's skill is not placed here",
    "Use the library's",
  ]);
  expect(count(app, "skills.resolve")).toBe(0);

  await app.press("label:Keep what's there");
  await app.waitUntil(() =>
    called(
      app,
      'skills.resolve {"id":"s-deploy","where":"user:claude","choice":"keep"}',
    ),
  );
  await app.waitFor("text:Kept as it was");
  expect(app.shows("label:Keep what's there")).toBe(false);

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
  expect(app.count("text:Linked")).toBe(2);
});

test("unplaced and missing-folder skills explain their state and disable editing when missing", async () => {
  const app = await page();
  await selectSkill(app, "s-tidy");
  expect(app.texts()).toContain("Not placed for any agent yet");
  expect(app.texts()).toContain("git@github.com:acme/tidy.git · skills/tidy");

  await selectSkill(app, "s-gone");
  const texts = app.texts();
  expect(texts).toContain(
    "Its folder is gone from disk. Add it again, or remove it here",
  );
  expect(texts).toContain(
    "The top of SKILL.md could not be read, so it goes by its folder's name and says nothing of itself",
  );
  expect(app.enabled("label:Edit")).toBe(false);
  expect(texts).toContain("Could not be placed");
  expect(texts).toContain(
    "EACCES: permission denied, mkdir '/home/dev/.claude/skills'",
  );
  expect(app.enabled("label:Remove")).toBe(true);
});

test("skills are added from local folders and git repositories, selecting the new skill in detail", async () => {
  const app = await page();
  await app.press("label:Add skill");
  const where = "label:Where to look";
  await app.waitFor(where);
  expect(app.enabled(add)).toBe(false);

  await app.press("label:Choose folder");
  await app.waitFor("label:skills");
  expect(app.texts()).toContain("Copies into Yuki · ~");
  await app.press("label:skills");
  await app.wait(300);
  await app.waitFor("label:release-notes");
  await app.press("label:notes.md");
  await app.waitFor("text:A file is not a folder of a skill");
  await app.press("label:Choose folder");
  await app.waitUntil(() => app.value(where) === "/home/dev/skills");
  await app.press("label:Find");
  await app.waitUntil(() =>
    called(app, 'skills.probe {"where":"/home/dev/skills"}'),
  );
  await app.waitFor("text:Already in the library");
  expect(app.enabled(add)).toBe(false);

  await app.clear(where);
  await app.type(where, "/home/dev/skills/new-one");
  await app.press("label:Find");
  await app.waitFor("text:1 found in /home/dev/skills/new-one");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"folder","path":"/home/dev/skills/new-one"},"keys":[""]}',
    ),
  );
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:skill-row-s-new-one")).toBe(true);
  expect(app.texts()).toContain("/home/dev/skills/new-one");

  // Git repository install.
  await app.press("label:Add skill");
  await app.type(where, "https://github.com/acme/kit.git");
  await app.press("label:Find");
  await app.waitFor("text:1 found in acme/kit");
  await app.press(add);
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"git","url":"https://github.com/acme/kit.git","ref":null},"keys":["kit"]}',
    ),
  );
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:skill-row-s-kit")).toBe(true);
});

test("no-places omits the folder browser, and probe refusals stay inside the dialog", async () => {
  const noPlaces = await page({ variant: "no-places" });
  await noPlaces.press("label:Add skill");
  await noPlaces.waitFor("label:Where to look");
  expect(noPlaces.shows("label:Choose folder")).toBe(false);
  await noPlaces.press("label:Cancel");

  const app = await page();
  await app.press("label:Add skill");
  const where = "label:Where to look";
  await app.type(where, "/home/dev/skills/no-skill");
  await app.press("label:Find");
  await app.waitUntil(() =>
    app.texts().includes("/home/dev/skills/no-skill has no SKILL.md"),
  );
  await app.clear(where);
  await app.type(where, "not-an-address");
  await app.press("label:Find");
  await app.waitFor("text:That is not a git address");
  await app.clear(where);
  await app.type(where, "https://github.com/acme/fails");
  await app.press("label:Find");
  await app.waitFor("text:Git could not fetch it");
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
});

test("SKILL.md is edited, updates the inline preview on save, refuses duplicate names, and guards unsaved edits on Escape", async () => {
  const app = await page();
  await app.waitFor("label:Edit");
  await app.press("label:Edit");
  await app.waitFor("role:dialog");
  const file =
    "---\nname: release-notes\ndescription: Write release notes\n---\n\n# Release notes\n\nList the commits.";
  const editor = "role:dialog >> label:Edit SKILL.md";
  await app.waitUntil(() => app.value(editor) === file);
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

  // Keyboard shortcut mod+s saves too; the Save button names that key, as Linux writes it.
  expect(app.shows("text:Ctrl+S")).toBe(true);
  await app.type(editor, " More.");
  await app.keyboard.press("mod+s");
  await app.waitUntil(() =>
    called(
      app,
      `skills.save ${JSON.stringify({ id: "s-notes", text: `${file} Thanks. More.` })}`,
    ),
  );
  await app.waitUntil(() => !app.enabled("label:Save"));

  // Refused save keeps typed text; Escape while dirty asks before discarding!
  await app.clear(editor);
  await app.type(editor, "---\nname: deploy\n---\nMine now.");
  await app.press("label:Save");
  await app.waitFor("text:A skill named deploy already exists");
  expect(app.value(editor)).toBe("---\nname: deploy\n---\nMine now.");

  await app.keyboard.press("escape");
  await app.waitFor("text:Discard unsaved changes?");
  await app.press("role:dialog >> nth=1 >> label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 1);
  expect(app.value(editor)).toBe("---\nname: deploy\n---\nMine now.");

  await app.keyboard.press("escape");
  await app.waitFor("text:Discard unsaved changes?");
  await app.press("label:Discard");
  await app.waitUntil(() => app.count("role:dialog") === 0);

  // Detail preview reflects the saved text and "Changed here" mark.
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Thanks. More.")),
  );
  expect(app.texts()).toContain("Changed here");
});

test("git skills check and apply updates, asking first when changed in the library", async () => {
  const app = await page();
  await selectSkill(app, "s-deploy");
  expect(app.texts()).toContain("An update is ready");
  expect(app.texts()).toContain("· a1b2c3d");

  await app.press("label:Update");
  await app.waitFor("text:Replace the copy changed here?");
  expect(count(app, "skills.applyUpdate")).toBe(0);
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("text:Replace the copy changed here?"));

  await app.press("label:Update");
  await app.waitFor("text:Replace the copy changed here?");
  await app.press("role:dialog >> label:Update");
  await app.waitUntil(() =>
    called(app, 'skills.applyUpdate {"id":"s-deploy","replaceEdited":true}'),
  );
  await app.waitFor("text:Up to date");
  expect(app.shows("label:Update")).toBe(false);
  expect(app.shows("text:Changed here")).toBe(false);

  // Unedited git skill updates immediately without confirmation.
  const other = await page();
  await selectSkill(other, "s-tidy");
  expect(other.texts()).toContain("Up to date");
  await other.press("label:Check");
  await other.waitUntil(() =>
    called(other, 'skills.checkUpdate {"id":"s-tidy"}'),
  );
  await other.waitFor("text:An update is ready");
  await other.press("label:Update");
  await other.waitUntil(() =>
    called(other, 'skills.applyUpdate {"id":"s-tidy"}'),
  );

  // Check failures and gone skills.
  const failed = await page({ variant: "check-failed" });
  await selectSkill(failed, "s-tidy");
  await failed.press("label:Check");
  await failed.waitFor("text:The check failed");
  expect(failed.texts()).toContain(
    "· fatal: could not resolve host github.com",
  );

  const gone = await page({ variant: "check-gone" });
  await selectSkill(gone, "s-deploy");
  await gone.press("label:Check");
  await gone.waitFor("text:It is no longer in the repository");
});

test("removing a skill asks first and moves selection to the adjacent skill", async () => {
  const app = await page();
  await selectSkill(app, "s-tidy");
  await app.press("label:Remove");
  await app.waitFor("text:Remove tidy?");
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("text:Remove tidy?"));
  expect(count(app, "skills.remove")).toBe(0);

  await app.press("label:Remove");
  await app.waitFor("text:Remove tidy?");
  await app.press("label:Remove skill");
  await app.waitUntil(() => called(app, 'skills.remove {"id":"s-tidy"}'));
  await app.waitUntil(() => !app.shows("id:skill-row-s-tidy"));
  // Neighbor (`old-notes`, after `tidy`) becomes selected automatically.
  expect(lit(app, "id:skill-row-s-gone")).toBe(true);
});

test("empty, batch-update, folder files, new skill, Discover, and load-error states work end to end", async () => {
  const empty = await page({ variant: "empty" });
  expect(empty.texts()).toContain("No skills yet");
  expect(empty.enabled("label:Add skill")).toBe(true);

  const missing = await page({ variant: "missing" });
  await missing.waitFor("text:Skills didn't load");
  expect(missing.texts()).toContain("This host doesn't have it.");

  const app = await page();
  // Batch update bar in list header.
  await app.waitFor("text:1 with an update ready");
  await app.press("label:Check for updates");
  await app.waitUntil(() => called(app, "skills.checkUpdates {}"));
  await app.press("label:Update 1");
  await app.waitUntil(() => called(app, "skills.updateAll {}"));
  await app.waitFor(
    "text:deploy: it was changed in the library since it was fetched",
  );

  // Folder file viewer.
  await app.waitUntil(
    () => app.count("id:skill-file-reference/notes.md") === 1,
  );
  await app.press("id:skill-file-reference/notes.md");
  await app.waitUntil(
    () => app.value("label:reference/notes.md") === "# Notes\n\n- one\n",
  );
  await app.press("label:Done");
  await app.waitUntil(() => app.count("role:dialog") === 0);

  // New skill dialog creates and selects the skill, opening the editor.
  await app.press("label:New skill");
  await app.waitFor("role:dialog");
  await app.type("label:Name", "deploy-notes");
  await app.type("label:What it is for", "Write deploy notes");
  await app.press("label:Make skill");
  await app.waitUntil(() =>
    called(
      app,
      'skills.create {"name":"deploy-notes","description":"Write deploy notes"}',
    ),
  );
  await app.waitUntil(() => called(app, 'skills.read {"id":"s-deploy-notes"}'));
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:skill-row-s-deploy-notes")).toBe(true);

  // Discover installs from skills.sh and selects the installed skill.
  await app.press("label:Discover");
  await app.waitUntil(() => app.count("label:Add") === 1);
  await app.press("label:Add >> nth=0");
  await app.waitUntil(() =>
    called(
      app,
      'skills.install {"from":{"kind":"git","url":"vercel-labs/agent-browser","ref":null},"keys":["agent-browser"]}',
    ),
  );
  await app.waitFor("id:skill-row-s-agent-browser");
  expect(lit(app, "id:skill-row-s-agent-browser")).toBe(true);
});

test("unified single list merges native & ~/.agents/skills with lightweight active icons + on-demand share popover, protects originals, and supports batch sharing and agent filtering", async () => {
  const app = await page();
  await app.waitFor("id:skill-row-native:lint");

  // Single unified list: no "In your agents", no "Bring in", no "Bring all in".
  const texts = app.texts();
  expect(texts).not.toContain("In your agents");
  expect(texts).not.toContain("Bring in");
  expect(texts).not.toContain("Bring all in");

  // Row shows only active runtime icons at rest, with zero popover checkboxes mounted until opened.
  expect(app.accessibility("id:skill-row-share-native:pdf")?.name).toBe(
    "Ada, Lin, Bob",
  );
  expect(app.accessibility("id:skill-row-share-native:lint")?.name).toBe("Bob");
  expect(app.count("id:skill-row-share-opt-native:lint-ada")).toBe(0);

  // Open on-demand share popover for `lint` (`~/.agents/skills`): Bob is checked (shared folder), Ada unchecked, Rex disabled.
  await app.press("id:skill-row-share-native:lint");
  await app.waitFor("id:skill-row-share-opt-native:lint-ada");
  expect(sw(app, "id:skill-row-share-opt-native:lint-bob")).toBe(true);
  expect(sw(app, "id:skill-row-share-opt-native:lint-ada")).toBe(false);
  expect(
    app.accessibility("id:skill-row-share-opt-native:lint-rex")?.disabled,
  ).toBe(true);

  // Clicking the shared-folder option (Bob) explains why it isn't removed; clicking Ada directly shares via symlink!
  await app.press("id:skill-row-share-opt-native:lint-bob");
  await app.waitFor("text:Bob reads this directly from ~/.agents/skills");
  expect(count(app, "skills.setAgents")).toBe(0);

  await app.press("id:skill-row-share-opt-native:lint-ada");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"native:lint","agents":["bob","ada"]}'),
  );
  await app.waitUntil(() => sw(app, "id:skill-row-share-opt-native:lint-ada"));
  await app.keyboard.press("escape");

  // Clicking the native skill row opens its SKILL.md preview inline and hides destructive Remove.
  await app.press("id:skill-row-native:pdf");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("# PDF reader")),
  );
  expect(app.texts()).toContain("Original");
  expect(app.count("label:Remove…")).toBe(0);

  // Batch mode shares selected skills to a target runtime.
  await app.press("label:Batch");
  await app.waitFor("label:Select all");
  await app.press("id:skill-row-s-tidy");
  await app.waitFor("text:1 selected");
  await app.press("label:Share to");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Ada");
  await app.waitUntil(() =>
    called(app, 'skills.setAgents {"id":"s-tidy","agents":["ada"]}'),
  );
  await app.waitFor("text:Shared 1 items with Ada");
  await app.press("label:Done");

  // Agent filter lists counts across the unified list.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Rex");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitFor("text:Rex has no skill");
});

test("long Skills lists progressively fold past 15 rows, expand/collapse cleanly, and bypass fold when searching", async () => {
  const app = await page({ variant: "long", locale: "zh-CN" });
  await app.waitFor("id:library-fold-toggle");
  expect(app.shows("id:skill-row-s-0")).toBe(true);
  expect(app.shows("id:skill-row-s-14")).toBe(true);
  expect(app.shows("id:skill-row-s-15")).toBe(false);
  expect(app.texts()).toContain("显示其余 10 个");

  await app.type("label:搜索技能", "skill-22");
  await app.waitFor("id:skill-row-s-21");
  expect(app.shows("id:library-fold-toggle")).toBe(false);

  await app.clear("label:搜索技能");
  await app.waitFor("id:library-fold-toggle");
  await app.press("id:library-fold-toggle");
  await app.waitFor("id:skill-row-s-24");
  expect(app.texts()).toContain("收起");
  await app.press("id:library-fold-toggle");
  await app.waitUntil(() => !app.shows("id:skill-row-s-24"));
  app.dispose();
});

test("narrow screen and Chinese navigate list -> detail -> file viewer -> Back while preserving selection, search, and scroll", async () => {
  // Long list verifies scroll offset preservation on narrow screens across push -> Back.
  const longApp = await page({ width: 390, variant: "long" });
  expect(longApp.shows("id:library-detail-pane")).toBe(false);
  await longApp.waitFor("id:library-fold-toggle");
  await longApp.press("id:library-fold-toggle");
  await longApp.waitFor("id:skill-row-s-24");
  await longApp.scroll("id:skills-list-scroll", 400);
  const beforeOffset =
    expectPresent(longApp.layout("id:skill-row-s-15")).y -
    expectPresent(longApp.layout("id:skills-list-scroll")).y;
  await longApp.press("id:skill-row-s-15");
  await longApp.waitFor("id:library-detail-pane");
  await longApp.press("label:Back");
  await longApp.waitUntil(() => !longApp.shows("id:library-detail-pane"));
  expect(lit(longApp, "id:skill-row-s-15")).toBe(true);
  const afterOffset =
    expectPresent(longApp.layout("id:skill-row-s-15")).y -
    expectPresent(longApp.layout("id:skills-list-scroll")).y;
  expect(Math.abs(afterOffset - beforeOffset)).toBe(0);
  longApp.dispose();

  const app = await page({ width: 390 });
  expect(app.shows("id:library-detail-pane")).toBe(false);
  await app.press("id:skill-row-s-deploy");
  await app.waitFor("id:library-detail-pane");
  expect(app.count("label:Edit")).toBe(1);
  expect(app.texts()).toContain(
    "A folder of that name is already there. Yuki did not put it",
  );

  // Back returns to list with selection preserved.
  await app.press("label:Back");
  await app.waitUntil(() => !app.shows("id:library-detail-pane"));
  expect(lit(app, "id:skill-row-s-deploy")).toBe(true);

  // Open release-notes, read a secondary file on a full-screen page, then return to list with search preserved.
  await app.type("label:Search skills", "release");
  await app.waitUntil(() => !app.shows("id:skill-row-s-deploy"));
  await app.press("id:skill-row-s-notes");
  await app.waitFor("text:Where it is");
  await app.waitUntil(
    () => app.count("id:skill-file-reference/notes.md") === 1,
  );
  await app.press("id:skill-file-reference/notes.md");
  await app.waitUntil(
    () => app.value("label:reference/notes.md") === "# Notes\n\n- one\n",
  );
  const reader = expectPresent(app.layout("label:reference/notes.md >> nth=0"));
  expect(reader.width).toBe(390);
  await app.press("label:Done");
  await app.waitUntil(() => app.count("label:Done") === 0);
  await app.press("label:Back");
  await app.waitUntil(() => !app.shows("id:library-detail-pane"));
  expect(app.value("label:Search skills")).toBe("release");
  expect(lit(app, "id:skill-row-s-notes")).toBe(true);

  // Chinese localization on phone: unified list, on-demand share popover without pushing detail, no Bring in copy.
  const zh = await page({ width: 390, locale: "zh-CN" });
  for (const text of ["技能", "冲突", "有更新", "文件夹不见了", "批量"]) {
    expect(zh.texts()).toContain(text);
  }
  for (const gone of ["带进来", "全部带进来", "智能体自己就有的"]) {
    expect(zh.texts()).not.toContain(gone);
  }
  await zh.waitFor("id:skill-row-share-native:lint");
  await zh.press("id:skill-row-share-native:lint");
  await zh.waitFor("id:skill-row-share-opt-native:lint-ada");
  await zh.press("id:skill-row-share-opt-native:lint-ada");
  await zh.waitUntil(() =>
    called(zh, 'skills.setAgents {"id":"native:lint","agents":["bob","ada"]}'),
  );
  expect(zh.shows("id:library-detail-pane")).toBe(false);

  // Tablet layout (900px) renders master-detail side by side with on-demand share popover.
  const tablet = await page({ width: 900 });
  await tablet.waitFor("id:library-detail-pane");
  expect(tablet.texts()).not.toContain("In your agents");
  expect(tablet.texts()).not.toContain("Bring in");
  const listBox = expectPresent(tablet.layout("id:skills-list-scroll"));
  const detailBox = expectPresent(tablet.layout("id:library-detail-pane"));
  expect(detailBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width - 2);
  expect(detailBox.x + detailBox.width).toBeLessThanOrEqual(900);
  await tablet.press("id:skill-row-share-native:lint");
  await tablet.waitFor("id:skill-row-share-opt-native:lint-ada");
  await tablet.press("id:skill-row-share-opt-native:lint-ada");
  await tablet.waitUntil(() =>
    called(
      tablet,
      'skills.setAgents {"id":"native:lint","agents":["bob","ada"]}',
    ),
  );
  tablet.dispose();
});

test("skills.read discards out-of-order responses and surfaces read failures instead of empty state", async () => {
  const app = await page({ variant: "read-race-fail" });
  // Initial selection starts a slow read for s-notes (150ms); switch to s-deploy immediately (which fails) and then s-tidy.
  await app.press("id:skill-row-s-deploy");
  await app.waitFor("text:Could not read SKILL.md from disk");
  expect(app.texts()).not.toContain("No description");
  // Even after s-notes' 150ms slow read resolves, s-deploy's error state is not overwritten by stale s-notes text.
  await app.wait(220);
  expect(app.texts().join("\n")).not.toContain("# Release notes");
  expect(app.texts()).toContain("Could not read SKILL.md from disk");

  // Switching to a readable skill clears the error and shows its content.
  await app.press("id:skill-row-s-tidy");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("name: tidy")),
  );
  expect(app.texts()).not.toContain("Could not read SKILL.md from disk");
});
