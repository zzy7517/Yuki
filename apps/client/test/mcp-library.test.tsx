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
import type { McpHealth, McpServerView, McpWhy } from "@eta/client-contracts";
import { detailOf, statusOf } from "../src/pages/settings/mcp/health";

// Settings › MCP servers: what the list says of each server and what it does from a row (the
// tools, the ticks, the sign-in); the servers the agents keep of their own; Discover; the
// editor; and the editor's model: what it reads out of pasted JSON and what it sends to the host.

const fixture = "./fixtures/mcp-library.tsx";

type App = Awaited<ReturnType<typeof open>>;
type Variant = "full" | "empty" | "many" | "missing";

async function page(
  options: {
    width?: number;
    variant?: Variant;
    locale?: "en-US" | "zh-CN";
  } = {},
) {
  const width = options.width ?? 1280;
  const app = await open(fixture, {
    // A phone is touched; a computer has a mouse and hover.
    platform: width < 600 ? undefined : "linux",
    width,
    height: width < 600 ? 844 : 900,
    locale: options.locale ?? "en-US",
    urlScheme: `eta://fixture/${options.variant ?? "full"}`,
  });
  await app.waitFor(
    options.locale === "zh-CN" ? "label:添加服务器" : "label:Add server",
  );
  return app;
}

/** The calls made so far, each as the fixture writes it: `<target>.<action> <json>`. */
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const called = (app: App, call: string) => calls(app).includes(call);
const count = (app: App, prefix: string) =>
  calls(app).filter((call) => call.startsWith(prefix)).length;
/** Whether a chip is lit, as assistive technologies have it. */
const lit = (app: App, selector: string): boolean => {
  return app.accessibility(selector)?.selected === true;
};

/** What was sent by the calls that start with `prefix`, read back from the log. */
const sent = (app: App, prefix: string): Record<string, unknown>[] =>
  calls(app)
    .filter((call) => call.startsWith(prefix))
    .map(
      (call) =>
        JSON.parse(call.slice(prefix.length)) as Record<string, unknown>,
    );

