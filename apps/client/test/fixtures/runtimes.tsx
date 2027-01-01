import {
  isAgentRuntime,
  type AgentRuntimeAccount,
  type AgentRuntimeInfo,
  type AgentView,
  type MachineView,
  type ProviderUsage,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";
import { isCustomAcpId } from "../../src/pages/settings/runtimes/status";
import { scriptedCall } from "./scripted-call";

// Settings -> Runtimes and the agent editor's Runtime field over a scripted host.
// No real runtime, CLI, or account is touched.

const now = Date.now();

const machine = (
  id: string,
  name: string,
  kind: MachineView["kind"],
  status: MachineView["status"],
): MachineView => ({
  id,
  name,
  kind,
  status,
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
});

const machines = [
  machine("m-primary", "studio", "primary", "online"),
  machine("m-gpu", "gpu-box", "daemon", "online"),
  machine("m-attic", "attic", "daemon", "offline"),
];

const sonnet = {
  id: "sonnet",
  name: "Sonnet",
  default: true,
  efforts: ["low", "medium", "high"],
};

const gpt5 = {
  id: "gpt-5",
  name: "GPT-5",
  default: true,
  efforts: ["low", "medium", "high"],
};

const grokModel = {
  id: "grok-code",
  name: "Grok Code",
  default: true,
  efforts: [],
};

const deepseekModel = {
  id: "deepseek-r1",
  name: "DeepSeek R1",
  default: true,
  efforts: ["high"],
};

function primary(
  fresh: boolean,
  codexSignedIn: boolean,
  grokApproved: boolean,
  customs: AgentRuntimeInfo[],
): AgentRuntimeInfo[] {
  return [
    {
      id: "claude",
      label: "Claude Code",
      status: "available",
      version: "2.1.311 (Claude Code)",
      transport: "bundled-lody-adapter",
      source: "managed",
      models: [
        sonnet,
        { id: "opus", name: "Opus", default: false, efforts: [] },
      ],
    },
    codexSignedIn
      ? {
          id: "codex",
          label: "Codex",
          status: "available",
          version: "codex-cli 0.167.2",
          transport: "bundled-lody-adapter",
          source: "local_existing",
          models: [gpt5],
        }
      : {
          id: "codex",
          label: "Codex",
          status: "unauthenticated",
          version: "codex-cli 0.167.2",
          transport: "bundled-lody-adapter",
          source: "local_existing",
          detail: "codex: not logged in (run `codex login`)",
          models: [],
        },
    grokApproved
      ? {
          id: "grok",
          label: "Grok Build",
          status: "available",
          version: "1.4.0",
          transport: "native-acp-direct",
          source: "local_existing",
          config: {
            detectedLocalPath: "/usr/local/bin/grok",
            reuseLocalCli: true,
          },
          models: [grokModel],
        }
      : {
          id: "grok",
          label: "Grok Build",
          status: "error",
          errorCode: "local_cli_unapproved",
          version: "1.4.0",
          transport: "native-acp-direct",
          source: "detected_local",
          config: {
            detectedLocalPath: "/usr/local/bin/grok",
            reuseLocalCli: false,
          },
          models: [],
        },
    fresh
      ? {
          id: "opencode",
          label: "OpenCode",
          status: "available",
          version: "1.19.5",
          transport: "native-acp-direct",
          source: "local_existing",
          models: [],
        }
      : {
          id: "opencode",
          label: "OpenCode",
          status: "error",
          errorCode: "probe_timeout",
          detail:
            "oar: `opencode models --verbose` timed out after 30000ms\n    at listModels (oar/opencode.js:88)",
          models: [],
        },
    {
      id: "pi",
      label: "Pi",
      status: "missing",
      detail: "pi: command not found on PATH",
      models: [],
    },
    {
      id: "antigravity",
      label: "Antigravity",
      status: "unauthenticated",
      version: "1.5.16",
      transport: "native-acp-direct",
      detail: "Please sign in to view available models",
      models: [],
    },
    fresh
      ? {
          id: "acp.gemini",
          label: "Gemini CLI",
          status: "available",
          transport: "custom-acp",
          source: "custom_acp",
          config: {
            customAcpCommand: "gemini",
            customAcpArgs: ["--experimental-acp"],
          },
          models: [
            {
              id: "gemini-2.5-pro",
              name: "Gemini 2.5 Pro",
              default: true,
              efforts: [],
            },
          ],
        }
      : {
          id: "acp.gemini",
          label: "Gemini CLI",
          status: "error",
          transport: "custom-acp",
          source: "custom_acp",
          config: {
            customAcpCommand: "gemini",
            customAcpArgs: ["--experimental-acp"],
          },
          detail: "spawn gemini --experimental-acp: exited with code 1",
          models: [],
        },
    ...customs,
  ];
}

const gpu: AgentRuntimeInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    status: "available",
    version: "2.1.300",
    models: [sonnet],
  },
  {
    id: "codex",
    label: "Codex",
    status: "available",
    version: "codex-cli 0.167.2",
    models: [],
  },
  {
    id: "pi",
    label: "Pi",
    status: "missing",
    errorCode: "unsupported_runtime",
    detail: "Pi requires a custom ACP bridge.",
    models: [],
  },
  {
    id: "grok",
    label: "Grok Build",
    status: "missing",
    models: [],
  },
];

