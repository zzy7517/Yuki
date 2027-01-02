import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { forgetKeyCommand } from "../src/pages/settings/ssh/forget-key";
import { FIXED_SSH_NOW } from "./fixtures/ssh-fake";

const fixture = "./fixtures/ssh-hosts.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls so far, each its own line as the fixture writes them. */
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
/** The arguments of the last call of `sshHosts.x`, as the host was given them. */
const args = (app: App, name: string) => {
  const line = calls(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const count = (app: App, name: string) =>
  calls(app).filter((line) => line.startsWith(`${name} `)).length;

/**
 * A popup is pressed once it has finished opening: while it moves, a press where its row is
 * going reaches what lies under it.
 */
async function settled(app: App, selector: string) {
  let last: string | undefined;
  await app.waitUntil(() => {
    const now = JSON.stringify(app.layout(selector));
    const still = now !== undefined && now === last;
    last = now;
    return still;
  });
}

/** The dialog's own buttons, named within it: the page behind may have one of the same name. */
const inAdd = (label: string) => `label:Add SSH host >> label:${label}`;

async function pane(
  options: {
    width?: number;
    height?: number;
    locale?: "en-US" | "zh-CN";
    urlScheme?: string;
    platform?: "web";
    /** A manual or pinned clock, which the test moves or pins. */
    clock?: { time?: number };
    /** What the page shows once it is drawn; a host's name unless it has none to list. */
    ready?: string;
  } = {},
) {
  const app = await open(fixture, {
    width: options.width ?? 1440,
    height: options.height ?? 1000,
    locale: options.locale ?? "en-US",
    urlScheme: options.urlScheme ?? "yuki://fixture/settings",
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor(options.ready ?? "text:build");
  return app;
}

/** The row's menu, open alone: one open already is dismissed first. */
async function menu(app: App, name: string) {
  if (app.shows("label:Edit…")) {
    await app.keyboard.press("escape");
  }
  await app.waitUntil(() => !app.shows("label:Edit…"));
  await app.press(`label:Actions for ${name}`);
  await app.waitFor("label:Edit…");
}

for (const width of [1440, 834, 390]) {
  test(`Machines lists the primary and each SSH host once at ${width}`, async () => {
    const app = await pane({
      width,
      urlScheme: "yuki://fixture/combined-single",
      ready: "text:studio",
    });
    if (width === 390) {
      await app.press("label:Back");
      await app.waitFor("label:Machines");
      expect(app.texts()).toContain("2 online");
    }
    expect(app.shows("label:SSH hosts")).toBe(false);
    await app.press("label:Machines");
    expect(
      app.texts().filter((name) => name === "studio" || name === "lab"),
    ).toEqual(["studio", "lab"]);
    expect(app.shows("label:Actions for studio")).toBe(false);
    expect(app.layout("label:Add host")?.clipped).toBe(false);
    expect(count(app, "layerfs.status")).toBe(0);
    await app.press("label:studio");
    await app.waitFor("text:Running on this machine");
    expect(app.shows("id:layerfs-m-studio")).toBe(false);
    expect(app.shows("id:rust-accel-panel-m-studio")).toBe(false);
    expect(count(app, "layerfs.status")).toBe(0);
    await app.press(
      width === 390 ? "label:studio >> label:Back" : "label:Close",
    );
    await app.waitUntil(() => !app.shows("text:Running on this machine"));
    await app.press("label:lab");
    await app.waitFor("text:9f2c71e");
    expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-lab" });
    expect(app.shows("id:layerfs-m-lab")).toBe(false);
    expect(app.shows("id:rust-accel-panel-m-lab")).toBe(false);
    expect(count(app, "layerfs.status")).toBe(0);
    app.dispose();
  });
}

test("the settings picker shows SSH status and allows offline selection without connecting", async () => {
  const app = await pane({
    width: 1440,
    urlScheme: "yuki://fixture/combined",
    ready: "text:studio",
  });
  await app.press("label:Agents");
  expect(app.accessibility("role:tab[lab]")?.description).toBe(
    "SSH · Connected · lab@lab",
  );
  await app.press("label:box");
  expect(app.accessibility("role:tab[box]")?.selected).toBe(true);
  expect(app.shows("role:tab[box] >> text:Offline")).toBe(true);
  expect(count(app, "sshHosts.connect")).toBe(0);
  expect(app.shows("label:Add host")).toBe(false);
  await app.press("label:Machines");
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
});

test("each host is listed in its group with how it is reached, its key, and how its connection stands", async () => {
  const app = await pane();
  await app.waitFor("text:From ~/.ssh/config");
  const texts = app.texts();
  const shown = texts.join("\n");
  for (const text of [
    "SSH hosts",
    "Sync ~/.ssh/config",
    "Add host",
    "9 hosts",
    // The two groups, the config's first.
    "From ~/.ssh/config",
    "Added by hand",
    // A host that is up: its address and the name of its key file, not the whole path.
    "lab",
    "lab@lab",
    "· id_lab",
    "Connected",
    // One not connected says no status at all; one being brought up says which stage.
    "box",
    "ada@box.internal",
    "Deploying…",
    "Putting Yuki's program on build…",
    "The program runs on build, reached over your own SSH connection. Your code and files stay where they are",
    "Connecting…",
    "Checking edge for what it has…",
    "Reconnecting…",
    "The connection dropped; getting it back…",
    // A changed key: the command for the user's own file is here, not only in Details.
    "In your own known_hosts, to forget the old key:",
    "ssh-keygen -R vault.internal",
    "deploy@build.internal:2222",
    // Each way of failing, in a word.
    "Auth failed",
    // One whose first connection never went through, given up: not "re-".
    "Connection failed",
    "Error",
    "The host did not accept a key: the user name may be wrong, the key may not be allowed there, or it is not loaded in the ssh agent.",
    "Check the user name and the key; load an encrypted key with ssh-add, then try again.",
    "Free up space on the host, then connect again.",
  ]) {
    expect(shown).toContain(text);
  }
  // The order: the config's two, then the six added by hand.
  const order = [
    "lab",
    "relay",
    "build",
    "edge",
    "nas",
    "old-box",
    "broken",
    "vault",
    "box",
  ].map((name) => shown.indexOf(`\n${name}\n`));
  expect(
    order.every(
      (at, at2) => at >= 0 && (at2 === 0 || at > expectPresent(order[at2 - 1])),
    ),
  ).toBe(true);
  // The whole identity path is not the list's to show, only the file's name.
  expect(texts).not.toContain("/home/dev/.ssh/id_lab");
  // What the button does follows the status: down, nothing to press, again, or again from the start.
  expect(app.shows("label:Disconnect")).toBe(true);
  expect(app.enabled("label:Disconnect")).toBe(true);
  expect(app.shows("label:Connect")).toBe(true);
  expect(app.shows("label:Reconnect")).toBe(true);
  expect(app.shows("label:Retry")).toBe(true);
  expect(app.enabled("label:Connecting >> nth=0")).toBe(false);
  // Each row has its actions; other ways of adding a machine are not this page's.
  for (const name of ["lab", "box", "broken"]) {
    expect(app.shows(`label:Actions for ${name}`)).toBe(true);
  }
  expect(app.shows("label:Add machine")).toBe(false);
});

test("a host whose key changed offers its Details, where the way to forget the old key is, instead of a retry", async () => {
  const app = await pane();
  // Said as every failure is, in the host's sentences; the button is not a retry.
  expect(
    app.texts().some((text) => text.startsWith("The host's key has changed")),
  ).toBe(true);
  expect(
    app.texts().some((text) => text.startsWith("If the host was rebuilt")),
  ).toBe(true);
  await app.press("label:vault: details >> nth=0");
  await app.waitFor("text:vault: details");
  await app.waitUntil(() => count(app, "sshHosts.details") === 1);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-vault" });
  expect(count(app, "sshHosts.connect")).toBe(0);
  expect(app.shows("label:Copy log")).toBe(false);
});

test("a host whose remote program did not start there says so under its status, then why and what to do in the host's words", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/program-failed" });
  await app.waitFor("text:The remote program is not running");
  // The connection itself is up: the row still says Connected, with Disconnect.
  expect(
    app
      .texts()
      .some((text) => text.startsWith("The host's system has no glibc")),
  ).toBe(true);
  expect(
    app.texts().some((text) => text.startsWith("Use a host with glibc")),
  ).toBe(true);
  expect(app.shows("label:Disconnect")).toBe(true);
  // Nothing is said of it in Chinese but the host's own sentences, which stay English.
  const zh = await pane({
    urlScheme: "yuki://fixture/program-failed",
    locale: "zh-CN",
  });
  await zh.waitFor("text:远端程序没有启动");
  expect(
    zh
      .texts()
      .some((text) => text.startsWith("The host's system has no glibc")),
  ).toBe(true);
});

test("a host whose remote program waits there to be swapped for a newer one says so in a muted line", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/program-update" });
  await app.waitFor(
    "text:The remote program has an update; it is put on at the next connection, once what runs there has finished and been read",
  );
  expect(app.shows("text:The remote program is not running")).toBe(false);
  expect(app.shows("label:Disconnect")).toBe(true);
  const zh = await pane({
    urlScheme: "yuki://fixture/program-update",
    locale: "zh-CN",
  });
  await zh.waitFor(
    "text:远端程序有更新，等那边跑着的结束、说过的话读完，下次连接时换上",
  );
});

test("Connect brings a connection up; the row follows it and ends with Disconnect", async () => {
  const app = await pane();
  await app.press("label:Connect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  expect(args(app, "sshHosts.connect")).toEqual({ hostId: "s-box" });
  // The row says what is being done as it is, then that it is up; a host up has Disconnect.
  await app.waitUntil(
    () => app.texts().filter((text) => text === "Connected").length === 2,
  );
  expect(app.shows("label:Disconnect >> nth=1")).toBe(true);
  expect(app.shows("label:Connect")).toBe(false);

  // And down again: only lab is left up.
  await app.press("label:Disconnect >> nth=1");
  await app.waitUntil(() => count(app, "sshHosts.disconnect") === 1);
  expect(args(app, "sshHosts.disconnect")).toEqual({ hostId: "s-box" });
  await app.waitUntil(
    () => app.texts().filter((text) => text === "Connected").length === 1,
  );
  expect(app.shows("label:Connect")).toBe(true);
});

/** How many times a text is on the page. */
const times = (app: App, text: string) =>
  app.texts().filter((one) => one === text).length;

test("a connection that comes up at once never says it is being brought up; the button is not to be pressed from the press", async () => {
  const app = await pane({ clock: { time: FIXED_SSH_NOW } });
  // `edge`, being brought up already, is the one row that says so; `box` is simply not connected.
  expect(times(app, "Connecting…")).toBe(1);
  const connect = "id:ssh-host-action-s-box >> label:Connect";
  await app.press(connect);
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  // From the press: nothing more to press, and nothing new said.
  await expectPresent(app.clock).runFor(20);
  expect(app.enabled(connect)).toBe(false);
  expect(times(app, "Connecting…")).toBe(1);
  // Up within the moment: the row goes from not connected to connected, saying nothing between.
  await expectPresent(app.clock).runFor(100);
  expect(times(app, "Connected")).toBe(2);
  expect(times(app, "Connecting…")).toBe(1);
  expect(app.texts().some((text) => text.startsWith("Checking box"))).toBe(
    false,
  );
  expect(app.shows("label:Disconnect >> nth=1")).toBe(true);
});

test("a connection that lasts is said to be only once it has lasted a moment; until then the row is as it stood, its button closed", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/connect-slow",
    clock: { time: FIXED_SSH_NOW },
  });
  const row = "id:ssh-host-row-s-nas";
  const again = "id:ssh-host-action-s-nas >> label:Reconnect";
  const said = (text: string) => app.shows(`${row} >> text:${text}`);
  // A refused sign-in, with why and what to do, and the way to try again.
  expect(said("Auth failed")).toBe(true);
  expect(
    app
      .texts()
      .some((text) => text.startsWith("The host did not accept a key")),
  ).toBe(true);
  await app.press(again);
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  // From the press: nothing more to press, and nothing new said.
  await expectPresent(app.clock).runFor(20);
  expect(app.enabled(again)).toBe(false);
  expect(said("Auth failed")).toBe(true);
  expect(said("Connecting…")).toBe(false);
  await expectPresent(app.clock).runFor(250);
  expect(said("Auth failed")).toBe(true);
  expect(said("Connecting…")).toBe(false);
  expect(app.texts().some((text) => text.startsWith("Checking nas"))).toBe(
    false,
  );
  // Once it has lasted a moment: what is being done, as the SSH hosts page says it, and the
  // button says so too; the failure is not said meanwhile.
  await expectPresent(app.clock).runFor(100);
  expect(said("Connecting…")).toBe(true);
  expect(app.shows("id:ssh-host-action-s-nas >> label:Connecting")).toBe(true);
  expect(app.enabled("id:ssh-host-action-s-nas >> label:Connecting")).toBe(
    false,
  );
  expect(app.texts().some((text) => text.startsWith("Checking nas"))).toBe(
    true,
  );
  expect(said("Auth failed")).toBe(false);
  // Refused as before: said as soon as the host says it, and the way to try again is back.
  await expectPresent(app.clock).runFor(1300);
  expect(said("Auth failed")).toBe(true);
  expect(said("Connecting…")).toBe(false);
  expect(app.enabled(again)).toBe(true);
});

