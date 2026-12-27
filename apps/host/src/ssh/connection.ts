/*
 * The kept connection to an SSH host: a master of the host's own (`run.ts`, `masterArgs`), made
 * when the user asks (`sshHosts.connect`), kept up while they do not say else, made again when
 * it goes, and how that stands told on the host's `connection` (`SshConnection`).
 *
 * After orca's connection model (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`;
 * its notice is kept whole in `scripts/vendor/orca-LICENSE`): `connection/reconnect/
 * ssh-reconnect-ladder.ts` (the ladder of waits `1, 2, 5, 5, 10, 10, 10, 30, 30` seconds, nine
 * tries in a row and then giving up; a connection that held a minute is stable, and the next
 * drop counts from the start), `ssh-reconnect-error-classification.ts` (a sign-in refused and a
 * host's key changed are never tried again; the rest are), and `ssh-connection-timing.ts`
 * (`STABLE_CONNECTION_MS`, `SSH_CREDENTIAL_TIMEOUT_MS`). Changed: orca keeps its connection in
 * its own handshake (ssh2); here it is the system `ssh`'s, a master process the host holds, asked
 * whether it is up (`-O check`, which says so only once signed in) and lost when that process
 * ends; and the master is bounded in the time it has to come up, which orca's handshake is by
 * its own.
 *
 * How it stands (`SshConnectionStatus`): `disconnected`, nothing kept; `connecting`, the first
 * try under way; `deploying`, the master is up and Yuki's remote program is being put on the
 * machine and joined (`ssh/deploy.ts`, stage by stage); `connected`, up (the master is up, the
 * host answered of itself over it, and the program is joined when the machine can run one);
 * `reconnecting`, it went and a try is under way or waiting; `reconnection-failed`, nine tries
 * in a row failed and nothing is tried until the user asks; `auth-failed`, the sign-in was
 * refused (or its word declined), and nothing is tried until the user asks; `error`, any other
 * end that trying again would not mend (the host's key changed, the host is not one ssh can
 * run on). The program's end is the connection's: when its client is over, the connection is
 * made again, and the program is joined once more, with the sessions attached where they were.
 * How the program stands once the connection is up is on the connection too (`program`):
 * running; kept from replacing an older build whose sessions have not ended; or failed, said in
 * a sentence while the machine's folders can still be walked (`ssh/deploy.ts`).
 *
 * A command for a host goes over the master when it is up, and waits while one is being made;
 * when nothing is kept the command is one `ssh` of its own, as in the second phase (`hosts.ts`,
 * `run`).
 */
import type {
  SshConnection,
  SshConnectionStage,
  SshConnectionStatus,
  SshFailure,
  SshProgram,
  SshRemoteInfo,
} from "@yuki/client-contracts";
import { rmSync } from "node:fs";
import { messageOf, type Row, type Store } from "@yuki/host-core/store";
import type { Channel } from "./askpass";
import {
  classify,
  DECLINED,
  failureOfDrop,
  forgetKeyCommand,
  INTERNAL,
  NO_SSH,
  offendingFiles,
  SshRefused,
  TOO_SLOW,
} from "./failure";
import type { Deployed, Machine } from "./deploy";
import { putBytes } from "./transfer";
import type { SshHostRecord } from "./record";
import { KnownHosts } from "./knownhosts";
import type { RemoteProgram } from "./remote";
import {
  CHECK_MS,
  checkArgs,
  controlSocket,
  masterArgs,
  RUN_MS,
  runSsh,
  type SshChild,
  type SshOptions,
  type SshRoute,
  type SshRun,
  isSshRunError,
  slaveArgs,
  spawnSsh,
  spawnSshStream,
  type SshStream,
} from "./run";

/**
 * How long to wait before each try after one that failed, in order, the last kept for all that
 * follow (orca's `RECONNECT_BACKOFF_MS`); there are nine, and nine in a row is giving up.
 */
export const LADDER = [
  1000, 2000, 5000, 5000, 10_000, 10_000, 10_000, 30_000, 30_000,
] as const;

