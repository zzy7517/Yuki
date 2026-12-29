/*
 * SSH hosts: a computer reached with the system `ssh`, registered here so its folders can be
 * walked and added as projects. The adding follows orca (stablyai/orca, MIT, at the commit in
 * `scripts/vendor/ORCA_COMMIT`; its notice is kept whole in `scripts/vendor/orca-LICENSE`):
 * a host is a record and nothing more (its `ssh-target-crud-handlers.ts`), imported from
 * `~/.ssh/config` by its concrete aliases, tested by connecting once (`ssh:testConnection`),
 * browsed with one `sh -c` over the directory (`ssh-remote-directory-browse.ts`), and forgotten
 * without a file being touched, its projects remembered and claimed back when the same host is
 * added again (`ssh-target-readoption.ts`). What orca puts on the computer it connects to, a
 * server of its own, is here as Yuki's own (`apps/remote`): once the connection is kept, the
 * program is put on the machine and joined (`ssh/deploy.ts`), and what a machine does with its
 * places and its repositories is asked of it there (`ssh/remote.ts`), by the same code as this
 * machine answers with. A machine that cannot run it is still walked with `sh -c` alone, as before.
 *
 * A host is a machine too (`machine`, kind `ssh`): a project is a machine and a path. A command
 * is one `ssh` child process (`run.ts`), the script passed through `sh -c` with every path
 * quoted (`shellQuote`); what the script prints is read after a fence, so a login banner is not
 * mistaken for an answer. Once the user asks for a host to be connected (`connect`), a connection
 * is kept up to it (`ssh/connection.ts`), the commands go over it, and how it stands is on the
 * host's `connection`. A word ssh needs is asked of the user through the page (`ssh/askpass.ts`,
 * the `prompt` section), and the host's key is taken the first time and refused when changed
 * (`ssh/knownhosts.ts`).
 *
 * The calls that may wait on a network are registered `unordered` (`pipe/types.ts`): a host that
 * does not answer holds up nothing else on the same connection, not a stop and not a subscribe.
 * What that asks of this file is that a call which waited re-reads its host before it writes
 * (`test`, `#askFacts`): another client may have changed or forgotten it meanwhile.
 */
