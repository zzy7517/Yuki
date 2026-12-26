/*
 * The host: one process, one data directory, one port.
 *
 * What it has, in the order it is made:
 *
 * - **who may reach it** (`access.ts`): the origin check, and the token gate;
 * - **what it keeps** (`db.ts`, `migrations/`): one SQLite file, brought up to date;
 * - **the machine** (`machines.ts`): this one, the primary, and the SSH hosts (`ssh/hosts.ts`),
 *   which are machines too;
 * - **the wire** (`pipe/`): what a client can ask for and watch, and how it is sent;
 * - **the product** (`product.ts`): agents, projects, conversations, sessions, places and the
 *   task board on that wire, with the engine that runs replies on runtimes reached through oar.
 *
 * Then the port is opened. Before it is, nothing is reachable: a client never sees a host that is
 * half made.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Runtime } from "@botiverse/oar";
import type { UpgradeBusy, UpgradeRemoteView } from "@yuki/client-contracts";
import { createAccess } from "./access";
import { Agents } from "./agents";
import { applyMigrations, type DB, loadMigrations, openDatabase } from "./db";
import { createSite } from "./http";
import { LocalDaemon, type LocalDaemonOptions } from "./local-daemon";
import { Machines } from "./machines";
import { createWire } from "./pipe/wire-service";
import { type PipeServer, servePipe } from "./pipe/serve";
import { Projects } from "./projects";
import { ADHD_STYLE } from "./project-style";
import {
  RustAccelerationService,
  type LocalRustOptions,
} from "./rust-acceleration";
import { RuntimeProfiles } from "./runtime-profiles";
import { PairedDevices } from "./relay/devices";
import { RelayBridge } from "./relay/bridge";
import { Settings } from "./settings";
import { offered } from "@yuki/runtimes";
import {
  type AgentPlacementsHook,
  type ConversationToolsHook,
  type Product,
  type BrowserToolsHook,
  type UsageHook,
  registerProduct,
} from "./product";
import type { TaskBrowsersDeps } from "./tasks/browser";
import type { LeaderReportBatchConfig } from "./tasks/leader-report-batcher";
import { startMcp, type McpService } from "./mcp";
import { Sessions } from "./sessions";
import { type SkillsService, startSkills } from "./skills";
import {
  registerUpgrade,
  remoteStanding,
  supervisorFromEnv,
  upgradeDirsOf,
  type UpgradeDirs,
  type UpgradeTimings,
  Upgrader,
} from "./upgrade";
import { PriceCatalog } from "./usage/pricing";
import type { Timings } from "./ssh/connection";
import { remoteBundleRootOf } from "./ssh/deploy";
import { SshHosts, type RemoteHostOptions } from "./ssh/hosts";
import { messageOf, Store } from "./store";

export const VERSION = "0.1.0";

/** The port the host listens on when none is given. */
export const DEFAULT_PORT = 8788;

/**
 * The checkout the host runs from: the root of the working tree this file is in. It is what
 * `/version` names and an update moves forward; a test hands in another.
 */
