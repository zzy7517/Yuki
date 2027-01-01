import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { logoSource } from "../src/components/model-logos";
import { providerLogos } from "../src/components/provider-logos.gen";
import { runtimeLogo } from "../src/components/runtime-logos";
import {
  LOGIN_COMMANDS,
  formatCommandArgs,
  parseCommandArgs,
} from "../src/pages/settings/runtimes/status";

// The agent editor's Runtime field and Settings -> Runtimes over the scripted host of
// fixtures/runtimes.tsx: no real runtime or account is asked.

const sizes = [
  [1440, 900],
  [1024, 768],
  [390, 844],
] as const;

for (const [width, height] of sizes) {
  test(`the picker explains runtime statuses and keeps hard failures disabled at ${width}`, async () => {
    const app = await open("./fixtures/runtimes.tsx", {
      width,
      height,
      locale: "en-US",
      urlScheme: "yuki://fixture/new",
    });
    await app.press("label:Runtime");
    const texts = app.texts();
    for (const [runtime, reason, enabled] of [
      ["Codex", "Needs sign-in", true],
      ["Grok Build", "Local CLI detected", true],
      ["OpenCode", "Probe timed out (30s)", false],
      ["Antigravity", "Needs sign-in", true],
      ["Gemini CLI", "Probe failed", false],
      ["Private ACP", "Needs sign-in", false],
    ] as const) {
      expect(texts[texts.indexOf(runtime) + 1]).toBe(reason);
      expect(app.enabled(`label:${runtime}`)).toBe(enabled);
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
  await app.press("label:Runtime");
  expect(app.enabled("label:OpenCode")).toBe(true);
});

test("AgentEditor supports in-place Sign in without losing typed form state and auto-populates models", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new",
  });
  await app.type("label:Name", "Reviewer");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.waitFor("label:Sign in…");
  await app.press("label:Sign in…");
  // Direct 1-click sign-in dialog opens without extra Confirm step.
  await app.waitFor("text:ABCD-1234");
  expect(app.shows("label:Open sign-in page")).toBe(true);
  expect(app.shows("label:Copy link")).toBe(true);
  await app.type("label:Enter the login code", "123456");
  await app.press("label:Submit code");
  await app.waitFor("text:Completed · logged_in");
  await app.press("label:Close >> nth=0");
  // Form state is preserved and newly discovered Codex models populate the Model menu.
  await app.waitUntil(() => app.shows("label:Model"));
  await app.press("label:Model");
  await app.waitFor("label:GPT-5");
  await app.press("label:GPT-5");
  await app.press("label:Next");
  await app.press("label:Create");
  await app.waitUntil(() =>
    expectPresent(app.texts()[0]).includes("agents.create "),
  );
  const log = expectPresent(app.texts()[0]);
  expect(log).toContain('"name":"Reviewer"');
  expect(log).toContain('"runtime":"codex"');
  expect(log).toContain('"model":"codex:gpt-5"');
});

test("AgentEditor supports 1-click Use local CLI in place without losing form state", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new",
  });
  await app.type("label:Name", "Grokker");
  await app.press("label:Runtime");
  await app.press("label:Grok Build");
  await app.waitFor("label:Use local CLI");
  await app.press("label:Use local CLI");
  await app.waitUntil(() =>
    expectPresent(app.texts()[0]).includes(
      'agents.configureRuntime {"runtime":"grok","reuseLocalCli":true}',
    ),
  );
  await app.press("label:Model");
  await app.waitFor("label:Grok Code");
});

test("AgentEditor falls back to terminal command hint when host lacks agents.runtimeAdmin", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/no-admin",
  });
  await app.press("label:Runtime");
  // Without runtimeAdmin, unauthenticated runtimes cannot be resolved in-place.
  expect(app.enabled("label:Codex")).toBe(false);
});