import {
  PULL_REQUEST_DIFF_LIMITS,
  type MachinePlaceOp,
  type MachinePlaceResults,
  type MachinePlaceReply,
  type MachineResourcesView,
  type MachineView,
  type NestedScan,
  type PlaceListing,
  type PlaceRef,
  type PlaceResolved,
  type SshConfigHostResolved,
  type SshConfigHostView,
  type SshCredentialPrompt,
  type SshFailure,
  type SshFailureKind,
  type SshHostView,
  type SshRemoteSession,
} from "@yuki/client-contracts";
import { sshStatusFlags } from "@yuki/native";
import { PathRules } from "@yuki/places";
import type {
  WorkspaceOp,
  WorkspaceReply,
} from "@yuki/reposcan/workspace-file";
import type {
  WorkspaceDiffBatchReply,
  WorkspaceDiffBatchRequest,
  WorkspaceDiffReply,
  WorkspaceDiffRequest,
  WorkspacePullRequestDetailsReply,
  WorkspacePullRequestDetailsRequest,
  WorkspacePullRequestDiffRequest,
  WorkspacePullRequestDiffReply,
  WorkspacePullRequestReply,
  WorkspacePullRequestRequest,
  WorkspaceStatusReply,
  WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
import type { ProjectFilesOp } from "@yuki/reposcan/project-files";
import {
  ErrorCode,
  REMOTE_ROOT_NAME,
  SCHEDULE_RUN_DISCARDED,
  SCHEDULE_RUN_UPDATED,
  type ArtifactPullChunkReply,
  type ArtifactPullChunkRequest,
  type ArtifactWriteWorkspaceReply,
  type ArtifactWriteWorkspaceRequest,
  type ParamsOf,
  type ReplyOf,
  type WorktreeMethod,
} from "@yuki/remote-protocol";
import { isRecord } from "@yuki/json";
import { isPlaceRef, placeResult } from "../place-result";
import { DEPS_INSTALL_TIMEOUT_MS } from "@yuki/reposcan";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { SqliteMcpIdempotency } from "../mcp/idempotency";
import { isValidMachineResources } from "./machine-resources";
import { lookupSessionOwner } from "../sessions/owner";
import { type Row, type Store, newId, sqlNumber } from "@yuki/host-core/store";

import { hasControlCharacters } from "./shell-output";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import { Askpass, type Channel, type Word } from "./askpass";
import type { SshConfigHost } from "./config";
import {
  aliasIsKnownInConfig,
  importSshConfigHosts,
  listSshConfigHosts,
  loadUserSshConfig,
  resolveSshConfigHost,
  sshConfigWorldOf,
} from "./config-hosts";
import { type Link, Links, MASTER } from "./connection";
import { TIMINGS, type Timings } from "./connection-policy";
import {
  bundleOf,
  Deployer,
  remoteBundleRootOf,
  type Machine,
  type RemoteBundle,
} from "./deploy";
import { SshRefused, UNREADABLE } from "./failure";
import { KnownHosts } from "./knownhosts";
import type { NodeOptions } from "./node-runtime";
import {
  type RemoteProgram,
  RemoteRefusal,
  type RemoteOptions,
} from "./remote";

import {
  CONNECTION_FAILED,
  controlSocket,
  EXIT_MS,
  exitArgs,
  failureOfRun,
  type HostKeys,
  remoteCommand,
  type SshOptions,
  type SshRoute,
  type SshRun,
  isSshRunError,
  RUN_MS,
  runSsh,
  sshArgs,
} from "./run";
import { RemoteRuntimes } from "./runtimes";
import {
  buildFactsProbeScript,
  parseFactsProbeOutput,
  placeRefusal,
  probeShellRepository,
  type RemoteFacts,
  reportedPath,
  walkShellPlace,
} from "./shell-places";
import { DEFAULT_PORT, hostOf, isValidPort, parseSshHostInput } from "./target";

import type { SshHostRecord } from "./record";

export type { SshHostRecord } from "./record";

/** How the remote program is put on machines and joined; a test gives a scripted Node and shorter times. */
export type RemoteHostOptions = {
  /** More for the daemon's start: a test's scripted runtime, a shorter idle time. */
  readonly daemonArgs?: readonly string[];
  /** What is built: a test says where from. */
  readonly bundle?: () => Promise<RemoteBundle>;
  /** The Node brought to a machine that has none: where it is kept, how it is fetched; a test scripts both. */
  readonly node?: NodeOptions;
  /** How long the daemon has to come up, and how often it is asked. */
  readonly startMs?: number;
  readonly pollMs?: number;
  /** How the client of the program waits (`ssh/remote.ts`). */
  readonly remote?: Omit<RemoteOptions, "sha256">;
};

type SshHostsOptions = SshOptions & {
  /** Where `~/.ssh/config` is read: the user's `~/.ssh` unless a test says another. */
  configDir?: string | undefined;
  now?: (() => number) | undefined;
  /** How long things wait, as a test shortens them; `connection.ts`'s are the defaults. */
  timings?: Partial<Timings> | undefined;
  /** The remote program on the machines (`ssh/deploy.ts`); left out, it is built from this checkout and brought as pinned. */
  remote?: RemoteHostOptions | undefined;
};

/**
 * The hosts of this process whose ssh is still the process's to take down: should the process end
 * without a stop (an exit taken elsewhere, a failure), each is halted at `exit`, for their masters
 * are in sessions of their own and would outlive it.
 */
const LIVING = new Set<SshHosts>();
process.once("exit", () => {
  for (const one of LIVING) {
    one.halt();
  }
});

/** The most a name may be long. */
const MAX_LABEL = 200;
/** How long a host that could not be reached is not asked again by a call that only passes by it. */
const FAILED_MS = 5000;
/** What is waited for `worktree.create` beyond the install it may do: the copy of what it installed, on a disk without copy-on-write. */
const WORKTREE_CREATE_MARGIN_MS = 5 * 60 * 1000;
/** The most a host's Details keep, in lines and in characters, the oldest line going first. */
const MAX_KEPT = 300;
const MAX_KEPT_CHARS = 64 * 1024;

const COLUMNS =
  "id, machine_id, label, host, port, username, identity_file, proxy_command, jump_host, config_host, source, created_at, updated_at, last_test_at, last_test_ok, last_test_kind, last_test_text, last_test_next";

/** How a host is reached, as a call or the record says of it; empty is not said. */
interface Fields {
  host: string;
  port: number;
  username: string;
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
}

/** A word ssh is waiting for, as the page is shown it and as it is answered. */
interface Asking {
  record: SshHostRecord;
  channel: Channel;
  word: Word;
  /** The word as the page is shown it: made when its turn comes. */
  prompt: SshCredentialPrompt | null;
}

export class SshHosts {
  readonly #store: Store;
  readonly #wire: Wire;
  readonly #options: SshHostsOptions;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  /** Where the control sockets go, under the data directory. */
  readonly #socketDir: string;
  /** Where ssh is told to ask a word of the user (`askpass.ts`); the helper and its sockets live in the same private directory. */
  readonly #askpass: Askpass;
  /** What ssh is told of each host's key (`knownhosts.ts`): the host's own file and the user's. */
  readonly #known: KnownHosts;
  /** The kept connection of each host (`connection.ts`). */
  readonly #links: Links;
  /** What each host said of itself, by record, for as long as the record is as it was. */
  readonly #facts = new Map<string, Promise<RemoteFacts>>();
  /** What each machine has, as the last probe over a connection found it: for the deploying that follows. */
  readonly #machines = new Map<string, Machine>();
  /** What puts the remote program on a machine and joins it (`ssh/deploy.ts`). */
  readonly #deployer: Deployer;
  /** Who reads what each machine's daemon sends, by host id: told of every client of the machine, from its first record. */
  readonly #watchers = new Map<
    string,
    Set<(method: string, params: Record<string, unknown>) => void>
  >();
  /** The last time a host that could not be reached, by record, for `FAILED_MS`: for the calls that pass by it. */
  readonly #failed = new Map<
    string,
    { route: SshRoute; at: number; failure: SshRefused }
  >();
  /** What is kept of the dealings with each host, for its Details: the oldest line first. */
  readonly #kept = new Map<string, string[]>();
  /** Each machine's runtimes as thin clients of its remote program (`ssh/runtimes.ts`), by machine. */
  readonly #runtimes = new Map<string, RemoteRuntimes>();
  /** Currently joined remote program per host id (in-memory guard for async teardown/push callbacks). */
  readonly #activePrograms = new Map<string, RemoteProgram>();
  /** Latest low-frequency CPU / memory / disk snapshot pushed by each connected SSH daemon, by host id. */
  readonly #resources = new Map<string, MachineResourcesView>();
  /** Told whenever how a host stands moved: a run that waited for a machine looks again. */
  readonly #moved = new Set<(machineId: string, removed?: boolean) => void>();
  /** Told before a session is ended from the page (`stopSession`), by the machine's id of it: the run that works in it is stopped as the user stopped it. */
  readonly #stoppers = new Set<(sessionId: string) => void>();
  /** How long things wait (`connection.ts`'s `Timings`), a test shortening them. */
  readonly #timings: Timings;
  /** The word asked of the user now, one at a time; `#queue` holds those ssh waits on behind it. */
  #shown:
    | (Asking & {
        prompt: SshCredentialPrompt;
        timer: ReturnType<typeof setTimeout>;
      })
    | null = null;
  readonly #queue: Asking[] = [];

  constructor(
    store: Store,
    options: {
      wire: Wire;
      dataDir: string;
      warn: (message: string) => void;
    } & SshHostsOptions,
  ) {
    this.#store = store;
    this.#wire = options.wire;
    this.#options = options;
    LIVING.add(this);
    this.#warn = options.warn;
    this.#now = options.now ?? Date.now;
    this.#socketDir = join(options.dataDir, "ssh");
    this.#timings = { ...TIMINGS, ...options.timings };
    this.#askpass = new Askpass({
      dir: () => this.#socketDirectory(),
      // Not `new URL("./askpass-helper.mjs", import.meta.url)`: a bundler turns that into an
      // import of the file, and the helper is a program of its own.
      source: pathToFileURL(
        join(dirname(fileURLToPath(import.meta.url)), "askpass-helper.mjs"),
      ),
    });
    this.#known = new KnownHosts({
      file: join(this.#socketDir, "known_hosts"),
      program: () => this.#program(),
      options,
      world: () => sshConfigWorldOf(this.#options.configDir),
    });
    const remote = options.remote ?? {};
    this.#deployer = new Deployer({
      bundle:
        remote.bundle ??
        bundleOf(
          remoteBundleRootOf(
            join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
          ),
        ),
      node: remote.node ?? { dir: join(options.dataDir, "node") },
      ...(remote.daemonArgs === undefined
        ? {}
        : { daemonArgs: remote.daemonArgs }),
      ...(remote.startMs === undefined ? {} : { startMs: remote.startMs }),
      ...(remote.pollMs === undefined ? {} : { pollMs: remote.pollMs }),
      ...(remote.remote === undefined ? {} : { remote: remote.remote }),
      joined: (hostId, program) => {
        // The machine's runtimes speak over this client from now on, before the sessions are
        // attached again: the first record replayed is fed to the mirrors too.
        const record = this.get(hostId);
        if (record !== undefined) {
          this.runtimes(record.machineId).joinedBy(program);
        }
        // What the client says for the Details is kept with the host's own lines: among them, that
        // a record too large for the connection was left out on the machine.
        if (record !== undefined) {
          program.on("host.note", (params) => {
            this.#note(record, String(params.line));
          });
        }
        if (record !== undefined) {
          this.#activePrograms.set(record.id, program);
          if (isValidMachineResources(program.hello.resources)) {
            this.#resources.set(record.id, program.hello.resources);
          }
          program.on("machine.resources", (params) => {
            if (this.#activePrograms.get(record.id) !== program) {
              return;
            }
            if (!isValidMachineResources(params)) {
              return;
            }
            this.#resources.set(record.id, params);
            this.#wire.push("sshHosts");
            this.#wire.push("machines");
          });
          void program.ended.then(() => {
            if (this.#activePrograms.get(record.id) === program) {
              this.#activePrograms.delete(record.id);
              this.#resources.delete(record.id);
            }
          });
        }
        for (const method of [
          "session.record",
          "session.closed",
          "session.gap",
          "mcp.write",
          "mcp.close",
          "mcp.hostLost",
          "host.note",
          "machine.resources",
          SCHEDULE_RUN_UPDATED,
          SCHEDULE_RUN_DISCARDED,
          "browser.frame",
          "browser.state",
          "browser.selectPopup",
          "browser.download",
          "browser.closed",
          "browser.opened",
        ]) {
          program.on(method, (params) => {
            if (
              (method === SCHEDULE_RUN_DISCARDED ||
                method === SCHEDULE_RUN_UPDATED) &&
              this.#activePrograms.get(hostId) !== program
            ) {
              return;
            }
            for (const watcher of this.#watchers.get(hostId) ?? [])
              watcher(method, params);
          });
        }
      },
    });
    this.#links = new Links({
      store,
      program: () => this.#program(),
      options,
      socketDir: () => this.#socketDirectory(),
      known: this.#known,
      open: this.#open.bind(this),
      now: this.#now,
      timings: this.#timings,
      probe: async (record, run) => {
        // What the connection learned of the host over itself is kept as any asking's is, so
        // that the first browse does not ask again.
        const asked = this.#askFacts(record, run);
        this.#facts.set(record.id, asked);
        asked.catch(() => {
          if (this.#facts.get(record.id) === asked) {
            this.#facts.delete(record.id);
          }
        });
        const facts = await asked;
        const machine = this.#machines.get(record.id);
        if (machine === undefined) {
          throw new SshRefused(UNREADABLE, false);
        }
        void facts;
        return machine;
      },
      deploy: (record, link, machine) => {
        this.#note(
          record,
          `the machine: ${machine.os || "an unknown system"} on ${machine.arch || "an unknown processor"}, ${machine.libc}${machine.node === null ? ", no Node on the PATH of a command" : `, Node ${machine.node.version} at ${machine.node.path}`}`,
        );
        return this.#deployer.bringUp(record.id, link, machine);
      },
      stopping: (record, program) => this.#stopping(record, program),
      moved: (record) => {
        this.#wire.pushNow("sshHosts");
        this.#wire.pushNow("machines");
        this.#notifyChange(record.machineId);
      },
      note: this.#note.bind(this),
      warn: options.warn,
    });
  }

  #notifyChange(machineId: string, removed = false): void {
    // A handler must not take the link down: what it had to say is for the log.
    const handlers = [...this.#moved];
    for (const handler of handlers) {
      try {
        handler(machineId, removed);
      } catch (error) {
        this.#warn(
          `[ssh] told of a host moving, a reader failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /* ---------------------------------------------------------------- records */

  /** The hosts that are not forgotten, the oldest first. */
  list(): SshHostRecord[] {
    return this.#store
      .all(
        `SELECT ${COLUMNS} FROM ssh_host WHERE removed_at IS NULL ORDER BY created_at`,
      )
      .map(recordOf);
  }

  get(id: string): SshHostRecord | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM ssh_host WHERE id = ? AND removed_at IS NULL`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  require(id: string): SshHostRecord {
    const record = this.get(id);
    // No id in the sentence: it is shown as it is, and a row of letters says nothing to a person.
    if (record === undefined) {
      throw new Refusal(
        "unknown_host",
        "no SSH host of that id is registered",
        {
          hostId: id,
        },
      );
    }
    return record;
  }

  /**
   * The kept connection of the machine a file is pushed to. Undefined when `machineId` is not an
   * SSH host: a file for an agent there cannot be handed over.
   */
  linkOf(machineId: string): Link | undefined {
    const record = this.byMachine(machineId);
    return record === undefined ? undefined : this.#links.get(record);
  }

  /** The host a machine is: `machineId` names one wherever places and projects do. */
  byMachine(machineId: string): SshHostRecord | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM ssh_host WHERE machine_id = ? AND removed_at IS NULL`,
      machineId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** The host a machine is; `unknown_machine` when it is not one of these. */
  requireMachine(machineId: string): SshHostRecord {
    const record = this.byMachine(machineId);
    if (record === undefined) {
      throw new Refusal(
        "unknown_machine",
        `no SSH host is the machine ${machineId}`,
        {
          machineId,
        },
      );
    }
    return record;
  }

  /**
   * Read what the machine's daemon sends: every notification of the given methods, from every
   * client of the machine, the one after a reconnection included, from its first record on. This
   * is how the remote runtimes read a session's stream (`runtimes.ts`). What it returns stops it.
   */
  watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    const record = this.requireMachine(machineId);
    const watchers = this.#watchers.get(record.id) ?? new Set();
    watchers.add(handler);
    this.#watchers.set(record.id, watchers);
    return () => {
      watchers.delete(handler);
    };
  }

  /**
   * The runtimes of a machine, as thin clients of its remote program (`ssh/runtimes.ts`): made
   * on the first asking, and the same from then on, so that what they hold (the streams of the
   * machine's sessions) outlives a connection.
   */
  runtimes(machineId: string): RemoteRuntimes {
    let runtimes = this.#runtimes.get(machineId);
    if (runtimes === undefined) {
      const idempotency = new SqliteMcpIdempotency(this.#store, this.#now);
      idempotency.sweep();
      runtimes = new RemoteRuntimes(machineId, {
        warn: this.#warn,
        now: this.#now,
        idempotency,
      });
      this.#runtimes.set(machineId, runtimes);
      const program = this.program(machineId);
      if (program !== null) {
        runtimes.joinedBy(program);
      }
    }
    return runtimes;
  }

  /** The machine's runtimes; `machine_offline` as the contract tells of it when the machine is not linked. */
  requireRuntimes(machineId: string): RemoteRuntimes {
    const runtimes = this.runtimes(machineId);
    runtimes.require();
    return runtimes;
  }

  /** Whether a machine is linked right now: connected, with the remote program running on it. */
  online(machineId: string): boolean {
    return this.program(machineId) !== null;
  }

  /**
   * How a machine stands for what waits on it: linked now; being made, or made again (its
   * connection coming up, its program being put there); or down (taken down, refused, or failed),
   * which is what a machine that is not this host's is too.
   */
  standing(machineId: string): "online" | "trying" | "down" {
    return this.availability(machineId).standing;
  }

  /**
   * Narrow H -> T machine availability snapshot: exposes only machineId, standing,
   * connection generation, and failure category (never SSH process, keys, ladder, or tickets).
   */
  availability(machineId: string): {
    readonly machineId: string;
    readonly standing: "online" | "trying" | "down";
    readonly generation: number;
    readonly failureKind: SshFailureKind | null;
  } {
    const record = this.byMachine(machineId);
    if (record === undefined) {
      return {
        machineId,
        standing: "down",
        generation: 0,
        failureKind: null,
      };
    }
    const link = this.#links.get(record);
    let standing: "online" | "trying" | "down" = "down";
    if (this.#joined(record) !== null) {
      standing = "online";
    } else if (sshStatusFlags(link.status).beingMade) {
      standing = "trying";
    }
    return {
      machineId,
      standing,
      generation: link.generation,
      failureKind: link.failure?.kind ?? null,
    };
  }

  /** Told before a session is ended from the page, by the machine's id of it; what it returns stops that. */
  onStopSession(handler: (sessionId: string) => void): () => void {
    this.#stoppers.add(handler);
    return () => {
      this.#stoppers.delete(handler);
    };
  }

  /** Told whenever how a host stands moved (it came up, went, or is being made); what it returns stops that. */
  onChange(
    handler: (machineId: string, removed?: boolean) => void,
  ): () => void {
    this.#moved.add(handler);
    return () => {
      this.#moved.delete(handler);
    };
  }

  /**
   * The connections the host that stopped was asked to keep up, brought up again now: the
   * machines where agents run are linked before anything is asked of them, and what runs there
   * is read on (`tasks/runner.ts`). A host forgotten since is not there to be brought up.
   */
  resume(): void {
    for (const hostId of this.#links.keptAtStart) {
      const record = this.get(hostId);
      if (record === undefined) {
        continue;
      }
      this.#note(record, "brought up again: the host was asked to keep it up");
      try {
        this.connect(hostId);
      } catch (error) {
        this.#note(
          record,
          `it could not be brought up again: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.#wire.pushNow("sshHosts");
  }

  /** The SSH machines as `machines.list` shows them (`machines.ts`): online while their program runs, and of its build. */
  machineViews(): MachineView[] {
    return this.list().map((record) => this.machineView(record));
  }

  machineView(record: SshHostRecord): MachineView {
    const machine = this.#store.get(
      "SELECT name, fingerprint, home, os, created_at, last_seen_at FROM machine WHERE id = ?",
      record.machineId,
    );
    const program = this.#joined(record);
    const connection = this.#links.get(record).view();
    const up = program !== null;
    return {
      id: record.machineId,
      kind: "ssh",
      name: machine === undefined ? nameOf(record) : String(machine.name),
      status: up ? "online" : "offline",
      fingerprint: (machine?.fingerprint as string | null | undefined) ?? null,
      home: (machine?.home as string | null | undefined) ?? null,
      os: (machine?.os as string | null | undefined) ?? null,
      createdAt: Number(machine?.created_at ?? record.createdAt),
      lastSeenAt:
        machine === undefined || machine.last_seen_at === null
          ? up
            ? this.#now()
            : null
          : Number(machine.last_seen_at),
      // What the program said of itself: its build is the machine's version.
      version: program?.hello.sha256 ?? null,
      platform:
        program === null
          ? null
          : `${program.hello.platform}-${program.hello.arch}`,
      install: null,
      protocol: program?.hello.protocol ?? null,
      updateError: null,
      tailnetNode: null,
      build:
        program === null
          ? null
          : connection.program?.status === "update-pending"
            ? "outdated"
            : "current",
      ...(program !== null && this.#resources.has(record.id)
        ? { resources: this.#resources.get(record.id)! }
        : {}),
    };
  }

  /** Latest cached machine resource snapshot for an online SSH machine, if any. */
  cachedResources(machineId: string): MachineResourcesView | undefined {
    const record = this.byMachine(machineId);
    if (record === undefined || this.#joined(record) === null) {
      return undefined;
    }
    return this.#resources.get(record.id);
  }

  /** Update cached presence resources after an on-demand `machine.resources` probe. */
  updateResources(machineId: string, snapshot: MachineResourcesView): void {
    const record = this.byMachine(machineId);
    if (record === undefined || this.#joined(record) === null) {
      return;
    }
    this.#resources.set(record.id, snapshot);
    this.#wire.push("sshHosts");
    this.#wire.push("machines");
  }

  /**
   * Make an agent's own directory on its machine, under the program's root there
   * (`~/.yuki-remote/agents/<agent>`): where a chat with it alone works. Refused as a place on
   * the machine is when it is not linked.
   */
  async agentHome(machineId: string, agentId: string): Promise<PlaceRef> {
    this.requireRuntimes(machineId);
    const home = this.requireProgram(machineId).hello.home;
    const root = posix.join(home, REMOTE_ROOT_NAME);
    const make = async (parent: string, name: string): Promise<PlaceRef> => {
      const made = await this.serve(machineId, { op: "mkdir", parent, name });
      if (made.ok) {
        const { value } = made;
        if (!isPlaceRef(value)) {
          throw new SshRefused(UNREADABLE, false);
        }
        return { path: value.path, display: value.display };
      }
      throw new Refusal(
        "create_directory_failed",
        `${posix.join(parent, name)} could not be made on the host`,
        {
          path: posix.join(parent, name),
          detail: made.failure.detail ?? made.failure.code,
        },
      );
    };
    // The agents' directory under the root is made once: there again is not a failure.
    const agents = posix.join(root, "agents");
    const had = await this.serve(machineId, {
      op: "mkdir",
      parent: root,
      name: "agents",
    });
    if (!had.ok && had.failure.code !== "exists") {
      throw new Refusal(
        "create_directory_failed",
        `${agents} could not be made on the host`,
        { path: agents, detail: had.failure.detail ?? had.failure.code },
      );
    }
    return make(agents, agentId);
  }

  /** The client of the remote program joined over a machine's connection (`ssh/remote.ts`); null when none is: not connected, or a machine that cannot run it. */
  program(machineId: string): RemoteProgram | null {
    const record = this.byMachine(machineId);
    return record === undefined ? null : this.#joined(record);
  }

  #joined(record: SshHostRecord): RemoteProgram | null {
    const link = this.#links.get(record);
    return link.status === "connected" ? link.program : null;
  }

  /**
   * The client of the remote program on a machine; refused in a sentence when there is none to
   * ask: the host is not connected (`not_connected`), or the machine cannot run the program and
   * what it lacks is said (`unsupported`, with the step in the detail).
   */
  requireProgram(machineId: string): RemoteProgram {
    const record = this.requireMachine(machineId);
    const program = this.#joined(record);
    if (program !== null) {
      return program;
    }
    throw this.#noProgram(record);
  }

  /** The refusal for a machine whose program there is none to ask, as `requireProgram` gives it. */
  #noProgram(record: SshHostRecord): Refusal {
    const link = this.#links.get(record);
    if (link.status !== "connected") {
      return new Refusal(
        "not_connected",
        "that SSH host is not connected, so nothing can be asked of it",
        { machineId: record.machineId },
      );
    }
    const failure = link.deployed?.failure ?? null;
    return new Refusal(
      "unsupported",
      failure === null
        ? "Yuki's remote program is not running on that SSH host"
        : failure.text,
      {
        machineId: record.machineId,
        ...(failure === null ? {} : { detail: failure.next }),
      },
    );
  }

  /**
   * One of a machine's place ops (`MachinePlaceOp`), answered there by the same code as this
   * machine answers with (`@yuki/places`, in the remote program). What git says of a clone comes
   * to `emit` as it does; a signal stops it there. The machine's answer is the reply whole, a
   * failure being the machine's and not a thrown error, as on this machine.
   */
  async serve(
    machineId: string,
    operation: MachinePlaceOp,
    hooks: {
      emit?: ((event: unknown) => void) | undefined;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<MachinePlaceReply> {
    const program = this.requireProgram(machineId);
    const callId = newId();
    const emit = hooks.emit;
    const off =
      emit === undefined
        ? () => undefined
        : program.on("places.event", (params) => {
            if (params.callId === callId) {
              emit(params.event);
            }
          });
    const cancel = (): void => {
      program.notify("places.cancel", { callId });
    };
    hooks.signal?.addEventListener("abort", cancel);
    try {
      // A clone may take its minutes.
      return await program.request(
        "places.serve",
        { callId, op: operation },
        10 * 60_000,
      );
    } catch (error) {
      throw this.#unreached(error);
    } finally {
      off();
      hooks.signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * One of a machine's place ops answered, or refused as this machine's own would refuse it: for
   * the ops that do not stream. How the machine is asked is decided here, and nowhere else: by
   * its remote program where one runs (the same `@yuki/places` as this machine's,
   * `places.serve`), and where none can, by `sh -c` alone for what a script can answer
   * (`walkShellPlace`); an op that needs the program is refused as `requireProgram` refuses it. What a
   * machine answers is the machine's own, as the contracts have it (`places.ts` adds what is the
   * host's).
   */
  async place<Op extends MachinePlaceOp>(
    machineId: string,
    operation: Op,
  ): Promise<MachinePlaceResults[Op["op"]]> {
    const record = this.requireMachine(machineId);
    const program = this.#joined(record);
    if (program !== null) {
      return placeResult<Op["op"]>(
        operation.op,
        await this.#place(program, operation),
      );
    }
    const result = await walkShellPlace(operation, {
      facts: () => this.facts(record),
      rules: () => this.rules(record),
      run: (script) => this.run(record, script),
      onUnsupported: () => {
        throw this.#noProgram(record);
      },
    });
    return placeResult<Op["op"]>(operation.op, result);
  }

  /** A machine's answer of its own (`ok: false` being its failure), turned into the refusal this machine's would throw. */
  #place(
    program: RemoteProgram,
    operation: MachinePlaceOp | ProjectFilesOp | WorkspaceOp,
  ): Promise<unknown> {
    return program
      .request("places.serve", { callId: newId(), op: operation })
      .then((reply) => {
        if (reply.ok) {
          return reply.value;
        }
        throw placeRefusal(reply.failure);
      })
      .catch((error: unknown) => {
        throw this.#unreached(error);
      });
  }

  /** Git run on the machine by the remote program, for the host's own rules (a new project's first commit); what came of it, as it ended. */
  async git(
    machineId: string,
    args: readonly string[],
    cwd: string,
    limitMs?: number,
  ): Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    missing: boolean;
    timedOut: boolean;
    tooMuch?: boolean;
  }> {
    const program = this.requireProgram(machineId);
    const isFetch = gitSubcommandOf(args) === "fetch";
    const gitLimit = limitMs ?? (isFetch ? 60_000 : undefined);
    const rpcLimit =
      limitMs !== undefined ? limitMs + 10_000 : isFetch ? 70_000 : undefined;
    try {
      return await program.request(
        "git.run",
        { args, cwd, ...(gitLimit === undefined ? {} : { limitMs: gitLimit }) },
        rpcLimit,
      );
    } catch (error) {
      throw this.#unreached(error);
    }
  }

  /** Run the entire version check and write on the host that owns the file. */
  async workspace(
    machineId: string,
    operation: WorkspaceOp,
  ): Promise<WorkspaceReply> {
    return (await this.#place(
      this.requireProgram(machineId),
      operation,
    )) as WorkspaceReply;
  }

  /** Pull one bounded chunk of a remote workspace file for artifact ingestion. Undefined when daemon is older. */
  async artifactPullChunk(
    machineId: string,
    req: ArtifactPullChunkRequest,
    timeoutMs?: number,
  ): Promise<ArtifactPullChunkReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("artifact.pullChunk")) {
      return undefined;
    }
    try {
      return await program.request("artifact.pullChunk", req, timeoutMs);
    } catch (error) {
      if (error instanceof RemoteRefusal && error.remoteCode !== -1) {
        const data = error.data as { code?: unknown } | undefined;
        const code = typeof data?.code === "string" ? data.code : "file_io";
        throw new Refusal(code, error.message);
      }
      throw this.#unreached(error);
    }
  }

  /** Safely write an exported artifact to a remote workspace path. */
  async artifactWriteWorkspace(
    machineId: string,
    req: ArtifactWriteWorkspaceRequest,
    timeoutMs?: number,
  ): Promise<ArtifactWriteWorkspaceReply> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("artifact.writeWorkspace")) {
      throw new Refusal(
        "unsupported",
        "Upgrade the remote daemon to export artifacts to this SSH workspace",
      );
    }
    try {
      return await program.request("artifact.writeWorkspace", req, timeoutMs);
    } catch (error) {
      if (error instanceof RemoteRefusal && error.remoteCode !== -1) {
        const data = error.data as { code?: unknown } | undefined;
        const code = typeof data?.code === "string" ? data.code : "file_io";
        throw new Refusal(code, error.message);
      }
      throw this.#unreached(error);
    }
  }

  /** Aggregated workspace status + branch comparison in 1 RPC when the daemon supports it. */
  async workspaceStatus(
    machineId: string,
    req: WorkspaceStatusRequest,
  ): Promise<WorkspaceStatusReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.status")) {
      return undefined;
    }
    try {
      return await program.request(
        "workspace.status",
        req,
        req.refreshRemote === true ? 75_000 : undefined,
      );
    } catch (error) {
      throw this.#unreached(error);
    }
  }

  /** Aggregated single-file working or committed diff in 1 RPC when the daemon supports it. */
  async workspaceDiff(
    machineId: string,
    req: WorkspaceDiffRequest,
  ): Promise<WorkspaceDiffReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.diff")) {
      return undefined;
    }
    try {
      return await program.request("workspace.diff", req);
    } catch (error) {
      throw this.#unreached(error);
    }
  }

  /** Aggregated multi-file batch diff in 1 RPC when the daemon supports it. */
  async workspaceDiffBatch(
    machineId: string,
    req: WorkspaceDiffBatchRequest,
  ): Promise<WorkspaceDiffBatchReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.diffBatch")) {
      return undefined;
    }
    try {
      return await program.request("workspace.diffBatch", req);
    } catch (error) {
      throw this.#unreached(error);
    }
  }

  /** Non-blocking PR/MR lookup on the remote machine; degrades silently when unsupported or offline. */
  async workspacePullRequest(
    machineId: string,
    req: WorkspacePullRequestRequest,
  ): Promise<WorkspacePullRequestReply | undefined> {
    try {
      const program = this.requireProgram(machineId);
      if (!program.hello.capabilities.includes("workspace.pullRequest")) {
        return undefined;
      }
      return await program.request("workspace.pullRequest", req, 8000);
    } catch {
      return { pullRequest: null };
    }
  }

  async workspacePullRequestDiff(
    machineId: string,
    req: WorkspacePullRequestDiffRequest,
  ): Promise<WorkspacePullRequestDiffReply> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.pullRequestDiff")) {
      return { error: "unsupported" };
    }
    const reply = await program.request(
      "workspace.pullRequestDiff",
      req,
      PULL_REQUEST_DIFF_LIMITS.timeoutMs,
    );
    return reply;
  }

  async workspacePullRequestDetails(
    machineId: string,
    req: WorkspacePullRequestDetailsRequest,
  ): Promise<WorkspacePullRequestDetailsReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.pullRequestDetails")) {
      return undefined;
    }
    return program.request("workspace.pullRequestDetails", req, 20_000);
  }

  /** Walk the directory through the same daemon. Editing requires a confined walk. */
  async files(
    machineId: string,
    path: string,
    limit?: number,
    confined = false,
  ): Promise<{ files: string[]; truncated: boolean }> {
    const program = this.requireProgram(machineId);
    return (await this.#place(program, {
      op: "files",
      ...(confined ? { confined } : {}),
      path,
      ...(limit === undefined ? {} : { limit }),
    })) as { files: string[]; truncated: boolean };
  }

  /** The repositories inside a folder of the machine, found there by the same scan as here (`@yuki/reposcan`). */
  async scanNested(machineId: string, path: string): Promise<NestedScan> {
    const program = this.requireProgram(machineId);
    try {
      return await program.request("repos.scan", { path });
    } catch (error) {
      if (error instanceof RemoteRefusal && error.remoteCode !== -1) {
        throw new Refusal(
          "other",
          "the folders on that SSH host could not be looked through",
          { detail: error.message.slice(0, 200) },
        );
      }
      throw this.#unreached(error);
    }
  }

  /** Run a worktree operation on its machine. Keep Git diagnostics separate from the user-facing refusal. */
  async worktree<M extends WorktreeMethod>(
    machineId: string,
    method: M,
    params: ParamsOf<M>,
  ): Promise<ReplyOf<M>> {
    const program = this.requireProgram(machineId);
    try {
      // Making a worktree there puts its dependencies in too, before the answer comes (an install
      // of a lockfile the machine has not kept yet: minutes, where a request is waited for a
      // minute), so that one answer is waited for as long as an install may take, and more for
      // the copy of what it installed.
      return await program.request(
        method,
        params,
        method === "worktree.create"
          ? DEPS_INSTALL_TIMEOUT_MS + WORKTREE_CREATE_MARGIN_MS
          : method === "worktree.checkpoint" ||
              method === "worktree.remove" ||
              method === "worktree.unmountLayer"
            ? WORKTREE_CREATE_MARGIN_MS
            : undefined,
      );
    } catch (error) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.runtime_error
      ) {
        // Only the explicit marker identifies a user-facing WorktreeFailure.
        // Older daemons may put raw Git diagnostics in a runtime error.
        const data = isRecord(error.data) ? error.data : undefined;
        const code =
          data?.code === "worktree_failed" ? "worktree_failed" : "other";
        throw new Refusal(code, error.message, {
          detail:
            typeof data?.said === "string"
              ? data.said.slice(0, 2000)
              : JSON.stringify(error.data ?? {}).slice(0, 300),
        });
      }
      throw this.#unreached(error);
    }
  }

  /** A line for the Details of the SSH host a machine is, as the host's own dealings write there (`tasks/runner.ts`: what git said of a worktree). A machine no host is is nothing to write of. */
  noteMachine(machineId: string, line: string): void {
    const record = this.byMachine(machineId);
    if (record !== undefined) {
      this.#note(record, line);
    }
  }

  /**
   * The failure of a call to a machine whose program could not be reached: the connection went
   * under the call, or it did not answer. Anything else is thrown as it was.
   */
  #unreached(error: unknown): unknown {
    if (!(error instanceof RemoteRefusal) || error.remoteCode !== -1) {
      return error;
    }
    return new Refusal(
      "offline",
      "the connection to that SSH host went before its remote program answered",
    );
  }

  /**
   * Before the connection is taken down on purpose: the remote program is stopped when no
   * session is alive in it, so that nothing of Yuki's is left running on the machine; one
   * with a session alive keeps running, and ends by itself when that is over (the fourth step
   * tells the sessions to stop).
   */
  async #stopping(
    record: SshHostRecord,
    program: RemoteProgram | null,
  ): Promise<void> {
    if (program === null) {
      return;
    }
    const stopped = await program
      .request("daemon.stop", {}, 10_000)
      .then(() => true)
      .catch(() => false);
    this.#note(
      record,
      stopped
        ? "the remote program stopped: no session was alive in it"
        : "the remote program keeps running there: a session is alive in it, or it did not answer",
    );
    program.close();
  }

  view(record: SshHostRecord): SshHostView {
    const machine = this.#store.get(
      "SELECT home, os FROM machine WHERE id = ?",
      record.machineId,
    );
    return {
      id: record.id,
      machineId: record.machineId,
      name: nameOf(record),
      host: record.host,
      port: record.port,
      username: record.username,
      identityFile: record.identityFile,
      proxyCommand: record.proxyCommand,
      jumpHost: record.jumpHost,
      configHost: record.configHost,
      source: record.source,
      home: (machine?.home as string | null | undefined) ?? null,
      os: (machine?.os as string | null | undefined) ?? null,
      lastTest: record.lastTest,
      // How the host's connection stands: of a host never connected, disconnected since it was added.
      connection: this.#links.get(record).view(),
      ...(this.#joined(record) !== null && this.#resources.has(record.id)
        ? { resources: this.#resources.get(record.id)! }
        : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  views(): SshHostView[] {
    return this.list().map((one) => this.view(one));
  }

  /**
   * The sessions the remote program has on a computer (`daemon.status`): those the host opened,
   * named by its own record of them, and any it finds there and does not know, as one left by a
   * host that ran on another data directory.
   */
  async sessions(hostId: string): Promise<SshRemoteSession[]> {
    const record = this.require(hostId);
    const had = await this.requireRuntimes(record.machineId).sessionsOf();
    return had.map((one) => {
      // What the machine was told the session is for: the host's record of it, where there is one.
      // The record says too whose it is and what it works on, which is how a reader tells the
      // sessions of one computer apart: the agent, and its task or its conversation.
      const own = lookupSessionOwner(this.#store, one.hostId);
      return {
        sessionId: one.sessionId,
        hostId: own?.id ?? null,
        ...(own === undefined
          ? {}
          : {
              agentId: own.agentId,
              taskId: own.taskId,
              // The SSH page links to either the task or an ordinary chat.
              conversationId: own.taskId === null ? own.conversationId : null,
            }),
        runtimeId: one.runtimeId,
        cwd: one.cwd ?? "",
        live: one.live,
        startedAt: one.startedAt ?? Date.now() - one.ageMs,
      };
    });
  }

  /** End a session of the remote program on a computer there, as its own dispose would. */
  async stopSession(hostId: string, sessionId: string): Promise<void> {
    const record = this.require(hostId);
    const runtimes = this.requireRuntimes(record.machineId);
    const had = (await runtimes.sessionsOf()).find(
      (one) => one.sessionId === sessionId,
    );
    if (had === undefined) {
      throw new Refusal(
        "unknown_session",
        "no session of that id is on the machine",
        { sessionId },
      );
    }
    // One that is over there already is nothing to end.
    if (!had.live) {
      return;
    }
    // Whoever works in the session is told first: a run stops its turn by its own word, and ends
    // as interrupted.
    const stoppers = [...this.#stoppers];
    for (const tell of stoppers) {
      tell(sessionId);
    }
    await runtimes.stop(sessionId);
    this.#note(
      record,
      `the session ${sessionId.slice(0, 8)} on the machine was ended from here`,
    );
  }

  /** How a host is reached, as `run.ts` gives it to ssh. */
  routeOf(record: SshHostRecord): SshRoute {
    return {
      host: record.host,
      port: record.port,
      username: record.username,
      identityFile: record.identityFile,
      proxyCommand: record.proxyCommand,
      jumpHost: record.jumpHost,
    };
  }

  /**
   * What an interactive terminal on this host's machine starts `ssh` with: the program, the
   * arguments every call gets (a test's config), the route, the host's keys, and the socket of
   * the kept connection when one can be shared. A word ssh needs is asked in the terminal
   * itself, not through the page, so no askpass channel is opened here.
   */
  async terminal(machineId: string): Promise<{
    program: string;
    options: SshOptions;
    route: SshRoute;
    explicit: boolean;
    keys: HostKeys;
    socket: string | null;
  }> {
    const record = this.requireMachine(machineId);
    const byAlias = byAliasOf(record);
    const route = this.routeOf(record);
    const keys = await this.#known.keys(route, byAlias);
    const dir = this.#socketDirectory();
    const socket = dir === undefined ? null : controlSocket(route, dir, MASTER);
    return {
      program: this.#program(),
      options: this.#options,
      route,
      explicit: !byAlias,
      keys,
      socket,
    };
  }

  /**
   * Add a host, as a form or the config describes one. The same computer, port and user as a
   * host there is already is that host (`existed`); one that was forgotten is brought back as
   * it is described now, with what were its projects. Nothing is connected to. `config` is the
   * config already read, when the caller has it (an import reads it once for all its aliases).
   */
  add(
    input: {
      label?: string | undefined;
      host: string;
      port?: number | undefined;
      username?: string | undefined;
      identityFile?: string | undefined;
      proxyCommand?: string | undefined;
      jumpHost?: string | undefined;
      /** An import from the config names the alias as the config spells it. */
      configHost?: string | undefined;
    },
    config: readonly SshConfigHost[] = this.#config(),
  ): { record: SshHostRecord; existed: boolean } {
    const fields = this.#described(input, input.configHost === undefined);
    // Described by hand, both ways in are given to ssh; an import's are the config's own, read
    // by ssh itself when the host is dialed by its alias.
    if (input.configHost === undefined) {
      this.#oneWayIn(fields);
    }
    const source = input.configHost === undefined ? "manual" : "ssh-config";
    const configHost =
      input.configHost ??
      (aliasIsKnownInConfig(fields.host, config) ? fields.host : null);
    const now = this.#now();
    const existing = this.#endpoint(fields, false);
    if (existing !== undefined) {
      return { record: existing, existed: true };
    }
    const forgotten = this.#endpoint(fields, true);
    const label = (input.label ?? "").trim().slice(0, MAX_LABEL);
    if (forgotten !== undefined) {
      // Brought back as it is now: the machine row stays, so what was its projects is its own.
      this.#store.run(
        "UPDATE ssh_host SET label = ?, host = ?, port = ?, username = ?, identity_file = ?, proxy_command = ?, jump_host = ?, config_host = ?, source = ?, updated_at = ?, last_test_at = NULL, last_test_ok = NULL, last_test_kind = NULL, last_test_text = NULL, last_test_next = NULL, removed_at = NULL WHERE id = ?",
        label,
        fields.host,
        fields.port,
        fields.username,
        fields.identityFile,
        fields.proxyCommand,
        fields.jumpHost,
        configHost,
        source,
        now,
        forgotten.id,
      );
      const record = this.require(forgotten.id);
      // Brought back as it is described now: what the host said of itself before, and a failure
      // remembered of it, say nothing of this (a connection asked of it before may answer after).
      this.#facts.delete(forgotten.id);
      this.#failed.delete(forgotten.id);
      this.#links.forget(forgotten.id);
      this.#store.run(
        "UPDATE machine SET home = NULL, os = NULL WHERE id = ?",
        forgotten.machineId,
      );
      this.#nameMachine(record);
      return { record, existed: false };
    }
    const machineId = newId();
    const record: SshHostRecord = {
      id: newId(),
      machineId,
      label,
      ...fields,
      configHost,
      source,
      createdAt: now,
      updatedAt: now,
      lastTest: null,
    };
    this.#store.transaction(() => {
      this.#store.run(
        "INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at) VALUES (?, 'ssh', ?, 'offline', NULL, NULL, NULL, ?, NULL)",
        machineId,
        nameOf(record),
        now,
      );
      this.#store.run(
        "INSERT INTO ssh_host (id, machine_id, label, host, port, username, identity_file, proxy_command, jump_host, config_host, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        record.id,
        machineId,
        record.label,
        record.host,
        record.port,
        record.username,
        record.identityFile,
        record.proxyCommand,
        record.jumpHost,
        record.configHost,
        record.source,
        now,
        now,
      );
    });
    return { record, existed: false };
  }

  /**
   * Change a host. A field left out stays, and an empty one clears (the port only by another
   * number). When how it is reached changes, what the last connection said no longer holds
   * and is dropped, and a host that came from the config becomes one described by hand: what
   * the record says is then what is passed to ssh. An identity file sent as the record has it
   * is not looked for again: a form sends every field each time it is saved, and a host brought
   * from the config may name a key this machine does not have (one shared among computers).
   * Such a host may also keep both a proxy command and a jump host, as its block in the config
   * has them; a host described by hand takes one way in (`#oneWayIn`).
   */
  update(
    id: string,
    change: {
      label?: string | undefined;
      host?: string | undefined;
      port?: number | null | undefined;
      username?: string | null | undefined;
      identityFile?: string | null | undefined;
      proxyCommand?: string | null | undefined;
      jumpHost?: string | null | undefined;
    },
  ): SshHostRecord {
    const current = this.require(id);
    // The host as typed may carry a user and a port (`user@host:2222`); they fill what the
    // change did not name, else what is there stays.
    const parsed =
      change.host === undefined ? null : parseSshHostInput(change.host);
    const username =
      change.username !== undefined
        ? change.username === null
          ? ""
          : change.username
        : (parsed?.username ?? current.username);
    const fields = this.#described(
      {
        host: change.host ?? current.host,
        ...(change.port !== undefined && change.port !== null
          ? { port: change.port }
          : parsed?.port !== undefined
            ? { port: parsed.port }
            : { port: current.port }),
        username,
        identityFile:
          change.identityFile === undefined
            ? current.identityFile
            : (change.identityFile ?? ""),
        ...(change.proxyCommand === undefined
          ? { proxyCommand: current.proxyCommand }
          : { proxyCommand: change.proxyCommand ?? "" }),
        ...(change.jumpHost === undefined
          ? { jumpHost: current.jumpHost }
          : { jumpHost: change.jumpHost ?? "" }),
      },
      change.identityFile !== undefined &&
        (change.identityFile ?? "").trim() !== current.identityFile,
    );
    const label =
      change.label === undefined
        ? current.label
        : change.label.trim().slice(0, MAX_LABEL);
    const moved = !sameRoute(this.routeOf(current), fields);
    // A host that stays as its alias describes it keeps what the config says of the way in (ssh
    // reads the config itself); one described by hand, or one become so now, has it given to ssh.
    if (moved || current.source !== "ssh-config") {
      this.#oneWayIn(fields);
    }
    const other = this.#endpoint(fields, false);
    if (other !== undefined && other.id !== id) {
      throw new Refusal(
        "host_exists",
        "another SSH host reaches that computer, port and user already",
        { hostId: other.id },
      );
    }
    const configHost = moved
      ? aliasIsKnownInConfig(fields.host, this.#config())
        ? fields.host
        : null
      : current.configHost;
    const source =
      moved && current.source === "ssh-config" ? "manual" : current.source;
    const changed =
      moved || !sameFields(fields, current) || label !== current.label;
    this.#store.run(
      `UPDATE ssh_host SET label = ?, host = ?, port = ?, username = ?, identity_file = ?, proxy_command = ?, jump_host = ?, config_host = ?, source = ?, updated_at = ?${moved ? ", last_test_at = NULL, last_test_ok = NULL, last_test_kind = NULL, last_test_text = NULL, last_test_next = NULL" : ""} WHERE id = ?`,
      label,
      fields.host,
      fields.port,
      fields.username,
      fields.identityFile,
      fields.proxyCommand,
      fields.jumpHost,
      configHost,
      source,
      changed ? this.#now() : current.updatedAt,
      id,
    );
    if (moved) {
      this.#facts.delete(id);
      this.#failed.delete(id);
      // Another computer, or another way to it: what it said of itself is not known, and the
      // connection kept to the old way is nothing.
      this.#links.forget(id);
      this.#store.run(
        "UPDATE machine SET home = NULL, os = NULL WHERE id = ?",
        current.machineId,
      );
    }
    const record = this.require(id);
    this.#nameMachine(record);
    return record;
  }

  /** Forget a host: nothing on the computer is touched, and its projects stay recorded. */
  remove(id: string): { hostId: string; machineId: string; projects: number } {
    const record = this.require(id);
    const projects =
      this.#store.readValue(
        sqlNumber,
        "SELECT COUNT(*) FROM project WHERE machine_id = ? AND archived = 0 AND deleted_at IS NULL",
        record.machineId,
      ) ?? 0;
    const now = this.#now();
    this.#store.run(
      "UPDATE ssh_host SET removed_at = ?, updated_at = ? WHERE id = ?",
      now,
      now,
      id,
    );
    this.#facts.delete(id);
    this.#failed.delete(id);
    this.#machines.delete(id);
    this.#activePrograms.delete(id);
    this.#resources.delete(id);
    this.#links.forget(id);
    this.#kept.delete(id);
    this.#watchers.delete(id);
    this.#runtimes.get(record.machineId)?.dispose();
    this.#runtimes.delete(record.machineId);
    this.#notifyChange(record.machineId, true);
    return { hostId: id, machineId: record.machineId, projects };
  }

  /**
   * Connect once, with the shortest of commands, and keep what came of it. What the host says
   * of itself on the way (its home, its system, whether it has git) is kept too. The connection
   * is asked for every time, whatever a browse heard lately.
   */
  async test(id: string): Promise<SshHostRecord> {
    const record = this.require(id);
    const at = this.#now();
    let failure: SshFailure | null = null;
    try {
      await this.facts(record, true);
    } catch (error) {
      if (!(error instanceof SshRefused)) {
        throw error;
      }
      failure = error.failure;
    }
    // The connection was made to the host as it was when the call came (which may be a while
    // ago, and another client may have changed it since): if it was forgotten, there is no host
    // to say it of; if how it is reached changed, what came of that is not said of this one.
    const now = this.get(id);
    if (now === undefined) {
      throw new Refusal(
        "unknown_host",
        "that SSH host was forgotten while it was being tested",
        { hostId: id },
      );
    }
    if (!sameRoute(this.routeOf(now), this.routeOf(record))) {
      return now;
    }
    // Another client's test may have been answered meanwhile: what is kept is the result of the
    // test begun last, not of the one that answered last.
    if (now.lastTest !== null && now.lastTest.at > at) {
      return now;
    }
    this.#store.run(
      `UPDATE ssh_host SET last_test_at = ?, last_test_ok = ?, ${failure === null ? "last_test_kind = NULL, last_test_text = NULL, last_test_next = NULL" : "last_test_kind = ?, last_test_text = ?, last_test_next = ?"}, updated_at = ? WHERE id = ?`,
      at,
      failure === null ? 1 : 0,
      ...(failure === null ? [] : [failure.kind, failure.text, failure.next]),
      at,
      id,
    );
    return this.require(id);
  }

  /* ---------------------------------------------------------------- ~/.ssh/config */

  #config(): SshConfigHost[] {
    return loadUserSshConfig(this.#options.configDir);
  }

  #configEnv() {
    return {
      program: this.#program(),
      options: this.#options,
      configDir: this.#options.configDir,
    };
  }

  async configHosts(): Promise<{
    hosts: SshConfigHostView[];
    configPath: string | null;
  }> {
    return listSshConfigHosts({
      ...this.#configEnv(),
      store: this.#store,
      existing: this.list(),
    });
  }

  /** An alias as `ssh -G` resolves it: everything effective, Includes and `Match` included. */
  async resolveConfigHost(raw: string): Promise<SshConfigHostResolved> {
    return resolveSshConfigHost(raw, this.#configEnv());
  }

  async importConfig(aliases: readonly string[]): Promise<{
    records: SshHostRecord[];
    added: number;
    existed: number;
  }> {
    return importSshConfigHosts(aliases, {
      ...this.#configEnv(),
      store: this.#store,
      list: () => this.list(),
      add: (input, config) => this.add(input, config),
    });
  }

  /* ---------------------------------------------------------------- on the host */

  /**
   * What the host said of itself, asked once for a record as it is: its home directory (where
   * `~` is), its system, and whether it has git. A host that could not be reached is not asked
   * again for `FAILED_MS` by the calls that only pass by it (a folder asked for): they are
   * answered with the same failure at once, and not after another wait. `insist` asks every
   * time, as the test of a connection does: neither what a browse heard nor what an earlier test
   * heard stands in for it, and what it hears takes the place of what was kept.
   */
  facts(record: SshHostRecord, insist = false): Promise<RemoteFacts> {
    if (!insist) {
      const kept = this.#facts.get(record.id);
      if (kept !== undefined) {
        return kept;
      }
      const failed = this.#failed.get(record.id);
      if (
        failed !== undefined &&
        sameRoute(failed.route, this.routeOf(record)) &&
        this.#now() - failed.at < FAILED_MS
      ) {
        return Promise.reject(failed.failure);
      }
    }
    const asked: Promise<RemoteFacts> = this.#askFacts(record)
      .then((facts) => {
        // Any connection to the host as it is now clears a failure remembered of it, this
        // asking's or another's: a browse's slow connection may answer after a test's quick one
        // failed, and the host has answered since.
        if (this.#stillThis(record)) {
          this.#failed.delete(record.id);
        }
        return facts;
      })
      .catch((error: unknown) => {
        // Only what is kept is this asking's: the record may have been changed meanwhile, and
        // another asking for it be under way.
        if (this.#facts.get(record.id) === asked) {
          this.#facts.delete(record.id);
        }
        // A failure is remembered of the host as it is now, as `#askFacts` writes of it: asked
        // of a host that was changed or forgotten meanwhile, it is not said of it.
        if (error instanceof SshRefused && this.#stillThis(record)) {
          this.#failed.set(record.id, {
            route: this.routeOf(record),
            at: this.#now(),
            failure: error,
          });
        }
        throw error;
      });
    this.#facts.set(record.id, asked);
    return asked;
  }

  /**
   * Whether a connection asked of `record` was asked of the host as it is now: the host is
   * still there, and reached the way `record` says.
   */
  #stillThis(record: SshHostRecord): boolean {
    const now = this.get(record.id);
    return (
      now !== undefined && sameRoute(this.routeOf(now), this.routeOf(record))
    );
  }

  /**
   * Ask the host what it says of itself, with `run` (one `ssh` of the command's own by default;
   * over the kept connection when the connection is being made). What the host prints is read as
   * anyone's: a home that is not a POSIX path, or too long to be one, is no answer, and the try
   * that asked is not one trying again would mend.
   */
  async #askFacts(
    record: SshHostRecord,
    run: (script: string) => Promise<SshRun> = (script) =>
      this.run(record, script),
  ): Promise<RemoteFacts> {
    const answered = await run(buildFactsProbeScript());
    const { facts, machine } = parseFactsProbeOutput(answered);
    this.#machines.set(record.id, machine);
    // Asked of the host as it was when the call came. If the record was forgotten or changed
    // meanwhile, what came of it is not said of the machine.
    const now = this.get(record.id);
    if (
      now !== undefined &&
      sameRoute(this.routeOf(now), this.routeOf(record))
    ) {
      this.#store.run(
        "UPDATE machine SET home = ?, os = ?, last_seen_at = ? WHERE id = ?",
        facts.home,
        facts.os === "" ? null : facts.os,
        this.#now(),
        record.machineId,
      );
    }
    return facts;
  }

  /** The path rules of a host: POSIX, and `~` is its home. */
  async rules(record: SshHostRecord): Promise<PathRules> {
    return new PathRules("posix", (await this.facts(record)).home);
  }

  /** A typed path by the host's rules, and what is there: `place` of a `resolve` op, by the program where it runs and by a script where none does. */
  resolve(machineId: string, raw: string): Promise<PlaceResolved> {
    return this.place(machineId, {
      op: "resolve",
      path: raw,
    });
  }

  /** One level of a directory on the host, its home when none is named: `place` of a `list` op. */
  listing(
    machineId: string,
    raw?: string,
    files = false,
  ): Promise<PlaceListing> {
    return this.place(machineId, {
      op: "list",
      ...(raw === undefined ? {} : { path: raw }),
      files,
    });
  }

  /**
   * A directory as a project's: the root of the work tree it is in when the host's git says
   * it is in one, else what the markers say, else the directory itself as a plain folder.
   */
  async probe(
    machineId: string,
    raw: string,
  ): Promise<{ root: string; repository: boolean }> {
    const record = this.requireMachine(machineId);
    const program = this.#joined(record);
    if (program !== null) {
      // The machine reads its own markers and its own git (`repos.root`, `@yuki/reposcan` there).
      const rules = await this.rules(record);
      const resolved = rules.resolve(raw);
      if (!resolved.ok) {
        throw new Refusal(
          resolved.failure.code,
          "that is not a path on the host",
        );
      }
      try {
        const found = await program.request("repos.root", {
          path: resolved.path,
        });
        return {
          // What the machine's git said the root is, when that is a path: else the directory asked for.
          root: reportedPath(found.root ?? undefined) ?? resolved.path,
          repository: found.repository === true,
        };
      } catch (error) {
        throw this.#unreached(error);
      }
    }
    return probeShellRepository(
      await this.rules(record),
      raw,
      this.run.bind(this, record),
    );
  }

  /* ---------------------------------------------------------------- running */

  /**
   * Run a script on the host through `sh -c`. Over the kept connection when the host is
   * connected, waiting while one is being made; else one `ssh` of its own, as the second phase
   * ran them. A connection that did not hold, or a sign-in that was refused, is refused with the
   * host's sentence and its next step (`SshRefused`, `ssh_failed`); a command that ran and
   * failed returns as it ended, for the caller to read.
   */
  async run(record: SshHostRecord, script: string): Promise<SshRun> {
    const link = this.#links.get(record);
    return link.run({
      over: () => this.#told(record, link.command(script)),
      once: () => this.#once(record, script),
    });
  }

  /**
   * One command in one `ssh` (`sshArgs`), as the second phase ran them: a word ssh needs is
   * asked of the user on the way (`#open`), and the command's time is not spent on the answer.
   */
  async #once(record: SshHostRecord, script: string): Promise<SshRun> {
    const byAlias = byAliasOf(record);
    const route = this.routeOf(record);
    const keys = await this.#known.keys(route, byAlias);
    const channel = await this.#open(record);
    try {
      const args = [
        ...sshArgs(route, {
          ...this.#options,
          socketDir: this.#socketDirectory(),
          explicit: !byAlias,
          keys,
          ...(channel === undefined ? {} : { asking: channel.env }),
        }),
        remoteCommand(script),
      ];
      return await this.#told(
        record,
        runSsh(this.#program(), args, this.#options.runMs ?? RUN_MS, channel),
      );
    } finally {
      channel?.close();
    }
  }

  /**
   * How a run ended, as a call is told: ssh's own failure (its status 255) or its trouble, as a
   * refusal with the host's sentence; a command that ran, as it ended.
   */
  async #told(record: SshHostRecord, run: Promise<SshRun>): Promise<SshRun> {
    try {
      const answered = await run;
      if (answered.code === CONNECTION_FAILED) {
        throw this.#refused(
          record,
          failureOfRun(answered, this.#known.own),
          answered.stderr,
        );
      }
      return answered;
    } catch (error) {
      if (error instanceof SshRefused) {
        throw error;
      }
      if (!isSshRunError(error)) {
        throw error;
      }
      throw this.#refused(record, failureOfRun(error, this.#known.own), "");
    }
  }

  #program(): string {
    return this.#options.program ?? "ssh";
  }

  /**
   * Where the control sockets go, and the askpass helper with them: the directory of the host's
   * own under the data directory, made when it is not there. It is used only while it is the
   * user's alone (as orca's `ensurePrivateDirectory` reads it): a directory and not a link,
   * owned by this user, with no permission for group or other. A socket in it is a way into a
   * session of the user's, so a directory anyone else could reach is left alone, and nothing is
   * shared then, nothing asked there.
   */
  #socketDirectory(): string | undefined {
    try {
      mkdirSync(this.#socketDir, { recursive: true, mode: 0o700 });
      // `mkdir` leaves a directory that is there as it is, and `lstat` does not follow a link:
      // the kind, the owner and the permissions are read of the directory itself.
      const uid = process.getuid?.();
      const stat = lstatSync(this.#socketDir);
      if (
        uid === undefined ||
        !stat.isDirectory() ||
        stat.uid !== uid ||
        (stat.mode & 0o77) !== 0
      ) {
        return undefined;
      }
      // The host's own `known_hosts` is there before ssh writes a key to it: the user's alone to
      // read, as a file of the host's is (ssh would make it as anyone's).
      const known = this.#known.own;
      if (!existsSync(known)) {
        closeSync(openSync(known, "wx", 0o600));
      }
      return this.#socketDir;
    } catch {
      // Not made, or not to be read: without the directory no connection is shared.
      return undefined;
    }
  }

  /** The refusal a page shows for a host that could not be reached, and the line the log keeps. */
  #refused(
    record: SshHostRecord,
    failure: SshFailure,
    stderr: string,
  ): SshRefused {
    const said = `[ssh] connection failed (${failure.kind})${lastLines(stderr)}`;
    this.#warn(said);
    this.#note(record, said);
    return new SshRefused(failure);
  }

  /* ---------------------------------------------------------------- connection */

  /**
   * Bring the connection up and keep it up (`Link.connect`): how it goes is read off the host's
   * `connection`, never thrown. A host that is up already, or being brought up, is left as it
   * is. `unsupported` where no connection can be kept (no directory of the user's own for the
   * socket).
   */
  connect(id: string): SshHostRecord {
    const record = this.require(id);
    const link = this.#links.get(record);
    if (!link.supported) {
      throw new Refusal(
        "unsupported",
        "a connection cannot be kept to that SSH host from here: there is no directory of the user's own to keep it in",
      );
    }
    link.connect();
    return record;
  }

  /** Take the connection down and stop keeping it up (`Link.disconnect`). */
  async disconnect(id: string): Promise<SshHostRecord> {
    const record = this.require(id);
    await this.#links.get(record).disconnect();
    return record;
  }

  /** The word ssh is waiting for, asked of the user now; null when it waits for none. */
  prompt(): SshCredentialPrompt | null {
    return this.#shown === null ? null : { ...this.#shown.prompt };
  }

  /** What is kept of the dealings with a host, for its Details. */
  details(id: string): { host: SshHostView; log: string } {
    const record = this.require(id);
    return {
      host: this.view(record),
      log: (this.#kept.get(record.id) ?? []).join("\n"),
    };
  }

  /** A channel for a ssh of this host that may ask a word; nothing can be asked where there is none. */
  async #open(record: SshHostRecord): Promise<Channel | undefined> {
    const channel = await this.#askpass.open();
    if (channel === undefined) {
      return undefined;
    }
    channel.onAsk = (word): void => {
      this.#note(record, `ssh asked for a ${word.kind} (${word.detail})`);
      this.#queue.push({ record, channel, word, prompt: null });
      this.#show();
    };
    // The ssh that asked is gone: a word of its waiting is nothing now.
    channel.onClose = (): void => {
      this.#forgotten(channel);
    };
    return channel;
  }

  /** The word to ask of the user now, one at a time: the next ssh is waiting for. */
  #show(): void {
    if (this.#shown !== null) {
      return;
    }
    const next = this.#queue.shift();
    if (next === undefined) {
      // The last one ended.
      this.#wire.pushNow("sshHosts");
      return;
    }
    const shown = {
      ...next,
      prompt: {
        id: newId(),
        hostId: next.record.id,
        kind: next.word.kind,
        detail: next.word.detail,
        expiresAt: this.#now() + this.#timings.askMs,
      },
      timer: setTimeout(() => {
        this.#note(next.record, "nobody answered in time");
        this.#settle(null);
      }, this.#timings.askMs),
    };
    shown.timer.unref?.();
    this.#shown = shown;
    this.#note(next.record, "asked of the user");
    this.#wire.pushNow("sshHosts");
  }

  /**
   * The answer to the word asked (`submit`): the word itself, or null to decline it, which
   * ends that attempt as a refused sign-in. A word that is not being waited for is refused.
   */
  submit(promptId: string, value: string | null | undefined): void {
    if (this.#shown === null || this.#shown.prompt.id !== promptId) {
      throw new Refusal(
        "unknown_prompt",
        "that word is not being waited for: it was answered, or its time ran out",
      );
    }
    // An empty word is no word: declined.
    this.#settle(
      value === null || value === undefined || value === "" ? null : value,
    );
  }

  #settle(value: string | null): void {
    const shown = this.#shown;
    if (shown === null) {
      return;
    }
    this.#shown = null;
    clearTimeout(shown.timer);
    this.#note(shown.record, value === null ? "declined" : "answered");
    shown.word.answer(value);
    this.#wire.pushNow("sshHosts");
    this.#show();
  }

  #forgotten(channel: Channel): void {
    for (let at = this.#queue.length - 1; at >= 0; at -= 1) {
      if (this.#queue[at]!.channel === channel) this.#queue.splice(at, 1);
    }
    if (this.#shown === null || this.#shown.channel !== channel) {
      return;
    }
    const shown = this.#shown;
    this.#shown = null;
    clearTimeout(shown.timer);
    this.#note(shown.record, "ssh went while its word was waited for");
    this.#wire.pushNow("sshHosts");
    this.#show();
  }

  /** A line for the Details of a host: the last few hundred, the oldest first, of no secret. */
  #note(record: SshHostRecord, line: string): void {
    const kept = this.#kept.get(record.id) ?? [];
    kept.push(`${clockTime(this.#now())} ${line}`);
    let size = kept.reduce((sum, one) => sum + one.length, 0);
    while (
      kept.length > 1 &&
      (kept.length > MAX_KEPT || size > MAX_KEPT_CHARS)
    ) {
      size -= kept.shift()!.length;
    }
    this.#kept.set(record.id, kept);
  }

  /**
   * The host is going, by a stop or by its end (`exit`): every connection is taken down now,
   * its master with it, and nothing more runs for one. Nothing is saved: the store may be closed.
   */
  halt(): void {
    this.#activePrograms.clear();
    this.#resources.clear();
    this.#links.halt();
    this.#endAsked();
  }

  /** Every connection is taken down, and what was asked of the user is ended: the host is stopping. */
  dispose(): void {
    this.#activePrograms.clear();
    this.#resources.clear();
    this.#links.dispose();
    this.#endAsked();
    LIVING.delete(this);
  }

  /** What was asked of the user for a word is ended without one. */
  #endAsked(): void {
    const shown = this.#shown;
    if (shown !== null) {
      this.#shown = null;
      clearTimeout(shown.timer);
      shown.word.answer(null);
    }
    this.#queue.length = 0;
  }

  /**
   * The ssh a host that went without a stop left (killed, or gone with the terminal it ran in) is
   * taken away before anything connects: every master is asked to go over the socket it left
   * under the data directory (`run.ts`, `exitArgs`), and that socket goes, as does the channel a
   * word was asked through (`askpass.ts`). The directory is one host's, so what listens there
   * belongs to none that is living, and a socket left where the next connection's goes is in its
   * way. Only a directory that is there is looked at: none is made for this.
   */
  async clearMasters(): Promise<void> {
    let names: string[];
    try {
      names = readdirSync(this.#socketDir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(this.#socketDir, name);
      if (!name.startsWith(MASTER)) {
        if (/^ask-.*\.sock$/u.test(name)) {
          this.#remove(path);
        }
        continue;
      }
      // Asked to go over its socket: one that is not there says so, and goes anyway.
      await runSsh(
        this.#program(),
        exitArgs(path, this.#options),
        EXIT_MS,
      ).catch(() => undefined);
      this.#remove(path);
    }
  }

  /** A socket a host that went left; one that will not go is left as it was, in its way as before. */
  #remove(path: string): void {
    try {
      rmSync(path, { force: true });
    } catch {
      // Said of by the next connection, which finds it there.
    }
  }

  /* ---------------------------------------------------------------- the wire */

  /** Show the target and answer its actions. What it returns takes both away. */
  register(): () => void {
    const moved = (): void => {
      this.#wire.pushNow("sshHosts");
      this.#wire.pushNow("projects");
      this.#wire.push("places");
    };
    const offs = [
      // The list is sent with the `hello`; the word ssh waits for comes and goes.
      publish(
        this.#wire,
        "sshHosts",
        { list: () => this.views(), prompt: () => this.prompt() },
        { eager: true },
      ),
      op(this.#wire, "sshHosts", "add", (args) => {
        const { record, existed } = this.add({
          label: args.optionalString("name"),
          // Blank is refused as a host that is not there (`host_required`), not as a bad call.
          host: args.optionalString("host") ?? "",
          port: args.optionalInteger("port"),
          username: args.optionalString("username"),
          identityFile: args.optionalString("identityFile"),
          proxyCommand: args.optionalString("proxyCommand"),
          jumpHost: args.optionalString("jumpHost"),
        });
        moved();
        return { host: this.view(record), existed };
      }),
      op(this.#wire, "sshHosts", "update", (args) => {
        const record = this.update(args.string("hostId"), {
          label: args.optionalString("name"),
          host: args.optionalString("host"),
          port: args.nullableInteger("port"),
          username: args.nullableString("username"),
          identityFile: args.nullableString("identityFile"),
          proxyCommand: args.nullableString("proxyCommand"),
          jumpHost: args.nullableString("jumpHost"),
        });
        moved();
        return { host: this.view(record) };
      }),
      op(this.#wire, "sshHosts", "remove", (args) => {
        const removed = this.remove(args.string("hostId"));
        moved();
        return removed;
      }),
      // Bringing a connection up returns at once: how it goes is read off the host's
      // `connection`, never thrown. Taking it down may wait for what runs on the host to stop.
      op(this.#wire, "sshHosts", "connect", (args) => {
        const record = this.connect(args.string("hostId"));
        this.#wire.pushNow("sshHosts");
        return { host: this.view(record) };
      }),
      op(
        this.#wire,
        "sshHosts",
        "disconnect",
        async (args) => ({
          host: this.view(await this.disconnect(args.string("hostId"))),
        }),
        { unordered: true },
      ),
      op(this.#wire, "sshHosts", "submit", (args) => {
        this.submit(args.string("promptId"), args.nullableString("value"));
        return {};
      }),
      op(this.#wire, "sshHosts", "details", (args) => ({
        ...this.details(args.string("hostId")),
      })),
      // The sessions the remote program has on the computer, and an end to one of them: refused
      // as a place on the computer is when it is not linked.
      op(
        this.#wire,
        "sshHosts",
        "sessions",
        async (args) => ({
          sessions: await this.sessions(args.string("hostId")),
        }),
        { unordered: true },
      ),
      op(
        this.#wire,
        "sshHosts",
        "stopSession",
        async (args) => {
          await this.stopSession(
            args.string("hostId"),
            args.string("sessionId"),
          );
          return {};
        },
        { unordered: true },
      ),
      // The calls that may wait on a connection are `unordered` (`pipe/types.ts`): a host that
      // does not answer holds up nothing else on the same connection. Each of them waits for a
      // connection only (`test` writes what came of it, and re-reads its host before it does).
      op(
        this.#wire,
        "sshHosts",
        "test",
        async (args) => {
          const record = await this.test(args.string("hostId"));
          this.#wire.pushNow("sshHosts");
          return { host: this.view(record) };
        },
        { unordered: true },
      ),
      op(this.#wire, "sshHosts", "configHosts", this.configHosts.bind(this), {
        unordered: true,
      }),
      op(
        this.#wire,
        "sshHosts",
        "resolveConfigHost",
        (args) => this.resolveConfigHost(args.string("alias")),
        { unordered: true },
      ),
      op(this.#wire, "sshHosts", "importConfig", async (args) => {
        const { records, added, existed } = await this.importConfig(
          args.strings("aliases"),
        );
        moved();
        return { hosts: records.map((one) => this.view(one)), added, existed };
      }),
    ];
    return () => {
      for (const off of offs) {
        off();
      }
      // The host is stopping: nothing it holds is kept.
      this.dispose();
    };
  }

  /* ---------------------------------------------------------------- fields */

  /** The host at an endpoint, the forgotten one when `forgotten` is asked for. */
  #endpoint(fields: Fields, forgotten: boolean): SshHostRecord | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM ssh_host
       WHERE host = ? COLLATE NOCASE AND port = ? AND username = ? COLLATE NOCASE AND removed_at IS ${forgotten ? "NOT " : ""}NULL`,
      fields.host,
      fields.port,
      fields.username,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /**
   * What a call says of a host, read and checked: the host as it was typed (`host`,
   * `user@host`, `user@host:2222`, `ssh://...`), the port 1–65535 (a `user@` or a `:port` in
   * what was typed fills a field the call left empty), an identity file that is a path on this
   * machine and is there (looked for, never read), and the two advanced fields, each one line.
   */
  #described(
    input: {
      host: string;
      port?: number | undefined;
      username?: string | undefined;
      identityFile?: string | undefined;
      proxyCommand?: string | undefined;
      jumpHost?: string | undefined;
    },
    /**
     * Whether the identity file is looked for: it is for a host described by hand, and for a
     * field of one that changed. Not for a field a change sends as the record has it (a form
     * sends every field each time it is saved), and not for an import's (that host is dialed by
     * its alias, and the path is shown only).
     */
    lookForIdentity = true,
  ): Fields {
    const parsed = parseSshHostInput(input.host);
    if (parsed === null) {
      throw new Refusal("host_required", "an SSH host needs a host");
    }
    if (parsed.invalidPort === true) {
      throw new Refusal("port_invalid", "the port is a number from 1 to 65535");
    }
    const host = hostOf(parsed.host);
    const port = input.port ?? parsed.port ?? DEFAULT_PORT;
    if (!isValidPort(port)) {
      throw new Refusal("port_invalid", "the port is a number from 1 to 65535");
    }
    const username =
      (input.username ?? "").trim() || (parsed.username ?? "") || "";
    if (/\s/u.test(username) || hasControlCharacters(username)) {
      throw new Refusal(
        "host_invalid",
        "the user name has no space or control character in it",
      );
    }
    const typedFile = (input.identityFile ?? "").trim();
    let identityFile = "";
    if (typedFile !== "") {
      const at = typedFile.replace(/^~(?=$|\/)/u, homedir());
      if (!isAbsolute(at)) {
        throw new Refusal(
          "identity_invalid",
          "the identity file is an absolute path",
        );
      }
      let there: boolean;
      try {
        // Looked for, never read: whether there is a file is all the host knows of a key.
        statSync(at);
        there = true;
      } catch {
        there = false;
      }
      if (!there && lookForIdentity) {
        throw new Refusal("identity_missing", "there is no file at that path", {
          path: at,
        });
      }
      identityFile = at;
    }
    const proxyCommand = (input.proxyCommand ?? "").trim();
    const jumpHost = (input.jumpHost ?? "").trim();
    // Each goes to ssh as one argument: a control character in it is never meant, and a newline
    // would be another command in a proxy command.
    if (hasControlCharacters(proxyCommand)) {
      throw new Refusal(
        "host_invalid",
        "the proxy command has no control character in it",
      );
    }
    if (/\s/u.test(jumpHost) || hasControlCharacters(jumpHost)) {
      throw new Refusal(
        "host_invalid",
        "the jump host has no space or control character in it",
      );
    }
    return {
      host,
      port,
      username,
      identityFile,
      proxyCommand,
      jumpHost,
    };
  }

  /**
   * Both a proxy command and a jump host, where they would be given to ssh: it takes one way
   * in, and given both it refuses, or silently drops the proxy command (OpenSSH 9.9).
   */
  #oneWayIn(fields: Fields): void {
    if (fields.proxyCommand !== "" && fields.jumpHost !== "") {
      throw new Refusal(
        "host_invalid",
        "a host is reached through a jump host or through a proxy command, not both",
      );
    }
  }

  #nameMachine(record: SshHostRecord): void {
    this.#store.run(
      "UPDATE machine SET name = ? WHERE id = ?",
      nameOf(record),
      record.machineId,
    );
  }
}