export const checkoutRoot = (): string =>
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface HostOptions {
  /** Everything the host keeps is in this directory. */
  dataDir: string;
  /**
   * Where the task worktrees go, and with them the dependency clones they are made from. Defaults
   * to `<data dir>/worktrees`; the flag is for putting them on a disk with room, since the two are
   * only cheap together on one filesystem.
   */
  worktreesDir?: string | undefined;
  /** A built web client to serve at `/`; `undefined` serves nothing but `/up` and `/version`. */
  webDir?: string | undefined;
  /** The interface to listen on. Loopback by default: the pipe runs commands and reads files. */
  hostname?: string | undefined;
  /** `0` takes any free one. */
  port?: number | undefined;
  /** Giving a token file turns the token gate on (it is on anyway beyond loopback). */
  tokenFile?: string | undefined;
  /** Other origins that may open the socket (the dev page's). */
  allowOrigins?: readonly string[] | undefined;
  warn?: ((message: string) => void) | undefined;
  /** The git program clones run and directories are asked of; a test hands in a scripted one. */
  git?: string | undefined;
  /** Whether a directory is inside a git work tree (the task board asks); a test answers for the machine. */
  isRepository?: ((path: string) => Promise<boolean>) | undefined;
  /** The task board's archiver: `false` leaves its hourly look off, `now` is the time it reads. */
  timer?: boolean | undefined;
  now?: (() => number) | undefined;
  /** False leaves tasks where they are: the board alone, for a test of it. */
  taskRuns?: boolean | undefined;
  /** How long an agent may take to tidy a chat's title; a test hands in a short one. */
  namingTimeoutMs?: number | undefined;
  /** A test hands in its own runtimes (a scripted one); by default it is oar's registry plus Cursor CLI. */
  runtimes?:
    | { get(id: string): Runtime | undefined; list(): readonly Runtime[] }
    | undefined;
  /**
   * How SSH hosts are reached: the ssh program and the arguments before every other, and where
   * `~/.ssh/config` is read from. Left out, it is the system's `ssh` and the user's own `~/.ssh`;
   * a test hands in a script and a directory of its own.
   */
  ssh?:
    | {
        program?: string | undefined;
        args?: readonly string[] | undefined;
        configDir?: string | undefined;
        /** How long a command on a host has; a test gives less. */
        runMs?: number | undefined;
        /** How long all the `ssh -G` of one call may take together; a test gives less. */
        resolveMs?: number | undefined;
        /** The time the SSH hosts read; a test moves it (how long a failure is remembered). */
        now?: (() => number) | undefined;
        /** How long the connections wait, as a test shortens it (`ssh/connection.ts`'s `Timings`). */
        timings?: Partial<Timings> | undefined;
        /** How the remote program is put on machines and joined (`ssh/deploy.ts`); a test scripts it. */
        remote?: RemoteHostOptions | undefined;
      }
    | undefined;
  /**
   * The update of the checkout (`upgrade/`): whether this is `pnpm dev`, and what a test hands
   * in for the supervisor and the directories. Left out, the checkout is this file's own, and
   * the supervisor is the one the environment names (`supervisorFromEnv`).
   */
  upgrade?:
    | {
        /** The host runs under `pnpm dev`: an update can be checked, not started. */
        dev?: boolean | undefined;
        root?: string | undefined;
        git?: string | undefined;
        pnpm?: string | undefined;
        /** As if the supervisor had started it: a test's stand-in for it. */
        supervisor?: { url: string; token: string } | undefined;
        timings?: Partial<UpgradeTimings> | undefined;
        dirs?: UpgradeDirs | undefined;
        /** What the hand-off ends in instead of the process ending: a test's. */
        exit?: (() => Promise<void>) | undefined;
        /** More for the environment of the programs run. */
        env?: NodeJS.ProcessEnv | undefined;
        /** The web client was given by hand (`--web-dir`): the person's own, which an update leaves alone. */
        webDir?: string | undefined;
        /** What a restart would end, as a test says: by default the runs and replies under way on this machine. */
        busy?: (() => UpgradeBusy[]) | undefined;
      }
    | undefined;
  /** Optional local SessionBroker configuration. Enabled by default unless `runtimes` override is passed or `false`. */
  localDaemon?: boolean | LocalDaemonOptions | undefined;
  /** Optional local Rust acceleration overrides (e.g. custom downloader/env in tests). */
  rustAcceleration?: LocalRustOptions | undefined;
  /** Optional embedded browser overrides (limits, launch options, or test engine factory). */
  browsers?:
    | Pick<
        TaskBrowsersDeps,
        "limits" | "managedLaunch" | "platform" | "arch" | "createLocalEngine"
      >
    | undefined;
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
  /** Optional Yuki Relay endpoint (same-Wi-Fi LAN or public VPS) to connect outbound to. */
  relay?:
    | {
        url?: string | undefined;
        joinSecret?: string | undefined;
      }
    | undefined;
}

