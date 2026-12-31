import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/add-project.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls so far, each its own line as the fixture writes them. */
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const count = (app: App, name: string) =>
  lines(app).filter((line) => line.startsWith(`${name} `)).length;
const args = (app: App, name: string) => {
  const line = lines(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const added = (app: App) =>
  lines(app)
    .find((line) => line.startsWith("Added: "))
    ?.slice(7) ?? "";

async function page(urlScheme?: string, options: { clock?: {} } = {}) {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    urlScheme: urlScheme ?? "yuki://fixture/steps",
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor("label:Add project");
  return app;
}
/** The dialog on its clone step, from the menu (no way back to the start). */
async function clone(urlScheme?: string) {
  const app = await page(urlScheme);
  await app.press("label:Add project");
  await app.press("label:Clone from URL…");
  await app.waitFor("label:Git URL");
  return app;
}
/** The dialog on its clone step, from the start (with a Back). */
async function cloneFromStart() {
  // Keep the clone in progress until Back cancels it, even on slow CI machines.
  const app = await page("yuki://fixture/steps-clone-slow");
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Clone from URL…");
  await app.waitFor("label:Git URL");
  return app;
}
/** The dialog on its create step, from the start. */
async function create(urlScheme?: string) {
  const app = await page(urlScheme);
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Create new project…");
  await app.waitFor("label:Name");
  return app;
}

test("empty project fields explain a submit and clear the error on edit", async () => {
  const cloneApp = await clone();
  const url = "label:Git URL";
  const missingUrl = "text:Enter the repository URL.";
  expect(cloneApp.shows(missingUrl)).toBe(false);
  await cloneApp.submit(url);
  await cloneApp.waitFor(missingUrl);
  expect(count(cloneApp, "places.clone")).toBe(0);
  await cloneApp.type(url, "https://example.com/sample.git");
  expect(cloneApp.shows(missingUrl)).toBe(false);

  const createApp = await create();
  const name = "label:Name";
  const missingName = "text:The project needs a name.";
  expect(createApp.shows(missingName)).toBe(false);
  await createApp.submit(name);
  await createApp.waitFor(missingName);
  expect(count(createApp, "projects.createFresh")).toBe(0);
  await createApp.type(name, "sample");
  expect(createApp.shows(missingName)).toBe(false);
});

test("cloning asks for the URL and where it goes, which is where the machine keeps clones by default", async () => {
  const app = await clone();
  const shown = app.texts().join("\n");
  expect(shown).toContain("Enter the Git URL and choose where to clone it");
  expect(app.value("label:Parent folder")).toBe("/home/dev/clones");
  expect(app.enabled("label:Clone repository")).toBe(false);
  expect(app.shows("label:Folder name")).toBe(false);
  // Nothing is a folder name until the one the repository would have is taken.
  await app.type("label:Git URL", "https://example.com/user/repo.git");
  expect(app.enabled("label:Clone repository")).toBe(true);
  await app.press("label:Clone repository");
  // Asked of the machine first, then started; its progress is drawn under the button.
  await app.waitUntil(() => count(app, "places.clone") === 1);
  expect(args(app, "places.resolve")).toEqual({
    path: "/home/dev/clones/repo",
  });
  expect(args(app, "places.clone")).toEqual({
    url: "https://example.com/user/repo.git",
    parent: "/home/dev/clones",
  });
  await app.waitUntil(() => app.texts().includes("Counting objects"));
  expect(app.texts()).toContain("45%");
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added");
  expect(app.texts()).toContain("Repo");
  expect(args(app, "projects.add")).toEqual({ path: "/home/dev/clones/repo" });
  await app.waitUntil(() => added(app) === "p-local-repo");
  await app.waitUntil(() => !app.shows("label:Git URL"));
});

test("a folder already where the clone would go is a folder name to fill before anything is cloned", async () => {
  const app = await clone();
  await app.type("label:Git URL", "https://example.com/user/alpha.git");
  await app.clear("label:Parent folder");
  await app.type("label:Parent folder", "~/projects");
  await app.press("label:Clone repository");
  await app.waitFor("label:Folder name");
  expect(app.value("label:Folder name")).toBe("alpha-2");
  expect(
    app
      .texts()
      .some((text) =>
        text.startsWith(
          "alpha already exists in this folder, so this clone needs its own folder.",
        ),
      ),
  ).toBe(true);
  expect(count(app, "places.clone")).toBe(0);
  await app.press("label:Clone repository");
  await app.waitUntil(() => count(app, "places.clone") === 1);
  expect(args(app, "places.clone")).toEqual({
    url: "https://example.com/user/alpha.git",
    // The parent as typed: the machine reads `~` itself.
    parent: "~/projects",
    name: "alpha-2",
  });
});

test("a clone that finds its folder taken is said, and the folder name is asked for then", async () => {
  const app = await clone("yuki://fixture/steps-clone-exists");
  await app.type("label:Git URL", "https://example.com/user/repo.git");
  await app.press("label:Clone repository");
  await app.waitFor("label:Folder name");
  expect(app.value("label:Folder name")).toBe("repo-2");
  await app.press("label:Clone repository");
  await app.waitUntil(() => count(app, "places.clone") === 2);
  expect(args(app, "places.clone").name).toBe("repo-2");
});

test("a clone that fails says why in a line above the button, with what to do about the three a person can act on", async () => {
  const key = await clone("yuki://fixture/steps-clone-key");
  await key.type("label:Git URL", "git@example.com:user/repo.git");
  await key.press("label:Clone repository");
  await key.waitUntil(() =>
    key.texts().some((text) => text.startsWith("A passphrase-protected key")),
  );
  expect(
    key.texts().some((text) => text.includes("Permission denied (publickey)")),
  ).toBe(true);
  expect(key.shows("label:Git URL")).toBe(true);

  const auth = await clone("yuki://fixture/steps-clone-auth");
  await auth.type("label:Git URL", "https://example.com/user/repo.git");
  await auth.press("label:Clone repository");
  await auth.waitUntil(() =>
    auth.texts().some((text) => text.startsWith("Git could not authenticate")),
  );
  expect(
    auth.texts().some((text) => text.includes("authentication failed")),
  ).toBe(true);
});

test("Clone repository is closed from the press, while the machine is asked whether the folder is taken, and says it is cloning only once that has lasted a moment", async () => {
  const app = await page("yuki://fixture/steps-resolve-slow", { clock: {} });
  await app.press("label:Add project");
  await app.press("label:Clone from URL…");
  await app.waitFor("label:Git URL");
  await app.type("label:Git URL", "https://example.com/user/repo.git");
  const button = "label:Clone repository";
  expect(app.enabled(button)).toBe(true);
  await app.press(button);
  await app.waitUntil(() => count(app, "places.resolve") === 1);
  // While the machine is asked: nothing to press, and nothing said.
  await expectPresent(app.clock).runFor(20);
  expect(app.enabled(button)).toBe(false);
  expect(app.shows("label:Cloning…")).toBe(false);
  await expect(app.press(button)).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(count(app, "places.clone")).toBe(0);
  // The machine answered: the clone is started, and said to be only once it has lasted a
  // moment; a press meanwhile is taken and does nothing.
  await app.waitUntil(() => count(app, "places.clone") === 1);
  expect(app.shows("label:Cloning…")).toBe(false);
  await app.press(button);
  expect(count(app, "places.clone")).toBe(1);
  await expectPresent(app.clock).runFor(350);
  expect(app.shows("label:Cloning…")).toBe(true);
});

test("Back while a clone runs stops it and returns to the start; the X and Escape wait for it", async () => {
  const app = await cloneFromStart();
  await app.type("label:Git URL", "https://example.com/user/slow.git");
  await app.press("label:Clone repository");
  await app.waitUntil(() =>
    app.texts().some((text) => text === "Receiving objects"),
  );
  expect(app.shows("label:Back")).toBe(true);
  await app.keyboard.press("escape");
  await app.wait(200);
  expect(app.shows("label:Git URL")).toBe(true);
  await app.press("label:Back");
  await app.waitUntil(() => count(app, "places.cancelClone") === 1);
  expect(args(app, "places.cancelClone")).toEqual({ cloneId: "c1" });
  await app.waitFor("text:Other ways to add");
  expect(count(app, "projects.add")).toBe(0);
});

test("the folder a clone goes into can be browsed to", async () => {
  const app = await clone();
  await app.type("label:Git URL", "https://example.com/user/repo.git");
  await app.press("label:Choose folder");
  // It opens where the clone would go; home is a button away.
  await app.waitFor("text:Empty directory");
  expect(app.shows("label:Choose folder")).toBe(true);
  await app.press("label:Home");
  await app.waitFor("label:work");
  await app.press("label:work");
  await app.wait(300);
  await app.waitFor("label:monorepo");
  await app.press("label:Choose folder");
  await app.waitFor("label:Git URL");
  expect(app.value("label:Parent folder")).toBe("/home/dev/work");
  expect(app.value("label:Git URL")).toBe("https://example.com/user/repo.git");
});

test("a new project is named first, and made where the machine keeps clones unless another folder is chosen", async () => {
  const app = await create();
  await app.waitFor("text:Git repository in ~/clones");
  expect(app.texts()).toContain("Name it and choose where its folder is made");
  expect(app.enabled("label:Create project")).toBe(false);
  // The fold over the location is closed on this computer; the line under it says where it will be.
  await app.type("label:Name", "my-app");
  // The fold's head says where it will be; nothing is repeated under it.
  await app.waitUntil(() =>
    app.texts().includes("Git repository in ~/clones/my-app"),
  );
  expect(app.enabled("label:Create project")).toBe(true);
  await app.press("label:Create project");
  await app.waitUntil(() => count(app, "projects.createFresh") === 1);
  expect(args(app, "projects.createFresh")).toEqual({
    parent: "/home/dev/clones",
    name: "my-app",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added");
  expect(app.texts()).toContain("My-app");
  await app.waitUntil(() => added(app) === "p-local-my-app");
});

test("the location opens to be typed or browsed, and a folder that is none says so", async () => {
  const app = await create();
  await app.press("label:Location");
  await app.waitFor("label:Choose folder");
  await app.type("label:Name", "my-app");
  await app.clear("label:Location");
  await app.type("label:Location", "/nowhere");
  await app.waitUntil(() => app.texts().includes("/nowhere isn't a directory"));
  expect(app.enabled("label:Create project")).toBe(false);
  await app.press("label:Choose folder");
  await app.waitFor("text:/nowhere doesn't exist");
  await app.press("label:Home");
  await app.waitFor("label:work");
  await app.press("label:work");
  await app.wait(300);
  await app.press("label:Choose folder");
  await app.waitUntil(() => app.value("label:Location") === "/home/dev/work");
  await app.waitUntil(() => app.texts().includes("~/work/my-app"));
  await app.press("label:Create project");
  await app.waitUntil(() => count(app, "projects.createFresh") === 1);
  expect(args(app, "projects.createFresh")).toEqual({
    parent: "/home/dev/work",
    name: "my-app",
  });
});

test("without git on the machine nothing can be made, and that is said before the button is", async () => {
  const app = await create("yuki://fixture/steps-no-git");
  await app.waitFor("text:Git is required to create a project.");
  await app.type("label:Name", "my-app");
  expect(app.enabled("label:Create project")).toBe(false);
  expect(count(app, "projects.createFresh")).toBe(0);
});

test("what the host refuses of a new project is said in its words, and the name can be changed", async () => {
  const app = await create("yuki://fixture/steps-create-fail");
  // The folder is read by the machine before anything can be made in it.
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("~/clones")),
  );
  await app.type("label:Name", "my/app");
  await app.press("label:Create project");
  await app.waitUntil(() =>
    app
      .texts()
      .some((text) => text.startsWith("The name is one folder's name")),
  );
  await app.clear("label:Name");
  await app.type("label:Name", "my-app");
  await app.press("label:Create project");
  await app.waitUntil(() =>
    app
      .texts()
      .some((text) =>
        text.startsWith('"my-app" already exists at this location'),
      ),
  );
  expect(app.shows("label:Create project")).toBe(true);
  expect(added(app)).toBe("");
});
