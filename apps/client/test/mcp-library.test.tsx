import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import {
  addOf,
  draftOf,
  draftOfLaunch,
  emptyDraft,
  joinArgs,
  jsonOf,
  keeping,
  launchOf,
  nameOk,
  problemOf,
  readServers,
  suggestName,
} from "../src/pages/settings/mcp/model";
import {
  editorJson,
  formFromLaunch,
  serverWrites,
} from "../src/pages/settings/mcp/server-edit";
import type { McpHealth, McpServerView, McpWhy } from "@yuki/client-contracts";
import { detailOf, statusOf } from "../src/pages/settings/mcp/health";

import { testThemes, themeStorage } from "./theme-storage";

// Settings › MCP servers: master-detail split view, selection switching, Definition & safe copy,
// agent switches & rollback, tools, OAuth sign-in, Rename/Remove, unified native sharing, Discover,
// Form/JSON editor, and narrow-screen list -> detail -> Back preservation.

const fixture = "./fixtures/mcp-library.tsx";

type App = Awaited<ReturnType<typeof open>>;
type Variant =
  | "full"
  | "empty"
  | "many"
  | "long"
  | "diff"
  | "burst-check"
  | "fail-check"
  | "missing"
  | "alone"
  | "stubborn"
  | "unread"
  | "fail-write";

async function page(
  options: {
    width?: number;
    variant?: Variant;
    locale?: "en-US" | "zh-CN";
  } = {},
) {
  const width = options.width ?? 1280;
  const app = await open(fixture, {
    platform: width < 600 ? undefined : "linux",
    width,
    height: width < 600 ? 844 : 900,
    locale: options.locale ?? "en-US",
    urlScheme: `yuki://fixture/${options.variant ?? "full"}`,
  });
  await app.waitFor(
    options.locale === "zh-CN" ? "label:添加服务器" : "label:Add server",
  );
  return app;
}

const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const called = (app: App, call: string) => calls(app).includes(call);
const count = (app: App, prefix: string) =>
  calls(app).filter((call) => call.startsWith(prefix)).length;
const lit = (app: App, selector: string): boolean =>
  app.accessibility(selector)?.selected === true;
const sw = (app: App, selector: string): boolean =>
  String(app.accessibility(selector)?.checked) === "true";

const sent = (app: App, prefix: string): Record<string, unknown>[] =>
  calls(app)
    .filter((call) => call.startsWith(prefix))
    .map(
      (call) =>
        JSON.parse(call.slice(prefix.length)) as Record<string, unknown>,
    );

test("a command line is cut the way a shell cuts it, and put on one line again", () => {
  const line = String.raw`-y @scope/server "two words" "say \"hi\"" ""`;
  expect(joinArgs(["-y", "@scope/server", "two words", 'say "hi"', ""])).toBe(
    line,
  );
  expect(readServers(`x ${line}`)[0]?.args).toEqual([
    "-y",
    "@scope/server",
    "two words",
    'say "hi"',
    "",
  ]);
});

test("a name follows what starts the server, and is one the catalog takes", () => {
  const names = [
    ["npx -y @modelcontextprotocol/server-github", "github"],
    ["npx -y @playwright/mcp@latest", "playwright"],
    ["https://mcp.notion.com/mcp", "notion"],
    ["uvx mcp-server-fetch", "fetch"],
    ["/opt/tools/my-server --port 8080", "my-server"],
    ["docker run -i --rm mcp/memory", "memory"],
    ["python3 -m notes_server", "notes_server"],
  ] as const;
  for (const [source, name] of names) {
    expect(suggestName(source)).toBe(name);
    expect(nameOk(name)).toBe(true);
  }
});

test("what is pasted is read: a .mcp.json, one server, a map, a command line, an address", () => {
  expect(
    readServers(`{
      "mcpServers": {
        "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
        // a remark an editor allows
        "figma": { "type": "http", "url": "https://mcp.figma.com/mcp", "headers": { "X-Api-Key": "k" } },
      }
    }`),
  ).toEqual([
    {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: {},
      url: null,
      headers: {},
    },
    {
      name: "figma",
      transport: "http",
      command: null,
      args: [],
      env: {},
      url: "https://mcp.figma.com/mcp",
      headers: { "X-Api-Key": "k" },
    },
  ]);
  expect(
    readServers(
      `"linear": { "command": "npx", "args": ["mcp-remote", "https://mcp.linear.app/mcp"] }`,
    ).map((one) => one.name),
  ).toEqual(["linear"]);
  expect(
    readServers(
      `{ "command": "uvx", "args": ["mcp-server-fetch"], "env": { "A": "1" } }`,
    ),
  ).toMatchObject([
    { name: "", command: "uvx", args: ["mcp-server-fetch"], env: { A: "1" } },
  ]);
  expect(
    readServers(`{ "sse": { "url": "https://x.dev/sse", "type": "sse" } }`),
  ).toMatchObject([
    { name: "sse", transport: "sse", url: "https://x.dev/sse" },
  ]);
  expect(readServers("npx -y @scope/server --port 8080")).toMatchObject([
    { command: "npx", args: ["-y", "@scope/server", "--port", "8080"] },
  ]);
  expect(readServers("https://mcp.example.com/mcp")).toMatchObject([
    { transport: "http", url: "https://mcp.example.com/mcp" },
  ]);
  expect(readServers("")).toEqual([]);
  expect(readServers("{ not json")).toEqual([]);
  expect(readServers('{"name": "notes", "nothing": true}')).toEqual([]);
});

