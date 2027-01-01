import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

test("MCP opens the chosen machine and ticks runtime ids instead of people", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  await app.waitFor("text:context7");
  const first = expectPresent(app.layout("role:tab[This computer]"));
  const second = expectPresent(app.layout("role:tab[Build machine]"));
  expect(second.y).toBe(first.y);
  expect(second.x).toBeGreaterThan(first.x);
  expect(app.shows("text:Choose a host")).toBe(false);
  expect(app.accessibility("role:tab[This computer]")?.selected).toBe(true);
  expect(app.accessibility("role:tab[This computer]")?.description).toContain(
    "Online",
  );
  expect(app.accessibility("role:tab[Build machine]")?.description).toContain(
    "Connected",
  );
  expect(app.texts().join("\n")).not.toContain("agents.library ");
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-docs");
  const tabs = expectPresent(app.layout("role:tablist[Edit host]"));
  const master = expectPresent(app.layout("id:library-master-pane"));
  const detail = expectPresent(app.layout("id:library-detail-pane"));
  expect(expectPresent(app.layout("label:Add server")).y).toBeLessThan(tabs.y);
  expect(tabs.y + tabs.height).toBeLessThanOrEqual(master.y);
  expect(tabs.y + tabs.height).toBeLessThanOrEqual(detail.y);
  expect(tabs.width).toBeGreaterThan(master.width);
  expect(app.shows("text:context7")).toBe(false);
  await app.press("id:mcp-chip-remote-runtime:codex");
  const update = app
    .texts()
    .join("\n")
    .split("\n")
    .find(
      (line) => line.startsWith("agents.library ") && line.includes('"update"'),
    );
  expect(JSON.parse(update?.slice("agents.library ".length) ?? "null")).toEqual(
    {
      machineId: "m2",
      target: "mcp",
      action: "update",
      input: { id: "remote", agents: ["runtime:codex"] },
    },
  );
  await app.press("role:tab[This computer]");
  await app.waitFor("text:context7");
  expect(app.shows("text:remote-docs")).toBe(false);
  await app.press("id:mcp-chip-s-context7-runtime:codex");
  expect(app.texts().join("\n")).toContain(
    'mcp.update {"agents":["ada"],"id":"s-context7"}',
  );
});

test("skills use the remote roots and installed runtime even without an agent there", async () => {
  const app = await open("./fixtures/skill-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:Skills");
  expect(app.layout("role:tab[Build machine]")?.clipped).toBe(false);
  expect(app.accessibility("role:tab[Build machine]")?.description).toContain(
    "Online",
  );
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-notes");
  expect(expectPresent(app.layout("label:New skill")).y).toBeLessThan(
    expectPresent(app.layout("role:tablist[Edit host]")).y,
  );
  expect(app.shows("text:release-notes")).toBe(false);
  await app.press("id:skill-chip-s-notes-runtime:codex");
  const update = app
    .texts()
    .join("\n")
    .split("\n")
    .find(
      (line) =>
        line.startsWith("agents.library ") && line.includes('"setAgents"'),
    );
  expect(JSON.parse(update?.slice("agents.library ".length) ?? "null")).toEqual(
    {
      machineId: "m2",
      target: "skills",
      action: "setAgents",
      input: { id: "s-notes", agents: ["runtime:codex"] },
    },
  );
});

test("the phone header switches host without leaving the MCP page", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    width: 390,
    height: 870,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines",
  });
  await app.press("label:More");
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-docs");
  expect(app.texts().filter((line) => line === "MCP servers")).toHaveLength(1);
  expect(expectPresent(app.layout("label:Add server")).y).toBeLessThan(
    expectPresent(app.layout("role:tablist[Edit host]")).y,
  );
  await app.press("role:tab[This computer]");
  await app.waitFor("text:context7");
  expect(app.shows("text:remote-docs")).toBe(false);
});

test("an offline library host stays selectable without connecting or loading its library", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    width: 320,
    height: 640,
    locale: "en-US",
    urlScheme: "yuki://fixture/offline",
  });
  await app.press("label:More");
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  expect(app.shows("label:Build machine >> text:Offline")).toBe(true);
  expect(app.layout("label:Build machine")?.clipped).toBe(false);
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:Machine offline");
  const calls = app.texts().join("\n");
  expect(calls).not.toContain("sshHosts.connect ");
  expect(calls).not.toContain("agents.library ");
  await app.press("label:Back");
  await app.waitFor("label:MCP servers");
});

