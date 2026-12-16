import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/new-group.tsx";

type App = Awaited<ReturnType<typeof open>>;
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const count = (app: App, name: string) =>
  lines(app).filter((line) => line.startsWith(`${name} `)).length;
const args = (app: App, name: string) => {
  const line = lines(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const opened = (app: App) =>
  lines(app)
    .find((line) => line.startsWith("Opened: "))
    ?.slice(8) ?? "";

async function page(
  options: {
    urlScheme?: string;
    locale?: "en-US" | "zh-CN";
    width?: number;
  } = {},
) {
  const app = await open(fixture, {
    width: options.width ?? 1440,
    height: 1000,
    locale: options.locale ?? "en-US",
    urlScheme: options.urlScheme ?? "eta://fixture/group",
  });
  await app.waitFor("label:New group");
  return app;
}
/** The dialog on its first step, from the sidebar. */
async function start(options: Parameters<typeof page>[0] = {}) {
  const app = await page(options);
  await app.press("label:New group");
  await app.waitFor(
    options.locale === "zh-CN" ? "text:添加项目…" : "text:Add project…",
  );
  return app;
}
/** A folder entered: a press, and the moment a second press would turn into choosing it. */
async function enter(app: App, name: string) {
  await app.press(`label:${name}`);
  await app.wait(300);
}

test("a group is made in a project: this computer's projects are the first step, with where they are", async () => {
  const app = await start();
  expect(app.texts()).toContain(
    "Pick the projects this chat works in. The members' sessions start in the first one",
  );
  expect(app.shows("label:Alpha")).toBe(true);
  expect(app.texts()).toContain("~/projects/alpha");
  // Nothing ticked offers skipping into a general chat; ticking a project switches to next.
  expect(app.enabled("label:Skip, general chat")).toBe(true);
  // Added already is no bar: a group is made in it all the same.
  await app.press("label:Alpha");
  expect(app.enabled("label:Next: pick members")).toBe(true);
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  expect(app.shows("label:LabClaude")).toBe(false);
  expect(app.shows("label:NasCodex")).toBe(false);
  expect(app.texts()).toContain("Who takes part in this chat?");
  // The first agent is ticked; a name is optional.
  expect(app.enabled("label:Start")).toBe(true);
  await app.type("label:Chat name", "Planners");
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    projectId: "p-local-alpha",
    projectIds: ["p-local-alpha"],
    name: "Planners",
    agentIds: ["a-ada"],
    stewardId: "a-ada",
  });
  await app.waitUntil(() => opened(app) === "c-1");
});

test("a group has one owner and starts in the first selected directory", async () => {
  const app = await start({
    urlScheme: "eta://fixture/opie-two-projects-multi-dir?scene=group",
  });
  await app.press("label:Beta");
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Opie");
  await app.press("label:Opie");
  await app.press("label:Working directories");
  await app.waitFor("label:~/sdk");
  await app.press("label:~/sdk");
  await app.press("label:~/alpha");
  await app.press("label:~/alpha");
  await app.keyboard.press("escape");
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  const sent = args(app, "conversations.create");
  expect(sent.projectId).toBe("p-local-alpha");
  expect(sent.projectIds).toBeUndefined();
  expect(sent.directoryIds).toEqual(["dir-sdk", "dir-alpha"]);
});

