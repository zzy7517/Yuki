/*
 * Running ssh: the arguments, the one remote command, the kept connection, and the child process.
 *
 * The way of it is eta's `packages/eta-ssh/src/transport.ts` and orca's
 * `src/main/ssh/system-transport/system-ssh-args.ts` (MIT; see `scripts/vendor/`): the system's `ssh`
 * as a child process, the host's key left to OpenSSH, a connection shared over a control socket.
 * Nothing of either is copied: the arguments are few and written out here, and what ssh is asked
 * is Yuki's (`ssh/hosts.ts`).
 *
 * Three kinds of call:
 *
 * - one command in one `ssh`, as the second phase ran them (`sshArgs`), with a connection shared
 *   over a socket of the host's for a minute (`ControlMaster=auto`);
 * - a master (`masterArgs`): a `ssh` of the host's own with no command (`-N`), `ControlMaster=yes`,
 *   which stays as a child until it is stopped or the connection goes; and
 * - a command over that master (`slaveArgs`): `ControlMaster=no`, so it never becomes a master
 *   itself and, batch mode, never asks a word: if the master is gone it connects on its own with
 *   what the agent has, or fails. One of these is started with its stdio as pipes when what it
 *   runs streams both ways, as the remote program's relay does (`spawnSshStream`).
 *
 * The child is started as `git.ts` starts git (`runGit`): an argument array and no shell, in a
 * session of its own (so that it has no terminal to read a word from), in a process group that is
 * stopped whole when its time runs out, with what it may say bounded. What it prints is read in
 * English whatever the machine's language.
 *
 * Nothing here prompts on its own: when a word of the user may be needed, ssh is told where to
 * ask (`AskpassEnv`, `ssh/askpass.ts`), and the clock of a run stops while the word is waited for.
 * When nothing is told, ssh is in batch mode (`BatchMode=yes`), as it was when nothing could be
 * asked.
 */
import { stopProcessGroup } from "@yuki/runtimes/process";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import type { SshFailure } from "@eta/client-contracts";
import type { Channel } from "./askpass";
import { classify, DECLINED, NO_SSH, TOO_MUCH, TOO_SLOW } from "./failure";

/** How a host is reached: what the record says, everything empty that was not said. */
export interface SshRoute {
  host: string;
  port: number;
  username: string;
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
}

/**
 * What ssh is told of the host's key (`ssh/knownhosts.ts`): a key it does not know is taken and
 * remembered in the first of `files`, the host's own, and a key that changed is refused.
 */
export interface HostKeys {
  /** Ours first, where a new key is written and nothing else is; then the user's own, read. */
  files: readonly string[];
  /** `accept-new` takes a key not known and remembers it; `yes` refuses one; `no` is the user's own word for it. */
  strict: "accept-new" | "yes" | "no";
}

/** Where ssh is to ask a word of the user (`ssh/askpass.ts`): the helper, and the socket it brings its question to. */
export interface AskpassEnv {
  helper: string;
  socket: string;
}

export interface SshOptions {
  /** The ssh program; the system's `ssh` unless a test hands in a scripted one. */
  program?: string | undefined;
  /** Arguments before every other, as a test gives a config file and a `known_hosts` of their own. */
  args?: readonly string[] | undefined;
  /** Where the control sockets go (the host's data directory); left out, connections are not shared. */
  socketDir?: string | undefined;
  /** How long a command has; a test gives less than the minute a person would wait for. */
  runMs?: number | undefined;
  /** How long all the `ssh -G` of one call may take together (an import's, the picker's); a test gives less. */
  resolveMs?: number | undefined;
}

/** How long a command on a host has; `ssh -G` gets less. */
export const RUN_MS = 20_000;
export const CONFIG_MS = 5_000;
/** How long all the `ssh -G` of one call may take together: past it, what is not known is left unknown. */
export const RESOLVE_MS = 10_000;
/** How long asking the master whether it is up has. */
export const CHECK_MS = 5_000;
/** How long a master has to go when asked to over its socket. */
export const EXIT_MS = 5_000;
/** The most a command may say, on each of its streams, before it is stopped. */
const MAX_STDOUT = 1024 * 1024;
const MAX_STDERR = 64 * 1024;
/** OpenSSH's own, kept for as long after the last client is gone. */
const CONTROL_PERSIST = 60;
/** A Unix socket's path is short: 108 bytes on Linux, 104 on macOS, of which ssh's own suffix takes some. */
const SOCKET_PATH_MAX = (process.platform === "darwin" ? 104 : 108) - 18;

