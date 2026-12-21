import type {
  AgentView,
  ConversationSummary,
  McpFoundView,
  McpHealth,
  McpMarketView,
  McpServerView,
  McpToolView,
  ProjectView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Workspace } from "../../src/app/workspace";
import { storedPalette } from "../../src/app/appearance-preferences";
import { palette, Fonts, Palette, Screen } from "../../src/components";
import type { Layout } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { McpSettings } from "../../src/pages/settings/mcp/server-list";
import { createHost, Host } from "../../src/services/host";

// Settings › MCP servers over a host that has the catalog as a library: five servers of the
// list (`context7` answering with twelve tools; `figma`, an address that asks for a sign-in;
// `notes`, whose command is not on the PATH; `old`, switched off; `fresh`, never asked, so the
// page asks it), two servers the agents' own files have, and what the Registry lists. Every
// call is logged as `<target>.<action> <json>`, and what the host keeps follows each call as a
// host's would. Storage `yuki.appearance.palette` picks the skin. The URL names a variant:
// `empty` (no server yet), `many` (twelve servers, so the list can be searched), `missing`
// (the host names the catalog's calls but answers nothing for it), `alone` (no agent, so
// there is nobody to choose from when bringing one in), `stubborn` (the browser's server
// cannot be brought in), `unread` (two of the agents' own files are there and could not be
// read to the end), `workspace` (the whole workspace over the same host, to reach Settings the
// way the user does).

const now = Date.now();

