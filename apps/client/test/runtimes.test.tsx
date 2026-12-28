import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { logoSource } from "../src/components/model-logos";
import { providerLogos } from "../src/components/provider-logos.gen";
import { runtimeLogo } from "../src/components/runtime-logos";
import { LOGIN_COMMANDS } from "../src/pages/settings/runtimes/status";

// The agent editor's Runtime field and Settings › Runtimes over the scripted host of
// fixtures/runtimes.tsx: no real runtime or account is asked.

const sizes = [
  [1440, 900],
  [1024, 768],
  [390, 844],
] as const;

for (const [width, height] of sizes) {
  test(`the picker says in a few words why a runtime cannot be picked at ${width}`, async () => {
    const app = await open("./fixtures/runtimes.tsx", {
      width,
      height,
      locale: "en-US",
      urlScheme: "yuki://fixture/new",
    });
    await app.press("label:Runtime");
    const texts = app.texts();
    for (const [runtime, reason] of [
      ["Codex", "Not signed in"],
      ["OpenCode", "Probe timed out (30s)"],
      ["Antigravity", "Not signed in"],
      ["Gemini CLI", "Probe failed"],
    ]) {
      expect(texts[texts.indexOf(runtime) + 1]).toBe(reason);
      expect(app.enabled(`label:${runtime}`)).toBe(false);
    }
    expect(app.enabled("label:Claude Code")).toBe(true);
    // Uninstalled runtimes are hidden from the picker.
    expect(app.shows("label:Pi")).toBe(false);
    expect(texts).not.toContain("Not installed");
    // The probe's own words are never an option's.
    expect(texts.join("\n")).not.toContain("timed out after 30000ms");
  });
}

test("the field keeps the other runtimes' own words out of it", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new",
  });
  const words = app.texts().join("\n");
  // A runtime that answers says nothing under the field, and no other runtime speaks for it.
  expect(words).not.toContain("timed out after 30000ms");
  expect(words).not.toContain("command not found on PATH");
  expect(words).not.toContain("Details");
});

test("an agent left on a runtime this machine lacks says so in one line", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/pi",
  });
  const words = app.texts().join("\n");
  expect(words).toContain("Pi isn't installed on this machine");
  expect(words).toContain("Retry");
  // The host's own words stay out of the field.
  expect(words).not.toContain("command not found on PATH");
});

test("Retry asks the machine again with fresh: true", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/editor",
  });
  const calls = () => expectPresent(app.texts()[0]).split("\n");
  expect(calls()).toContain(
    'agents.runtimes {"runtime":"opencode","machineId":"m-primary"}',
  );
  expect(calls()).toContain(
    'agents.runtimes {"ids":true,"machineId":"m-primary"}',
  );
  expect(calls().some((line) => line.includes('"fresh":true'))).toBe(false);
  await app.press("label:Retry");
  await app.waitUntil(() =>
    calls().includes(
      'agents.runtimes {"runtime":"opencode","fresh":true,"machineId":"m-primary"}',
    ),
  );
  // The fresh answer replaces the list: OpenCode answered this time.
  await app.press("label:Runtime");
  expect(app.enabled("label:OpenCode")).toBe(true);
});

test("an agent on a runtime that is signed out says how to sign it in", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/editor",
  });
  expect(app.texts()).toContain(
    "Codex isn't signed in: run codex login in a terminal on its machine, then retry.",
  );
  await app.press("label:See it in Runtimes");
  expect(app.texts()[0]).toBe("open Runtimes");
});

for (const [width, height] of sizes) {
  test(`Settings › Runtimes lists every machine's runtimes at ${width}`, async () => {
    const app = await open("./fixtures/runtimes.tsx", {
      width,
      height,
      locale: "en-US",
    });
    const texts = app.texts();
    // Read the group headings below the host tabs.
    const after = (heading: string) => texts.slice(texts.lastIndexOf(heading));
    expect(texts.lastIndexOf("studio")).toBeLessThan(
      texts.lastIndexOf("gpu-box"),
    );
    expect(texts.lastIndexOf("gpu-box")).toBeLessThan(
      texts.lastIndexOf("attic"),
    );
    expect(after("studio")).toContain("primary · 5 runtimes");
    expect(after("gpu-box")).toContain("2 runtimes");
    for (const runtime of [
      "Claude Code, Available",
      "Codex, Not signed in",
      "OpenCode, Probe timed out (30s)",
      "Antigravity, Not signed in",
      "Gemini CLI, Probe failed",
    ]) {
      expect(app.count(`label:${runtime}`)).toBeGreaterThan(0);
    }
    // Uninstalled runtimes are hidden across all hosts.
    expect(app.count("label:Pi, Not installed")).toBe(0);
    expect(texts).not.toContain("Pi");
    expect(texts).not.toContain("Not installed");
    expect(app.count("label:Codex, Available")).toBe(1);
    expect(texts).toContain(
      "The runtimes on attic are listed here once it's back online.",
    );
    expect(texts).toContain("Built-in · v2.1.311");
    expect(texts).toContain("Custom");
  });
}

