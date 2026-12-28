import { type Layout, Button, Screen } from "../../src/ui";
import type {
  LayerStatus,
  MachineView,
  RustHostStatusView,
  SshHostView,
} from "@yuki/client-contracts";

import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import type { SettingsSection } from "../../src/pages/settings/overview";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

const noop = () => {};

function makeRustView(
  machineId: string,
  machineName: string,
  online: boolean,
  installed: boolean,
  enabled: boolean,
): RustHostStatusView {
  if (!online) {
    return {
      machineId,
      machineName,
      online: false,
      enabled: false,
      effectiveStatus: "offline",
      probe: null,
      error: null,
    };
  }
  return {
    machineId,
    machineName,
    online: true,
    enabled,
    effectiveStatus: !installed
      ? "not_installed"
      : enabled
        ? "active"
        : "disabled",
    error: null,
    probe: {
      supported: true,
      unsupportedReason: null,
      platform: machineId === "m-local" ? "darwin" : "linux",
      arch: machineId === "m-local" ? "arm64" : "x64",
      libc: machineId === "m-local" ? null : "glibc",
      targetTriple:
        machineId === "m-local"
          ? "aarch64-apple-darwin"
          : "x86_64-unknown-linux-gnu",
      toolRoot: "/home/u/.yuki/tools/cargo-fork",
      installed,
      activeVersion: installed ? "0.103.0-3" : null,
      activeBinaryPath: installed
        ? "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3/cargo"
        : null,
      activeBinDir: installed
        ? "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3"
        : null,
      activeCargoVersion: installed
        ? "cargo 1.102.0 (huacnlee/cargo 0.103.0-3)"
        : null,
      previousVersion: null,
      installedVersions: installed
        ? [
            {
              version: "0.103.0-3",
              sha256: "0000",
              installedAt: 1,
              cargoVersion: "cargo 1.102.0 (huacnlee/cargo 0.103.0-3)",
            },
          ]
        : [],
      latestVersion: "0.103.0-3",
      updateAvailable: false,
      checkedAt: 1,
      official: {
        cargoPath: "/home/u/.cargo/bin/cargo",
        cargoVersion: "cargo 1.100.1 (official)",
        rustcPath: "/home/u/.cargo/bin/rustc",
        rustcVersion: "rustc 1.100.1",
        rustupPath: "/home/u/.cargo/bin/rustup",
        rustupVersion: "rustup 1.29.4",
      },
      cache: {
        path: "/home/u/.cargo/targets",
        exists: true,
        totalBytes: 64 * 1024 * 1024,
        sharedDepsBytes: 48 * 1024 * 1024,
        projectsBytes: 16 * 1024 * 1024,
        projectCount: 1,
      },
      pathShadowed: false,
      loginShellCargoPath: null,
    },
  };
}

const localMachine: MachineView = {
  id: "m-local",
  kind: "primary",
  name: "MacBook",
  status: "online",
  fingerprint: null,
  os: "darwin",
  platform: "darwin",
  home: "/Users/dev",
  version: "0.1.3",
  build: "current",
  createdAt: 1,
  lastSeenAt: 1,
  install: null,
  protocol: 1,
  updateError: null,
  tailnetNode: null,
};

const devMachine: MachineView = {
  ...localMachine,
  id: "m-dev",
  kind: "ssh",
  name: "dev",
  status: "online",
  os: "linux",
  platform: "linux",
  home: "/home/dev",
};

const boxMachine: MachineView = {
  ...localMachine,
  id: "m-box",
  kind: "ssh",
  name: "box",
  status: "offline",
  os: "linux",
  platform: "linux",
  home: "/home/box",
};

const devSsh: SshHostView = {
  id: "s-dev",
  machineId: "m-dev",
  name: "dev",
  host: "dev.internal",
  username: "dev",
  port: 22,
  identityFile: "",
  proxyCommand: "",
  jumpHost: "",
  configHost: null,
  source: "manual",
  os: "linux",
  home: "/home/dev",
  lastTest: null,
  createdAt: 1,
  updatedAt: 1,
  connection: {
    status: "connected",
    stage: null,
    attempts: 0,
    at: 1,
    failure: null,
    remote: {
      version: "abcdef1234567890abcdef1234567890abcdef12",
      nodeVersion: "v24.11.1",
      platform: "linux",
      arch: "x64",
      libc: "glibc",
    },
    program: { status: "running", failure: null },
  },
};

const boxSsh: SshHostView = {
  ...devSsh,
  id: "s-box",
  machineId: "m-box",
  name: "box",
  host: "box.internal",
  username: "box",
  home: "/home/box",
  connection: {
    status: "disconnected",
    stage: null,
    attempts: 0,
    at: 1,
    failure: null,
    remote: null,
  },
};