test("a saved value is sent as null, never as what was saved, and the JSON leaves it out", () => {
  const draft = {
    ...emptyDraft(),
    id: "s1",
    name: "context7",
    enabled: true,
    direct: false,
    transport: "stdio" as const,
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    hasEnv: true,
    envNames: ["TOKEN"],
    url: null,
    headerNames: [],
    agents: ["ada"],
    disabledTools: [],
    auth: "none" as const,
    about: null,
    health: null,
    checking: false,
    running: false,
    retryAt: null,
    signIn: null,
    updatedAt: 1,
  };
  const opened = draftOf(draft);
  expect(opened.env).toHaveLength(2);
  expect(opened.env[0]).toMatchObject({
    name: "TOKEN",
    value: "",
    saved: true,
  });
  expect(launchOf(opened).env).toEqual({ TOKEN: null });
  const text = jsonOf(opened);
  expect(JSON.parse(text)).toEqual({
    mcpServers: {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { TOKEN: "" },
      },
    },
  });
  const back = draftOfLaunch(expectPresent(readServers(text)[0]));
  expect(launchOf(back).env).toEqual({ TOKEN: "" });
  expect(launchOf(keeping(back, draft)).env).toEqual({ TOKEN: null });
  const typedJson = text.replace('"TOKEN": ""', '"TOKEN": "typed"');
  const edited = draftOfLaunch(expectPresent(readServers(typedJson)[0]));
  const kept = keeping(edited, draft);
  expect(launchOf(kept).env).toEqual({ TOKEN: "typed" });
  expect(
    JSON.parse(
      jsonOf({ ...opened, name: "notes", env: [], args: '--x "a b"' }),
    ),
  ).toEqual({
    mcpServers: { notes: { command: "npx", args: ["--x", "a b"] } },
  });
  const typed = addOf({
    ...opened,
    env: [{ id: 9, name: "TOKEN", value: "typed", saved: true }],
    about: "  ",
  });
  expect(typed).toMatchObject({
    name: "context7",
    env: { TOKEN: "typed" },
    agents: ["ada"],
    about: null,
  });
  expect(
    launchOf({ ...opened, env: [{ id: 9, name: "", value: "", saved: false }] })
      .env,
  ).toBeUndefined();
});

test("JSON edits keep catalog fields in the form and update only the first launch before adding the rest", () => {
  const before = {
    ...emptyDraft(),
    enabled: false,
    direct: true,
    agents: ["ada"],
    about: "Local",
  };
  const existing = { id: "s1", envNames: ["TOKEN"], headerNames: [] };
  const launches = readServers(
    JSON.stringify({
      mcpServers: {
        local: { command: "node", env: { TOKEN: "" } },
        remote: { url: "https://example.org/mcp" },
      },
    }),
  );
  const first = formFromLaunch(before, expectPresent(launches[0]), existing);
  expect(first).toMatchObject({
    name: "local",
    enabled: false,
    direct: true,
    agents: ["ada"],
    about: "Local",
  });
  expect(first.env[0]?.saved).toBe(true);
  const remote = draftOfLaunch(expectPresent(launches[1]));
  const writes = serverWrites(before, [], existing, launches);
  expect(writes).toEqual([
    {
      action: "update",
      args: {
        id: "s1",
        name: "local",
        transport: "stdio",
        command: "node",
        args: [],
        env: { TOKEN: null },
        direct: true,
      },
    },
    {
      action: "add",
      args: {
        ...addOf(remote),
        name: "remote",
      },
    },
  ]);
  expect(serverWrites(first, [], existing)).toEqual([
    { action: "update", args: { id: "s1", ...addOf(first) } },
  ]);
  expect(
    serverWrites(
      before,
      [],
      existing,
      readServers('{"local":{"command":"node"}}'),
    ),
  ).toMatchObject([{ action: "update", args: { env: {} } }]);
});

test("HTTP JSON replaces the header set, preserving only explicitly retained secrets", () => {
  const existing = {
    id: "s1",
    envNames: [],
    headerNames: ["Authorization", "Old"],
  };
  const launches = readServers(
    JSON.stringify({
      remote: {
        url: "https://example.org/mcp",
        headers: { Authorization: "", New: "value" },
      },
    }),
  );
  expect(
    serverWrites({ ...emptyDraft(), direct: true }, [], existing, launches),
  ).toMatchObject([
    {
      action: "update",
      args: {
        id: "s1",
        name: "remote",
        direct: false,
        headers: { Authorization: null, New: "value" },
      },
    },
  ]);
  const cleared = readServers('{"remote":{"url":"https://example.org/mcp"}}');
  expect(serverWrites(emptyDraft(), [], existing, cleared)).toMatchObject([
    { action: "update", args: { headers: {} } },
  ]);
});

test("the MCP editor validates the full batch before any request", () => {
  const empty = emptyDraft();
  expect(editorJson(empty)).toBe("");
  expect(serverWrites(empty, [], undefined, [])).toBe("json");
  const server = expectPresent(readServers("npx @playwright/mcp")[0]);
  expect(serverWrites(empty, [], undefined, [server, server])).toBe("taken");
  expect(serverWrites(empty, ["playwright"], undefined, [server])).toBe(
    "taken",
  );
  expect(
    serverWrites(empty, [], undefined, [
      server,
      { ...server, name: "bad name" },
    ]),
  ).toBe("name");
  const draft = {
    ...empty,
    name: "local",
    command: "node",
    env: [{ id: 1, name: "TOKEN", required: true, value: "", saved: false }],
  };
  expect(serverWrites(draft, [], undefined)).toBe("required");
  expect(serverWrites(draft, ["local"], undefined)).toBe("taken");
});