export interface Host {
  readonly port: number;
  /** Where a browser on this machine opens it. */
  readonly url: string;
  readonly dataDir: string;
  /** The token the gate wants, when there is a gate. */
  readonly token: string | undefined;
  readonly tokenFile: string | undefined;
  readonly store: Store;
  readonly product: Product;
  /** The SSH hosts (`ssh/hosts.ts`): their machines, and the remote program on them. */
  readonly ssh: SshHosts;
  /** Optional local SessionBroker hosting primary-machine sessions across host restarts. */
  readonly localDaemon: LocalDaemon | undefined;
  /** Optional per-host Rust build acceleration (huacnlee/cargo). */
  readonly rustAcceleration: RustAccelerationService;
  /** The update of the checkout (`upgrade/`): what it says, and the one under way. */
  readonly upgrade: Upgrader;
  /**
   * The library of skills (`skills/`). Undefined when it could not be started: the host is up
   * all the same, and the library's page says the host has none.
   */
  readonly skills: SkillsService | undefined;
  /** Outbound Yuki Relay bridge (same-Wi-Fi LAN or public VPS). */
  readonly relay: RelayBridge | undefined;
  /** How many clients are connected. */
  clients(): number;
  /**
   * Stop every reply and every run, let the runtimes go, close the port, and close the database.
   * An update under way is ended first, the checkout put back; asked of again, it is the same
   * stop (the one under way), never a second.
   */
  stop(): Promise<void>;
}

/** Where a host that was not told otherwise keeps everything. */
export const defaultDataDir = (): string => join(homedir(), ".yuki");

