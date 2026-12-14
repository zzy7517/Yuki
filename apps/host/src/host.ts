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
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Runtime } from "@botiverse/oar";
import { createAccess } from "./access";
import { Agents } from "./agents";
import { applyMigrations, type DB, loadMigrations, openDatabase } from "./db";
import { createSite } from "./http";
import { Machines } from "./machines";
import { createWire } from "./pipe/wire-service";
import { type PipeServer, servePipe } from "./pipe/serve";
import { Projects } from "./projects";
import { offered } from "@yuki/runtimes";
import {
  type AgentPlacementsHook,
  type ConversationToolsHook,
  type Product,
  type TaskToolsHook,
  type UsageHook,
  registerProduct,
} from "./product";
import { startMcp, type McpService } from "./mcp";
import { Sessions } from "./sessions";
import { type SkillsService, startSkills } from "./skills";
import { PriceCatalog } from "./usage/pricing";
import type { Timings } from "./ssh/connection";
import { SshHosts, type RemoteHostOptions } from "./ssh/hosts";
import { messageOf, Store } from "./store";

export const VERSION = "0.1.0";

/** The port the host listens on when none is given (eta's clients look for `8787`). */
export const DEFAULT_PORT = 8788;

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
  /**
   * The library of skills (`skills/`). Undefined when it could not be started: the host is up
   * all the same, and the library's page says the host has none.
   */
  readonly skills: SkillsService | undefined;
  /** How many clients are connected. */
  clients(): number;
  /** Stop every reply and every run, let the runtimes go, close the port, and close the database. */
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
  // What the pipe has to say. It is eta's, and says so: here it is this host's own. And a client
  // may follow a target this host does not have (a client lifted from eta follows Captain's, the
  // tasks' and the providers' before it knows): it is answered that the target is missing, which
  // is how it learns what not to draw. Not a fault, so not a line in the log.
  const pipeWarn = (message: string): void => {
    if (message.includes("subscribe to a target with no state")) return;
    warn(message.replace("[eta-server]", "[pipe]"));
  };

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
  const wire = createWire({ warn: pipeWarn });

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
  const agents = new Agents(store, projects, {
    primary,
    home: agentsHome,
    installed: (runtime) => runtimes.seats.has(runtime),
    ssh: {
      // What is asked of an SSH machine before an agent is made on it (`agents.ts`).
      isMachine: (machineId) => ssh.byMachine(machineId) !== undefined,
      requireRuntimes: (machineId) => ssh.requireRuntimes(machineId),
    },
  });
  // A bootstrap stand-in, and nothing more. The sessions are made before the task board, and the
  // board is made with the product, which is made with the sessions: so the sessions are given
  // this hook to call (`taskTools`), and `registerProduct` puts the board's answer in it before
  // the product answers anything. Until then it says no session has tools, which nothing asks:
  // no task runs before the board is registered.
  const taskTools: TaskToolsHook = { serve: async () => undefined };
  // The same stand-in for a chat's session (`conversationTools`), which the board answers from the
  // same `registerProduct`: no chat is opened before the product is registered either.
  const conversationTools: ConversationToolsHook = {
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
  const sessions = new Sessions(store, {
    wire,
    runtimes,
    agentOf: (agentId) => agents.get(agentId),
    // This machine: an agent pinned to any other has its sessions there, over SSH.
    primary,
    remote: (machineId) => ssh.runtimes(machineId),
    warn,
    pricing,
    onUsage: (record) => usageHook.onUsage(record),
    taskTools: (agentId, taskId) => taskTools.serve(agentId, taskId),
    conversationTools: (agentId, conversationId) =>
      conversationTools.serve(agentId, conversationId),
  });
  // A session ended from an SSH host's page has its turn stopped first, as a Stop does, so that
  // the session's going does not end it as failed (the board is told of the same for a run).
  ssh.onStopSession((nativeId) => sessions.stopOnMachine(nativeId));
  // The ssh a host that went without a stop left is taken away first (its masters are in sessions
  // of their own, and outlive it), before anything is connected over a socket of theirs.
  await ssh.clearMasters();
  // The connections the host that stopped was asked to keep up are brought up again now, before
  // the board looks at what it left going: a run that went on on a machine is taken up as the
  // machine is linked (`tasks/runner.ts`).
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
    taskTools,
    conversationTools,
    placements,
    usageHook,
    pricing,
    ssh,
  });
  // Replies a process that went away left in flight are ended, as interrupted. (Runs of tasks
  // were too, by the board when it registered, save those on SSH machines, which go on there and
  // are read again as the machines are linked.)
  product.recover();
  // Uploads a draft never sent, and chunks a stop left behind: a look at startup, and the sweep's
  // own cut decides what is old enough (`DRAFT_ATTACHMENT_TTL`).
  void product.attachments
    .sweep()
    .catch((error: unknown) =>
      warn(`[attachments] could not sweep the drafts: ${messageOf(error)}`),
    );

  // The catalog's router, before the port: a session opened after this is given the servers
  // ticked for its agent. A failure here is the host not coming up.
  let mcp: McpService;
  try {
    mcp = await startMcp({ store, wire, warn });
  } catch (error) {
    db.close();
    throw error;
  }
  sessions.useMcp(mcp);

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

  // The port.
  const site = createSite({
    ...(options.webDir === undefined ? {} : { dir: options.webDir }),
    version: VERSION,
    // The files messages carry are served by the module that keeps them (`attachments.ts`).
    attachments: { read: (id) => product.attachments.read(id) },
  });
  let pipe: PipeServer;
  try {
    pipe = await servePipe(
      { wire, mounted: () => [], warn: pipeWarn },
      {
        port: options.port ?? DEFAULT_PORT,
        hostname,
        authorize: access.authorize,
        allowOrigin: access.allowedOrigin,
        fetch: site,
      },
    );
  } catch (error) {
    await mcp.stop().catch(() => undefined);
    skills?.stop();
    db.close();
    throw error;
  }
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

  return {
    port: pipe.port,
    url,
    dataDir,
    token: access.token,
    tokenFile: access.tokenFile,
    store,
    product,
    ssh,
    skills,
    clients: () => pipe.clients,
    async stop(): Promise<void> {
      // The ssh first, and now: its masters are in sessions of their own (`ssh/run.ts`) and
      // nothing after this asks a machine anything (a run on one goes on there, `tasks/runner.ts`),
      // so however this process ends before the rest is done, they are down (`ssh/hosts.ts` takes
      // them at `exit` too). Then the runs and the replies, so each keeps what it said and none
      // is left going when the port closes; then the port, so nobody is left waiting on it.
      product.channels.stop();
      ssh.halt();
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
      await pipe.stop();
      product.dispose();
      wire.dispose();
      db.close();
    },
  };
}