test("a custom runtime keeps its diagnostics without linking to a separate editor", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Gemini CLI, Probe failed");
  await app.waitFor("text:spawn gemini --experimental-acp: exited with code 1");
  expect(app.shows("label:Edit in External agents")).toBe(false);
});

test("an open runtime shows its sign-in, plan usage, models and token usage", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Claude Code, Available >> nth=0");
  await app.waitFor("text:Signed in · ada@example.com · max · claude.ai");
  const texts = app.texts();
  expect(texts).toContain("5h · 42% used · Remaining 58%");
  expect(texts).toContain("7d · 18% used · Remaining 82%");
  expect(texts).toContain(
    "Sonnet · sonnet · default · Thinking: low / medium / high",
  );
  expect(texts).toContain(
    "48.2k tokens in the last 7 days, every machine together",
  );
  expect(texts.at(0)).toContain('agents.runtimeAccount {"runtime":"claude"}');

  await app.press("label:Codex, Not signed in");
  await app.waitFor(
    "text:Not signed in. Run codex login in a terminal on studio to sign in.",
  );
  expect(app.texts()).toContain("Sign in again to read usage · not_logged_in");
});

test("hosts without agents.runtimes never offer a probe in groups or the page header", async () => {
  const app = await open("./fixtures/beta-settings.tsx", {
    platform: "macos",
    width: 1280,
    height: 840,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi",
  });
  await app.press("label:Runtimes");
  await app.waitFor("role:tab[MacBook]");
  expect(app.shows("label:Check again")).toBe(false);
  await app.press("role:tab[MacBook]");
  expect(app.texts().join("\n")).toContain("This host can't list runtimes yet");
  expect(app.shows("label:Check again")).toBe(false);
  app.dispose();
});

test("Check again asks that machine with fresh: true", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.count("label:OpenCode, Probe timed out (30s)")).toBe(1);
  await app.press("label:Check again >> nth=1");
  expect(app.texts()[0]).toContain(
    'agents.runtimes {"fresh":true,"machineId":"m-gpu"}',
  );
  await app.press("label:Check again >> nth=0");
  await app.waitFor("label:OpenCode, Available");
  expect(app.texts()[0]).toContain('agents.runtimes {"fresh":true}');
});

test("installed runtimes that cannot run here are offered after available ones, while missing runtimes are hidden", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new",
  });
  await app.press("label:Runtime");
  const texts = app.texts();
  // Available runtimes come first, followed by installed runtimes that need sign-in or failed probing.
  // Runtimes confirmed as not installed (`missing`) are hidden instead of cluttering the menu.
  expect(texts.slice(texts.lastIndexOf("Claude Code"))).toEqual([
    "Claude Code",
    "Codex",
    "Not signed in",
    "OpenCode",
    "Probe timed out (30s)",
    "Antigravity",
    "Not signed in",
    "Gemini CLI",
    "Probe failed",
  ]);
});

test("an agent's own runtime stays in the field and in the menu when it cannot run here", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/pi",
  });
  // The field still names the runtime the agent is on, and says why it cannot run here.
  const texts = app.texts();
  const field = texts.slice(texts.indexOf("Runtime"));
  expect(field).toContain("Pi isn't installed on this machine");
  expect(field.indexOf("Pi")).toBeLessThan(field.indexOf("Model"));
  // Sorting by availability does not drop it: it is still offered, at the end with its reason,
  // and readable as the agent's own choice rather than disabled.
  await app.press("label:Runtime");
  const menu = app.texts().slice(app.texts().lastIndexOf("Claude Code"));
  expect(menu.indexOf("Pi")).toBeGreaterThan(menu.indexOf("Claude Code"));
  expect(menu[menu.indexOf("Pi") + 1]).toBe("Not installed");
  // The item is the innermost view called "Pi": the dialog itself carries the agent's name too.
  expect(app.enabled("label:Pi >> nth=2")).toBe(true);
  // Other uninstalled runtimes stay hidden while installed-but-unusable ones remain disabled.
  expect(app.shows("label:Grok Build")).toBe(false);
  expect(app.shows("label:Cursor CLI")).toBe(false);
  expect(app.enabled("label:Codex")).toBe(false);
  expect(app.enabled("label:Gemini CLI")).toBe(false);
});

