import { expect, open, test } from "nsh/test";

// Every way of making a project makes it with no Leader of its own (the product keeps only the
// global one): no field or form offers one, nothing of one is sent with the call, and a machine
// with no agent on it is no obstacle. The quick add, a folder browsed to, several repositories
// imported at once, a clone, a new repository, an empty project, and each of these on an SSH
// host. On an older host the same: no field, and nothing extra sent.

const fixture = "./fixtures/add-project.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls so far, each its own line as the fixture writes them. */
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const calls = (app: App, name: string) =>
  lines(app)
    .filter((line) => line.startsWith(`${name} `))
    .map((line) => JSON.parse(line.slice(name.length + 1)));
const args = (app: App, name: string) => calls(app, name).at(-1);
async function page(address = "leader-opie") {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    urlScheme: `yuki://fixture/${address}`,
  });
  await app.waitFor("label:Add project");
  return app;
}
/** The dialog on its start, opened by the empty state's button. */
async function start(address?: string) {
  const app = await page(address);
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  return app;
}
/** The dialog on its browse step, listing the machine's home. */
async function browse(address?: string) {
  const app = await start(address);
  await app.press("label:Browse folder…");
  await app.waitFor("label:projects");
  return app;
}
async function enter(app: App, name: string) {
  await app.press(`label:${name}`);
  await app.wait(300);
}
/** The dialog's start with the host `lab` chosen (its connection brought up where it is chosen). */
async function startOnLab(address?: string) {
  const app = await start(address);
  await app.press("label:Host");
  await app.waitFor("label:lab");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  return app;
}

test("a folder added as it is: no Leader is picked or sent", async () => {
  const app = await browse();
  // No field, no form, nothing of a Leader anywhere in the dialog.
  expect(app.shows("id:leader-field")).toBe(false);
  expect(app.shows("label:Leader")).toBe(false);
  expect(app.texts()).not.toContain(
    "Choose an agent on this machine to receive messages by default.",
  );
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length === 3);
  for (const call of calls(app, "projects.add")) {
    expect("leaderAgentId" in call).toBe(false);
  }
});

test("a clone and a new repository are made with no Leader in the call", async () => {
  const clone = await page();
  await clone.press("label:Add project");
  await clone.press("label:Clone from URL…");
  await clone.waitFor("label:Git URL");
  expect(clone.shows("id:leader-field")).toBe(false);
  await clone.type("label:Git URL", "https://example.com/user/repo.git");
  await clone.press("label:Clone repository");
  await clone.waitUntil(() => calls(clone, "projects.add").length === 1);
  expect(calls(clone, "projects.add")[0]).toEqual({
    path: "/home/dev/clones/repo",
  });

  const create = await page();
  await create.press("label:Add a project");
  await create.waitFor("text:Add a project");
  await create.press("label:Create new project…");
  await create.waitFor("label:Name");
  expect(create.shows("id:leader-field")).toBe(false);
  await create.type("label:Name", "my-app");
  await create.waitUntil(() =>
    create.texts().includes("Git repository in ~/clones/my-app"),
  );
  expect(create.enabled("label:Create project")).toBe(true);
  await create.press("label:Create project");
  await create.waitUntil(
    () => calls(create, "projects.createFresh").length === 1,
  );
  expect(calls(create, "projects.createFresh")[0]).toEqual({
    parent: "/home/dev/clones",
    name: "my-app",
  });
});

test("an empty project is made with no Leader to pick", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.press("label:Create empty project");
  await app.waitFor("label:Name");
  expect(app.shows("id:leader-field")).toBe(false);
  await app.type("label:Name", "notes");
  await app.press("label:Create");
  await app.waitUntil(() => calls(app, "projects.createEmpty").length === 1);
  expect(calls(app, "projects.createEmpty")[0]).toEqual({ name: "notes" });
});

test("on an SSH host the project is made with no Leader in the call", async () => {
  const app = await startOnLab();
  expect(app.shows("id:leader-field")).toBe(false);
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  await app.waitUntil(() => calls(app, "projects.add").length === 1);
  expect(calls(app, "projects.add")[0]).toEqual({
    path: "/home/lab/proj/x",
    machineId: "m-lab",
  });
});

test("where the machine has no agent, the ways are open and the project is made the same", async () => {
  const app = await startOnLab("leader-lab-bare");
  expect(app.shows("id:leader-field")).toBe(false);
  // Nothing waits for an agent: every way is open.
  expect(app.enabled("label:Browse folder…")).toBe(true);
  expect(app.enabled("label:Clone from URL…")).toBe(true);
  expect(app.enabled("label:Create new project…")).toBe(true);
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  await app.waitUntil(() => calls(app, "projects.add").length === 1);
  expect(calls(app, "projects.add")[0]).toEqual({
    path: "/home/lab/proj/x",
    machineId: "m-lab",
  });
});

test("on an older host there is no Leader to pick, and nothing of one is sent", async () => {
  const app = await browse("add");
  expect(app.shows("id:leader-field")).toBe(false);
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length >= 2);
  for (const call of calls(app, "projects.add")) {
    expect("leaderAgentId" in call).toBe(false);
  }
});

test("single Leader imports each repository without a picker or an agent id", async () => {
  const app = await browse("single-leader");
  expect(app.shows("id:leader-field")).toBe(false);
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length === 3);
  for (const call of calls(app, "projects.add")) {
    expect(call.leaderAgentId).toBe(undefined);
  }
});
