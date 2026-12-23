import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/agent-machine.tsx";

/** The agent creator, where a host keeps connections to its SSH hosts (`fixtures/agent-machine.tsx`). */
async function creator(
  urlScheme = "yuki://fixture/agent",
  locale: "en-US" | "zh-CN" = "en-US",
) {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale,
    urlScheme,
  });
  await app.waitFor(locale === "zh-CN" ? "label:运行机器" : "label:Runs on");
  return app;
}

test("a new agent runs on this computer, or on an SSH host's machine, connected or not: one that is not up says so, and is connected from here", async () => {
  const app = await creator();
  await app.press("label:Runs on");
  await app.waitFor("label:lab");
  expect(app.shows("label:studio")).toBe(true);
  // After orca: a host that is not up is kept in the picker, with its state; `box` is not
  // connected and `nas` refused the sign-in, and both are choices still.
  expect(app.shows("label:box")).toBe(true);
  expect(app.shows("label:nas")).toBe(true);
  // Neither was ever brought up here: both are "Disconnected", as the hosts page says.
  expect(app.texts().filter((text) => text === "Disconnected").length).toBe(2);
  await app.press("label:lab");
  // Named on the field, as this computer was.
  await app.waitUntil(() => app.shows("text:lab"));
  expect(app.texts().some((text) => text.includes("isn't connected"))).toBe(
    false,
  );
});

test("a machine that is not connected, chosen for a new agent, says so under the choice with the way to connect it", async () => {
  const app = await creator("yuki://fixture/agent-box-down");
  await app.press("label:Runs on");
  await app.waitFor("label:box");
  await app.press("label:box");
  await app.waitFor(
    "text:box isn't connected. Connect it to make an agent there, or choose another machine.",
  );
  await app.press("label:Connect");
  await app.waitUntil(() =>
    app.texts().includes('sshHosts.connect {"hostId":"s-box"}'),
  );
  const zh = await creator("yuki://fixture/agent-box-down", "zh-CN");
  await zh.press("label:运行机器");
  await zh.waitFor("label:box");
  expect(zh.texts()).toContain("未连接");
  await zh.press("label:box");
  await zh.waitFor(
    "text:box 没有连接。连上以后才能在它上面建智能体，或者换一台机器。",
  );
});

test("a saved agent's machine stays by its name while its link is down, said as not connected, with the way to connect it", async () => {
  const up = await creator("yuki://fixture/edit-lab");
  await up.waitFor("label:lab");
  expect(up.enabled("label:lab")).toBe(false);
  expect(up.texts()).toContain("Connected - SSH");
  expect(up.shows("label:Unavailable machine")).toBe(false);
  const down = await creator("yuki://fixture/edit-lab-lab-down");
  await down.waitFor("label:lab");
  // The agent is whole: its machine is named, and said to be away.
  expect(down.shows("label:Unavailable machine")).toBe(false);
  expect(down.texts()).toContain("Disconnected");
  await down.waitFor(
    "text:lab isn't connected. Connect it to make an agent there, or choose another machine.",
  );
  await down.press("label:Connect");
  await down.waitUntil(() =>
    down.texts().includes('sshHosts.connect {"hostId":"s-lab"}'),
  );
});

test("on a host that reaches its hosts for a command at a time, an agent runs on this computer alone", async () => {
  const app = await creator("yuki://fixture/agent-phase2");
  await app.press("label:Runs on");
  await app.waitFor("label:studio");
  expect(app.shows("label:lab")).toBe(false);
  expect(app.shows("label:nas")).toBe(false);
});

test("when the machine asked for its runtimes is not connected, that is said by its name", async () => {
  const app = await creator("yuki://fixture/refuse-agent-runtime");
  await app.press("label:Runs on");
  await app.press("label:lab");
  await app.waitUntil(() => app.shows("text:lab"));
  // The first ask was refused in silence; asking again says why.
  await app.press("label:Retry");
  await app.waitUntil(() =>
    app.texts().includes("lab isn't connected. Try again once it is."),
  );
  expect(
    app.texts().some((text) => text.includes("machine not connected")),
  ).toBe(false);
});

/** The creator's runtime menu, open, with what the machine said it has. */
async function runtimeMenu(
  scheme: string,
  locale: "en-US" | "zh-CN" = "en-US",
  waitLabel = "label:Claude Code",
) {
  const app = await open("./fixtures/agent-machine.tsx", {
    width: 1440,
    height: 1000,
    locale,
    urlScheme: scheme,
  });
  const runtime = locale === "zh-CN" ? "运行方式" : "Runtime";
  await app.waitFor(`label:${runtime}`);
  await app.press(`label:${runtime}`);
  await app.waitFor(waitLabel);
  return app;
}

test("what the machine says it has is what can be picked: an id this page cannot draw and uninstalled runtimes are hidden", async () => {
  // Kimi is installed; unregistered ids and missing runtimes stay hidden.
  const odd = await runtimeMenu(
    "yuki://fixture/agent-runtimes-odd",
    "en-US",
    "label:Kimi",
  );
  expect(odd.enabled("label:Kimi")).toBe(true);
  expect(odd.shows("label:Scripted")).toBe(false);
  expect(odd.shows("label:Claude Code")).toBe(false);
  expect(odd.shows("label:Codex")).toBe(false);
  expect(odd.texts()).not.toContain("Not installed");
  expect(
    odd.texts().some((text) => text.startsWith("Nothing that can run")),
  ).toBe(false);
  const claude = await runtimeMenu("yuki://fixture/agent-runtimes-claude");
  expect(claude.enabled("label:Claude Code")).toBe(true);
  expect(claude.enabled("label:Kimi")).toBe(true);
  expect(claude.shows("label:Codex")).toBe(false);
  // Nothing at all: said so, and other uninstalled runtimes are not offered in the menu.
  const none = await runtimeMenu("yuki://fixture/agent-runtimes-none");
  expect(none.shows("label:Codex")).toBe(false);
  expect(none.texts()).toContain(
    "Nothing that can run an agent is installed on this machine. Install one in a terminal there, then retry.",
  );
  // On an SSH host, the host is named.
  const there = await runtimeMenu("yuki://fixture/agent-runtimes-none");
  await there.keyboard.press("escape");
  await there.press("label:Runs on");
  await there.waitFor("label:lab");
  await there.press("label:lab");
  await there.waitUntil(() =>
    there
      .texts()
      .includes(
        "Nothing that can run an agent is installed on lab. Install one in a terminal there, then retry.",
      ),
  );
  const zh = await runtimeMenu("yuki://fixture/agent-runtimes-none", "zh-CN");
  expect(zh.texts()).toContain(
    "这台机器上还没有安装能跑智能体的运行方式。在那台机器的终端里装一个，再点重试。",
  );
});