test("switching hosts isolates selection and detail state without mixing data", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  await app.waitFor("id:mcp-row-s-notes");
  expect(app.accessibility("role:tab[This computer]")?.selected).toBe(true);
  await app.press("id:mcp-row-s-notes");
  await app.waitFor("text:spawn notes-mcp ENOENT");

  // Switch to Build machine: local server details and errors disappear immediately.
  await app.press("role:tab[Build machine]");
  await app.waitFor("id:mcp-row-remote");
  expect(app.shows("text:context7")).toBe(false);
  expect(app.shows("text:spawn notes-mcp ENOENT")).toBe(false);
  expect(app.texts()).toContain("remote-docs");

  // Switch back to This computer: remote-docs is gone and local list is intact.
  await app.press("role:tab[This computer]");
  await app.waitFor("id:mcp-row-s-context7");
  expect(app.shows("text:remote-docs")).toBe(false);
});

test("a single library host opens directly", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/single",
  });
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  await app.waitFor("text:context7");
  expect(app.shows("text:Choose a host")).toBe(false);
});

test("Skills hides uninstalled runtimes across hosts, preserves hidden grants on All, and handles zero installed runtimes cleanly", async () => {
  const app = await open("./fixtures/skill-library.tsx", {
    platform: "linux",
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/installed-filter",
  });
  await app.press("label:Settings");
  await app.press("label:Skills");
  await app.waitFor("id:skill-chip-s-notes-runtime:claude");

  // Installed runtimes (available + unauthenticated) are shown; missing runtimes are hidden everywhere.
  expect(app.shows("id:skill-chip-s-notes-runtime:claude")).toBe(true);
  expect(app.shows("id:skill-chip-s-notes-runtime:codex")).toBe(true);
  expect(app.shows("id:skill-chip-s-notes-runtime:pi")).toBe(false);
  expect(app.shows("id:skill-chip-s-notes-runtime:cursor")).toBe(false);
  expect(app.texts()).not.toContain("Pi");
  expect(app.texts()).not.toContain("Cursor CLI");
  expect(app.texts()).not.toContain("Not installed");

  // Toggling All on and off preserves the underlying grant for uninstalled `runtime:pi`.
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes(
        'skills.setAgents {"id":"s-notes","agents":["runtime:pi","runtime:claude","runtime:codex"]}',
      ),
  );
  await app.press("id:skill-chip-s-notes-all");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes('skills.setAgents {"id":"s-notes","agents":["runtime:pi"]}'),
  );

  // Switching to Build machine shows only Codex and hides Claude Code + Pi.
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-notes");
  await app.waitFor("id:skill-chip-s-notes-runtime:codex");
  expect(app.shows("id:skill-chip-s-notes-runtime:claude")).toBe(false);
  expect(app.shows("id:skill-chip-s-notes-runtime:pi")).toBe(false);
  expect(app.texts()).not.toContain("Not installed");

  // Switching to Empty box (0 installed runtimes) omits the Runtimes card, filter, and batch button cleanly.
  await app.press("role:tab[Empty box]");
  await app.waitFor("text:empty-box-notes");
  expect(app.shows("id:skill-chip-s-notes-runtime:claude")).toBe(false);
  expect(app.shows("id:skill-chip-s-notes-runtime:codex")).toBe(false);
  expect(app.count("label:Filter by runtime")).toBe(0);
  expect(app.count("label:Batch")).toBe(0);
  expect(app.texts()).not.toContain("Not installed");
});