test("a group may work in several projects: the order ticked is the order kept, and the first is where sessions start", async () => {
  const app = await start({ urlScheme: "eta://fixture/group-two-projects" });
  await app.waitFor("label:Beta");
  // Beta first, Alpha second: that is the order the group keeps.
  await app.press("label:Beta");
  await app.press("label:Alpha");
  expect(app.texts()).toContain("Ticked: Beta, Alpha");
  expect(app.texts()).toContain(
    "Beta is the first: the members' sessions start there.",
  );
  // Unticking one takes it out of the list, and out of the order.
  await app.press("label:Beta");
  expect(app.texts()).toContain("Ticked: Alpha");
  await app.press("label:Beta");
  expect(app.texts()).toContain("Ticked: Alpha, Beta");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  // Each project is named where the members are chosen, with where it is.
  expect(app.texts()).toContain("Alpha · ~/projects/alpha");
  expect(app.texts()).toContain("Beta · ~/projects/beta");
  // Back keeps them ticked, as they were.
  await app.press("label:Back");
  await app.waitFor("label:Next: pick members");
  expect(app.texts()).toContain("Ticked: Alpha, Beta");
  // Another host is another set of projects: a group's are all on one machine.
  await app.press("label:Host");
  await app.press("label:lab");
  await app.wait(300);
  expect(app.texts()).toContain("0 ticked");
  expect(app.texts().some((text) => text.startsWith("Ticked:"))).toBe(false);
  await app.press("label:Host");
  await app.press("label:This computer");
  await app.waitFor("label:Beta");
  await app.press("label:Alpha");
  await app.press("label:Beta");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    projectId: "p-local-alpha",
    projectIds: ["p-local-alpha", "p-local-beta"],
    agentIds: ["a-ada"],
    stewardId: "a-ada",
  });
});

test("a chat may take several agents, and one of them as its steward", async () => {
  // This computer has two: Ada, and Opie on the runtime named after his maker.
  const app = await start({ urlScheme: "eta://fixture/opie?scene=group" });
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  // Ada is in until the person chooses, and so is her seat; a second agent joins her.
  await app.press("label:Opie");
  expect(app.count("label:Make steward")).toBe(1);
  // The seat is chosen on a ticked row.
  await app.press("label:Make steward");
  await app.waitFor("label:Steward");
  await app.type("label:Chat name", "Planners");
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    projectId: "p-local-alpha",
    projectIds: ["p-local-alpha"],
    name: "Planners",
    agentIds: ["a-ada", "a-op"],
    stewardId: "a-op",
  });
  await app.waitUntil(() => opened(app) === "c-1");
});

test("a chat of several may be made with no steward at all", async () => {
  const app = await start({ urlScheme: "eta://fixture/opie?scene=group" });
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  await app.press("label:Opie");
  await app.press("label:Make steward");
  await app.waitFor("label:Steward");
  // Pressed again, the seat is nobody's: what names nobody then wakes nobody.
  await app.press("label:Steward");
  await app.waitFor("label:Make steward");
  expect(app.count("label:Make steward")).toBe(2);
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    projectId: "p-local-alpha",
    projectIds: ["p-local-alpha"],
    agentIds: ["a-ada", "a-op"],
    stewardId: null,
  });
});

test("the list is filtered as typed, and says so when nothing matches", async () => {
  const app = await start();
  await app.type("label:Filter projects", "alp");
  await app.wait(400);
  expect(app.shows("label:Alpha")).toBe(true);
  await app.clear("label:Filter projects");
  await app.type("label:Filter projects", "zzz");
  await app.waitFor("text:No projects match “zzz”");
});

test("a project on an SSH host is reached by the host picker, and its agents alone are members", async () => {
  const app = await start();
  await app.press("label:Host");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  // Nothing of that host is a project yet: said, with the way to add one.
  await app.waitFor(
    "text:No projects yet. Add one, and the chat is made in it",
  );
  await app.press("label:Add project…");
  await app.waitFor("label:Browse folder…");
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  // Added on the lab, and ticked at once: the list stays, for a group of more than one.
  await app.waitFor("text:Ticked: X");
  expect(app.texts()).toContain("~/proj/x");
  await app.press("label:Next: pick members");
  // Its agents alone, and the project named with where it is.
  await app.waitFor("label:LabClaude");
  expect(app.shows("label:Ada")).toBe(false);
  expect(app.texts()).toContain("X · ~/proj/x");
  expect(app.texts()).toContain("lab");
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    projectId: "p-m-lab-x",
    projectIds: ["p-m-lab-x"],
    agentIds: ["a-lab"],
    stewardId: "a-lab",
  });
  await app.waitUntil(() => opened(app) === "c-1");
});

/** The lab, picked, with a project added on it: as a group on that host begins. */
async function labWithProject(options: { urlScheme?: string } = {}) {
  const app = await start(options);
  await app.press("label:Host");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.press("label:Add project…");
  await app.waitFor("label:Browse folder…");
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  await app.waitFor("text:Ticked: X");
  return app;
}