export interface Timings {
  ladder: readonly number[];
  /** A connection that holds this long is stable: the next drop counts from the start. */
  stableMs: number;
  /** How long a word of the user is waited for. */
  askMs: number;
  /** How often the master is asked whether it is up. */
  pollMs: number;
  /** How long a master has to come up, a word waited for aside. */
  readyMs: number;
  /** How long a file being put over the connection has before it is stopped (`ssh/deploy.ts`); left out, the fifteen minutes. */
  transferMs?: number | undefined;
}

export const TIMINGS: Timings = {
  ladder: LADDER,
  stableMs: 60_000,
  askMs: 120_000,
  pollMs: 250,
  readyMs: 60_000,
};

/** The statuses in which a connection is being made, and a command waits for it. */
const BEING_MADE: ReadonlySet<SshConnectionStatus> = new Set([
  "connecting",
  "deploying",
  "reconnecting",
]);

/** The statuses that say how the last asking ended, kept as they are when the host starts again. */
const KEPT: ReadonlySet<SshConnectionStatus> = new Set([
  "auth-failed",
  "reconnection-failed",
  "error",
]);

/**
 * The name a kept connection's master gives its socket (`run.ts`, `controlSocket`): tells the
 * masters' sockets from the ones commands share for a moment.
 */
export const MASTER = "m-";

/** What a connection's keeper needs of the host (`hosts.ts`). */
interface LinkDeps {
  store: Store;
  program(): string;
  options: SshOptions;
  /** Where the sockets go; undefined when it is not the user's alone, and then no connection is kept. */
  socketDir(): string | undefined;
  known: KnownHosts;
  /** A channel for a ssh that may ask a word; undefined when nothing can be asked. */
  open(record: SshHostRecord): Promise<Channel | undefined>;
  now(): number;
  timings: Timings;
  /**
   * What the host says of itself, over the connection, and what the machine has: a connection is
   * on its way when this answers, and the try failed when it throws.
   */
  probe(
    record: SshHostRecord,
    run: (script: string) => Promise<SshRun>,
  ): Promise<Machine>;
  /**
   * Put Yuki's remote program on the machine and join it, stage by stage over this connection
   * (`ssh/deploy.ts`); what the machine lacks is said, never thrown, and the connection stands
   * without a program then.
   */
  deploy(
    record: SshHostRecord,
    link: Link,
    machine: Machine,
  ): Promise<Deployed>;
  /** Before the connection is taken down on purpose, what runs on the host is stopped while there is a connection to tell it to (`ssh/hosts.ts`). */
  stopping?:
    | ((record: SshHostRecord, program: RemoteProgram | null) => Promise<void>)
    | undefined;
  /** The host's view moved. */
  moved(record: SshHostRecord): void;
  /** A line for the Details of the host. */
  note(record: SshHostRecord, line: string): void;
  warn(message: string): void;
}