const codexSignedOutOnly: AgentRuntimeInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    status: "missing",
    models: [],
  },
  {
    id: "codex",
    label: "Codex",
    status: "unauthenticated",
    version: "codex-cli 0.167.2",
    models: [],
  },
];

function emptyRuntimes(fresh: boolean): AgentRuntimeInfo[] {
  return fresh
    ? [
        {
          id: "claude",
          label: "Claude Code",
          status: "available",
          version: "2.1.311 (Claude Code)",
          models: [sonnet],
        },
        {
          id: "pi",
          label: "Pi",
          status: "missing",
          models: [],
        },
      ]
    : [
        {
          id: "claude",
          label: "Claude Code",
          status: "missing",
          models: [],
        },
        {
          id: "pi",
          label: "Pi",
          status: "missing",
          models: [],
        },
      ];
}

const accounts: Record<string, AgentRuntimeAccount> = {
  claude: {
    auth: {
      kind: "logged_in",
      email: "ada@example.com",
      plan: "max",
      method: "claude.ai",
    },
    usage: {
      kind: "available",
      plan: "max",
      rateLimited: false,
      windows: [
        { label: "5h", usedRatio: 0.42 },
        { label: "7d", usedRatio: 0.18 },
      ],
    },
  },
  grok: { actions: ["plan"] },
  codex: {
    actions: ["login", "check", "upgrade"],
    auth: { kind: "logged_out" },
    usage: { kind: "reauth_required", reason: "not_logged_in" },
  },
  antigravity: {
    auth: { kind: "logged_out" },
  },
};

const usage: ProviderUsage[] = [
  {
    provider: "claude",
    windows: {
      "5h": {
        requests: 3,
        failed: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 9000,
        cost: 0,
      },
      "24h": {
        requests: 7,
        failed: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 21_000,
        cost: 0,
      },
      "7d": {
        requests: 20,
        failed: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 48_213,
        cost: 0,
      },
      "30d": {
        requests: 41,
        failed: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 90_000,
        cost: 0,
      },
    },
  },
];

const bo = {
  id: "a-bo",
  name: "Bo",
  instructions: "",
  persona: "",
  runtime: "codex",
  model: null,
  thinkingLevel: null,
  machineId: "m-primary",
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
} as unknown as AgentView;

const pi = {
  ...bo,
  id: "a-pi",
  name: "Pi",
  runtime: "pi",
} as unknown as AgentView;