/* ---------------------------------------------------------------- reading */

function recordOf(row: Row): SshHostRecord {
  const tested = row.last_test_at;
  const ok = Number(row.last_test_ok) === 1;
  return {
    id: String(row.id),
    machineId: String(row.machine_id),
    label: (row.label as string | null) ?? "",
    host: String(row.host),
    port: Number(row.port),
    username: (row.username as string | null) ?? "",
    identityFile: (row.identity_file as string | null) ?? "",
    proxyCommand: (row.proxy_command as string | null) ?? "",
    jumpHost: (row.jump_host as string | null) ?? "",
    configHost: (row.config_host as string | null) ?? null,
    source: row.source === "ssh-config" ? "ssh-config" : "manual",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastTest:
      tested === null || tested === undefined
        ? null
        : {
            at: Number(tested),
            ok,
            failure:
              ok || row.last_test_kind === null
                ? null
                : {
                    kind: String(row.last_test_kind) as SshFailure["kind"],
                    text: String(row.last_test_text ?? ""),
                    next: String(row.last_test_next ?? ""),
                  },
          },
  };
}

/** A host that came from the config unchanged is dialed by its alias alone. */
function byAliasOf(record: SshHostRecord): boolean {
  return (
    record.source === "ssh-config" &&
    record.configHost !== null &&
    record.configHost === record.host
  );
}