test("a test is said to be under way only once it has lasted a moment; the menu is closed to it from the first moment", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/slow",
    clock: { time: FIXED_SSH_NOW },
  });
  await menu(app, "box");
  await settled(app, "label:Test connection");
  await app.press("label:Test connection");
  await app.waitUntil(() => count(app, "sshHosts.test") === 1);
  await expectPresent(app.clock).runFor(20);
  expect(app.enabled("label:Actions for box")).toBe(false);
  expect(app.shows("text:Testing…")).toBe(false);
  await expectPresent(app.clock).runFor(350);
  expect(app.shows("text:Testing…")).toBe(true);
  expect(app.enabled("label:Actions for box")).toBe(false);
  await expectPresent(app.clock).runFor(1200);
  expect(app.shows("text:Testing…")).toBe(false);
  expect(app.enabled("label:Actions for box")).toBe(true);
});

test("a refused sign-in is connected again; what the host then says is a toast too", async () => {
  const app = await pane();
  await app.press("label:Reconnect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  expect(args(app, "sshHosts.connect")).toEqual({ hostId: "s-nas" });
  // It is refused as before: the row says so still, with the way to try again.
  await app.waitUntil(() => calls(app).length >= 1);
  await app.waitFor("text:Auth failed");
  expect(app.shows("label:Reconnect")).toBe(true);
});

test("a host up or being brought up is left as it is by Connect, and Test connection is closed to it", async () => {
  const app = await pane();
  await menu(app, "lab");
  await settled(app, "label:Test connection");
  expect(app.enabled("label:Test connection")).toBe(false);
  await menu(app, "build");
  await settled(app, "label:Test connection");
  expect(app.enabled("label:Test connection")).toBe(false);
  // One simply not connected is tested.
  await menu(app, "box");
  await settled(app, "label:Test connection");
  expect(app.enabled("label:Test connection")).toBe(true);
});

test("on a pointer that can hover, Connect shows itself only while the row is hovered or focused", async () => {
  const app = await pane({ platform: "web" });
  const action = "id:ssh-host-action-s-box";
  // In its place, but not shown; one that takes a connection down is always shown.
  expect(app.viewStyle(action)?.opacity).toBe(0);
  expect(app.viewStyle("id:ssh-host-action-s-lab")?.opacity).toBe(1);
  await app.hover("id:ssh-host-row-s-box");
  await app.waitUntil(() => app.viewStyle(action)?.opacity === 1);
  await app.hover("id:ssh-host-row-s-lab");
  await app.waitUntil(() => app.viewStyle(action)?.opacity === 0);
});

test("Test connection asks the host to connect once; the row says it, then a toast says what came of it", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/slow" });
  await menu(app, "box");
  await settled(app, "label:Test connection");
  await app.press("label:Test connection");
  await app.waitUntil(() => count(app, "sshHosts.test") === 1);
  expect(args(app, "sshHosts.test")).toEqual({ hostId: "s-box" });
  // While it is at it, the row says so where the status stands, and offers nothing else.
  await app.waitFor("text:Testing…");
  expect(app.enabled("label:Actions for box")).toBe(false);
  await app.waitUntil(() => !app.shows("text:Testing…"));
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Connected");

  // One that fails: the toast says what to do about it, in the host's sentences.
  await menu(app, "nas");
  await app.press("label:Test connection");
  await app.waitUntil(() => count(app, "sshHosts.test") === 2);
  await app.waitUntil(() =>
    app.texts().some((text) => text === "Connection test failed"),
  );
  expect(
    app
      .texts()
      .some(
        (text) =>
          text.startsWith("The host did not accept a key") &&
          text.endsWith("then try again."),
      ),
  ).toBe(true);
});