export async function startHost(options: HostOptions): Promise<Host> {
  const warn =
    options.warn ??
    ((message: string) =>
      console.error(`${new Date().toISOString()} ${message}`));
  const hostname = options.hostname ?? "127.0.0.1";
  // Read once, and out of the environment: the agents this host starts would else carry them.
  const supervisor = supervisorFromEnv();
  // The supervisor is told at once which process this is: a stop asks the host itself, as a pnpm
  // that is a script (Corepack's `bin/pnpm.mjs`) ends at a signal without a word to the host.
  if (supervisor !== undefined)
    void fetch(new URL("/hello", supervisor.url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${supervisor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pid: process.pid }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  // What it keeps. The directory is the user's alone: it holds the token too.
  const dataDir = resolve(options.dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Where the worktrees would go, read from the data directory when the host was not told a place
  // of its own. Not made here: a host whose projects are no repositories makes no worktree, and
  // the directory appearing anyway is a thing a test of that reads (`task-runs.test.ts`).
  const worktreesDir = resolve(
    options.worktreesDir ?? join(dataDir, "worktrees"),
  );
  const agentsHome = join(dataDir, "agents");
  mkdirSync(agentsHome, { recursive: true });
  const access = createAccess({
    hostname,
    dataDir,
    ...(options.tokenFile === undefined
      ? {}
      : { tokenFile: options.tokenFile }),
    ...(options.allowOrigins === undefined
      ? {}
      : { allowOrigins: options.allowOrigins }),
  });

  let db: DB;
  try {
    db = openDatabase(join(dataDir, "yuki.sqlite"));
  } catch (error) {
    throw new Error(
      `${join(dataDir, "yuki.sqlite")} cannot be opened: is another Yuki host using it? (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  applyMigrations(
    db,
    loadMigrations(fileURLToPath(new URL("./migrations/", import.meta.url))),
  );
  const store = new Store(db);

  // The machine, and what a client can reach it through.
  const machines = new Machines(store);
  const primary = machines.seed();
  // A client may follow a target this host does not have: it is answered that the target is
  // missing, which is how it learns what not to draw. Not a fault, so not a line in the log.
  const wire = createWire({ warn, warnOnMissingState: false });

  // The product.
  const runtimes = offered({
    ...(options.runtimes === undefined ? {} : { registry: options.runtimes }),
    warn,
  });
  const projects = new Projects(store, {
    // The git program directories are asked of; by default the machine's.
    ...(options.git === undefined ? {} : { git: options.git }),
  });
  // The SSH hosts, and with them the remote program on their machines (`ssh/hosts.ts`): the
  // product asks of them for places and projects, agents are made on their machines, and the
  // remote runtimes for sessions are thin clients over their connections. Made before anything
  // that asks of them.
  const ssh = new SshHosts(store, {
    wire,
    dataDir,
    warn,
    ...(options.ssh?.program === undefined
      ? {}
      : { program: options.ssh.program }),
    ...(options.ssh?.args === undefined ? {} : { args: options.ssh.args }),
    ...(options.ssh?.configDir === undefined
      ? {}
      : { configDir: options.ssh.configDir }),
    ...(options.ssh?.runMs === undefined ? {} : { runMs: options.ssh.runMs }),
    ...(options.ssh?.resolveMs === undefined
      ? {}
      : { resolveMs: options.ssh.resolveMs }),
    ...(options.ssh?.now === undefined ? {} : { now: options.ssh.now }),
    ...(options.ssh?.timings === undefined
      ? {}
      : { timings: options.ssh.timings }),
    ...(options.ssh?.remote === undefined
      ? {}
      : { remote: options.ssh.remote }),
  });
  const useLocalDaemon =
    options.localDaemon !== false &&
    process.env.YUKI_LOCAL_DAEMON !== "0" &&
    (options.localDaemon !== undefined || options.runtimes === undefined);
  const localDaemon = useLocalDaemon
    ? new LocalDaemon({
        dataDir,
        primaryId: primary.id,
        store,
        warn,
        now: options.now,
        options:
          typeof options.localDaemon === "object"
            ? options.localDaemon
            : undefined,
      })
    : undefined;
  const hadLocalBroker =
    localDaemon !== undefined ? await localDaemon.tryConnectExisting() : false;
  const runtimeProfiles = new RuntimeProfiles(store, {
    primary,
    dataDir,
    runtimes,
    ssh: {
      isMachine: (machineId) => ssh.byMachine(machineId) !== undefined,
      requireRuntimes: (machineId) => ssh.requireRuntimes(machineId),
    },
    hostHomeDir: homedir(),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const agents = new Agents(store, projects, {
    primary,
    home: agentsHome,
    installed: (runtime) =>
      runtimes.seats.has(runtime) ||
      (localDaemon?.allRuntimes().some((r) => r.get(runtime) !== undefined) ??
        false) ||
      localDaemon?.runtimes.get(runtime) !== undefined,
    hasBrokerRuntime: (runtime) =>
      (localDaemon?.allRuntimes().some((r) => r.get(runtime) !== undefined) ??
        false) ||
      localDaemon?.runtimes.get(runtime) !== undefined,
    profileOf: (profileId) => runtimeProfiles.get(profileId),
    // What a runtime declares it refuses at open, as a page is told whether an agent can be a
    // Leader: this computer's from the inventory, an SSH host's from what it has said.
    refused: (runtime, machineId) =>
      machineId === primary.id
        ? runtimes.registry.get(runtime)?.refusedSessionOptions
        : ssh.byMachine(machineId) === undefined
          ? undefined
          : ssh.runtimes(machineId).get(runtime)?.refusedSessionOptions,
    ssh: {
      // What is asked of an SSH machine before an agent is made on it (`agents.ts`).
      isMachine: (machineId) => ssh.byMachine(machineId) !== undefined,
      requireRuntimes: (machineId) => ssh.requireRuntimes(machineId),
    },
  });
  // The product registers its MCP provider after the sessions are constructed.
  const conversationTools: ConversationToolsHook = {
    serve: async () => undefined,
  };
  const browserTools: BrowserToolsHook = {
    serve: async () => undefined,
  };
  const usageHook: UsageHook = {
    onUsage: () => {},
  };
  // The same stand-in for the library of skills (`skills/index.ts`), which is made after the
  // product too: where a skill is placed for an agent follows its runtime and its machine, so
  // the product says here when those change, and the library answers from when it is there. No
  // skill is placed before it is, as none can be ticked for.
  const placements: AgentPlacementsHook = { changed: () => undefined };
  const pricing = new PriceCatalog({
    cachePath: join(dataDir, "pricing-cache.json"),
  });
  const rustAcceleration = new RustAccelerationService({
    dataDir,
    primary,
    settings: new Settings(store),
    ssh,
    wire,
    localOptions: options.rustAcceleration,
  });
  const projectIdForSession = (record: {
    projectId: string | null;
    conversationId: string | null;
    taskId: string | null;
  }): string | null => {
    if (record.projectId !== null) return record.projectId;
    if (record.conversationId !== null) {
      const row = store.get<{ project_id: string | null }>(
        "SELECT project_id FROM conversation WHERE id = ?",
        record.conversationId,
      );
      if (row?.project_id) return row.project_id;
    }
    if (record.taskId !== null) {
      const row = store.get<{ project_id: string | null }>(
        "SELECT project_id FROM task WHERE id = ?",
        record.taskId,
      );
      if (row?.project_id) return row.project_id;
    }
    return null;
  };
  const sessions = new Sessions(store, {
    wire,
    runtimes,
    agentOf: (agentId) => agents.get(agentId),
    // This machine: an agent pinned to any other has its sessions there, over SSH.
    primary,
    remote: (machineId) => ssh.runtimes(machineId),
    localDaemon,
    runtimeProfiles,
    warn,
    pricing,
    onUsage: (record) => usageHook.onUsage(record),
    conversationTools: (agentId, conversationId, scope) =>
      conversationTools.serve(agentId, conversationId, scope),
    browserTools: (agentId, conversationId, scope) =>
      browserTools.serve(agentId, conversationId, scope),
    projectSettings: async (record) => {
      const pid = projectIdForSession(record);
      const project = pid === null ? null : (projects.get(pid) ?? null);
      const agentMachine = agents.get(record.agentId)?.machineId ?? primary.id;
      return {
        rust: await rustAcceleration.resolveForProject(project, agentMachine),
        style:
          project?.kind === "project" && project.adhdMode === true
            ? ADHD_STYLE
            : "",
      };
    },
  });
  // Start the MCP catalog router BEFORE `ssh.resume()` / `registerProduct()` / `rejoinMachine()`
  // so rejoined local-broker and SSH sessions immediately receive their HTTP MCP catalog bridges
  // instead of dropping them on restart. A failure here is the host not coming up.
  let mcp: McpService;
  try {
    mcp = await startMcp({
      store,
      wire,
      warn,
      agents,
      primary: primary.id,
      home: homedir(),
      env: process.env,
    });
  } catch (error) {
    localDaemon?.detach();
    db.close();
    throw error;
  }
  sessions.useMcp(mcp);
  // A session ended from an SSH host's page has its turn stopped first, as a Stop does, so that
  // the session's going does not end it as failed (the board is told of the same for a run).
  ssh.onStopSession((nativeId) => sessions.stopOnMachine(nativeId));
  // The ssh a host that went without a stop left is taken away first (its masters are in sessions
  // of their own, and outlive it), before anything is connected over a socket of theirs.
  await ssh.clearMasters();
  // The connections the host that stopped was asked to keep up are brought up again now, before
  // the board looks at what it left going: a run that went on on a machine is taken up as the
  // machine is linked (`tasks/runner.ts`).
  // A parent reply can already be complete. Such a session has no pending
  // run to drive recovery, but still has children that need their bridge.
  const checked = new WeakSet<object>();
  ssh.onChange((machineId) => {
    const program = ssh.program(machineId);
    if (!program || checked.has(program)) return;
    checked.add(program);
    void sessions
      .rejoinBackground(machineId)
      .catch((error) =>
        warn(`[sessions] checking background work: ${messageOf(error)}`),
      );
  });
  ssh.resume();
  const product = registerProduct({
    store,
    wire,
    agents,
    projects,
    sessions,
    runtimes,
    primary,
    primaryView: machines.view(primary),
    warn,
    home: homedir(),
    os: process.platform,
    ...(options.git === undefined ? {} : { git: options.git }),
    ...(options.isRepository === undefined
      ? {}
      : { isRepository: options.isRepository }),
    ...(options.timer === undefined ? {} : { timer: options.timer }),
    ...(options.now === undefined ? {} : { now: options.now }),
    dataDir,
    worktreesDir,
    ...(options.taskRuns === undefined ? {} : { taskRuns: options.taskRuns }),
    ...(options.namingTimeoutMs === undefined
      ? {}
      : { namingTimeoutMs: options.namingTimeoutMs }),
    conversationTools,
    browserTools,
    ...(options.browsers === undefined ? {} : { browsers: options.browsers }),
    ...(options.leaderReportBatch === undefined
      ? {}
      : { leaderReportBatch: options.leaderReportBatch }),
    placements,
    usageHook,
    pricing,
    ssh,
    localDaemon,
    rustAcceleration,
    runtimeProfiles,
  });
  // Replies a process that went away left in flight are ended, as interrupted. (Runs of tasks
  // and daemon-hosted chats are spared so they can be rejoined once their daemon is linked.)
  product.recover();
  ssh.onChange((machineId) => {
    product.engine.rejoinMachine(machineId);
  });
  for (const record of ssh.list()) {
    product.engine.rejoinMachine(record.machineId);
  }
  let offLocalDaemon: (() => void) | undefined;
  if (localDaemon !== undefined) {
    offLocalDaemon = localDaemon.onChange(() => {
      product.engine.rejoinMachine(primary.id);
    });
    product.engine.rejoinMachine(primary.id);
    if (hadLocalBroker) {
      void sessions
        .rejoinBackground(primary.id)
        .catch((error) =>
          warn(
            `[sessions] checking local broker background work: ${messageOf(error)}`,
          ),
        );
    }
  }
  // The update of the checkout (`upgrade/`), before the port: `/version` says what commit is
  // running, read now, since the disk moves under this process during an update.
  const upgrade: Upgrader = new Upgrader({
    root: options.upgrade?.root ?? checkoutRoot(),
    dataDir,
    ...(options.upgrade?.dev === undefined ? {} : { dev: options.upgrade.dev }),
    ...(options.upgrade?.git === undefined ? {} : { git: options.upgrade.git }),
    ...(options.upgrade?.pnpm === undefined
      ? {}
      : { pnpm: options.upgrade.pnpm }),
    ...(options.upgrade?.supervisor === undefined && supervisor === undefined
      ? {}
      : { supervisor: options.upgrade?.supervisor ?? supervisor }),
    ...(options.upgrade?.timings === undefined
      ? {}
      : { timings: options.upgrade.timings }),
    ...(options.upgrade?.dirs === undefined
      ? options.upgrade?.root === undefined
        ? {
            dirs: {
              ...upgradeDirsOf(checkoutRoot()),
              remote: join(
                remoteBundleRootOf(
                  resolve(dirname(fileURLToPath(import.meta.url)), ".."),
                ),
                "apps",
                "remote",
                "dist",
              ),
            },
          }
        : {}
      : { dirs: options.upgrade.dirs }),
    ...(options.upgrade?.env === undefined ? {} : { env: options.upgrade.env }),
    ...(options.upgrade?.webDir === undefined
      ? {}
      : { webDir: options.upgrade.webDir }),
    warn,
    busy: options.upgrade?.busy ?? (() => product.interruptible()),
    // The remote program on each SSH host against the build this checkout has: as its connection
    // says of it (a daemon of an older build kept for the sessions it has says so).
    remotes: async (): Promise<UpgradeRemoteView[]> => {
      const build = upgrade.remoteBuild();
      return ssh.list().map((record) => {
        const view = ssh.view(record);
        const connection = view.connection;
        return {
          machineId: view.machineId,
          name: view.name,
          state: remoteStanding(
            connection?.program,
            connection?.remote?.version,
            build,
          ),
        };
      });
    },
    // The hand-off's end: the host's own stop, then the process'. A test hands in its own.
    exit:
      options.upgrade?.exit ??
      (async () => {
        await stop();
        process.exit(0);
      }),
  });
  const commit = await upgrade.commit();
  registerUpgrade(wire, upgrade, commit);
  // Uploads a draft never sent, and chunks a stop left behind: a look at startup, and the sweep's
  // own cut decides what is old enough (`DRAFT_ATTACHMENT_TTL`).
  void product.attachments
    .sweep()
    .catch((error: unknown) =>
      warn(`[attachments] could not sweep the drafts: ${messageOf(error)}`),
    );
  void product.artifacts
    .sweep()
    .catch((error: unknown) =>
      warn(
        `[artifacts] could not sweep expired artifacts: ${messageOf(error)}`,
      ),
    );

  // The library of skills, before the port. Nothing is placed here: that is one look at the
  // whole library once the port is up (`reconcileAll`), and what it finds it says on the view.
  // Nor can the library itself keep the host from coming up: without it the host serves, and
  // the page that lists skills says this host has none.
  let skills: SkillsService | undefined;
  try {
    skills = await startSkills({
      store,
      wire,
      dataDir,
      warn,
      agents,
      projects,
      primary: primary.id,
      home: homedir(),
      env: process.env,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.git === undefined ? {} : { git: options.git }),
    });
  } catch (error) {
    warn(
      `[skills] the library of skills could not be started: ${messageOf(error)}`,
    );
  }
  placements.changed = (agentId) => skills?.agentChanged(agentId);
  placements.projectDeleted = (project) => skills?.projectDeleted(project);

  // The port.
  const site = createSite({
    ...(options.webDir === undefined ? {} : { dir: options.webDir }),
    version: VERSION,
    ...(commit === null ? {} : { commit }),
    // Whether an update is under way, or how the last one ended (`upgrade/status.ts`).
    upgradeStatus: () => upgrade.status(),
    // The files messages carry are served by the module that keeps them (`attachments.ts`).
    attachments: { read: (id) => product.attachments.read(id) },
    artifacts: {
      readFile: (id, version) => product.artifacts.readFile(id, version),
    },
    allowedOrigin: access.allowedOrigin,
  });
  let pipe: PipeServer;
  try {
    pipe = await servePipe(
      { wire, mounted: () => [], warn },
      {
        port: options.port ?? DEFAULT_PORT,
        hostname,
        authorize: access.authorize,
        allowOrigin: access.allowedOrigin,
        fetch: site,
      },
    );
  } catch (error) {
    offLocalDaemon?.();
    ssh.halt();
    localDaemon?.detach();
    await mcp.stop().catch(() => undefined);
    skills?.stop();
    db.close();
    throw error;
  }
  // Attach optional outbound Relay bridge last so local/SSH/pipe readiness never depends on it.
  let relay: RelayBridge | undefined;
  try {
    relay = await RelayBridge.create({
      dataDir,
      hostPort: pipe.port,
      hostHostname: hostname,
      pipe,
      wire,
      devices: new PairedDevices(store, options.now),
      settings: new Settings(store),
      ...(options.relay?.url === undefined
        ? {}
        : { initialRelayUrl: options.relay.url }),
      ...(options.relay?.joinSecret === undefined
        ? {}
        : { initialJoinSecret: options.relay.joinSecret }),
      warn,
    });
  } catch (error) {
    warn(`[relay] relay bridge could not start: ${messageOf(error)}`);
  }

  // The supervisor that started this host is told it is up, and what it runs: what an update's
  // verification waits for. Not waited for, and not fatal when it cannot be told.
  if (supervisor !== undefined)
    void fetch(new URL("/ready", supervisor.url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${supervisor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commit, port: pipe.port }),
      signal: AbortSignal.timeout(5_000),
    }).catch((error: unknown) =>
      warn(
        `[upgrade] the supervisor could not be told the host is up: ${messageOf(error)}`,
      ),
    );
  // Now that the port is up, the disk is brought to agree with the library of skills: a link
  // the user took away is made again, a folder they put in its place is said. It is not waited
  // for, and it cannot fail the start: what could not be placed is on the view.
  void skills
    ?.reconcileAll()
    .catch((error: unknown) => warn(`[skills] ${messageOf(error)}`));
  // A browser on this machine reaches a wildcard bind through loopback.
  const shown =
    hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  const url = `http://${shown.includes(":") ? `[${shown}]` : shown}:${pipe.port}`;

  // The stop, once. Asked of again while under way (a signal twice, or the update's hand-off and
  // a signal) it is the stop under way, never a second.
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      // The ssh first, and now: its masters are in sessions of their own (`ssh/run.ts`) and
      // nothing after this asks a machine anything (a run on one goes on there, `tasks/runner.ts`),
      // so however this process ends before the rest is done, they are down (`ssh/hosts.ts` takes
      // them at `exit` too). Then an update under way is ended where its step is and the checkout
      // put back, which may take a while; then the runs and the replies, so each keeps what it
      // said and none is left going when the port closes; then the port, so nobody is left
      // waiting on it.
      product.memory.stop();
      product.channels.stop();
      product.schedules.stop();
      offLocalDaemon?.();
      ssh.halt();
      await relay
        ?.stop()
        .catch((error: unknown) => warn(`[relay] ${String(error)}`));
      await upgrade.halt();
      // Withdraw any not-yet-started held chat inputs BEFORE `sessions.closing()` drops `Live.#holds`
      // and while the local broker socket is still connected, so runtimes actually receive `withdraw`
      // and do not auto-start queued turns during shutdown.
      await product.engine
        .withdrawQueuedHolds()
        .catch((error: unknown) => warn(`[host] ${String(error)}`));
      product.sessions.closing();
      // Synchronously mark all daemon-hosted Live sessions as detached before closing the local
      // broker socket (preventing in-flight RPCs from settling as `failed`), and close host HTTP
      // MCP tool servers only AFTER the socket closes so in-flight MCP calls enter the broker's
      // `mcpHoldMs` reconnect window instead of receiving ECONNREFUSED.
      const closeDetachedTools = product.sessions.detachRemote({
        deferToolClose: true,
      });
      localDaemon?.detach();
      closeDetachedTools();
      await product.tasks
        .detach()
        .catch((error: unknown) => warn(`[host] ${String(error)}`));
      await product.engine
        .shutdown()
        .catch((error: unknown) => warn(`[host] ${String(error)}`));
      product.places.cancelAll();
      await mcp
        .stop()
        .catch((error: unknown) => warn(`[mcp] ${String(error)}`));
      // Its calls and its target go before the wire does; a look at the library that is under
      // way is not waited for, as it only writes what the library wants on the disk.
      skills?.stop();
      await product.tasks.browsers
        .dispose()
        .catch((error: unknown) => warn(`[browser] ${String(error)}`));
      await pipe.stop();
      product.dispose();
      wire.dispose();
      db.close();
    })());

  return {
    port: pipe.port,
    url,
    dataDir,
    token: access.token,
    tokenFile: access.tokenFile,
    store,
    product,
    ssh,
    localDaemon,
    rustAcceleration,
    skills,
    relay,
    upgrade,
    clients: () => pipe.clients,
    stop,
  };
}
