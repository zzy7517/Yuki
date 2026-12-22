import { layerMachine, layerOps } from "./layerfs-machine";
import type {
  MachineView,
  ProjectView,
  ProvidersView,
  SshConfigHostResolved,
  SshConfigHostView,
  SshConnection,
  SshCredentialPrompt,
  SshFailure,
  SshHostView,
  SshRemoteSession,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { signal, type Signal } from "nsh";
import { createHost } from "../../src/services/host";

// A host with SSH hosts, for the fixtures of the SSH hosts page, its dialogs and the host
// picker: one host in every state a connection has (connected, connecting, deploying,
// reconnecting, a refused sign-in, a reconnecting that gave up, an error, and one simply not
// connected), in the two groups they come by.
export const FIXED_SSH_NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const now = Date.now();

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
      ...standing!,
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
          // The sessions the remote program has on a computer, where the URL says the host can
          // list them (and end them, unless it says "sessions-no-stop").
          ...(variant.includes("sessions")
            ? variant.includes("sessions-no-stop")
              ? ["sshHosts.sessions"]
              : ["sshHosts.sessions", "sshHosts.stopSession"]
            : []),
        ];

/**
 * The fake host, by what `variant` (the fixture's URL) says of it:
 *
 * - nothing special: the host of the third phase, which keeps a connection to each SSH host;
 * - "prompt": connecting `box` asks for a word first (the dialog of `sshHosts.prompt`);
 * - "program-failed" / "program-update": the remote program on `lab`, connected, did not
 *   start there / waits to be swapped for a newer one;
 * - "sessions": the host lists the sessions the program has on a connected computer (`lab` has
 *   two running and one ended), and ends them; "sessions-named": three running, each said to be
 *   an agent's and a task's or a group's, with the agents, tasks and group to name them by;
 *   "sessions-no-stop": lists, and cannot end;
 *   "sessions-none": none; "sessions-refused": listing refused as unsupported; "sessions-fail":
 *   ending one fails; "sessions-gone": the one ended from here is gone from the machine already;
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
  // The sessions the remote program has on a computer (with "sessions" in the URL): two running,
  // one of them left by a host this one does not know, and one ended. A host that says whose a
  // session is ("sessions-named"): two of tasks, each in its worktree, and one of a group's.
  const sessions = signal<SshRemoteSession[]>(
    variant.includes("sessions-none")
      ? []
      : variant.includes("sessions-named")
        ? [
            {
              sessionId: "rs-5",
              hostId: "h-5",
              runtimeId: "claude",
              cwd: "/home/lab/.yuki-remote/worktrees/c9811988-3b18-47db-926f-875baed6de10/task-15",
              live: true,
              startedAt: now - 9 * 60_000,
              agentId: "ada",
              taskId: "t15",
              conversationId: null,
            },
            {
              sessionId: "rs-6",
              hostId: "h-6",
              runtimeId: "claude",
              cwd: "/home/lab/.yuki-remote/worktrees/0d5ba1a3-6b2e-4b0f-9c0f-6f3f2c4b5a11/task-18",
              live: true,
              startedAt: now - 4 * 60_000,
              agentId: "lin",
              taskId: "t18",
              conversationId: null,
            },
            {
              sessionId: "rs-7",
              hostId: "h-7",
              runtimeId: "codex",
              cwd: "/home/lab/web",
              live: true,
              startedAt: now - 60_000,
              agentId: "grace",
              taskId: null,
              conversationId: "c-signin",
            },
          ]
        : [
            {
              sessionId: "rs-1",
              hostId: "s-lab",
              runtimeId: "claude",
              cwd: "/home/lab/monorepo/a",
              live: true,
              startedAt: now - 5 * 60_000,
            },
            {
              sessionId: "rs-2",
              hostId: null,
              runtimeId: "codex",
              cwd: "/home/lab/proj/x",
              live: true,
              startedAt: now - 3 * 3_600_000,
            },
            {
              sessionId: "rs-3",
              hostId: "s-lab",
              runtimeId: "claude",
              cwd: "/home/lab/old",
              live: false,
              startedAt: now - 26 * 3_600_000,
            },
            ...(variant.includes("sessions-history")
              ? Array.from({ length: 18 }, (_, i) => ({
                  sessionId: `ended-${i}`,
                  hostId: "s-lab",
                  runtimeId: "codex",
                  cwd: `/home/lab/proj/${i}`,
                  live: false,
                  startedAt: now - (i + 1) * 60_000,
                }))
              : []),
            // A task's worktree: a long path, told apart by its last part.
            {
              sessionId: "rs-4",
              hostId: "s-lab",
              runtimeId: "claude",
              cwd: "/home/lab/.yuki-remote/worktrees/c9811988-3b18-47db-926f-875baed6de10/task-14",
              live: false,
              startedAt: now - 2 * 60_000,
            },
          ],
  );
  const log = (target: string, action: string, args: unknown) =>
    calls.update((lines) => [
      ...lines,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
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
  const publish = () =>
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops: [
        ...opsOf(variant),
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
          studio,
          ...(variant.includes("combined")
            ? hosts.map(
                (one): MachineView => ({
                  ...studio,
                  kind: "ssh",
                  id: one.machineId,
                  name: one.name,
                  status:
                    one.connection?.status === "connected"
                      ? "online"
                      : "offline",
                }),
              )
            : []),
        ]),
        ...(extra.targets.projects ? {} : { projects: list(projects) }),
        // What names a session by, where the host says whose it is ("sessions-named").
        ...(variant.includes("sessions-named")
          ? {
              agents: list([
                {
                  id: "ada",
                  name: "Ada",
                  runtime: "claude",
                  machineId: "m-lab",
                  status: "idle",
                },
                {
                  id: "lin",
                  name: "Lin",
                  runtime: "claude",
                  machineId: "m-lab",
                  status: "idle",
                },
                {
                  id: "grace",
                  name: "Grace",
                  runtime: "codex",
                  machineId: "m-lab",
                  status: "working",
                },
              ]),
              tasks: list([
                {
                  id: "t15",
                  number: 15,
                  title: "Build the login API",
                  status: "in_progress",
                  createdBy: { kind: "agent", agentId: "ada" },
                  assigneeAgentId: "ada",
                  conversationId: "c-signin",
                  runStatus: "running",
                  comments: 0,
                  createdAt: now,
                  updatedAt: now,
                  projectId: null,
                  workspaceMode: "local",
                  runs: [],
                },
                {
                  id: "t18",
                  number: 18,
                  title: "Write the docs",
                  status: "in_progress",
                  createdBy: { kind: "user", agentId: null },
                  assigneeAgentId: "lin",
                  conversationId: "c-signin",
                  runStatus: "running",
                  comments: 0,
                  createdAt: now,
                  updatedAt: now,
                  projectId: null,
                  workspaceMode: "local",
                  runs: [],
                },
              ]),
              conversations: list([
                {
                  id: "c-signin",
                  projectId: null,
                  projectIds: [],
                  kind: "group",
                  name: "Ship sign-in",
                  archived: false,
                  stewardId: "ada",
                  participants: [
                    {
                      agentId: "grace",
                      sessionId: "h-7",
                      lastSeq: 0,
                      status: "working",
                    },
                  ],
                  lastSeq: 0,
                  readSeq: 0,
                  unread: 0,
                  preview: "",
                  lastMessageAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
              ]),
            }
          : {}),
        ...(withSsh
          ? {
              sshHosts: {
                version: 1,
                revisions: {},
                sections: { list: hosts, ...(prompt ? { prompt } : {}) },
              },
            }
          : {}),
      },
    }));
  publish();
  // A host the client was shown to already: what Settings lists follows what the host has, not
  // the hope that it has everything.
  host.everConnected.set(true);
  host.address.set({ origin: "http://example.invalid" });
  // With "self-reconnect" in the URL, `lab`'s connection drops by itself two seconds in and is
  // brought back by the host a second later, as a connection that dropped is: a row that is on
  // screen meanwhile sees it come and go. The drop is logged (`self.drop`), for a test to wait by.
  if (variant.includes("self-reconnect"))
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

  /** The connection a connect comes to, a moment later, as a real one does. */
  function comeUp(id: string) {
    const one = hosts.find((entry) => entry.id === id)!;
    let next: SshHostView;
    if (one.id === "s-nas")
      next = {
        ...one,
        connection: connection("auth-failed", { failure: refused, at: now }),
      };
    else if (one.id === "s-vault")
      // Tried again, it stops before signing in as before: the key is still not the one trusted.
      next = {
        ...one,
        connection: connection("error", { failure: changedKey, at: now }),
      };
    else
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
    hosts = hosts.map((entry) => (entry.id === id ? next : entry));
    publish();
  }
  /** How many words were asked of each host: each is asked under an id of its own, as the host does. */
  const askedOf = new Map<string, number>();
  /** The word ssh waits for while `box` is connected, with "prompt" in the URL. */
  function ask(id: string) {
    const one = hosts.find((entry) => entry.id === id)!;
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

  host.call = async <T>(target: string, action: string, args?: unknown) => {
    log(target, action, args);
    const input = (args ?? {}) as Record<string, string>;
    if (target === "layerfs")
      return variant.includes("layer-")
        ? ((await layer(action, String(input.machineId))) as T)
        : ("available" as T);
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
      } as T;
    }
    if (target === "sshHosts" && action === "resolveConfigHost") {
      const entry =
        configHosts.find(
          (one) => one.alias.toLowerCase() === input.alias?.toLowerCase(),
        ) ?? edgeConfig;
      return {
        alias: entry.alias,
        hostname: entry.hostname,
        port: entry.port,
        username: entry.username,
        identityFiles:
          entry.alias === "edge"
            ? ["/home/dev/.ssh/id_edge", "/home/dev/.ssh/id_old"]
            : entry.identityFile
              ? [entry.identityFile]
              : [],
        proxyCommand: entry.proxyCommand ?? "",
        jumpHost: entry.jumpHost ?? "",
      } satisfies SshConfigHostResolved as T;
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
      )
        return { host: hosts.find((one) => one.id === input.hostId) } as T;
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
      await new Promise((done) =>
        setTimeout(done, variant.includes("connect-slow") ? 1500 : 60),
      );
      if (variant.includes("prompt") && input.hostId === "s-box")
        ask(input.hostId);
      else comeUp(input.hostId);
      return { host: hosts.find((one) => one.id === input.hostId) } as T;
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
      return { host: hosts.find((one) => one.id === input.hostId) } as T;
    }
    if (target === "sshHosts" && action === "submit") {
      // The word itself; null, or nothing, declines it (which ends the attempt as a refused
      // sign-in), as the host reads an empty word.
      const asked = prompt;
      prompt = null;
      const declined = !input.value;
      if (asked)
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
      publish();
      return {} as T;
    }
    if (target === "sshHosts" && action === "details") {
      const id = input.hostId!;
      const times = (detailsCount.get(id) ?? 0) + 1;
      detailsCount.set(id, times);
      if (variant.includes("log-slow-first") && id === "s-lab" && times === 1)
        await new Promise((done) => setTimeout(done, 180));
      if (variant.includes("log-fail-once") && times === 1)
        throw new WireError("server", "log_unavailable", {
          code: "internal",
          params: {},
        });
      if (variant.includes("log-refresh-fail") && times === 2)
        throw new WireError("server", "refresh_unavailable", {
          code: "internal",
          params: {},
        });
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
      if (lines.length > 0 && times > 1)
        lines.push(`refreshed ${name} log (#${times})`);
      return {
        host: current,
        log: lines.join("\n"),
      } as T;
    }
    if (target === "sshHosts" && action === "sessions") {
      // Refused as a place on that computer is: not connected, or not something it can do.
      if (
        hosts.find((one) => one.id === input.hostId)?.connection?.status !==
        "connected"
      )
        throw new WireError("server", "not_connected", {
          code: "not_connected",
          params: {},
        });
      if (variant.includes("sessions-refused"))
        throw new WireError("server", "unsupported", {
          code: "unsupported",
          params: {},
        });
      await new Promise((done) => setTimeout(done, 60));
      return { sessions: sessions() } as T;
    }
    if (target === "sshHosts" && action === "stopSession") {
      // With "sessions-gone" in the URL, the session ended by itself before it was ended from
      // here: the machine no longer has it.
      if (variant.includes("sessions-gone")) {
        sessions.set(
          sessions().filter((one) => one.sessionId !== input.sessionId),
        );
        throw new WireError(
          "server",
          "no session of that id is on the machine",
          {
            code: "unknown_session",
            params: { sessionId: input.sessionId },
          },
        );
      }
      if (variant.includes("sessions-fail"))
        throw new WireError("server", "the session is gone already", {
          code: "not_found",
          params: { sessionId: input.sessionId },
        });
      sessions.set(
        sessions().map((one) =>
          one.sessionId === input.sessionId ? { ...one, live: false } : one,
        ),
      );
      return {} as T;
    }
    if (target === "sshHosts" && action === "test") {
      // A connection takes a moment, as a real one does: the row says it is being tested (with
      // "slow" in the URL, long enough to read).
      await new Promise((done) =>
        setTimeout(done, variant.includes("slow") ? 1500 : 60),
      );
      const one = hosts.find((entry) => entry.id === input.hostId)!;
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
      return { host: hosts.find((entry) => entry.id === input.hostId) } as T;
    }
    if (target === "sshHosts" && action === "remove") {
      const gone = hosts.find((one) => one.id === input.hostId)!;
      if (gone.configHost)
        removedConfigAliases.add(gone.configHost.toLowerCase());
      hosts = hosts.filter((one) => one.id !== input.hostId);
      publish();
      return {
        hostId: gone.id,
        machineId: gone.machineId,
        projects: gone.id === "s-lab" ? 2 : gone.id === "s-nas" ? 1 : 0,
      } as T;
    }
    if (target === "sshHosts" && action === "add") {
      // A key file that is not there on this machine is refused.
      if (input.identityFile === "/nope/id")
        throw new WireError("server", "identity_missing", {
          code: "identity_missing",
          params: { path: input.identityFile },
        });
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
      return { host: added, existed: false } as T;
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
      return { hosts: added, added: added.length, existed: 0 } as T;
    }
    return {} as T;
  };
  return { host, calls, extra };
}