test("a command line is cut the way a shell cuts it, and put on one line again", () => {
  const line = '-y @scope/server "two words" "say \\"hi\\"" ""';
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
  // A line of a map, as one is copied out of a file.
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
  // What is not a server is nothing, not an error to show.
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
  // The saved line's field is empty and says so; the last line is an empty one to write in.
  expect(opened.env).toHaveLength(2);
  expect(opened.env[0]).toMatchObject({
    name: "TOKEN",
    value: "",
    saved: true,
  });
  expect(launchOf(opened).env).toEqual({ TOKEN: null });
  // The JSON cannot say the saved value: it names it with an empty one. Read back, that empty
  // one is the saved value again for the server that keeps it, and an empty value of its own
  // for a server that has nothing saved. Typed over in the JSON, what was typed is sent.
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
  const back = draftOfLaunch(readServers(text)[0]!);
  expect(launchOf(back).env).toEqual({ TOKEN: "" });
  expect(launchOf(keeping(back, draft)).env).toEqual({ TOKEN: null });
  const typedJson = text.replace('"TOKEN": ""', '"TOKEN": "typed"');
  expect(
    launchOf(keeping(draftOfLaunch(readServers(typedJson)[0]!), draft)).env,
  ).toEqual({ TOKEN: "typed" });
  expect(
    JSON.parse(
      jsonOf({ ...opened, name: "notes", env: [], args: '--x "a b"' }),
    ),
  ).toEqual({
    mcpServers: { notes: { command: "npx", args: ["--x", "a b"] } },
  });
  // Typed over: what was typed is sent, under the saved name.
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
  // A line that was removed is not sent at all: the host drops it.
  expect(
    launchOf({ ...opened, env: [{ id: 9, name: "", value: "", saved: false }] })
      .env,
  ).toBeUndefined();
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

test("the list says how each server stands, what starts it and who it is given to, and asks the one never asked", async () => {
  const app = await page();
  const texts = app.texts();
  expect(texts.slice(1, 4)).toEqual(["In the library", "5", "Add server"]);
  /** One row's texts, from its name to the next row's. */
  const row = (name: string, next: string) =>
    // Up to the next row, whose tile's letter is a text of its own.
    texts.slice(texts.indexOf(name), texts.indexOf(next) - 1);
  expect(row("context7", "figma")).toEqual([
    "context7",
    "12 tools",
    "Up-to-date documentation of libraries",
    "npx -y @upstash/context7-mcp",
    "All",
    "Ada",
    "Bob",
  ]);
  expect(row("figma", "notes")).toEqual([
    "figma",
    "Needs sign-in",
    "https://mcp.figma.com/mcp",
    "All",
    "Ada",
    "Bob",
  ]);
  expect(row("notes", "old")).toEqual([
    "notes",
    "Not on the PATH",
    "notes-mcp --port 7890",
    "All",
    "Ada",
    "Bob",
  ]);
  expect(row("old", "fresh")).toEqual([
    "old",
    "Off",
    "npx -y @example/old",
    "All",
    "Ada",
    "Bob",
  ]);
  // The values saved on the host are nowhere in the row.
  expect(texts).not.toContain("DEFAULT_MINIMUM_TOKENS");
  // `fresh` is on and given to an agent, and was never asked: the page asks it, and only it.
  await app.waitUntil(() => count(app, "mcp.check ") === 1);
  expect(calls(app)).toContain('mcp.check {"ids":["s-fresh"]}');
  expect(count(app, "mcp.check")).toBe(1);
  await app.waitFor("text:1 tool");
});

test("a chip on a row ticks that agent for that server, there on the row; All takes or gives them all", async () => {
  const app = await page();
  await app.press("id:mcp-chip-s-old-bob");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["bob"],"id":"s-old"}'),
  );
  await app.waitUntil(() => lit(app, "id:mcp-chip-s-old-bob"));
  // It stays ticked once the list has it, not only while the press is kept.
  await app.waitUntil(() => !lit(app, "id:mcp-chip-s-old-all"));
  // Both ticked, so All is lit; pressed, it unticks both.
  await app.waitUntil(() => lit(app, "id:mcp-chip-s-context7-all"));
  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":[],"id":"s-context7"}'),
  );
  await app.waitUntil(() => !lit(app, "id:mcp-chip-s-context7-all"));
  await app.waitUntil(() => !lit(app, "id:mcp-chip-s-context7-ada"));
  await app.press("id:mcp-chip-s-context7-all");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"agents":["ada","bob"],"id":"s-context7"}'),
  );
  // The row's switch turns the server off, and it says so.
  await app.press("label:On >> nth=0");
  await app.waitUntil(() =>
    called(app, 'mcp.update {"enabled":false,"id":"s-context7"}'),
  );
  await app.waitUntil(() => app.count("text:Off") === 2);
});

test("a status opens the server's tools, each with a switch; what is switched is sent together", async () => {
  const app = await page();
  await app.press("label:12 tools");
  await app.waitFor("text:resolve-library-id");
  expect(calls(app)).toContain('mcp.tools {"id":"s-context7"}');
  expect(app.texts()).toContain("context7 · 1.0.6 · 812 ms");
  expect(app.texts()).toContain("Resolve a library name.");
  // One is off already, as its switch says.
  expect(app.accessibility("label:Use delete_note")?.checked).toBe("false");
  await app.press("label:Use query-docs");
  await app.press("label:Use resolve-library-id");
  await app.waitUntil(() =>
    called(
      app,
      'mcp.update {"disabledTools":["delete_note","query-docs","resolve-library-id"],"id":"s-context7"}',
    ),
  );
  // One call for the two switches, pressed one after the other.
  expect(count(app, "mcp.update")).toBe(1);
  // The status closes the list again.
  await app.press("label:12 tools");
  expect(app.count("text:resolve-library-id")).toBe(0);
});

test("a server that could not be asked says why on its row and the system's words under it, and tries again at once", async () => {
  const app = await page();
  await app.press("label:Not on the PATH");
  expect(app.texts()).toContain("spawn notes-mcp ENOENT");
  await app.press("label:Try again now");
  await app.waitUntil(() => called(app, 'mcp.reconnect {"id":"s-notes"}'));
});

/** A row of the catalog, with what each case is about. */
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

