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
import type {
  MachinePlaceOp,
  MachinePlaceReply,
  MachineView,
  NestedScan,
  PlaceEntry,
  PlaceFailure,
  PlaceListing,
  PlaceRef,
  PlaceResolved,
  SshConfigHostResolved,
  SshConfigHostView,
  SshCredentialPrompt,
  SshFailure,
  SshHostView,
  SshRemoteSession,
} from "@yuki/client-contracts";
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
  WorkspaceStatusReply,
  WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
import type { ProjectFilesOp } from "@yuki/reposcan/project-files";
import {
  ErrorCode,
  REMOTE_ROOT_NAME,
  type ParamsOf,
  type ReplyOf,
  type WorktreeMethod,
} from "@yuki/remote/protocol";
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
import type { Wire } from "../pipe/wire-service";
import { SqliteMcpIdempotency } from "../mcp/idempotency";
import type { Row, Store } from "../store";
import { newId } from "../store";
import { op, publish, Refusal } from "../wire";
import { Askpass, type Channel, type Word } from "./askpass";
import { bundleOf, Deployer, type Machine, type RemoteBundle } from "./deploy";
import type { NodeOptions } from "./node-runtime";
import { RemoteProgram, RemoteRefusal, type RemoteOptions } from "./remote";
import {
  configWorld,
  loadSshConfig,
  normalizeSshConfigAlias,
  parseSshGOutput,
  type SshConfigHost,
} from "./config";
import { type Link, Links, MASTER, TIMINGS, type Timings } from "./connection";
import { SshRefused, UNREADABLE } from "./failure";
import { KnownHosts } from "./knownhosts";
import {
  CONFIG_MS,
  configArgs,
  CONNECTION_FAILED,
  controlSocket,
  EXIT_MS,
  exitArgs,
  failureOfRun,
  type HostKeys,
  remoteCommand,
  RESOLVE_MS,
  type SshOptions,
  type SshRoute,
  type SshRun,
  type SshRunError,
  RUN_MS,
  runSsh,
  shellQuote,
  sshArgs,
} from "./run";
import { RemoteRuntimes } from "./runtimes";
import { DEFAULT_PORT, hostOf, isValidPort, parseSshHostInput } from "./target";

/** A host as it is kept. Nothing here is a secret: the identity file is a path. */
export interface SshHostRecord {
  id: string;
  machineId: string;
  /** What the list calls it; empty is `user@host`, else the host. */
  label: string;
  /** What ssh is given: a host name, or an alias of the user's ssh config. */
  host: string;
  port: number;
  username: string;
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
  configHost: string | null;
  source: "manual" | "ssh-config";
  createdAt: number;
  updatedAt: number;
  lastTest: SshHostView["lastTest"];
}

/** What a host said of itself, once connected. */
interface RemoteFacts {
  home: string;
  /** `uname -s`, lower-cased: `linux`, `darwin`, ... */
  os: string;
  git: boolean;
}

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
  for (const one of LIVING) one.halt();
});

