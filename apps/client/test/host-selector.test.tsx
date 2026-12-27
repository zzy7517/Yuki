import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/host-selector.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls and the picks so far, each its own line as the fixture writes them. */
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const count = (app: App, name: string) =>
  lines(app).filter((line) => line.startsWith(`${name} `)).length;
const args = (app: App, name: string) => {
  const line = lines(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const picks = (app: App) =>
  lines(app).filter((line) => line.startsWith("pick "));

async function picker(
  options: {
    width?: number;
    locale?: "en-US" | "zh-CN";
    urlScheme?: string;
    /** A manual clock, which the test moves. */
    clock?: {};
  } = {},
) {
  const zh = options.locale === "zh-CN";
  const app = await open(fixture, {
    width: options.width ?? 1440,
    height: 900,
    locale: options.locale ?? "en-US",
    urlScheme: options.urlScheme ?? "yuki://fixture/picker",
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor(zh ? "text:本机" : "text:This computer");
  return app;
}
/** The trigger, named as a host is picked on it. */
const trigger = (zh = false) => (zh ? "label:主机" : "label:Host");

/** Opens the list, unless it is open. */
async function openList(app: App, zh = false) {
  if (!(await app.shows("label:lab"))) {
    await app.press(trigger(zh));
  }
  await app.waitFor("label:lab");
}

test("the list names this computer first, then each SSH host with how its connection stands, and a way to add one", async () => {
  const app = await picker();
  await openList(app);
  const shown = app.texts().join("\n");
  for (const text of [
    "Project host",
    "This computer",
    "studio - Local",
    "Connected - SSH",
    "Deploying… - SSH",
    "Connecting… - SSH",
    "Reconnecting… - SSH",
    "Auth failed - SSH",
    // A first connection given up is not "re-".
    "Connection failed - SSH",
    "Error - SSH",
    "Disconnected - SSH",
    "Add remote host",
    "Add SSH host · Use an existing machine over SSH",
  ]) {
    expect(shown).toContain(text);
  }
  // This computer first; the config's hosts are not set apart here, every host is one of a kind.
  const order = [
    "This computer",
    "lab",
    "build",
    "edge",
    "relay",
    "nas",
    "old-box",
    "broken",
    "box",
  ].map((name) => shown.indexOf(`\n${name}\n`));
  expect(
    order.every(
      (at, at2) => at >= 0 && (at2 === 0 || at > expectPresent(order[at2 - 1])),
    ),
  ).toBe(true);
  // A host not up has Connect beside it; one being brought up says so instead.
  for (const name of ["nas", "old-box", "broken", "box"]) {
    expect(app.shows(`label:${name} >> label:Connect`)).toBe(true);
  }
  for (const name of ["build", "edge", "relay"]) {
    expect(app.shows(`label:${name} >> label:Connecting`)).toBe(true);
  }
  expect(app.shows("label:lab >> label:Connect")).toBe(false);
  expect(app.shows("label:This computer >> label:Connect")).toBe(false);
});

test("picking this computer, or a host that is up, names it on the trigger and closes the list", async () => {
  const app = await picker();
  await openList(app);
  await app.press("label:This computer");
  await app.waitUntil(() => !app.shows("label:lab"));
  // This computer is named by the primary machine's id, as places and projects name it.
  expect(picks(app)).toEqual(["pick m-studio"]);
  expect(app.texts()).toContain("This computer");

  await openList(app);
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  expect(picks(app)).toEqual(["pick m-studio", "pick m-lab"]);
  await app.waitUntil(() => app.texts().includes("lab"));

  // Opened again, the host picked is the one marked.
  await openList(app);
  expect(String(app.accessibility("label:lab")?.checked)).toBe("true");
  expect(String(app.accessibility("label:This computer")?.checked)).toBe(
    "false",
  );
});

test("choosing a host that is not up picks it and brings its connection up on the spot; Connect beside it does the same", async () => {
  // With "settled" in the URL the page is told what came of the connection it started.
  const app = await picker({ urlScheme: "yuki://fixture/picker-settled" });
  await openList(app);
  await app.press("label:box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  expect(args(app, "sshHosts.connect")).toEqual({ hostId: "s-box" });
  // Picked at once, the list closed, the trigger naming it; how the connection goes is the
  // page's to draw.
  expect(picks(app)).toEqual(["pick m-box"]);
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.waitUntil(() => app.texts().includes("box"));

  await openList(app);
  // Up by now: no Connect beside it, not still being connected, and it is the one marked.
  await app.waitUntil(() => !app.shows("label:box >> label:Connect"));
  await app.waitUntil(() => !app.shows("label:box >> label:Connecting"));
  expect(app.texts()).toContain("Connected - SSH");
  expect(String(app.accessibility("label:box")?.checked)).toBe("true");
  // The page heard that the connection it started is up.
  expect(
    app
      .texts()
      .some((text) => (text ?? "").includes("settled s-box connected")),
  ).toBe(true);

  await app.press("label:nas >> label:Connect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 2);
  expect(args(app, "sshHosts.connect")).toEqual({ hostId: "s-nas" });
  expect(picks(app)).toEqual(["pick m-box", "pick m-nas"]);
});

test("a connection that drops while the list is open is said to be coming back only once that has lasted a moment", async () => {
  const app = await picker({
    urlScheme: "yuki://fixture/self-reconnect",
    clock: {},
  });
  await openList(app);
  // What `lab`'s own row says (`relay`, already coming back, says so from the start).
  const lab = (text: string) => app.shows(`label:lab >> text:${text}`);
  expect(lab("Connected - SSH")).toBe(true);
  await app.waitUntil(() => count(app, "self.drop") === 1);
  // Dropped, but not said yet: the row is as it stood, with nothing new beside it.
  await expectPresent(app.clock).runFor(250);
  expect(lab("Connected - SSH")).toBe(true);
  expect(lab("Reconnecting… - SSH")).toBe(false);
  expect(app.shows("label:lab >> label:Connect")).toBe(false);
  expect(app.shows("label:lab >> label:Connecting")).toBe(false);
  // Said once it has lasted a moment: how it stands, and the button that says so.
  await expectPresent(app.clock).runFor(100);
  expect(lab("Reconnecting… - SSH")).toBe(true);
  expect(app.shows("label:lab >> label:Connecting")).toBe(true);
  // Back: said as soon as the host says it.
  await expectPresent(app.clock).runFor(700);
  expect(lab("Connected - SSH")).toBe(true);
  expect(app.shows("label:lab >> label:Connecting")).toBe(false);
  expect(app.shows("label:lab >> label:Connect")).toBe(false);
});

test("a connection brought up from the picker that fails says why in a toast, unless the page draws it", async () => {
  const app = await picker();
  await openList(app);
  await app.press("label:nas");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitFor("id:toast");
  expect(
    app
      .texts()
      .some((text) => text.startsWith("The host did not accept a key")),
  ).toBe(true);
  // Chosen all the same, and when the list opens again it is not up, with its way to try again.
  expect(picks(app)).toEqual(["pick m-nas"]);
  await openList(app);
  expect(app.shows("label:nas >> label:Connect")).toBe(true);
  expect(app.shows("text:Auth failed - SSH")).toBe(true);
});

test("the word ssh waits for is asked while the connection is made, and answered sends it on", async () => {
  const app = await picker({ urlScheme: "yuki://fixture/picker-prompt" });
  await openList(app);
  await app.press("label:box");
  await app.waitFor("text:SSH key passphrase");
  expect(picks(app)).toEqual(["pick m-box"]);
  expect(app.shows("label:Unlock")).toBe(true);
  await app.type("label:Passphrase for /home/dev/.ssh/id_box", "open sesame");
  await app.press("label:Unlock");
  await app.waitUntil(() => count(app, "sshHosts.submit") === 1);
  expect(args(app, "sshHosts.submit")).toEqual({
    promptId: "p-s-box",
    value: "open sesame",
  });
  // Up once the word is taken: the host's list says so.
  await openList(app);
  await app.waitUntil(() => !app.shows("label:box >> label:Connect"));
});

test("on a host that reaches its hosts for a command at a time, every host is picked as it is", async () => {
  const app = await picker({ urlScheme: "yuki://fixture/phase2" });
  await openList(app);
  const shown = app.texts().join("\n");
  expect(shown).toContain("Connected - SSH");
  expect(shown).toContain("Not tested - SSH");
  expect(shown).toContain("Failed - SSH");
  expect(app.shows("label:box >> label:Connect")).toBe(false);
  await app.press("label:box");
  await app.waitUntil(() => picks(app).length === 1);
  expect(picks(app)).toEqual(["pick m-box"]);
});

test("a host that is up but whose remote program is not running, or waits to be swapped, says so under its name, and is picked as any host that is up", async () => {
  const app = await picker({
    urlScheme: "yuki://fixture/picker-program-failed",
  });
  await openList(app);
  expect(app.texts()).toContain("Connected · Remote program not running");
  // In place of the "Connected - SSH" every host that is up has.
  expect(app.texts()).not.toContain("Connected - SSH");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  expect(app.texts()).toContain("lab");
  expect(count(app, "sshHosts.connect")).toBe(0);
  const update = await picker({
    urlScheme: "yuki://fixture/picker-program-update",
  });
  await openList(update);
  expect(update.texts()).toContain("Connected · Update pending");
  const zh = await picker({
    urlScheme: "yuki://fixture/picker-program-failed",
    locale: "zh-CN",
  });
  await openList(zh, true);
  expect(zh.texts()).toContain("已连接 · 远端程序未启动");
});

test("Add remote host opens the form where the picker is; what it adds is in the list, not picked", async () => {
  const app = await picker();
  await openList(app);
  await app.press("label:Add remote host");
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.waitFor("label:Add SSH host");
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Host or alias"));
  expect(picks(app)).toEqual([]);

  await openList(app);
  await app.press("label:Add remote host");
  await app.waitFor("label:Host or alias");
  await app.type("label:Host or alias", "pi@pi.local");
  await app.press("label:Add SSH host >> label:Add host");
  await app.waitUntil(() => count(app, "sshHosts.add") === 1);
  await app.waitUntil(() => !app.shows("label:Host or alias"));
  await openList(app);
  // Named as the host names one with no name given: `user@host`.
  await app.waitFor("label:pi@pi.local");
  expect(app.texts()).toContain("Disconnected - SSH");
  expect(app.shows("label:pi@pi.local >> label:Connect")).toBe(true);
  expect(picks(app)).toEqual([]);
});

test("a host without the section's op lists this computer alone, with no way to add a host", async () => {
  const app = await picker({ urlScheme: "yuki://fixture/plain" });
  await app.press(trigger());
  await app.waitFor("text:Project host");
  expect(app.texts()).toContain("This computer");
  expect(app.shows("label:lab")).toBe(false);
  expect(app.shows("label:Add remote host")).toBe(false);
});

test("in Chinese", async () => {
  const app = await picker({ locale: "zh-CN" });
  await openList(app, true);
  const shown = app.texts().join("\n");
  for (const text of [
    "项目所在主机",
    "本机",
    "studio - 本机",
    "已连接 - SSH",
    "正在部署… - SSH",
    "未连接 - SSH",
    "添加远程主机",
    "添加 SSH 主机 · 通过 SSH 使用一台现成的机器",
  ]) {
    expect(shown).toContain(text);
  }
  expect(app.shows("label:box >> label:连接")).toBe(true);
  await app.press("label:box >> label:连接");
  await app.waitUntil(() => picks(app).length === 1);
  expect(picks(app)).toEqual(["pick m-box"]);
});

test("on a phone the list is a sheet: titled by what is picked, closed by its button, picking closes it", async () => {
  const app = await picker({ width: 390 });
  expect(app.shows(trigger())).toBe(true);
  await app.press(trigger());
  await app.waitFor("label:lab");
  const shown = app.texts().join("\n");
  expect(shown).toContain("This computer");
  expect(shown).toContain("Disconnected - SSH");
  expect(app.shows("label:Add remote host")).toBe(true);
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:box"));
  expect(picks(app)).toEqual(["pick m-lab"]);
  // A host not up: Connect in the sheet picks it and brings it up.
  await app.press(trigger());
  await app.waitFor("label:box");
  await app.press("label:box >> label:Connect");
  await app.waitUntil(() => picks(app).length === 2);
  expect(picks(app).at(-1)).toBe("pick m-box");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
});