/**
 * The arguments every call has. A word of the user is asked through the helper when there is one
 * (`asking`), and asked of nobody otherwise: then ssh is in batch mode, and nothing waits for a
 * terminal. One word is asked once (`NumberOfPasswordPrompts=1`): a wrong one is the sign-in's
 * refusal, not a question again. The host's key is as `keys` says, and ssh is told to learn none
 * of the host's other keys (`UpdateHostKeys=no`).
 *
 * A connection here only reads a directory and runs what Yuki's own asks of it, so what the
 * user's config would add to a connection is off: no port forwardings, no agent or X11 to carry
 * over (`ClearAllForwardings`, `ForwardAgent`, `ForwardX11`), and no `LocalCommand` to run on this
 * computer. (orca leaves these to the config: its connection is the user's way of working on the
 * host.) What comes first, before these, is what a test or a caller puts first: of two words for
 * one option, ssh keeps the first it was given.
 */
export function fixed(
  keys: HostKeys | undefined,
  asking: AskpassEnv | undefined,
  interactive = false,
): string[] {
  return [
    // A terminal forces a PTY (`-tt`) and asks no batch mode: a word ssh needs (a password) is
    // typed into the terminal itself, not answered through the page.
    interactive ? "-tt" : "-T",
    "-o",
    `StrictHostKeyChecking=${keys?.strict ?? "yes"}`,
    "-o",
    "UpdateHostKeys=no",
    ...(keys === undefined || keys.files.length === 0
      ? []
      : ["-o", `UserKnownHostsFile=${keys.files.join(" ")}`]),
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "NumberOfPasswordPrompts=1",
    ...(asking === undefined && !interactive ? ["-o", "BatchMode=yes"] : []),
  ];
}

/** One word for a POSIX shell, whatever is in it. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The remote command: the script through `sh -c`, as one word for the shell that logs in, so
 * that a login shell of any kind passes it on as it is.
 */
export function remoteCommand(script: string): string {
  return `sh -c ${shellQuote(script)}`;
}

/**
 * The socket a route's connections are shared over, named for the route alone: a host whose
 * port or proxy was changed is not shared with the connection that was made before the change.
 * `prefix` tells a kept master's from the ones commands share for a moment. Null when the path
 * would be too long for a socket: nothing is shared then.
 */
export function controlSocket(
  route: SshRoute,
  socketDir: string,
  prefix = "",
): string | null {
  // OpenSSH for Windows has no control sockets.
  if (process.platform === "win32") return null;
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        route.host.toLowerCase(),
        route.port,
        route.username.toLowerCase(),
        route.identityFile,
        route.proxyCommand,
        route.jumpHost,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  const path = `${socketDir}/${prefix}${key}`;
  return path.length <= SOCKET_PATH_MAX ? path : null;
}

/** What the record says of the route, then the destination. What is empty is not said: `ProxyCommand=none` on the command line would silence a proxy the config names. */
function destination(route: SshRoute, explicit: boolean): string[] {
  const args: string[] = [];
  if (explicit) {
    if (route.port !== 22) args.push("-p", String(route.port));
    if (route.username !== "") args.push("-l", route.username);
    if (route.identityFile !== "") args.push("-i", route.identityFile);
    if (route.jumpHost !== "") args.push("-J", route.jumpHost);
    if (route.proxyCommand !== "")
      args.push("-o", `ProxyCommand=${route.proxyCommand}`);
  }
  // `--`: a host that reads like an option is still the destination.
  args.push("--", route.host);
  return args;
}

/**
 * The arguments of a connection to `route`: what a test puts first, what every call has, the
 * sharing, then what the record says of the route, then the destination. With no socket of the
 * host's own to share over, none of the user's is used either (`-S none`, as orca does): left to
 * the config, its `ControlMaster` and `ControlPath` would take a connection of this host's into a
 * master of the user's own, kept where the user keeps it.
 */
