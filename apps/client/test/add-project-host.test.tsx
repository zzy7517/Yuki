import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/add-project.tsx";

type App = Awaited<ReturnType<typeof open>>;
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
const has = (app: App, start: string) =>
  app.texts().some((text) => text.startsWith(start));

async function page(
  urlScheme?: string,
  width = 1440,
  options: { clock?: {} } = {},
) {
  const app = await open(fixture, {
    width,
    height: 1000,
    locale: "en-US",
    urlScheme: urlScheme ?? "yuki://fixture/host",
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor("label:Add project");
  return app;
}
/** The dialog on its start, with the host list open. */
async function start(urlScheme?: string, width = 1440) {
  const app = await page(urlScheme, width);
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Host");
  await app.waitFor("label:lab");
  return app;
}
/** A folder entered: a press, and the moment a second press would turn into choosing it. */
async function enter(app: App, name: string) {
  await app.press(`label:${name}`);
  await app.wait(300);
}

test("a host that is not up is connected where it is chosen, and how that goes is drawn under the picker until it is up", async () => {
  const app = await start("yuki://fixture/host-prompt");
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  expect(args(app, "sshHosts.connect")).toEqual({ hostId: "s-box" });
  // The ways wait for the connection; what it is doing is said, as the SSH hosts page says it.
  await app.waitFor(
    "text:Bringing up the connection to box. Adding a project here waits for it",
  );
  expect(has(app, "Joining box")).toBe(true);
  expect(has(app, "The program runs on box")).toBe(true);
  expect(app.enabled("label:Browse folder…")).toBe(false);
  expect(app.enabled("label:Clone from URL…")).toBe(false);
  expect(has(app, "The host did not accept a key")).toBe(false);
  // A closed card is no way in: the keyboard's Enter does nothing either.
  await app.keyboard.press("enter");
  await app.wait(100);
  expect(count(app, "places.list")).toBe(0);

  // The word ssh waits for is asked over everything; declining it ends the attempt, which is
  // drawn with the way to try again, in the host's sentences.
  await app.waitFor("text:SSH key passphrase");
  await app.press("label:Cancel");
  await app.waitUntil(() => has(app, "The host did not accept a key"));
  expect(app.texts()).toContain("Auth failed");
  expect(app.texts()).toContain(
    "Check the user name and the key; load an encrypted key with ssh-add, then try again.",
  );
  expect(app.shows("label:Reconnect")).toBe(true);
  expect(app.enabled("label:Browse folder…")).toBe(false);
  expect(app.shows("id:toast")).toBe(false);
  await app.press("label:Reconnect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 2);
  await app.waitFor("text:SSH key passphrase");
  // This time the word is given: up, and the ways open.
  await app.type("label:Passphrase for /home/dev/.ssh/id_box", "open sesame");
  await app.press("label:Unlock");
  await app.waitUntil(
    () => !app.shows("text:Bringing up the connection to box"),
  );
  expect(app.enabled("label:Browse folder…")).toBe(true);
  expect(app.texts()).toContain(
    "Existing Git repository or folder on this host",
  );
  expect(app.texts()).toContain(
    "Want to import many repositories at once? Browse to their parent folder",
  );
});

test("the connection is said to be being brought up only once it has lasted a moment; until then the panel is as it stood, its button closed", async () => {
  const app = await page("yuki://fixture/host-nas-connect-slow", 1440, {
    clock: {},
  });
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Host");
  await app.press("label:nas");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  // A refused sign-in, connected again from the picker: from the press nothing more to press,
  // and nothing new said.
  await expectPresent(app.clock).runFor(20);
  expect(app.texts()).toContain("Auth failed");
  expect(has(app, "The host did not accept a key")).toBe(true);
  expect(app.enabled("label:Reconnect")).toBe(false);
  expect(has(app, "Joining nas")).toBe(false);
  await expectPresent(app.clock).runFor(250);
  expect(app.texts()).toContain("Auth failed");
  expect(has(app, "Joining nas")).toBe(false);
  // Said once it has lasted a moment: what is being done, as the SSH hosts page says it.
  await expectPresent(app.clock).runFor(100);
  expect(app.texts()).not.toContain("Auth failed");
  expect(app.texts()).toContain("Connecting…");
  expect(has(app, "Checking nas for what it has")).toBe(true);
  expect(app.enabled("label:Browse folder…")).toBe(false);
  // Refused as before: said as soon as the host says it, and the way to try again is back.
  await expectPresent(app.clock).runFor(1300);
  expect(app.texts()).toContain("Auth failed");
  expect(has(app, "Joining nas")).toBe(false);
  expect(app.enabled("label:Reconnect")).toBe(true);
});

test("a host whose sign-in was refused shows why when it is chosen, and offers to connect again", async () => {
  const app = await start();
  await app.press("label:nas");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitUntil(() => has(app, "The host did not accept a key"));
  expect(app.texts()).toContain("Auth failed");
  expect(app.shows("label:Reconnect")).toBe(true);
  expect(app.enabled("label:Browse folder…")).toBe(false);
});

test("a host whose key changed offers its Details here too", async () => {
  const app = await start();
  await app.press("label:vault");
  await app.waitUntil(() => has(app, "The host's key has changed"));
  expect(app.texts()).toContain("Error");
  // The command for the user's own file is in the panel, not only in Details.
  expect(app.texts()).toContain("ssh-keygen -R vault.internal");
  expect(app.shows("label:Retry")).toBe(false);
  expect(app.enabled("label:Browse folder…")).toBe(false);
  await app.press("label:Details… >> nth=0");
  await app.waitUntil(() => count(app, "sshHosts.details") === 1);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-vault" });
  // Tried once, by being chosen; the Details do not try again.
  expect(count(app, "sshHosts.connect")).toBe(1);
});

test("on a host that reaches its hosts for a command at a time, an SSH host is ready as it is chosen", async () => {
  const app = await start("yuki://fixture/host-phase2");
  await app.press("label:box");
  await app.waitUntil(() => !app.shows("label:lab"));
  expect(count(app, "sshHosts.connect")).toBe(0);
  expect(app.enabled("label:Browse folder…")).toBe(true);
  expect(
    app.shows(
      "text:Bringing up the connection to box. Adding a project here waits for it",
    ),
  ).toBe(false);
});

test("a folder on an SSH host is browsed with the same browser, and added on that host", async () => {
  const app = await start();
  await app.press("label:lab");
  await app.waitFor("text:This computer").catch(() => {});
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  expect(app.texts()).toContain("Opens as a project on lab · ~");
  expect(args(app, "places.list")).toEqual({ machineId: "m-lab", files: true });
  await enter(app, "proj");
  await enter(app, "x");
  await app.press("label:Select folder");
  await app.waitUntil(() => count(app, "projects.scanNested") === 1);
  expect(args(app, "projects.scanNested")).toEqual({
    path: "/home/lab/proj/x",
    machineId: "m-lab",
  });
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(args(app, "projects.add")).toEqual({
    path: "/home/lab/proj/x",
    machineId: "m-lab",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added on SSH host");
  await app.waitUntil(() => added(app) === "p-m-lab-x");
});

test("a folder on an SSH host that is no repository asks first, saying where it was checked", async () => {
  const app = await start();
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await app.press("label:Select folder");
  await app.waitUntil(() => has(app, "This path was checked on lab"));
  expect(has(app, "This folder isn't a Git repository.")).toBe(true);
  await app.press("label:Open as folder >> label:Open as folder");
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(args(app, "projects.add")).toEqual({
    path: "/home/lab/proj",
    machineId: "m-lab",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added on SSH host");
});

test("cloning and creating on an SSH host say the host, and go where that machine keeps clones", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.press("label:Project host");
  await app.press("label:lab");
  await app.press("label:Clone from URL…");
  await app.waitFor("label:Git URL");
  expect(app.texts()).toContain(
    "Enter the Git URL and choose where to clone it on lab",
  );
  expect(app.value("label:Parent folder")).toBe("/home/lab/clones");

  const other = await page();
  await other.press("label:Add a project");
  await other.waitFor("text:Add a project");
  await other.press("label:Host");
  await other.press("label:lab");
  await other.waitUntil(() => !other.shows("label:lab"));
  await other.press("label:Create new project…");
  await other.waitFor("label:Location");
  // Open by default on a host reached with ssh, to be typed or browsed.
  expect(other.value("label:Location")).toBe("/home/lab/clones");
});

test("on a phone the host is chosen in a sheet, the connection is drawn as a page would, and no card is the Enter key's", async () => {
  const app = await start("yuki://fixture/host-prompt", 390);
  await app.waitFor("text:Add remote host");
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitFor(
    "text:Bringing up the connection to box. Adding a project here waits for it",
  );
  expect(app.shows("text:↩")).toBe(false);
  await app.waitFor("text:SSH key passphrase");
  await app.type("label:Passphrase for /home/dev/.ssh/id_box", "open sesame");
  await app.press("label:Unlock");
  await app.waitUntil(() => app.enabled("label:Browse folder…"));
  expect(app.shows("text:↩")).toBe(false);
  await app.press("label:Browse folder…");
  await app.waitFor("label:projects");
  expect(app.texts()).toContain("Opens as a project on box · ~");
});

test("in Chinese the connection is drawn in the host's words too", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/host-prompt",
  });
  await app.waitFor("label:添加项目");
  await app.press("label:Add a project");
  await app.waitFor("text:添加项目");
  await app.press("label:主机");
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitFor("text:正在连接 box，连上以后才能在这台主机上添加项目");
  expect(app.texts()).toContain("正在连接 box…");
  expect(app.texts()).toContain(
    "程序运行在 box 上，经你自己的 SSH 连接访问；代码和文件留在原地",
  );
  expect(app.enabled("label:浏览目录…")).toBe(false);
});

test("a way the menu opened on a host that is not up waits for the connection on the start, then goes on to the way by itself", async () => {
  // A host whose connection takes a while and asks nothing, on the test's own clock: a step
  // settles what the app is doing (nsh 0.9), so only the clock says when the connection is up.
  const app = await page("yuki://fixture/host-connect-slow", 1440, {
    clock: {},
  });
  await app.press("label:Add project");
  await app.press("label:Project host");
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.press("label:Browse folder…");
  await app.waitFor(
    "text:Bringing up the connection to box. Adding a project here waits for it",
  );
  // Nothing is asked of the host before it is up.
  expect(app.shows("label:Home")).toBe(false);
  expect(count(app, "places.list")).toBe(0);
  // Up: the way pressed goes on to the folder by itself.
  await expectPresent(app.clock).runFor(2000);
  await app.waitUntil(() => count(app, "places.list") === 1);
  expect(args(app, "places.list")).toEqual({ machineId: "m-box", files: true });
  expect(app.texts()).toContain("Opens as a project on box · ~");
  // The start was shown for the connection: Cancel comes back to it, with the ways open.
  await app.press("label:Cancel");
  await app.waitFor("text:Other ways to add");
  expect(app.enabled("label:Browse folder…")).toBe(true);
});

test("a way the menu opened on a host that is up goes straight to the way, and Cancel closes", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.press("label:Project host");
  await app.press("label:lab");
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  expect(app.shows("text:Other ways to add")).toBe(false);
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:proj"));
  expect(app.shows("text:Other ways to add")).toBe(false);
});

test("a host disconnected while the panel is on it offers the way to connect it, there in the panel", async () => {
  const app = await page("yuki://fixture/drops");
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Host");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  // D drops `lab`'s connection, as the fixture's key does: a button would be under the dialog.
  await app.keyboard.press("d");
  await app.waitUntil(() => count(app, "sshHosts.disconnect") === 1);
  await app.waitFor("text:Connect to lab to add a project on it");
  // Not a dead end: the panel's own button connects it.
  await app.press("label:Connect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  // Brought up from here: the panel's word goes as the connection stands.
  await app.waitUntil(() =>
    app.shows("text:Connect to lab to add a project on it") ? false : true,
  );
  expect(app.enabled("label:Browse folder…")).toBe(true);
});

test("when a host's connection comes back, a folder that could not be listed is listed again", async () => {
  const app = await page("yuki://fixture/drops");
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  await app.press("label:Host");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  // D drops `lab`'s connection, as the fixture's key does: a button would be under the dialog.
  await app.keyboard.press("d");
  await app.waitUntil(() => count(app, "sshHosts.disconnect") === 1);
  await app.press("label:proj");
  await app.waitFor("text:This machine is offline.");
  expect(app.shows("label:x")).toBe(false);
  await app.keyboard.press("r");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  // Listed again by itself once the connection is up: nothing was pressed for it.
  await app.waitFor("label:x");
  expect(app.shows("text:This machine is offline.")).toBe(false);
});