test("Details show what the program on the computer said of itself, without a duplicate log block or remote sessions block", async () => {
  const app = await pane();
  await menu(app, "lab");
  await app.press("label:Details…");
  await app.waitUntil(() => count(app, "sshHosts.details") === 1);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-lab" });
  await app.waitFor("text:lab: details");
  await settled(app, "text:9f2c71e");
  // The dialog stays compact and centred.
  expect(expectPresent(app.layout("text:lab: details")).y).toBeGreaterThan(200);
  const shown = app.texts().join("\n");
  for (const text of [
    "Program",
    "9f2c71e",
    "v24.11.1",
    "Linux · x64 · glibc",
    "Linux",
    "/home/lab",
  ]) {
    expect(shown).toContain(text);
  }
  // Host logs moved to Settings › Logs and remote sessions are removed from SSH Details.
  expect(shown).not.toContain("program 9f2c71e started (pid 4821)");
  expect(app.shows("label:Copy log")).toBe(false);
  expect(app.shows("text:Sessions on that computer")).toBe(false);
  expect(count(app, "sshHosts.sessions")).toBe(0);
  expect(count(app, "sshHosts.stopSession")).toBe(0);
});

async function details(
  scheme = "sessions",
  locale: "en-US" | "zh-CN" = "en-US",
  width = 1440,
  height = 1000,
  time = FIXED_SSH_NOW,
) {
  const app = await pane({
    urlScheme: `yuki://fixture/${scheme}`,
    locale,
    width,
    height,
    clock: { time },
  });
  if (locale === "zh-CN") {
    await app.press("label:lab 的操作");
    await app.waitFor("label:详情…");
    await app.press("label:详情…");
    await app.waitFor("text:lab：详情");
  } else {
    await menu(app, "lab");
    await app.press("label:Details…");
    await app.waitFor("text:lab: details");
  }
  await app.waitUntil(() => count(app, "sshHosts.details") === 1);
  return app;
}

test("SSH details stay compact without LayerFS or logs and keep Machines fixed on scroll", async () => {
  const app = await details("layer-ready", "en-US", 938, 220);
  const background = "label:Actions for lab";
  const title = "text:lab: details";
  const last = "text:Linux · x64 · glibc";
  await settled(app, "text:9f2c71e");
  expect(app.shows("label:Copy log")).toBe(false);
  expect(app.shows("text:Sessions on that computer")).toBe(false);
  expect(app.shows("id:layerfs-m-lab")).toBe(false);
  expect(app.shows("id:rust-accel-panel-m-lab")).toBe(false);
  expect(count(app, "sshHosts.sessions")).toBe(0);
  expect(count(app, "layerfs.status")).toBe(0);
  const behind = expectPresent(app.layout(background)).y;
  const header = expectPresent(app.layout(title)).y;

  await app.wheel("text:Home", { x: 0, y: 1200 });
  expect(app.layout(last)?.clipped).toBe(false);
  expect(app.layout(background)?.y).toBe(behind);
  expect(app.layout(title)?.y).toBe(header);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(title));
});