/** What a row's status says. */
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
  // A sign-in under way is a state of its own, above what was last found.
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
  // What the status leaves out, for the list it opens: the system's words, or how long it took.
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

test("a server that asks for a sign-in is signed in from its row: the browser first, a pasted address otherwise", async () => {
  const app = await page();
  await app.press("label:Needs sign-in");
  expect(app.texts()).toContain("401 Unauthorized");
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
  // Signed in: signed out again from the same place, once confirmed.
  await app.press("label:Sign out");
  await app.press("role:dialog >> label:Sign out");
  await app.waitUntil(() => called(app, 'mcp.logout {"id":"s-figma"}'));
});

test("what the agents have of their own is listed under the library, and brought in one at a time or all at once", async () => {
  const app = await page();
  const texts = app.texts();
  expect(
    texts.slice(texts.indexOf("In your agents"), texts.indexOf("Discover")),
  ).toEqual([
    "In your agents",
    "2",
    "Bring all in",
    "Found in the agents' own configuration. Bring one in and a copy is kept here; their files are not touched, and the agents that already have it are left unticked",
    "L",
    "linear",
    "In Claude Code, Codex",
    "npx -y mcp-remote https://mcp.linear.app/mcp",
    "Bring in",
    "B",
    "browser",
    "In Claude Code",
    "npx -y @agent-infra/mcp-server-browser",
    "Bring in",
  ]);
  await app.press("label:Bring in >> nth=1");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-browser"}'));
  // In the library now, and out from under it.
  await app.waitUntil(() => app.count("label:Bring in") === 1);
  await app.press("label:Bring all in");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-linear"}'));
  await app.waitUntil(() => app.count("label:Bring all in") === 0);
  await app.waitFor("text:7");
});

test("Discover adds a server of the Registry with what it needs filled in, and not without a value it requires", async () => {
  const app = await page();
  // One the library already has says so where Add would be.
  expect(app.count("label:Added")).toBe(1);
  await app.press("label:Add");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "github");
  expect(app.texts()).toContain("What github does, in a line.");
  // The token has no value: said under it, and the server is not added.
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
  await app.waitUntil(() => app.count("label:Added") === 2);
});

test("JSON pasted into the editor adds each server in it; a command line on its own is named as it starts", async () => {
  const app = await page();
  await app.press("label:Add server");
  await app.waitFor("role:dialog");
  // Nothing was written of the new server: the JSON starts blank, for what is pasted into it.
  await app.press("label:JSON");
  expect(app.value("label:The servers as JSON")).toBe("");
  await app.type(
    "label:The servers as JSON",
    '{"mcpServers":{"linear":{"command":"npx","args":["-y","mcp-remote"]},"tidy":{"type":"http","url":"https://mcp.tidy.dev/mcp"}}}',
  );
  await app.waitFor("label:Add 2 servers");
  await app.press("label:Add 2 servers");
  await app.waitUntil(() => count(app, "mcp.add ") === 2);
  expect(sent(app, "mcp.add ").map((one) => one.name)).toEqual([
    "linear",
    "tidy",
  ]);
  expect(sent(app, "mcp.add ")[1]).toMatchObject({
    transport: "http",
    command: null,
    url: "https://mcp.tidy.dev/mcp",
  });
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.count("label:Edit tidy")).toBe(1);

  // A command line by itself is one server, named after what it runs.
  await app.press("label:Add server");
  await app.waitFor("role:dialog");
  await app.press("label:JSON");
  await app.type("label:The servers as JSON", "uvx mcp-server-fetch");
  await app.waitFor("text:1 found");
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.add ") === 3);
  expect(sent(app, "mcp.add ")[2]).toMatchObject({
    name: "fetch",
    command: "uvx",
    args: ["mcp-server-fetch"],
  });
  // Back on the form, the JSON is the server that was read out of it.
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await app.press("label:Edit fetch");
  await app.waitFor("role:dialog");
  await app.press("label:JSON");
  expect(app.value("label:The servers as JSON")).toBe(
    JSON.stringify(
      { mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } },
      null,
      2,
    ),
  );
});

