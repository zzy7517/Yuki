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
import { control } from "../src/components/tokens";
import { testThemes, themeStorage } from "./theme-storage";

// Settings › MCP servers: what the list says of each server and what it does from a row (the
// tools, the ticks, the sign-in); the servers the agents keep of their own; Discover; the
// editor; and the editor's model: what it reads out of pasted JSON and what it sends to the host.

const fixture = "./fixtures/mcp-library.tsx";

type App = Awaited<ReturnType<typeof open>>;
type Variant =
  | "full"
  | "empty"
  | "many"
  | "missing"
  | "alone"
  | "stubborn"
  | "unread";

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
  expect(texts.slice(1, 5)).toEqual([
    "In the library",
    "5",
    "All agents",
    "Add server",
  ]);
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

/** Whether a face on a found row is lit (its agent already has it), as it is drawn. */
const faceLit = (app: App, id: string): boolean =>
  app.viewStyle(`id:${id}`)?.opacity === 1;
/** Whether a menu row is ticked, as assistive technologies have it. */
const ticked = (app: App, selector: string): boolean =>
  String(app.accessibility(selector)?.checked) === "true";
/** What a menu says, from its first row. */
const menuSays = (app: App): string[] => {
  const texts = app.texts();
  return texts.slice(texts.indexOf("Who gets it"));
};
/** What "In your agents" says, up to Discover. */
const foundSays = (app: App): string[] => {
  const texts = app.texts();
  return texts.slice(
    texts.indexOf("In your agents"),
    texts.indexOf("Discover"),
  );
};