test("Details omit remote sessions, LayerFS, and Rust acceleration panels even when the host advertises them", async () => {
  const app = await details("sessions-layer-ready", "en-US");
  await settled(app, "text:9f2c71e");
  const shown = app.texts().join("\n");
  for (const text of [
    "Program",
    "9f2c71e",
    "v24.11.1",
    "Linux · x64 · glibc",
    "Linux",
    "/home/lab",
  ]) {
    expect(shown).toContain(text);
  }
  expect(app.shows("id:layerfs-m-lab")).toBe(false);
  expect(app.shows("id:rust-accel-panel-m-lab")).toBe(false);
  expect(app.shows("text:LayerFS workspaces")).toBe(false);
  expect(app.shows("text:Sessions on that computer")).toBe(false);
  expect(app.shows("text:No session is running there")).toBe(false);
  expect(count(app, "sshHosts.sessions")).toBe(0);
  expect(count(app, "sshHosts.stopSession")).toBe(0);
  expect(count(app, "layerfs.status")).toBe(0);
  app.dispose();

  const zh = await details("sessions-layer-ready", "zh-CN");
  await settled(zh, "text:9f2c71e");
  expect(zh.shows("id:layerfs-m-lab")).toBe(false);
  expect(zh.shows("text:LayerFS 工作空间")).toBe(false);
  expect(zh.shows("text:那台机器上的会话")).toBe(false);
  expect(zh.shows("text:那台机器上没有在跑的会话")).toBe(false);
  expect(count(zh, "sshHosts.sessions")).toBe(0);
  expect(count(zh, "sshHosts.stopSession")).toBe(0);
  expect(count(zh, "layerfs.status")).toBe(0);
  zh.dispose();

  const phone = await details("sessions-layer-ready", "en-US", 390, 844);
  await settled(phone, "text:9f2c71e");
  expect(phone.shows("id:layerfs-m-lab")).toBe(false);
  expect(phone.shows("text:Sessions on that computer")).toBe(false);
  expect(count(phone, "sshHosts.sessions")).toBe(0);
  expect(count(phone, "sshHosts.stopSession")).toBe(0);
  expect(count(phone, "layerfs.status")).toBe(0);
  phone.dispose();
});

test("Edit opens the form with the host as it is", async () => {
  const app = await pane();
  await menu(app, "nas");
  await app.press("label:Edit…");
  await app.waitFor("label:Edit SSH host");
  expect(app.value("label:Host or alias")).toBe("nas.local");
  expect(app.value("label:Port")).toBe("2222");
  expect(app.shows("label:Fill from ~/.ssh/config…")).toBe(false);
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Edit SSH host"));
});

test("Remove… in a row's menu is an item as the others; the red is in its confirmation", async () => {
  const app = await pane();
  await menu(app, "box");
  await settled(app, "label:Remove…");
  // On the page, the way out reads as every other item: only once it is asked about is it red.
  expect(app.spanStyle("text:Remove…").color).toBe(
    app.spanStyle("text:Edit…").color,
  );
  await app.press("label:Remove…");
  await app.waitFor("text:Remove this SSH host?");
  expect(app.spanStyle("text:Remove…").color).not.toBe(
    app.spanStyle("text:Cancel").color,
  );
});

test("host and port errors wait for blur and clear as each field is corrected", async () => {
  const app = await pane();
  await app.press("label:Add host");
  const host = "label:Host or alias";
  const port = "label:Port";
  const missing = "text:Enter a host or alias.";
  const range = "text:Enter a port from 1 to 65535.";
  await app.waitFor(host);
  expect(app.shows(missing)).toBe(false);
  await app.clear(port);
  await app.waitFor(missing);
  expect(app.shows(range)).toBe(false);
  await app.type(host, "b");
  await app.waitFor(range);
  await app.type(host, "uild");
  expect(app.shows(missing)).toBe(false);
  expect(app.enabled(inAdd("Add host"))).toBe(false);
  await app.type(port, "2222");
  expect(app.shows(range)).toBe(false);
  expect(app.enabled(inAdd("Add host"))).toBe(true);
  expect(app.value(host)).toBe("build");
});

test("Add host opens with the focus on the host field, and Cancel is a quiet way out", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("text:Add SSH host");
  // The field a person starts with has the focus: a key pressed lands in it.
  await app.keyboard.press("b");
  expect(app.value("label:Host or alias")).toBe("b");
  // Cancel is bare text, as a way out is; the affirmative action is the one with a box.
  expect(app.viewStyle(inAdd("Cancel"))?.backgroundColor).toBeUndefined();
  expect(app.viewStyle(inAdd("Add host"))?.backgroundColor).toBeDefined();
});

test("Remove asks first, then forgets the host; how many projects left with it is said", async () => {
  const app = await pane();
  await menu(app, "nas");
  await app.press("label:Remove…");
  await app.waitFor("text:Remove this SSH host?");
  // What comes of it is said first; a host that is not connected has no connection to close.
  expect(app.texts()).toContain(
    "nas is forgotten. Nothing on the computer is removed, and the sessions running there go on. Its projects leave the list; the chats and tasks on them are kept, and the projects come back if you add the host again.",
  );
  expect(
    app
      .texts()
      .some((text) => text.includes("The connection to it is closed.")),
  ).toBe(false);
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.texts().includes("Remove this SSH host?"));
  expect(app.texts()).toContain("admin@nas.local:2222");

  await menu(app, "nas");
  await app.press("label:Remove…");
  const confirm = "label:Remove this SSH host? >> label:Remove…";
  await app.waitFor(confirm);
  await settled(app, confirm);
  await app.press(confirm);
  await app.waitUntil(() => !app.texts().includes("admin@nas.local:2222"));
  expect(args(app, "sshHosts.remove")).toEqual({ hostId: "s-nas" });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Removed nas");
  expect(app.texts()).toContain(
    "Its 1 project left the list; it comes back if you add the host again.",
  );

  // A host that is connected: that its connection is closed is said too.
  await menu(app, "lab");
  await app.press("label:Remove…");
  await app.waitFor("text:Remove this SSH host?");
  expect(
    app
      .texts()
      .some((text) => text.includes("The connection to it is closed.")),
  ).toBe(true);
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.texts().includes("Remove this SSH host?"));
});

test("Sync ~/.ssh/config brings in every alias not added yet; with nothing new it says so", async () => {
  const app = await pane();
  await app.press("label:Sync ~/.ssh/config");
  await app.waitUntil(() => count(app, "sshHosts.importConfig") === 1);
  expect(args(app, "sshHosts.importConfig")).toEqual({
    aliases: ["edge", "pi"],
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Synced 2 hosts");
  // Both are in the config's group now.
  await app.waitFor("text:Added by hand");
  const shown = app.texts().join("\n");
  expect(shown.indexOf("\nedge\n")).toBeGreaterThan(
    shown.indexOf("From ~/.ssh/config"),
  );
  expect(shown.indexOf("\nedge\n")).toBeLessThan(
    shown.indexOf("Added by hand"),
  );
});

test("Add host opens the form, and the host it adds is listed, not connected", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("label:Add SSH host");
  expect(app.enabled(inAdd("Add host"))).toBe(false);
  await app.type("label:Host or alias", "lab@127.0.0.1:2222");
  await app.press(inAdd("Add host"));
  await app.waitUntil(() => count(app, "sshHosts.add") === 1);
  expect(args(app, "sshHosts.add")).toEqual({
    name: "",
    host: "127.0.0.1",
    port: 2222,
    username: "lab",
    identityFile: "",
    proxyCommand: "",
    jumpHost: "",
  });
  await app.waitUntil(() => !app.shows("label:Host or alias"));
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("lab@127.0.0.1 added");
});

test("a refused host is said in the dialog, and the form stays", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.type("label:Host or alias", "admin@nas.local:2222");
  await app.type("label:Identity file", "/nope/id");
  await app.press(inAdd("Add host"));
  await app.waitFor("text:There is no file at that path on this machine.");
  expect(app.shows("label:Host or alias")).toBe(true);
  expect(app.texts()).not.toContain("edge added");
});