test("what is wrong with a draft, in the word its field says", () => {
  const draft = emptyDraft();
  expect(problemOf(draft)).toBe("name");
  expect(problemOf({ ...draft, name: "notes" })).toBe("command");
  expect(
    problemOf({ ...draft, name: "notes", command: "npx" }),
  ).toBeUndefined();
  expect(problemOf({ ...draft, name: "bad name", command: "npx" })).toBe(
    "name",
  );
  expect(
    problemOf({
      ...draft,
      name: "figma",
      transport: "http",
      url: "mcp.figma.com",
    }),
  ).toBe("url");
  expect(
    problemOf({
      ...draft,
      name: "figma",
      transport: "sse",
      url: "https://x.dev/sse",
    }),
  ).toBeUndefined();
});

test("wide split view shows compact rows on the left (~30%) and selected server detail on the right (~70%), checking unchecked servers", async () => {
  const app = await page();
  await app.waitFor("text:resolve-library-id");

  const master = expectPresent(app.layout("id:library-master-pane"));
  const detail = expectPresent(app.layout("id:library-detail-pane"));
  expect(master.width).toBeGreaterThanOrEqual(360);
  expect(master.width).toBeLessThanOrEqual(420);
  expect(detail.x).toBeGreaterThanOrEqual(master.x + master.width);
  expect(detail.width).toBeGreaterThan(master.width * 2);

  expect(lit(app, "id:mcp-row-s-context7")).toBe(true);
  expect(lit(app, "id:mcp-row-s-figma")).toBe(false);
  expect(app.count("role:dialog")).toBe(0);

  const texts = app.texts();
  expect(texts).toContain("Has an issue");
  expect(texts).toContain("Off");
  expect(texts).toContain("Definition");
  expect(texts).toContain("$ npx -y @upstash/context7-mcp");
  expect(texts).toContain("DEFAULT_MINIMUM_TOKENS");
  expect(texts).toContain("Saved on the host");
  expect(texts).toContain("Enabled in 2 agents");

  // Copy command copies the clean command without `$ ` or secret env values.
  await app.press("label:Copy command");
  expect(app.clipboard()).toBe("npx -y @upstash/context7-mcp");

  // `fresh` is on and given to an agent, and was never asked: the page asks it once.
  await app.waitUntil(() => count(app, "mcp.check ") === 1);
  expect(calls(app)).toContain('mcp.check {"ids":["s-fresh"]}');

  // Clicking another row switches detail immediately without opening a dialog; keyboard arrows navigate too.
  await app.press("id:mcp-row-s-figma");
  await app.waitFor("text:https://mcp.figma.com/mcp");
  expect(lit(app, "id:mcp-row-s-figma")).toBe(true);
  expect(lit(app, "id:mcp-row-s-context7")).toBe(false);
  expect(app.count("role:dialog")).toBe(0);

  await app.keyboard.press("ArrowDown");
  await app.waitFor("text:spawn notes-mcp ENOENT");
  expect(lit(app, "id:mcp-row-s-notes")).toBe(true);

  await app.keyboard.press("ArrowUp");
  await app.waitFor("text:https://mcp.figma.com/mcp");
  await app.press("label:Copy address");
  expect(app.clipboard()).toBe("https://mcp.figma.com/mcp");
});

test("agent switches, All chip, and server On switch update from detail, and roll back on write failure", async () => {
  const app = await page();
  await app.press("id:mcp-row-s-old");
  await app.waitFor("id:mcp-chip-s-old-bob");
  await app.press("id:mcp-chip-s-old-bob");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["bob"],"id":"s-old"}'),
  );
  await app.waitUntil(() => sw(app, "id:mcp-chip-s-old-bob"));

  await app.press("id:mcp-row-s-context7");
  await app.waitFor("id:mcp-chip-s-context7-all");
  expect(lit(app, "id:mcp-chip-s-context7-all")).toBe(true);
  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":[],"id":"s-context7"}'),
  );
  await app.waitUntil(() => !lit(app, "id:mcp-chip-s-context7-all"));
  await app.waitUntil(() => !sw(app, "id:mcp-chip-s-context7-ada"));

  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["ada","bob"],"id":"s-context7"}'),
  );

  await app.press("id:mcp-enable-s-context7");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"enabled":false,"id":"s-context7"}'),
  );
  await app.waitUntil(() => !sw(app, "id:mcp-enable-s-context7"));

  // Rollback when host write fails.
  const failing = await page({ variant: "fail-write" });
  await failing.waitFor("id:mcp-chip-s-context7-ada");
  expect(sw(failing, "id:mcp-chip-s-context7-ada")).toBe(true);
  await failing.press("id:mcp-chip-s-context7-ada");
  await failing.waitFor("text:the catalog could not be written");
  await failing.waitUntil(() => sw(failing, "id:mcp-chip-s-context7-ada"));
});

test("Rename and Remove in the detail header validate names and move selection to the neighbor on delete", async () => {
  const app = await page();
  await app.waitFor("label:Rename");
  await app.press("label:Rename");
  await app.waitFor("role:dialog");
  await app.clear("label:Name");
  await app.type("label:Name", "figma");
  await app.press("label:Save");
  await app.waitFor("text:A server with this name is already here");
  await app.clear("label:Name");
  await app.type("label:Name", "context7-docs");
  await app.press("label:Save");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"id":"s-context7","name":"context7-docs"}'),
  );
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.texts()).toContain("context7-docs");

  // Removing the selected server moves selection to its neighbor (`figma`).
  await app.press("label:Remove…");
  await app.waitFor("text:Remove context7-docs?");
  await app.press("label:Remove server");
  await app.waitUntil(() => called(app, 'mcp.remove {"id":"s-context7"}'));
  await app.waitFor("text:https://mcp.figma.com/mcp");
  expect(lit(app, "id:mcp-row-s-figma")).toBe(true);
});