/** What a host is called: the name given, else `user@host`, else the host. */
function nameOf(record: SshHostRecord): string {
  return (
    record.label ||
    (record.username !== "" ? `${record.username}@${record.host}` : record.host)
  );
}

const sameRoute = (left: SshRoute, right: SshRoute): boolean =>
  left.host === right.host &&
  left.port === right.port &&
  left.username === right.username &&
  left.identityFile === right.identityFile &&
  left.proxyCommand === right.proxyCommand &&
  left.jumpHost === right.jumpHost;

const sameFields = (fields: Fields, record: SshHostRecord): boolean =>
  sameRoute(fields, {
    host: record.host,
    port: record.port,
    username: record.username,
    identityFile: record.identityFile,
    proxyCommand: record.proxyCommand,
    jumpHost: record.jumpHost,
  });

/**
 * Git global options that consume the following argv token when passed without `=`.
 */
const GIT_VALUE_GLOBAL_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);

/**
 * Identify the true git subcommand in `args` after skipping global flags and their values
 * (such as `-c protocol.ext.allow=never`, `-C /path`, `--git-dir /path`).
 */
export function gitSubcommandOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      return args[i + 1];
    }
    if (GIT_VALUE_GLOBAL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return arg;
  }
  return undefined;
}

/** The last few lines of what ssh said, for the log: never more than a screen's worth. */
function lastLines(text: string): string {
  return text
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(-3)
    .join(" | ")
    .slice(0, 300);
}

/**
 * The time of day a line of the Details is written at, as the clock of this computer shows it
 * (`18:32:03`): the zone the person is in, not UTC's, so that a line can be matched to what they
 * just saw.
 */
export function clockTime(at: number): string {
  const now = new Date(at);
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((one) => String(one).padStart(2, "0"))
    .join(":");
}