const agy = {
  ...bo,
  id: "a-antigravity",
  name: "Agy",
  runtime: "antigravity",
} as unknown as AgentView;

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  const log: string[] = [];
  const page = UrlScheme.url()?.split("/").at(-1);
  const noConfig = page === "no-config";
  const noAdmin = page === "no-admin";
  let codexSignedIn = false;
  let grokApproved = false;
  let customRuntimes: AgentRuntimeInfo[] =
    page === "new"
      ? [
          {
            id: "acp.private",
            label: "Private ACP",
            status: "unauthenticated",
            transport: "custom-acp",
            models: [],
          },
        ]
      : [];

  host.state.update((prev) => ({
    ...prev,
    status: "open",
    ops: [
      "agents.runtimes",
      "agents.runtimeAccount",
      ...(noAdmin ? [] : ["agents.runtimeAdmin"]),
      ...(noConfig ? [] : ["agents.configureRuntime"]),
      "agents.create",
      "agents.update",
    ],
    targets: {
      machines: { version: 1, revisions: {}, sections: { list: machines } },
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [bo, pi, agy] },
      },
      usage: { version: 1, revisions: {}, sections: { providers: usage } },
    },
  }));
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    log.push(`${target}.${action} ${JSON.stringify(args ?? {})}`);
    calls.set([...log]);
    const given = (args ?? {}) as {
      ids?: boolean;
      fresh?: boolean;
      machineId?: string;
      runtime?: string;
      label?: string | null;
      reuseLocalCli?: boolean;
      explicitCliPath?: string | null;
      customAcpCommand?: string | null;
      customAcpArgs?: string[] | null;
      remove?: boolean;
      createOnly?: boolean;
      testOnly?: boolean;
      request?: { action: string; confirmed?: boolean };
    };
    if (action === "runtimes") {
      const rows =
        page === "empty"
          ? emptyRuntimes(given.fresh === true)
          : page === "new-signed-out"
            ? codexSignedOutOnly
            : given.machineId === "m-gpu"
              ? gpu
              : primary(
                  given.fresh === true,
                  codexSignedIn,
                  grokApproved,
                  customRuntimes,
                );
      if (given.ids === true) {
        return { runtimes: [], ids: rows.map((row) => row.id) };
      }
      return {
        runtimes:
          given.runtime !== undefined && given.runtime !== ""
            ? rows.filter((row) => row.id === given.runtime)
            : rows,
      };
    }
    if (action === "configureRuntime") {
      if (given.remove === true && given.runtime !== undefined) {
        customRuntimes = customRuntimes.filter(
          (item) => item.id !== given.runtime,
        );
        return {
          runtime: {
            id: given.runtime,
            label: given.runtime,
            status: "missing",
            models: [],
          },
          removed: true,
        };
      }
      if (given.runtime === "grok" && given.reuseLocalCli === true) {
        const next: AgentRuntimeInfo = {
          id: "grok",
          label: "Grok Build",
          status: "available",
          version: "1.4.0",
          transport: "native-acp-direct",
          source: "local_existing",
          config: {
            detectedLocalPath: "/usr/local/bin/grok",
            reuseLocalCli: true,
          },
          models: [grokModel],
        };
        if (given.testOnly !== true) {
          grokApproved = true;
          if (page === "pending") {
            return { runtime: { ...next, models: [], modelsPending: true } };
          }
        }
        return { runtime: next };
      }
      if (given.testOnly === true && given.customAcpCommand === "slow-probe") {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        });
      }
      if (given.customAcpCommand === "missing tool") {
        return {
          createOnly: given.createOnly,
          runtime: {
            id: given.runtime,
            label: "missing",
            status: "error",
            errorCode: "invalid_cli_path",
            models: [],
          },
        };
      }
      if (given.runtime !== undefined && isCustomAcpId(given.runtime)) {
        const next: AgentRuntimeInfo = {
          id: given.runtime,
          label: given.label ?? given.runtime,
          status: "available",
          transport: "custom-acp",
          source: "custom_acp",
          config: {
            customAcpCommand: given.customAcpCommand ?? null,
            customAcpArgs: given.customAcpArgs ?? [],
          },
          models: [deepseekModel],
        };
        if (given.testOnly !== true) {
          if (given.createOnly === true && page === "conflict") {
            throw new WireError("server", "Runtime already exists", {
              code: "runtime_id_taken",
            });
          }
          customRuntimes = [
            ...customRuntimes.filter((item) => item.id !== next.id),
            next,
          ];
        }
        return {
          runtime: next,
          createOnly: page !== "legacy" && given.createOnly,
        };
      }
      if (given.runtime === "pi") {
        return { runtime: gpu.find((item) => item.id === "pi") };
      }
      const runtimeId =
        given.runtime !== undefined && isAgentRuntime(given.runtime)
          ? given.runtime
          : "claude";
      return {
        runtime: {
          id: runtimeId,
          label: given.runtime ?? "Claude Code",
          status: "available",
          config: {
            explicitCliPath: given.explicitCliPath ?? null,
            reuseLocalCli: given.reuseLocalCli === true,
          },
          models: runtimeId === "grok" ? [grokModel] : [sonnet],
        },
      };
    }
    if (action === "runtimeAdmin") {
      const request = given.request ?? { action: "" };
      if (request.action === "check") {
        return {
          kind: "update",
          installed: "0.167.2",
          latest: "0.170.0",
          available: true,
        };
      }
      if (request.action === "plan") {
        return {
          kind: "plan",
          steps: [
            given.runtime === "grok"
              ? "Missing Grok executable"
              : "Install on this machine",
          ],
          source: "fixture",
        };
      }
      if (request.action === "login") {
        return {
          kind: "pending",
          ticket: "id",
          url: "https://example.invalid/login",
          code: "ABCD-1234",
          prompt: {
            kind: "manual_code",
            message: "Enter the login code",
            id: "q",
          },
        };
      }
      if (request.action === "answer") {
        codexSignedIn = true;
        return { kind: "done", status: "logged_in" };
      }
      if (request.action === "cancel") {
        return { kind: "done", status: "cancelled" };
      }
      return { kind: "done", status: "installed" };
    }
    if (action === "runtimeAccount") {
      if (
        page === "empty" &&
        given.runtime === "claude" &&
        !log.some((line) => line.includes('"action":"install"'))
      ) {
        return { account: { actions: ["plan", "install"] } };
      }
      if (given.runtime === "codex" && codexSignedIn) {
        return {
          account: {
            actions: ["login", "logout"],
            auth: {
              kind: "logged_in",
              email: "codex@example.com",
              plan: "plus",
              method: "chatgpt",
            },
          },
        };
      }
      return { account: accounts[given.runtime ?? ""] ?? {} };
    }
    return {};
  }
  host.call = scriptedCall(replyToHost);
  return (
    <Host.Provider value={host}>
      <Page page={page} calls={calls} />
    </Host.Provider>
  );
}

function Page(props: {
  page: string | undefined;
  calls: { (): string[]; set: (next: string[]) => void };
}) {
  const width = windowSize().width;
  const layout = width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const noop = () => {};
  const editing =
    props.page === "editor" ||
    props.page === "new" ||
    props.page === "new-signed-out" ||
    props.page === "no-admin" ||
    props.page === "pi" ||
    props.page === "antigravity";
  return (
    <View style={{ flex: 1 }}>
      <Text>{props.calls().join("\n")}</Text>
      {editing ? (
        <AgentEditor
          id={
            props.page === "editor"
              ? bo.id
              : props.page === "pi"
                ? pi.id
                : props.page === "antigravity"
                  ? agy.id
                  : undefined
          }
          phone={layout === "phone"}
          tablet={layout === "tablet"}
          onClose={noop}
          onRuntimes={() => {
            props.calls.set(["open Runtimes"]);
          }}
        />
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
  );
}
mount(Fixture);