test("Advanced says what each of its two fields is", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  expect(
    app.texts().some((text) => text.includes("ssh runs this command")),
  ).toBe(false);
  await app.press("label:Advanced");
  await app.waitFor("label:Jump host");
  const shown = app.texts().join("\n");
  expect(shown).toContain(
    "ssh runs this command in a shell on this computer when it connects. Paste only one you understand",
  );
  expect(shown).toContain(
    "Connect through this host instead (ssh -J). Leave the proxy command empty when you use it",
  );
});

test("the config's aliases are a page of their own: one fills the form in, or all are added", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  expect(app.value("label:Port")).toBe("22");
  expect(app.enabled(inAdd("Add host"))).toBe(false);
  // The form itself asks nothing of the config: only the page does.
  expect(
    calls(app).some((line) => line.startsWith("sshHosts.configHosts")),
  ).toBe(false);

  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.waitFor("label:Choose from ~/.ssh/config >> label:edge");
  const shown = app.texts();
  expect(shown).toContain("root@edge.example");
  expect(shown).toContain("/home/dev/.ssh/id_edge");
  expect(shown).toContain("Added");
  expect(app.shows("label:Fill from ~/.ssh/config…")).toBe(false);
  expect(app.shows("label:Add all (2)")).toBe(true);

  // A filter that matches nothing says so.
  await app.type("label:Filter hosts", "nothing");
  await app.waitFor("text:No matching hosts");
  await app.clear("label:Filter hosts");
  await app.waitFor("label:Choose from ~/.ssh/config >> label:edge");

  await app.press("label:Choose from ~/.ssh/config >> label:edge");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("sshHosts.resolveConfigHost")),
  );
  expect(args(app, "sshHosts.resolveConfigHost")).toEqual({ alias: "edge" });
  // Back on the form, filled; the identity file is left to the config's keys, which it names.
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitUntil(() => app.value("label:Host or alias") === "edge");
  expect(app.value("label:Name")).toBe("edge");
  expect(app.value("label:Username")).toBe("root");
  expect(app.value("label:Port")).toBe("22");
  expect(app.value("label:Identity file")).toBe("");
  expect(app.texts()).toContain(
    "Keys in the config: /home/dev/.ssh/id_edge, /home/dev/.ssh/id_old",
  );
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Filled from edge. Check it, then save");
  expect(app.enabled(inAdd("Add host"))).toBe(true);

  // Advanced holds the proxy command and the jump host, closed until asked.
  expect(app.shows("label:Proxy command")).toBe(false);
  await app.press("label:Advanced");
  await app.waitFor("label:Jump host");
  await app.type("label:Jump host", "bastion");
  await app.press(inAdd("Add host"));
  await app.waitUntil(() => count(app, "sshHosts.add") === 1);
  expect(args(app, "sshHosts.add")).toEqual({
    name: "edge",
    host: "edge",
    port: 22,
    username: "root",
    identityFile: "",
    proxyCommand: "",
    jumpHost: "bastion",
  });
  await app.waitUntil(() => !app.shows("label:Host or alias"));
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("edge added");
});

test("leaving the config picker via Escape, Close, backdrop, or Back returns to a usable form without a stale required error", async () => {
  const app = await pane();
  const missing = "text:Enter a host or alias.";

  // Escape from the config picker returns to the form, and Escape again closes the modal.
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitFor("label:Host or alias");
  expect(app.shows(missing)).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Host or alias"));

  // Close (X) from the config picker returns to the form, which remains interactive and closable.
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.press("label:Choose from ~/.ssh/config >> label:Close");
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitFor("label:Host or alias");
  expect(app.shows(missing)).toBe(false);
  await app.type("label:Host or alias", "demo");
  expect(app.value("label:Host or alias")).toBe("demo");
  await app.press(inAdd("Close"));
  await app.waitUntil(() => !app.shows("label:Host or alias"));

  // Backdrop click from the config picker returns to the form, and another backdrop click closes it.
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.press("id:modal-backdrop", { position: { x: 10, y: 10 } });
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitFor("label:Host or alias");
  expect(app.shows(missing)).toBe(false);
  await app.press("id:modal-backdrop", { position: { x: 10, y: 10 } });
  await app.waitUntil(() => !app.shows("label:Host or alias"));

  // Back from the config picker returns to the form without a stale required error, and Cancel closes it.
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.press("label:Choose from ~/.ssh/config >> label:Back");
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitFor("label:Host or alias");
  expect(app.shows(missing)).toBe(false);
  await app.press(inAdd("Cancel"));
  await app.waitUntil(() => !app.shows("label:Host or alias"));
});

test("a removed config host stays pickable in Fill from ~/.ssh/config… without being re-added by Sync or Add all", async () => {
  const app = await pane();
  // Remove `lab` (which came from ~/.ssh/config).
  await menu(app, "lab");
  await app.press("label:Remove…");
  const confirm = "label:Remove this SSH host? >> label:Remove…";
  await app.waitFor(confirm);
  await settled(app, confirm);
  await app.press(confirm);
  await app.waitUntil(() => !app.shows("label:Actions for lab"));

  // Sync skips the removed host and only imports the new ones.
  await app.press("label:Sync ~/.ssh/config");
  await app.waitUntil(() => count(app, "sshHosts.importConfig") === 1);
  expect(args(app, "sshHosts.importConfig")).toEqual({
    aliases: ["edge", "pi"],
  });
  await app.waitUntil(() => !app.shows("label:Actions for lab"));

  // In Fill from ~/.ssh/config…, `lab` is listed and selectable to re-fill, while Add all counts 0 new hosts.
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("text:Choose from ~/.ssh/config");
  await app.waitFor("label:Choose from ~/.ssh/config >> label:lab");
  expect(app.shows("label:No new hosts to add")).toBe(true);
  expect(app.enabled("label:No new hosts to add")).toBe(false);
  expect(app.enabled("label:Choose from ~/.ssh/config >> label:lab")).toBe(
    true,
  );

  // Picking `lab` fills the form and lets the user re-add it.
  await app.press("label:Choose from ~/.ssh/config >> label:lab");
  await app.waitUntil(() => count(app, "sshHosts.resolveConfigHost") === 1);
  expect(args(app, "sshHosts.resolveConfigHost")).toEqual({ alias: "lab" });
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitUntil(() => app.value("label:Host or alias") === "lab");
  expect(app.value("label:Username")).toBe("lab");
  await app.press(inAdd("Add host"));
  await app.waitUntil(() => count(app, "sshHosts.add") === 1);
  await app.waitUntil(() => !app.shows("label:Host or alias"));
  await app.waitFor("label:Actions for lab");
});