test("MCP hides uninstalled runtimes across hosts, preserves hidden grants on All, and handles zero installed runtimes cleanly", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    platform: "linux",
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/installed-filter",
  });
  await app.press("label:Settings");
  await app.press("label:MCP servers");
  await app.waitFor("id:mcp-chip-s-context7-runtime:claude");

  // Installed runtimes are shown; missing runtimes are hidden.
  expect(app.shows("id:mcp-chip-s-context7-runtime:claude")).toBe(true);
  expect(app.shows("id:mcp-chip-s-context7-runtime:codex")).toBe(true);
  expect(app.shows("id:mcp-chip-s-context7-runtime:pi")).toBe(false);
  expect(app.shows("id:mcp-chip-s-context7-runtime:cursor")).toBe(false);
  expect(app.texts()).not.toContain("Pi");
  expect(app.texts()).not.toContain("Cursor CLI");
  expect(app.texts()).not.toContain("Not installed");

  // Pressing All on and off preserves underlying `runtime:pi` grant.
  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes(
        'mcp.update {"agents":["runtime:pi","runtime:claude","runtime:codex"],"id":"s-context7"}',
      ),
  );
  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes('mcp.update {"agents":["runtime:pi"],"id":"s-context7"}'),
  );

  // Switching to Build machine shows only Codex and hides Claude Code + Pi.
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-docs");
  await app.waitFor("id:mcp-chip-remote-runtime:codex");
  expect(app.shows("id:mcp-chip-remote-runtime:claude")).toBe(false);
  expect(app.shows("id:mcp-chip-remote-runtime:pi")).toBe(false);
  expect(app.texts()).not.toContain("Not installed");

  // Switching to Empty box (0 installed runtimes) hides Runtimes card, filter, batch, and ServerForm agents section.
  await app.press("role:tab[Empty box]");
  await app.waitFor("text:empty-box-docs");
  expect(app.shows("id:mcp-chip-empty-remote-runtime:claude")).toBe(false);
  expect(app.shows("id:mcp-chip-empty-remote-runtime:codex")).toBe(false);
  expect(app.count("label:Filter by runtime")).toBe(0);
  expect(app.count("label:Batch")).toBe(0);
  expect(app.texts()).not.toContain("Not installed");
  await app.press("label:Add server");
  await app.waitFor("role:dialog");
  expect(app.shows("role:dialog >> text:Agents")).toBe(false);
});

test("editing a skill holds its target until the draft is discarded", async () => {
  const app = await open("./fixtures/skill-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:Skills");
  await app.waitFor("label:Edit");
  expect(app.enabled("role:tab[Build machine]")).toBe(true);
  await app.press("label:Edit");
  const editor = "role:dialog >> label:Edit SKILL.md";
  await app.waitUntil(() => (app.value(editor) ?? "") !== "");
  await app.type(editor, " Draft.");
  expect(app.enabled("role:tab[Build machine]")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("text:Discard unsaved changes?");
  await app.press("label:Discard");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await app.press("role:tab[Build machine]");
  await app.waitFor("text:remote-notes");
  expect(app.texts().join("\n")).not.toContain("Draft.");
  expect(app.texts().join("\n")).not.toContain("skills.save ");
});

async function libraryWithClock(
  section: "Skills" | "MCP servers",
  variant = "machines-slow",
) {
  const app = await open(
    section === "Skills"
      ? "./fixtures/skill-library.tsx"
      : "./fixtures/mcp-library.tsx",
    {
      width: 1200,
      height: 820,
      locale: "en-US",
      platform: "linux",
      urlScheme: `yuki://fixture/${variant}`,
      clock: {},
    },
  );
  await app.press("label:Settings");
  await app.press(`label:${section}`);
  return app;
}

test("a single skill update holds the target until it settles", async () => {
  const app = await libraryWithClock("Skills");
  await app.press("id:skill-row-s-tidy");
  await app.press("label:Check");
  await app.waitFor("text:An update is ready");
  await app.press("label:Update");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("skills.applyUpdate"),
  );
  expect(app.enabled("role:tab[Build machine]")).toBe(false);
  await expectPresent(app.clock).runFor(1100);
  await app.waitFor("text:Up to date");
  expect(app.enabled("role:tab[Build machine]")).toBe(true);
  app.dispose();
});

test("a temporary drop keeps the remote draft and blocks saving until reconnect", async () => {
  const app = await libraryWithClock("Skills", "machines-drop");
  await app.press("role:tab[Build machine]");
  await app.waitFor("label:Edit");
  await app.press("label:Edit");
  const editor = "role:dialog >> label:Edit SKILL.md";
  await app.waitUntil(() => app.value(editor) === "original");
  await app.type(editor, " draft");
  await expectPresent(app.clock).runFor(1100);
  await app.waitFor("text:Machine offline");
  expect(app.value(editor)).toBe("original draft");
  expect(app.enabled("label:Save")).toBe(false);
  await app.keyboard.press("mod+s");
  expect(app.texts().join(" ")).not.toContain('"save"');
  await expectPresent(app.clock).runFor(1100);
  expect(app.shows("text:after-restart")).toBe(true);
  expect(app.value(editor)).toBe("original draft");
  await app.press("label:Save");
  await app.waitUntil(() => !app.enabled("label:Save"));
  const prefix = "agents.library ";
  const writes = app
    .texts()
    .flatMap((line) => line.split("\n"))
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)))
    .filter((call) => call.action === "save");
  expect(writes).toEqual([
    {
      machineId: "m2",
      target: "skills",
      action: "save",
      input: { id: "s-notes", text: "original draft" },
    },
  ]);
  app.dispose();
});

