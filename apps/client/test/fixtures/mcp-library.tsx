import { isStringArray } from "@yuki/json";
import { scriptedCall } from "./scripted-call";
import { Fonts, Palette, Screen, type Layout } from "../../src/ui";
import type {
  AgentView,
  ConversationSummary,
  McpHealth,
  McpMarketView,
  McpServerView,
  McpToolView,
  McpUnreadFile,
  ProjectView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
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
import { palette } from "../../src/components";

import { NotificationHost } from "../../src/components/notifications";
import { McpSettings } from "../../src/pages/settings/mcp/server-list";
import { createHost, Host } from "../../src/services/host";

// Settings › MCP servers over a unified single-list host: catalog servers (`context7`, `figma`,
// `notes`, `old`, `fresh`) merged directly with native runtime servers (`linear` owned by Claude
// and Codex; `browser` owned by Claude) in one list with clickable runtime chips.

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
    origin: "catalog",
    nativeRuntimes: [],
    syncedRuntimes: [],
    ...extra,
  };
}

function initialServers(variant: string): McpServerView[] {
  if (variant === "empty") {
    return [];
  }
  if (variant === "many") {
    return Array.from({ length: 12 }, (_, at) =>
      server(`s-${at}`, `server-${at + 1}`, {
        agents: [],
        health: well(1 + at, `server-${at + 1}`),
      }),
    );
  }
  if (variant === "long") {
    return Array.from({ length: 25 }, (_, at) =>
      server(`s-${at}`, `server-${at + 1}`, {
        agents: at % 2 === 0 ? ["ada"] : [],
        health: well(1 + at, `server-${at + 1}`),
      }),
    );
  }
  if (variant === "burst-check" || variant === "fail-check") {
    return Array.from({ length: 5 }, (_, at) =>
      server(`s-u${at}`, `unchecked-${at + 1}`, {
        agents: ["ada"],
        health: null,
        updatedAt: 20 + at,
      }),
    );
  }
  if (variant === "diff") {
    return [
      server("native:k-pg", "postgres-core", {
        command: "npx",
        args: [
          "-y",
          "@modelcontextprotocol/server-postgres",
          "postgresql://db/core",
        ],
        agents: ["ada"],
        origin: "native",
        nativeRuntimes: [
          {
            runtime: "claude",
            file: "/home/dev/.claude.json",
            name: "postgres-core",
          },
        ],
        diffRuntimes: [
          {
            runtime: "codex",
            file: "/home/dev/.codex/config.toml",
            name: "postgres-core",
            transport: "stdio",
            command: "npx",
            args: [
              "-y",
              "@modelcontextprotocol/server-postgres",
              "postgresql://db/codex-only",
            ],
            url: null,
            envNames: ["PGSSLMODE"],
            headerNames: [],
          },
        ],
        updatedAt: 0,
      }),
    ];
  }
  return [
    server("s-context7", "context7", {
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      agents:
        variant === "installed-filter"
          ? ["runtime:claude", "runtime:pi"]
          : ["ada", "bob"],
      disabledTools: ["delete_note"],
      envNames: ["DEFAULT_MINIMUM_TOKENS"],
      hasEnv: true,
      about: "Up-to-date documentation of libraries",
      health: well(12, "context7"),
      updatedAt: 11,
      syncedRuntimes: ["claude", "codex"],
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
    server("s-fresh", "fresh", { updatedAt: 15 }),
    // Native runtime servers merged directly into the single unified list.
    server("native:k-linear", "linear", {
      command: "npx",
      args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"],
      agents: ["ada", "bob"],
      origin: "native",
      nativeRuntimes: [
        { runtime: "claude", file: "/home/dev/.claude.json", name: "linear" },
        {
          runtime: "codex",
          file: "/home/dev/.codex/config.toml",
          name: "linear",
        },
      ],
      updatedAt: 0,
    }),
    server("native:k-browser", "browser", {
      command: "npx",
      args: ["-y", "@agent-infra/mcp-server-browser"],
      agents: ["ada"],
      origin: "native",
      nativeRuntimes: [
        { runtime: "claude", file: "/home/dev/.claude.json", name: "browser" },
      ],
      updatedAt: 0,
    }),
  ];
}

const unreadFor = (variant: string): McpUnreadFile[] =>
  variant === "unread"
    ? [
        { runtime: "codex", file: "/home/ada/.codex/config.toml" },
        { runtime: "cursor", file: "/home/ada/.cursor/mcp.json" },
      ]
    : [];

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
    const multiple =
      variant.startsWith("machines") ||
      variant === "offline" ||
      variant === "installed-filter";
    const host = createHost();
    const calls = signal<string[]>([]);
    let servers = initialServers(variant);
    const unread = unreadFor(variant);
    const list = <T,>(items: T[]) => ({
      sections: { list: items },
      revisions: {},
      version: 0,
    });
    const draw = () => {
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          mcp: {
            version: 1,
            revisions: {},
            sections: { list: servers, unread },
          },
        },
      }));
    };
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
        "mcp.market",
        "mcp.login",
        "mcp.completeLogin",
        "mcp.logout",
        "projects.add",
      ],
      targets: {
        ...state.targets,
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
          ...(variant === "installed-filter"
            ? [
                {
                  id: "m3",
                  kind: "ssh",
                  name: "Empty box",
                  status: "online",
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
              mcp: {
                version: 1,
                revisions: {},
                sections: { list: servers, unread },
              },
            }),
      },
      missing: variant === "missing" ? { mcp: true } : state.missing,
    }));
    if (variant === "machines-drop") {
      const change = (status: "connected" | "disconnected") => {
        host.state.update((state) => ({
          ...state,
          targets: {
            ...state.targets,
            sshHosts: list([
              {
                machineId: "m2",
                host: "build",
                port: 22,
                connection: { status },
              },
            ]),
          },
        }));
      };
      setTimeout(() => {
        change("disconnected");
      }, 1000);
      setTimeout(() => {
        change("connected");
      }, 2000);
    }
    host.everConnected.set(true);
    host.address.set({ origin: "http://example.invalid" });
    const refuse = (code: string, message: string): never => {
      throw new WireError("server", message, { code, params: {} });
    };
    async function replyToHost(
      target: string,
      action: string,
      args?: unknown,
    ): Promise<unknown> {
      calls.update((log) => [
        ...log,
        `${target}.${action} ${JSON.stringify(args ?? {})}`,
      ]);
      const input = (args ?? {}) as Record<string, unknown>;
      if (target === "agents" && action === "runtimes") {
        if (variant === "installed-filter") {
          if (input.machineId === "m2") {
            return {
              runtimes: [
                {
                  id: "codex",
                  label: "Codex",
                  status: "available",
                  models: [],
                },
                {
                  id: "claude",
                  label: "Claude Code",
                  status: "missing",
                  models: [],
                },
                { id: "pi", label: "Pi", status: "missing", models: [] },
              ],
            };
          }
          if (input.machineId === "m3") {
            return {
              runtimes: [
                {
                  id: "claude",
                  label: "Claude Code",
                  status: "missing",
                  models: [],
                },
                {
                  id: "codex",
                  label: "Codex",
                  status: "missing",
                  models: [],
                },
              ],
            };
          }
          return {
            runtimes: [
              {
                id: "claude",
                label: "Claude Code",
                status: "available",
                models: [],
              },
              {
                id: "codex",
                label: "Codex",
                status: "unauthenticated",
                models: [],
              },
              { id: "pi", label: "Pi", status: "missing", models: [] },
              {
                id: "cursor",
                label: "Cursor CLI",
                status: "missing",
                models: [],
              },
            ],
          };
        }
        return {
          runtimes: ["codex", "claude"].map((id) => ({
            id,
            label: id,
            status: "available",
            models: [],
          })),
        };
      }
      if (target === "agents" && action === "library") {
        return {
          sequence: 1,
          sections: {
            list: [
              server(
                input.machineId === "m3" ? "empty-remote" : "remote",
                input.machineId === "m3" ? "empty-box-docs" : "remote-docs",
                {
                  agents: [],
                  health: well(
                    1,
                    input.machineId === "m3" ? "empty-box-docs" : "remote-docs",
                  ),
                },
              ),
            ],
            unread: [],
          },
          result: { servers: [] },
        };
      }
      if (target !== "mcp") {
        return {};
      }
      if (
        variant === "machines-slow" &&
        (action === "login" || action === "remove")
      ) {
        await new Promise((resolve) => {
          setTimeout(resolve, 1000);
        });
      }
      const id = input.id as string;
      const one = (): McpServerView => {
        const found0 = servers.find((item) => item.id === id);
        return found0 ?? refuse("notFound", `no server is ${id}`);
      };
      const put = (oldId: string, next: McpServerView) => {
        servers = servers.map((item) => (item.id === oldId ? next : item));
        draw();
        return { server: next };
      };
      switch (action) {
        case "check": {
          if (variant === "fail-check") {
            return refuse("unavailable", "mcp check temporarily unavailable");
          }
          const ids = isStringArray(input.ids)
            ? input.ids
            : servers
                .filter(
                  (candidate) =>
                    candidate.enabled && candidate.origin !== "native",
                )
                .map((candidate) => candidate.id);
          const asked: McpServerView[] = [];
          for (const requestedId of ids) {
            const row = servers.find(
              (candidate) => candidate.id === requestedId,
            );
            if (!row) {
              return refuse("notFound", `no server is ${requestedId}`);
            }
            if (row.health === null) {
              const health = well((tools[requestedId] ?? []).length, row.name);
              asked.push({ ...row, health });
            } else {
              asked.push(row);
            }
          }
          servers = servers.map(
            (row) => asked.find((item) => item.id === row.id) ?? row,
          );
          draw();
          return { servers: asked };
        }
        case "tools": {
          const row = one();
          const list0 = (tools[id] ?? []).map((tool) => ({
            ...tool,
            off: row.disabledTools.includes(tool.name),
          }));
          return { tools: list0, health: row.health };
        }
        case "reconnect":
          return { health: one().health };
        case "update": {
          if (variant === "fail-write") {
            return refuse("unavailable", "the catalog could not be written");
          }
          const cur = one();
          if (variant === "stubborn" && cur.id === "native:k-browser") {
            return refuse(
              "unavailable",
              "the browser's server could not be synced",
            );
          }
          const nextAgents =
            input.agents === undefined
              ? cur.agents
              : (input.agents as string[]);
          const nativeRts = new Set(
            (cur.nativeRuntimes ?? []).map((n) => n.runtime),
          );
          const syncedRts = nextAgents
            .map((a) =>
              a.startsWith("runtime:")
                ? a.slice(8)
                : agents.find((p) => p.id === a)?.runtime,
            )
            .filter(
              (rt): rt is string => rt !== undefined && !nativeRts.has(rt),
            );
          const promotedId = cur.origin === "native" ? `s-${cur.name}` : cur.id;
          const next: McpServerView = {
            ...cur,
            id: promotedId,
            origin: "catalog",
            agents: nextAgents,
            syncedRuntimes: [...new Set(syncedRts)],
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
          return put(cur.id, next);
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
          return { server: made };
        }
        case "remove":
          servers = servers.filter((item) => item.id !== id);
          draw();
          return { id };
        case "market": {
          const words = String(input.query ?? "");
          return {
            servers:
              words === ""
                ? featured
                : featured.filter((one) => one.name.includes(words)),
            error:
              words === "broken" ? "the Registry could not be reached" : null,
          };
        }
        case "login": {
          const next = { ...one(), signIn: { state: "waiting" as const } };
          servers = servers.map((row) => (row.id === id ? next : row));
          draw();
          return {
            pendingId: "p1",
            authorizationUrl: "https://example.invalid/oauth",
          };
        }
        case "completeLogin": {
          if (input.callback !== "http://127.0.0.1:51515/callback?code=ok") {
            refuse("oauth", "that address is not the one the provider sent");
          }
          return put(id, { ...one(), auth: "signed_in", signIn: null });
        }
        case "logout":
          return put(id, { ...one(), auth: "none", signIn: null });
      }
      return {};
    }
    host.call = scriptedCall(replyToHost);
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
