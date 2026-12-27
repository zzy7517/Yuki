import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  AgentView,
  MachineView,
  RuntimeProfileView,
  SubscriptionMachine,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { SubscriptionBar } from "../../src/app/subscription-bar";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const primaryMachine: MachineView = {
  id: "m-primary",
  name: "studio",
  kind: "primary",
  status: "online",
  fingerprint: null,
  home: null,
  os: "linux",
  createdAt: now,
  lastSeenAt: now,
  version: null,
  platform: "linux-x64",
  install: null,
  protocol: null,
  updateError: null,
  tailnetNode: null,
  build: null,
};

const runtimes: AgentRuntimeInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    status: "available",
    version: "2.1.337",
    models: [{ id: "sonnet", name: "Sonnet", default: true, efforts: [] }],
  },
  {
    id: "codex",
    label: "Codex",
    status: "available",
    version: "0.167.2",
    models: [],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    status: "available",
    version: "1.5.16",
    models: [],
  },
];

const initialProfiles: RuntimeProfileView[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    machineId: "m-primary",
    runtime: "claude",
    label: "Work",
    sharedHostAssets: false,
    createdAt: now,
    updatedAt: now,
  },
];

const defaultAccount: AgentRuntimeAccount = {
  actions: ["login", "logout"],
  auth: { kind: "logged_in", email: "default@example.invalid", plan: "pro" },
  usage: {
    kind: "available",
    plan: "pro",
    rateLimited: false,
    windows: [{ label: "5h", usedRatio: 0.2 }],
  },
};

const workAccount: AgentRuntimeAccount = {
  actions: ["login", "logout"],
  auth: { kind: "logged_in", email: "work@example.invalid", plan: "max" },
  usage: {
    kind: "available",
    plan: "max",
    rateLimited: false,
    windows: [{ label: "5h", usedRatio: 0.75 }],
  },
};