test("Add all brings in every alias not added yet from the page", async () => {
  const app = await pane();
  await app.press("label:Add host");
  await app.waitFor("label:Host or alias");
  await app.press("label:Fill from ~/.ssh/config…");
  await app.waitFor("label:Add all (2)");
  await app.press("label:Add all (2)");
  await app.waitUntil(() => count(app, "sshHosts.importConfig") === 1);
  expect(args(app, "sshHosts.importConfig")).toEqual({
    aliases: ["edge", "pi"],
  });
  // Done, the dialog closes with what was added.
  await app.waitUntil(() => !app.shows("text:Choose from ~/.ssh/config"));
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("2 hosts imported from ~/.ssh/config");
});

test("one is said in the singular: a host counted, one synced, one imported", async () => {
  const single = await pane({
    urlScheme: "yuki://fixture/single",
    ready: "text:lab",
  });
  expect(single.texts()).toContain("1 host");
  expect(single.texts()).not.toContain("1 hosts");

  const synced = await pane({ urlScheme: "yuki://fixture/one-new" });
  await synced.press("label:Sync ~/.ssh/config");
  await synced.waitUntil(() => count(synced, "sshHosts.importConfig") === 1);
  expect(args(synced, "sshHosts.importConfig")).toEqual({ aliases: ["pi"] });
  await synced.waitFor("id:toast");
  expect(synced.texts()).toContain("Synced 1 host");
  expect(synced.texts()).not.toContain("Synced 1 hosts");

  const imported = await pane({ urlScheme: "yuki://fixture/one-new" });
  await imported.press("label:Add host");
  await imported.waitFor("label:Host or alias");
  await imported.press("label:Fill from ~/.ssh/config…");
  await imported.waitFor("label:Add all (1)");
  await imported.press("label:Add all (1)");
  await imported.waitUntil(
    () => count(imported, "sshHosts.importConfig") === 1,
  );
  await imported.waitFor("id:toast");
  expect(imported.texts()).toContain("1 host imported from ~/.ssh/config");
});

test("with nothing new in the config, Sync says so and adds nothing", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/in-sync" });
  await app.press("label:Sync ~/.ssh/config");
  await app.waitUntil(() => count(app, "sshHosts.configHosts") === 1);
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("~/.ssh/config is already in sync");
  expect(count(app, "sshHosts.importConfig")).toBe(0);
});

test("the word ssh waits for is asked in a dialog over everything, named for the key and the host", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/prompt" });
  await app.press("label:Connect");
  await app.waitUntil(() => count(app, "sshHosts.connect") === 1);
  await app.waitFor("text:SSH key passphrase");
  const shown = app.texts().join("\n");
  expect(shown).toContain("Enter the passphrase for box");
  expect(shown).toContain("Passphrase for /home/dev/.ssh/id_box");
  // No way out but the two buttons: the dialog has no close of its own, and Escape and the
  // backdrop decline, as Cancel does.
  expect(app.shows("label:SSH key passphrase >> label:Close")).toBe(false);
  // Unlock waits for the word: an empty one is nothing to send (the host would read it as
  // declining), from the button or from the Enter key.
  expect(app.enabled("label:Unlock")).toBe(false);
  await app.keyboard.press("enter");
  await app.wait(100);
  expect(count(app, "sshHosts.submit")).toBe(0);

  await app.type("label:Passphrase for /home/dev/.ssh/id_box", "open sesame");
  expect(app.enabled("label:Unlock")).toBe(true);
  await app.press("label:Unlock");
  await app.waitUntil(() => count(app, "sshHosts.submit") === 1);
  expect(args(app, "sshHosts.submit")).toEqual({
    promptId: "p-s-box",
    value: "open sesame",
  });
  // Asked and answered: the dialog goes, and the connection comes up.
  await app.waitUntil(() => !app.shows("text:SSH key passphrase"));
  await app.waitUntil(
    () => app.texts().filter((text) => text === "Connected").length === 2,
  );
});

test("declining the word ends the attempt as a refused sign-in", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/prompt" });
  await app.press("label:Connect");
  await app.waitFor("text:SSH key passphrase");
  await app.press("label:Cancel");
  await app.waitUntil(() => count(app, "sshHosts.submit") === 1);
  expect(args(app, "sshHosts.submit")).toEqual({
    promptId: "p-s-box",
    value: null,
  });
  await app.waitUntil(() => !app.shows("text:SSH key passphrase"));
  await app.waitUntil(
    () => app.texts().filter((text) => text === "Auth failed").length === 2,
  );
});

test("on a host that reaches its hosts for a command at a time, the rows say what the last connection came to", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/phase2" });
  await app.waitFor("text:Not tested");
  const shown = app.texts().join("\n");
  expect(shown).toContain("Connected");
  expect(shown).toContain("Failed");
  // No connection to bring up: no button for one.
  expect(app.shows("label:Connect")).toBe(false);
  expect(app.shows("label:Disconnect")).toBe(false);
  expect(app.shows("label:Reconnect")).toBe(false);
  expect(app.shows("label:Sync ~/.ssh/config")).toBe(true);
  // A failure has the test right under it.
  expect(app.shows("label:Test again")).toBe(true);
  // The menu has no Details to show.
  await menu(app, "nas");
  expect(app.shows("label:Details…")).toBe(false);
  expect(app.shows("label:Test connection")).toBe(true);
});

test("a host without the section's op shows none of it", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/plain",
    ready: "text:studio",
  });
  expect(app.shows("text:SSH hosts")).toBe(false);
  expect(app.shows("label:Add host")).toBe(false);
});

test("with no host yet the page says so, and with many the count gives way to a filter", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/empty",
    ready: "text:No SSH hosts yet",
  });
  expect(app.shows("text:0 hosts")).toBe(false);
  expect(app.shows("label:Add host")).toBe(true);
  await app.press("label:Add host");
  await app.waitFor("label:Add SSH host");
  await app.type("label:Host or alias", "edge");
  await app.press(inAdd("Add host"));
  await app.waitUntil(() => count(app, "sshHosts.add") === 1);
  await app.waitUntil(() => !app.texts().includes("No SSH hosts yet"));

  const many = await pane({
    urlScheme: "yuki://fixture/many",
    ready: "label:Filter hosts",
  });
  expect(many.shows("text:12 hosts")).toBe(false);
  expect(many.texts()).toContain("box-12");
  await many.type("label:Filter hosts", "box-11");
  await many.waitUntil(() => !many.texts().includes("box-12"));
  expect(many.texts()).toContain("box-11");
  await many.type("label:Filter hosts", "zzz");
  await many.waitFor("text:No hosts match");
  await many.press("label:Clear search");
  await many.waitFor("text:box-12");
  await many.press("label:Default order");
  expect(many.texts().indexOf("box-12")).toBeLessThan(
    many.texts().indexOf("box-2"),
  );
  await many.press("label:Name A–Z");
  expect(many.texts().indexOf("box-12")).toBeGreaterThan(
    many.texts().indexOf("box-2"),
  );
  await many.press("label:Name Z–A");
  expect(many.texts().indexOf("box-12")).toBeGreaterThan(
    many.texts().indexOf("box-2"),
  );
});

