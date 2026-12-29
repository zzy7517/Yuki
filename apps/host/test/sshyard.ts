/*
 * The yard of the SSH tests (`ssh.test.ts`, `ssh-connection.test.ts`, `ssh-remote.test.ts`): a
 * fake `ssh` and a host started with it, on a scratch directory.
 *
 * The fake `ssh` writes down the arguments it is given, runs the remote command with this
 * machine's `sh` in a directory that stands for the host (so the scripts are run as they are
 * written, fence and quoting included, with the command's stdio the fake's own: what the host
 * sends a command arrives, and what streams streams), and fails, asks for a word, brings a master
 * up and drops it as a plan tells it to. A command over the master ends when the master does, as
 * the real one's does. The repositories on the "host" are real git, in a temporary directory; the
 * user's own `~/.ssh` is never read: the host is given a config directory of the test's own.
 *
 * Yuki's remote program, put on the "host" by a connection, runs there for real: a daemon of
 * this machine's under the scratch home, started by the scripts as on any machine. `close` ends
 * it after the host is stopped, so that nothing of a test's is left running.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  ProjectResults,
  SshConnection,
  SshConnectionStatus,
  SshCredentialPrompt,
  SshFailureKind,
  SshHostResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleOf, type RemoteBundle } from "../src/ssh/deploy";
import { type NodeOptions, sha256Of } from "../src/ssh/node-runtime";
import type { Timings } from "../src/ssh/connection-policy";
import {
  section,
  until,
  type WorldOptions,
  CLAUDE,
  registryOf,
  World,
} from "./world";

export const checkoutBundle = bundleOf(
  join(import.meta.dirname, "..", "..", ".."),
);

export function scratchDirectory(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A checkout of the test's own, whose build (`scripts/remote.mjs`) is scripted: while a file
 * `no-room` is in its root it fails as one does when the disk is full, and after that it puts the
 * build of this checkout under its own `apps/remote/dist` with a meta of the real one's shape
 * (naming the files from the checkout's root).
 */