for (const [width, height] of sizes) {
  test(`Settings -> Runtimes uses single-machine Edit host tabs and lazy probing at ${width}`, async () => {
    const app = await open("./fixtures/runtimes.tsx", {
      width,
      height,
      locale: "en-US",
    });
    // AppKit reads the system language. The in-memory renderer uses the requested locale.
    const zh = app.shows("text:运行方式");
    const editHost = zh ? "编辑目标" : "Edit host";
    expect(app.accessibility(`label:${editHost}`)?.role).toBe("tablist");
    expect(app.shows(zh ? "role:tab[全部主机]" : "role:tab[All hosts]")).toBe(
      false,
    );
    expect(app.accessibility("role:tab[studio]")?.selected).toBe(true);
    // Only primary (studio) is probed on open; gpu-box is NOT probed until clicked!
    const initialCalls = expectPresent(app.texts()[0]);
    expect(initialCalls).toContain("agents.runtimes {}");
    expect(initialCalls).not.toContain('"machineId":"m-gpu"');

    for (const [runtime, en, cn] of [
      ["Claude Code", "Available", "可用"],
      ["Codex", "Needs sign-in", "需要登录"],
      ["Grok Build", "Local CLI detected", "检测到本机程序"],
      ["OpenCode", "Probe timed out (30s)", "探测超时（30 秒）"],
      ["Antigravity", "Needs sign-in", "需要登录"],
      ["Gemini CLI", "Probe failed", "探测失败"],
    ] as const) {
      const status = zh ? cn : en;
      expect(app.count(`label:${runtime}, ${status}`)).toBe(1);
      expect(app.texts()).toContain(status);
    }
    const approve = expectPresent(
      app.layout(zh ? "label:使用本机 CLI" : "label:Use local CLI"),
    );
    const name = expectPresent(app.layout("text:Grok Build"));
    expect(name.x + name.width).toBeLessThanOrEqual(approve.x);
    expect(approve.x + approve.width).toBeLessThanOrEqual(width);
    const missing = zh ? "label:未安装 · 1" : "label:Not installed · 1";
    expect(app.shows(missing)).toBe(true);
    expect(app.shows("text:Pi")).toBe(false);
    await app.press(missing);
    await app.waitFor("text:Pi");
    expect(app.shows(zh ? "label:配置路径…" : "label:Configure path…")).toBe(
      true,
    );
  });
}

test("Settings -> Runtimes opens unified RuntimeConnectionDialog for built-in and custom ACP", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Claude Code, Available");
  await app.waitFor("text:Signed in · ada@example.com · max · claude.ai");
  const texts = app.texts();
  expect(texts).toContain("5h · 42% used · Remaining 58%");
  expect(texts).toContain("7d · 18% used · Remaining 82%");
  expect(texts).toContain("Sonnet");
  expect(texts).toContain("Thinking: low / medium / high");
  expect(app.shows("label:Executable path")).toBe(true);
  expect(texts.at(0)).toContain('agents.runtimeAccount {"runtime":"claude"}');
  await app.press("label:Close >> nth=0");

  await app.press("label:Gemini CLI, Probe failed");
  await app.waitFor("text:spawn gemini --experimental-acp: exited with code 1");
  expect(app.shows("label:Edit in External agents")).toBe(false);
  expect(app.shows("label:Remove…")).toBe(true);
  // Refreshing models inside an existing Custom ACP dialog updates shownModels & subtitle live.
  await app.press("label:Refresh models >> nth=0");
  await app.waitFor("text:Gemini 2.5 Pro");
  expect(app.texts()).toContain("studio · Available");
  await app.press("label:Close >> nth=0");

  // Approving local CLI inside BuiltinDialogBody syncs BuiltinPathSection's reuseLocal toggle
  // so saving the path afterward keeps `reuseLocalCli: true` instead of reverting to `false`.
  await app.press("label:Grok Build, Local CLI detected");
  await app.waitFor("label:Executable path");
  expect(app.texts()[0]).not.toContain(
    'agents.runtimeAccount {"runtime":"grok"}',
  );
  await app.press("label:Use local CLI >> nth=0");
  await app.waitFor("text:Grok Code");
  await app.press("label:Executable path");
  await app.press("label:Save path");
  await app.waitUntil(() =>
    expectPresent(app.texts()[0]).includes(
      'agents.configureRuntime {"runtime":"grok","explicitCliPath":null,"reuseLocalCli":true}',
    ),
  );
});

test("1-click Use local CLI approves local CLI and updates the row immediately", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.texts()).toContain("Detected at /usr/local/bin/grok");
  await app.press("label:Use local CLI");
  await app.waitFor("label:Grok Build, Available");
  expect(app.texts()[0]).toContain(
    'agents.configureRuntime {"runtime":"grok","reuseLocalCli":true}',
  );
});

test("1-click Sign in launches auth flow directly without extra Confirm step and supports Cancel", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Sign in >> nth=0");
  await app.waitFor("text:Enter the login code");
  expect(app.texts()).toContain("ABCD-1234");
  expect(app.shows("label:Open sign-in page")).toBe(true);
  expect(app.shows("label:Copy link")).toBe(true);
  expect(app.shows("label:Copy code")).toBe(true);
  // No contradictory terminal nagging when in-app sign-in is available.
  expect(app.texts().join("\n")).not.toContain("Run codex login in a terminal");
  await app.press("label:Cancel");
  expect(app.texts()[0]).toContain('"action":"cancel","ticket":"id"');
});