test("where the machine has no agent, the creator opens on coming to the members, on that machine, and the agent it makes is ticked", async () => {
  const app = await labWithProject({
    urlScheme: "eta://fixture/group-lab-bare-runtimes-claude",
  });
  await app.press("label:Next: pick members");
  // No agent on lab: the creator opens at once, and lab is already where it runs.
  await app.waitFor("text:Name and model");
  await app.type("label:Name", "Helper");
  await app.press("label:Runtime");
  await app.press("label:Claude Code");
  await app.press("label:Next");
  await app.press("label:Create");
  await app.waitUntil(() => count(app, "agents.create") === 1);
  expect(args(app, "agents.create")).toMatchObject({
    name: "Helper",
    runtime: "claude",
    machineId: "m-lab",
  });
  // Back in the group's dialog, the project still picked, and the agent made is a member.
  await app.waitFor("label:Helper");
  expect(app.texts()).toContain("X · ~/proj/x");
  expect(app.enabled("label:Start")).toBe(true);
  await app.press("label:Start");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toMatchObject({
    projectId: "p-m-lab-x",
    agentIds: ["a-made-3"],
    stewardId: "a-made-3",
  });
});

test("the creator cancelled, the group's dialog is as it was, and the creator opens again from where the list says so", async () => {
  const app = await labWithProject({
    urlScheme: "eta://fixture/group-lab-bare-runtimes-claude",
  });
  await app.press("label:Next: pick members");
  await app.waitFor("text:Name and model");
  await app.press("label:Cancel");
  // Still the members, with the project picked and nothing to start a group with.
  await app.waitFor("text:No agents on lab yet");
  expect(app.texts()).toContain("X · ~/proj/x");
  expect(app.enabled("label:Start")).toBe(false);
  expect(app.shows("text:Name and model")).toBe(false);
  // It does not open by itself again; the list's button opens it.
  await app.wait(400);
  expect(app.shows("text:Name and model")).toBe(false);
  await app.press("label:New agent…");
  await app.waitFor("text:Name and model");
  expect(count(app, "agents.create")).toBe(0);
});

test("a host that is not up is connected where it is chosen, and its projects are listed once it is", async () => {
  const app = await start();
  await app.press("label:Host");
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitFor(
    "text:No projects yet. Add one, and the chat is made in it",
  );
});

test("from a project's page the project is ticked already, and Back is the projects again", async () => {
  const app = await page();
  await app.press("label:New group in alpha");
  await app.waitFor("label:Ada");
  expect(app.shows("label:Filter projects")).toBe(false);
  // Back is the first step, with the project it came from ticked still.
  await app.press("label:Back");
  await app.waitFor("label:Filter projects");
  expect(app.texts()).toContain("Ticked: Alpha");
  // Cancel closes the dialog.
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Filter projects"));
});

test("what the host refuses is said, and the dialog stays with its members", async () => {
  const app = await start({ urlScheme: "eta://fixture/group-fail" });
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  await app.press("label:Start");
  await app.waitUntil(() =>
    app.texts().includes("that machine runs no agent yet"),
  );
  expect(app.shows("label:Ada")).toBe(true);
  expect(opened(app)).toBe("");
});

/** To the members of alpha's group, and Start pressed: what the host then says is awaited. */
async function refusedBy(scheme: string, locale: "en-US" | "zh-CN" = "en-US") {
  const app = await start({ urlScheme: scheme, locale });
  await app.press("label:Alpha");
  await app.press(
    locale === "zh-CN" ? "label:下一步：选成员" : "label:Next: pick members",
  );
  await app.waitFor("label:Ada");
  await app.press(locale === "zh-CN" ? "label:开始" : "label:Start");
  return app;
}