export function sshArgs(
  route: SshRoute,
  options: SshOptions & {
    explicit?: boolean;
    keys?: HostKeys;
    asking?: AskpassEnv;
  } = {},
  socket: string | null = options.socketDir === undefined
    ? null
    : controlSocket(route, options.socketDir),
): string[] {
  const args = [
    ...(options.args ?? []),
    ...fixed(options.keys, options.asking),
  ];
  if (socket !== null) {
    args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${socket}`);
    args.push("-o", `ControlPersist=${CONTROL_PERSIST}`);
  } else {
    args.push("-S", "none");
  }
  args.push(...destination(route, options.explicit !== false));
  return args;
}

/** The master of a kept connection (`ssh/connection.ts`): no command, the connection its own. Where nothing can be asked (`asking` left out), it is in batch mode. */
export function masterArgs(
  route: SshRoute,
  options: SshOptions & {
    keys: HostKeys;
    explicit?: boolean;
    asking?: AskpassEnv;
  },
  socket: string,
): string[] {
  return [
    ...(options.args ?? []),
    ...fixed(options.keys, options.asking),
    "-o",
    "ControlMaster=yes",
    "-o",
    `ControlPath=${socket}`,
    "-o",
    "ControlPersist=no",
    "-N",
    ...destination(route, options.explicit !== false),
  ];
}

/** A command over a kept connection: never a master itself, and asking nothing. */
export function slaveArgs(
  route: SshRoute,
  options: SshOptions & { keys: HostKeys; explicit?: boolean },
  socket: string,
  script: string,
): string[] {
  return [
    ...(options.args ?? []),
    ...fixed(options.keys, undefined),
    "-o",
    "ControlMaster=no",
    "-o",
    `ControlPath=${socket}`,
    ...destination(route, options.explicit !== false),
    remoteCommand(script),
  ];
}

/** Whether the master on `socket` is up: `ssh -S <socket> -O check`, connecting to nothing. */
export function checkArgs(
  route: SshRoute,
  options: SshOptions,
  socket: string,
): string[] {
  return [
    ...(options.args ?? []),
    "-S",
    socket,
    "-O",
    "check",
    "--",
    route.host,
  ];
}

/**
 * `ssh -S <socket> -O exit <name>`: asks the master on the socket to go, connecting to nothing.
 * The name is no machine's: a control command goes to the socket alone, and ssh wants a
 * destination all the same.
 */
export function exitArgs(socket: string, options: SshOptions): string[] {
  return [
    ...(options.args ?? []),
    "-S",
    socket,
    "-O",
    "exit",
    "--",
    "localhost",
  ];
}

/** `ssh -G <alias>`: prints the effective config and leaves, connecting to nothing. */
export function configArgs(alias: string, options: SshOptions): string[] {
  return [...(options.args ?? []), "-G", "--", alias];
}

/**
 * The arguments of an interactive `ssh -tt` for a terminal: what a test puts first, the fixed
 * options with a PTY forced and no batch mode, the kept connection's socket when there is one
 * to share (a slave: it reuses the master when it is up, and connects on its own when it is
 * not), the destination, and the one remote command. The command runs through `sh -c` with
 * every word quoted (`remoteCommand`), so a directory with spaces in it survives.
 */
export function terminalArgs(
  route: SshRoute,
  options: SshOptions & { keys?: HostKeys; explicit?: boolean },
  socket: string | null,
  script: string,
): string[] {
  const args = [
    ...(options.args ?? []),
    ...fixed(options.keys, undefined, true),
  ];
  if (socket !== null) {
    args.push("-o", "ControlMaster=no", "-o", `ControlPath=${socket}`);
  } else {
    args.push("-S", "none");
  }
  args.push(...destination(route, options.explicit !== false));
  args.push(remoteCommand(script));
  return args;
}

/** What a run ended in, when it is not an answer. */
type SshTrouble =
  /** The program is not there. */
  | { kind: "no_ssh" }
  /** Stopped: its time ran out. */
  | { kind: "timeout" }
  /** Stopped: it said more than a command may. */
  | { kind: "output" }
  /** Stopped: the word it asked for was declined. */
  | { kind: "declined" };

export interface SshRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** The error a run that did not finish throws (`kind` says which of `SshTrouble`). */
export interface SshRunError extends Error {
  kind: SshTrouble["kind"];
}

/** ssh failed to connect or to sign in: its own exit status for that is 255. */
export const CONNECTION_FAILED = 255;

/**
 * The failure of a run that did not answer 0: a connection that did not hold or a sign-in that
 * was refused (exit 255) by what ssh said, a command that did not run by why it did not. `own`
 * is the host's own `known_hosts`, for a changed key (`classify`).
 */
export function failureOfRun(
  error: SshRunError | SshRun,
  own?: string,
): SshFailure {
  if ("kind" in error) {
    if (error.kind === "no_ssh") return NO_SSH;
    if (error.kind === "output") return TOO_MUCH;
    if (error.kind === "declined") return DECLINED;
    return TOO_SLOW;
  }
  return classify(error.stderr, own);
}

/** A child of ours and how it ended. */
/** What becomes of a child of ours when it ends, and how it is stopped: the part every child has. */
interface Watched {
  /** What it printed when it ends, however it ended; nothing is thrown. */
  done: Promise<SshRun>;
  /** Whether it ended already. */
  ended(): boolean;
  /** It could not even be started: there is no such program. */
  missing(): boolean;
  /** It and whatever it started, stopped now. */
  kill(): void;
}

export interface SshChild extends Watched {
  child: ChildProcess;
  /** It said more than a command may. */
  tooMuch(): boolean;
}

/** ssh with its stdio as pipes: for a command that streams both ways over a kept connection (the remote program's relay, `ssh/remote.ts`) and for one that is given its input (`ssh/deploy.ts`). */
export interface SshStream extends Watched {
  child: ChildProcess;
  stdin: NonNullable<ChildProcess["stdin"]>;
  stdout: NonNullable<ChildProcess["stdout"]>;
  stderr: NonNullable<ChildProcess["stderr"]>;
}

/**
 * The child of a call, started as `git.ts` starts git: an argument array and no shell, in a
 * session of its own (so that it has no terminal to read a word from), in a process group that is
 * stopped whole when its time runs out. `stdio` says whether its input is a pipe. What it says is
 * read until it ends, up to `maxOut` and `maxErr` on each stream; nothing bounds its time here:
 * `runSsh` does, and a master is bounded by its keeper (`ssh/connection.ts`).
 */
function start(
  program: string,
  args: readonly string[],
  channel: Channel | undefined,
  stdio: "ignore" | "pipe",
): {
  child: ChildProcess;
  out: () => SshRun;
  tooMuch: () => boolean;
} & Watched {
  const child = spawn(program, [...args], {
    env: sshEnvironment(channel?.env),
    stdio: [stdio, "pipe", "pipe"],
    // On POSIX a session of its own: no terminal to read a word from, and a process group that
    // a stop takes whole, what it started too.
    detached: process.platform !== "win32",
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let outSize = 0;
  let errSize = 0;
  let notThere = false;
  let code: number | undefined;
  let over: ((run: SshRun) => void) | undefined;
  const done = new Promise<SshRun>((resolve) => (over = resolve));
  child.stdout?.on("data", (chunk: Buffer) => {
    outSize += chunk.length;
    if (outSize <= MAX_STDOUT) out.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    errSize += chunk.length;
    if (errSize <= MAX_STDERR) err.push(chunk);
  });
  // A program that is not there is said by an error and no code; the run ends as it is.
  child.on("error", () => {
    if (code !== undefined) return;
    notThere = true;
    code = -1;
    over?.(run());
  });
  child.on("close", (status) => {
    if (code !== undefined) return;
    code = status ?? -1;
    over?.(run());
  });
  const run = (): SshRun => ({
    code: code ?? -1,
    stdout: Buffer.concat(out).toString("utf8"),
    stderr: Buffer.concat(err).toString("utf8"),
  });
  return {
    child,
    out: run,
    tooMuch: () => outSize > MAX_STDOUT,
    done,
    ended: () => code !== undefined,
    missing: () => notThere,
    kill: () => stopProcessGroup(child),
  };
}

/** Start ssh with `args`, reading what it says until it ends. */
export function spawnSsh(
  program: string,
  args: readonly string[],
  channel?: Channel,
): SshChild {
  const started = start(program, args, channel, "ignore");
  return {
    child: started.child,
    done: started.done,
    ended: started.ended,
    missing: started.missing,
    tooMuch: started.tooMuch,
    kill: started.kill,
  };
}

/**
 * Start ssh with `args` and its stdio as pipes, for a command that streams both ways over a kept
 * connection (the remote program's relay, `ssh/remote.ts`) or is given its input (`ssh/deploy.ts`).
 * What it says is kept for when it ends, as any command's is, bounded the same.
 */
export function spawnSshStream(
  program: string,
  args: readonly string[],
  channel?: Channel,
): SshStream {
  const started = start(program, args, channel, "pipe");
  return {
    child: started.child,
    stdin: started.child.stdin!,
    stdout: started.child.stdout!,
    stderr: started.child.stderr!,
    done: started.done,
    ended: started.ended,
    missing: started.missing,
    kill: started.kill,
  };
}

/**
 * Run ssh with `args`; what it printed when it ends, however it ended. It has `limit`
 * milliseconds (none when null) and may say so much: past either, it and whatever it started are
 * stopped, and the error's `kind` says which (`SshTrouble`). A program that is not there is
 * `no_ssh` too. With `channel` (`ssh/askpass.ts`), where ssh's helper brings its question, the
 * clock of the run stops while a word of the user is waited for and starts again after, and ssh
 * is stopped, as declined, when the word is declined: the channel is given both. `spawned` is
 * told of the child, for a keeper that stops it when the connection under it goes
 * (`ssh/connection.ts`): a run stopped so ends as one that was stopped, not as an answer.
 */
export function runSsh(
  program: string,
  args: readonly string[],
  limit: number | null = RUN_MS,
  channel?: Channel,
  spawned?: (child: SshChild) => void,
): Promise<SshRun> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let since = 0;
    let left = limit ?? 0;
    let ended = false;
    const fail = (kind: SshTrouble["kind"], message: string): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      ssh.kill();
      const error = new Error(message) as SshRunError;
      error.kind = kind;
      reject(error);
    };
    const start = (): void => {
      if (limit === null || ended) return;
      since = Date.now();
      timer = setTimeout(
        () => fail("timeout", `ssh did not answer in ${limit} ms`),
        left,
      );
    };
    const halt = (): void => {
      if (limit === null || timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      left -= Date.now() - since;
    };
    if (channel !== undefined) {
      channel.clock = { stop: halt, start };
      channel.declined = () =>
        fail(
          "declined",
          "the word ssh asked for was declined, so it was stopped",
        );
    }
    const ssh = spawnSsh(program, args, channel);
    start();
    spawned?.(ssh);
    ssh.done.then((run) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (ssh.missing()) {
        const error = new Error(`there is no ${program} to run`) as SshRunError;
        error.kind = "no_ssh";
        reject(error);
      } else if (ssh.tooMuch())
        reject(
          Object.assign(new Error("the command said more than a command may"), {
            kind: "output",
          }) as SshRunError,
        );
      else resolve(run);
    });
  });
}

/** ssh's words in English, whatever the machine's language, and where it is to ask, when it may. */
function sshEnvironment(asking: AskpassEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  if (asking !== undefined) {
    // OpenSSH 8.4 asks through `SSH_ASKPASS` wherever `force` says; before it, when a display
    // is named and there is no terminal, which a session of its own leaves none of.
    env.SSH_ASKPASS = asking.helper;
    env.SSH_ASKPASS_REQUIRE = "force";
    if (env.DISPLAY === undefined || env.DISPLAY === "") env.DISPLAY = ":0";
    env.YUKI_SSH_ASKPASS = asking.socket;
  } else {
    // Batch commands have no prompt channel. A launcher may have set
    // askpass for its own use, outside this host.
    delete env.SSH_ASKPASS;
    delete env.SSH_ASKPASS_REQUIRE;
    delete env.YUKI_SSH_ASKPASS;
  }
  return env;
}
