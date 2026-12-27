import {
  type Layout,
  Button,
  Label,
  Fonts,
  Palette,
  Screen,
} from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import type {
  UpgradeCheckView,
  UpgradeStatusView,
} from "@yuki/client-contracts";
import type { WireSocketEvents } from "@yuki/client-transport";
import { palette } from "../../src/components";
import {
  appInfo,
  cleanup,
  colorScheme,
  effect,
  mount,
  signal,
  Storage,
  View,
} from "nsh";

import { storedPalette } from "../../src/app/appearance-preferences";

import { UpgradeOverlay } from "../../src/app/upgrade-overlay";
import { UpdateSettings } from "../../src/pages/settings/updates/update";
import { createHost, Host } from "../../src/services/host";

// Settings › Update as it stands in each of its states, and the update's own screen. Storage
// `layout` is `phone`, `tablet`, or `desktop` (default `desktop`);
// `yuki.appearance.palette` picks the skin (default `default`); `standing` is `up-to-date`,
// `behind`, `failed`, `blocked`, or `none` (nothing checked); `page` is `settings`, `overlay`,
// `watch` (poll the stub network), or `connected` (also drive the real wire);
// for the overlay, `phase` and `state` (a state other than `running` is shown as how the update
// that was followed ended), `unreachable` (`1`: the host is away), and `error` (any word).

const first = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4";
const second = "b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4ef";

const busy = [
  { kind: "task" as const, number: 7, name: "Tidy the inbox" },
  { kind: "reply" as const, name: "Standup" },
];

const upToDate: UpgradeCheckView = {
  commit: first,
  branch: "main",
  commitAt: "2026-12-17T14:02:00+08:00",
  target: first,
  targetAt: "2026-12-17T14:02:00+08:00",
  behind: 0,
  ahead: 0,
  commits: [],
  available: false,
  blocked: null,
  reason: null,
  dirty: [],
  busy: [],
  supervised: true,
  webDir: null,
  checkedAt: 0,
  error: null,
  remotes: [],
};

/** The four SSH hosts of the `behind` view, one in each state. */
const remotes = [
  { machineId: "m-box", name: "buildbox", state: "current" as const },
  { machineId: "m-lab", name: "lab", state: "pending" as const },
  { machineId: "m-old", name: "old-node", state: "older" as const },
  { machineId: "m-far", name: "far", state: "offline" as const },
];

/** The three commits the upstream is ahead: the page lists them. */
const commits = [
  {
    sha: "c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f",
    subject: "Inbox: fold the title",
    at: "2026-12-17T18:00:00+08:00",
  },
  {
    sha: "d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6",
    subject: "Fix the phone sheet",
    at: "2026-12-17T20:00:00+08:00",
  },
  {
    sha: second,
    subject: "Add the update of the checkout",
    at: "2026-12-18T09:30:00+08:00",
  },
];

const views: Record<string, UpgradeCheckView> = {
  "up-to-date": upToDate,
  behind: {
    commit: first,
    branch: "main",
    commitAt: "2026-12-17T14:02:00+08:00",
    target: second,
    targetAt: "2026-12-18T09:30:00+08:00",
    behind: 3,
    ahead: 0,
    commits,
    available: true,
    blocked: null,
    reason: null,
    dirty: [],
    busy,
    remotes,
    supervised: true,
    webDir: null,
    checkedAt: 0,
    error: null,
  },
  failed: {
    ...upToDate,
    target: null,
    targetAt: null,
    error: "the upstream could not be reached: Permission denied (publickey).",
  },
  blocked: {
    ...upToDate,
    target: second,
    targetAt: "2026-12-18T09:30:00+08:00",
    behind: 1,
    commits: commits.slice(2),
    available: true,
    blocked: "dirty",
    reason:
      "the checkout has changes not committed (src/a.ts, src/b.ts): commit or stash them first",
    dirty: ["src/a.ts", "src/b.ts"],
  },
  // Behind its upstream and free to be updated, for all that the host cannot say whether an
  // update is already going on: nothing is started over what may be one.
  "status-unreadable": {
    ...upToDate,
    target: second,
    targetAt: "2026-12-18T09:30:00+08:00",
    behind: 1,
    commits: commits.slice(2),
    available: true,
    blocked: "status-unreadable",
    reason:
      "whether an update is under way cannot be read from this host's status file (upgrade-status.json in its data directory), so another is not started: if no update is going on, take that file away and check again",
  },
};