/** The most a name may be long. */
const MAX_LABEL = 200;
/** The most a directory may list, as `@yuki/places` lists of this machine. */
const MAX_LISTED = 1000;
/** The most folders, and the most files, a listing reads of a host, and the most entries it looks at for them: past any, the host says there is more. */
const MAX_READ = 2001;
const MAX_LOOKED = 20_000;
/** How long a host that could not be reached is not asked again by a call that only passes by it. */
const FAILED_MS = 5_000;
/** What is waited for `worktree.create` beyond the install it may do: the copy of what it installed, on a disk without copy-on-write. */
const WORKTREE_CREATE_MARGIN_MS = 5 * 60 * 1000;
/** The most a path a host reports of itself may be long: a longer one is not a path. */
const MAX_REPORTED = 4096;
/** What a host may call its system (`uname -s`, lower-cased); anything else was not said. */
const OS_OK = /^[a-z0-9_.-]{1,32}$/;
/** The most `ssh -G` asked at once when hosts are imported, or the picker tells which aliases are added (orca's `RESOLVE_CONCURRENCY`). */
const RESOLVE_CONCURRENCY = 4;
/** What a name of the user's may not hold: not a space, and not a control character either (each goes to ssh as one argument). */
const CONTROL = /[\s\u0000-\u001f\u007f]/;
/** What the script prints first: an answer comes after it, a banner before it. */
const FENCE = "@@yuki@@";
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
  /** Told whenever how a host stands moved: a run that waited for a machine looks again. */
  readonly #moved = new Set<(machineId: string) => void>();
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
      world: () => this.#world(),
    });
    const remote = options.remote ?? {};
    this.#deployer = new Deployer({
      bundle:
        remote.bundle ??
        bundleOf(
          join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".."),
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
        if (record !== undefined)
          this.runtimes(record.machineId).joinedBy(program);
        // What the client says for the Details is kept with the host's own lines: among them, that
        // a record too large for the connection was left out on the machine.
        if (record !== undefined)
          program.on("host.note", (params) =>
            this.#note(record, String(params.line)),
          );
        for (const method of [
          "session.record",
          "session.closed",
          "session.gap",
          "mcp.write",
          "mcp.close",
          "mcp.hostLost",
          "host.note",
          "schedules.runUpdated",
        ])
          program.on(method, (params) => {
            for (const watcher of this.#watchers.get(hostId) ?? [])
              watcher(method, params);
          });
      },
    });
    this.#links = new Links({
      store,
      program: () => this.#program(),
      options,
      socketDir: () => this.#socketDirectory(),
      known: this.#known,
      open: async (record) => await this.#open(record),
      now: this.#now,
      timings: this.#timings,
      probe: async (record, run) => {
        // What the connection learned of the host over itself is kept as any asking's is, so
        // that the first browse does not ask again.
        const asked = this.#askFacts(record, run);
        this.#facts.set(record.id, asked);
        asked.catch(() => {
          if (this.#facts.get(record.id) === asked)
            this.#facts.delete(record.id);
        });
        const facts = await asked;
        const machine = this.#machines.get(record.id);
        if (machine === undefined) throw new SshRefused(UNREADABLE, false);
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
        // A handler must not take the link down: what it had to say is for the log.
        for (const handler of [...this.#moved])
          try {
            handler(record.machineId);
          } catch (error) {
            this.#warn(
              `[ssh] told of a host moving, a reader failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
      },
      note: (record, line) => this.#note(record, line),
      warn: options.warn,
    });
  }

  /* ---------------------------------------------------------------- records */

  /** The hosts that are not forgotten, the oldest first. */
  list(): SshHostRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM ssh_host WHERE removed_at IS NULL ORDER BY created_at`,
      )
      .map(recordOf);
  }

  get(id: string): SshHostRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM ssh_host WHERE id = ? AND removed_at IS NULL`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  require(id: string): SshHostRecord {
    const record = this.get(id);
    // No id in the sentence: it is shown as it is, and a row of letters says nothing to a person.
    if (record === undefined)
      throw new Refusal(
        "unknown_host",
        "no SSH host of that id is registered",
        {
          hostId: id,
        },
      );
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
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM ssh_host WHERE machine_id = ? AND removed_at IS NULL`,
      machineId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** The host a machine is; `unknown_machine` when it is not one of these. */
  requireMachine(machineId: string): SshHostRecord {
    const record = this.byMachine(machineId);
    if (record === undefined)
      throw new Refusal(
        "unknown_machine",
        `no SSH host is the machine ${machineId}`,
        {
          machineId,
        },
      );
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
      if (program !== null) runtimes.joinedBy(program);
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
    const record = this.byMachine(machineId);
    if (record === undefined) return "down";
    if (this.#joined(record) !== null) return "online";
    const status = this.#links.get(record).status;
    return status === "connecting" ||
      status === "reconnecting" ||
      status === "deploying"
      ? "trying"
      : "down";
  }

  /** Told before a session is ended from the page, by the machine's id of it; what it returns stops that. */
  onStopSession(handler: (sessionId: string) => void): () => void {
    this.#stoppers.add(handler);
    return () => {
      this.#stoppers.delete(handler);
    };
  }

  /** Told whenever how a host stands moved (it came up, went, or is being made); what it returns stops that. */
  onChange(handler: (machineId: string) => void): () => void {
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
      if (record === undefined) continue;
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
    const machine = this.#store.get<Row>(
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
    };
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
      if (made.ok) return made.value as PlaceRef;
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
    return await make(agents, agentId);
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
    if (program !== null) return program;
    throw this.#noProgram(record);
  }

  /** The refusal for a machine whose program there is none to ask, as `requireProgram` gives it. */
  #noProgram(record: SshHostRecord): Refusal {
    const link = this.#links.get(record);
    if (link.status !== "connected")
      return new Refusal(
        "not_connected",
        "that SSH host is not connected, so nothing can be asked of it",
        { machineId: record.machineId },
      );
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
    op: MachinePlaceOp,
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
            if (params.callId === callId) emit(params.event);
          });
    const cancel = (): void => program.notify("places.cancel", { callId });
    hooks.signal?.addEventListener("abort", cancel);
    try {
      // A clone may take its minutes.
      return await program.request("places.serve", { callId, op }, 10 * 60_000);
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
   * (`#walked`); an op that needs the program is refused as `requireProgram` refuses it. What a
   * machine answers is the machine's own, as the contracts have it (`places.ts` adds what is the
   * host's).
   */
  async place(machineId: string, op: MachinePlaceOp): Promise<unknown> {
    const record = this.requireMachine(machineId);
    const program = this.#joined(record);
    return program !== null
      ? await this.#place(program, op)
      : await this.#walked(record, op);
  }

  /**
   * A machine that cannot run the program, asked with `sh -c` alone as its folders were walked
   * before there was one: what it can do, a path, and a folder's listing. Anything else needs
   * the program, and is refused as that is (`#noProgram`).
   */
  async #walked(record: SshHostRecord, op: MachinePlaceOp): Promise<unknown> {
    switch (op.op) {
      case "capabilities": {
        const facts = await this.facts(record);
        return {
          flavor: "posix",
          home: facts.home,
          git: facts.git,
          gh: "missing",
          mkdir: false,
        };
      }
      case "resolve":
        return await this.#resolvedThere(record, op.path);
      case "list":
        return await this.#listedThere(record, op.path, op.files === true);
      default:
        throw this.#noProgram(record);
    }
  }

  /** A machine's answer of its own (`ok: false` being its failure), turned into the refusal this machine's would throw. */
  #place(
    program: RemoteProgram,
    op: MachinePlaceOp | ProjectFilesOp | WorkspaceOp,
  ): Promise<unknown> {
    return program
      .request("places.serve", { callId: newId(), op })
      .then((reply) => {
        if (reply.ok) return reply.value;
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
    const isFetch = args.find((arg) => !arg.startsWith("-")) === "fetch";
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
  async workspace(machineId: string, op: WorkspaceOp): Promise<WorkspaceReply> {
    return (await this.#place(
      this.requireProgram(machineId),
      op,
    )) as WorkspaceReply;
  }

  /** Aggregated workspace status + branch comparison in 1 RPC when the daemon supports it. */
  async workspaceStatus(
    machineId: string,
    req: WorkspaceStatusRequest,
  ): Promise<WorkspaceStatusReply | undefined> {
    const program = this.requireProgram(machineId);
    if (!program.hello.capabilities.includes("workspace.status"))
      return undefined;
    try {
      return await program.request(
        "workspace.status",
        req,
        req.refreshRemote ? 75_000 : undefined,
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
    if (!program.hello.capabilities.includes("workspace.diff"))
      return undefined;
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
    if (!program.hello.capabilities.includes("workspace.diffBatch"))
      return undefined;
    try {
      return await program.request("workspace.diffBatch", req);
    } catch (error) {
      throw this.#unreached(error);
    }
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
      if (error instanceof RemoteRefusal && error.remoteCode !== -1)
        throw new Refusal(
          "other",
          "the folders on that SSH host could not be looked through",
          { detail: error.message.slice(0, 200) },
        );
      throw this.#unreached(error);
    }
  }

  /**
   * A task's worktree on the machine, by the rules the host applies here (`@yuki/reposcan`'s
   * `worktree.ts` and `cleanup.ts`): `worktree.create`, `worktree.remove` or `worktree.list`, and
   * what the cleanup asks of it — `worktree.inspect` (what one holds), `worktree.leftovers` (those
   * under the root that no task claims) and `worktree.removeDead` (one of those whose repository is
   * gone, as plain files). A refusal comes as the program's sentence, with what it said of it
   * (`said`) apart, as `detail`.
   */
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
          : method === "worktree.checkpoint" || method === "worktree.remove"
            ? WORKTREE_CREATE_MARGIN_MS
            : undefined,
      );
    } catch (error) {
      if (
        error instanceof RemoteRefusal &&
        error.remoteCode === ErrorCode.runtime_error
      ) {
        // What the program said apart from its sentence (git's words of a worktree, `apps/remote`).
        const data = error.data as { said?: unknown } | undefined;
        throw new Refusal("other", error.message, {
          detail:
            typeof data?.said === "string"
              ? data.said.slice(0, 2_000)
              : JSON.stringify(error.data ?? {}).slice(0, 300),
        });
      }
      throw this.#unreached(error);
    }
  }

  /** A line for the Details of the SSH host a machine is, as the host's own dealings write there (`tasks/runner.ts`: what git said of a worktree). A machine no host is is nothing to write of. */
  noteMachine(machineId: string, line: string): void {
    const record = this.byMachine(machineId);
    if (record !== undefined) this.#note(record, line);
  }

  /**
   * The failure of a call to a machine whose program could not be reached: the connection went
   * under the call, or it did not answer. Anything else is thrown as it was.
   */
  #unreached(error: unknown): unknown {
    if (!(error instanceof RemoteRefusal) || error.remoteCode !== -1)
      return error;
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
    if (program === null) return;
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
    const machine = this.#store.get<Row>(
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
      const own =
        one.hostId === null
          ? undefined
          : this.#store.get<{
              id: string;
              agent_id: string;
              task_id: string | null;
              conversation_id: string | null;
            }>(
              // An instance of an agent's context in a project is no one chat's (`SessionRecord.projectId`):
              // the page is taken to one it works in, the main chat before a topic.
              `SELECT s.id, s.agent_id,
                 COALESCE(c.task_id, s.task_id) AS task_id,
                 COALESCE(s.conversation_id, (
                   SELECT p.conversation_id FROM participant p
                     JOIN conversation own ON own.id = p.conversation_id
                    WHERE p.session_id = s.id AND own.scope != 'task' AND own.deleted_at IS NULL
                    ORDER BY own.main DESC, own.archived, own.created_at LIMIT 1
                 )) AS conversation_id
                 FROM session s LEFT JOIN conversation c ON c.id = s.conversation_id
                WHERE s.id = ?`,
              one.hostId,
            );
      return {
        sessionId: one.sessionId,
        hostId: own?.id ?? null,
        ...(own === undefined
          ? {}
          : {
              agentId: own.agent_id,
              taskId: own.task_id,
              // The SSH page links to either the task or an ordinary chat.
              conversationId: own.task_id === null ? own.conversation_id : null,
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
    if (had === undefined)
      throw new Refusal(
        "unknown_session",
        "no session of that id is on the machine",
        { sessionId },
      );
    // One that is over there already is nothing to end.
    if (!had.live) return;
    // Whoever works in the session is told first: a run stops its turn by its own word, and ends
    // as interrupted.
    for (const tell of [...this.#stoppers]) tell(sessionId);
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
    if (input.configHost === undefined) this.#oneWayIn(fields);
    const source = input.configHost === undefined ? "manual" : "ssh-config";
    const configHost =
      input.configHost ??
      (this.#aliasIsKnown(fields.host, config) ? fields.host : null);
    const now = this.#now();
    const existing = this.#endpoint(fields, false);
    if (existing !== undefined) return { record: existing, existed: true };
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
    if (moved || current.source !== "ssh-config") this.#oneWayIn(fields);
    const other = this.#endpoint(fields, false);
    if (other !== undefined && other.id !== id)
      throw new Refusal(
        "host_exists",
        "another SSH host reaches that computer, port and user already",
        { hostId: other.id },
      );
    const configHost = moved
      ? this.#aliasIsKnown(fields.host, this.#config())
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
      this.#store.value<number>(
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
    this.#links.forget(id);
    this.#kept.delete(id);
    this.#watchers.delete(id);
    this.#runtimes.get(record.machineId)?.dispose();
    this.#runtimes.delete(record.machineId);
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
      if (!(error instanceof SshRefused)) throw error;
      failure = error.failure;
    }
    // The connection was made to the host as it was when the call came (which may be a while
    // ago, and another client may have changed it since): if it was forgotten, there is no host
    // to say it of; if how it is reached changed, what came of that is not said of this one.
    const now = this.get(id);
    if (now === undefined)
      throw new Refusal(
        "unknown_host",
        "that SSH host was forgotten while it was being tested",
        { hostId: id },
      );
    if (!sameRoute(this.routeOf(now), this.routeOf(record))) return now;
    // Another client's test may have been answered meanwhile: what is kept is the result of the
    // test begun last, not of the one that answered last.
    if (now.lastTest !== null && now.lastTest.at > at) return now;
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

  #configPath(): string {
    return join(this.#options.configDir ?? join(homedir(), ".ssh"), "config");
  }

  #world() {
    // The home the tokens of a config expand to: the one `~/.ssh` is under.
    const dir = this.#options.configDir ?? join(homedir(), ".ssh");
    return configWorld(join(dir, ".."));
  }

  #config(): SshConfigHost[] {
    return loadSshConfig(this.#configPath(), this.#world());
  }

  /**
   * The aliases of the config that stand for a host the user has forgotten: it was brought from the
   * config (or named as one of its aliases), and removed since. The config still names it, so the
   * picker still lists it (marked `previouslyRemoved`) for the user to re-fill and add again, while
   * a sync or bulk import does not bring back what was removed on purpose.
   */
  #forgottenAliases(): Set<string> {
    return new Set(
      this.#store
        .all<{ config_host: string }>(
          "SELECT config_host FROM ssh_host WHERE removed_at IS NOT NULL AND config_host IS NOT NULL",
        )
        .map((one) => normalizeSshConfigAlias(one.config_host)),
    );
  }

  /**
   * The config's concrete aliases, with what their own blocks say of them, and which are added
   * already: an alias is added when a host is its alias, or when a host there is already is its
   * route, as an import would find it (`routeKey`): two names for one way in are one host, and
   * the picker says so rather than offering to import what would come to nothing. A route that
   * could not be read is compared by alias alone. An alias of a host forgotten since is still
   * listed with `previouslyRemoved: true` (`#forgottenAliases`) so the user can pick and re-add
   * it from the form while sync skips it. Nothing is connected to: `ssh -G` only reads the config,
   * and is asked only while there is a host to compare a route with.
   */
  async configHosts(): Promise<{
    hosts: SshConfigHostView[];
    configPath: string | null;
  }> {
    const path = this.#configPath();
    const seen = new Set<string>();
    const forgotten = this.#forgottenAliases();
    const entries: SshConfigHost[] = [];
    for (const entry of this.#config()) {
      const key = normalizeSshConfigAlias(entry.host);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
    const existing = this.list();
    const routes =
      existing.length === 0
        ? undefined
        : await this.#routeKeys(entries, existing);
    const byAlias = new Set(
      existing.map((one) => normalizeSshConfigAlias(one.host)),
    );
    const byRoute = new Set(
      (routes?.existing ?? []).filter((key) => key !== ""),
    );
    /** Whether a host there is already is the alias's way in, as `ssh -G` said of both; never when it could not. */
    const sameWay = (at: number): boolean => {
      const key = routes?.wanted[at] ?? "";
      return key !== "" && byRoute.has(key);
    };
    const hosts = entries.map((entry, at) => {
      const key = normalizeSshConfigAlias(entry.host);
      const alreadyAdded = byAlias.has(key) || sameWay(at);
      return {
        alias: entry.host,
        hostname: entry.hostname || entry.host,
        port: entry.port ?? DEFAULT_PORT,
        username: entry.user ?? "",
        ...(entry.identityFile === undefined
          ? {}
          : { identityFile: entry.identityFile }),
        ...(entry.proxyCommand === undefined
          ? {}
          : { proxyCommand: entry.proxyCommand }),
        ...(entry.proxyJump === undefined ? {} : { jumpHost: entry.proxyJump }),
        alreadyAdded,
        ...(!alreadyAdded && forgotten.has(key)
          ? { previouslyRemoved: true }
          : {}),
      };
    });
    return { hosts, configPath: existsSync(path) ? path : null };
  }

  /** An alias as `ssh -G` resolves it: everything effective, Includes and `Match` included. */
  async resolveConfigHost(raw: string): Promise<SshConfigHostResolved> {
    const entry = this.#configEntry(raw);
    const run = await runSsh(
      this.#program(),
      configArgs(entry.host, this.#options),
      CONFIG_MS,
    ).catch((error: unknown) => {
      throw error instanceof SshRefused
        ? error
        : new SshRefused(failureOfRun(error as SshRunError));
    });
    const resolved =
      run.code === 0 ? parseSshGOutput(run.stdout, this.#world()) : undefined;
    if (resolved === undefined || resolved.hostname === "")
      throw new Refusal(
        "config_unresolved",
        "ssh could not read its configuration for that alias",
      );
    return {
      alias: entry.host,
      hostname: resolved.hostname,
      port: isValidPort(resolved.port) ? resolved.port : DEFAULT_PORT,
      username: resolved.user,
      identityFiles: resolved.identityFiles,
      proxyCommand: resolved.proxyCommand,
      jumpHost: resolved.proxyJump,
    };
  }

  /**
   * Add the hosts of these aliases as the config describes them; nothing is connected to. An
   * alias a host is already, by that alias as the host is named (as the picker reads it), is
   * that host (`existed`), whatever its route, and is not asked of ssh: a host typed by hand as
   * the alias and the alias imported would be two records dialing one alias. So is one whose
   * route is the route of a host there is already, or of an alias added earlier in this call:
   * two names for one way in are one host (orca's `sshRouteKey`, `routeKey` below). A route
   * that could not be read, or was not read in time, is never the same as another, and its
   * alias is added as the alias says, as every one was. An alias the config does not name
   * refuses the whole call (`unknown_alias`) before anything is added or asked of ssh: one
   * import is all of it or none. An alias of a host the user forgot is passed over, as nothing to
   * add (`#forgottenAliases`): a sync brings back no host that was removed on purpose.
   */
  async importConfig(aliases: readonly string[]): Promise<{
    records: SshHostRecord[];
    added: number;
    existed: number;
  }> {
    // Read once for the whole call, and given to each add: every alias was re-reading it.
    const config = this.#config();
    const known = new Map<string, SshConfigHost>();
    for (const entry of config) {
      const key = normalizeSshConfigAlias(entry.host);
      if (!known.has(key)) known.set(key, entry);
    }
    const entries = aliases.map((alias) => {
      const entry = known.get(normalizeSshConfigAlias(alias));
      if (entry === undefined)
        throw new Refusal(
          "unknown_alias",
          `~/.ssh/config has no host ${alias}`,
          {
            alias,
          },
        );
      return entry;
    });
    // An alias of a host the user forgot is passed over, asked of nothing and added by nothing.
    const forgotten = this.#forgottenAliases();
    const kept = entries.filter(
      (entry) => !forgotten.has(normalizeSshConfigAlias(entry.host)),
    );
    const existing = this.list();
    /** What became of an alias: a host there is already by it, the first there is. */
    const done = new Map<string, SshHostRecord>();
    for (const one of existing) {
      const key = normalizeSshConfigAlias(one.host);
      if (!done.has(key)) done.set(key, one);
    }
    // Only the aliases no host is already are asked of ssh.
    const asked = kept.flatMap((entry, at) =>
      done.has(normalizeSshConfigAlias(entry.host)) ? [] : [at],
    );
    const routes = await this.#routeKeys(
      asked.map((at) => kept[at]!),
      existing,
    );
    /** The host a route is already, by its key; the first there is. */
    const byRoute = new Map<string, SshHostRecord>();
    routes.existing.forEach((key, at) => {
      if (key !== "") byRoute.set(key, existing[at]!);
    });
    /** The route of each alias asked of ssh, by its place among the entries; empty where none was read. */
    const keyOf = new Map(asked.map((at, i) => [at, routes.wanted[i] ?? ""]));
    const records: SshHostRecord[] = [];
    let added = 0;
    let existed = 0;
    for (const [at, entry] of kept.entries()) {
      const key = keyOf.get(at) ?? "";
      const same =
        done.get(normalizeSshConfigAlias(entry.host)) ??
        (key === "" ? undefined : byRoute.get(key));
      const result =
        same === undefined
          ? this.add(
              {
                host: entry.host,
                port: entry.port ?? DEFAULT_PORT,
                username: entry.user ?? "",
                identityFile: entry.identityFile ?? "",
                proxyCommand: entry.proxyCommand ?? "",
                jumpHost: entry.proxyJump ?? "",
                configHost: entry.host,
              },
              config,
            )
          : { record: same, existed: true };
      records.push(result.record);
      if (result.existed) existed += 1;
      else added += 1;
      done.set(normalizeSshConfigAlias(entry.host), result.record);
      if (key !== "") byRoute.set(key, result.record);
    }
    return { records, added, existed };
  }

  /**
   * The routes of the aliases to add and of the hosts there are, for telling one way in from
   * another (`routeKey`): an alias as `ssh -G` resolves it; a host that came from the config by
   * the same, read for its alias; one described by hand by what its record says, which is what
   * ssh is given for it. Empty where the route is not known. Nothing is asked of ssh when there
   * is one alone, and at most `RESOLVE_CONCURRENCY` `ssh -G` run at once. All the asking
   * together has `resolveMs` (an import is an ordered call, and a config's `Match exec` may
   * hold `ssh -G` up): what is not answered by then is not known.
   */
  async #routeKeys(
    wanted: readonly SshConfigHost[],
    existing: readonly SshHostRecord[],
  ): Promise<{ wanted: string[]; existing: string[] }> {
    const keys = {
      wanted: wanted.map(() => ""),
      existing: existing.map((one) => {
        if (one.source === "ssh-config" && one.configHost !== null) return "";
        return routeKey({
          alias: one.host,
          host: one.host,
          port: one.port,
          username: one.username,
          proxy: proxyOf(one.proxyCommand, one.jumpHost),
        });
      }),
    };
    /** What is asked of `ssh -G`: an alias to add, or the alias a host of the config's is. */
    const asks: { side: "wanted" | "existing"; at: number; alias: string }[] = [
      ...wanted.map((entry, at) => ({
        side: "wanted" as const,
        at,
        alias: entry.host,
      })),
      ...existing.flatMap((one, at) =>
        one.source === "ssh-config" && one.configHost !== null
          ? [{ side: "existing" as const, at, alias: one.configHost }]
          : [],
      ),
    ];
    // Nothing is asked of ssh when a route is of no use here: no alias left to place, or one
    // thing alone to compare.
    if (wanted.length === 0 || wanted.length + existing.length < 2) return keys;
    /** What `ssh -G` says of an alias in this call: an alias is asked once, whoever it is for (a host of the config's is usually among the aliases). */
    const heard = new Map<string, Promise<string>>();
    const keyOf = (alias: string): Promise<string> => {
      const key = normalizeSshConfigAlias(alias);
      let asking = heard.get(key);
      if (asking === undefined) {
        asking = this.#resolvedKey(alias);
        heard.set(key, asking);
      }
      return asking;
    };
    let next = 0;
    // The asking together has its time; a `ssh -G` that is not answered by then is left unknown
    // (and stopped by its own time, `CONFIG_MS`), and none is started after it.
    let over = false;
    let stop: (() => void) | undefined;
    const budget = new Promise<null>((done) => {
      const timer = setTimeout(() => {
        over = true;
        done(null);
      }, this.#options.resolveMs ?? RESOLVE_MS);
      timer.unref?.();
      stop = () => clearTimeout(timer);
    });
    const worker = async (): Promise<void> => {
      while (next < asks.length) {
        const ask = asks[next++]!;
        keys[ask.side][ask.at] = over
          ? ""
          : ((await Promise.race([keyOf(ask.alias), budget])) ?? "");
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(RESOLVE_CONCURRENCY, asks.length) },
        worker,
      ),
    );
    stop?.();
    return keys;
  }

  /** The route of an alias as `ssh -G` resolves it; empty when ssh could not say. */
  async #resolvedKey(alias: string): Promise<string> {
    const run = await runSsh(
      this.#program(),
      configArgs(alias, this.#options),
      CONFIG_MS,
    ).catch(() => undefined);
    if (run === undefined || run.code !== 0) return "";
    const resolved = parseSshGOutput(run.stdout, this.#world());
    if (resolved.hostname === "") return "";
    return routeKey({
      alias,
      host: resolved.hostname,
      port: isValidPort(resolved.port) ? resolved.port : DEFAULT_PORT,
      username: resolved.user,
      proxy: proxyOf(resolved.proxyCommand, resolved.proxyJump),
    });
  }

  /** The config's entry for an alias, spelled as the config spells it; `unknown_alias` when there is none. */
  #configEntry(alias: string): SshConfigHost {
    const key = normalizeSshConfigAlias(alias);
    const entry = this.#config().find(
      (one) => normalizeSshConfigAlias(one.host) === key,
    );
    if (entry === undefined)
      throw new Refusal("unknown_alias", `~/.ssh/config has no host ${alias}`, {
        alias,
      });
    return entry;
  }

  #aliasIsKnown(host: string, config: readonly SshConfigHost[]): boolean {
    const key = normalizeSshConfigAlias(host);
    return (
      key !== "" &&
      config.some((one) => normalizeSshConfigAlias(one.host) === key)
    );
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
      if (kept !== undefined) return kept;
      const failed = this.#failed.get(record.id);
      if (
        failed !== undefined &&
        sameRoute(failed.route, this.routeOf(record)) &&
        this.#now() - failed.at < FAILED_MS
      )
        return Promise.reject(failed.failure);
    }
    const asked: Promise<RemoteFacts> = this.#askFacts(record)
      .then((facts) => {
        // Any connection to the host as it is now clears a failure remembered of it, this
        // asking's or another's: a browse's slow connection may answer after a test's quick one
        // failed, and the host has answered since.
        if (this.#stillThis(record)) this.#failed.delete(record.id);
        return facts;
      })
      .catch((error: unknown) => {
        // Only what is kept is this asking's: the record may have been changed meanwhile, and
        // another asking for it be under way.
        if (this.#facts.get(record.id) === asked) this.#facts.delete(record.id);
        // A failure is remembered of the host as it is now, as `#askFacts` writes of it: asked
        // of a host that was changed or forgotten meanwhile, it is not said of it.
        if (error instanceof SshRefused && this.#stillThis(record))
          this.#failed.set(record.id, {
            route: this.routeOf(record),
            at: this.#now(),
            failure: error,
          });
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
    const script = [
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      `printf 'home=%s\\n' "\${HOME:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)}"`,
      `printf 'os=%s\\n' "$(uname -s 2>/dev/null)"`,
      "if command -v git >/dev/null 2>&1; then printf 'git=yes\\n'; else printf 'git=no\\n'; fi",
      // What the machine has, for putting the remote program on it (`ssh/deploy.ts`): one asking.
      ...Deployer.PROBE,
    ].join("\n");
    const answered = await run(script);
    const lines = afterFence(answered.code === 0 ? answered.stdout : "");
    const home = reportedPath(
      lines.find((line) => line.startsWith("home="))?.slice(5),
    );
    if (home === null) throw new SshRefused(UNREADABLE, false);
    const facts: RemoteFacts = {
      home,
      os: reportedOs(lines.find((line) => line.startsWith("os="))?.slice(3)),
      git: lines.includes("git=yes"),
    };
    this.#machines.set(record.id, Deployer.machine(lines));
    // Asked of the host as it was when the call came. If the record was forgotten or changed
    // meanwhile, what came of it is not said of the machine.
    const now = this.get(record.id);
    if (now !== undefined && sameRoute(this.routeOf(now), this.routeOf(record)))
      this.#store.run(
        "UPDATE machine SET home = ?, os = ?, last_seen_at = ? WHERE id = ?",
        facts.home,
        facts.os === "" ? null : facts.os,
        this.#now(),
        record.machineId,
      );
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
    }) as Promise<PlaceResolved>;
  }

  /**
   * `resolve` of a machine walked with `sh -c` alone: the path by the host's POSIX rules, and
   * whether a directory, something else or nothing is there.
   */
  async #resolvedThere(
    record: SshHostRecord,
    raw: string,
  ): Promise<PlaceResolved> {
    const rules = await this.rules(record);
    const resolved = rules.resolve(raw);
    if (!resolved.ok)
      throw new Refusal(
        resolved.failure.code,
        "that is not a path on the host",
      );
    const run = await this.run(
      record,
      [
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        `p=${shellQuote(resolved.path)}`,
        'if [ -d "$p" ]; then printf "d\\n"; elif [ -e "$p" ] || [ -L "$p" ]; then printf "f\\n"; else printf "n\\n"; fi',
      ].join("\n"),
    );
    const there = afterFence(run.stdout)[0];
    return {
      path: resolved.path,
      display: rules.display(resolved.path),
      exists: there === "d" || there === "f",
      directory: there === "d",
    };
  }

  /** One level of a directory on the host, its home when none is named: `place` of a `list` op, answered as `#listedThere` says. */
  listing(
    machineId: string,
    raw?: string,
    files = false,
  ): Promise<PlaceListing> {
    return this.place(machineId, {
      op: "list",
      ...(raw === undefined ? {} : { path: raw }),
      files,
    }) as Promise<PlaceListing>;
  }

  /**
   * One level of a directory on the host, its home when none is named: the folders, each said
   * to hold a `.git` or not, as this machine's are (`@yuki/places`); with `files`, what is beside
   * them that is not a folder too, after them, under the same cap. A name with a newline in it
   * is not listed as itself. Past the cap the ones not hidden come first, as they do here
   * (`Places.list`): what is left out is what the list does not show by default.
   *
   * This is `listing` of a machine walked with `sh -c` alone; where the program runs, it is the
   * machine's own answer (`Places.list` there).
   */
  async #listedThere(
    record: SshHostRecord,
    raw: string | undefined,
    files: boolean,
  ): Promise<PlaceListing> {
    const rules = await this.rules(record);
    const resolved = rules.resolve(raw ?? "~");
    if (!resolved.ok)
      throw new Refusal(
        resolved.failure.code,
        "that is not a path on the host",
      );
    const path = resolved.path;
    // The statuses are 3 nothing there, 4 not a directory, 5 not to be entered. `command ls`
    // is the system's own, not an alias (orca's writing). The loop runs in a subshell (the last
    // part of a pipeline), so what it has to say is printed: `more` when it stopped before the
    // end. The folders are counted apart from the files, so that one kind never keeps the other
    // from being read. What is not a folder counts as a file only when asked for and when it is
    // there: a piece of a name with a newline in it is nothing.
    const run = await this.command(
      record,
      [
        `d=${shellQuote(path)}`,
        `w=${files ? 1 : 0}`,
        'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
        'if [ ! -d "$d" ]; then exit 4; fi',
        'cd "$d" 2>/dev/null || exit 5',
        "[ -r . ] || exit 5",
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        "command ls -1A 2>/dev/null | {",
        "  n=0; m=0; e=0; o=0",
        "  while IFS= read -r f; do",
        `    e=$((e+1)); if [ "$e" -gt ${MAX_LOOKED} ]; then o=1; break; fi`,
        '    if [ -d "$f" ]; then',
        `      n=$((n+1)); if [ "$n" -gt ${MAX_READ} ]; then o=1; continue; fi`,
        '      if [ -e "$f/.git" ]; then printf "dg %s\\n" "$f"; else printf "d %s\\n" "$f"; fi',
        '    elif [ "$w" = 1 ] && { [ -e "$f" ] || [ -L "$f" ]; }; then',
        `      m=$((m+1)); if [ "$m" -gt ${MAX_READ} ]; then o=1; continue; fi`,
        '      printf "f %s\\n" "$f"',
        "    fi",
        "  done",
        "  if [ \"$o\" = 1 ]; then printf 'more\\n'; fi",
        "}",
      ].join("\n"),
    );
    const lines = afterFence(run.stdout);
    // The host stopped before the end: there is more than it said.
    const more = lines.at(-1) === "more";
    const found: { name: string; git: boolean; file: boolean }[] = [];
    for (const line of more ? lines.slice(0, -1) : lines) {
      // `d name` for a folder, `dg name` for one that holds a `.git`, `f name` for a file.
      const git = line.startsWith("dg ");
      const file = !git && line.startsWith("f ");
      if (!git && !file && !line.startsWith("d ")) continue;
      found.push({ name: line.slice(git ? 3 : 2), git, file });
    }
    // The folders before the files; within each, the ones not hidden first, so the cap cuts
    // what the list hides by default.
    found.sort(
      (left, right) =>
        Number(left.file) - Number(right.file) ||
        Number(left.name.startsWith(".")) -
          Number(right.name.startsWith(".")) ||
        byName(left, right),
    );
    const entries: PlaceEntry[] = found.slice(0, MAX_LISTED).map((one) => {
      const at = rules.join(path, one.name);
      return {
        path: at,
        display: rules.display(at),
        name: one.name,
        // A file is never a project, and holds no repository.
        ...(one.file ? { kind: "file" as const } : {}),
        hidden: one.name.startsWith("."),
        git: one.git,
        projectId: null,
      };
    });
    // As they are shown here: by name within each kind, the folders first.
    entries.sort(
      (left, right) =>
        Number(left.kind === "file") - Number(right.kind === "file") ||
        byName(left, right),
    );
    const parent = rules.parent(path);
    return {
      path,
      display: rules.display(path),
      parent:
        parent === null
          ? null
          : { path: parent, display: rules.display(parent) },
      crumbs: rules.crumbs(path),
      entries,
      truncated: more || found.length > MAX_LISTED,
      drives: [],
    };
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
      if (!resolved.ok)
        throw new Refusal(
          resolved.failure.code,
          "that is not a path on the host",
        );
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
    const rules = await this.rules(record);
    const resolved = rules.resolve(raw);
    if (!resolved.ok)
      throw new Refusal(
        resolved.failure.code,
        "that is not a path on the host",
      );
    const run = await this.command(
      record,
      [
        `d=${shellQuote(resolved.path)}`,
        'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
        'if [ ! -d "$d" ]; then exit 4; fi',
        'cd "$d" 2>/dev/null || exit 5',
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_PREFIX",
        "export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0",
        'root="$d"; repo=no',
        "if command -v git >/dev/null 2>&1; then",
        '  if r=$(git rev-parse --show-toplevel 2>/dev/null); then root="$r"; repo=yes; fi',
        "fi",
        'if [ "$repo" = no ]; then',
        '  p="$d"',
        "  while :; do",
        '    if [ -e "$p/.git" ]; then root="$p"; repo=yes; break; fi',
        '    [ "$p" = "/" ] && break',
        '    p=$(dirname -- "$p")',
        "  done",
        "fi",
        `printf 'root=%s\\nrepo=%s\\n' "$root" "$repo"`,
      ].join("\n"),
    );
    const lines = afterFence(run.stdout);
    return {
      // What the host's git said the root is, when that is a path: else the directory asked for.
      root:
        reportedPath(
          lines.find((line) => line.startsWith("root="))?.slice(5),
        ) ?? resolved.path,
      repository: lines.includes("repo=yes"),
    };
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
    return await link.run({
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
      if (answered.code === CONNECTION_FAILED)
        throw this.#refused(
          record,
          failureOfRun(answered, this.#known.own),
          answered.stderr,
        );
      return answered;
    } catch (error) {
      if (error instanceof SshRefused) throw error;
      if ((error as SshRunError).kind === undefined) throw error;
      throw this.#refused(
        record,
        failureOfRun(error as SshRunError, this.#known.own),
        "",
      );
    }
  }

  /** The same, with the statuses the scripts end in (3 nothing there, 4 not a directory, 5 not to be entered) said as the places say them. */
  async command(record: SshHostRecord, script: string): Promise<SshRun> {
    const run = await this.run(record, script);
    if (run.code === 3)
      throw new Refusal(
        "not_found",
        "there is nothing at that path on the host",
      );
    if (run.code === 4)
      throw new Refusal(
        "not_directory",
        "that path on the host is not a directory",
      );
    if (run.code === 5)
      throw new Refusal(
        "denied",
        "the host would not let that directory be read",
      );
    return run;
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
      )
        return undefined;
      // The host's own `known_hosts` is there before ssh writes a key to it: the user's alone to
      // read, as a file of the host's is (ssh would make it as anyone's).
      const known = this.#known.own;
      if (!existsSync(known)) closeSync(openSync(known, "wx", 0o600));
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
    if (!link.supported)
      throw new Refusal(
        "unsupported",
        "a connection cannot be kept to that SSH host from here: there is no directory of the user's own to keep it in",
      );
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
    if (channel === undefined) return undefined;
    channel.onAsk = (word) => {
      this.#note(record, `ssh asked for a ${word.kind} (${word.detail})`);
      this.#queue.push({ record, channel, word, prompt: null });
      this.#show();
    };
    // The ssh that asked is gone: a word of its waiting is nothing now.
    channel.onClose = () => this.#forgotten(channel);
    return channel;
  }

  /** The word to ask of the user now, one at a time: the next ssh is waiting for. */
  #show(): void {
    if (this.#shown !== null) return;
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
    if (this.#shown === null || this.#shown.prompt.id !== promptId)
      throw new Refusal(
        "unknown_prompt",
        "that word is not being waited for: it was answered, or its time ran out",
      );
    // An empty word is no word: declined.
    this.#settle(
      value === null || value === undefined || value === "" ? null : value,
    );
  }

  #settle(value: string | null): void {
    const shown = this.#shown;
    if (shown === null) return;
    this.#shown = null;
    clearTimeout(shown.timer);
    this.#note(shown.record, value === null ? "declined" : "answered");
    shown.word.answer(value);
    this.#wire.pushNow("sshHosts");
    this.#show();
  }

  #forgotten(channel: Channel): void {
    for (let at = this.#queue.length - 1; at >= 0; at -= 1)
      if (this.#queue[at]!.channel === channel) this.#queue.splice(at, 1);
    if (this.#shown === null || this.#shown.channel !== channel) return;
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
    while (kept.length > 1 && (kept.length > MAX_KEPT || size > MAX_KEPT_CHARS))
      size -= kept.shift()!.length;
    this.#kept.set(record.id, kept);
  }

  /**
   * The host is going, by a stop or by its end (`exit`): every connection is taken down now,
   * its master with it, and nothing more runs for one. Nothing is saved: the store may be closed.
   */
  halt(): void {
    this.#links.halt();
    this.#endAsked();
  }

  /** Every connection is taken down, and what was asked of the user is ended: the host is stopping. */
  dispose(): void {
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
        if (/^ask-.*\.sock$/.test(name)) this.#remove(path);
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
      op(this.#wire, "sshHosts", "configHosts", () => this.configHosts(), {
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
      for (const off of offs) off();
      // The host is stopping: nothing it holds is kept.
      this.dispose();
    };
  }

  /* ---------------------------------------------------------------- fields */

  /** The host at an endpoint, the forgotten one when `forgotten` is asked for. */
  #endpoint(fields: Fields, forgotten: boolean): SshHostRecord | undefined {
    const row = this.#store.get<Row>(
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
    if (parsed === null)
      throw new Refusal("host_required", "an SSH host needs a host");
    if (parsed.invalidPort === true)
      throw new Refusal("port_invalid", "the port is a number from 1 to 65535");
    const host = hostOf(parsed.host);
    const port = input.port ?? parsed.port ?? DEFAULT_PORT;
    if (!isValidPort(port))
      throw new Refusal("port_invalid", "the port is a number from 1 to 65535");
    const username = (input.username ?? "").trim() || parsed.username || "";
    if (CONTROL.test(username))
      throw new Refusal(
        "host_invalid",
        "the user name has no space or control character in it",
      );
    const typedFile = (input.identityFile ?? "").trim();
    let identityFile = "";
    if (typedFile !== "") {
      const at = typedFile.replace(/^~(?=$|\/)/, homedir());
      if (!isAbsolute(at))
        throw new Refusal(
          "identity_invalid",
          "the identity file is an absolute path",
        );
      let there: boolean;
      try {
        // Looked for, never read: whether there is a file is all the host knows of a key.
        statSync(at);
        there = true;
      } catch {
        there = false;
      }
      if (!there && lookForIdentity)
        throw new Refusal("identity_missing", "there is no file at that path", {
          path: at,
        });
      identityFile = at;
    }
    const proxyCommand = (input.proxyCommand ?? "").trim();
    const jumpHost = (input.jumpHost ?? "").trim();
    // Each goes to ssh as one argument: a control character in it is never meant, and a newline
    // would be another command in a proxy command.
    if (/[\u0000-\u001f\u007f]/.test(proxyCommand))
      throw new Refusal(
        "host_invalid",
        "the proxy command has no control character in it",
      );
    if (CONTROL.test(jumpHost))
      throw new Refusal(
        "host_invalid",
        "the jump host has no space or control character in it",
      );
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
    if (fields.proxyCommand !== "" && fields.jumpHost !== "")
      throw new Refusal(
        "host_invalid",
        "a host is reached through a jump host or through a proxy command, not both",
      );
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

/** How a host is reached besides by its address: through a proxy command, or through a jump host. */
type SshProxy =
  | { kind: "proxy-command"; command: string }
  | { kind: "jump-host"; jumpHost: string };

/** The way in through something else, as a record or `ssh -G` says it: undefined is none, null is both at once, which is no one way in (ssh takes one). */
function proxyOf(
  proxyCommand: string,
  jumpHost: string,
): SshProxy | null | undefined {
  if (proxyCommand !== "" && jumpHost !== "") return null;
  if (proxyCommand !== "")
    return { kind: "proxy-command", command: proxyCommand };
  return jumpHost === "" ? undefined : { kind: "jump-host", jumpHost };
}

/** A way in to a host, as `routeKey` reads it: where it connects, as whose, and through what. */
interface SshWay {
  /** The name it is called by on the way (`%n`): an alias, or the host as typed. */
  alias: string;
  host: string;
  port: number;
  username: string;
  proxy?: SshProxy | null | undefined;
}

/**
 * Where a host really connects, for telling one way in from another (orca's `sshRouteKey`,
 * for system `ssh` alone): the host name whatever its case, the port, the user as spelled
 * (SSH users are case-sensitive), and the proxy with OpenSSH's `%h %p %r %n %%` expanded.
 * Empty when the route cannot be known, so that it never matches another: no host name, two
 * ways in at once, or a token in the proxy that only ssh can expand.
 */
function routeKey(route: SshWay): string {
  const host = route.host.trim().toLowerCase();
  if (host === "") return "";
  let proxy = "";
  if (route.proxy !== undefined && route.proxy !== null) {
    const raw =
      route.proxy.kind === "proxy-command"
        ? route.proxy.command
        : route.proxy.jumpHost;
    const tokens: Record<string, string> = {
      h: route.host.trim(),
      p: String(route.port),
      r: route.username,
      n: route.alias,
      "%": "%",
    };
    let unknown = false;
    // One pass, as OpenSSH expands: what a token became is not read again.
    const expanded = raw.replace(/%(.)/g, (token: string) => {
      const name = token.slice(1);
      if (Object.hasOwn(tokens, name)) return tokens[name]!;
      unknown = true;
      return "";
    });
    if (unknown) return "";
    proxy = `${route.proxy.kind}:${expanded.trim()}`;
  }
  return [host, route.port, route.username.trim(), proxy].join("\u0000");
}

/**
 * A path a host reported of itself (its home, the root of a work tree), when it is one: a POSIX
 * path, short enough to be one, with no control character in it. Else null: what a host prints
 * is anyone's, and a path is where a command is run.
 */
function reportedPath(raw: string | undefined): string | null {
  return raw !== undefined &&
    raw.length <= MAX_REPORTED &&
    !/[\u0000-\u001f\u007f]/.test(raw) &&
    posix.isAbsolute(raw)
    ? raw
    : null;
}

/** What a machine's own failure of a place op is called here, as a page shows it (`PlaceProblem`, in this host's words). */
const PLACE_SAID: Record<PlaceFailure["code"], string> = {
  offline: "The SSH host is not connected right now.",
  timeout: "The SSH host did not answer in time.",
  unsupported: "That cannot be done on that SSH host.",
  not_found: "There is nothing at that path on the SSH host.",
  denied: "The SSH host did not allow that.",
  not_directory: "That path on the SSH host is not a folder.",
  exists: "There is something at that path on the SSH host already.",
  invalid: "That is not a path, or a folder's name, on the SSH host.",
  not_absolute: "That path is relative to nothing on the SSH host.",
  auth: "The SSH host could not sign in to the repository.",
  network: "The SSH host could not reach the repository.",
  repo_not_found: "The repository was not found from the SSH host.",
  cancelled: "It was stopped.",
  no_git: "Git is not installed on the SSH host.",
  gh_signed_out: "The gh on the SSH host is not signed in.",
  other: "The SSH host could not do that.",
};

/** A machine's failure as this machine's own would be thrown: the code, and what the machine said in the detail. */
function placeRefusal(failure: PlaceFailure): Refusal {
  return new Refusal(
    failure.code,
    PLACE_SAID[failure.code] ?? PLACE_SAID.other!,
    failure.detail === undefined
      ? undefined
      : { detail: failure.detail.slice(0, 300) },
  );
}

/** The system a host said it has (`uname -s`), lower-cased; "" when it is not a name. */
function reportedOs(raw: string | undefined): string {
  const os = (raw ?? "").toLowerCase();
  return OS_OK.test(os) ? os : "";
}

/** The lines after the fence: what the script said, a login banner left out. */
function afterFence(stdout: string): string[] {
  const lines = stdout.split("\n");
  const at = lines.indexOf(FENCE);
  return at === -1 ? [] : lines.slice(at + 1).filter((line) => line !== "");
}

/** Whatever the case, the order a person reads; the raw name settles a tie (as `@yuki/places`). */
function byName(left: { name: string }, right: { name: string }): number {
  const a = left.name.toLowerCase();
  const b = right.name.toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** The last few lines of what ssh said, for the log: never more than a screen's worth. */
function lastLines(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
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