test("the editor opens a server on what it is, and what it saves leaves the tools' switches alone", async () => {
  const app = await page();
  await app.press("label:Edit notes");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "notes");
  expect(app.value("label:Command")).toBe("notes-mcp");
  expect(app.value("label:Arguments")).toBe("--port 7890");
  // The form is longer than the dialog: what it offers to press stays under it, on the screen.
  const save = app.layout("label:Save server")!;
  expect(save.y + save.height).toBeLessThanOrEqual(900);
  const remove = app.layout("label:Remove server")!;
  expect(remove.y).toBeGreaterThanOrEqual(save.y);
  // Bob is ticked, Ada is not.
  const chip = (name: string) =>
    app.accessibility(`role:dialog >> label:${name}`)?.selected === true;
  await app.waitUntil(() => chip("Bob"));
  expect(chip("Ada")).toBe(false);
  await app.type("label:What it is for", "Read and write notes");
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
});

test("the JSON and the form say the same of a server: a value the host keeps is named and kept, and what the JSON cannot hold stays", async () => {
  const app = await page();
  await app.press("label:Edit context7");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "context7");
  await app.press("label:JSON");
  // The value the host keeps is not in the JSON; its name is, left empty.
  expect(JSON.parse(app.value("label:The servers as JSON") ?? "")).toEqual({
    mcpServers: {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { DEFAULT_MINIMUM_TOKENS: "" },
      },
    },
  });
  // Another value is written in, and the form is looked at again.
  await app.clear("label:The servers as JSON");
  await app.type(
    "label:The servers as JSON",
    '{"mcpServers":{"context7":{"command":"uvx","args":["context7"],"env":{"DEFAULT_MINIMUM_TOKENS":"","REGION":"eu"}}}}',
  );
  await app.press("label:Form");
  await app.waitUntil(() => app.value("label:Command") === "uvx");
  expect(app.value("label:Environment: Value DEFAULT_MINIMUM_TOKENS")).toBe("");
  expect(app.value("label:Environment: Value REGION")).toBe("eu");
  // Who it is given to, whether it is on and what it is for were not in the JSON: as they were.
  const chip = (name: string) =>
    app.accessibility(`role:dialog >> label:${name}`)?.selected === true;
  await app.waitUntil(() => chip("Ada") && chip("Bob"));
  expect(app.value("label:What it is for")).toBe(
    "Up-to-date documentation of libraries",
  );
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.update") === 1);
  // The kept value is sent as null: never as what was saved, and not written over with nothing.
  expect(sent(app, "mcp.update ")[0]).toEqual({
    id: "s-context7",
    name: "context7",
    transport: "stdio",
    command: "uvx",
    args: ["context7"],
    env: { DEFAULT_MINIMUM_TOKENS: null, REGION: "eu" },
    direct: false,
    enabled: true,
    agents: ["ada", "bob"],
    about: "Up-to-date documentation of libraries",
  });
  app.dispose();
});

test("saved straight from the JSON, a server changes only in how the JSON says it is started", async () => {
  const app = await page();
  await app.press("label:Edit context7");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "context7");
  await app.press("label:JSON");
  await app.clear("label:The servers as JSON");
  await app.type(
    "label:The servers as JSON",
    '{"mcpServers":{"context7":{"command":"uvx","args":["context7"]}}}',
  );
  await app.press("label:Save server");
  await app.waitUntil(() => count(app, "mcp.update") === 1);
  // The value the JSON leaves out is gone. Not sent at all: who it is given to, whether it
  // is on, what it is for, and which tools are off.
  expect(sent(app, "mcp.update ")[0]).toEqual({
    id: "s-context7",
    name: "context7",
    transport: "stdio",
    command: "uvx",
    args: ["context7"],
    env: {},
    direct: false,
  });
  app.dispose();
});

test("on a phone the editor's form scrolls, and what it offers to press stays on the screen", async () => {
  const app = await page({ width: 390 });
  await app.press("label:Edit context7");
  await app.waitFor("role:dialog");
  await app.waitUntil(() => app.value("label:Name") === "context7");
  for (const label of ["label:Remove server", "label:Save server"]) {
    const box = app.layout(label)!;
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect(box.x).toBeGreaterThanOrEqual(0);
  }
  app.dispose();
});