/** A clock that can be stopped and started again, for a time that is not spent while a word is waited for. */
class Clock {
  #left: number;
  #since = 0;
  #running = false;
  constructor(ms: number) {
    this.#left = ms;
  }
  stop(): void {
    if (!this.#running) {
      return;
    }
    this.#running = false;
    this.#left -= Date.now() - this.#since;
  }
  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#since = Date.now();
  }
  /** Whether its time is spent, looked at now. */
  expired(): boolean {
    this.stop();
    return this.#left <= 0;
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** The last few lines of what ssh said, for the Details: never more than a screen's worth. */
function lastLines(text: string): string {
  const said = text
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(-3)
    .join(" | ")
    .slice(0, 300);
  return said === "" ? "" : `: ${said}`;
}

/**
 * What is kept of a connection when the host stops (`0007-ssh-connections.sql`,
 * `0008-remote-agents.sql`): `kept` is the one thing read back of a connection that was up, since
 * the rest is gone with the process that held it.
 */
interface Saved {
  status: SshConnectionStatus;
  failure: SshFailure | null;
  attempts: number;
  at: number;
  remote: SshRemoteInfo | null;
  kept: boolean;
}

const COLUMNS =
  "status, failure_kind, failure_text, failure_next, attempts, at, remote_version, remote_node_version, remote_platform, remote_arch, remote_libc, kept";

function savedOf(row: Row): Saved {
  const failure =
    row.failure_kind === null || row.failure_kind === undefined
      ? null
      : {
          kind: row.failure_kind as SshFailure["kind"],
          text: String(row.failure_text ?? ""),
          next: String(row.failure_next ?? ""),
        };
  const remote =
    row.remote_version === null || row.remote_version === undefined
      ? null
      : {
          version: String(row.remote_version),
          nodeVersion: String(row.remote_node_version ?? ""),
          platform: String(row.remote_platform ?? ""),
          arch: String(row.remote_arch ?? ""),
          libc: (row.remote_libc as string | null) ?? null,
        };
  return {
    status: row.status as SshConnectionStatus,
    failure,
    attempts: Number(row.attempts),
    at: Number(row.at),
    remote,
    kept: Number(row.kept ?? 0) === 1,
  };
}

/** The kept connection of one host. */
export class Link {
  #record: SshHostRecord;
  status: SshConnectionStatus = "disconnected";
  stage: SshConnectionStage | null = null;
  failure: SshFailure | null = null;
  attempts = 0;
  at: number;
  remote: SshRemoteInfo | null = null;
  /** The client of the remote program, while one is joined over this connection. */
  program: RemoteProgram | null = null;
  /** What the last deploying came to: why no program runs, when none does, and whether a newer build waits. */
  deployed: Deployed | null = null;
  /** The user asked for it up: it is kept up, and made again when it goes. */
  #want = false;
  /**
   * The user asked for it up, and did not take it down: kept through a stop of the host, which
   * brings it up again when it starts (`Links`).
   */
  #kept = false;
  /** Which bringing-up is under way: one stopped is left alone by all it started. */
  #generation = 0;
  /** Where in the ladder the next wait is; from the start again once a connection held. */
  #delay = 0;
  #master: { child: SshChild; socket: string; channel: Channel } | null = null;
  /** The commands over the master, and whether each was stopped for the connection going. */
  readonly #slaves = new Map<SshChild | SshStream, boolean>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stable: ReturnType<typeof setTimeout> | null = null;
  /** Told when how the connection stands moves, for a command that waits for it. */
  readonly #waiting = new Set<() => void>();
  /** The host is stopping: a command still waiting is refused, and runs nothing. */
  #resting = false;
  /** How long a file being put over this connection has (`ssh/deploy.ts`): as the timings say, else what the deploy gives. */
  readonly transferMs: number | undefined;

  constructor(
    private readonly deps: LinkDeps,
    record: SshHostRecord,
    saved?: Saved | undefined,
  ) {
    this.#record = record;
    this.transferMs = deps.timings.transferMs;
    if (saved === undefined) {
      this.at = record.createdAt;
      return;
    }
    this.status = saved.status;
    this.failure = saved.failure;
    this.attempts = saved.attempts;
    this.at = saved.at;
    this.remote = saved.remote;
    this.#kept = saved.kept;
  }

  /** The record as it is now (it may have been changed since the link was made). */
  set record(record: SshHostRecord) {
    this.#record = record;
  }

  get record(): SshHostRecord {
    return this.#record;
  }

  /** A kept connection can be made for this host on this machine: there is somewhere for its socket. */
  get supported(): boolean {
    const dir = this.deps.socketDir();
    return (
      dir !== undefined && controlSocket(this.#route, dir, MASTER) !== null
    );
  }

  get #route(): SshRoute {
    const record = this.#record;
    return {
      host: record.host,
      port: record.port,
      username: record.username,
      identityFile: record.identityFile,
      proxyCommand: record.proxyCommand,
      jumpHost: record.jumpHost,
    };
  }

  /** A host that came from the config unchanged is dialed by its alias alone. */
  get #byAlias(): boolean {
    const record = this.#record;
    return (
      record.source === "ssh-config" &&
      record.configHost !== null &&
      record.configHost === record.host
    );
  }

  view(): SshConnection {
    return {
      status: this.status,
      stage: this.stage,
      failure: this.failure === null ? null : { ...this.failure },
      remote: this.remote === null ? null : { ...this.remote },
      ...this.#standing(),
      attempts: this.attempts,
      at: this.at,
    };
  }

  /**
   * How the remote program stands, once the connection is up (`SshProgram`): absent before, and
   * where the host puts no program anywhere. `failed` while the machine's folders can still be
   * walked; `update-pending` while a program of an older build is kept for the sessions it has.
   */
  #standing(): { program: SshProgram } | Record<string, never> {
    if (this.status !== "connected") {
      return {};
    }
    const deployed = this.deployed;
    if (deployed === null) {
      return {};
    }
    if (deployed.program !== null) {
      return {
        program: {
          status: deployed.update ? "update-pending" : "running",
          failure: null,
        },
      };
    }
    // No program runs: said why, in a sentence of the host's own when none was kept.
    const failure = deployed.failure ?? {
      kind: "other" as const,
      text: "Yuki's remote program could not be put on that SSH host.",
      next: "Connect again; Settings › Logs says what went wrong.",
    };
    return { program: { status: "failed", failure: { ...failure } } };
  }

  /** Bring it up and keep it up, through the host's own stops. One asked for already is left as it is. */
  connect(): void {
    if (this.#want) {
      return;
    }
    this.#want = true;
    this.#kept = true;
    this.#generation += 1;
    this.attempts = 0;
    this.#delay = 0;
    this.remote = null;
    this.#note("asked for by the user");
    this.#begin("connecting");
  }

  /** Take it down and stop keeping it up, through the host's stops too. */
  async disconnect(): Promise<void> {
    this.#want = false;
    this.#kept = false;
    const generation = this.#generation + 1;
    this.#generation = generation;
    this.#clear();
    // What runs on the host is stopped first, while the connection is there to tell it to
    // (`ssh/hosts.ts`: the daemon, when no session is alive in it); then the connection goes.
    await (this.deps.stopping?.(this.#record, this.program) ??
      Promise.resolve());
    // The host was forgotten, or asked to connect again, while that ran: this one is nothing now.
    if (generation !== this.#generation) {
      return;
    }
    this.#takeDown();
    this.stage = null;
    this.failure = null;
    this.attempts = 0;
    this.#delay = 0;
    this.remote = null;
    this.#note("taken down by the user");
    this.#set("disconnected");
  }

  /**
   * A command for the host: over the master when it is up; waiting while one is being made, then
   * over it, or refused as that ended; and one `ssh` of its own when nothing is kept — also
   * when the host was changed or forgotten meanwhile, as in the second phase (what comes of it
   * is not said of the host then, by the caller).
   */
  async run<T>(ways: { over(): Promise<T>; once(): Promise<T> }): Promise<T> {
    while (BEING_MADE.has(this.status) && this.#want) {
      await new Promise<void>((resolve) => {
        this.#waiting.add(resolve);
      });
    }
    if (this.#resting) {
      throw new SshRefused(INTERNAL, false);
    }
    if (this.status === "connected" && this.#master !== null) {
      return ways.over();
    }
    return ways.once();
  }

  /** The arguments of a command over the master, as `slaveArgs` writes them. */
  async #slave(script: string): Promise<string[]> {
    const { deps } = this;
    const master = this.#master;
    if (master === null) {
      throw new SshRefused(this.failure ?? INTERNAL, false);
    }
    const keys = await deps.known.keys(this.#route, this.#byAlias);
    return slaveArgs(
      this.#route,
      { ...deps.options, keys, explicit: !this.#byAlias },
      master.socket,
      script,
    );
  }

  /** A script over the master. One still running when the connection goes is stopped, and refused as the connection went. */
  async command(script: string): Promise<SshRun> {
    const { deps } = this;
    const generation = this.#generation;
    let child: SshChild | undefined;
    /** Whether this one was stopped for the connection going. */
    const went = (): boolean =>
      child !== undefined && this.#slaves.get(child) === true;
    try {
      const run = await runSsh(
        deps.program(),
        await this.#slave(script),
        deps.options.runMs ?? RUN_MS,
        undefined,
        (spawned) => {
          child = spawned;
          this.#slaves.set(spawned, false);
        },
      );
      if (went() || generation !== this.#generation) {
        throw new SshRefused(this.failure ?? INTERNAL, false);
      }
      return run;
    } catch (error) {
      if (went()) {
        throw new SshRefused(this.failure ?? INTERNAL, false);
      }
      throw error;
    } finally {
      if (child !== undefined) {
        this.#slaves.delete(child);
      }
    }
  }

  /**
   * Put `bytes` at `remote` (a shell word on the machine) through this connection. A file of the
   * same size already there is left as it is: the path is still returned, and nothing is written
   * again. Never throws — a connection that will not take the bytes is a file that could not be
   * handed over, which the caller names, and not a turn that fails.
   */
  async putFile(remote: string, bytes: Buffer): Promise<string | undefined> {
    try {
      return await putBytes(this, remote, bytes);
    } catch {
      return undefined;
    }
  }

  /**
   * A script over the master with its stdio as pipes, for what streams both ways or is given its
   * input (the remote program's relay and files, `ssh/deploy.ts`); it runs until it ends or the
   * connection goes, which stops it.
   */
  async stream(script: string): Promise<SshStream> {
    const stream = spawnSshStream(
      this.deps.program(),
      await this.#slave(script),
    );
    this.#slaves.set(stream, false);
    void stream.done.then(
      () => this.#slaves.delete(stream),
      () => this.#slaves.delete(stream),
    );
    return stream;
  }

  /** What is being done to bring the connection up (`deploying`), told as the stage moves. */
  deploying(stage: SshConnectionStage): void {
    this.stage = stage;
    if (this.status === "connected" || this.status === "deploying") {
      this.#set("deploying");
      return;
    }
    this.#save();
    this.deps.moved(this.#record);
  }

  /** A line for the Details of the host. */
  note(line: string): void {
    this.#note(line);
  }

  /** The host was forgotten or changed in how it is reached: its connection is nothing now, and a command that waited is let on its own. */
  forget(): void {
    this.#want = false;
    this.#generation += 1;
    this.#clear();
    this.#takeDown();
    this.#wake();
  }

  /**
   * The host is going, by a stop or by its end: the connection is taken down now and nothing more
   * runs for it. Its master is in a session of its own (`ssh/run.ts`), so nothing else would take
   * it down; it goes here, whatever the host does after, and before any of it. Nothing is saved.
   */
  halt(): void {
    this.#resting = true;
    this.forget();
  }

  /** The host is stopping: the connection is taken down (`halt`), and what is kept of it says how it stood. */
  resting(): void {
    this.halt();
    if (KEPT.has(this.status)) {
      this.#save();
      return;
    }
    this.stage = null;
    this.failure = null;
    this.attempts = 0;
    this.#delay = 0;
    this.status = "disconnected";
    this.#save();
  }

  /* ---------------------------------------------------------------- bringing it up */

  #begin(status: "connecting" | "reconnecting"): void {
    this.#clear();
    this.stage = "connecting";
    if (status === "connecting") {
      this.failure = null;
    }
    this.#set(status);
    void this.#attempt(this.#generation);
  }

  async #attempt(generation: number): Promise<void> {
    const { deps } = this;
    const record = this.#record;
    const socketDir = deps.socketDir();
    const socket =
      socketDir === undefined
        ? null
        : controlSocket(this.#route, socketDir, MASTER);
    let master: SshChild | undefined;
    let channel: Channel | undefined;
    /** The word was declined and ssh stopped for it (only a ssh still running is: one that went on its own keeps its own words). */
    let declined = false;
    const clock = new Clock(deps.timings.readyMs);
    const started = Date.now();
    try {
      if (socket === null) {
        throw new SshRefused(INTERNAL, false);
      }
      // The third step puts its deploying here, stage by stage, before the master is made.
      const keys = await deps.known.keys(this.#route, this.#byAlias);
      channel = await deps.open(record);
      if (generation !== this.#generation) {
        channel?.close();
        return;
      }
      // The helper comes through the channel, which is given the try's clock (a word waited for
      // is no time) and the stop of a declined word: ssh is stopped for it, unless it went on
      // its own already (its own words stand).
      if (channel !== undefined) {
        channel.clock = {
          stop: (): void => {
            clock.stop();
          },
          start: (): void => {
            clock.start();
          },
        };
        channel.declined = (): void => {
          if (master === undefined || master.ended()) {
            return;
          }
          declined = true;
          master.kill();
        };
      }
      master = spawnSsh(
        deps.program(),
        masterArgs(
          this.#route,
          {
            ...deps.options,
            keys,
            explicit: !this.#byAlias,
            ...(channel === undefined ? {} : { asking: channel.env }),
          },
          socket,
        ),
        channel,
      );
      this.#master = {
        child: master,
        socket,
        channel: channel ?? silentChannel(),
      };
      this.#note(
        `making the connection as ${this.#dialed()} (try ${this.attempts + 1} of ${deps.timings.ladder.length})`,
      );
      await this.#ready(master, clock, socket, () => declined, generation);
      if (generation !== this.#generation) {
        return;
      }
      // The machine is asked what it has, and the program is put on it and joined, as the stages say.
      this.stage = "probing";
      this.#set("deploying");
      const machine = await deps.probe(record, (script) =>
        this.command(script),
      );
      if (generation !== this.#generation) {
        return;
      }
      const deployed = await deps.deploy(record, this, machine);
      if (generation !== this.#generation) {
        deployed.program?.close();
        return;
      }
      this.#master.channel.close();
      this.stage = null;
      this.failure = null;
      this.remote = deployed.program?.remote ?? null;
      this.program = deployed.program;
      this.deployed = deployed;
      this.#note(
        `connected in ${((Date.now() - started) / 1000).toFixed(1)} s`,
      );
      this.#set("connected");
      void this.#watchMaster(generation, master);
      if (deployed.program) {
        void this.#watchProgram(generation, deployed.program);
      }
      // Held this long, the next drop counts from the start of the ladder.
      this.#stable = setTimeout(() => {
        if (this.status !== "connected") {
          return;
        }
        this.attempts = 0;
        this.#delay = 0;
        this.#save();
        deps.moved(record);
      }, deps.timings.stableMs);
      this.#stable.unref?.();
    } catch (error) {
      master?.kill();
      channel?.close();
      // Still the master of this connection (not one put here since by a later asking).
      if (master !== undefined && this.#master?.child === master) {
        this.#master = null;
        // Stopped, it could not take its socket away: gone with it, so that the next try's is its own.
        rmSync(socket!, { force: true });
      }
      if (generation !== this.#generation) {
        return;
      }
      this.#failed(error);
    }
  }

  async #watchMaster(generation: number, master: SshChild): Promise<void> {
    const run = await master.done;
    this.#dropped(generation, run);
  }

  /** A closed relay is a lost connection, unless another generation has replaced it. */
  async #watchProgram(
    generation: number,
    program: RemoteProgram,
  ): Promise<void> {
    const end = await program.ended;
    if (generation !== this.#generation || this.program !== program) {
      return;
    }
    this.#note(`the remote program's connection ended: ${end.why}`);
    this.#dropped(generation, {
      code: end.code ?? -1,
      stdout: "",
      stderr: end.stderr,
    });
  }

  /** Until the master is up, by its socket answering; ended, by what it said; or out of time. A word waited for is no time, and a word declined is ssh's end, said as that. */
  async #ready(
    master: SshChild,
    clock: Clock,
    socket: string,
    declined: () => boolean,
    generation: number,
  ): Promise<void> {
    const { deps } = this;
    clock.start();
    for (;;) {
      if (declined()) {
        throw new SshRefused(DECLINED, false);
      }
      if (master.ended()) {
        throw await this.#trouble(await master.done);
      }
      const check = await runSsh(
        deps.program(),
        checkArgs(this.#route, deps.options, socket),
        CHECK_MS,
      ).catch((error: unknown) => {
        if (isSshRunError(error) && error.kind === "no_ssh") {
          throw new SshRefused(NO_SSH, false);
        }
        return undefined;
      });
      if (generation !== this.#generation) {
        return;
      }
      if (check?.code === 0) {
        return;
      }
      if (declined()) {
        throw new SshRefused(DECLINED, false);
      }
      if (master.ended()) {
        throw await this.#trouble(await master.done);
      }
      if (clock.expired()) {
        throw new SshRefused(TOO_SLOW);
      }
      await sleep(deps.timings.pollMs);
    }
  }

  /** How ssh ended before it was up: a failure, and whether trying again may mend it. */
  async #trouble(run: SshRun): Promise<SshRefused> {
    const failure = classify(run.stderr, this.deps.known.own);
    if (failure.kind === "host-key") {
      await this.#noteKey(run.stderr);
    }
    this.#note(`ssh ended (${failure.kind})${lastLines(run.stderr)}`);
    return new SshRefused(
      failure,
      failure.kind !== "auth" && failure.kind !== "host-key",
    );
  }

  /** The commands that forget the old key of the host, for the Details, as OpenSSH names the files that have it. */
  async #noteKey(stderr: string): Promise<void> {
    const files = offendingFiles(stderr);
    if (files.length === 0) {
      return;
    }
    const route = this.#route;
    const resolved = await this.deps.known
      .resolved(route, this.#byAlias)
      .catch(() => undefined);
    const target = KnownHosts.target(
      resolved !== undefined && resolved.hostname !== ""
        ? resolved.hostname
        : route.host,
      resolved?.port ?? route.port,
    );
    this.#note("the host's key changed; to forget the old key, run");
    for (const file of files) {
      this.#note(`  ${forgetKeyCommand(target, file)}`);
    }
  }

  /** A try failed: told of it, and tried again if trying again may mend it. */
  #failed(error: unknown): void {
    const { deps } = this;
    const refusal = error instanceof SshRefused ? error : undefined;
    const failure = refusal?.failure ?? INTERNAL;
    if (refusal === undefined) {
      deps.warn(`[ssh] bringing up ${this.#record.host}: ${messageOf(error)}`);
    }
    this.attempts += 1;
    this.failure = failure;
    this.stage = null;
    const mendable =
      (refusal?.retry ?? false) &&
      failure.kind !== "auth" &&
      failure.kind !== "host-key";
    if (!mendable) {
      this.#want = false;
      this.#note(
        failure.kind === "auth"
          ? "the sign-in was refused: nothing is tried until the user asks"
          : "not to be tried again",
      );
      this.#set(failure.kind === "auth" ? "auth-failed" : "error");
      return;
    }
    if (this.attempts >= deps.timings.ladder.length) {
      this.#want = false;
      this.#note("given up: the tries in a row are spent");
      this.#set("reconnection-failed");
      return;
    }
    this.#set("reconnecting");
    this.#again();
  }

  /** The master ended while it was kept: the connection is gone, and is made again. */
  #dropped(generation: number, run: SshRun): void {
    if (generation !== this.#generation) {
      return;
    }
    // The try that was under way is over with it, whatever it was doing.
    this.#generation += 1;
    this.#takeDown();
    this.stage = null;
    this.failure = failureOfDrop(run.stderr);
    this.#note(`the connection went${lastLines(run.stderr)}`);
    if (!this.#want) {
      return;
    }
    this.#set("reconnecting");
    this.#again();
  }

  /** Wait as the ladder says, then make the connection again, if it is still wanted. */
  #again(): void {
    const { deps } = this;
    const generation = this.#generation;
    const wait =
      deps.timings.ladder[
        Math.min(this.#delay, deps.timings.ladder.length - 1)
      ]!;
    this.#delay += 1;
    this.#note(`trying again in ${wait / 1000} s`);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (generation !== this.#generation || !this.#want) {
        return;
      }
      this.#begin("reconnecting");
    }, wait);
    this.#timer.unref?.();
  }

  /* ---------------------------------------------------------------- standing */

  #set(status: SshConnectionStatus): void {
    this.status = status;
    this.at = this.deps.now();
    this.#save();
    this.deps.moved(this.#record);
    this.#wake();
  }

  /** The commands waiting for how the connection stands are let look again. */
  #wake(): void {
    for (const tell of this.#waiting) {
      tell();
    }
    this.#waiting.clear();
  }

  #save(): void {
    const { failure, remote } = this;
    this.deps.store.run(
      `INSERT INTO ssh_connection (host_id, status, stage, failure_kind, failure_text, failure_next, attempts, at, remote_version, remote_node_version, remote_platform, remote_arch, remote_libc, kept) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (host_id) DO UPDATE SET status = excluded.status, stage = excluded.stage, failure_kind = excluded.failure_kind, failure_text = excluded.failure_text, failure_next = excluded.failure_next, attempts = excluded.attempts, at = excluded.at, remote_version = excluded.remote_version, remote_node_version = excluded.remote_node_version, remote_platform = excluded.remote_platform, remote_arch = excluded.remote_arch, remote_libc = excluded.remote_libc, kept = excluded.kept`,
      this.#record.id,
      this.status,
      this.stage,
      failure === null ? null : failure.kind,
      failure === null ? null : failure.text,
      failure === null ? null : failure.next,
      this.attempts,
      this.at,
      remote === null ? null : remote.version,
      remote === null ? null : remote.nodeVersion,
      remote === null ? null : remote.platform,
      remote === null ? null : remote.arch,
      remote === null ? null : remote.libc,
      this.#kept ? 1 : 0,
    );
  }

  #note(line: string): void {
    this.deps.note(this.#record, line);
  }

  /** `user@host:port` as the host is dialed: nothing of it is a secret. */
  #dialed(): string {
    const route = this.#route;
    return `${route.username === "" ? "" : `${route.username}@`}${route.host}:${route.port}`;
  }

  /** The master and what runs over it, stopped; the socket gone with it. The program's client is one of them, and is nothing now. */
  #takeDown(): void {
    const master = this.#master;
    this.#master = null;
    this.program = null;
    for (const child of this.#slaves.keys()) {
      this.#slaves.set(child, true);
      child.kill();
    }
    master?.channel.close();
    master?.child.kill();
    // Stopped, it could not take its socket away: gone with it, so that the next try's is its own.
    if (master !== null) {
      rmSync(master.socket, { force: true });
    }
  }

  #clear(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
    }
    if (this.#stable !== null) {
      clearTimeout(this.#stable);
    }
    this.#timer = null;
    this.#stable = null;
  }
}