test("in Chinese", async () => {
  const app = await pane({ locale: "zh-CN" });
  await app.waitFor("text:来自 ~/.ssh/config");
  const shown = app.texts().join("\n");
  for (const text of [
    "SSH 主机",
    "同步 ~/.ssh/config",
    "添加主机",
    "9 台主机",
    "来自 ~/.ssh/config",
    "手动添加",
    "已连接",
    "正在部署…",
    "正在把 Yuki 的程序放到 build 上…",
    "程序运行在 build 上，经你自己的 SSH 连接访问；代码和文件留在原地",
    "正在连接…",
    "正在重连…",
    "认证失败",
    "连接失败",
    "出错",
  ]) {
    expect(shown).toContain(text);
  }
  expect(app.shows("label:断开")).toBe(true);
  expect(app.shows("label:重新连接")).toBe(true);
  expect(app.shows("label:重试")).toBe(true);
  expect(app.shows("label:连接")).toBe(true);
  await app.press("label:box 的操作");
  await app.waitFor("label:测试连接");
  for (const text of ["编辑…", "详情…", "移除…"]) {
    expect(app.texts()).toContain(text);
  }
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:移除…"));

  // The word ssh waits for, in Chinese too.
  const asked = await pane({
    locale: "zh-CN",
    urlScheme: "yuki://fixture/prompt",
  });
  await asked.press("label:连接");
  await asked.waitFor("text:SSH 密钥口令");
  const words = asked.texts().join("\n");
  expect(words).toContain("请输入连接 box 要用的密钥口令");
  expect(words).toContain("/home/dev/.ssh/id_box 的口令");
  expect(asked.shows("label:解锁")).toBe(true);
});

test("on a phone the rows stack, the menu is a sheet, and the form is a page", async () => {
  const app = await pane({ width: 390, height: 844 });
  await app.waitFor("text:Added by hand");
  expect(app.texts()).toContain("admin@nas.local:2222");
  expect(app.shows("label:Connect")).toBe(true);
  await app.press("label:Actions for box");
  await app.waitFor("label:Test connection");
  expect(app.shows("label:Edit…")).toBe(true);
  expect(app.shows("label:Details…")).toBe(true);
  await app.press("label:Edit…");
  await app.waitFor("label:Edit SSH host");
  expect(app.value("label:Host or alias")).toBe("box.internal");
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Host or alias"));

  await app.press("label:Add host");
  await app.waitFor(inAdd("Add host"));
  expect(app.value("label:Port")).toBe("22");
  expect(app.shows("label:Fill from ~/.ssh/config…")).toBe(true);
});

test("a host that has already answered is reconnecting when the program never reported itself", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/stood-once" });
  await app.waitFor("text:Reconnection failed");
  expect(app.shows("text:Connection failed")).toBe(false);
});

test("a host whose first connection keeps failing is being connected, not re-connected: nothing dropped, and the try is counted", async () => {
  const app = await pane({ urlScheme: "yuki://fixture/box-retrying" });
  await app.waitFor("text:Connection failed; trying again (try 2)…");
  expect(app.texts()).toContain("Connecting…");
  // relay, which stood before it dropped, is still said to be reconnecting.
  expect(app.texts()).toContain("Reconnecting…");
  expect(app.texts()).toContain("The connection dropped; getting it back…");
  const zh = await pane({
    locale: "zh-CN",
    urlScheme: "yuki://fixture/box-retrying",
  });
  await zh.waitFor("text:连接失败，正在重试（第 2 次）…");
  expect(zh.texts()).toContain("正在连接…");
  expect(zh.texts()).toContain("正在重连…");
});

test("the command that forgets a changed key names the host as OpenSSH writes it: [host]:port off the default port, quoted then", async () => {
  const base = { host: "lab.internal", port: 22 };
  expect(forgetKeyCommand(base)).toBe("ssh-keygen -R lab.internal");
  expect(forgetKeyCommand({ ...base, port: 2222 })).toBe(
    "ssh-keygen -R '[lab.internal]:2222'",
  );
  // A name with a space, a quote or brackets is quoted the way a shell reads it as one word.
  expect(forgetKeyCommand({ host: "my host", port: 22 })).toBe(
    "ssh-keygen -R 'my host'",
  );
  expect(forgetKeyCommand({ host: "lab.internal", port: 0 })).toBe(
    "ssh-keygen -R lab.internal",
  );
});

test("Beta waits for LayerFS installation before changing the edit target", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/combined-single-layer-ready",
    ready: "text:studio",
  });
  await app.press("label:Beta");
  await app.waitFor("id:layerfs-m-studio >> label:Install and enable");
  expect(app.accessibility("role:tab[studio]")?.selected).toBe(true);
  expect(count(app, "layerfs.install")).toBe(0);
  await app.press("id:layerfs-m-studio >> label:Install and enable");
  expect(app.enabled("role:tab[lab]")).toBe(false);
  await app.waitFor("id:layerfs-m-studio >> label:Disable LayerFS");
  await app.press("role:tab[lab]");
  await app.waitFor("id:layerfs-m-lab >> label:Install and enable");
  expect(args(app, "layerfs.install")).toEqual({ machineId: "m-studio" });
  await app.press("id:layerfs-m-lab >> label:Install and enable");
  await app.waitFor("id:layerfs-m-lab >> label:Disable LayerFS");
  expect(count(app, "layerfs.install")).toBe(2);
  expect(args(app, "layerfs.install")).toEqual({ machineId: "m-lab" });
  expect(args(app, "layerfs.guide")).toEqual({ machineId: "m-lab" });
});

test("a connected SSH link does not make a failed remote program an online machine", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/combined-program-failed",
    ready: "text:studio",
  });
  await app.press("label:Agents");
  expect(app.accessibility("role:tab[lab]")?.description).toBe(
    "SSH · Offline · lab@lab",
  );
  await app.press("label:lab");
  expect(app.accessibility("role:tab[lab]")?.selected).toBe(true);
  expect(app.shows("role:tab[lab] >> text:Offline")).toBe(true);
  expect(count(app, "sshHosts.connect")).toBe(0);
  app.dispose();
});

test("Machines and details show CPU/memory/disk readings and active session resources when supported", async () => {
  const app = await pane({
    width: 1440,
    urlScheme: "yuki://fixture/combined-resources",
    ready: "text:studio",
  });
  // Primary machine row shows restrained mono summary.
  expect(app.shows("id:machine-summary-m-studio")).toBe(true);
  expect(app.texts().join("\n")).toContain("CPU 25%");
  expect(app.texts().join("\n")).toContain("Mem 12 GiB / 32 GiB");
  expect(app.texts().join("\n")).toContain("Disk 180 GiB free");
  // Connected SSH host shows its resource summary; offline `box` omits resources quietly.
  expect(app.shows("id:ssh-summary-s-lab")).toBe(true);
  expect(app.shows("id:ssh-summary-s-box")).toBe(false);

  // Open primary details -> fetches `machines.resources` and lists active session resources.
  await app.press("label:studio");
  await app.waitFor("text:Active session resources");
  expect(args(app, "machines.resources")).toEqual({ machineId: "m-studio" });
  expect(app.texts().join("\n")).toContain("Refactor monitor");
  expect(app.texts().join("\n")).toContain("512 MiB");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Active session resources"));

  // Open SSH host details -> fetches `machines.resources`, never `sshHosts.sessions`, shows alert + task session.
  await app.press("label:lab");
  await app.waitFor("text:Memory critical");
  expect(args(app, "machines.resources")).toEqual({ machineId: "m-lab" });
  expect(count(app, "sshHosts.sessions")).toBe(0);
  expect(app.texts().join("\n")).toContain("#42 Build release");
  expect(app.texts().join("\n")).toContain("6 proc");
  app.dispose();

  // Chinese locale + phone layout render cleanly with bilingual labels.
  const zhPhone = await pane({
    width: 390,
    height: 844,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/combined-resources",
    ready: "text:studio",
  });
  expect(zhPhone.texts().join("\n")).toContain("内存 12 GiB / 32 GiB");
  await zhPhone.press("label:lab");
  await zhPhone.waitFor("text:内存告急");
  expect(zhPhone.texts().join("\n")).toContain("活跃会话资源");
  expect(zhPhone.texts().join("\n")).toContain("6 进程");
  zhPhone.dispose();
});