test("Add custom ACP tests connection live (testOnly: true) and saves into the runtime list", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.waitFor("label:Save custom ACP");
  await app.type("label:Display name", "DeepSeek ACP");
  await app.type(
    "label:Launch command",
    "/usr/local/bin/deepseek-acp --acp --stdio",
  );
  await app.press("label:Test connection");
  await app.waitFor("text:Connected · 1 model");
  expect(app.texts()[0]).toContain('"testOnly":true');
  expect(app.texts()[0]).toContain('"runtime":"acp.deepseek-acp"');
  expect(app.texts()[0]).toContain('"customAcpArgs":["--acp","--stdio"]');
  await app.type("label:Launch command", " --quiet");
  expect(app.shows("text:Connected · 1 model")).toBe(false);
  await app.press("label:Save custom ACP");
  await app.waitFor("label:DeepSeek ACP, Available");
  expect(expectPresent(app.texts()[0]).split('"createOnly":true')).toHaveLength(
    4,
  );
  expect(app.texts().join("\n")).toContain(
    "/usr/local/bin/deepseek-acp --acp --stdio",
  );
});

test("hosts without agents.configureRuntime gracefully hide custom ACP, local approval, and path controls", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/no-config",
  });
  expect(app.shows("label:Add runtime")).toBe(false);
  expect(app.shows("label:Use local CLI")).toBe(false);
  await app.press("label:Claude Code, Available");
  await app.waitFor("text:Signed in · ada@example.com · max · claude.ai");
  expect(app.shows("label:Executable path")).toBe(false);
});

test("hosts without agents.runtimes never offer a probe in the page header", async () => {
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
  expect(app.texts().join("\n")).toContain("This host can't list runtimes yet");
  app.dispose();
});

test("Check again asks the selected machine with fresh: true", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.count("label:OpenCode, Probe timed out (30s)")).toBe(1);
  await app.press("label:Check again");
  await app.waitFor("label:OpenCode, Available");
  expect(app.texts()[0]).toContain('agents.runtimes {"fresh":true}');
});

test("switching host tabs probes gpu-box lazily and shows calm offline banner for attic", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.texts()[0]).not.toContain('"machineId":"m-gpu"');
  await app.press("role:tab[gpu-box]");
  await app.waitFor("label:Codex, Available");
  expect(app.texts()[0]).toContain('agents.runtimes {"machineId":"m-gpu"}');
  await app.press("label:Claude Code, Available");
  await app.waitUntil(() =>
    expectPresent(app.texts()[0]).includes(
      'agents.runtimeAccount {"runtime":"claude","machineId":"m-gpu"}',
    ),
  );
  await app.press("label:Close >> nth=0");
  await app.press("role:tab[attic]");
  expect(app.texts()).toContain(
    "The runtimes on attic are listed here once it's back online.",
  );
  expect(app.shows("label:Check again")).toBe(false);
  expect(app.shows("label:Add runtime")).toBe(false);
});

test("checking for an upgrade makes no change until confirmed", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Codex, Needs sign-in");
  await app.waitFor("label:Check for updates");
  await app.press("label:Check for updates");
  await app.waitFor("text:0.167.2 → 0.170.0");
  expect(app.texts()[0]).not.toContain('"action":"upgrade"');
  await app.press("label:Upgrade");
  await app.waitUntil(() =>
    expectPresent(app.texts()[0]).includes(
      '"action":"upgrade","confirmed":true',
    ),
  );
});

test("Settings -> Runtimes shows an empty notice when a machine has only missing runtimes and reveals newly installed ones on Check again", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/empty",
  });
  await app.waitFor("text:No runtimes found on studio");
  await app.press("label:Check again");
  await app.waitFor("label:Claude Code, Available");
});

test("a new agent moves off an uninstalled default onto an installed runtime needing sign-in", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/new-signed-out",
  });
  await app.waitFor("text:Codex needs sign-in on this machine");
  await app.press("label:Runtime");
  expect(app.shows("label:Claude Code")).toBe(false);
  expect(app.texts()).not.toContain("Not installed");
});