const subMachine: SubscriptionMachine = {
  machineId: "m-primary",
  readings: [
    {
      source: "claude",
      status: "ok",
      rateLimited: false,
      sampledAt: now,
      readAt: now,
      pools: [
        {
          id: "account",
          scope: "account",
          windows: [
            {
              id: "5h",
              label: "5h",
              durationMs: 5 * 3_600_000,
              usedRatio: 0.2,
            },
          ],
        },
      ],
    },
  ],
  profileReadings: [
    {
      source: "claude",
      profileId: expectPresent(initialProfiles[0]).id,
      profileLabel: "Work",
      status: "ok",
      rateLimited: false,
      sampledAt: now,
      readAt: now,
      pools: [
        {
          id: "account",
          scope: "account",
          windows: [
            {
              id: "5h",
              label: "5h",
              durationMs: 5 * 3_600_000,
              usedRatio: 0.75,
            },
          ],
        },
      ],
    },
  ],
};

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  const log: string[] = [];
  const mode = UrlScheme.url()?.split("/").at(-1);
  const legacyHost = mode === "legacy";
  const profilesState = signal<RuntimeProfileView[]>(
    legacyHost ? [] : [...initialProfiles],
  );

  const pushProfiles = (next: RuntimeProfileView[]) => {
    profilesState.set(next);
    host.state.update((prev) => ({
      ...prev,
      targets: {
        ...prev.targets,
        runtimeProfiles: {
          version: (prev.targets.runtimeProfiles?.version ?? 0) + 1,
          revisions: {},
          sections: { list: next },
        },
      },
    }));
  };

  host.state.update((prev) => ({
    ...prev,
    status: "open",
    ops: legacyHost
      ? ["agents.runtimes", "agents.runtimeAccount", "agents.runtimeAdmin"]
      : [
          "agents.runtimes",
          "agents.runtimeAccount",
          "agents.runtimeAdmin",
          "agents.create",
          "agents.resolveRuntime",
          "runtimeProfiles.create",
          "runtimeProfiles.update",
          "runtimeProfiles.delete",
          "subscription.refresh",
        ],
    targets: {
      machines: {
        version: 1,
        revisions: {},
        sections: { list: [primaryMachine] },
      },
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [] as AgentView[] },
      },
      ...(legacyHost
        ? {}
        : {
            runtimeProfiles: {
              version: 1,
              revisions: {},
              sections: { list: [...initialProfiles] },
            },
          }),
      subscription: {
        version: 1,
        revisions: {},
        sections: { list: [subMachine] },
      },
    },
  }));

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    log.push(`${target}.${action} ${JSON.stringify(args ?? {})}`);
    calls.set([...log]);
    const given = (args ?? {}) as Record<string, unknown>;
    if (target === "agents" && action === "runtimes") {
      if (given.ids === true) {
        return { runtimes: [], ids: runtimes.map((r) => r.id) } as T;
      }
      return {
        runtimes: given.runtime
          ? runtimes.filter((r) => r.id === given.runtime)
          : runtimes,
      } as T;
    }
    if (target === "agents" && action === "runtimeAccount") {
      if (given.profileId === expectPresent(initialProfiles[0]).id) {
        return { account: workAccount } as T;
      }
      if (given.profileId) {
        return {
          account: {
            actions: ["login", "logout"],
            auth: { kind: "logged_out" },
            usage: { kind: "unsupported", reason: "capability_unavailable" },
          },
        } as T;
      }
      return { account: defaultAccount } as T;
    }
    if (target === "agents" && action === "runtimeAdmin") {
      const req = given.request as { action: string };
      if (req.action === "login") {
        return {
          kind: "pending",
          ticket: "t-profile-1",
          url: "https://auth.example.invalid/isolated",
          prompt: { kind: "manual_code", message: "Code", id: "p-1" },
        } as T;
      }
      if (req.action === "cancel") {
        return { kind: "done", status: "cancelled" } as T;
      }
      return { kind: "done", status: "logged_out" } as T;
    }
    if (target === "runtimeProfiles" && action === "create") {
      const created: RuntimeProfileView = {
        id: "22222222-2222-4222-8222-222222222222",
        machineId: String(given.machineId ?? "m-primary"),
        runtime: given.runtime as "claude" | "codex" | "grok",
        label: String(given.label ?? "New"),
        sharedHostAssets: given.sharedHostAssets === true,
        createdAt: now,
        updatedAt: now,
      };
      pushProfiles([...profilesState(), created]);
      return { profile: created } as T;
    }
    if (target === "runtimeProfiles" && action === "update") {
      const id = String(given.profileId);
      let updated!: RuntimeProfileView;
      const next = profilesState().map((p) => {
        if (p.id !== id) {
          return p;
        }
        updated = {
          ...p,
          ...(typeof given.label === "string" ? { label: given.label } : {}),
          ...(typeof given.sharedHostAssets === "boolean"
            ? { sharedHostAssets: given.sharedHostAssets }
            : {}),
          updatedAt: Date.now(),
        };
        return updated;
      });
      pushProfiles(next);
      return { profile: updated } as T;
    }
    if (target === "runtimeProfiles" && action === "delete") {
      const id = String(given.profileId);
      pushProfiles(profilesState().filter((p) => p.id !== id));
      return { profileId: id, credentialsCleared: true } as T;
    }
    if (target === "subscription" && action === "refresh") {
      return subMachine as T;
    }
    return {} as T;
  };

  const width = windowSize().width;
  const layout = width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const noop = () => {};

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join("\n")}</Text>
        {mode === "editor" ? (
          <AgentEditor
            mode="runtime"
            phone={layout === "phone"}
            tablet={layout === "tablet"}
            onClose={noop}
          />
        ) : mode === "bar" ? (
          <SubscriptionBar phone={layout === "phone"} hidden={false} />
        ) : (
          <Settings
            initial="Runtimes"
            layout={layout}
            theme="light"
            chatWidth="standard"
            chatRail
            paletteId="default"
            onTheme={noop}
            onPalette={noop}
            onChatWidth={noop}
            onChatRail={noop}
            onFonts={noop}
            onTask={noop}
            onClose={noop}
          />
        )}
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