test("the detail pane lists the server's tools with switches and batches changes", async () => {
  const app = await page();
  await app.waitFor("text:resolve-library-id");
  expect(calls(app)).toContain('mcp.tools {"id":"s-context7"}');
  expect(app.texts()).toContain("context7 · 1.0.6 · 812 ms");
  expect(app.texts()).toContain("Resolve a library name.");
  expect(app.accessibility("label:Use delete_note")?.checked).toBe("false");
  await app.press("label:Use query-docs");
  await app.press("label:Use resolve-library-id");
  await app.waitUntil(() =>
    called(
      app,
      'mcp.update {"disabledTools":["delete_note","query-docs","resolve-library-id"],"id":"s-context7"}',
    ),
  );
  expect(count(app, "mcp.update")).toBe(1);
});

test("a server that could not be asked shows why in detail and retries on demand", async () => {
  const app = await page();
  await app.press("id:mcp-row-s-notes");
  await app.waitFor("text:spawn notes-mcp ENOENT");
  expect(app.texts()).toContain("Not on the PATH");
  await app.press("label:Try again now");
  await app.waitUntil(() => called(app, 'mcp.reconnect {"id":"s-notes"}'));
});

function row(extra: Partial<McpServerView>): McpServerView {
  return {
    id: "x",
    name: "x",
    enabled: true,
    direct: false,
    transport: "stdio",
    command: "npx",
    args: [],
    hasEnv: false,
    envNames: [],
    url: null,
    headerNames: [],
    agents: ["ada"],
    disabledTools: [],
    auth: "none",
    about: null,
    health: null,
    checking: false,
    running: false,
    retryAt: null,
    signIn: null,
    updatedAt: 1,
    ...extra,
  };
}

const standing = (extra: Partial<McpServerView>): string =>
  statusOf(row(extra)).label;

test("why a server could not be asked is said in its own words, and what went well in one", () => {
  const failed = (why: McpWhy, more: Partial<McpHealth> = {}): string =>
    standing({
      health: { state: "error", why, detail: "", at: 1, ...more } as McpHealth,
    });
  expect(failed("http", { code: 404 })).toBe("HTTP 404");
  expect(failed("http")).toBe("HTTP ?");
  expect(failed("exited", { code: 1 })).toBe("Stopped (code 1)");
  expect(failed("exited")).toBe("Stopped");
  expect(failed("timeout", { waited: 20_000 })).toBe("No answer in 20 s");
  expect(failed("timeout")).toBe("No answer");
  expect(failed("refused")).toBe("Nothing listening");
  expect(failed("unreachable")).toBe("Can't reach it");
  expect(failed("protocol")).toBe("Not an MCP server");
  expect(failed("notfound")).toBe("Not on the PATH");
  expect(failed("stopped")).toBe("Interrupted");
  expect(standing({ health: { state: "auth", detail: "401", at: 1 } })).toBe(
    "Needs sign-in",
  );
  expect(
    standing({
      health: { state: "auth", detail: "401", at: 1 },
      signIn: { state: "waiting" },
    }),
  ).toBe("Signing in…");
  expect(standing({ health: null })).toBe("Check");
  expect(standing({ health: null, enabled: false })).toBe("Off");
  expect(
    standing({
      health: {
        state: "ok",
        tools: 1,
        ms: 812,
        name: "context7",
        version: "1.0.6",
        at: 1,
      },
    }),
  ).toBe("1 tool");
  const well: McpHealth = {
    state: "ok",
    tools: 1,
    ms: 812,
    name: "context7",
    version: "1.0.6",
    at: 1,
  };
  expect(detailOf(row({ health: well }))).toBe("context7 · 1.0.6 · 812 ms");
  expect(
    detailOf(row({ health: { ...well, name: null, version: null } })),
  ).toBe("x · 812 ms");
  expect(detailOf(row({ health: null }))).toBeUndefined();
  expect(
    detailOf(
      row({
        health: { state: "error", why: "exited", detail: "code 1", at: 1 },
      }),
    ),
  ).toBe("code 1");
});

test("a server that asks for a sign-in is signed in from its detail pane: browser first, pasted address otherwise", async () => {
  const app = await page();
  await app.press("id:mcp-row-s-figma");
  await app.waitFor("text:401 Unauthorized");
  await app.press("label:Sign in");
  await app.waitUntil(() => called(app, 'mcp.login {"id":"s-figma"}'));
  await app.waitFor("label:Paste the address instead");
  expect(app.texts()).toContain(
    "The browser comes back here by itself. If nothing happens, paste the address it ended on instead",
  );
  await app.press("label:Paste the address instead");
  await app.type(
    "label:Callback URL",
    "http://127.0.0.1:51515/callback?code=ok",
  );
  await app.press("label:Finish sign-in");
  await app.waitUntil(() =>
    called(
      app,
      'mcp.completeLogin {"id":"s-figma","callback":"http://127.0.0.1:51515/callback?code=ok"}',
    ),
  );
  await app.waitFor("text:Signed in");
  await app.press("label:Sign out");
  await app.press("role:dialog >> label:Sign out");
  await app.waitUntil(() => called(app, 'mcp.logout {"id":"s-figma"}'));
});

const ticked = (app: App, selector: string): boolean =>
  String(app.accessibility(selector)?.checked) === "true";