test("an agent's own runtime stays in the field and in the menu when it cannot run here", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/pi",
  });
  const texts = app.texts();
  const field = texts.slice(texts.indexOf("Runtime"));
  expect(field).toContain("Pi isn't installed on this machine");
  expect(field.indexOf("Pi")).toBeLessThan(field.indexOf("Model"));
  await app.press("label:Runtime");
  const menu = app.texts().slice(app.texts().lastIndexOf("Claude Code"));
  expect(menu.indexOf("Pi")).toBeGreaterThan(menu.indexOf("Claude Code"));
  expect(menu[menu.indexOf("Pi") + 1]).toBe("Not installed");
  expect(app.enabled("label:Pi >> nth=2")).toBe(true);
  expect(app.shows("label:Cursor CLI")).toBe(false);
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

test("Antigravity uses agy acp --login fallback and its bundled mark", async () => {
  expect(LOGIN_COMMANDS.antigravity).toBe("agy acp --login");
  const logo = runtimeLogo("antigravity", "Antigravity");
  expect(runtimeLogo("acp.antigravity", "Antigravity")).toBe(logo);
  expect(runtimeLogo("acp.custom", "agy")).toBe(logo);

  const settings = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await settings.press("label:Antigravity, Needs sign-in");
  await settings.waitFor(
    "text:Not signed in Run agy acp --login in a terminal on studio to sign in.",
  );
});

test("returning to a narrow page preserves the selected host tab", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 320,
    height: 720,
    platform: "ios",
    locale: "en-US",
  });
  const target = "role:tab[attic]";
  await app.press(target);
  await app.press("label:Back");
  await app.press("label:Runtimes");
  expect(app.accessibility(target)?.selected).toBe(true);
  expect(app.layout(target)?.clipped).toBe(false);
  app.dispose();
});

test("After approval a slow probe finishes on the same machine without a manual refresh", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/pending",
  });
  expect(app.texts()).toContain("Needs sign-in");
  await app.press("label:Use local CLI");
  await app.waitFor("label:Grok Build, Available");
  expect(app.texts()[0]).toContain('agents.runtimes {"runtime":"grok"}');
  await app.press("label:Grok Build, Available");
  await app.waitFor("text:Grok Code");
});

for (const [width, height] of [...sizes, [640, 480] as const]) {
  test(`Add runtime searches the selected host and offers only its install actions at ${width}`, async () => {
    const app = await open("./fixtures/runtimes.tsx", {
      width,
      height,
      locale: "en-US",
    });
    await app.press("role:tab[gpu-box]");
    await app.waitFor("label:Codex, Available");
    await app.press("label:Add runtime");
    await app.waitFor("label:Search runtimes");
    await app.type("label:Search runtimes", "grok");
    expect(app.shows("label:Custom ACP")).toBe(false);
    await app.press("label:Grok Build");
    await app.waitFor("label:View diagnostics");
    expect(app.texts()[0]).toContain(
      'agents.runtimeAccount {"runtime":"grok","machineId":"m-gpu"}',
    );
    await app.press("label:View diagnostics");
    await app.waitFor("text:Missing Grok executable");
    expect(app.shows("label:Install")).toBe(false);
    expect(app.texts()[0]).not.toContain('"action":"install"');
    const field = expectPresent(app.layout("label:Explicit CLI path >> nth=0"));
    expect(field.width).toBeGreaterThan(100);
    expect(field.x + field.width).toBeLessThanOrEqual(width);
    if (width <= 640) {
      await app.press("label:All runtimes");
      await app.waitFor("label:Grok Build");
      expect(app.shows("label:Custom ACP")).toBe(false);
    }
    app.dispose();
  });
}

test("Add runtime previews and confirms managed installation before checking again", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/empty",
  });
  await app.press("label:Add runtime");
  await app.press("label:Claude Code");
  await app.waitFor("label:Preview install");
  await app.press("label:Preview install");
  await app.waitFor("label:Install");
  expect(app.texts()[0]).not.toContain('"action":"install"');
  await app.press("label:Install");
  await app.waitFor("text:Sonnet");
  expect(app.texts()[0]).toContain('"action":"install","confirmed":true');
  expect(app.texts()[0]).toContain(
    'agents.runtimes {"runtime":"claude","fresh":true}',
  );
});

test("a malformed command or failed test cannot publish a new runtime", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.type("label:Launch command", '"missing tool');
  await app.press("label:Save custom ACP");
  await app.waitFor(
    "text:Close the quote or finish the escape in the launch command.",
  );
  expect(app.texts()[0]).not.toContain("agents.configureRuntime");
  await app.type("label:Launch command", '" --stdio ""');
  await app.press("label:Save custom ACP");
  await app.waitFor("text:Executable not found");
  expect(app.texts()[0]).toContain(
    '"customAcpCommand":"missing tool","customAcpArgs":["--stdio",""],"testOnly":true',
  );
  expect(
    expectPresent(app.texts()[0]).split("agents.configureRuntime"),
  ).toHaveLength(2);
  expect(app.shows("label:Save custom ACP")).toBe(true);
});

