import type { AgentRuntime } from "./agent-runtime";
import type { MachineView } from "./product";
import type { MachineResourcesView } from "./resources";

/* ------------------------------------------------------------------ machines */

export interface MachineRemovePreview {
  machine: { id: string; name: string };
  agents: { id: string; name: string; runtime: AgentRuntime }[];
  projects: { id: string; name: string; path: string }[];
  conversations: {
    id: string;
    name: string;
    projectId: string;
    archived: boolean;
  }[];
  activeRuns: number;
  activeReplies: number;
}

interface MachineRemoveResult {
  machineId: string;
  removedAgents: string[];
  removedProjects: string[];
  removedConversations: string[];
}

/** A node of the tailnet, as `machines.discover` shows it. */
interface TailnetPeerView {
  /** Tailscale's stable node id. */
  node: string;
  name: string;
  /** The MagicDNS name, when MagicDNS is on: what `install` is best given. */
  dnsName: string;
  os: string;
  online: boolean;
  /** Whose it is; null for a tagged node. */
  login: string | null;
  /** The user's own node: one that would be let in without approval. */
  own: boolean;
  /** The machine it already is here, when it is one. */
  machineId: string | null;
}
export interface MachineResults {
  rename: { machine: MachineView };
  enroll: { code: string; expiresAt: number; url: string; command: string };
  approve: { machine: MachineView };
  removePreview: MachineRemovePreview;
  remove: MachineRemoveResult;
  upgrade: { machine: MachineView };
  /** `available` is false without Tailscale on this host (`reason` says what is missing). */
  discover: {
    available: boolean;
    reason?: string;
    self?: { name: string; dnsName: string; login: string | null };
    peers: TailnetPeerView[];
  };
  install: { installId: string };
  /** The host's tailnet address (`http://<MagicDNS name>:<port>`), when it listens there. */
  addresses: { tailnet: string | null };
}

/* ---------------------------------------------------------------- sshHosts */

/** Why a connection to an SSH host failed, as the host sorted what `ssh` said. */
export type SshFailureKind =
  | "host-key"
  | "auth"
  | "refused"
  | "host-name"
  | "unreachable"
  | "timeout"
  | "other";

/** A failure in words a page shows: a sentence, and what to do about it. */
export interface SshFailure {
  kind: SshFailureKind;
  /** One English sentence, within the client's rule for what it shows (`problemText`). */
  text: string;
  /** The next step, in a sentence. */
  next: string;
}

/** The last time the host was asked to connect. */
interface SshHostTest {
  at: number;
  ok: boolean;
  failure: SshFailure | null;
}

/**
 * How the host's standing connection to an SSH host is (after orca's `SshConnectionStatus`).
 * `connecting` is signing in and bringing it up, `deploying` is putting Yuki's remote program
 * on the computer first; `connected` is up and kept up. `reconnecting` is trying again after it
 * dropped, `reconnection-failed` is having given up trying, and the user's `connect` starts
 * again. `auth-failed` is a sign-in that was refused: nothing is retried until the user asks.
 */
export type SshConnectionStatus =
  | "disconnected"
  | "connecting"
  | "deploying"
  | "connected"
  | "reconnecting"
  | "auth-failed"
  | "reconnection-failed"
  | "error";

/** What is being done to bring a connection up, each in its turn. */
export type SshConnectionStage =
  /** Asking the computer what it has: its system, a Node to run the program, room for it. */
  | "probing"
  /** Putting Yuki's remote program there. */
  | "uploading"
  /** Putting this host's version there in place of another. */
  | "updating"
  /** Starting it. */
  | "starting"
  /** Joining it. */
  | "connecting";

/** What the program on the computer said of itself and of the computer, once connected. */
export interface SshRemoteInfo {
  /** The content hash of the program running there, as the host names its own. */
  version: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  /** `glibc`, `musl` or `darwin`; null when it did not say. */
  libc: string | null;
}

/**
 * How Yuki's remote program stands on an SSH host, once the connection is up (the third
 * phase; a host that puts a program there sends it, and a host that does not sends nothing).
 */
export interface SshProgram {
  /**
   * `running`: the program answers there. `failed`: it could not be put there or started, while
   * the ssh connection itself is up: the machine's folders can be walked, and nothing is run on
   * it. `update-pending`: a program of an older build is kept for the work under way there, or
   * for what a session said that no host has read yet, and is replaced by this host's at the next
   * connection once there is none.
   */
  status: "running" | "failed" | "update-pending";
  /** Why it failed, as a page shows a failure's; null otherwise. */
  failure: SshFailure | null;
}