test("unified single list merges native runtime servers with lightweight active icons + on-demand share popover and protects user-owned configs", async () => {
  const app = await page();
  await app.waitFor("id:mcp-row-native:k-browser");

  // Single unified list: no "In your agents", no "Bring in", no "Bring all in".
  const initialTexts = app.texts();
  expect(initialTexts).not.toContain("In your agents");
  expect(initialTexts).not.toContain("Bring in");
  expect(initialTexts).not.toContain("Bring all in");
  expect(app.shows("id:mcp-row-native:k-linear")).toBe(true);
  expect(app.shows("id:mcp-row-native:k-browser")).toBe(true);
  expect(app.texts()).toContain("7");

  // Compact row shows ONLY active runtime icons at rest, with zero share-popover checkboxes mounted until opened.
  expect(app.accessibility("id:mcp-row-share-native:k-linear")?.name).toBe(
    "Ada, Bob",
  );
  expect(app.accessibility("id:mcp-row-share-native:k-browser")?.name).toBe(
    "Ada",
  );
  expect(app.count("id:mcp-row-share-opt-native:k-browser-ada")).toBe(0);
  expect(app.count("id:mcp-row-share-opt-native:k-browser-bob")).toBe(0);

  // Open the single on-demand share popover for `browser` and verify native protection + direct cross-runtime sharing.
  await app.press("id:mcp-row-share-native:k-browser");
  await app.waitFor("id:mcp-row-share-opt-native:k-browser-ada");
  expect(ticked(app, "id:mcp-row-share-opt-native:k-browser-ada")).toBe(true);
  expect(ticked(app, "id:mcp-row-share-opt-native:k-browser-bob")).toBe(false);

  // Clicking the native owner option explains that Yuki never deletes original configs.
  await app.press("id:mcp-row-share-opt-native:k-browser-ada");
  await app.waitFor(
    "text:Configured natively in Ada; Yuki keeps original files untouched",
  );
  expect(count(app, "mcp.update")).toBe(0);

  // Clicking Bob inside the popover immediately shares `browser` to Bob without any Bring in menu!
  await app.press("id:mcp-row-share-opt-native:k-browser-bob");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["ada","bob"],"id":"native:k-browser"}'),
  );
  // After promotion, clicking Bob again unshares cleanly while Ada remains checked.
  await app.waitFor("id:mcp-row-s-browser");
  await app.waitFor("id:mcp-row-share-opt-s-browser-bob");
  expect(ticked(app, "id:mcp-row-share-opt-s-browser-bob")).toBe(true);
  await app.press("id:mcp-row-share-opt-s-browser-bob");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["ada"],"id":"s-browser"}'),
  );
  await app.waitUntil(() => !ticked(app, "id:mcp-row-share-opt-s-browser-bob"));
  expect(ticked(app, "id:mcp-row-share-opt-s-browser-ada")).toBe(true);
});

test("same-name server with differing runtime config renders one row with diff badge and detail guidance instead of vague issue or duplicate rows", async () => {
  const en = await page({ variant: "diff", locale: "en-US" });
  await en.waitFor("id:mcp-row-native:k-pg");
  expect(en.count("id:mcp-row-native:k-pg")).toBe(1);
  expect(en.texts()).toContain("• Differs in Codex");
  expect(en.texts()).not.toContain("Has an issue");
  expect(en.accessibility("id:mcp-row-share-native:k-pg")?.name).toBe("Ada");
  // Detail pane explains the differing Codex config and locks Codex's switch.
  expect(en.texts()).toContain("Different config in other runtimes");
  expect(en.texts()).toContain("/home/dev/.codex/config.toml");
  expect(en.texts()).toContain(
    "npx -y @modelcontextprotocol/server-postgres postgresql://db/codex-only",
  );
  expect(en.texts()).toContain("PGSSLMODE");
  expect(en.accessibility("id:mcp-chip-native:k-pg-bob")?.disabled).toBe(true);
  expect(sw(en, "id:mcp-chip-native:k-pg-bob")).toBe(false);
  // Opening ServerForm disables the differing runtime so `All` never ticks it into a conflict.
  await en.press("label:Edit postgres-core");
  await en.waitFor("role:dialog");
  expect(en.accessibility("role:dialog >> label:Bob")?.disabled).toBe(true);
  await en.press("label:Close");
  await en.waitUntil(() => en.count("role:dialog") === 0);
  // Opening the share popover and pressing the differing runtime explains it stays untouched.
  await en.press("id:mcp-row-share-native:k-pg");
  await en.waitFor("id:mcp-row-share-opt-native:k-pg-bob");
  await en.press("id:mcp-row-share-opt-native:k-pg-bob");
  await en.waitFor(
    "text:Bob has another server by this name; Yuki keeps its config untouched",
  );
  expect(count(en, "mcp.update")).toBe(0);
  en.dispose();

  // Narrow tablet split (900px, ~270px master pane) keeps diff pill & row inside pane without overflow.
  const tablet = await page({ width: 900, variant: "diff", locale: "zh-CN" });
  await tablet.waitFor("id:mcp-diff-native:k-pg");
  const masterBox = expectPresent(tablet.layout("id:library-master-pane"));
  const diffBox = expectPresent(tablet.layout("id:mcp-diff-native:k-pg"));
  expect(diffBox.x + diffBox.width).toBeLessThanOrEqual(
    masterBox.x + masterBox.width + 1,
  );
  expect(tablet.texts()).toContain("• Codex 中不同");
  expect(tablet.texts()).not.toContain("有问题");
  expect(tablet.texts()).toContain("其他运行时中有不同配置");
  tablet.dispose();
});

