import { expect, open, test } from "nsh/test";

test("MCP opens the chosen machine and ticks runtime ids instead of people", async () => {
  const app = await open("./fixtures/mcp-library.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    locale: "en-US",
    urlScheme: "eta://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:MCP servers");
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
    urlScheme: "eta://fixture/machines",
  });
  await app.press("label:Settings");
  await app.press("label:Skills");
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
    urlScheme: "eta://fixture/machines",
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