test("Legacy hosts and legacy remote daemons omit resource telemetry quietly without errors", async () => {
  // Old host without `machines.resources` op and without presence resources.
  const legacyHost = await pane({
    width: 1440,
    urlScheme: "yuki://fixture/combined-single",
    ready: "text:studio",
  });
  expect(legacyHost.shows("id:machine-summary-m-studio")).toBe(false);
  expect(legacyHost.shows("id:ssh-summary-s-lab")).toBe(false);
  await legacyHost.press("label:lab");
  await legacyHost.waitFor("text:9f2c71e");
  expect(count(legacyHost, "machines.resources")).toBe(0);
  expect(legacyHost.shows("id:machine-resources-m-lab")).toBe(false);
  legacyHost.dispose();

  // New host connected to an older remote daemon that returns `sessionsSupported: false, machine: null`.
  const legacyRemote = await pane({
    width: 1440,
    urlScheme: "yuki://fixture/combined-single-resources-legacy-remote",
    ready: "text:studio",
  });
  expect(legacyRemote.shows("id:ssh-summary-s-lab")).toBe(false);
  await legacyRemote.press("label:lab");
  await legacyRemote.waitFor("text:9f2c71e");
  await legacyRemote.waitUntil(
    () => count(legacyRemote, "machines.resources") >= 1,
  );
  expect(legacyRemote.shows("id:machine-resources-m-lab")).toBe(false);
  legacyRemote.dispose();
});

test("Remote access pairs a connected Devbox in one press without changing this computer", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/local-desktop-pair-phone-phone-settings",
    clock: { time: FIXED_SSH_NOW },
  });
  await app.press("label:Remote access");
  await app.waitFor("label:Pair phone with lab");
  expect(app.shows("label:Pair phone with build")).toBe(false);
  expect(app.shows("label:Relay address")).toBe(false);
  expect(count(app, "relay.devboxPair")).toBe(0);
  await app.press("label:Pair phone with lab");
  await app.waitFor("id:relay-pairing-qr");
  expect(args(app, "relay.devboxPair")).toEqual({
    hostId: "s-lab",
    updatedAt: FIXED_SSH_NOW,
  });
  expect(count(app, "relay.devboxPair")).toBe(1);
  expect(count(app, "relay.configure")).toBe(0);
  expect(count(app, "relay.startLocal")).toBe(0);
  expect(count(app, "relay.createPairingCode")).toBe(0);
  await expectPresent(app.clock).runFor(6000);
  expect(app.shows("label:Copy link")).toBe(false);
  app.dispose();
});

test("Remote access discards a late invitation when the Devbox is replaced", async () => {
  const app = await pane({
    urlScheme:
      "yuki://fixture/local-desktop-pair-phone-phone-settings-pair-moved-late",
    clock: {},
  });
  await app.press("label:Remote access");
  await app.press("label:Pair phone with lab");
  await expectPresent(app.clock).runFor(2500);
  expect(app.shows("label:Pair phone with new-build")).toBe(true);
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  expect(app.shows("label:Copy link")).toBe(false);
  app.dispose();
});

test("Remote access requires a local desktop and the pairing capability for remote hosts", async () => {
  for (const mode of ["local-desktop", "pair-phone"]) {
    const app = await pane({
      urlScheme: `yuki://fixture/${mode}-phone-settings`,
    });
    await app.press("label:Remote access");
    await app.waitFor("label:Start & show pairing QR");
    expect(app.shows("label:Pair phone with lab")).toBe(false);
    app.dispose();
  }
});

test("a local desktop pairs a phone to the selected SSH host and removes an expired link", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/local-desktop-pair-phone",
    clock: { time: FIXED_SSH_NOW },
  });
  await menu(app, "build");
  await settled(app, "label:Pair phone");
  await app.press("label:Pair phone");
  await app.waitFor("id:relay-pairing-qr");
  expect(args(app, "relay.devboxPair")).toEqual({
    hostId: "s-build",
    updatedAt: FIXED_SSH_NOW,
  });
  await app.press("label:Copy link");
  await app.waitFor("label:Copied");
  await expectPresent(app.clock).runFor(6000);
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  expect(app.shows("label:Copy link")).toBe(false);
  await app.press("label:New pairing QR");
  await app.waitFor("id:relay-pairing-qr");
  expect(count(app, "relay.devboxPair")).toBe(2);
  app.dispose();
});

for (const move of ["pair-moved", "pair-moved-late"]) {
  test(`changing the selected SSH target discards its phone invitation (${move})`, async () => {
    const app = await pane({
      urlScheme: `yuki://fixture/local-desktop-pair-phone-${move}`,
      clock: {},
    });
    await menu(app, "build");
    await settled(app, "label:Pair phone");
    await app.press("label:Pair phone");
    if (move === "pair-moved") {
      await app.waitFor("id:relay-pairing-qr");
    }
    await expectPresent(app.clock).runFor(2500);
    expect(app.shows("text:new-build")).toBe(true);
    expect(app.shows("id:relay-pairing-qr")).toBe(false);
    expect(app.shows("label:Copy link")).toBe(false);
    app.dispose();
  });
}

test("phone pairing requires both a local desktop and the SSH pairing operation", async () => {
  for (const mode of ["local-desktop", "pair-phone"]) {
    const app = await pane({ urlScheme: `yuki://fixture/${mode}` });
    await menu(app, "build");
    expect(app.shows("label:Pair phone")).toBe(false);
    app.dispose();
  }
});

test("an offline Devbox shows recovery instructions without a pairing link", async () => {
  const app = await pane({
    urlScheme: "yuki://fixture/local-desktop-pair-phone-relay-offline",
  });
  await menu(app, "build");
  await settled(app, "label:Pair phone");
  await app.press("label:Pair phone");
  await app.waitFor(
    "text:Check that Yuki Host is running on this machine and connected to its relay.",
  );
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  expect(app.shows("label:Copy link")).toBe(false);
  expect(app.enabled("label:New pairing QR")).toBe(true);
  app.dispose();
});