test("long MCP lists progressively fold past 15 rows, expand/collapse cleanly even with a late row selected, keep roving focus inside visible rows, and bound mcp.check batches", async () => {
  const app = await page({ variant: "long", locale: "zh-CN" });
  await app.waitFor("id:library-fold-toggle");
  expect(app.shows("id:mcp-row-s-0")).toBe(true);
  expect(app.shows("id:mcp-row-s-14")).toBe(true);
  expect(app.shows("id:mcp-row-s-15")).toBe(false);
  expect(app.texts()).toContain("显示其余 10 个");

  // Pressing ArrowUp on the first visible row wraps to the last visible row (`s-14`) without exploding the fold.
  await app.press("id:mcp-row-s-0");
  await app.keyboard.press("ArrowUp");
  await app.waitUntil(() => lit(app, "id:mcp-row-s-14"));
  expect(app.shows("id:mcp-row-s-15")).toBe(false);

  // Search bypasses the fold immediately.
  await app.type("label:搜索服务器", "server-23");
  await app.waitFor("id:mcp-row-s-22");
  expect(app.shows("id:library-fold-toggle")).toBe(false);

  // Clearing search restores the fold; expanding, selecting `s-24` (beyond row 15), and pressing "收起" still collapses cleanly back to 15!
  await app.clear("label:搜索服务器");
  await app.waitFor("id:library-fold-toggle");
  await app.press("id:library-fold-toggle");
  await app.waitFor("id:mcp-row-s-24");
  await app.press("id:mcp-row-s-24");
  await app.waitUntil(() => lit(app, "id:mcp-row-s-24"));
  expect(app.texts()).toContain("收起");
  await app.press("id:library-fold-toggle");
  await app.waitUntil(() => !app.shows("id:mcp-row-s-24"));
  expect(app.texts()).toContain("显示其余 10 个");
  app.dispose();

  // With 5 unchecked servers, `mcp.check` dispatches bounded batches (<= 2 per call) and drains all 5 servers cleanly.
  const burst = await page({ variant: "burst-check" });
  await burst.waitUntil(() => {
    const allIds = sent(burst, "mcp.check ").flatMap(
      (body) => (body.ids as string[] | undefined) ?? [],
    );
    return new Set(allIds).size === 5;
  });
  const batches = sent(burst, "mcp.check ").map(
    (body) => (body.ids as string[] | undefined) ?? [],
  );
  expect(batches.length).toBeGreaterThanOrEqual(3);
  for (const ids of batches) {
    expect(ids.length).toBeGreaterThanOrEqual(1);
    expect(ids.length).toBeLessThanOrEqual(2);
  }
  burst.dispose();

  // Transient `mcp.check` RPC failure backs off instead of spinning in an infinite tight retry loop.
  const failing = await page({ variant: "fail-check" });
  await failing.waitUntil(() => count(failing, "mcp.check ") >= 3);
  await failing.wait(250);
  // 5 servers / batch size 2 = 3 calls total (2 + 2 + 1); zero tight-loop retries after that.
  expect(count(failing, "mcp.check ")).toBe(3);
  failing.dispose();
});

test("selecting a native server shows its source config file and locks native owner switch in detail pane", async () => {
  const app = await page();
  await app.press("id:mcp-row-native:k-browser");
  await app.waitFor("text:Own config");
  expect(app.texts()).toContain("/home/dev/.claude.json");
  expect(app.texts()).toContain(
    "Original configurations stay untouched; only Yuki-synced entries are removed",
  );
  // Ada is native owner (checked & disabled); Bob is toggleable directly from detail too.
  expect(sw(app, "id:mcp-chip-native:k-browser-ada")).toBe(true);
  expect(app.accessibility("id:mcp-chip-native:k-browser-ada")?.disabled).toBe(
    true,
  );
  expect(sw(app, "id:mcp-chip-native:k-browser-bob")).toBe(false);
  expect(app.accessibility("id:mcp-chip-native:k-browser-bob")?.disabled).toBe(
    false,
  );
});

test("batch mode selects multiple servers across the unified list and shares them to a runtime", async () => {
  const app = await page();
  await app.press("label:Batch");
  await app.waitFor("label:Select all");
  await app.press("id:mcp-row-native:k-browser");
  await app.press("id:mcp-row-s-old");
  await app.waitFor("text:2 selected");

  await app.press("label:Share to");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["ada","bob"],"id":"native:k-browser"}'),
  );
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["bob"],"id":"s-old"}'),
  );
  await app.waitFor("text:Shared 2 items with Bob");

  await app.press("label:Done");
  expect(app.count("label:Select all")).toBe(0);
});

test("filtering by agent updates the unified list and preserves counts cleanly", async () => {
  const app = await page();
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  const menu = app.texts();
  expect(menu.slice(menu.lastIndexOf("All agents"))).toEqual([
    "All agents",
    "7",
    "Ada",
    "5",
    "Bob",
    "3",
  ]);
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(app.shows("id:mcp-row-s-figma")).toBe(false);
  expect(app.shows("id:mcp-row-s-context7")).toBe(true);
  expect(app.shows("id:mcp-row-s-notes")).toBe(true);
  expect(app.shows("id:mcp-row-native:k-linear")).toBe(true);
  expect(app.shows("id:mcp-row-native:k-browser")).toBe(false);

  const many = await page({ variant: "many" });
  await many.press("label:Filter by agent");
  await many.waitFor("role:menu");
  await many.press("role:menu >> label:Ada");
  await many.waitUntil(() => !many.shows("role:menu"));
  await many.waitFor("text:Ada has no server");
  await many.type("label:Search servers", "server-12");
  await many.waitUntil(() => many.texts().includes("No server matches"));
});

test("with no agent there is no filter and no inline chips", async () => {
  const app = await page({ variant: "alone" });
  await app.waitFor("id:mcp-row-native:k-browser");
  expect(app.count("label:Filter by agent")).toBe(0);
  expect(app.count("label:Batch")).toBe(0);
});