test("what the agents have of their own is listed under the library, each saying who already has it, and brought in one at a time or all at once", async () => {
  const app = await page();
  const texts = app.texts();
  expect(
    texts.slice(texts.indexOf("In your agents"), texts.indexOf("Discover")),
  ).toEqual([
    "In your agents",
    "2",
    "Select",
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
  // Who already has it is on each row, as the agents' faces: lit for those that have it and
  // faded for the rest. Both runtimes have `linear`; only Claude Code has `browser`.
  expect(app.accessibility("role:text >> nth=0")?.label).toBe(
    "Already has it: Ada, Bob",
  );
  expect(app.accessibility("role:text >> nth=1")?.label).toBe(
    "Already has it: Ada",
  );
  expect(faceLit(app, "mcp-has-k-linear-ada")).toBe(true);
  expect(faceLit(app, "mcp-has-k-linear-bob")).toBe(true);
  expect(faceLit(app, "mcp-has-k-browser-ada")).toBe(true);
  expect(faceLit(app, "mcp-has-k-browser-bob")).toBe(false);
  // Brought in as its menu opens: for Bob, the one that did not already have it.
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bring in");
  await app.waitUntil(() =>
    called(app, 'mcp.import {"key":"k-browser","agents":["bob"]}'),
  );
  // Said what it was brought in for.
  await app.waitFor("text:browser is in the library now, for Bob");
  // In the library now, and out from under it.
  await app.waitUntil(() => app.count("label:Bring in") === 1);
  await app.press("label:Bring all in");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-linear"}'));
  // Several as the host would have them: said as one.
  await app.waitFor("text:1 brought in");
  await app.waitUntil(() => app.count("label:Bring all in") === 0);
  await app.waitFor("text:7");
});

test("Bring in asks first who gets it: those that already have it stand ticked and take no press, the rest start as the host would have them; the last row brings it in, and a press anywhere else brings nothing in", async () => {
  const app = await page();
  // `browser` is in Claude Code's file alone: Ada has it, Bob is the one to give it to.
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  expect(menuSays(app)).toEqual([
    "Who gets it",
    "Ada",
    "Already in Claude Code's own configuration",
    "Bob",
    "Bring in",
  ]);
  expect(app.accessibility("role:menu >> label:Ada")).toMatchObject({
    role: "menuitem",
    checked: "true",
    disabled: true,
    description: "Already in Claude Code's own configuration",
  });
  expect(app.accessibility("role:menu >> label:Bob")).toMatchObject({
    role: "menuitem",
    checked: "true",
    disabled: false,
  });
  // It takes no press: the engine itself will not press a row that is disabled.
  expect(app.enabled("role:menu >> label:Ada")).toBe(false);
  // A press ticks or unticks, and the menu stays to change the choice.
  await app.press("role:menu >> label:Bob");
  expect(ticked(app, "role:menu >> label:Bob")).toBe(false);
  expect(app.shows("role:menu")).toBe(true);
  // Closed without its last row (Escape; a press on the backdrop does the same): nothing is
  // brought in, and what was changed there is not kept.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(count(app, "mcp.import")).toBe(0);
  // Opened again, it starts from the host's choice again.
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("role:menu");
  expect(ticked(app, "role:menu >> label:Bob")).toBe(true);
  // Nobody ticked is not the host's own choice: brought in for nobody, and said so.
  await app.press("role:menu >> label:Bob");
  await app.press("role:menu >> label:Bring in");
  await app.waitUntil(() =>
    called(app, 'mcp.import {"key":"k-browser","agents":[]}'),
  );
  await app.waitFor("text:browser is in the library now");
  expect(app.texts()).not.toContain("browser is in the library now, for");
  // `linear` both already have, each through its own runtime: nobody is left to give it to.
  await app.waitUntil(() => app.count("label:Bring in") === 1);
  await app.press("label:Bring in");
  await app.waitFor("role:menu");
  expect(menuSays(app)).toEqual([
    "Who gets it",
    "Ada",
    "Already in Claude Code's own configuration",
    "Bob",
    "Already in Codex's own configuration",
    "Bring in",
  ]);
  expect(app.layout("role:menu")!.width).toBeLessThanOrEqual(1280);
});

test("Select picks several to bring in together, each as the host would have it; what could not be is said each, and with nothing left to pick in, picking is over", async () => {
  const app = await page({ variant: "stubborn" });
  await app.waitFor("label:Bring in");
  await app.press("label:Select");
  // The bar over the rows counts them; with none picked there is nothing to bring in.
  expect(foundSays(app)).toEqual([
    "In your agents",
    "2",
    "Done",
    "Found in the agents' own configuration. Bring one in and a copy is kept here; their files are not touched, and the agents that already have it are left unticked",
    "Select all",
    "0 picked",
    "Bring in",
    "linear",
    "In Claude Code, Codex",
    "npx -y mcp-remote https://mcp.linear.app/mcp",
    "browser",
    "In Claude Code",
    "npx -y @agent-infra/mcp-server-browser",
  ]);
  expect(app.enabled("label:Bring in")).toBe(false);
  // A row's box picks it.
  await app.press("label:browser");
  expect(ticked(app, "label:browser")).toBe(true);
  await app.press("label:linear");
  await app.waitUntil(() => app.texts().includes("2 picked"));
  expect(app.enabled("label:Bring in")).toBe(true);
  // Every row picked, "Select all" takes them all off; then puts them back.
  expect(ticked(app, "label:Select all")).toBe(true);
  await app.press("label:Select all");
  await app.waitUntil(() => app.texts().includes("0 picked"));
  expect(ticked(app, "label:linear")).toBe(false);
  expect(ticked(app, "label:browser")).toBe(false);
  await app.press("label:Select all");
  await app.waitUntil(() => app.texts().includes("2 picked"));
  await app.press("label:Bring in");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-linear"}'));
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-browser"}'));
  // One came, and is said as one; the other could not, and is said in the host's own words.
  await app.waitFor("text:1 brought in");
  await app.waitFor("text:the browser's server could not be read");
  // Still picking, with the one that is left and none picked.
  await app.waitUntil(() => app.texts().includes("0 picked"));
  expect(foundSays(app).slice(0, 7)).toEqual([
    "In your agents",
    "1",
    "Done",
    "Found in the agents' own configuration. Bring one in and a copy is kept here; their files are not touched, and the agents that already have it are left unticked",
    "Select all",
    "0 picked",
    "Bring in",
  ]);
  // Done leaves picking, with nothing picked.
  await app.press("label:Done");
  expect(app.count("label:Select all")).toBe(0);
  expect(foundSays(app).slice(0, 4)).toEqual([
    "In your agents",
    "1",
    "Select",
    "Bring all in",
  ]);

  // With nothing left, picking ends by itself.
  const all = await page();
  await all.press("label:Select");
  await all.press("label:Select all");
  await all.press("label:Bring in");
  await all.waitUntil(() => count(all, "mcp.import") === 2);
  await all.waitFor("text:2 brought in");
  await all.waitUntil(() => all.count("label:Done") === 0);
  expect(all.count("label:Select")).toBe(0);
  expect(all.texts()).toContain("7");
});

test("Select all tracks only Bob's visible rows and preserves hidden selections", async () => {
  const app = await page();
  await app.waitFor("label:Bring in");
  await app.press("label:Select");
  await app.press("label:browser");
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(app.shows("label:browser")).toBe(false);
  expect(ticked(app, "label:Select all")).toBe(false);
  await app.press("label:Select all");
  await app.waitFor("text:2 picked");
  expect(ticked(app, "label:linear")).toBe(true);
  await app.press("label:Select all");
  await app.waitFor("text:1 picked");
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:All agents");
  await app.waitUntil(() => !app.shows("role:menu"));
  expect(ticked(app, "label:browser")).toBe(true);
  expect(ticked(app, "label:linear")).toBe(false);
});

test("the page can show one agent's rows: the servers ticked for it and the ones it already has, each choice saying how many", async () => {
  const app = await page();
  await app.waitFor("label:Bring in");
  // Seven rows: five of the library and two the agents already have.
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
  expect(ticked(app, "role:menu >> label:All agents")).toBe(true);
  // Bob: `context7` and `notes`, which he is ticked for, and `linear`, which Codex already has.
  await app.press("role:menu >> label:Bob");
  await app.waitUntil(() => !app.shows("role:menu"));
  const bob = app.texts();
  expect(bob.slice(1, 4)).toEqual(["In the library", "2", "Bob"]);
  expect(
    bob
      .slice(0, bob.indexOf("Discover"))
      .filter((text) =>
        [
          "context7",
          "figma",
          "notes",
          "old",
          "fresh",
          "linear",
          "browser",
        ].includes(text),
      ),
  ).toEqual(["context7", "notes", "linear"]);
  expect(foundSays(app).slice(0, 5)).toEqual([
    "In your agents",
    "1",
    "Select",
    "Bring all in",
    "Found in the agents' own configuration. Bring one in and a copy is kept here; their files are not touched, and the agents that already have it are left unticked",
  ]);
  // What is brought all in is what is shown: the one row of Bob's.
  await app.press("label:Bring all in");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-linear"}'));
  await app.waitUntil(() => count(app, "mcp.import") === 1);
  // Codex already has it: brought in, it is ticked for nobody, so it is not one of Bob's rows.
  expect(app.texts().slice(1, 4)).toEqual(["In the library", "2", "Bob"]);
  // Ada: `context7`, `figma` and `fresh`, and `browser`.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:Ada");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitUntil(() => app.texts()[3] === "Ada");
  const ada = app.texts();
  // `context7`, `figma` and `fresh`.
  expect(ada.slice(1, 4)).toEqual(["In the library", "3", "Ada"]);
  // All the agents' again.
  await app.press("label:Filter by agent");
  await app.waitFor("role:menu");
  await app.press("role:menu >> label:All agents");
  await app.waitUntil(() => !app.shows("role:menu"));
  await app.waitUntil(() => app.texts()[3] === "All agents");
  expect(app.texts().slice(1, 4)).toEqual([
    "In the library",
    "6",
    "All agents",
  ]);

  // An agent with no row of its own says so, where the list would be; the search still narrows.
  const many = await page({ variant: "many" });
  await many.press("label:Filter by agent");
  await many.waitFor("role:menu");
  await many.press("role:menu >> label:Ada");
  await many.waitUntil(() => !many.shows("role:menu"));
  await many.waitFor("text:Ada has no server");
  expect(many.count("text:server-1")).toBe(0);
  expect(foundSays(many)[0]).toBe("In your agents");
  await many.type("label:Search servers", "server-12");
  await many.waitUntil(() => many.texts().includes("No server matches"));
});

test("with no agent there is nobody to choose from: no filter, no faces, and Bring in brings it in as the host would", async () => {
  const app = await page({ variant: "alone" });
  await app.waitFor("label:Bring in");
  expect(app.count("label:Filter by agent")).toBe(0);
  expect(app.count("role:text")).toBe(0);
  expect(app.texts().slice(1, 3)).toEqual(["In the library", "5"]);
  await app.press("label:Bring in >> nth=1");
  await app.waitUntil(() => called(app, 'mcp.import {"key":"k-browser"}'));
  expect(app.shows("role:menu")).toBe(false);
  expect(app.texts()).toContain("browser is in the library now");
});

test("on a phone the picker is a sheet from the bottom, titled, and every row is a finger's; picking has its bar there too", async () => {
  const app = await page({ width: 390 });
  await app.waitFor("label:Bring in");
  await app.press("label:Bring in >> nth=1");
  await app.waitFor("id:menu-grabber");
  // The sheet is drawn over the page, in the middle of what the page says.
  expect(menuSays(app).slice(0, 5)).toEqual([
    "Who gets it",
    "Ada",
    "Already in Claude Code's own configuration",
    "Bob",
    "Bring in",
  ]);
  const menu = app.layout("role:menu")!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
  for (const name of ["Ada", "Bob", "Bring in"]) {
    const row = app.layout(`role:menu >> label:${name}`)!;
    expect(row.height).toBeGreaterThanOrEqual(control.touch);
    expect(row.x + row.width).toBeLessThanOrEqual(390);
  }
  // Closed by its own Close, nothing is brought in.
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:menu-grabber"));
  expect(count(app, "mcp.import")).toBe(0);
  // Picking: the bar is inside the screen, and its button is where a thumb reaches.
  await app.press("label:Select");
  const done = app.layout("label:Done")!;
  const all = app.layout("label:Select all")!;
  expect(done.x + done.width).toBeLessThanOrEqual(390);
  expect(all.x).toBeGreaterThanOrEqual(0);
  expect(all.height).toBeGreaterThanOrEqual(control.md);
  await app.press("label:Select all");
  await app.press("label:Bring in");
  await app.waitUntil(() => count(app, "mcp.import") === 2);
  await app.waitUntil(() => app.count("label:Done") === 0);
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
    "选择",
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
  // The picker is in Chinese too: a sheet titled "给谁用", and what was brought in is said.
  await app.press("label:带进来 >> nth=1");
  await app.waitFor("id:menu-grabber");
  const sheet = app.texts();
  expect(
    sheet.slice(sheet.indexOf("给谁用"), sheet.indexOf("给谁用") + 5),
  ).toEqual(["给谁用", "Ada", "Claude Code 自己的配置里就有", "Bob", "带进来"]);
  // The filter names itself in Chinese, and its first choice too.
  expect(texts).toContain("全部 Agent");
  await app.press("role:menu >> label:Bob");
  await app.press("role:menu >> label:带进来");
  await app.waitUntil(() =>
    called(app, 'mcp.import {"key":"k-browser","agents":[]}'),
  );
  await app.waitFor("text:browser 已带进来");
});

test("a configuration file the host could not read to the end is said under what was found, by runtime and path, in every skin; on a phone in Chinese it stays inside the screen", async () => {
  const sentence =
    "These configuration files could not be read to the end, so a server of theirs may be missing:";
  const said: Record<string, string[]> = {};
  for (const skin of testThemes) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      urlScheme: "eta://fixture/unread",
      storage: themeStorage(skin),
    });
    await app.waitFor("id:mcp-unread");
    const texts = app.texts();
    const at = texts.indexOf(sentence);
    // After what was found of the other files, and before what comes next.
    expect(at).toBeGreaterThan(texts.indexOf("In your agents"));
    expect(at).toBeLessThan(texts.indexOf("Discover"));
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
  for (const skin of testThemes)
    expect(said[skin]).toEqual(said[testThemes[0]]);
  const phone = await page({ width: 390, locale: "zh-CN", variant: "unread" });
  await phone.waitFor("id:mcp-unread");
  expect(phone.texts()).toContain(
    "这些配置文件没读到头，里面的服务器可能没列全：",
  );
  // Down to it: the path's row ends inside the screen (the path is cut to two lines, not run out).
  await phone.drag("label:12 个工具", { y: -900 });
  await phone.waitUntil(() => phone.shows("id:mcp-unread-row-codex"));
  const row = phone.layout("id:mcp-unread-row-codex")!;
  expect(row.x).toBeGreaterThan(0);
  expect(row.x + row.width).toBeLessThanOrEqual(390);
});