test("default avatars, runtime choices and subscriptions share theme-aware LobeHub marks", () => {
  for (const [id, brand] of [
    ["claude", "Claude"],
    ["codex", "OpenAI"],
    ["cursor", "Cursor"],
    ["vibe", "Mistral"],
    ["grok", "Grok"],
    ["qwen", "Qwen"],
    ["kimi", "Kimi"],
  ] as const) {
    const mark = expectPresent(providerLogos.get(brand));
    expect(runtimeLogo(id)).toBe(mark);
    expect(runtimeLogo(brand)).toBe(mark);
    expect(runtimeLogo(`acp.${id}`, id)).toBe(mark);
    for (const ink of ["#ffffff", "#000000"]) {
      expect(decodeURIComponent(String(logoSource(mark, ink)))).toContain(
        `fill="${ink}"`,
      );
    }
  }
});

test("runtimes without a matching LobeHub mark keep their existing artwork", () => {
  for (const id of ["antigravity", "acp.amp"]) {
    const mark = runtimeLogo(id, id);
    if (mark === undefined || typeof mark === "string") {
      throw new Error(`Missing asset for ${id}`);
    }
    expect(mark.size.width).toBe(mark.size.height);
    expect(mark.size.width).toBeGreaterThan(0);
    expect(logoSource(mark, "#ffffff")).toBe(mark);
  }
  expect(runtimeLogo("acp.mistral-vibe", "Mistral Vibe")).toBe(
    runtimeLogo("vibe", "vibe"),
  );
  for (const id of ["pi", "opencode", "acp.aider"]) {
    expect(runtimeLogo(id, id)).toContain("<svg");
  }
  expect(runtimeLogo("acp.droid", "Droid")).toContain("<svg");
  expect(runtimeLogo("acp.custom", "Unknown")).toBe(undefined);
});

test("monochrome logoSource removes inverted badge fills", () => {
  const muted = "#64646b";
  const droid = expectPresent(runtimeLogo("acp.droid", "Droid"));
  const droidMono = decodeURIComponent(
    String(logoSource(droid, muted, { monochrome: true })),
  );
  expect(droidMono).toContain('fill="none"');
  expect(droidMono).toContain(`fill="${muted}"`);
  expect(droidMono).not.toContain('fill="#000"');
});

test("external runtimes prefer their id and recognize known runtime labels", () => {
  for (const [id, label, brand] of [
    ["acp.gemini", "Gemini CLI", "Gemini"],
    ["acp.goose", "Goose", "Goose"],
    ["acp.cline", "Cline", "Cline"],
    ["acp.github-copilot", "GitHub Copilot", "GithubCopilot"],
    ["acp.kimi-code", "Kimi Code", "Kimi"],
    ["acp.zhipu", "智谱 GLM", "Zhipu"],
  ] as const) {
    const logo = expectPresent(providerLogos.get(brand));
    expect(runtimeLogo(id, "Claude Code")).toBe(logo);
    expect(runtimeLogo("acp.custom", label)).toBe(logo);
  }
  expect(runtimeLogo("acp.custom", "Unknown")).toBe(undefined);
  expect(runtimeLogo("unknown", "Claude Code")).toBe(undefined);
});

test("Antigravity uses agy acp --login and its bundled mark", async () => {
  expect(LOGIN_COMMANDS.antigravity).toBe("agy acp --login");
  const logo = runtimeLogo("antigravity", "Antigravity");
  expect(runtimeLogo("acp.antigravity", "Antigravity")).toBe(logo);
  expect(runtimeLogo("acp.custom", "agy")).toBe(logo);

  const editor = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/antigravity",
  });
  expect(editor.texts()).toContain(
    "Antigravity isn't signed in: run agy acp --login in a terminal on its machine, then retry.",
  );

  const settings = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await settings.press("label:Antigravity, Not signed in");
  await settings.waitFor(
    "text:Not signed in. Run agy acp --login in a terminal on studio to sign in.",
  );
});