test("Discover opens in the detail pane, lays cards in columns without overflow, validates required env, and selects added server", async () => {
  const app = await page();
  await app.press("label:Discover");
  await app.waitFor("id:discover-card-0");
  const first = expectPresent(app.layout("id:discover-card-0"));
  const second = expectPresent(app.layout("id:discover-card-1"));
  expect(second.y).toBe(first.y);
  expect(second.x).toBeGreaterThanOrEqual(first.x + first.width);
  // The search label identifies the editable text inside ELY's leading icon and padding.
  const search = expectPresent(app.layout("id:discover-search"));
  const input = expectPresent(app.layout("label:Search the MCP Registry"));
  expect(input.x).toBeGreaterThanOrEqual(search.x);
  expect(input.x + input.width).toBeLessThanOrEqual(
    search.x + search.width + 1,
  );
  expect(first.x).toBe(search.x);
  expect(second.x + second.width).toBeLessThanOrEqual(
    search.x + search.width + 1,
  );

  expect(app.count("label:Added")).toBe(1);
  await app.press("label:Add");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "github");
  await app.press("label:Save server");
  await app.waitFor(
    "text:This server cannot run without a value for GITHUB_PERSONAL_ACCESS_TOKEN",
  );
  expect(count(app, "mcp.add")).toBe(0);
  await app.type(
    "label:Environment: Value GITHUB_PERSONAL_ACCESS_TOKEN",
    "ghp_x",
  );
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.add") === 1);
  expect(sent(app, "mcp.add ")).toEqual([
    {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      direct: false,
      enabled: true,
      agents: [],
      about: "What github does, in a line.",
    },
  ]);
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:mcp-row-s-github")).toBe(true);
});

test("JSON pasted into the editor adds each server in it, selects the first, and wraps long commands cleanly", async () => {
  const app = await page();
  await app.press("label:Add server");
  await app.waitFor("role:dialog");
  await app.press("label:JSON");
  expect(app.value("label:The servers as JSON")).toBe("");
  await app.type(
    "label:The servers as JSON",
    '{"mcpServers":{"very-long-analytics-bridge-server":{"command":"node","args":["/opt/mcp-servers/very-long-package-name/dist/index.js","--readonly","--connection-timeout=30000"]},"tidy":{"type":"http","url":"https://mcp.tidy.dev/mcp"}}}',
  );
  await app.waitFor("label:Add 2 servers");
  await app.press("label:Add 2 servers");
  await app.waitUntil(() => count(app, "mcp.add ") === 2);
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:mcp-row-s-very-long-analytics-bridge-server")).toBe(true);
  // Long command wraps inside the detail pane without running past the viewport.
  const detail = expectPresent(app.layout("id:library-detail-pane"));
  const copy = expectPresent(app.layout("label:Copy command"));
  expect(copy.x + copy.width).toBeLessThanOrEqual(detail.x + detail.width);

  await app.press("label:Add server");
  await app.waitFor("role:dialog");
  await app.press("label:JSON");
  await app.type("label:The servers as JSON", "uvx mcp-server-fetch");
  await app.waitFor("text:1 found");
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.add ") === 3);
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(lit(app, "id:mcp-row-s-fetch")).toBe(true);
});

test("the editor opens from Definition Edit, preserves tool switches, round-trips JSON keeping saved secrets as null, and protects unsaved text on cancelled remove", async () => {
  const app = await page();
  await app.press("id:mcp-row-s-notes");
  await app.waitFor("label:Edit notes");
  await app.press("label:Edit notes");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "notes");
  await app.type("label:What it is for", "Read and write notes");
  await app.press("label:Remove server");
  await app.waitFor("text:Remove notes?");
  // Cancelled remove keeps the editor open with what was typed.
  await app.press("label:Cancel");
  await app.waitUntil(() => app.count("role:dialog") === 1);
  expect(app.value("label:What it is for")).toBe("Read and write notes");
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.update") === 1);
  expect(sent(app, "mcp.update ")[0]).toEqual({
    id: "s-notes",
    name: "notes",
    transport: "stdio",
    command: "notes-mcp",
    args: ["--port", "7890"],
    direct: false,
    enabled: true,
    agents: ["bob"],
    about: "Read and write notes",
  });
  await app.waitFor("text:Read and write notes");

  // JSON round-trip on context7 preserves saved secret as null.
  await app.press("id:mcp-row-s-context7");
  await app.waitFor("label:Edit context7");
  await app.press("label:Edit context7");
  await app.waitFor("role:dialog");
  await app.press("label:JSON");
  expect(JSON.parse(app.value("label:The servers as JSON") ?? "")).toEqual({
    mcpServers: {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { DEFAULT_MINIMUM_TOKENS: "" },
      },
    },
  });
  await app.clear("label:The servers as JSON");
  await app.type(
    "label:The servers as JSON",
    '{"mcpServers":{"context7":{"command":"uvx","args":["context7"],"env":{"DEFAULT_MINIMUM_TOKENS":"","REGION":"eu"}}}}',
  );
  await app.press("label:Form");
  await app.waitUntil(() => app.value("label:Command") === "uvx");
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.update") === 2);
  expect(sent(app, "mcp.update ")[1]).toMatchObject({
    id: "s-context7",
    command: "uvx",
    env: { DEFAULT_MINIMUM_TOKENS: null, REGION: "eu" },
    agents: ["ada", "bob"],
  });
});

test("empty, search, and load-error states render cleanly", async () => {
  const empty = await page({ variant: "empty", locale: "zh-CN" });
  expect(empty.texts()).toContain("还没有 MCP 服务器");
  expect(empty.count("label:添加服务器")).toBe(1);

  const many = await page({ variant: "many" });
  const named = (app: App) =>
    app.texts().filter((text) => /^server-\d+$/u.test(text)).length;
  expect(named(many)).toBeGreaterThanOrEqual(10);
  await many.type("label:Search servers", "server-12");
  await many.waitUntil(() => many.shows("id:mcp-row-s-11"));
  expect(many.shows("id:mcp-row-s-0")).toBe(false);
  await many.type("label:Search servers", "3");
  await many.waitFor("text:No server matches");

  const missing = await page({ variant: "missing" });
  expect(missing.texts()).toContain("MCP servers didn't load");
});