const agent = (id: string, name: string, runtime: string): AgentView =>
  ({
    id,
    name,
    runtime,
    machineId: null,
    systemRole: null,
    instructions: "",
    persona: "",
    model: null,
    thinkingLevel: null,
    plugins: [],
    skippedPlugins: [],
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/dev/.yuki/agents/${id}`,
    homeProjectId: `p-${id}`,
    status: "idle",
    createdAt: now,
    updatedAt: now,
  }) as unknown as AgentView;

const agents: AgentView[] = [
  agent("ada", "Ada", "claude"),
  agent("bob", "Bob", "codex"),
];

const project: ProjectView = {
  id: "p-notes",
  machineId: "m1",
  path: "/home/dev/notes",
  display: "~/notes",
  name: "Notes",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: now,
  updatedAt: now,
};

/** One chat, so the workspace's chat page has a list. */
const group: ConversationSummary = {
  id: "group",
  projectId: "p-notes",
  kind: "group",
  name: "Release week",
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const well = (tools: number, name: string): McpHealth => ({
  state: "ok",
  tools,
  ms: 812,
  name,
  version: "1.0.6",
  at: now,
});

function server(
  id: string,
  name: string,
  extra: Partial<McpServerView> = {},
): McpServerView {
  return {
    id,
    name,
    enabled: true,
    direct: false,
    transport: "stdio",
    command: "npx",
    args: ["-y", `@example/${name}`],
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

function initialServers(variant: string): McpServerView[] {
  if (variant === "empty") return [];
  if (variant === "many")
    return Array.from({ length: 12 }, (_, at) =>
      server(`s-${at}`, `server-${at + 1}`, {
        agents: [],
        health: well(1 + at, `server-${at + 1}`),
      }),
    );
  return [
    server("s-context7", "context7", {
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      agents: ["ada", "bob"],
      disabledTools: ["delete_note"],
      envNames: ["DEFAULT_MINIMUM_TOKENS"],
      hasEnv: true,
      about: "Up-to-date documentation of libraries",
      health: well(12, "context7"),
      updatedAt: 11,
    }),
    server("s-figma", "figma", {
      transport: "http",
      command: null,
      args: [],
      url: "https://mcp.figma.com/mcp",
      auth: "needs_login",
      health: { state: "auth", detail: "401 Unauthorized", at: now },
      updatedAt: 12,
    }),
    server("s-notes", "notes", {
      command: "notes-mcp",
      args: ["--port", "7890"],
      agents: ["bob"],
      disabledTools: ["delete_note"],
      health: {
        state: "error",
        why: "notfound",
        detail: "spawn notes-mcp ENOENT",
        at: now,
      },
      retryAt: now + 60_000,
      updatedAt: 13,
    }),
    server("s-old", "old", { enabled: false, agents: [], updatedAt: 14 }),
    // Never asked: the page asks it for its tools as it opens.
    server("s-fresh", "fresh", { updatedAt: 15 }),
  ];
}

const found: McpFoundView[] = [
  {
    key: "k-linear",
    name: "linear",
    transport: "stdio",
    command: "npx",
    args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"],
    url: null,
    envNames: [],
    headerNames: [],
    from: [
      { runtime: "claude", file: "/home/dev/.claude.json" },
      { runtime: "codex", file: "/home/dev/.codex/config.toml" },
    ],
    // Ada's runtime is Claude Code and Bob's Codex: both already have it.
    has: ["ada", "bob"],
  },
  {
    key: "k-browser",
    name: "browser",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@agent-infra/mcp-server-browser"],
    url: null,
    envNames: [],
    headerNames: [],
    from: [{ runtime: "claude", file: "/home/dev/.claude.json" }],
    has: ["ada"],
  },
];

const market = (
  name: string,
  extra: Partial<McpMarketView> = {},
): McpMarketView =>
  ({
    id: `io.modelcontextprotocol/${name}`,
    name,
    title: name,
    description: `What ${name} does, in a line.`,
    publisher: "modelcontextprotocol",
    transport: "stdio",
    command: "npx",
    args: ["-y", `@modelcontextprotocol/server-${name}`],
    url: null,
    env: [],
    headers: [],
    repository: "https://github.com/modelcontextprotocol/servers",
    have: null,
    featured: true,
    ...extra,
  }) as McpMarketView;

const featured: McpMarketView[] = [
  market("context7", { have: "context7" }),
  market("github", {
    env: [
      {
        name: "GITHUB_PERSONAL_ACCESS_TOKEN",
        required: true,
        description: "A personal access token",
        value: null,
      },
    ],
  }),
];

const tools: Record<string, McpToolView[]> = {
  "s-context7": [
    {
      name: "resolve-library-id",
      description: "Resolve a library name.",
      off: false,
    },
    { name: "query-docs", description: "Query documentation.", off: false },
    { name: "delete_note", description: "Deletes things.", off: true },
  ],
  "s-fresh": [{ name: "ping", description: "Answers.", off: false }],
};

void Storage.getItem("yuki.appearance.palette").then((storedSkin) => {
  const paletteId = signal(storedPalette(storedSkin));
  const fonts = signal({ interface: "", mono: "" });
  function Fixture() {
    const variant = UrlScheme.url()?.split("/").at(-1) ?? "full";
    const multiple = variant === "machines" || variant === "offline";
    const host = createHost();
    const calls = signal<string[]>([]);
    let servers = initialServers(variant);
    const list = <T,>(items: T[]) => ({
      sections: { list: items },
      revisions: {},
      version: 0,
    });
    const draw = () =>
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          mcp: { version: 1, revisions: {}, sections: { list: servers } },
        },
      }));
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        ...(multiple || variant === "single"
          ? ["agents.library", "agents.runtimes"]
          : []),
        ...(multiple ? ["sshHosts.add", "sshHosts.connect"] : []),
        "mcp.add",
        "mcp.update",
        "mcp.remove",
        "mcp.check",
        "mcp.tools",
        "mcp.reconnect",
        "mcp.found",
        "mcp.import",
        "mcp.market",
        "mcp.login",
        "mcp.completeLogin",
        "mcp.logout",
        "projects.add",
      ],
      targets: {
        ...state.targets,
        // `alone`: no agent at all, so there is nobody to choose from.
        agents: list(variant === "alone" ? [] : agents),
        sshHosts: list(
          multiple
            ? [
                {
                  machineId: "m2",
                  host: "build",
                  port: 22,
                  connection: {
                    status:
                      variant === "offline" ? "disconnected" : "connected",
                  },
                },
              ]
            : [],
        ),
        machines: list([
          ...(multiple
            ? [
                {
                  id: "m2",
                  kind: "ssh",
                  name: "Build machine",
                  status: variant === "offline" ? "offline" : "online",
                  os: "linux",
                },
              ]
            : []),
          {
            id: "m1",
            kind: "primary",
            name: "This computer",
            status: "online",
            os: "linux",
          },
        ]),
        projects: list([project]),
        conversations: list([group]),
        ...(variant === "missing"
          ? {}
          : {
              mcp: { version: 1, revisions: {}, sections: { list: servers } },
            }),
      },
      missing: variant === "missing" ? { mcp: true } : state.missing,
    }));
    // A host that has said hello: what it has is what it named.
    host.everConnected.set(true);
    host.address.set({ origin: "http://example.invalid" });
    const refuse = (code: string, message: string): never => {
      throw new WireError("server", message, { code, params: {} });
    };
    host.call = async <T,>(target: string, action: string, args?: unknown) => {
      calls.update((log) => [
        ...log,
        `${target}.${action} ${JSON.stringify(args ?? {})}`,
      ]);
      const input = (args ?? {}) as Record<string, unknown>;
      if (target === "agents" && action === "runtimes")
        return {
          runtimes: ["codex", "claude"].map((id) => ({
            id,
            label: id,
            status: "available",
            models: [],
          })),
        } as T;
      if (target === "agents" && action === "library")
        return {
          sequence: 1,
          sections: {
            list: [
              server("remote", "remote-docs", {
                agents: [],
                health: well(1, "remote-docs"),
              }),
            ],
          },
          result: { servers: [] },
        } as T;
      if (target !== "mcp") return {} as T;
      const id = input.id as string;
      const one = (): McpServerView => {
        const found0 = servers.find((item) => item.id === id);
        return found0 ?? refuse("notFound", `no server is ${id}`);
      };
      /** The server as the host keeps it now: written to its list, and sent back. */
      const put = (next: McpServerView): T => {
        servers = servers.map((item) => (item.id === next.id ? next : item));
        draw();
        return { server: next } as T;
      };
      switch (action) {
        case "check": {
          const ids =
            (input.ids as string[] | undefined) ??
            servers.filter((one) => one.enabled).map((one) => one.id);
          const asked = ids.map((asked) => {
            const row = servers.find(
              (item) => item.id === asked,
            ) as McpServerView;
            return row.health === null
              ? { ...row, health: well((tools[asked] ?? []).length, row.name) }
              : row;
          });
          servers = servers.map(
            (row) => asked.find((item) => item.id === row.id) ?? row,
          );
          draw();
          return { servers: asked } as T;
        }
        case "tools": {
          const row = one();
          const list0 = (tools[id] ?? []).map((tool) => ({
            ...tool,
            off: row.disabledTools.includes(tool.name),
          }));
          return { tools: list0, health: row.health } as T;
        }
        case "reconnect":
          return { health: one().health } as T;
        case "update": {
          if (variant === "fail-write")
            return refuse("unavailable", "the catalog could not be written");
          const next = {
            ...one(),
            ...(input.agents === undefined
              ? {}
              : { agents: input.agents as string[] }),
            ...(input.enabled === undefined
              ? {}
              : { enabled: input.enabled as boolean }),
            ...(input.about === undefined
              ? {}
              : { about: input.about as string | null }),
            ...(input.name === undefined ? {} : { name: input.name as string }),
            ...(input.disabledTools === undefined
              ? {}
              : { disabledTools: input.disabledTools as string[] }),
            updatedAt: 100,
          };
          return put(next);
        }
        case "add": {
          const made = server(`s-${String(input.name)}`, String(input.name), {
            agents: (input.agents as string[]) ?? [],
            command: (input.command as string | null) ?? null,
            args: (input.args as string[]) ?? [],
            transport: input.transport as McpServerView["transport"],
            url: (input.url as string | null) ?? null,
            envNames: Object.keys((input.env as Record<string, string>) ?? {}),
            about: (input.about as string | null) ?? null,
            updatedAt: 100,
          });
          servers = [...servers, made];
          draw();
          return { server: made } as T;
        }
        case "remove":
          servers = servers.filter((item) => item.id !== id);
          draw();
          return { id } as T;
        case "found":
          return {
            servers: found.filter(
              (item) => !servers.some((row) => row.name === item.name),
            ),
            // In `unread`: files the host could not read to the end.
            ...(variant === "unread"
              ? {
                  unread: [
                    { runtime: "codex", file: "/home/ada/.codex/config.toml" },
                    { runtime: "cursor", file: "/home/ada/.cursor/mcp.json" },
                  ],
                }
              : {}),
          } as T;
        case "import": {
          const item = found.find((entry) => entry.key === input.key);
          if (!item) return refuse("notFound", "no such server was found");
          // As the host does: asked for none in particular, every agent whose runtime does not
          // already have it; in `stubborn`, the browser's cannot be brought in.
          if (variant === "stubborn" && item.key === "k-browser")
            return refuse(
              "unavailable",
              "the browser's server could not be read",
            );
          const made = server(`s-${item.name}`, item.name, {
            command: item.command,
            args: item.args,
            transport: item.transport,
            url: item.url,
            agents:
              (input.agents as string[] | undefined) ??
              agents
                .filter(
                  (one) => variant !== "alone" && !item.has.includes(one.id),
                )
                .map((one) => one.id),
            updatedAt: 100,
          });
          servers = [...servers, made];
          draw();
          return { server: made } as T;
        }
        case "market": {
          const words = String(input.query ?? "");
          return {
            servers:
              words === ""
                ? featured
                : featured.filter((one) => one.name.includes(words)),
            error:
              words === "broken" ? "the Registry could not be reached" : null,
          } as T;
        }
        case "login": {
          const next = { ...one(), signIn: { state: "waiting" as const } };
          servers = servers.map((row) => (row.id === id ? next : row));
          draw();
          return {
            pendingId: "p1",
            authorizationUrl: "https://example.invalid/oauth",
          } as T;
        }
        case "completeLogin": {
          if (input.callback !== "http://127.0.0.1:51515/callback?code=ok")
            refuse("oauth", "that address is not the one the provider sent");
          return put({ ...one(), auth: "signed_in", signIn: null });
        }
        case "logout":
          return put({ ...one(), auth: "none", signIn: null });
      }
      return {} as T;
    };
    const layout = (): Layout =>
      windowSize().width < 600
        ? "phone"
        : windowSize().width < 1200
          ? "tablet"
          : "desktop";
    const c = () => palette(colorScheme(), paletteId());
    const noop = () => {};
    return (
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={layout}>
            <Host.Provider value={host}>
              <If
                when={
                  variant === "workspace" || multiple || variant === "single"
                }
                else={
                  <View style={{ flex: 1 }}>
                    <Text>{calls().join("\n")}</Text>
                    <View style={{ flex: 1 }}>
                      <McpSettings layout={layout()} onBack={noop} />
                    </View>
                  </View>
                }
              >
                <View style={{ flex: 1 }}>
                  <Workspace
                    layout={layout()}
                    theme="light"
                    onTheme={noop}
                    paletteId={paletteId()}
                    onPalette={noop}
                    chatWidth="wide"
                    onChatWidth={noop}
                    chatRail={false}
                    onChatRail={noop}
                    onFonts={noop}
                    onConnect={noop}
                  />
                </View>
                <Text>{calls().join("\n")}</Text>
              </If>
              <NotificationHost />
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }
  mount(() => <Fixture />);
});