void Promise.all(
  [
    "mac",
    "page",
    "layout",
    "standing",
    "phase",
    "state",
    "unreachable",
    "error",
  ].map((key) =>
    Storage.getItem(key).then((value) => [key, value ?? ""] as const),
  ),
).then((entries) => {
  const props: Record<string, string> = Object.fromEntries(entries);
  const stored = Storage.getItem("yuki.appearance.palette");
  void stored.then((skin) => {
    mount(() => <Fixture props={props} skin={skin ?? ""} />);
  });
});

function Fixture(props: { props: Record<string, string>; skin: string }) {
  const stored = props.props;
  const resolved: Layout =
    stored.layout === "phone" || stored.layout === "tablet"
      ? stored.layout
      : "desktop";
  const paletteId = signal(storedPalette(props.skin));
  const fonts = signal({ interface: "", mono: "" });
  const page = stored.page || "settings";
  const sent = signal<string[]>([]);
  const sockets: WireSocketEvents[] = [];
  const mac = stored.mac;
  let started = false;
  const record = (event: string) => {
    sent.update((all) => [...all, event]);
  };
  const host = createHost({
    ...(mac
      ? {
          macInstaller: {
            version: mac === "reopened" ? "1.2.0" : "1.1.0",
            commit: mac === "reopened" ? second : first,
            async check() {
              record("manifest");
              if (mac === "slow") {
                await new Promise((resolve) => {
                  setTimeout(resolve, 4000);
                });
              }
              if (mac === "signature") {
                throw new Error("Invalid signature");
              }
              if (mac === "current") {
                return null;
              }
              const base =
                mac === "both"
                  ? "https://github.com/example/yuki-downloads/releases/download"
                  : "https://fixture.invalid";
              return {
                version: "1.2.0",
                url: `${base}/v1.2.0-${mac === "bad-tag" ? "dev" : second}/Yuki-1.2.0-macos-aarch64.tar.gz`,
                canInstall: mac !== "readonly",
                shell: false,
              };
            },
            async download() {
              record("download");
              if (mac === "slow-download") {
                await new Promise((resolve) => {
                  setTimeout(resolve, 4000);
                });
              }
              if (mac === "corrupt") {
                throw new Error("Wrong hash");
              }
            },
            async install() {
              record("restart");
              if (mac === "install") {
                throw new Error("Install refused");
              }
              await new Promise<void>(() => {});
            },
          },
        }
      : {}),
    openSocket: (_address, events) => {
      sockets.push(events);
      events.open();
      if (mac === "both" && sockets.length > 1) {
        setTimeout(greet, 2000);
      }
      if (mac?.startsWith("proof-") && sockets.length > 1) {
        setTimeout(() => {
          events.message(
            JSON.stringify({
              type: "error",
              code: "protocol_mismatch",
              protocolVersion: PROTOCOL_VERSION + 1,
              message: "Update required",
            }),
          );
        }, 100);
      }
      return {
        close: () => {},
        send: (raw) => {
          const { target, action, requestId, args } = JSON.parse(raw);
          if (target !== "upgrade") {
            return;
          }
          record(
            mac && action === "start"
              ? `start ${args.release} ${args.force}`
              : action,
          );
          if (action === "start") {
            started = true;
          }
          const old =
            mac &&
            !started &&
            !["app-only", "install", "reopened", "modified"].includes(mac);
          if (stored.standing === "current") {
            events.message(
              JSON.stringify({
                type: "reply",
                ok: false,
                requestId,
                error:
                  action === "start" ? "Already at upstream" : "Check failed",
                problem: {
                  code:
                    action === "start"
                      ? "upgrade_up_to_date"
                      : "upgrade_check_failed",
                },
              }),
            );
            return;
          }
          events.message(
            JSON.stringify({
              type: "reply",
              ok: true,
              requestId,
              result:
                action === "start"
                  ? { id: "u1" }
                  : {
                      ...upToDate,
                      ...(old ? views.behind : {}),
                      releasePin: true,
                      ...(mac === "modified"
                        ? { blocked: "dirty", dirty: ["README.md"] }
                        : {}),
                      commit: old ? first : second,
                      target: second,
                      runningCommit: old || mac === "wrong" ? first : second,
                    },
            }),
          );
        },
      };
    },
  });
  let edited = false;
  effect(() => {
    if (mac === "proof-draft" && host.mac.installing()) {
      const timer = setTimeout(() => {
        edited = true;
      }, 200);
      cleanup(() => {
        clearTimeout(timer);
      });
    }
  });
  host.mac.setGuard(
    async () =>
      !edited && mac !== "dirty" && !(mac === "late-draft" && started),
  );
  const greet = () =>
    sockets.at(-1)?.message(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        state: {},
        mounted: [],
        ops: ["upgrade.check", "upgrade.start", "upgrade.cancel"].map(
          (name) => ({
            name,
            target: name.slice(0, name.lastIndexOf(".")),
            action: name.slice(name.lastIndexOf(".") + 1),
          }),
        ),
      }),
    );
  if (page !== "connected") {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: ["upgrade.check", "upgrade.start", "upgrade.cancel"],
    }));
    host.call = (async (target: string, action: string, args?: unknown) => {
      sent.update((all) => [
        ...all,
        `${target}.${action} ${JSON.stringify(args)}`,
      ]);
      if (target === "upgrade" && action === "start") {
        return { id: "u1" };
      }
      return {};
    }) as typeof host.call;
  }
  if (page === "connected") {
    host.start({ origin: "http://fixture.invalid", token: "private-token" });
    greet();
    host.upgradeCheck.set(
      mac ? { ...expectPresent(views.behind), releasePin: true } : views.behind,
    );
  } else if (page === "watch") {
    host.watchUpgrade({ origin: "http://example.invalid" });
  } else if (page === "settings") {
    if (stored.standing !== "none") {
      host.upgradeCheck.set(views[stored.standing ?? "up-to-date"]);
    }
  } else {
    const state = (stored.state || "running") as UpgradeStatusView["state"];
    const phase = (stored.phase || "installing") as UpgradeStatusView["phase"];
    const status: UpgradeStatusView = {
      id: "u1",
      state,
      phase,
      from: first,
      to: second,
      startedAt: Date.now() - 95_000,
      ...(state === "running" && phase === "waiting" ? { busy } : {}),
      ...(stored.error === ""
        ? {}
        : { error: "the host was stopped during the update" }),
      log: [
        "updating main from a1b2c3d to b2c3d4e",
        "$ pnpm install --frozen-lockfile",
      ],
    };
    host.upgrade.set(status);
    if (state !== "running") {
      host.upgradeOutcome.set(status);
    }
    host.upgradeUnreachable.set(stored.unreachable === "1");
  }
  const c = () => palette(colorScheme(), paletteId());
  return (
    <Palette.Provider value={c}>
      <Fonts.Provider value={fonts}>
        <Screen.Provider value={() => resolved}>
          <Host.Provider value={host}>
            <View
              testID={appInfo().development ? "development" : "release"}
              style={{ flex: 1 }}
            >
              <If when={page === "settings" || page === "connected"}>
                <UpdateSettings layout={resolved} />
              </If>
              <If when={page !== "settings"}>
                <UpgradeOverlay layout={resolved} />
              </If>
              <If when={page === "connected"}>
                <Button label="Drop" onPress={() => sockets.at(-1)?.close()} />
                <Button label="Greet" onPress={greet} />
              </If>
              <View testID="sent">
                <Label>{sent().join(" | ")}</Label>
              </View>
            </View>
          </Host.Provider>
        </Screen.Provider>
      </Fonts.Provider>
    </Palette.Provider>
  );
}