/** A session the remote program has on an SSH host: an agent's CLI running there. */
export interface SshRemoteSession {
  sessionId: string;
  /** The host's record of it when it is one the host opened; null for one it does not know. */
  hostId: string | null;
  /** The runtime that runs it, as `agents.runtimes` names it. */
  runtimeId: string;
  /** The directory it works in, as that machine writes it. */
  cwd: string;
  /** Still running there. */
  live: boolean;
  startedAt: number;
  /**
   * Whose it is and what it is for, as the host's record of it says where it is one the host
   * opened (`hostId`): the agent, and the task or the conversation it works in (one of the two).
   * Absent from a session the host does not know, and from a host that predates them.
   */
  agentId?: string | undefined;
  taskId?: string | null | undefined;
  conversationId?: string | null | undefined;
}

/** Where the host's connection to an SSH host stands. */
export interface SshConnection {
  status: SshConnectionStatus;
  /** What is being done, while the status is `connecting` or `deploying`; else null. */
  stage: SshConnectionStage | null;
  /** Why it is not up: the last attempt's failure, as a test's is told. Null when none failed. */
  failure: SshFailure | null;
  remote: SshRemoteInfo | null;
  /**
   * How the remote program stands there, once the status is `connected`; absent before, and on a
   * host that puts no program anywhere. `remote` is what the program said of itself.
   */
  program?: SshProgram;
  /** The reconnects tried in a row since it dropped, given up at the host's limit. */
  attempts: number;
  /** When the status last changed. */
  at: number;
}

/**
 * A word ssh is waiting for, asked of the user while a connection is being made (after orca's
 * passphrase dialog). One is asked at a time; it is asked through `sshHosts.submit`, and is
 * declined when nobody answers by `expiresAt`.
 */
export interface SshCredentialPrompt {
  id: string;
  hostId: string;
  /** A key's passphrase, the account's password, or a question the server asked. */
  kind: "passphrase" | "password" | "verification";
  /** What it is for: the key's path, `user@host`, or the server's question as it put it. */
  detail: string;
  expiresAt: number;
}

/**
 * An SSH host. It is a machine too (`machineId`: projects and places name it), of the kind
 * `ssh`. Nothing here is a secret: the identity file is named by its path, and a key's words and
 * passphrases are the ssh agent's to have.
 */
export interface SshHostView {
  id: string;
  /** The machine this host is, as `places` and `projects` name it. */
  machineId: string;
  /** What the list calls it: the name given, else `user@host`, else the host. */
  name: string;
  /** What `ssh` is given: a host name, or an alias of the user's `~/.ssh/config`. */
  host: string;
  port: number;
  /** Empty: what ssh finds by itself (the config's, else the local user's name). */
  username: string;
  /** Empty: the ssh agent and ssh's own default identities. */
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
  /**
   * The alias of `~/.ssh/config` this host is, when `host` is one. A host that came from the
   * config and was not changed since is dialed by that alias alone, so everything the config
   * says of it applies.
   */
  configHost: string | null;
  source: "manual" | "ssh-config";
  /** The home directory and the system the host said it had, once a connection was made. */
  home: string | null;
  os: string | null;
  lastTest: SshHostTest | null;
  /**
   * The host's standing connection, on a host that keeps one. Absent from one that reaches its
   * hosts for a command at a time: there is nothing to connect or to show.
   */
  connection?: SshConnection;
  /** Latest low-frequency CPU / memory / disk snapshot while connected with a supporting daemon. */
  resources?: MachineResourcesView | null;
  createdAt: number;
  updatedAt: number;
}

/** An alias of `~/.ssh/config`, as the host's own reading of the file says of it. */
export interface SshConfigHostView {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  identityFile?: string;
  proxyCommand?: string;
  jumpHost?: string;
  /** A host is added for this alias already. */
  alreadyAdded: boolean;
  /** This alias stood for a host removed by the user: still pickable to re-fill, skipped by sync. */
  previouslyRemoved?: boolean;
}

/** An alias as `ssh -G` resolves it: everything effective, Includes and `Match` included. */
export interface SshConfigHostResolved {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  /** Every identity file `ssh` names, the ones that are not there included. */
  identityFiles: string[];
  /** Empty is none (`ssh -G` says `none`). */
  proxyCommand: string;
  jumpHost: string;
}

export interface SshHostResults {
  add: { host: SshHostView; existed: boolean };
  update: { host: SshHostView };
  remove: {
    hostId: string;
    machineId: string;
    /** The projects that left the lists with it. */
    projects: number;
  };
  connect: { host: SshHostView };
  disconnect: { host: SshHostView };
  submit: Record<string, never>;
  /** `log` is the last of what the host kept, the oldest line first; empty when it kept none. */
  details: { host: SshHostView; log: string };
  sessions: { sessions: SshRemoteSession[] };
  stopSession: Record<string, never>;
  test: { host: SshHostView };
  configHosts: {
    hosts: SshConfigHostView[];
    /** The config that was read; null when there is none. */
    configPath: string | null;
  };
  resolveConfigHost: SshConfigHostResolved;
  importConfig: { hosts: SshHostView[]; added: number; existed: number };
}