test("MCP login holds its host and a retired page never opens the authorization URL", async () => {
  const app = await libraryWithClock("MCP servers");
  await app.press("id:mcp-row-s-figma");
  await app.waitFor("text:401 Unauthorized");
  await app.press("label:Sign in");
  await app.waitUntil(() => app.texts().join(" ").includes("mcp.login"));
  expect(app.enabled("role:tab[Build machine]")).toBe(false);
  await app.press("label:Appearance");
  await expectPresent(app.clock).runFor(1100);
  expect(app.openedUrls()).toEqual([]);
  app.dispose();
});

test("MCP removal holds the target after the confirmation closes", async () => {
  const app = await libraryWithClock("MCP servers");
  await app.press("label:Remove…");
  await app.press("label:Remove server");
  await app.waitUntil(() => app.texts().join(" ").includes("mcp.remove"));
  expect(app.enabled("role:tab[Build machine]")).toBe(false);
  await expectPresent(app.clock).runFor(1100);
  expect(app.enabled("role:tab[Build machine]")).toBe(true);
  app.dispose();
});

test("a single local library shows login warnings before an editor opens", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    width: 390,
    height: 840,
    locale: "en-US",
    urlScheme: "yuki://fixture/single",
  });
  await app.press("label:More");
  await app.press("label:Settings");
  await app.waitFor("label:MCP servers");
  expect(app.shows("label:MCP servers >> text:1 needs sign-in")).toBe(true);
  app.dispose();
});

test("pasting a login callback holds the host until cancelled", async () => {
  const app = await libraryWithClock("MCP servers", "machines");
  await app.press("id:mcp-row-s-figma");
  await app.press("label:Sign in");
  await app.waitFor("label:Paste the address instead");
  expect(app.openedUrls()).toEqual(["https://example.invalid/oauth"]);
  await app.press("label:Paste the address instead");
  await app.type("label:Callback URL", "pending");
  expect(app.enabled("role:tab[Build machine]")).toBe(false);
  await app.press("label:Cancel");
  expect(app.enabled("role:tab[Build machine]")).toBe(true);
  app.dispose();
});

test("an SSH interruption keeps the MCP form but blocks saving and removal", async () => {
  const app = await libraryWithClock("MCP servers", "machines-drop");
  await app.press("role:tab[Build machine]");
  await app.waitFor("label:Edit remote-docs");
  await app.press("label:Edit remote-docs");
  await app.clear("label:Name");
  await app.type("label:Name", "my-draft");
  await expectPresent(app.clock).runFor(1100);
  expect(app.shows("text:Machine offline")).toBe(true);
  expect(app.enabled("label:Save server")).toBe(false);
  expect(app.enabled("label:Remove server")).toBe(false);
  await expectPresent(app.clock).runFor(1100);
  expect(app.value("label:Name")).toBe("my-draft");
  expect(app.enabled("label:Save server")).toBe(true);
  app.dispose();
});

for (const [fixture, page, row, search, query] of [
  ["mcp", "MCP servers", "remote-docs", "Search the MCP Registry", "context7"],
  ["skill", "Skills", "remote-notes", "Search skills.sh", "pdf"],
] as const) {
  test(`SSH ${page} searches the public catalog without inheriting this computer's installs`, async () => {
    const app = await open(`./fixtures/${fixture}-library.tsx`, {
      platform: "linux",
      width: 1200,
      height: 800,
      locale: "en-US",
      urlScheme: "yuki://fixture/machines",
    });
    await app.press("label:Settings");
    await app.press(`label:${page}`);
    await app.press("role:tab[Build machine]");
    await app.waitFor(`text:${row}`);
    await app.press("label:Discover");
    await app.type(`label:${search}`, query);
    await app.waitUntil(
      () =>
        app.count("label:Add") === 1 && app.count("id:discover-card-1") === 0,
    );
    expect(app.shows("label:Added")).toBe(false);
    expect(app.texts().join(" ")).toContain(`.market {"query":"${query}"}`);
    expect(app.texts().join(" ")).not.toContain('"action":"market"');
    app.dispose();
  });
}