function Fixture() {
  const url = UrlScheme.url() ?? "yuki://fixture/multi";
  let single = url.includes("single");
  const full = url.includes("full");
  const noBeta = url.includes("no-beta");
  const layerOnly = url.includes("layer-only");
  const rustOnly = url.includes("rust-only");
  const slowRust = url.includes("slow-rust");
  const primarySecond = url.includes("primary-second");
  const noPrimary = url.includes("no-primary");
  const emptyMachines = url.includes("empty-machines");
  const initial: SettingsSection = url.includes("initial-machines")
    ? "Machines"
    : "Beta";

  const host = createHost();
  host.everConnected.set(true);
  const calls = signal<string[]>([]);
  const layerState: Record<string, LayerStatus> = {
    "m-local": "installable",
    "m-dev": "available",
    "m-box": "offline",
  };
  const rustMap = signal<Record<string, RustHostStatusView>>({
    "m-local": makeRustView("m-local", "MacBook", true, true, false),
    "m-dev": makeRustView("m-dev", "dev", true, false, false),
    "m-box": makeRustView("m-box", "box", false, false, false),
  });

  const slowReleased = signal(false);
  let releaseSlow: (() => void) | undefined;

  const ops: string[] = [
    ...(single && !url.includes("with-ssh")
      ? []
      : ["sshHosts.add", "sshHosts.details", "sshHosts.connect"]),
    ...(full
      ? [
          "agents.resolveRuntime",
          "agents.update",
          "agents.library",
          "plugins.setEnabled",
          "conversations.setMemory",
          "conversations.testMemory",
          "prompts.create",
          "prompts.update",
          "prompts.delete",
          "channels.add",
          "relay.configure",
          "tasks.list",
          "workspaces.setSettings",
          "upgrade.check",
        ]
      : []),
    ...(!noBeta && !rustOnly
      ? ["layerfs.status", "layerfs.install", "layerfs.disable"]
      : []),
    ...(!noBeta && !layerOnly
      ? [
          "rustAcceleration.status",
          "rustAcceleration.setEnabled",
          "rustAcceleration.install",
          "rustAcceleration.update",
          "rustAcceleration.rollback",
          "rustAcceleration.uninstall",
        ]
      : []),
  ];

  const machineList = (): MachineView[] => {
    if (emptyMachines) {
      return [];
    }
    if (noPrimary) {
      return single ? [devMachine] : [devMachine, boxMachine];
    }
    if (single) {
      return [localMachine, { ...devMachine, status: "pending" }];
    }
    return primarySecond
      ? [devMachine, localMachine, boxMachine]
      : [localMachine, devMachine, boxMachine];
  };

  const sshHostList = (): SshHostView[] => {
    if (emptyMachines) {
      return [];
    }
    if (single && noPrimary) {
      return [devSsh];
    }
    return [devSsh, boxSsh];
  };

  const sync = () => {
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops,
      targets: {
        ...prev.targets,
        mcp: { version: 1, revisions: {}, sections: { list: [] } },
        skills: { version: 1, revisions: {}, sections: { list: [] } },
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: machineList(),
          },
        },
        ...(single && !noPrimary
          ? {}
          : {
              sshHosts: {
                version: 1,
                revisions: {},
                sections: {
                  list: sshHostList(),
                },
              },
            }),
        ...(!noBeta && !layerOnly
          ? {
              rustAcceleration: {
                version: 1,
                revisions: {},
                sections: { hosts: rustMap() },
              },
            }
          : {}),
      },
    }));
  };
  sync();

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((all) => [
      ...all,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    const data = (args ?? {}) as Record<string, unknown>;
    if (target === "agents" && action === "library") {
      return { sequence: 1, sections: { list: [] } } as T;
    }
    if (target === "sshHosts" && action === "details") {
      const match = [devSsh, boxSsh].find((item) => item.id === data.hostId);
      return { host: match ?? devSsh, log: "" } as T;
    }
    if (target === "layerfs") {
      const id = String(data.machineId ?? "m-local");
      if (action === "install") {
        layerState[id] = "enabled";
        return "enabled" as T;
      }
      if (action === "disable") {
        layerState[id] = "disabled";
        return "disabled" as T;
      }
      return (layerState[id] ?? "offline") as T;
    }
    if (target === "rustAcceleration") {
      const id = String(data.machineId ?? "m-local");
      const name = id === "m-dev" ? "dev" : id === "m-box" ? "box" : "MacBook";
      if (action === "status") {
        return { host: rustMap()[id] } as T;
      }
      if (action === "setEnabled") {
        const next = makeRustView(
          id,
          name,
          id !== "m-box",
          true,
          Boolean(data.enabled),
        );
        rustMap.update((m) => ({ ...m, [id]: next }));
        sync();
        return { host: next } as T;
      }
      if (action === "install") {
        if (slowRust && id === "m-dev") {
          await new Promise<void>((resolve) => {
            releaseSlow = () => {
              slowReleased.set(true);
              resolve();
            };
          });
        }
        const next = makeRustView(id, name, true, true, true);
        if (!slowRust) {
          rustMap.update((m) => ({ ...m, [id]: next }));
          sync();
        }
        return { host: next } as T;
      }
      return { host: rustMap()[id] } as T;
    }
    return undefined as T;
  };

  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Settings
            initial={initial}
            layout={layout()}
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
          <View style={{ paddingTop: 12 }}>
            <If when={url.includes("dynamic") || slowRust}>
              <View style={{ flexDirection: "row" }}>
                <Button
                  label="Toggle machines"
                  onPress={() => {
                    single = !single;
                    sync();
                  }}
                />
                <Button
                  label="Change service"
                  onPress={() => {
                    host.address.set({ origin: "http://second.invalid" });
                  }}
                />
                <If when={slowRust}>
                  <Button
                    testID="release-slow"
                    label="Release slow"
                    onPress={() => releaseSlow?.()}
                  />
                </If>
              </View>
            </If>
            <If when={slowRust}>
              <Text>{`SlowReleased: ${slowReleased()}`}</Text>
            </If>
            <Text>{`Calls: ${calls().join(" | ")}`}</Text>
          </View>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