test("the third phase's refusals are said with the names the lists have: the agent, the machine", async () => {
  // The host says LabClaude is on lab, not where the project is: by its code, not its words.
  const other = await refusedBy("eta://fixture/refuse-other");
  await other.waitUntil(() =>
    other
      .texts()
      .includes("LabClaude runs on lab, not on the project's machine."),
  );
  expect(other.texts().some((text) => /m-lab|m-studio/.test(text))).toBe(false);
  expect(other.shows("label:Ada")).toBe(true);
  // A machine the lists have is named; one they do not have is "that machine".
  const offline = await refusedBy("eta://fixture/refuse-offline");
  await offline.waitUntil(() =>
    offline.texts().includes("lab isn't connected. Try again once it is."),
  );
  const unknown = await refusedBy("eta://fixture/refuse-unknown");
  await unknown.waitUntil(() =>
    unknown
      .texts()
      .includes("That machine isn't connected. Try again once it is."),
  );
  expect(unknown.texts().some((text) => text.includes("m-nope"))).toBe(false);
});

test("a member's row names its runtime as the agent form does, not by its id", async () => {
  const app = await start({ urlScheme: "eta://fixture/opie" });
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  for (const name of ["Claude Code", "OpenCode"])
    expect(app.texts()).toContain(name);
  expect(app.texts().includes("opencode")).toBe(false);
});

test("a machine not connected, having refused the Start, is connected from the failure itself", async () => {
  const app = await refusedBy("eta://fixture/refuse-offline-lab-down");
  await app.waitUntil(() =>
    app.texts().includes("lab isn't connected. Try again once it is."),
  );
  await app.press("label:Connect");
  const lines = () => app.texts().flatMap((text) => (text ?? "").split("\n"));
  await app.waitUntil(() =>
    lines().includes('sshHosts.connect {"hostId":"s-lab"}'),
  );
  // Connecting it answers the failure.
  expect(
    app.texts().includes("lab isn't connected. Try again once it is."),
  ).toBe(false);
});

test("the third phase's refusals are said in Chinese too", async () => {
  const other = await refusedBy("eta://fixture/refuse-other", "zh-CN");
  await other.waitUntil(() =>
    other
      .texts()
      .includes("LabClaude 在 lab 上运行，不在这个项目所在的机器上。"),
  );
  const offline = await refusedBy("eta://fixture/refuse-offline", "zh-CN");
  await offline.waitUntil(() =>
    offline.texts().includes("lab 没有连接，连上后再试一次。"),
  );
});

test("in Chinese", async () => {
  const app = await start({ locale: "zh-CN" });
  expect(app.texts()).toContain(
    "选这个聊天干活的项目，可以多选。成员的会话从第一个里起步",
  );
  expect(app.shows("label:Alpha")).toBe(true);
  await app.press("label:Alpha");
  expect(app.texts()).toContain("已选：Alpha");
  expect(app.texts()).toContain("Alpha 是第一个：成员的会话从那里起步。");
  await app.press("label:下一步：选成员");
  await app.waitFor("label:Ada");
  expect(app.texts()).toContain("谁在这个聊天里？");
  expect(app.shows("label:聊天名称")).toBe(true);
  expect(app.enabled("label:开始")).toBe(true);
});

test("on a phone the two steps are a sheet, with a finger's rows", async () => {
  const app = await start({
    width: 390,
    urlScheme: "eta://fixture/opie?scene=group",
  });
  expect(app.shows("label:Add project…")).toBe(true);
  await app.press("label:Alpha");
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  expect(app.shows("label:LabClaude")).toBe(false);
  // A second member, and the seat on its row: both a finger's, in the window's width.
  await app.press("label:Opie");
  await app.waitFor("label:Make steward");
  for (const agent of ["Ada", "Opie"]) {
    const row = app.layout(`label:${agent}`)!;
    expect(row).toBeTruthy();
    expect(row.height).toBeGreaterThanOrEqual(44);
  }
  const seat = app.layout("label:Make steward")!;
  expect(seat.height).toBeGreaterThanOrEqual(44);
  expect(seat.x + seat.width).toBeLessThanOrEqual(390);
  expect(
    app.layout("label:Chat name")!.x + app.layout("label:Chat name")!.width,
  ).toBeLessThanOrEqual(390);
  await app.press("label:Back");
  await app.waitFor("text:Add project…");
});

