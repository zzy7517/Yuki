import { isRecord } from "@yuki/json";
import { expectPresent } from "../../../../test/expect-present";
import { scriptedCall } from "./scripted-call";
import { layerMachine, layerOps } from "./layerfs-machine";
import type {
  MachineResourcesResult,
  MachineResourcesView,
  MachineView,
  ProjectView,
  ProvidersView,
  SshConfigHostResolved,
  SshConfigHostView,
  SshConnection,
  SshCredentialPrompt,
  SshFailure,
  SshHostView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { signal, type Signal } from "nsh";
import { createHost } from "../../src/services/host";

// A host with SSH hosts, for the fixtures of the SSH hosts page, its dialogs and the host
// picker: one host in every state a connection has (connected, connecting, deploying,
// reconnecting, a refused sign-in, a reconnecting that gave up, an error, and one simply not
// connected), in the two groups they come by.
export const FIXED_SSH_NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const now = Date.now();

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const studioResources: MachineResourcesView = {
  sampledAt: now,
  cpu: { logicalCores: 8, usedCores: 2.0, percent: 25, loadAvg1m: 1.4 },
  memory: {
    usedBytes: 12 * GIB,
    totalBytes: 32 * GIB,
    availableBytes: 20 * GIB,
    usedPercent: 38,
    pressure: "normal",
  },
  disk: { freeBytes: 180 * GIB, totalBytes: 500 * GIB, usedPercent: 64 },
};

const labResourcesAlert: MachineResourcesView = {
  sampledAt: now,
  cpu: { logicalCores: 16, usedCores: 14.4, percent: 90, loadAvg1m: 14.2 },
  memory: {
    usedBytes: 61 * GIB,
    totalBytes: 64 * GIB,
    availableBytes: 3 * GIB,
    usedPercent: 95,
    pressure: "critical",
  },
  disk: { freeBytes: 5 * GIB, totalBytes: 200 * GIB, usedPercent: 98 },
};

const studio: MachineView = {
  id: "m-studio",
  kind: "primary",
  name: "studio",
  status: "online",
  fingerprint: null,
  home: "/home/dev",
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

/** A standing connection, as the host of the third phase keeps one. */
const connection = (
  status: SshConnection["status"],
  extra: Partial<SshConnection> = {},
): SshConnection => ({
  status,
  stage: null,
  failure: null,
  remote: null,
  attempts: 0,
  at: now - 1000,
  ...extra,
});

/** What the program on the computer said of itself, once connected. */
const remote = {
  version: "9f2c71e",
  nodeVersion: "v24.11.1",
  platform: "linux",
  arch: "x64",
  libc: "glibc",
};

/** The host's own sentences for a sign-in that was refused (`apps/host/src/ssh/failure.ts`). */
const refused: SshFailure = {
  kind: "auth",
  text: "The host did not accept a key: the user name may be wrong, the key may not be allowed there, or it is not loaded in the ssh agent.",
  next: "Check the user name and the key; load an encrypted key with ssh-add, then try again.",
};
const unreachable: SshFailure = {
  kind: "unreachable",
  text: "There is no network route to the host.",
  next: "Check the network or the VPN, then try again.",
};
/** A failure to bring the program up, as the host of the third phase tells it: one sentence, with what to do. */
const noRoom: SshFailure = {
  kind: "other",
  text: "The host has not enough free disk space to keep a backup of the program's data while starting it.",
  next: "Free up space on the host, then connect again.",
};

const base: SshHostView = {
  id: "s-x",
  machineId: "m-x",
  name: "x",
  host: "x",
  port: 22,
  username: "",
  identityFile: "",
  proxyCommand: "",
  jumpHost: "",
  configHost: null,
  source: "manual",
  home: null,
  os: null,
  lastTest: null,
  createdAt: now - 1e6,
  updatedAt: now,
};

/** Why the remote program did not start on a host, as the host of the third phase tells it: one sentence, with what to do. */
const programNotStarted: SshFailure = {
  kind: "other",
  text: "The host's system has no glibc, so the program's build does not load there.",
  next: "Use a host with glibc, or one of the musl builds when there is one.",
};
/** What the remote program said of itself on `lab`, by what the URL says of it (nothing special: it runs). */
const programOf = (variant: string): SshConnection["program"] | undefined =>
  variant.includes("program-failed")
    ? { status: "failed", failure: programNotStarted }
    : variant.includes("program-update")
      ? { status: "update-pending", failure: null }
      : undefined;
/** `lab` once connected, with what the URL says of its remote program. */
const labUp = (variant: string): SshHostView => {
  const { connection: standing, ...rest } = lab;
  return {
    ...rest,
    connection: {
      ...expectPresent(standing),
      program: programOf(variant),
    },
  };
};
const lab: SshHostView = {
  ...base,
  id: "s-lab",
  machineId: "m-lab",
  name: "lab",
  host: "lab",
  username: "lab",
  identityFile: "/home/dev/.ssh/id_lab",
  configHost: "lab",
  source: "ssh-config",
  home: "/home/lab",
  os: "linux",
  lastTest: { at: now - 60_000, ok: true, failure: null },
  connection: connection("connected", { remote, at: now - 50_000 }),
};

const build: SshHostView = {
  ...base,
  id: "s-build",
  machineId: "m-build",
  name: "build",
  host: "build.internal",
  port: 2222,
  username: "deploy",
  identityFile: "/home/dev/.ssh/id_build",
  connection: connection("deploying", { stage: "uploading", at: now - 4000 }),
};

const edge: SshHostView = {
  ...base,
  id: "s-edge",
  machineId: "m-edge",
  name: "edge",
  host: "edge.example",
  username: "root",
  connection: connection("connecting", { stage: "probing", at: now - 500 }),
};

const relay: SshHostView = {
  ...base,
  id: "s-relay",
  machineId: "m-relay",
  name: "relay",
  host: "relay",
  username: "op",
  configHost: "relay",
  source: "ssh-config",
  home: "/home/op",
  os: "linux",
  lastTest: { at: now - 60_000, ok: true, failure: null },
  // It stood before it dropped: the host keeps what the machine said of itself.
  connection: connection("reconnecting", {
    attempts: 3,
    at: now - 2000,
    remote,
  }),
};

const nas: SshHostView = {
  ...base,
  id: "s-nas",
  machineId: "m-nas",
  name: "nas",
  host: "nas.local",
  port: 2222,
  username: "admin",
  home: "/volume1",
  os: "linux",
  lastTest: { at: now - 120_000, ok: false, failure: refused },
  connection: connection("auth-failed", { failure: refused, at: now - 8000 }),
};

const old: SshHostView = {
  ...base,
  id: "s-old",
  machineId: "m-old",
  name: "old-box",
  host: "old.internal",
  username: "dev",
  connection: connection("reconnection-failed", {
    failure: unreachable,
    attempts: 9,
    at: now - 30_000,
  }),
};

const broken: SshHostView = {
  ...base,
  id: "s-broken",
  machineId: "m-broken",
  name: "broken",
  host: "broken.internal",
  username: "dev",
  connection: connection("error", { failure: noRoom, at: now - 15_000 }),
};

const box: SshHostView = {
  ...base,
  id: "s-box",
  machineId: "m-box",
  name: "box",
  host: "box.internal",
  username: "ada",
  lastTest: null,
};

/** A host whose key changed since it was trusted: the host stops before signing in, and no retry would mend it. */
const changedKey: SshFailure = {
  kind: "host-key",
  text: "The host's key has changed since it was trusted, so the connection was stopped before signing in.",
  next: "If the host was rebuilt, forget its old key with ssh-keygen -R as Settings › Logs says, then connect again.",
};
const vault: SshHostView = {
  ...base,
  id: "s-vault",
  machineId: "m-vault",
  name: "vault",
  host: "vault.internal",
  username: "dev",
  connection: connection("error", { failure: changedKey, at: now - 15_000 }),
};

const edgeConfig: SshConfigHostView = {
  alias: "edge",
  hostname: "edge.example",
  port: 22,
  username: "root",
  identityFile: "/home/dev/.ssh/id_edge",
  proxyCommand: "",
  jumpHost: "",
  alreadyAdded: false,
};

const configHosts: SshConfigHostView[] = [
  {
    alias: "lab",
    hostname: "127.0.0.1",
    port: 22,
    username: "lab",
    identityFile: "/home/dev/.ssh/id_lab",
    proxyCommand: "",
    jumpHost: "",
    alreadyAdded: true,
  },
  edgeConfig,
  {
    alias: "pi",
    hostname: "pi.local",
    port: 22,
    username: "pi",
    proxyCommand: "",
    jumpHost: "",
    alreadyAdded: false,
  },
];

const emptyProviders: ProvidersView = {
  providers: [],
  revision: "1",
  privateNetwork: { allow: [], loopback: false, invalid: [] },
};

/** The ops of each kind of host: the third phase's, the second's, or none. */
const opsOf = (variant: string) =>
  variant.includes("plain")
    ? []
    : variant.includes("phase2")
      ? [
          "sshHosts.add",
          "sshHosts.update",
          "sshHosts.remove",
          "sshHosts.test",
          "sshHosts.configHosts",
          "sshHosts.resolveConfigHost",
          "sshHosts.importConfig",
        ]
      : [
          "sshHosts.add",
          "sshHosts.update",
          "sshHosts.remove",
          "sshHosts.connect",
          "sshHosts.disconnect",
          "sshHosts.submit",
          "sshHosts.details",
          "sshHosts.test",
          "sshHosts.configHosts",
          "sshHosts.resolveConfigHost",
          "sshHosts.importConfig",
          // Optional legacy capability flags, used to verify the client neither renders nor queries
          // the removed remote sessions section even when a host advertises them.
          ...(variant.includes("sessions")
            ? ["sshHosts.sessions", "sshHosts.stopSession"]
            : []),
          ...(variant.includes("resources") ? ["machines.resources"] : []),
        ];

/**
 * The fake host, by what `variant` (the fixture's URL) says of it:
 *
 * - nothing special: the host of the third phase, which keeps a connection to each SSH host;
 * - "prompt": connecting `box` asks for a word first (the dialog of `sshHosts.prompt`);
 * - "program-failed" / "program-update": the remote program on `lab`, connected, did not
 *   start there / waits to be swapped for a newer one;
 * - "sessions": the host advertises `sshHosts.sessions` and `sshHosts.stopSession` in `hello.ops`;
 * - "phase2": the host of the second phase, which reaches its hosts for a command at a time
 *   (no `connect`): the rows fall back to the last test;
 * - "plain": a host without the section's op at all;
 * - "empty": no host; "single": one host; "many": more than a count can list; "slow": a test
 *   takes a moment to read; "connect-slow": a connection takes a moment to come up, long
 *   enough to be said to be being brought up; "self-reconnect": `lab`'s connection drops by
 *   itself two seconds in and comes back a second later; "in-sync": every alias of the config
 *   is added already; "one-new": one alias of the config (`pi`) is not added yet.
 *
 * Every call is logged to `calls`, one line each (`target.action {json}`), as the host was
 * given it.
 */
export function sshFakeHost(variant: string): {
  host: ReturnType<typeof createHost>;
  calls: Signal<string[]>;
  /** For a fake laid over this one: its ops and targets, kept through every publish here. */
  extra: { ops: string[]; targets: Record<string, unknown> };
} {
  const host = createHost();
  const layer = layerMachine(variant);
  const phase2 = variant.includes("phase2");
  const calls = signal<string[]>([]);
  const log = (target: string, action: string, args: unknown) => {
    calls.update((lines) => [
      ...lines,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
  };
  // The second phase's host has no connection to show: what it has is the last test's result.
  const strip = (one: SshHostView): SshHostView => {
    const { connection: _, ...rest } = one;
    return {
      ...rest,
      lastTest:
        one.lastTest ??
        (one.connection?.status === "connected"
          ? { at: now, ok: true, failure: null }
          : null),
    };
  };
  let hosts = (
    variant.includes("empty")
      ? []
      : variant.includes("single")
        ? [lab]
        : variant.includes("many")
          ? Array.from({ length: 12 }, (_, at) => ({
              ...box,
              id: `s-${at}`,
              machineId: `m-${at}`,
              name: `box-${at + 1}`,
            }))
          : [lab, build, edge, relay, nas, old, broken, vault, box]
  ).map(
    phase2
      ? strip
      : (one) =>
          one.id === "s-lab"
            ? // "lab-down": lab's connection is not up (disconnected, never dropped mid-way).
              variant.includes("lab-down")
              ? { ...labUp(variant), connection: null }
              : labUp(variant)
            : // "box-retrying": box's first connection failed and is being tried again.
              one.id === "s-box" && variant.includes("box-retrying")
              ? {
                  ...one,
                  connection: connection("reconnecting", {
                    failure: unreachable,
                    attempts: 2,
                    at: now - 3000,
                  }),
                }
              : // "stood-once": the connection reached the machine (home is known) but the
                // program never reported itself, then the tries were given up.
                one.id === "s-old" && variant.includes("stood-once")
                ? { ...one, home: "/home/dev", os: "linux" }
                : one,
  );
  if (variant.includes("same-name")) {
    hosts = [lab, { ...vault, name: lab.name }];
  }
  let prompt: SshCredentialPrompt | null = null;
  const removedConfigAliases = new Set<string>();
  const projects: ProjectView[] = [];
  const withSsh = !variant.includes("plain");
  const list = <T>(items: T[]) => ({
    version: 1,
    revisions: {},
    sections: { list: items },
  });
  /** What another fake lays over this one (its ops and targets), kept through every publish here. */
  const extra: { ops: string[]; targets: Record<string, unknown> } = {
    ops: [],
    targets: {},
  };
  const studioMachine = (): MachineView =>
    variant.includes("resources")
      ? { ...studio, resources: studioResources }
      : studio;
  const withResources = <
    T extends { id: string; connection?: SshConnection | null },
  >(
    one: T,
  ): T & { resources?: MachineResourcesView } =>
    variant.includes("resources") &&
    !variant.includes("legacy-remote") &&
    one.id === "s-lab" &&
    one.connection?.status === "connected" &&
    one.connection.program?.status !== "failed"
      ? { ...one, resources: labResourcesAlert }
      : one;
  const publish = () => {
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops: [
        ...opsOf(variant),
        ...(variant.includes("pair-phone") ? ["relay.devboxPair"] : []),
        ...(variant.includes("phone-settings")
          ? ["relay.startLocal", "relay.configure", "relay.createPairingCode"]
          : []),
        ...extra.ops,
        ...(variant.includes("layer-")
          ? layerOps
          : variant.includes("combined")
            ? ["layerfs.status"]
            : []),
      ],
      targets: {
        ...prev.targets,
        ...extra.targets,
        providers: {
          version: 1,
          revisions: {},
          sections: { config: emptyProviders },
        },
        // Like product.ts, publish the same SSH computer in both lists.
        machines: list<MachineView>([
          studioMachine(),
          ...(variant.includes("combined")
            ? hosts.map(
                (one): MachineView => ({
                  ...studio,
                  kind: "ssh",
                  id: one.machineId,
                  name: one.name,
                  status:
                    one.connection?.status === "connected" &&
                    one.connection.program?.status !== "failed"
                      ? "online"
                      : "offline",
                  ...(withResources(one).resources
                    ? { resources: withResources(one).resources }
                    : {}),
                }),
              )
            : []),
        ]),
        ...(extra.targets.projects ? {} : { projects: list(projects) }),
        ...(withSsh
          ? {
              sshHosts: {
                version: 1,
                revisions: {},
                sections: {
                  list: hosts.map(withResources),
                  ...(prompt ? { prompt } : {}),
                },
              },
            }
          : {}),
      },
    }));
  };
  publish();
  // A host the client was shown to already: what Settings lists follows what the host has, not
  // the hope that it has everything.
  host.everConnected.set(true);
  host.address.set({
    origin: "http://example.invalid",
    local: variant.includes("local-desktop"),
  });
  // With "self-reconnect" in the URL, `lab`'s connection drops by itself two seconds in and is
  // brought back by the host a second later, as a connection that dropped is: a row that is on
  // screen meanwhile sees it come and go. The drop is logged (`self.drop`), for a test to wait by.
  if (variant.includes("self-reconnect")) {
    setTimeout(() => {
      hosts = hosts.map((one) =>
        one.id === "s-lab"
          ? {
              ...one,
              connection: connection("reconnecting", {
                attempts: 1,
                at: now,
                remote,
              }),
            }
          : one,
      );
      publish();
      log("self", "drop", {});
      setTimeout(() => {
        hosts = hosts.map((one) =>
          one.id === "s-lab"
            ? {
                ...one,
                connection: connection("connected", {
                  remote,
                  at: now,
                  program: programOf(variant),
                }),
              }
            : one,
        );
        publish();
      }, 1000);
    }, 2000);
  }

  /** The connection a connect comes to, a moment later, as a real one does. */
  function comeUp(id: string) {
    const one = expectPresent(hosts.find((entry) => entry.id === id));
    let next: SshHostView;
    if (one.id === "s-nas") {
      next = {
        ...one,
        connection: connection("auth-failed", { failure: refused, at: now }),
      };
    } else if (one.id === "s-vault") {
      // Tried again, it stops before signing in as before: the key is still not the one trusted.
      next = {
        ...one,
        connection: connection("error", { failure: changedKey, at: now }),
      };
    } else {
      next = {
        ...one,
        home: "/home/ada",
        os: "linux",
        lastTest: { at: now, ok: true, failure: null },
        connection: connection("connected", {
          remote,
          at: now,
          program: one.id === "s-lab" ? programOf(variant) : undefined,
        }),
      };
    }
    hosts = hosts.map((entry) => (entry.id === id ? next : entry));
    publish();
  }
  /** How many words were asked of each host: each is asked under an id of its own, as the host does. */
  const askedOf = new Map<string, number>();
  /** The word ssh waits for while `box` is connected, with "prompt" in the URL. */
  function ask(id: string) {
    const one = expectPresent(hosts.find((entry) => entry.id === id));
    const times = (askedOf.get(id) ?? 0) + 1;
    askedOf.set(id, times);
    prompt = {
      id: times === 1 ? `p-${id}` : `p-${id}-${times}`,
      hostId: id,
      kind: one.name === "nas" ? "password" : "passphrase",
      detail: one.name === "nas" ? "admin@nas.local" : "/home/dev/.ssh/id_box",
      expiresAt: now + 120_000,
    };
    hosts = hosts.map((entry) =>
      entry.id === id
        ? {
            ...entry,
            connection: connection("connecting", {
              stage: "connecting",
              at: now,
            }),
          }
        : entry,
    );
    publish();
  }

  /** How many times each host's details/log were requested in this fixture run. */
  const detailsCount = new Map<string, number>();

  host.call = scriptedCall(async (target, action, args) => {
    log(target, action, args);
    if (target === "relay" && action === "devboxPair") {
      if (variant.includes("pair-moved") && isRecord(args)) {
        setTimeout(() => {
          hosts = hosts.map((item) =>
            item.id === args.hostId
              ? {
                  ...item,
                  name: "new-build",
                  host: "other.internal",
                  updatedAt: item.updatedAt + 1,
                }
              : item,
          );
          publish();
        }, 1000);
        if (variant.includes("late")) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 2000);
          });
        }
      }
      if (variant.includes("relay-offline")) {
        throw new WireError("server", "Relay offline", {
          code: "devbox_pair_failed",
        });
      }
      return {
        uri: "yuki://pair?v=2&code=sample",
        expiresAt: Date.now() + 5000,
      };
    }
    const input = (args ?? {}) as Record<string, string>;
    if (target === "layerfs") {
      return variant.includes("layer-")
        ? layer(action, input.machineId)
        : "available";
    }
    if (target === "machines" && action === "resources") {
      const machineId = String(input.machineId ?? "");
      if (variant.includes("legacy-remote") && machineId === "m-lab") {
        const legacy: MachineResourcesResult = {
          machineId,
          sampledAt: now,
          platform: "linux",
          machine: null,
          sessionsSupported: false,
          sessions: [],
          sessionsTruncated: false,
          totalLiveSessions: 0,
          warnings: ["remote_unsupported"],
        };
        return legacy;
      }
      const isLab = machineId === "m-lab";
      const result: MachineResourcesResult = {
        machineId,
        sampledAt: now,
        platform: "linux",
        machine: isLab ? labResourcesAlert : studioResources,
        sessionsSupported: true,
        sessions: isLab
          ? [
              {
                sessionId: "s-lab-1",
                runtimeId: "codex",
                agentId: "a-worker",
                agentName: "Worker",
                taskId: "t-42",
                taskNumber: 42,
                taskTitle: "Build release",
                running: true,
                startedAt: now - 60_000,
                memoryBytes: 2400 * MIB,
                cpuCores: 3.2,
                cpuPercentOfMachine: 20,
                processCount: 6,
                memoryKind: "rss-sum",
                quality: "estimated-tree",
              },
            ]
          : [
              {
                sessionId: "s-studio-1",
                runtimeId: "claude",
                agentId: "a-local",
                agentName: "Local",
                conversationId: "c-1",
                conversationTitle: "Refactor monitor",
                running: true,
                startedAt: now - 30_000,
                memoryBytes: 512 * MIB,
                cpuCores: 0.8,
                cpuPercentOfMachine: 10,
                processCount: 3,
                memoryKind: "rss-sum",
                quality: "estimated-tree",
              },
            ],
        sessionsTruncated: false,
        totalLiveSessions: 1,
        warnings: [],
      };
      return result;
    }
    if (target === "sshHosts" && action === "configHosts") {
      const source = variant.includes("in-sync")
        ? configHosts.map((one) => ({ ...one, alreadyAdded: true }))
        : variant.includes("one-new")
          ? configHosts.filter((one) => one.alias !== "edge")
          : configHosts;
      const activeAliases = new Set(hosts.map((one) => one.host.toLowerCase()));
      return {
        hosts: source.map((one) => {
          const key = one.alias.toLowerCase();
          const alreadyAdded = variant.includes("in-sync")
            ? true
            : activeAliases.has(key);
          return {
            ...one,
            alreadyAdded,
            ...(!alreadyAdded && removedConfigAliases.has(key)
              ? { previouslyRemoved: true }
              : {}),
          };
        }),
        configPath: "/home/dev/.ssh/config",
      };
    }
    if (target === "sshHosts" && action === "resolveConfigHost") {
      const entry =
        configHosts.find(
          (one) => one.alias.toLowerCase() === input.alias?.toLowerCase(),
        ) ?? edgeConfig;
      const configuredFiles =
        entry.identityFile !== undefined && entry.identityFile !== ""
          ? [entry.identityFile]
          : [];
      return {
        alias: entry.alias,
        hostname: entry.hostname,
        port: entry.port,
        username: entry.username,
        identityFiles:
          entry.alias === "edge"
            ? ["/home/dev/.ssh/id_edge", "/home/dev/.ssh/id_old"]
            : configuredFiles,
        proxyCommand: entry.proxyCommand ?? "",
        jumpHost: entry.jumpHost ?? "",
      } satisfies SshConfigHostResolved;
    }
    if (target === "sshHosts" && action === "connect") {
      // As on the wire, the first connection update follows the selection
      // that triggered it, outside the host picker's press handler.
      await Promise.resolve();
      // A host up already, or being brought up, is left as it is.
      const current = hosts.find((one) => one.id === input.hostId)?.connection
        ?.status;
      if (
        current &&
        current !== "disconnected" &&
        !["auth-failed", "error", "reconnection-failed"].includes(current)
      ) {
        return { host: hosts.find((one) => one.id === input.hostId) };
      }
      hosts = hosts.map((one) =>
        one.id === input.hostId
          ? {
              ...one,
              connection: connection("connecting", {
                stage: "probing",
                at: now,
              }),
            }
          : one,
      );
      publish();
      // A connection takes a moment, as a real one does: with "connect-slow" in the URL, long
      // enough to be said to be being brought up.
      await new Promise((resolve) => {
        setTimeout(resolve, variant.includes("connect-slow") ? 1500 : 60);
      });
      if (variant.includes("prompt") && input.hostId === "s-box") {
        ask(input.hostId);
      } else {
        comeUp(input.hostId);
      }
      return { host: hosts.find((one) => one.id === input.hostId) };
    }
    if (target === "sshHosts" && action === "disconnect") {
      hosts = hosts.map((one) =>
        one.id === input.hostId
          ? {
              ...one,
              connection: connection("disconnected", { at: now }),
            }
          : one,
      );
      publish();
      return { host: hosts.find((one) => one.id === input.hostId) };
    }
    if (target === "sshHosts" && action === "submit") {
      // The word itself; null, or nothing, declines it (which ends the attempt as a refused
      // sign-in), as the host reads an empty word.
      const asked = prompt;
      prompt = null;
      const declined = !input.value;
      if (asked) {
        hosts = hosts.map((entry) =>
          entry.id === asked.hostId
            ? {
                ...entry,
                connection: declined
                  ? connection("auth-failed", { failure: refused, at: now })
                  : connection("connected", { remote, at: now }),
              }
            : entry,
        );
      }
      publish();
      return {};
    }
    if (target === "sshHosts" && action === "details") {
      const id = expectPresent(input.hostId);
      const times = (detailsCount.get(id) ?? 0) + 1;
      detailsCount.set(id, times);
      if (variant.includes("log-slow-first") && id === "s-lab" && times === 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 180);
        });
      }
      if (variant.includes("log-fail-once") && times === 1) {
        throw new WireError("server", "log_unavailable", {
          code: "internal",
          params: {},
        });
      }
      if (variant.includes("log-refresh-fail") && times === 2) {
        throw new WireError("server", "refresh_unavailable", {
          code: "internal",
          params: {},
        });
      }
      const current = hosts.find((one) => one.id === id);
      const name = current?.name ?? "lab";
      const lines =
        id === "s-box" && variant.includes("log-blank-box")
          ? []
          : id === "s-vault"
            ? [
                "connecting to vault (ssh -N -L …)",
                "the host's key changed; to forget the old key, run",
                "  ssh-keygen -R vault.internal -f /home/dev/.yuki/known_hosts",
              ]
            : [
                `connecting to ${name} (ssh -N -L …)`,
                ...(variant.includes("long-log")
                  ? Array.from(
                      { length: 21 },
                      (_, i) => `uploading program: ${i + 1} MiB`,
                    )
                  : []),
                "probing: linux x64, node v24.11.1",
                "program 9f2c71e started (pid 4821)",
              ];
      if (lines.length > 0 && times > 1) {
        lines.push(`refreshed ${name} log (#${times})`);
      }
      return {
        host: current,
        log: lines.join("\n"),
      };
    }
    if (target === "sshHosts" && action === "sessions") {
      return { sessions: [] };
    }
    if (target === "sshHosts" && action === "stopSession") {
      return {};
    }
    if (target === "sshHosts" && action === "test") {
      // A connection takes a moment, as a real one does: the row says it is being tested (with
      // "slow" in the URL, long enough to read).
      await new Promise((resolve) => {
        setTimeout(resolve, variant.includes("slow") ? 1500 : 60);
      });
      const one = expectPresent(
        hosts.find((entry) => entry.id === input.hostId),
      );
      const ok = one.id !== "s-nas";
      const failure = one.id === "s-nas" ? refused : null;
      hosts = hosts.map((entry) =>
        entry.id === input.hostId
          ? {
              ...entry,
              home: ok ? "/volume1" : entry.home,
              os: ok ? "linux" : entry.os,
              lastTest: { at: now, ok, failure },
              updatedAt: now,
            }
          : entry,
      );
      publish();
      return { host: hosts.find((entry) => entry.id === input.hostId) };
    }
    if (target === "sshHosts" && action === "remove") {
      const gone = expectPresent(hosts.find((one) => one.id === input.hostId));
      if (gone.configHost !== null && gone.configHost !== "") {
        removedConfigAliases.add(gone.configHost.toLowerCase());
      }
      hosts = hosts.filter((one) => one.id !== input.hostId);
      publish();
      return {
        hostId: gone.id,
        machineId: gone.machineId,
        projects: gone.id === "s-lab" ? 2 : gone.id === "s-nas" ? 1 : 0,
      };
    }
    if (target === "sshHosts" && action === "add") {
      // A key file that is not there on this machine is refused.
      if (input.identityFile === "/nope/id") {
        throw new WireError("server", "identity_missing", {
          code: "identity_missing",
          params: { path: input.identityFile },
        });
      }
      const added: SshHostView = {
        ...base,
        id: "s-added",
        machineId: "m-added",
        // What a host is called, as the host calls it: the name given, else `user@host`, else the host.
        name:
          input.name ||
          (input.username ? `${input.username}@${input.host}` : input.host),
        host: input.host,
        port: Number(input.port),
        username: input.username ?? "",
        identityFile: input.identityFile ?? "",
        proxyCommand: input.proxyCommand ?? "",
        jumpHost: input.jumpHost ?? "",
        lastTest: null,
        createdAt: now,
        updatedAt: now,
        ...(phase2 ? {} : { connection: connection("disconnected") }),
      };
      hosts = [...hosts, added];
      publish();
      return { host: added, existed: false };
    }
    if (target === "sshHosts" && action === "importConfig") {
      const kept = (input.aliases as unknown as string[]).filter(
        (alias) => !removedConfigAliases.has(alias.toLowerCase()),
      );
      const added = kept.map((alias) => ({
        ...base,
        id: `s-${alias}`,
        machineId: `m-${alias}`,
        name: alias,
        host: alias,
        configHost: alias,
        source: "ssh-config" as const,
        lastTest: null,
        createdAt: now,
        updatedAt: now,
        ...(phase2 ? {} : { connection: connection("disconnected") }),
      }));
      hosts = [...hosts, ...added];
      publish();
      return { hosts: added, added: added.length, existed: 0 };
    }
    return {};
  });
  return { host, calls, extra };
}
