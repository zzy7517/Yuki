import { type Layout, Palette, Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type { HostPluginView, MemorySettings } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { palette } from "../../src/components";
import {
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import type { SettingsSection } from "../../src/pages/settings/overview";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

const noop = () => {};

function defaultPlugins(): HostPluginView[] {
  return [
    {
      id: "yuki.generative-ui",
      name: "Generative UI",
      version: "1.0.0",
      description:
        "Lets agents render interactive inline charts, diagrams, calculators, tables, and decision forms inside Yuki's sandboxed chat widget.",
      capabilities: ["mcp:tools"],
      enabled: true,
      toggleable: true,
    },
    {
      id: "yuki.memory-log",
      name: "SQLite Memory Log",
      version: "1.0.0",
      description:
        "Lossless SQLite event log with FTS5 search, L1 session directory pointers, L0 hot cache, and scope-isolated MCP tools.",
      capabilities: [
        "history:read",
        "storage:own",
        "mcp:tools",
        "prompt:note",
        "wire:ops",
      ],
      enabled: false,
      toggleable: false,
      managedBy: "memory",
    },
  ];
}

function parseVariant(): {
  mode: string;
  initial: SettingsSection;
} {
  const raw = UrlScheme.url() ?? "yuki://fixture/ready";
  const withoutScheme = raw.replace(/^yuki:\/\/fixture\//u, "");
  const [mode = "ready", query = ""] = withoutScheme.split("?");
  const params = new URLSearchParams(query);
  const initial =
    (params.get("initial") as SettingsSection | null) ?? "Plugins";
  return { mode, initial };
}

function Fixture() {
  const { mode, initial } = parseVariant();
  const host = createHost();
  const calls = signal<string[]>([]);
  const c = () => palette(colorScheme());

  let pluginList: HostPluginView[] =
    mode === "empty"
      ? []
      : mode === "custom"
        ? [
            ...defaultPlugins(),
            {
              id: "acme.linter",
              name: "Acme Linter",
              version: "2.3.1",
              description:
                "Checks generated patches against repository lint rules.",
              capabilities: ["mcp:tools", "prompt:note"],
              enabled: true,
              toggleable: true,
            },
          ]
        : defaultPlugins();
  if (mode === "office") {
    pluginList.push(
      {
        id: "yuki.pixel-office",
        name: "pixels",
        description: "",
        version: "1.0.0",
        toggleable: true,
        enabled: true,
        capabilities: [],
      },
      {
        id: "yuki.diff-explain",
        name: "Diff Explain",
        description: "Legacy diff walkthrough plugin",
        version: "1.0.0",
        toggleable: true,
        enabled: true,
        capabilities: ["storage:own", "wire:ops", "ui:actions"],
      },
      {
        id: "yuki.triage",
        name: "Task Triage",
        description: "Legacy triage plugin",
        version: "1.0.0",
        toggleable: true,
        enabled: true,
        capabilities: ["storage:own", "wire:ops", "ui:actions"],
      },
    );
  }
  if (mode === "market") {
    pluginList.push({
      id: "yuki.market-watch",
      name: "Tradex",
      description: "Watch prices",
      version: "1.0.0",
      toggleable: true,
      capabilities: ["wire:ops"],
      enabled: false,
    });
  }

  let memorySettings: MemorySettings = {
    enabled: false,
    provider: "mastra",
    agentId: null,
    hasKey: false,
    status: "idle",
    pending: 0,
    logIndex: {
      enabled: false,
      status: "idle",
    },
  };

  let failLoadOnce = mode === "error";

  const publish = (withPlugins = mode !== "error") => {
    host.state.update((state) => {
      const { plugins: _droppedMissing, ...restMissing } = state.missing;
      const { plugins: _droppedTarget, ...restTargets } = state.targets;
      return {
        ...state,
        status: "open",
        ops: [
          "plugins.setEnabled",
          "conversations.setMemory",
          "conversations.testMemory",
          "conversations.searchMemory",
        ],
        missing: withPlugins ? restMissing : { ...restMissing, plugins: true },
        targets: {
          ...restTargets,
          machines: {
            version: 1,
            revisions: {},
            sections: {
              list: [
                {
                  id: "m-studio",
                  kind: "primary",
                  name: "studio",
                  status: "online",
                },
              ],
            },
          },
          conversations: {
            version: 1,
            revisions: {},
            sections: {
              list: [],
              memory: {
                ...memorySettings,
                ...(memorySettings.logIndex
                  ? { logIndex: { ...memorySettings.logIndex } }
                  : {}),
              },
            },
          },
          ...(withPlugins
            ? {
                plugins: {
                  version: 1,
                  revisions: {},
                  sections: {
                    list: pluginList.map((item) => ({ ...item })),
                  },
                },
              }
            : {}),
        },
      };
    });
  };

  publish();

  host.retry = () => {
    if (failLoadOnce) {
      failLoadOnce = false;
      publish(true);
    }
  };

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((prev) => [
      ...prev,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (target === "plugins" && action === "setEnabled") {
      if (mode === "toggle-fail") {
        throw new WireError("server", "Host rejected plugin toggle");
      }
      const { pluginId, enabled } = args as {
        pluginId: string;
        enabled: boolean;
      };
      pluginList = pluginList.map((item) =>
        item.id === pluginId ? { ...item, enabled } : item,
      );
      publish(true);
      const updated = expectPresent(
        pluginList.find((item) => item.id === pluginId),
      );
      return { plugin: updated } as T;
    }
    if (target === "conversations" && action === "setMemory") {
      const change = args as { logIndexEnabled?: boolean };
      if (change.logIndexEnabled !== undefined) {
        memorySettings = {
          ...memorySettings,
          logIndex: {
            enabled: change.logIndexEnabled,
            status: "idle",
          },
        };
        pluginList = pluginList.map((item) =>
          item.id === "yuki.memory-log"
            ? { ...item, enabled: change.logIndexEnabled === true }
            : item,
        );
        publish(true);
      }
      return { memory: memorySettings } as T;
    }
    return {} as T;
  };

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1, backgroundColor: c().canvas }}>
            <Settings
              initial={initial}
              layout={layout()}
              theme="system"
              onTheme={noop}
              paletteId="default"
              onPalette={noop}
              chatWidth="standard"
              onChatWidth={noop}
              chatRail
              onChatRail={noop}
              onFonts={noop}
              onTask={noop}
              onClose={noop}
            />
            <Text>{calls().join("\n")}</Text>
            <NotificationHost />
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