for (const width of [1440, 390]) {
  test(`can skip project selection to create a general bot chat with any agent at ${width}px`, async () => {
    const app = await start({ width });
    expect(app.enabled("label:Skip, general chat")).toBe(true);
    await app.press("label:Skip, general chat");
    await app.waitFor("label:Ada");
    // In a general chat, agents from every machine are offered (each runs in its own agent_home).
    expect(app.texts()).toContain("General chat · No project bound");
    expect(app.shows("label:LabClaude")).toBe(true);
    // It is a bot by necessity, in its one agent's own directory: no steward is chosen there, and
    // picking another agent replaces the one picked.
    expect(app.shows("label:Make steward")).toBe(false);
    expect(app.shows("label:Steward")).toBe(false);
    await app.press("label:LabClaude");
    expect(app.shows("label:Make steward")).toBe(false);
    await app.type("label:Chat name", "Free chat");
    await app.press("label:Start");
    await app.waitUntil(() => count(app, "conversations.create") === 1);
    expect(args(app, "conversations.create")).toEqual({
      name: "Free chat",
      agentIds: ["a-lab"],
      stewardId: "a-lab",
    });
    await app.waitUntil(() => opened(app) === "c-1");
  });
}

test("a group chat needs a project and at least two members", async () => {
  const app = await start({ urlScheme: "eta://fixture/opie?scene=group" });
  expect(app.texts()).toContain(
    "A group chat works in a project. Tick at least one",
  );
  expect(app.shows("label:Skip, general chat")).toBe(false);
  expect(app.enabled("label:Next: pick members")).toBe(false);
  await app.press("label:Alpha");
  expect(app.enabled("label:Next: pick members")).toBe(true);
  await app.press("label:Next: pick members");
  await app.waitFor("label:Ada");
  expect(app.texts()).toContain("Who is in this group chat? At least two");
  expect(app.enabled("label:Start")).toBe(false);
  await app.press("label:Opie");
  expect(app.enabled("label:Start")).toBe(true);
});

test("can skip project selection in Chinese", async () => {
  const app = await start({ locale: "zh-CN" });
  expect(app.enabled("label:跳过，自由聊天")).toBe(true);
  await app.press("label:跳过，自由聊天");
  await app.waitFor("label:Ada");
  expect(app.texts()).toContain("自由聊天 · 不绑定代码项目");
  await app.press("label:开始");
  await app.waitUntil(() => count(app, "conversations.create") === 1);
  expect(args(app, "conversations.create")).toEqual({
    agentIds: ["a-ada"],
    stewardId: "a-ada",
  });
});

test("through the error bar's path too: an unavailable runtime on an SSH host, said by its name", async () => {
  const app = await page({
    urlScheme: "eta://fixture/refuse-runtime-unavailable",
  });
  await app.press("label:Make a Codex agent on lab");
  await app.waitUntil(() =>
    app
      .texts()
      .includes("Codex can't run on lab. Choose a CLI installed there."),
  );
  // The host's own words are the detail, not the sentence.
  expect(
    app.texts().some((text) => text.includes("Codex cannot run on m-lab")),
  ).toBe(false);
});

test("the fourth step's refusals too, through the error bar's path: a runtime the machine has not, an agent's machine changed", async () => {
  const unknown = await page({
    urlScheme: "eta://fixture/refuse-unknown-runtime",
  });
  await unknown.press("label:Make a Codex agent on lab");
  await unknown.waitUntil(() =>
    unknown.texts().includes("lab has no Codex. Choose one it has."),
  );
  const fixed = await page({ urlScheme: "eta://fixture/refuse-fixed" });
  await fixed.press("label:Make a Codex agent on lab");
  await fixed.waitUntil(() =>
    fixed
      .texts()
      .includes(
        "LabClaude keeps its machine, lab: its folder, its conversations and its sessions are there. Make another agent to run elsewhere.",
      ),
  );
  const zh = await page({
    urlScheme: "eta://fixture/refuse-fixed",
    locale: "zh-CN",
  });
  await zh.press("label:Make a Codex agent on lab");
  await zh.waitUntil(() =>
    zh
      .texts()
      .includes(
        "LabClaude 留在 lab 上：它的目录、对话和会话都在那里。要在别的机器上跑，另建一个智能体。",
      ),
  );
});
