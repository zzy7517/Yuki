import type { ComputerUseApp, ComputerUseStatus } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { Screen, type Layout } from "../../src/components";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { NotificationHost } from "../../src/components/notifications";
import type { SettingsSection } from "../../src/pages/settings/overview";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

/*
 * Settings on a host that declares computer use, as a Mac's does. The opening URL names what
 * the host says (yuki://fixture/<name>):
 *   ready         the helper is up, both permissions allowed, nothing enabled yet
 *   on            enabled, asking first, two apps allowed
 *   paused-user   enabled and paused by the person
 *   auto          enabled, not asking
 *   no-apps       enabled, nothing on the allow list
 *   permissions   both permissions still to allow
 *   helper-missing, helper-mismatch, accessibility-missing, screen-recording-missing,
 *   screen-recording-expired, helper-error   one thing in the way, by its code
 *   idle          the helper is there and not started in this run of the host: nothing wrong
 *   status-only   only `computerUse.status` is declared: no helper to talk to
 *   helper-uncoded, problem-unknown, paused-other   three statuses the contract does not give,
 *                 as a host of another version might: the helper in error with no problem code;
 *                 a problem code no client knows yet; a pause with a reason other than the
 *                 person's
 *   stale-code    the page was shown a code the host no longer holds: a loosening is refused
 *                 for the code
 *   other-refusal a loosening is refused in the host's own sentence, with no code
 *   none          nothing of computer use is declared
 * The host's rules are kept here as it keeps them: turning on, switching to "Don't ask" and
 * resuming need the code, which is the same for as long as the host runs, and every write
 * publishes the status again.
 */

const all = [
  "computerUse.status",
  "computerUse.requestPermission",
  "computerUse.setEnabled",
  "computerUse.setApproval",
  "computerUse.revokeApp",
  "computerUse.pause",
  "computerUse.resume",
];

const bothAllowed = { accessibility: true, screenRecording: true };

/** The host's code: four digits, the same for as long as it runs. */
const code = "1111";

const ready: ComputerUseStatus = {
  helper: "ok",
  helperVersion: "1.2.0",
  helperProtocol: 1,
  enabled: false,
  approval: "ask",
  paused: false,
  pausedReason: null,
  permissions: bothAllowed,
  screenRecordingExpired: false,
  problem: null,
  proofCode: code,
};

const withState = (change: Partial<ComputerUseStatus>): ComputerUseStatus => ({
  ...ready,
  ...change,
});

const notes: ComputerUseApp = {
  bundleId: "com.apple.Notes",
  appName: "Notes",
  signer: "Software Signing",
  approvedAt: 1,
  lastUsedAt: Date.now() - 3_600_000,
  useCount: 4,
};

const terminal: ComputerUseApp = {
  bundleId: "com.apple.Terminal",
  appName: "Terminal",
  approvedAt: 2,
  lastUsedAt: null,
  useCount: 0,
};

interface Scenario {
  ops?: string[];
  status: ComputerUseStatus;
  apps?: ComputerUseApp[];
}

/** A status the contract does not give, as a host of another version might send it. */
const fromAnotherVersion = (
  change: Record<string, unknown>,
): ComputerUseStatus => ({
  ...ready,
  ...change,
});

const scenarios: Record<string, Scenario> = {
  ready: { status: ready },
  on: {
    status: withState({ enabled: true }),
    apps: [notes, terminal],
  },
  "paused-user": {
    status: withState({ enabled: true, paused: true, pausedReason: "user" }),
  },
  auto: { status: withState({ enabled: true, approval: "auto" }) },
  "no-apps": { status: withState({ enabled: true }), apps: [] },
  permissions: {
    status: withState({
      permissions: { accessibility: false, screenRecording: false },
      problem: "accessibility_missing",
    }),
  },
  "helper-missing": {
    status: withState({
      helper: "missing",
      helperVersion: null,
      helperProtocol: null,
      permissions: null,
      problem: "helper_missing",
    }),
  },
  "helper-mismatch": {
    status: withState({
      helper: "mismatch",
      helperProtocol: 7,
      permissions: null,
      problem: "helper_mismatch",
    }),
  },
  "accessibility-missing": {
    status: withState({
      permissions: { accessibility: false, screenRecording: true },
      problem: "accessibility_missing",
    }),
  },
  "screen-recording-missing": {
    status: withState({
      permissions: { accessibility: true, screenRecording: false },
      problem: "screen_recording_missing",
    }),
  },
  "screen-recording-expired": {
    status: withState({
      screenRecordingExpired: true,
      problem: "screen_recording_expired",
    }),
  },
  "helper-error": {
    status: withState({
      helper: "error",
      permissions: null,
      problem: "helper_error",
    }),
  },
  idle: {
    status: withState({
      helper: "idle",
      helperVersion: null,
      helperProtocol: null,
      permissions: null,
    }),
  },
  "status-only": {
    ops: ["computerUse.status"],
    status: withState({
      helper: "missing",
      helperVersion: null,
      helperProtocol: null,
      permissions: null,
      problem: "helper_missing",
    }),
  },
  "helper-uncoded": {
    status: withState({ helper: "error", permissions: null }),
  },
  "problem-unknown": {
    status: fromAnotherVersion({ problem: "not_in_this_contract" }),
  },
  "paused-other": {
    status: fromAnotherVersion({
      enabled: true,
      paused: true,
      pausedReason: "session",
    }),
  },
  "stale-code": { status: ready },
  "other-refusal": { status: ready },
  none: { ops: [], status: ready },
};

