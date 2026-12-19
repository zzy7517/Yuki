import { expect, open, test } from "nsh/test";

// Every way of making a project picks its Leader on the Leader version's host ("leader" in the
// fixture's address): the quick add, a folder browsed to, several repositories imported at once,
// a clone, a new repository, an empty project, and each of these on an SSH host. The field opens
// on the last Leader chosen on this device, else the first agent on the project's machine by
// name; where the machine has none it says so and offers the agent creator, and nothing can be
// made until a Leader is picked. On an older host there is no such field, and nothing extra is
// sent.

const fixture = "./fixtures/add-project.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls so far, each its own line as the fixture writes them. */
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const calls = (app: App, name: string) =>
  lines(app)
    .filter((line) => line.startsWith(`${name} `))
    .map((line) => JSON.parse(line.slice(name.length + 1)));
const args = (app: App, name: string) => calls(app, name).at(-1);
/** Whether the Leader field reads `name`. */
const leaderIs = (app: App, name: string) =>
  app.shows(`id:leader-field >> text:${name}`);

async function page(address = "leader-opie") {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    urlScheme: `eta://fixture/${address}`,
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

test("a folder added as it is names its Leader: the field opens on the first agent of the project's machine, and the call carries it", async () => {
  const app = await browse();
  // Two agents run on this computer, Ada and Opie: Ada is first by name.
  expect(app.shows("id:leader-field")).toBe(true);
  expect(leaderIs(app, "Ada")).toBe(true);
  expect(app.texts()).toContain(
    "Choose an agent on this machine to receive messages by default.",
  );
  // The picker offers the agents of this computer alone.
  await app.press("label:Leader");
  await app.waitFor("role:option[Ada]");
  expect(app.shows("role:option[Opie]")).toBe(true);
  expect(app.shows("role:option[LabClaude]")).toBe(false);
  expect(app.shows("role:option[NasCodex]")).toBe(false);
  await app.keyboard.press("escape");

  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length === 3);
  for (const call of calls(app, "projects.add")) {
    expect(call.leaderAgentId).toBe("a-ada");
  }
});

test("the Leader this device remembers is the one a form opens with, even when the device says so after the form opened", async () => {
  // Opie was chosen last on this device. The device's memory answers in its own time: the form
  // may well have opened on the first agent by name (Ada) before it does, and then changes.
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    urlScheme: "eta://fixture/leader-opie",
    storage: { "yuki.last-leader.v1": "a-op" },
  });
  await app.press("label:Add a project");
  await app.press("label:Browse folder…");
  await app.waitFor("label:projects");
  await app.waitUntil(() => leaderIs(app, "Opie"));
  expect(app.shows("id:leader-field")).toBe(true);
  // And it stays: the automatic pick does not take its place back.
  await app.wait(600);
  expect(leaderIs(app, "Opie")).toBe(true);
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length === 3);
  for (const call of calls(app, "projects.add")) {
    expect(call.leaderAgentId).toBe("a-op");
  }
});

test("a Leader chosen for one project is the one the next opens with", async () => {
  const app = await browse();
  await app.press("label:Leader");
  await app.waitFor("role:option[Opie]");
  await app.press("role:option[Opie]");
  expect(leaderIs(app, "Opie")).toBe(true);
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => calls(app, "projects.add").length === 3);
  for (const call of calls(app, "projects.add")) {
    expect(call.leaderAgentId).toBe("a-op");
  }
  await app.waitUntil(
    () => !app.shows("label:Import repositories from folder"),
  );
  // The next project, made another way, opens on Opie.
  await app.press("label:Add project");
  await app.press("label:Clone from URL…");
  await app.waitFor("label:Git URL");
  expect(leaderIs(app, "Opie")).toBe(true);
});

test("a clone and a new repository are made with the Leader the start shows", async () => {
  const clone = await page();
  await clone.press("label:Add project");
  await clone.press("label:Clone from URL…");
  await clone.waitFor("label:Git URL");
  expect(leaderIs(clone, "Ada")).toBe(true);
  await clone.type("label:Git URL", "https://example.com/user/repo.git");
  await clone.press("label:Clone repository");
  await clone.waitUntil(() => calls(clone, "projects.add").length === 1);
  expect(calls(clone, "projects.add")[0]).toEqual({
    path: "/home/dev/clones/repo",
    leaderAgentId: "a-ada",
  });

  const create = await page();
  await create.press("label:Add a project");
  await create.waitFor("text:Add a project");
  await create.press("label:Create new project…");
  await create.waitFor("label:Name");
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
    leaderAgentId: "a-ada",
  });
});

test("an empty project has a Leader to pick too, in its own small dialog", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.press("label:Create empty project");
  await app.waitFor("label:Name");
  expect(app.shows("id:leader-field")).toBe(true);
  await app.press("label:Leader");
  await app.waitFor("role:option[Opie]");
  await app.press("role:option[Opie]");
  await app.type("label:Name", "notes");
  await app.press("label:Create");
  await app.waitUntil(() => calls(app, "projects.createEmpty").length === 1);
  expect(calls(app, "projects.createEmpty")[0]).toMatchObject({
    name: "notes",
    leaderAgentId: "a-op",
  });
});

test("on an SSH host the Leader is one of that machine's agents", async () => {
  const app = await startOnLab();
  expect(leaderIs(app, "LabClaude")).toBe(true);
  await app.press("label:Leader");
  await app.waitFor("role:option[LabClaude]");
  expect(app.shows("role:option[Ada]")).toBe(false);
  await app.keyboard.press("escape");
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  await app.waitUntil(() => calls(app, "projects.add").length === 1);
  expect(calls(app, "projects.add")[0]).toEqual({
    path: "/home/lab/proj/x",
    machineId: "m-lab",
    leaderAgentId: "a-lab",
  });
});

test("where the machine has no agent, the field says so and offers the agent creator, and no way goes on", async () => {
  const app = await startOnLab("leader-lab-bare");
  expect(leaderIs(app, "No Leader yet")).toBe(true);
  await app.press("label:Leader");
  await app.waitFor("text:No agent on lab yet");
  await app.press("label:New agent…");
  await app.waitFor("text:creator:m-lab");
  // Nothing can be made until a Leader is picked.
  expect(app.enabled("label:Browse folder…")).toBe(false);
  expect(app.enabled("label:Clone from URL…")).toBe(false);
  expect(app.enabled("label:Create new project…")).toBe(false);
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