test("Discover's cards stay inside the pane: two to a row where two fit, none past the edge", async () => {
  // On a computer: next to each other, the second ending where the search does.
  const wide = await page();
  const first = wide.layout("id:discover-card-0")!;
  const second = wide.layout("id:discover-card-1")!;
  expect(second.y).toBe(first.y);
  expect(second.x).toBeGreaterThanOrEqual(first.x + first.width);
  const search = wide.layout("label:Search the MCP Registry")!;
  expect(second.x + second.width).toBeLessThanOrEqual(
    search.x + search.width + 1,
  );
  expect(first.x).toBe(search.x);
  wide.dispose();
  // On a phone: one to a row, and inside the screen.
  const phone = await page({ width: 390 });
  const one = phone.layout("id:discover-card-0")!;
  const two = phone.layout("id:discover-card-1")!;
  expect(two.y).toBeGreaterThanOrEqual(one.y + one.height);
  expect(one.x + one.width).toBeLessThanOrEqual(390 - 16);
  expect(one.x).toBe(16);
  phone.dispose();
});

for (const width of [1280, 390]) {
  test(`removing a server is asked in the editor; said no to, the editor stays with what was typed in it (${width}px)`, async () => {
    const app = await page({ width });
    await app.press("label:Edit context7");
    await app.waitFor("role:dialog");
    await app.waitUntil(() => app.value("label:Name") === "context7");
    await app.clear("label:What it is for");
    await app.type("label:What it is for", "Read the docs");
    await app.press("label:Remove server");
    await app.waitFor("text:Remove context7?");
    expect(count(app, "mcp.remove")).toBe(0);
    // Said no to: back in the editor, with what was typed still in it.
    await app.press("label:Cancel");
    await app.waitUntil(() => app.count("role:dialog") === 1);
    expect(app.value("label:What it is for")).toBe("Read the docs");
    // Asked again and said yes to: the server is removed, and the editor closes with it.
    await app.press("label:Remove server");
    await app.waitFor("text:Remove context7?");
    // The question's button: the editor's own is under the question, and comes first.
    await app.press("role:dialog >> label:Remove server >> nth=1");
    await app.waitUntil(() => called(app, 'mcp.remove {"id":"s-context7"}'));
    await app.waitUntil(() => app.count("role:dialog") === 0);
    await app.waitUntil(() => app.count("label:Edit context7") === 0);
    app.dispose();
  });
}

test("with no server yet the pane says so; the list is searched past eight; a list that did not load says that", async () => {
  const empty = await page({ variant: "empty", locale: "zh-CN" });
  expect(empty.texts()).toContain("还没有 MCP 服务器");
  expect(empty.count("label:添加服务器")).toBe(1);
  expect(empty.shows("text:资源库里的")).toBe(true);

  const many = await page({ variant: "many" });
  const named = (app: App) =>
    app.texts().filter((text) => /^server-\d+$/.test(text)).length;
  expect(named(many)).toBe(12);
  await many.type("label:Search servers", "server-12");
  await many.waitUntil(() => named(many) === 1);
  expect(many.shows("text:server-1")).toBe(false);
  await many.type("label:Search servers", "3");
  await many.waitFor("text:No server matches");

  const missing = await page({ variant: "missing" });
  expect(missing.texts()).toContain("MCP servers didn't load");
});

test("on a phone and in Chinese the same is said, and nothing runs past the screen's edge", async () => {
  const app = await page({ width: 390, locale: "zh-CN" });
  const texts = app.texts();
  for (const said of [
    "资源库里的",
    "12 个工具",
    "需要登录",
    "找不到命令",
    "关着",
    "全部",
    "智能体自己就有的",
    "全部带进来",
    "发现",
  ])
    expect(texts).toContain(said);
  await app.waitFor("text:1 个工具");
  // A row's switch is the last thing on its row, inside the screen.
  const edge = app.layout("label:开着 >> nth=0")!;
  expect(edge.x + edge.width).toBeLessThanOrEqual(390);
  expect(edge.x).toBeGreaterThan(0);
  const pill = app.layout("label:12 个工具")!;
  expect(pill.x + pill.width).toBeLessThanOrEqual(edge.x);
});