const noop = () => {};

/** The fields a call carries, read one by one as the host reads them. */
function fields(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null ? { ...args } : {};
}

/** The layout a window of this width gets, as the client's rule has it. */
function layoutOf(width: number): Layout {
  if (width < 600) {
    return "phone";
  }
  return width < 1200 ? "tablet" : "desktop";
}

function Fixture() {
  const url = UrlScheme.url() ?? "yuki://fixture/ready";
  const name = url.replace("yuki://fixture/", "").split(/[/?]/u)[0] ?? "";
  // `<scenario>-directory` opens on the directory, as a phone does before a section is picked.
  const directory = name.endsWith("-directory");
  const scenario = directory ? name.slice(0, -"-directory".length) : name;
  const given = scenarios[scenario] ?? { status: ready };
  const initial: SettingsSection = directory ? "Agents" : "Computer use";
  const host = createHost();
  host.everConnected.set(true);
  const calls = signal<string[]>([]);
  const status = signal<ComputerUseStatus>(given.status);
  const apps = signal<ComputerUseApp[]>(given.apps ?? []);
  const ops = [
    // So the entry's place can be read: right after Plugins.
    "plugins.setEnabled",
    ...(given.ops ?? all),
  ];
  const sync = (): void => {
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops,
      targets: {
        ...prev.targets,
        plugins: { version: 1, revisions: {}, sections: { list: [] } },
        computerUse: {
          version: 1,
          revisions: {},
          sections: { status: status(), apps: apps() },
        },
      },
    }));
  };
  sync();

  /** The code the host holds. The page of `stale-code` was shown one the host has replaced. */
  const counts = scenario === "stale-code" ? "2222" : code;
  /** What the host does after a write: the status published again, with the same code. */
  const publish = (change: Partial<ComputerUseStatus>): ComputerUseStatus => {
    status.set({ ...status(), ...change, proofCode: code });
    sync();
    return status();
  };
  const need = (proof: unknown): void => {
    if (typeof proof !== "string" || proof.trim() === "") {
      throw new WireError(
        "server",
        "Type the four-digit code shown on the Computer Use page.",
        { code: "proof_required" },
      );
    }
    if (proof.trim() !== counts) {
      throw new WireError(
        "server",
        "That is not the code shown on the Computer Use page. Read it again and retry.",
        { code: "proof_wrong" },
      );
    }
  };
  Object.assign(host, {
    call: async (target: string, action: string, input?: unknown) => {
      calls.update((list) => [
        ...list,
        `${target}.${action} ${JSON.stringify(input ?? {})}`,
      ]);
      if (target !== "computerUse") {
        return undefined;
      }
      const data = fields(input);
      // Asked for the status, the host starts its helper if it is not up. Its answer carries
      // the published code; a code of its own is put there to prove which one the page reads.
      if (action === "status") {
        return { ...status(), proofCode: "9999" };
      }
      const loosening =
        (action === "setEnabled" && data.enabled === true) ||
        (action === "setApproval" && data.approval === "auto") ||
        action === "resume";
      if (scenario === "other-refusal" && loosening) {
        throw new WireError("server", "The helper is not running.");
      }
      switch (action) {
        case "setEnabled": {
          const enabled = data.enabled === true;
          if (enabled && !status().enabled) {
            need(data.proof);
          }
          return publish({ enabled, problem: null });
        }
        case "setApproval": {
          const approval = data.approval === "auto" ? "auto" : "ask";
          if (approval === "auto" && status().approval !== "auto") {
            need(data.proof);
          }
          return publish({ approval });
        }
        case "pause":
          // Only a person pauses it, from this page.
          return publish({ paused: true, pausedReason: "user" });
        case "resume":
          need(data.proof);
          return publish({ paused: false, pausedReason: null });
        case "requestPermission": {
          const kind =
            data.kind === "screenRecording"
              ? "screenRecording"
              : "accessibility";
          // The system prompt did its work for the one asked for.
          const allowed = status().permissions;
          const both = {
            accessibility:
              kind === "accessibility" || allowed?.accessibility === true,
            screenRecording:
              kind === "screenRecording" || allowed?.screenRecording === true,
          };
          return publish({
            permissions: both,
            screenRecordingExpired: false,
            problem:
              both.accessibility && both.screenRecording
                ? null
                : status().problem,
          });
        }
        case "revokeApp":
          apps.update((list) =>
            list.filter((app) => app.bundleId !== data.bundleId),
          );
          return publish({});
        default:
          return undefined;
      }
    },
  });

  const layout = (): Layout => layoutOf(windowSize().width);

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
            <Text>{`Calls: ${calls().join(" | ")}`}</Text>
          </View>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
