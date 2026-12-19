import type {
  UpgradeCheckView,
  UpgradeStatusView,
} from "@eta/client-contracts";
import type { Layout } from "../../src/components";
import { colorScheme, mount, signal, Storage, View } from "nsh";
import { Label } from "../../src/components";
import { storedPalette } from "../../src/app/appearance-preferences";
import { palette, Palette, Screen } from "../../src/components";
import { WindowTheme } from "../../src/components/window-style";
import { UpgradeOverlay } from "../../src/app/upgrade-overlay";
import { UpdateSettings } from "../../src/pages/settings/updates/update";
import { createHost, Host } from "../../src/services/host";

// Settings › Update as it stands in each of its states, and the update's own screen. Storage
// `layout` is `phone`, `tablet`, or `desktop` (default `desktop`);
// `eta.appearance.palette` picks the skin (default `default`); `standing` is `up-to-date`,
// `behind`, `failed`, `blocked`, or `none` (nothing checked); `page` is `settings`, `overlay`,
// or `watch` (poll the stub network);
// for the overlay, `phase` and `state` (a state other than `running` is shown as how the update
// that was followed ended), `unreachable` (`1`: the host is away), and `error` (any word).

const first = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4";
const second = "b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e";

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
};

void Promise.all(
  ["page", "layout", "standing", "phase", "state", "unreachable", "error"].map(
    (key) => Storage.getItem(key).then((value) => [key, value ?? ""] as const),
  ),
).then((entries) => {
  const props: Record<string, string> = Object.fromEntries(entries);
  const stored = Storage.getItem("eta.appearance.palette");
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
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["upgrade.check", "upgrade.start", "upgrade.cancel"],
  }));
  const sent = signal<string[]>([]);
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
  const page = stored.page || "settings";
  if (page === "watch") {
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
      <WindowTheme paletteId={paletteId} fonts={fonts}>
        <Screen.Provider value={() => resolved}>
          <Host.Provider value={host}>
            <View style={{ flex: 1 }}>
              <If when={page === "settings"}>
                <UpdateSettings layout={resolved} />
              </If>
              <If when={page !== "settings"}>
                <UpgradeOverlay layout={resolved} />
              </If>
              <View testID="sent">
                <Label>{sent().join(" | ")}</Label>
              </View>
            </View>
          </Host.Provider>
        </Screen.Provider>
      </WindowTheme>
    </Palette.Provider>
  );
}