test("narrow screen navigates from list to detail and back, preserving selection, search, and scroll position", async () => {
  const app = await page({ width: 390, variant: "long" });
  // Starts on the list, not inside detail.
  expect(app.shows("id:library-detail-pane")).toBe(false);
  await app.waitFor("id:library-fold-toggle");
  await app.press("id:library-fold-toggle");
  await app.waitFor("id:mcp-row-s-24");
  await app.scroll("id:mcp-list-scroll", 400);
  const beforeOffset =
    expectPresent(app.layout("id:mcp-row-s-15")).y -
    expectPresent(app.layout("id:mcp-list-scroll")).y;
  expect(beforeOffset).toBeLessThan(500);

  // Tap server-16 (`s-15`) to push detail view.
  await app.press("id:mcp-row-s-15");
  await app.waitFor("id:library-detail-pane");
  expect(app.texts()).toContain("Definition");
  const cmdBox = expectPresent(app.layout("label:Copy command"));
  expect(cmdBox.x + cmdBox.width).toBeLessThanOrEqual(390);

  // Press Back to return to list: selection and scroll offset stay where they were.
  await app.press("label:Back");
  await app.waitUntil(() => !app.shows("id:library-detail-pane"));
  expect(lit(app, "id:mcp-row-s-15")).toBe(true);
  const afterOffset =
    expectPresent(app.layout("id:mcp-row-s-15")).y -
    expectPresent(app.layout("id:mcp-list-scroll")).y;
  expect(Math.abs(afterOffset - beforeOffset)).toBe(0);

  // Search narrows list, opening detail and pressing Escape returns with search intact.
  await app.type("label:Search servers", "server-12");
  await app.waitUntil(() => !app.shows("id:mcp-row-s-15"));
  await app.press("id:mcp-row-s-11");
  await app.waitFor("id:library-detail-pane");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:library-detail-pane"));
  expect(app.value("label:Search servers")).toBe("server-12");
  expect(lit(app, "id:mcp-row-s-11")).toBe(true);

  // Chinese phone layout renders the single unified list cleanly with on-demand share popover and no Bring in copy.
  const zh = await page({ width: 390, locale: "zh-CN" });
  for (const said of ["MCP 服务器", "有问题", "全部 Agent", "批量"]) {
    expect(zh.texts()).toContain(said);
  }
  for (const gone of ["带进来", "全部带进来", "智能体自己就有的"]) {
    expect(zh.texts()).not.toContain(gone);
  }
  // Tapping the row share trigger on a phone opens the popover and toggles sharing without pushing the detail screen!
  await zh.waitFor("id:mcp-row-share-native:k-browser");
  await zh.press("id:mcp-row-share-native:k-browser");
  await zh.waitFor("id:mcp-row-share-opt-native:k-browser-bob");
  await zh.press("id:mcp-row-share-opt-native:k-browser-bob");
  await zh.waitUntil(() =>
    called(zh, 'mcp.update {"agents":["ada","bob"],"id":"native:k-browser"}'),
  );
  expect(zh.shows("id:library-detail-pane")).toBe(false);
  // Tablet layout (900px) renders master-detail side by side and supports direct on-demand share popover.
  const tablet = await page({ width: 900 });
  await tablet.waitFor("id:library-detail-pane");
  expect(tablet.texts()).not.toContain("In your agents");
  expect(tablet.texts()).not.toContain("Bring in");
  const listBox = expectPresent(tablet.layout("id:mcp-list-scroll"));
  const detailBox = expectPresent(tablet.layout("id:library-detail-pane"));
  expect(detailBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width - 2);
  expect(detailBox.x + detailBox.width).toBeLessThanOrEqual(900);
  await tablet.press("id:mcp-row-share-native:k-browser");
  await tablet.waitFor("id:mcp-row-share-opt-native:k-browser-bob");
  await tablet.press("id:mcp-row-share-opt-native:k-browser-bob");
  await tablet.waitUntil(() =>
    called(
      tablet,
      'mcp.update {"agents":["ada","bob"],"id":"native:k-browser"}',
    ),
  );
  tablet.dispose();
});

test("a configuration file the host could not read to the end is said under the unified list, by runtime and path, in every skin; on a phone in Chinese it stays inside the screen", async () => {
  const sentence =
    "These configuration files could not be read to the end, so a server of theirs may be missing:";
  const said: Record<string, string[]> = {};
  for (const skin of testThemes) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      urlScheme: "yuki://fixture/unread",
      storage: themeStorage(skin),
    });
    await app.waitFor("id:mcp-unread");
    const texts = app.texts();
    const at = texts.indexOf(sentence);
    // After the list rows, and before the detail pane.
    expect(at).toBeGreaterThan(texts.indexOf("browser"));
    expect(at).toBeLessThan(texts.indexOf("Definition"));
    said[skin] = texts.slice(at, at + 5);
    app.dispose();
  }
  expect(said[testThemes[0]]).toEqual([
    sentence,
    "Codex",
    "/home/ada/.codex/config.toml",
    "Cursor CLI",
    "/home/ada/.cursor/mcp.json",
  ]);
  for (const skin of testThemes) {
    expect(said[skin]).toEqual(said[testThemes[0]]);
  }
  const phone = await page({ width: 390, locale: "zh-CN", variant: "unread" });
  await phone.waitFor("id:mcp-unread");
  expect(phone.texts()).toContain(
    "这些配置文件没读到头，里面的服务器可能没列全：",
  );
  await phone.waitUntil(() => phone.shows("id:mcp-unread-row-codex"));
  const entry = expectPresent(phone.layout("id:mcp-unread-row-codex"));
  expect(entry.x).toBeGreaterThan(0);
  expect(entry.x + entry.width).toBeLessThanOrEqual(390);
});