test("checking for an upgrade makes no change until confirmed", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Codex, Not signed in");
  await app.waitFor("label:Check for updates");
  await app.press("label:Check for updates");
  await app.waitFor("text:0.167.2 → 0.170.0");
  expect(app.texts()[0]).not.toContain('"action":"upgrade"');
  await app.press("label:Confirm");
  expect(app.texts()[0]).toContain('"action":"upgrade","confirmed":true');
});

test("Settings › Runtimes shows an empty notice when a machine has only missing runtimes and reveals newly installed ones on Check again", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/empty",
  });
  await app.waitFor("text:No runtimes found on studio");
  expect(app.texts()).not.toContain("Not installed");
  expect(app.count("label:Pi, Not installed")).toBe(0);
  await app.press("label:Check again >> nth=0");
  await app.waitFor("label:Claude Code, Available");
  expect(app.count("label:Pi, Not installed")).toBe(0);
});

test("a new agent moves off an uninstalled default onto an installed runtime needing sign-in", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new-signed-out",
  });
  await app.waitFor(
    "text:Codex isn't signed in: run codex login in a terminal on its machine, then retry.",
  );
  await app.press("label:Runtime");
  expect(app.shows("label:Claude Code")).toBe(false);
  expect(app.texts()).not.toContain("Not installed");
});

test("the selected machine owns its login and cancellation", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Codex, Not signed in");
  await app.waitFor("label:Sign in");
  await app.press("label:Sign in");
  await app.waitFor("text:Sign in · codex · studio");
  await app.press("label:Confirm");
  await app.waitFor("text:Enter the login code");
  await app.press("label:Cancel");
  expect(app.texts()[0]).toContain('"action":"cancel","ticket":"id"');
});

test("host selection limits runtimes and account requests to the selected machine", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.accessibility("label:View hosts")?.role).toBe("tablist");
  expect(app.accessibility("role:tab[All hosts]")?.selected).toBe(true);
  const local = expectPresent(app.layout("role:tab[studio]"));
  const remote = expectPresent(app.layout("role:tab[gpu-box]"));
  expect(remote.y).toBe(local.y);
  expect(remote.x).toBeGreaterThan(local.x);
  expect(remote.y + remote.height).toBeLessThanOrEqual(
    expectPresent(app.layout("label:Claude Code, Available >> nth=0")).y,
  );
  await app.press("role:tab[gpu-box]");
  expect(app.accessibility("role:tab[gpu-box]")?.selected).toBe(true);
  expect(app.accessibility("role:tab[All hosts]")?.selected).toBe(false);
  expect(app.count("text:gpu-box")).toBe(1);
  expect(expectPresent(app.layout("label:Check again")).y).toBeLessThan(
    remote.y,
  );
  expect(app.count("label:Claude Code, Available")).toBe(1);
  expect(app.count("label:Pi, Not installed")).toBe(0);
  await app.press("label:Claude Code, Available");
  expect(app.texts()[0]).toContain(
    'agents.runtimeAccount {"runtime":"claude","machineId":"m-gpu"}',
  );
  expect(app.texts().join("\n")).not.toContain("every machine together");
  await app.press("role:tab[attic]");
  expect(app.texts()).toContain(
    "The runtimes on attic are listed here once it's back online.",
  );
  expect(app.count("label:Claude Code, Available")).toBe(0);
});

test("returning to a narrow page reveals the selected host beyond the first screen", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 320,
    height: 720,
    platform: "ios",
    locale: "en-US",
  });
  const last = "role:tab[gpu-box]";
  expect(app.layout(last)?.clipped).toBe(true);
  await app.drag("role:tab[studio]", { x: -100 });
  await app.press(last);
  await app.press("label:Back");
  await app.press("label:Runtimes");
  expect(app.accessibility(last)?.selected).toBe(true);
  expect(app.layout(last)?.clipped).toBe(false);
  expect(app.layout("role:tab[All hosts]")?.clipped).toBe(true);
  await app.setViewport(520, 720);
  expect(app.layout("role:tab[All hosts]")?.clipped).toBe(false);
  await app.setViewport(320, 720);
  expect(app.layout(last)?.clipped).toBe(false);
  app.dispose();
});