test("saving a remote path probes the selected machine before writing to it", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.press("role:tab[gpu-box]");
  await app.waitFor("label:Codex, Available");
  await app.press("label:Add runtime");
  await app.press("label:Grok Build");
  await app.type("label:Explicit CLI path", "/opt/tools/grok");
  await app.press("label:Save path");
  await app.waitFor("text:Grok Code");
  const calls = expectPresent(app.texts()[0]).split("agents.configureRuntime ");
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain(
    '{"runtime":"grok","explicitCliPath":"/opt/tools/grok","testOnly":true,"machineId":"m-gpu"}',
  );
  expect(calls[2]).toContain(
    '{"runtime":"grok","explicitCliPath":"/opt/tools/grok","machineId":"m-gpu"}',
  );
});

test("an inferred custom runtime ID cannot overwrite an existing command", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.type("label:Launch command", "/opt/bin/gemini --acp");
  await app.press("label:Save custom ACP");
  await app.waitFor("text:This ID is already in use. Choose another one.");
  expect(app.texts()[0]).not.toContain("agents.configureRuntime");
});

test("switching runtimes during a slow connection test cancels the pending save", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.type("label:Launch command", "slow-probe");
  await app.press("label:Save custom ACP");
  await app.waitFor("label:Testing…");
  await app.press("label:Claude Code");
  await app.waitFor("text:Sonnet");
  await app.wait(650);
  expect(
    expectPresent(app.texts()[0]).split("agents.configureRuntime"),
  ).toHaveLength(2);
  expect(app.shows("label:Search runtimes")).toBe(true);
  expect(app.shows("text:Connected · 1 model")).toBe(false);
});

test("unsupported runtimes explain the limitation without offering installation or a path", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.press("role:tab[gpu-box]");
  await app.waitFor("label:Codex, Available");
  await app.press("label:Add runtime");
  await app.press("label:Pi");
  await app.waitFor("text:Pi requires a custom ACP bridge.");
  expect(app.texts()).toContain("Unsupported on this machine");
  expect(app.shows("label:Explicit CLI path")).toBe(false);
  expect(app.shows("label:Preview install")).toBe(false);
  expect(app.texts()[0]).not.toContain("agents.runtimeAccount");
});

test("Enter cannot submit a disabled empty CLI path", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/empty",
  });
  await app.press("label:Add runtime");
  await app.press("label:Claude Code");
  await app.type("label:Explicit CLI path", " ");
  expect(app.enabled("label:Save path")).toBe(false);
  await app.keyboard.press("enter");
  expect(app.texts()[0]).not.toContain("agents.configureRuntime");
});

test("ACP launch commands preserve Windows paths, escaped spaces and literal argument contents", () => {
  const exe = String.raw`C:\Program Files\Agent\acp.exe`;
  const file = String.raw`C:\dir\file`;
  expect(parseCommandArgs(String.raw`"${exe}" --acp ${file} a\ b`)).toEqual([
    exe,
    "--acp",
    file,
    "a b",
  ]);
  const args = [
    exe,
    "",
    String.raw`\\server\share`,
    "a'b",
    '"quoted"',
    "tab\there",
    "a\nb",
    "C:\\dir\\",
  ];
  expect(parseCommandArgs(formatCommandArgs(args))).toEqual(args);
  expect(parseCommandArgs("unfinished\\")).toBeUndefined();
});

test("a conflicting save keeps the draft open and asks for another ID", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/conflict",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.type("label:Launch command", "agent --acp");
  await app.press("label:Save custom ACP");
  await app.waitFor("text:This ID is already in use. Choose another one.");
  expect(app.shows("label:Save custom ACP")).toBe(true);
});

test("creating ACP on an older host stops after the read-only probe", async () => {
  const app = await open("./fixtures/runtimes.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.press("label:Add runtime");
  await app.press("label:Custom ACP");
  await app.type(
    "label:Launch command",
    String.raw`"C:\Program Files\Agent\acp.exe" --acp`,
  );
  await app.press("label:Save custom ACP");
  await app.waitFor("text:Update the host before adding a custom ACP.");
  expect(app.texts()[0]).toContain('"runtime":"acp.acp-exe"');
  expect(
    expectPresent(app.texts()[0]).split("agents.configureRuntime"),
  ).toHaveLength(2);
  expect(app.texts()[0]).toContain('"testOnly":true');
});
