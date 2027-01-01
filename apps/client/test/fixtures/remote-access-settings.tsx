import { type Layout, Screen } from "../../src/ui";
import type {
  MachineView,
  RelayDeviceView,
  RelayPairingCodeView,
  RelayStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";

import { keymap, mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import type { SettingsSection } from "../../src/pages/settings/overview";
import { RemoteAccessSettings } from "../../src/pages/settings/remote-access";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

const noop = () => {};

const primaryMachine: MachineView = {
  id: "m-studio",
  kind: "primary",
  name: "studio",
  status: "online",
  os: "linux",
  platform: "linux",
  home: "/home/dev",
  version: "0.1.0",
  build: "current",
  lastSeenAt: null,
  updateError: null,
} as unknown as MachineView;

const SAMPLE_URI =
  "yuki://pair?v=2&code=eyJ2IjoxLCJob3N0Ijoic3R1ZGlvIiwicmVsYXkiOiJ3czovLzE5Mi4xNjguMS4xMDo4Nzk5In0";

const OVERSIZED_URI = `yuki://pair?v=2&code=${"A".repeat(4000)}`;

function makePairing(
  url: string,
  mode: "relay-only" | "auto",
  uri: string,
): RelayPairingCodeView {
  return {
    uri,
    expiresAt: Date.now() + 600_000,
    offer: {
      v: 2,
      relayHostId: "host-id-01",
      hostName: "studio",
      hostX25519PubB64: "xpub",
      hostEd25519PubB64: "edpub",
      directOrigins: ["http://192.168.1.10:8788"],
      pairNonce: "nonce-1",
      expiresAt: Date.now() + 600_000,
      relay: {
        url,
        relayEpoch: 1,
        inviteToken: "invite-token-1",
        inviteExpiresAt: Date.now() + 600_000,
      },
      mode,
    },
  };
}

function parseVariant(): {
  mode: string;
  initial: SettingsSection;
  standalone: boolean;
} {
  const raw = UrlScheme.url() ?? "yuki://fixture/disabled";
  const withoutScheme = raw.replace(/^yuki:\/\/fixture\//u, "");
  const [mode = "disabled", query = ""] = withoutScheme.split("?");
  const params = new URLSearchParams(query);
  const initial = (params.get("initial") as SettingsSection | null) ?? "Agents";
  const standalone = params.get("standalone") === "1";
  return { mode, initial, standalone };
}

function Fixture() {
  const { mode, initial, standalone } = parseVariant();
  const host = createHost();
  const calls = signal<string[]>([]);

  const initialStatus = (): RelayStatusView => {
    switch (mode) {
      case "connected":
      case "local-switch":
      case "pair-only":
      case "oversized-qr":
      case "revoke-fail":
        return {
          configured: true,
          url: "ws://192.168.1.10:8799",
          status: "connected",
          relayHostId: "host-id-01",
          relayEpoch: 1,
          activeClients: 1,
          error: null,
        };
      case "error":
        return {
          configured: true,
          url: "ws://192.168.1.10:8799",
          status: "error",
          relayHostId: "host-id-01",
          relayEpoch: 1,
          activeClients: 0,
          error: "Relay server refused connection",
        };
      default:
        return {
          configured: false,
          url: null,
          status: "disabled",
          relayHostId: "host-id-01",
          relayEpoch: 1,
          activeClients: 0,
          error: null,
        };
    }
  };

  const initialDevices = (): RelayDeviceView[] => {
    if (
      mode === "connected" ||
      mode === "pair-only" ||
      mode === "revoke-fail"
    ) {
      return [
        {
          id: "dev-iphone",
          name: "iPhone 16",
          createdAt: Date.now() - 86_400_000,
          lastSeenAt: Date.now() - 60_000,
          revokedAt: null,
          connected: true,
        },
        {
          id: "dev-ipad",
          name: "iPad mini",
          createdAt: Date.now() - 172_800_000,
          lastSeenAt: null,
          revokedAt: null,
          connected: false,
        },
        {
          id: "dev-revoked",
          name: "Old Android",
          createdAt: Date.now() - 300_000_000,
          lastSeenAt: null,
          revokedAt: Date.now() - 100_000,
          connected: false,
        },
      ];
    }
    return [];
  };

  const relayStatus = signal<RelayStatusView>(initialStatus());
  const relayDevices = signal<RelayDeviceView[]>(initialDevices());

  const ops = (): string[] => {
    if (mode === "unsupported") {
      return ["machines.list"];
    }
    if (mode === "pair-only") {
      return ["machines.list", "relay.createPairingCode"];
    }
    const base = [
      "machines.list",
      "relay.status",
      "relay.devices",
      "relay.configure",
      "relay.createPairingCode",
      "relay.revokeDevice",
    ];
    if (
      mode === "local-disabled" ||
      mode === "local-delayed" ||
      mode === "local-fail" ||
      mode === "local-switch"
    ) {
      return [...base, "relay.startLocal"];
    }
    return base;
  };

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: ops(),
      targets: {
        ...state.targets,
        agents: { version: 1, revisions: {}, sections: { list: [] } },
        machines: {
          version: 1,
          revisions: {},
          sections: { list: [primaryMachine] },
        },
        ...(mode === "unsupported"
          ? {}
          : {
              relay: {
                version: 1,
                revisions: {},
                sections: {
                  status: relayStatus(),
                  devices: relayDevices(),
                },
              },
            }),
      },
    }));
  };
  sync();
  keymap.bind(
    "x",
    () => {
      relayStatus.set({
        ...relayStatus(),
        configured: false,
        url: null,
        status: "disabled",
        activeClients: 0,
        error: null,
      });
      sync();
    },
    { when: "always" },
  );

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (target === "relay" && action === "configure") {
      const { url } = (args ?? {}) as { url: string | null };
      if (mode === "configure-fail") {
        throw new WireError(
          "server",
          "Relay URL must use ws://, wss://, http://, or https://",
        );
      }
      if (url === null) {
        relayStatus.set({
          ...relayStatus(),
          configured: false,
          url: null,
          managedLocal: false,
          status: "disabled",
          activeClients: 0,
          error: null,
        });
      } else {
        relayStatus.set({
          ...relayStatus(),
          configured: true,
          url,
          managedLocal: false,
          status: "connected",
          error: null,
        });
      }
      sync();
      return relayStatus() as T;
    }
    if (target === "relay" && action === "startLocal") {
      if (mode === "local-fail") {
        throw new WireError("server", "No LAN IP address found.", {
          code: "no_lan_network",
        });
      }
      relayStatus.set({
        ...relayStatus(),
        configured: true,
        url: "ws://192.168.1.42:8799",
        managedLocal: true,
        status: "connected",
        activeClients: 0,
        error: null,
      });
      if (mode === "local-delayed") {
        setTimeout(sync, 120);
      } else {
        sync();
      }
      return relayStatus() as T;
    }
    if (target === "relay" && action === "createPairingCode") {
      const { mode: routeMode = "relay-only" } = (args ?? {}) as {
        mode?: "relay-only" | "auto";
      };
      const uri = mode === "oversized-qr" ? OVERSIZED_URI : SAMPLE_URI;
      return makePairing(
        relayStatus().url ?? "ws://192.168.1.10:8799",
        routeMode,
        uri,
      ) as T;
    }
    if (target === "relay" && action === "revokeDevice") {
      if (mode === "revoke-fail") {
        throw new WireError("server", "Could not revoke device");
      }
      const { deviceId } = args as { deviceId: string };
      relayDevices.update((all) =>
        all.map((d) =>
          d.id === deviceId
            ? { ...d, revokedAt: Date.now(), connected: false }
            : d,
        ),
      );
      sync();
      return { revoked: true } as T;
    }
    return {} as T;
  };

  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <If
            when={standalone}
            else={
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
            }
          >
            <RemoteAccessSettings phone={layout() === "phone"} />
          </If>
        </View>
        <NotificationHost />
      </Screen.Provider>
      <Text>{calls().join("\n")}</Text>
    </Host.Provider>
  );
}

mount(Fixture);