/** A channel that asks nothing, for a master started where nothing can be asked. */
function silentChannel(): Channel {
  return {
    env: { helper: "", socket: "" },
    clock: { stop: () => undefined, start: () => undefined },
    declined: () => undefined,
    onAsk: () => undefined,
    close: () => undefined,
  };
}

/** The links of the hosts: one for each that was connected or asked of. */
export class Links {
  readonly #links = new Map<string, Link>();
  /**
   * The hosts the host that stopped was asked to keep up, and still had: brought up again by
   * `resume`, before anything is asked of them, so that what runs on their machines is read on.
   */
  readonly keptAtStart: readonly string[];
  constructor(readonly deps: LinkDeps) {
    // A connection a host that stopped had is gone with its process; how the last asking of it
    // ended is kept, for a page opened since. What was up is remembered only as a name, to be
    // made again.
    this.keptAtStart = deps.store
      .all(
        "SELECT host_id FROM ssh_connection WHERE kept = 1 AND status NOT IN ('auth-failed', 'reconnection-failed', 'error')",
      )
      .map((row) => String(row.host_id));
    deps.store.run(
      "DELETE FROM ssh_connection WHERE status NOT IN ('auth-failed', 'reconnection-failed', 'error')",
    );
  }

  /** The link of a host, made as it last stood when there is none. */
  get(record: SshHostRecord): Link {
    let link = this.#links.get(record.id);
    if (link === undefined) {
      const row = this.deps.store.get(
        `SELECT ${COLUMNS} FROM ssh_connection WHERE host_id = ?`,
        record.id,
      );
      link = new Link(
        this.deps,
        record,
        row !== undefined && KEPT.has(row.status as SshConnectionStatus)
          ? savedOf(row)
          : undefined,
      );
      this.#links.set(record.id, link);
    }
    link.record = record;
    return link;
  }

  /** The host was forgotten or changed in how it is reached: its connection is nothing now. */
  forget(hostId: string): void {
    const link = this.#links.get(hostId);
    if (link === undefined) {
      return;
    }
    this.#links.delete(hostId);
    link.forget();
    this.deps.store.run("DELETE FROM ssh_connection WHERE host_id = ?", hostId);
  }

  /** The host is going: every connection is taken down now, its master with it, and nothing is started again. */
  halt(): void {
    for (const link of this.#links.values()) {
      link.halt();
    }
  }

  /** The host is stopping: every connection is taken down, and what is kept of them says how they stood. */
  dispose(): void {
    for (const link of this.#links.values()) {
      link.resting();
    }
  }
}