export function checkoutWhoseBuildFailsFirst() {
  const root = scratchDirectory("yuki-build-root-");
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "no-room"), "");
  const built = join(import.meta.dirname, "..", "..", "remote", "dist");
  writeFileSync(
    join(root, "scripts", "remote.mjs"),
    `import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, "no-room"))) {
  process.stderr.write("node:fs: ENOSPC: no space left on device, write '\\n");
  process.exit(1);
}
const from = ${JSON.stringify(built)};
const dist = join(root, "apps", "remote", "dist");
mkdirSync(dist, { recursive: true });
const put = (name) => {
  copyFileSync(join(from, name), join(dist, name));
  return { file: relative(root, join(dist, name)), sha256: createHash("sha256").update(readFileSync(join(dist, name))).digest("hex") };
};
const program = put("yuki-remote.cjs");
const relay = put("yuki-remote-relay.cjs");
writeFileSync(join(dist, "yuki-remote.meta.json"), JSON.stringify({ inputs: { "scripts/remote.mjs": createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex") }, file: program.file, sha256: program.sha256, relay }, null, 2) + "\\n");
console.log(program.file + ": sha256 " + program.sha256);
`,
  );
  return {
    bundle: bundleOf(root),
    /** Room is made on this computer: the build goes from now on. */
    roomMade: () => {
      rmSync(join(root, "no-room"));
    },
    close: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Another build of the program, as a later one of the host's is sent: the build of this checkout
 * first, then the same program with one line more (another hash, the same ways), for a daemon of
 * the one build to be met by a connection with the other.
 */
export async function anotherBuild() {
  const first = await checkoutBundle();
  const dir = scratchDirectory("yuki-build-");
  const program = join(dir, "yuki-remote.cjs");
  writeFileSync(
    program,
    `${readFileSync(first.program, "utf8")}\n// another build of the same program\n`,
  );
  const another: RemoteBundle = {
    program,
    relay: first.relay,
    sha256: sha256Of(program),
    relaySha256: first.relaySha256,
  };
  let sent = 0;
  return {
    first,
    another,
    /** What a connection is given to put there: the first build once, the other ever after. */
    bundle: async (): Promise<RemoteBundle> => (sent++ === 0 ? first : another),
    close: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A path as a regular expression matches it literally. */
export const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** What an ssh was told of asking, through its environment. */
export interface Told {
  askpass: string | null;
  require: string | null;
  display: string | null;
  socket: string | null;
}

/** What the fake `ssh` does, as a test tells it; it is read before every call, and by a master as it runs. */
export interface Plan {
  /** Printed on stdout before the command's own output: a login banner. */
  banner?: string;
  /** Fail the next `times` connections with these words and this status. */
  fail?: { stderr: string; code: number; times: number };
  /** What `ssh -G` prints, `{alias}` being the alias it was asked of; `configError` makes it fail instead. */
  config?: string;
  configError?: string;
  /** How long `ssh -G` does nothing, in milliseconds. */
  configSleep?: number;
  /** How long a connection does nothing, in milliseconds, before it asks or answers: a host that is slow to answer. */
  sleep?: number;
  /** Say more than a command may. */
  flood?: boolean;
  /** Printed instead of running the command: what a host says of itself, as a test writes it, fence included. */
  says?: string;
  /**
   * ssh needs a word, as it does for a password or an encrypted key: it asks the helper it was
   * told of, as the real one does. `question` is what it asks (a password's by default); `wrong`
   * has the host refuse the word it was given.
   */
  ask?: { question?: string; wrong?: boolean };
  /** `-O check` never says a master is up. */
  checkFails?: boolean;
  /**
   * The PATH the commands run with, instead of this machine's: a directory of the test's with the
   * tools it wants the "host" to have (and no node, for one that has none).
   */
  path?: string;
  /**
   * The `SHELL` the commands run with, as the machine's login shell: a script of the test's that
   * takes `-l` and `-c` and does what a login shell there would (put a Node on its PATH, or not).
   * Without it the probe falls back to this machine's `/bin/sh -l`, which reads this computer's
   * own profiles.
   */
  shell?: string;
  /**
   * A command given its input (a file being put on the "host") is given only this many bytes of
   * it, then an end: a transfer cut clean, as one is when the connection goes under it and the
   * far side sees the end of what came before the error.
   */
  truncate?: number;
}

/** How long things wait in a test: the ladder and the rest of `Timings`, short. */
export const SHORT: Timings = {
  ladder: [20, 30, 50, 50, 60, 60, 70, 80, 90],
  stableMs: 150,
  askMs: 400,
  pollMs: 10,
  readyMs: 2000,
};

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

/**
 * The fake `ssh`, its plan, and the directory the user's config is read from. It stands for the
 * four ways the host runs ssh: `ssh -G`; a command in one connection (the second phase's), which
 * may ask the helper for a word first; a master (`-N`), which comes up after what it is told to
 * do and stays up, as a socket file, until the host takes it away or a test drops it; and a
 * command over that master, and `-O check`, which work only while the socket is.
 */
function fake(programDir: string, home: string) {
  const log = join(programDir, "calls.log");
  const plan = join(programDir, "plan.json");
  const times = join(programDir, "times.log");
  const asked = join(programDir, "asked.log");
  const dropFile = join(programDir, "drop.json");
  const configDir = join(programDir, "ssh-of-the-user");
  mkdirSync(configDir, { recursive: true });
  const program = join(programDir, "ssh");
  writeFileSync(
    program,
    `#!${process.execPath}
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
const LOG = ${JSON.stringify(log)}, PLAN = ${JSON.stringify(plan)}, TIMES = ${JSON.stringify(times)}, ASKED = ${JSON.stringify(asked)}, DROP = ${JSON.stringify(dropFile)}, HOME_DIR = ${JSON.stringify(home)};
const args = process.argv.slice(2);
const plan = () => { try { return JSON.parse(readFileSync(PLAN, "utf8")); } catch { return {}; } };
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const after = (flag) => args.at(args.indexOf(flag) + 1);
const control = args.find((one) => one.startsWith("ControlPath="))?.slice("ControlPath=".length) ?? (args.includes("-S") ? after("-S") : undefined);
const noSocket = \`Control socket connect(\${control}): No such file or directory\\n\`;
/** Asks the helper ssh was told of, as ssh does when it needs a word: the word, or null when it was declined (or when there is no helper, as in batch mode, where nothing is asked). */
const ask = (told) => {
  const helper = process.env.SSH_ASKPASS;
  if (told === undefined || helper === undefined) return null;
  const question = told.question ?? "lab@127.0.0.1's password: ";
  const run = spawnSync(helper, [question], { encoding: "utf8", env: process.env });
  appendFileSync(ASKED, JSON.stringify({ question, status: run.status, stdout: run.stdout, socket: process.env.YUKI_SSH_ASKPASS ?? null }) + "\\n");
  return run.status === 0 ? run.stdout.replace(/\\n$/, "") : null;
};
/** What a connection says when the word it was given did not do. */
const refused = () => { process.stderr.write("lab@127.0.0.1: Permission denied (publickey,password).\\n"); process.exit(255); };
/**
 * What the plan says of a command: to fail, to say, or to run the command with this machine's sh
 * in a group of its own, the command's stdio this process's own (what is given its input arrives;
 * the remote program's relay streams). It is ended when the master is ("dies").
 */
const command = async (p, over, dies) => {
  if (over && p.sleep) wait(p.sleep);
  if (p.flood) process.stdout.write("x".repeat(2 * 1024 * 1024));
  if (p.fail && p.fail.times > 0) {
    p.fail.times -= 1;
    writeFileSync(PLAN, JSON.stringify(p));
    process.stderr.write(p.fail.stderr);
    process.exitCode = p.fail.code;
    return;
  }
  if (p.says !== undefined) {
    process.stdout.write(p.says);
    return;
  }
  const env = { HOME: HOME_DIR, PATH: p.path ?? process.env.PATH, LANG: "C", ...(p.shell === undefined ? {} : { SHELL: p.shell }) };
  const cut = p.truncate === undefined ? undefined : Math.max(0, p.truncate);
  const run = spawn("sh", ["-c", args.at(-1)], { cwd: HOME_DIR, env, stdio: cut === undefined ? "inherit" : ["pipe", "inherit", "inherit"], detached: true });
  if (cut !== undefined) {
    // The first bytes of what is given, then an end of it: as a connection that goes under a transfer leaves it on the far side.
    let left = cut;
    process.stdin.on("data", (chunk) => {
      if (left <= 0) return;
      const take = Math.min(left, chunk.length);
      run.stdin.write(chunk.subarray(0, take));
      left -= take;
      if (left <= 0) { run.stdin.end(); process.stdin.destroy(); }
    });
    process.stdin.on("end", () => run.stdin.end());
    process.stdin.resume();
  }
  let overAndOut = false;
  const watch = dies ? setInterval(() => { if (!existsSync(control)) { overAndOut = true; try { process.kill(-run.pid, "SIGKILL"); } catch {} } }, 20) : undefined;
  const code = await new Promise((resolve) => run.on("close", (code) => resolve(code)));
  if (watch) clearInterval(watch);
  process.exitCode = overAndOut ? 255 : (code ?? 1);
};
const main = async () => {
  // What the call was given, and told of asking, in one line written at once: a test reads each ssh's own, whatever the order they began in.
  const told = { askpass: process.env.SSH_ASKPASS ?? null, require: process.env.SSH_ASKPASS_REQUIRE ?? null, display: process.env.DISPLAY ?? null, socket: process.env.YUKI_SSH_ASKPASS ?? null };
  appendFileSync(LOG, JSON.stringify({ args, told }) + "\\n");
  const p = plan();
  if (args.includes("-G")) {
    // When each \`ssh -G\` began and ended: a test reads how many were asked at once.
    appendFileSync(TIMES, "s " + Date.now() + "\\n");
    if (p.configSleep) wait(p.configSleep);
    appendFileSync(TIMES, "e " + Date.now() + "\\n");
    process.stderr.write(p.configError ?? "");
    process.stdout.write((p.config ?? "").replaceAll("{alias}", args.at(-1)));
    process.exitCode = p.configError ? 255 : 0;
    return;
  }
  if (args.includes("-O")) {
    if (after("-O") === "exit") {
      // The master is asked to go over its socket, as a host asks one a host before it left: it goes,
      // and its socket with it. One that is not there says so, as the real one does.
      if (!existsSync(control)) { process.stderr.write(noSocket); process.exitCode = 255; }
      else {
        try { process.kill(Number(readFileSync(control, "utf8")), "SIGTERM"); } catch {}
        unlinkSync(control);
        process.stdout.write("Exit request sent.\\n");
      }
    }
    // Whether the master is up ('check'): it is while its socket is.
    else if (existsSync(control) && p.checkFails !== true) process.stdout.write("Master running (pid=1)\\n");
    else { process.stderr.write(noSocket); process.exitCode = 255; }
  } else if (args.includes("-N")) {
    // The master of a kept connection: up after what it is told to do first, and up until its
    // socket goes or it is dropped.
    if (p.sleep) wait(p.sleep);
    if (p.fail && p.fail.times > 0) {
      p.fail.times -= 1; writeFileSync(PLAN, JSON.stringify(p));
      process.stderr.write(p.fail.stderr); process.exit(p.fail.code);
    }
    if (p.ask !== undefined) { const word = ask(p.ask); if (word === null || p.ask.wrong === true) refused(); }
    writeFileSync(control, String(process.pid));
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {
      if (!existsSync(control)) process.exit(0);
      if (!existsSync(DROP)) return;
      const how = JSON.parse(readFileSync(DROP, "utf8"));
      unlinkSync(DROP);
      process.stderr.write(how.stderr ?? "");
      process.exit(how.code ?? 255);
    }, 20);
  } else if (args.includes("ControlMaster=no")) {
    // A command over the master: only while the master is, and ended when it goes.
    if (existsSync(control)) await command(p, true, true);
    else { process.stderr.write(noSocket); process.exitCode = 255; }
  } else {
    // One command in one connection, as the second phase ran them; it may need a word first.
    if (p.banner) process.stdout.write(p.banner);
    if (p.sleep) wait(p.sleep);
    if (p.ask !== undefined) { const word = ask(p.ask); if (word === null || p.ask.wrong === true) refused(); }
    await command(p, false, false);
  }
};
await main();
`,
  );
  chmodSync(program, 0o755);
  writeFileSync(plan, "{}");
  /** What each call was given and told: its arguments, and of asking (a `-G` is told nothing: it connects to none). */
  const callsOf = (): { args: string[]; told: Told }[] => {
    try {
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; told: Told });
    } catch {
      return [];
    }
  };
  /** The lines of a log, each one JSON; nothing, when there is none. */
  const lines = (path: string): Record<string, unknown>[] => {
    try {
      return readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  /** The connections so far, by what they were given: every call that was not `ssh -G`. */
  const connections = (): string[][] =>
    callsOf()
      .map((one) => one.args)
      .filter((one) => !one.includes("-G"));
  const withArgs = (...flags: string[]): string[][] =>
    connections().filter((one) => flags.every((flag) => one.includes(flag)));
  return {
    program,
    configDir,
    /** The arguments of every call, as ssh was given them. */
    calls: (): string[][] => callsOf().map((one) => one.args),
    /** The connections so far: every call that was not `ssh -G`. */
    connections,
    /** The masters started (`-N`). */
    masters: () => withArgs("-N"),
    /** The `ssh -O check` asked. */
    checks: () => withArgs("-O"),
    /** The commands run over a master (`ControlMaster=no`). */
    over: () => withArgs("ControlMaster=no"),
    /** The commands run in one connection of their own. */
    alone: (): string[][] =>
      connections().filter(
        (one) =>
          !one.includes("-N") &&
          !one.includes("-O") &&
          !one.includes("ControlMaster=no"),
      ),
    /** How many `ssh -G` were ever under way at once, at the most. */
    mostAskedAtOnce: (): number => {
      let now = 0;
      let most = 0;
      try {
        for (const line of readFileSync(times, "utf8").split("\n")) {
          if (line.startsWith("s ")) {
            now += 1;
          }
          if (line.startsWith("e ")) {
            now -= 1;
          }
          most = Math.max(most, now);
        }
      } catch {
        // Asked of nothing.
      }
      return most;
    },
    /** What each connection was told of asking, in the order of `connections`: the helper, and the socket that is its own. */
    told: (): Told[] =>
      callsOf()
        .filter((one) => !one.args.includes("-G"))
        .map((one) => one.told),
    /** What the helper was asked and what it answered, in order. */
    asked: (): {
      question: string;
      status: number | null;
      stdout: string;
      socket: string | null;
    }[] => lines(asked) as never,
    /** The master on `socket`: up while its socket is and its process lives. */
    masterUp: (socket: string): boolean => {
      try {
        process.kill(Number(readFileSync(socket, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    },
    /** Have every master that is up end as a dropped connection does. */
    drop: (
      stderr = "Connection to lab closed by remote host.\n",
      code = 255,
    ) => {
      writeFileSync(dropFile, JSON.stringify({ stderr, code }));
    },
    /** What the fake does from now on. */
    plan(next: Plan): void {
      writeFileSync(plan, JSON.stringify(next));
    },
  };
}

/** A repository with one commit on `main`. */
export function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}

/** A home on the "host": a repository with a subdirectory, a plain folder, a hidden one, one with a space in its name, and a file. */
export function usual(home: string): void {
  repository(join(home, "repo"));
  mkdirSync(join(home, "repo", "packages", "ui"), { recursive: true });
  mkdirSync(join(home, "srv", "site"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });
  mkdirSync(join(home, "my docs"), { recursive: true });
  writeFileSync(join(home, "notes.txt"), "not a directory\n");
}

/** A connection that failed as ssh says it does, by kind: OpenSSH's own words. */
export const FAILURES: Record<SshFailureKind, string> = {
  "host-key":
    "No ED25519 host key is known for [127.0.0.1]:2222 and you have requested strict checking.\nHost key verification failed.\n",
  auth: "lab@127.0.0.1: Permission denied (publickey).\n",
  refused: "ssh: connect to host 127.0.0.1 port 2223: Connection refused\n",
  "host-name":
    "ssh: Could not resolve hostname nope.invalid: Name or service not known\n",
  unreachable: "ssh: connect to host 10.9.8.7 port 22: No route to host\n",
  timeout: "ssh: connect to host 10.9.8.7 port 22: Connection timed out\n",
  other: "kex_exchange_identification: Connection closed by remote host\n",
};

/** What the script prints before its answer. */
export const FENCE = "@@yuki@@";

/** A host on a scratch directory with the fake `ssh`, and a yard that stands for the computer it reaches. */
export async function yard(
  options: {
    runs?: boolean;
    config?: string;
    /** How long a command on the host has; the short time of a test unless a test says a host is only slow. */
    runMs?: number;
    /** How long all the `ssh -G` of one call may take together; a test gives less. */
    resolveMs?: number;
    /** The time the SSH hosts read; a test moves it. */
    now?: () => number;
    /** How long the connections wait, on top of `SHORT`. */
    timings?: Partial<Timings>;
    /** How long the remote program's daemon waits for work before it ends. */
    idleMs?: number;
    retainBytes?: number;
    /** How long a session with nothing under way stays open there with no host connected (ten minutes, as the host starts it). */
    unattendedMs?: number;
    /** Grace window to hold MCP calls while the host reconnects. */
    mcpHoldMs?: number;
    /** How the Node brought to a machine is fetched and kept; a test scripts it. */
    node?: NodeOptions;
    /** Custom local runtimes for the host; defaults to `CLAUDE`. */
    runtimes?: WorldOptions["runtimes"];
    /** What is sent as the program: left out, the build of this checkout; a test gives another build. */
    bundle?: () => Promise<RemoteBundle>;
  } = {},
  make: (home: string) => void = () => undefined,
) {
  const dir = scratchDirectory("yuki-ssh-");
  const home = join(dir, "the-host", "home");
  mkdirSync(home, { recursive: true });
  make(home);
  const ssh = fake(join(dir, "program"), home);
  writeFileSync(join(ssh.configDir, "config"), options.config ?? "");
  mkdirSync(join(ssh.configDir, "conf.d"), { recursive: true });
  writeFileSync(
    join(ssh.configDir, "conf.d", "one"),
    "Host included\n  HostName inc.example\n  Port 2200\n",
  );
  const starting: WorldOptions = {
    runtimes: options.runtimes ?? registryOf(CLAUDE),
    taskRuns: options.runs ?? false,
    ssh: {
      program: ssh.program,
      // A config file of the test's own, so that nothing of the user's is reached: the fake reads
      // no `known_hosts` at all.
      args: ["-F", join(ssh.configDir, "config")],
      configDir: ssh.configDir,
      runMs: options.runMs ?? 1500,
      ...(options.resolveMs === undefined
        ? {}
        : { resolveMs: options.resolveMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      timings: { ...SHORT, ...options.timings },
      // The remote program is put on the "host" for real, with a daemon that asks no login shell
      // (this machine's would be read) and is asked often whether it is up.
      remote: {
        daemonArgs: [
          "--no-login-shell",
          ...(options.retainBytes !== undefined && Boolean(options.retainBytes)
            ? ["--retain-bytes", String(options.retainBytes)]
            : []),
          "--idle-ms",
          String(options.idleMs ?? 60_000),
          ...(options.unattendedMs === undefined
            ? []
            : ["--unattended-ms", String(options.unattendedMs)]),
          ...(options.mcpHoldMs === undefined
            ? []
            : ["--mcp-hold-ms", String(options.mcpHoldMs)]),
          // A session of a test's runs the scripted CLI, never a real one.
          "--with-runtimes",
          join(
            import.meta.dirname,
            "..",
            "..",
            "remote",
            "test",
            "fixtures",
            "scripted-runtime.cjs",
          ),
        ],
        pollMs: 20,
        startMs: 15_000,
        remote: {
          sentinelMs: 5000,
          keepaliveMs: 200,
          timeoutMs: 3000,
          requestMs: 10_000,
        },
        ...(options.node === undefined ? {} : { node: options.node }),
        ...(options.bundle === undefined ? {} : { bundle: options.bundle }),
      },
    },
  };
  const world = await World.start(starting);
  await world.follow("sshHosts");
  /** `~` in the config is under the directory the config is in. */
  const userHome = join(ssh.configDir, "..");
  /**
   * Another host, started where the first kept everything (the first is to be halted first, with
   * `World.halt`, which leaves the directory): a start after a stop.
   */
  const worlds: World[] = [world];
  const again = async (): Promise<World> => {
    const next = await World.start({ ...starting, dataDir: world.dataDir });
    await next.follow("sshHosts");
    worlds.push(next);
    return next;
  };
  const add = (args: Record<string, unknown>) =>
    world.call<SshHostResults["add"]>("sshHosts", "add", args);
  /** The lab, as most tests reach it. */
  const lab = (args: Record<string, unknown> = {}) =>
    add({ host: "lab", port: 2222, username: "lab", ...args });
  const test = (hostId: string) =>
    world.call<SshHostResults["test"]>("sshHosts", "test", { hostId });
  const addProject = (machineId: string, path: string, name?: string) =>
    world.call<ProjectResults["add"]>("projects", "add", {
      machineId,
      path,
      ...(name === undefined ? {} : { name }),
    });
  /** Ask for the connection to be kept up; it returns at once. */
  const connect = (hostId: string) =>
    world.call<SshHostResults["connect"]>("sshHosts", "connect", { hostId });
  const disconnect = (hostId: string) =>
    world.call<SshHostResults["disconnect"]>("sshHosts", "disconnect", {
      hostId,
    });
  const submit = (promptId: string, value: string | null) =>
    world.call<SshHostResults["submit"]>("sshHosts", "submit", {
      promptId,
      value,
    });
  const details = (hostId: string) =>
    world.call<SshHostResults["details"]>("sshHosts", "details", { hostId });
  /** The connection of a host as the page holds it. */
  const connection = (hostId: string): SshConnection | undefined =>
    world.sshHosts().find((one) => one.id === hostId)?.connection;
  /** The word ssh is waiting for, as the page holds it. */
  const prompt = (): SshCredentialPrompt | null | undefined =>
    section<SshCredentialPrompt | null | undefined>(
      world.client,
      "sshHosts",
      "prompt",
    );
  /** Wait until the host's connection is in a status, and give it. */
  const standing = async (
    hostId: string,
    status: SshConnectionStatus,
  ): Promise<SshConnection> => {
    try {
      await until(
        () => connection(hostId)?.status === status,
        `the connection to be ${status}`,
      );
    } catch (error) {
      const report = await details(hostId);
      // Startup failures can precede the socket and the daemon's own logging.
      const output = join(home, ".yuki-remote", "logs", "daemon.out");
      const diagnostic = existsSync(output)
        ? readFileSync(output, "utf8").slice(-3000)
        : "";
      throw new Error(
        `Expected SSH status ${status}, received ${connection(hostId)?.status}\n${report.log}\n${diagnostic}`,
        { cause: error },
      );
    }
    return expectPresent(connection(hostId));
  };
  /** The remote program put on the "host" by a connection, if a test left it running: ended, as a daemon ends. */
  const stopDaemon = async (): Promise<void> => {
    const pidFile = join(home, ".yuki-remote", "run", "agent-1.pid");
    // Nothing was ever put there: no daemon to stop. Something was, and no pid file is there
    // yet: a daemon the host was starting as the test ended writes one a moment after it is up.
    if (!existsSync(join(home, ".yuki-remote"))) {
      return;
    }
    for (
      const end = Date.now() + 3000;
      !existsSync(pidFile) && Date.now() < end;
    ) {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    if (!existsSync(pidFile)) {
      return;
    }
    const pid = Number(readFileSync(pidFile, "utf8").split(" ")[0]);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      let living = true;
      try {
        process.kill(pid, 0);
      } catch {
        living = false;
      }
      if (!living) {
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone.
    }
  };
  const close = async () => {
    // Every host started here, the one a test moved to with `again` too: its connection to the
    // "host" would else outlive the test.
    for (const one of worlds) {
      await one.stop();
    }
    await stopDaemon();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    home,
    ssh,
    world,
    again,
    /** What every host of the yard is started with, a data directory aside (`child-host.ts`). */
    starting,
    /** The lab as `sshHosts.add` takes it. */
    labHost: { host: "lab", port: 2222, username: "lab" },
    userHome,
    add,
    lab,
    test,
    addProject,
    connect,
    disconnect,
    submit,
    details,
    connection,
    prompt,
    standing,
    stopDaemon,
    close,
  };
}
