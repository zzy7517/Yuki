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
  const row = app.layout("label:Build machine");
  expect(row?.width).toBeLessThan(600);
  expect(app.shows("text:Choose a host")).toBe(true);
  expect(app.shows("label:This computer >> text:Online")).toBe(true);
  expect(app.shows("label:Build machine >> text:Connected")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("agents.library ");
  await app.press("label:Build machine");
  await app.waitFor("text:remote-docs");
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
  await app.press("label:Host");
  await app.press("label:This computer");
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
  expect(app.layout("label:Build machine")?.width).toBeLessThan(600);
  expect(app.shows("label:Build machine >> text:Online")).toBe(true);
  await app.press("label:Build machine");
  await app.waitFor("text:remote-notes");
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
  await app.press("label:Build machine");
  await app.waitFor("text:remote-docs");
  await app.press("label:Host");
  await app.press("label:This computer");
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
  await app.press("label:Build machine");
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
  await app.press("label:This computer");
  await app.waitFor("id:mcp-row-s-notes");
  await app.press("id:mcp-row-s-notes");
  await app.waitFor("text:spawn notes-mcp ENOENT");

  // Switch to Build machine: local server details and errors disappear immediately.
  await app.press("label:Host");
  await app.press("label:Build machine");
  await app.waitFor("id:mcp-row-remote");
  expect(app.shows("text:context7")).toBe(false);
  expect(app.shows("text:spawn notes-mcp ENOENT")).toBe(false);
  expect(app.texts()).toContain("remote-docs");

  // Switch back to This computer: remote-docs is gone and local list is intact.
  await app.press("label:Host");
  await app.press("label:This computer");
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
