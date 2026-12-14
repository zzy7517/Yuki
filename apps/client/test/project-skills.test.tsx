import { expect, open, test } from "nsh/test";

// A project's page lists the skills it is given from the host's library, each with how it stands
// in the project's folder and the choice where something else stands in the way; one more is
// picked from the library, and a quiet Remove takes one away. For a project on another machine,
// or on a host with no library, one line says so and there is no button.

const fixture = "./fixtures/project-detail.tsx";

type App = Awaited<ReturnType<typeof open>>;

/** Opens a project's page from the list, as the user does. */
async function projectPage(
  storage: Record<string, string>,
  name = "Notes",
  width = 1280,
) {
  const app = await open(fixture, {
    platform: width < 600 ? undefined : "linux",
    width,
    height: 800,
    locale: "en-US",
    storage,
  });
  await app.waitFor(`label:${name}`);
  await app.press(`label:${name}`);
  await app.waitFor("text:Properties");
  return app;
}

/** The calls made so far, each as the fixture writes it. */
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const called = (app: App, call: string) => calls(app).includes(call);
/** The texts of the Skills section, from its name to the next section's. */
const section = (app: App) => {
  const texts = app.texts();
  const from = texts.lastIndexOf("Skills");
  return texts.slice(from, texts.indexOf("Properties", from));
};

test("the page lists the skills a project is given and how each stands in its folder, right after the description", async () => {
  const app = await projectPage({ skills: "yes" });
  // Nothing was asked of the host for it.
  expect(calls(app).some((call) => call.startsWith("skills."))).toBe(false);
  // Each row: the skill's name, a quiet way to take it away, and how it stands in the folder.
  expect(section(app)).toEqual([
    "Skills",
    "deploy",
    "Remove",
    "Linked",
    "Claude Code",
    "release-notes",
    "Remove",
    "Conflict",
    "Claude Code",
    "A folder of that name is already there. Yuki did not put it",
    "Use the library's",
    "Keep what's there",
    "Add skill",
  ]);
  // On the rail the folder itself is not drawn: the skill's dialog in Settings says it.
  expect(app.texts().includes("/home/dev/notes/.yuki/skills/deploy")).toBe(
    false,
  );
});

test("the choice where something else stands in the way goes back with the placement's own key", async () => {
  const app = await projectPage({ skills: "yes" });
  await app.press("label:Use the library's");
  await app.waitUntil(() =>
    called(
      app,
      'skills.resolve {"id":"s-notes","where":"project:p-notes:claude","choice":"library"}',
    ),
  );
  // Placed now: the conflict and its two choices are gone.
  await app.waitUntil(
    () =>
      !app.shows(
        "text:A folder of that name is already there. Yuki did not put it",
      ),
  );
  expect(app.count("label:Use the library's")).toBe(0);
  expect(app.count("text:Linked")).toBe(2);
});

test("one more skill is picked from those the library has and the project is not given yet", async () => {
  const app = await projectPage({ skills: "yes" });
  await app.press("label:Add skill");
  await app.waitFor("text:Add a skill to Notes");
  // Only what is not given yet.
  expect(app.shows("label:tidy")).toBe(true);
  expect(app.shows("label:deploy")).toBe(false);
  expect(app.count("label:Add skill")).toBe(1);
  await app.press("label:tidy");
  await app.waitUntil(() =>
    called(app, 'skills.addToProject {"projectId":"p-notes","id":"s-tidy"}'),
  );
  // The picker closes, and the row is there.
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.count("label:Add skill")).toBe(1);
  // The new one is last, placed.
  expect(section(app).slice(-5)).toEqual([
    "tidy",
    "Remove",
    "Linked",
    "Claude Code",
    "Add skill",
  ]);
  // Everything given: the picker says so.
  await app.press("label:Add skill");
  await app.waitFor("text:Every skill of the library is already given");
  await app.press("label:Close");
});

test("a quiet Remove takes a skill from the project without asking, and nothing else", async () => {
  const app = await projectPage({ skills: "yes" });
  await app.press("label:Remove deploy from this project");
  await app.waitUntil(() =>
    called(
      app,
      'skills.removeFromProject {"projectId":"p-notes","id":"s-deploy"}',
    ),
  );
  await app.waitUntil(
    () => !app.shows("label:Remove deploy from this project"),
  );
  // No confirmation stood in the way: the library keeps the skill, and the row is gone.
  expect(app.count("role:dialog")).toBe(0);
  expect(app.shows("label:Remove release-notes from this project")).toBe(true);
  expect(calls(app).some((call) => call.startsWith("skills.remove {"))).toBe(
    false,
  );
});

test("a project on another machine has its skills given there: one line says so, and there is no button", async () => {
  const app = await projectPage({ runs: "yes", skills: "yes" }, "Lab site");
  await app.waitFor("text:Skills are given to projects on this computer only");
  expect(app.count("label:Add skill")).toBe(0);
  expect(app.shows("label:Use the library's")).toBe(false);
});

test("on a host with no library the section says so, and has no button", async () => {
  const app = await projectPage({});
  await app.waitFor("text:This host has no skill library");
  expect(app.count("label:Add skill")).toBe(0);
  // Nothing of the library is asked of a host that has none.
  expect(app.shows("text:No skills given yet")).toBe(false);
});

test("the section folds like its neighbours, and on a phone it is in the Overview tab", async () => {
  for (const width of [1280, 390]) {
    const app = await projectPage({ skills: "yes" }, "Notes", width);
    expect(app.texts()).toContain(
      "A folder of that name is already there. Yuki did not put it",
    );
    // Folded, its rows are not drawn; the section's name stays.
    await app.press("label:Skills");
    await app.waitUntil(
      () =>
        !app.shows(
          "text:A folder of that name is already there. Yuki did not put it",
        ),
    );
    expect(app.shows("label:Add skill")).toBe(false);
    expect(app.texts()).toContain("Skills");
    await app.press("label:Skills");
    await app.waitFor("label:Add skill");
    expect(app.texts()).toContain(
      "A folder of that name is already there. Yuki did not put it",
    );
  }
});
