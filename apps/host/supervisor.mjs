#!/usr/bin/env node
/*
 * The supervisor of the Yuki host: what `pnpm start` runs (`apps/host/package.json`). It starts
 * the host as its child, with the host's output and signals going to the terminal as before, and
 * it is what an update needs to restart the host: a process cannot restart itself, nor see
 * whether the new one holds.
 *
 * It uses nothing of the checkout but this file: only Node's own modules, loaded before the
 * update moves the disk under it. (The update itself is the host's, `src/upgrade/`: git, pnpm
 * and the builds are run by the host while it goes on serving; from the hand-off on they are
 * run from here.)
 *
 * The host is told the supervisor's address and a token in its environment (`YUKI_SUPERVISOR`,
 * `YUKI_SUPERVISOR_TOKEN`; the host reads them once and takes them out again), and sends
 * four things:
 *
 * - `POST /hello { pid }` as it begins: which process the host is;
 * - `POST /ready { commit, port }` once its port is up: what it runs and where;
 * - `POST /restart { id, from, to, root, dataDir, swaps }` as the last step of an update, after
 *   which it stops itself;
 * - `GET /ping`, to know that the supervisor is there before an update is begun.
 *
 * On `/restart`, once the old host is gone, this does the rest and writes it in the status file
 * (`<dataDir>/upgrade-status.json`, the same file the host writes: the fields are the
 * contract's, `UpgradeStatusView`, and two of its own, `owner` and `pid`):
 *
 * 1. `stopping`: the new builds are swapped in (`apps/client/dist`, `apps/remote/dist`: what
 *    the host built into `.upgrade-next` beside the old ones; the old ones are kept in
 *    `.upgrade-prev` until the new host holds).
 * 2. `backing-up`: the database (`VACUUM INTO`, checked), under `<dataDir>/backups/`; the last
 *    three are kept.
 * 3. `restarting`: the new host is started, by pnpm as before (so it has the Node the new
 *    commit asks for), and has two minutes to say it is ready.
 * 4. `verifying`: `/up` answers, the same process goes on answering for five seconds, and the
 *    commit it says it runs is the one the update brought. Then the status is `done`.
 *
 * On failure stop the candidate and check the live database against the backup. Only with
 * an intact, unchanged schema can we put the old builds and commit back, reinstall and start
 * the old host on the live data: `rolled-back`. Otherwise stop at `broken` for manual recovery.
 *
 * While the restart is under way the supervisor holds the signals that would stop it (a Ctrl-C,
 * a terminal closing): until the new host or the old one is back there is nothing to stop
 * without leaving the host down. A stop asked for then is taken after.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

/* ------------------------------------------------------------------ what it is told */

/** How long each thing may take, in milliseconds. A test shortens some by the environment. */
function timings() {
  const over = Number(process.env.YUKI_SUPERVISOR_HOLD_MS);
  const envMs = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const envCount = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  return {
    /** The old host, from the hand-off to its end, before it is made to stop. */
    exitMs: 60_000,
    /** A term it did not hear, before a kill. */
    stopMs: 30_000,
    /** The new host (or the old one, put back), from its start to saying it is ready. */
    readyMs: 120_000,
    /** How long `/up` has to go on answering. */
    holdMs: Number.isFinite(over) && over > 0 ? over : 5000,
    pollMs: 500,
    /** Putting a commit back's dependencies in place. */
    installMs: 900_000,
    /** Anything git is asked here. */
    gitMs: 120_000,
    backups: 3,
    /** Sliding window and max crash count before the circuit breaker gives up. */
    crashWindowMs: envMs("YUKI_SUPERVISOR_CRASH_WINDOW_MS", 60_000),
    crashLimit: envCount("YUKI_SUPERVISOR_CRASH_LIMIT", 3),
    /** Exponential backoff bounds for restarting a crashed host. */
    restartBaseMs: envMs("YUKI_SUPERVISOR_RESTART_BASE_MS", 1000),
    restartMaxMs: envMs("YUKI_SUPERVISOR_RESTART_MAX_MS", 15_000),
    autoRestart: process.env.YUKI_SUPERVISOR_AUTO_RESTART !== "0",
  };
}

const TIME = timings();

/** The names the host and this share (`src/upgrade/index.ts`). */
const NEXT = ".upgrade-next";
const PREV = ".upgrade-prev";
/** What a `.upgrade-prev` holds, that the way back knows what was there. */
const MANIFEST = "yuki-swap.json";
const STATUS_FILE = "upgrade-status.json";

const hostDir = dirname(fileURLToPath(import.meta.url));

/** Where the host keeps everything, as its own flag says; `~/.yuki` as it does by default. */
function dataDirOf(args) {
  const at = args.indexOf("--data-dir");
  if (
    at !== -1 &&
    args[at + 1] !== undefined &&
    !args[at + 1].startsWith("-")
  ) {
    return resolvePath(args[at + 1]);
  }
  const equals = args.find((arg) => arg.startsWith("--data-dir="));
  return equals
    ? resolvePath(equals.slice("--data-dir=".length))
    : join(homedir(), ".yuki");
}

/** pnpm, as this was started by it (`npm_execpath`), or the one on the PATH; a test names its own. */
const pnpm = process.env.YUKI_PNPM || process.env.npm_execpath || "pnpm";

/**
 * pnpm as it is run: the program, the words before pnpm's own, and whether a shell stands
 * between (the same rule as the host's, `upgrade/index.ts`). A pnpm that is a script runs under
 * this Node; a bare name on Windows is a `.cmd`, which only a shell runs.
 */
function pnpmCommand(named) {
  if (/\.[cm]?js$/iu.test(named)) {
    return { program: process.execPath, before: [named], shell: false };
  }
  return {
    program: named,
    before: [],
    shell: process.platform === "win32" && !/[\\/]/u.test(named),
  };
}
const runsPnpm = pnpmCommand(pnpm);

/* ------------------------------------------------------------------ the terminal */

/** A line of this process's own, apart from the host's: told apart by where it comes from. */
function say(line) {
  try {
    process.stdout.write(`yuki supervisor: ${line}\n`);
  } catch {
    // A terminal that went away: nothing is left to tell.
  }
}

// After a hang-up that was held the terminal may be gone: a write to it must not end the update.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => undefined);
}

/* ------------------------------------------------------------------ the status file */

const statusPath = (dataDir) => join(dataDir, STATUS_FILE);

function readStatus(dataDir) {
  try {
    const status = JSON.parse(readFileSync(statusPath(dataDir), "utf8"));
    return typeof status.id === "string" ? status : undefined;
  } catch {
    return undefined;
  }
}

function writeStatus(dataDir, status) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = statusPath(dataDir);
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(status), { mode: 0o600 });
  renameSync(part, path);
}

/** The tail of what was done, as the host's page shows it. */
const LOG_LINES = 200;

/** This process's side of the status of one update: the fields the host left, written on as it goes. */
function statusOf(dataDir) {
  let status = readStatus(dataDir);
  let log = status?.log ?? [];
  let claimed = false;
  const syncAndCanWrite = () => {
    const onDisk = readStatus(dataDir);
    if (onDisk === undefined) {
      return true;
    }
    if (status?.id !== undefined && onDisk.id !== status.id) {
      return false;
    }
    if (!claimed) {
      // Pick up any final lines the host flushed between opening the handle and hand-off.
      if (onDisk.id === status?.id && Array.isArray(onDisk.log)) {
        status = onDisk;
        log = onDisk.log;
      }
      claimed = true;
      return true;
    }
    return onDisk.owner === "supervisor" && onDisk.pid === process.pid;
  };
  return {
    get id() {
      return status?.id;
    },
    phase(phase) {
      if (!syncAndCanWrite()) {
        return;
      }
      status = {
        ...status,
        state: "running",
        phase,
        // A rollback overwrites the phase that failed. Keep it for the progress screen.
        ...(phase === "rolling-back" ? { failedPhase: status.phase } : {}),
        owner: "supervisor",
        pid: process.pid,
        log,
      };
      writeStatus(dataDir, status);
    },
    log(line) {
      if (!syncAndCanWrite()) {
        return;
      }
      log = [...log, line.slice(0, 400)].slice(-LOG_LINES);
      status = { ...status, owner: "supervisor", pid: process.pid, log };
      writeStatus(dataDir, status);
    },
    finish(state, error) {
      if (!syncAndCanWrite()) {
        return;
      }
      status = {
        ...status,
        state,
        finishedAt: Date.now(),
        owner: "supervisor",
        pid: process.pid,
        log,
        ...(error === undefined ? {} : { error }),
      };
      const { busy: _, ...rest } = status;
      writeStatus(dataDir, rest);
    },
  };
}

/* ------------------------------------------------------------------ the database */

/** The database as it is, closed or not, in one file that is checked: `VACUUM INTO`. */
function backupDatabase(dataDir, id) {
  const source = join(dataDir, "yuki.sqlite");
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `yuki-${id}.sqlite`);
  rmSync(path, { force: true });
  // Opened as the host opens it, not read-only: a database left with its write-ahead log by a
  // host that did not stop cleanly is read whole so.
  const db = new DatabaseSync(source);
  try {
    db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  let schema = null;
  try {
    schema = checkedSchema(path);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  for (const old of readdirSync(dir)
    .filter((name) => name.startsWith("yuki-") && name.endsWith(".sqlite"))
    .map((name) => ({
      path: join(dir, name),
      at: statSync(join(dir, name)).mtimeMs,
    }))
    .sort((a, b) => b.at - a.at)
    .slice(TIME.backups)) {
    rmSync(old.path, { force: true });
  }
  return { path, schema };
}

// Migrations can change data without DDL. Compare their IDs and checksums as well as the
// actual definitions, ignoring physical page numbers that VACUUM INTO can change.
function checkedSchema(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get() !== undefined
    ) {
      throw new Error(`database integrity check failed: ${path}`);
    }
    return {
      migrations: db
        .prepare("SELECT id, checksum FROM schema_migration ORDER BY id")
        .all(),
      definitions: db
        .prepare(
          "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
        )
        .all(),
    };
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ the builds */

/** Moves what was built in `dir`'s `${NEXT}` into `dir`, keeping what it replaces in `${PREV}`. */
function swapIn(dir) {
  const next = join(dir, NEXT);
  const prev = join(dir, PREV);
  const names = readdirSync(next).filter((name) => !name.startsWith("."));
  if (names.length === 0) {
    throw new Error(`nothing was built into ${next}`);
  }
  rmSync(prev, { recursive: true, force: true });
  mkdirSync(prev, { recursive: true });
  const kept = [];
  for (const name of names) {
    if (existsSync(join(dir, name))) {
      renameSync(join(dir, name), join(prev, name));
      kept.push(name);
    }
    renameSync(join(next, name), join(dir, name));
  }
  writeFileSync(join(prev, MANIFEST), JSON.stringify({ names, kept }));
  rmSync(next, { recursive: true, force: true });
}

/** Puts back what `swapIn` replaced in `dir`, and takes the new away. Nothing where none was swapped. */
function swapBack(dir) {
  const prev = join(dir, PREV);
  if (!existsSync(join(prev, MANIFEST))) {
    return;
  }
  const { names, kept } = JSON.parse(
    readFileSync(join(prev, MANIFEST), "utf8"),
  );
  for (const name of names) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
  for (const name of kept) {
    renameSync(join(prev, name), join(dir, name));
  }
  rmSync(prev, { recursive: true, force: true });
}

/** Once the new host holds, what it replaced is taken away. */
function swapDone(dir) {
  rmSync(join(dir, PREV), { recursive: true, force: true });
}

/* ------------------------------------------------------------------ programs */

/** A program to its end: killed at `ms`; what it says is given line by line. */
function run(program, args, options) {
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      shell: options.shell === true,
    });
    let held = "";
    const give = (chunk) => {
      held += chunk.toString("utf8");
      const lines = held.split(/\r?\n/u);
      held = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() !== "") options.line?.(line.slice(0, 400));
      }
    };
    child.stdout.on("data", give);
    child.stderr.on("data", give);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.ms);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, error: error.message });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? 128 : 1) });
    });
  });
}

/* ------------------------------------------------------------------ the supervisor */

const token = randomBytes(24).toString("hex");
const authorized = (request) => {
  const given = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
  const wanted = Buffer.from(token);
  const have = Buffer.from(given);
  return have.length === wanted.length && timingSafeEqual(have, wanted);
};

const args = process.argv.slice(2);
const dataDir = dataDirOf(args);

/** The host's process (pnpm's, with the host under it); none while none runs. */
let child;
/** What the host under way said of itself, once it said: its commit and its port. */
let told;
/** The host's own process, as it said at its beginning: what a stop asks, whatever pnpm does with a signal. */
let hostPid;
/** Whether a restart is this process's to see through: the signals that would stop it are held. */
let held = false;
/** The restart under way, from the hand-off to its end. */
let restarting;
let heldSignals = 0;
/** True once an intentional stop signal was requested for this supervisor. */
let stopping = false;
/** Timestamps of unexpected crashes within the circuit-breaker window. */
let crashes = [];
/** Pending backoff timer before respawning a crashed host. */
let respawnTimer;

function sayHeld(name) {
  if (heldSignals++ === 0) {
    say(`a restart is under way: ${name} is held until the host is back`);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Asks the host itself, by the pid it said at its beginning: it stops the same for any signal, and
 * its end can be waited for. Not on Windows, where a signal from another process is no message
 * but an end, and not where the host has not said which process it is.
 */
function askHost(signal) {
  if (process.platform === "win32" || hostPid === undefined) {
    return false;
  }
  try {
    process.kill(hostPid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * The interrupt a stop is: the host is asked itself, and pnpm only where it cannot be. A pnpm
 * that is a script (Corepack's `bin/pnpm.mjs`, which runs the real one under `spawnSync`) ends at
 * a term without a word to the host, and hears no interrupt at all; so pnpm is not to be relied
 * on to hand one on.
 */
function stopSignal() {
  if (askHost("SIGINT")) {
    return;
  }
  if (
    child !== undefined &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    child.kill("SIGINT");
  }
}

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(name, () => {
    if (held) {
      sayHeld(name);
      return;
    }
    stopping = true;
    if (respawnTimer !== undefined) {
      clearTimeout(respawnTimer);
      respawnTimer = undefined;
      process.exit(0);
    }
    // No host and no restart under way: nothing is left to stop, and nothing would end this.
    if (child === undefined) {
      process.exit(0);
    }
    // A signal sent to this process alone (a `kill`, a process manager) is the host's too; one
    // from the terminal reached the foreground group already, and the host hears a second as
    // nothing (pnpm gives each script it runs a group of its own, and hands the signal on).
    // It goes on as an interrupt, whatever it came as (`stopSignal`): the host stops the same
    // for any of the three, and a pnpm asked in the host's place is asked so for the same
    // reason: it waits for a child it interrupted where it leaves one it was told to end.
    stopSignal();
  });
}

function startHost() {
  told = undefined;
  hostPid = undefined;
  // A packaged desktop host has no pnpm: the bundled Node runs the same serve entry.
  const packaged = process.env.YUKI_PACKAGED === "1";
  // No `--` before the host's flags: pnpm gives the script what follows the script's name as it
  // is, and a `--` of its own would be the host's first flag.
  const started = packaged
    ? spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
        cwd: hostDir,
        env: {
          ...process.env,
          YUKI_SUPERVISOR: `http://127.0.0.1:${port}`,
          YUKI_SUPERVISOR_TOKEN: token,
        },
        stdio: "inherit",
      })
    : spawn(runsPnpm.program, [...runsPnpm.before, "run", "serve", ...args], {
        cwd: hostDir,
        env: {
          ...process.env,
          YUKI_SUPERVISOR: `http://127.0.0.1:${port}`,
          YUKI_SUPERVISOR_TOKEN: token,
        },
        stdio: "inherit",
        shell: runsPnpm.shell,
      });
  child = started;
  started.once("error", (error) => {
    say(
      packaged
        ? `could not start the host (${error.message})`
        : `could not start the host (${error.message}): is pnpm installed?`,
    );
    process.exit(1);
  });
  started.once("exit", (code, signal) => {
    child = undefined;
    if (restarting !== undefined) {
      return;
    }
    const status = readStatus(dataDir);
    if (status?.state === "running") {
      say(
        `the host ended during an update (${status.phase}): say "pnpm start" again to run what is on disk, and check for updates once it is up`,
      );
    }
    const exitCode = code ?? (signal === null ? 1 : 128);
    const crashed =
      !stopping &&
      TIME.autoRestart &&
      status?.state !== "running" &&
      (code !== 0 || signal !== null);
    const finish = () => {
      if (!crashed) {
        process.exit(exitCode);
        return;
      }
      const now = Date.now();
      crashes = crashes.filter((at) => now - at < TIME.crashWindowMs);
      crashes.push(now);
      if (crashes.length >= TIME.crashLimit) {
        say(
          `the host crashed ${crashes.length} times within ${Math.max(1, Math.round(TIME.crashWindowMs / 1000))} s (last: ${signal ?? `code ${code}`}): stopping supervisor`,
        );
        process.exit(exitCode);
        return;
      }
      const delay = Math.min(
        TIME.restartBaseMs * 2 ** (crashes.length - 1),
        TIME.restartMaxMs,
      );
      say(
        `the host ended unexpectedly (${signal ?? `code ${code}`}): restarting in ${delay} ms (attempt ${crashes.length}/${TIME.crashLimit - 1})`,
      );
      respawnTimer = setTimeout(() => {
        respawnTimer = undefined;
        if (stopping || restarting !== undefined) {
          return;
        }
        startHost();
      }, delay);
    };
    // 128 and the signal's number, as a shell writes it. A host pnpm left behind (a pnpm that
    // is a script, ended by a signal of its own) is stopped first, and waited for: nothing of
    // the host's outlives this.
    if (hostPid !== undefined && alive(hostPid)) {
      say("pnpm ended and left the host running: stopping it");
      stopHost().then(finish, finish);
      return;
    }
    finish();
  });
  return started;
}

/** `GET /up` on the host's port, once. */
async function up(port) {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/up`, {
      signal: AbortSignal.timeout(2000),
    });
    return answer.ok;
  } catch {
    return false;
  }
}

/** The host started is asked until it says it is ready (its commit and port), or ends, or has had its time. */
function ready(started, ms) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) {
        return;
      }
      finished = true;
      reject(new Error("the host did not say it was ready in time"));
    }, ms);
    started.once("exit", (code, signal) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      reject(
        new Error(
          `the host ended as it started (exit ${code ?? (signal === null ? "?" : signal)})`,
        ),
      );
    });
    const look = setInterval(() => {
      if (told === undefined || finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      clearInterval(look);
      resolve(told);
    }, 20);
  });
}

/**
 * After `/up` stops answering, distinguish a host that exited (closing its socket before the
 * launcher's `exit` event arrives) from one that is still running but stopped answering `/up`.
 */
async function hostEndedAfterProbeFailure(started, pid, graceMs = 250) {
  const gone = () =>
    child === undefined ||
    started.exitCode !== null ||
    started.signalCode !== null ||
    (pid !== undefined && !alive(pid));
  if (gone()) {
    return true;
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ended) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      started.off("exit", onExit);
      resolve(ended);
    };
    const onExit = () => {
      finish(true);
    };
    started.once("exit", onExit);
    const poll = setInterval(() => {
      if (gone()) {
        finish(true);
      }
    }, 20);
    const timer = setTimeout(() => {
      finish(gone());
    }, graceMs);
  });
}

/** Whether the host under way goes on answering `/up` for the hold, as the commit asked for. */
async function verifies(commit) {
  if (told === undefined) {
    return "it never said it was ready";
  }
  if (told.commit !== commit) {
    return `it says it runs ${short(told.commit)} and not ${short(commit)}`;
  }
  const until = Date.now() + TIME.holdMs;
  for (;;) {
    const started = child;
    const pid = hostPid;
    if (started === undefined || (pid !== undefined && !alive(pid))) {
      return "it ended as it was checked";
    }
    if (!(await up(told.port))) {
      return (await hostEndedAfterProbeFailure(started, pid))
        ? "it ended as it was checked"
        : "it stopped answering /up";
    }
    if (Date.now() >= until) {
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, TIME.pollMs);
    });
  }
}

/**
 * Stops the host under way and waits for its end: the host is asked, and pnpm with it, and what
 * is not gone in time is killed. It is the host's end that is waited for, not pnpm's alone: a
 * pnpm that is a script ends at once and leaves the host, which would else go on holding the port
 * and the database while they are given back.
 */
function stopHost() {
  const started = child;
  const pid = hostPid;
  const gone = () =>
    (started === undefined ||
      started.exitCode !== null ||
      started.signalCode !== null) &&
    (pid === undefined || !alive(pid));
  return new Promise((resolve) => {
    if (gone()) {
      resolve();
      return;
    }
    askHost("SIGTERM");
    started?.kill("SIGTERM");
    const until = Date.now() + TIME.stopMs;
    let killed = false;
    const look = setInterval(() => {
      if (gone()) {
        clearInterval(look);
        resolve();
        return;
      }
      if (killed || Date.now() < until) {
        return;
      }
      killed = true;
      say("the host did not stop when asked: ending it");
      askHost("SIGKILL");
      started?.kill("SIGKILL");
    }, 100);
  });
}

/**
 * The old host's end after the hand-off: its own, or made. pnpm ends with the host, and is what
 * is waited on first (so a host that goes on is given its time before it is made to stop); the
 * host's end is made sure of after, as a pnpm that is a script can end first and leave it.
 */
async function awaitOldHost() {
  const started = child;
  if (started && started.exitCode === null && started.signalCode === null) {
    await new Promise((resolve) => {
      const finished = () => {
        clearTimeout(timer);
        started.off("exit", finished);
        resolve();
      };
      const timer = setTimeout(() => {
        if (child === started) {
          say("the old host did not stop for the restart: stopping it");
        }
        finished();
      }, TIME.exitMs);
      timer.unref();
      started.once("exit", finished);
    });
    if (child !== started && child !== undefined) {
      return;
    }
  }
  await stopHost();
}

const short = (commit) => (commit ?? "").slice(0, 7);

/** What the way back could not do, for a person: the commit, the backup, and the commands. */
function tellHowBack(request, backup, why) {
  say("");
  say(
    "THE HOST IS DOWN. The update did not hold, and putting the old commit back failed too.",
  );
  say(`  what failed: ${why}`);
  say(`  the old commit: ${request.from}`);
  say(
    `  the database from before the update: ${backup ?? "(none was made: the database was not touched)"}`,
  );
  if (backup) {
    say(
      "  Keep the live database and its WAL. Reconcile newer writes and verify schema compatibility before restarting the old host.",
    );
    return;
  }
  say("  to put it back by hand, in the checkout:");
  say(`    git reset --keep ${request.from}`);
  say("    pnpm install --frozen-lockfile");
  say("    pnpm start");
  say("");
}

/** Everything after the hand-off: the swap, the backup, the new host and its check, and the way back. */
async function restart(request) {
  const status = statusOf(request.dataDir);
  const log = (line) => {
    say(line);
    status.log(line);
  };
  const dataDir = request.dataDir;
  let backup;
  let swapped = false;
  let startedNew = false;
  let why;
  held = true;
  // One `try` round the whole of it, the way back included: the signals are held for as long as
  // the host is between two of itself, and let go however this ends (a successful update used
  // to return past the `finally` and hold them for good).
  try {
    try {
      log(
        `update ${short(request.from)} to ${short(request.to)}: the host stopped`,
      );
      status.phase("stopping");
      for (const dir of request.swaps) {
        swapIn(dir);
        swapped = true;
      }
      log("the new builds are in place");
      status.phase("backing-up");
      backup = backupDatabase(dataDir, request.id);
      log(`the database is backed up in ${backup.path}`);
      status.phase("restarting");
      const started = startHost();
      startedNew = true;
      await ready(started, TIME.readyMs);
      status.phase("verifying");
      why = await verifies(request.to);
      if (why !== undefined) {
        throw new Error(why);
      }
      for (const dir of request.swaps) {
        swapDone(dir);
      }
      status.finish("done");
      log(`update done: Yuki is on ${short(request.to)}`);
      return;
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      // A new host that did not come up or did not hold is said so, where it is read (the page
      // and the terminal).
      why = startedNew ? `the new host did not hold: ${said}` : said;
    }
    // The way back.
    try {
      log(`${why}; going back to ${short(request.from)}`);
      status.phase("rolling-back");
      await stopHost();
      // The candidate can accept writes before /ready. Never rewind the database or switch
      // the checkout to an older writer until the live database has been checked.
      if (
        startedNew &&
        !isDeepStrictEqual(
          checkedSchema(join(dataDir, "yuki.sqlite")),
          backup.schema,
        )
      ) {
        throw new Error(
          "database schema or migration history changed; refusing automatic downgrade",
        );
      }
      if (swapped) {
        for (const dir of request.swaps) {
          swapBack(dir);
        }
      }
      const back = await run("git", ["reset", "--keep", request.from], {
        cwd: request.root,
        ms: TIME.gitMs,
      });
      if (back.code !== 0) {
        throw new Error(
          `git could not put the checkout back on ${short(request.from)} (exit ${back.code}${back.error ? `: ${back.error}` : ""})`,
        );
      }
      const installed = await run(
        runsPnpm.program,
        [...runsPnpm.before, "install", "--frozen-lockfile"],
        {
          cwd: request.root,
          ms: TIME.installMs,
          env: { CI: "true" },
          line: (line) => {
            log(`  ${line}`);
          },
          shell: runsPnpm.shell,
        },
      );
      if (installed.code !== 0) {
        throw new Error(
          `the dependencies of ${short(request.from)} were not installed again (exit ${installed.code})`,
        );
      }
      log(
        `the checkout is back on ${short(request.from)}; starting the old host with the live data`,
      );
      const started = startHost();
      await ready(started, TIME.readyMs);
      const wrong = await verifies(request.from);
      if (wrong !== undefined) {
        throw new Error(`the old host did not hold either: ${wrong}`);
      }
      status.finish(
        "rolled-back",
        `${why}; the checkout is back on ${short(request.from)} with the live data`,
      );
      log(`update went back: Yuki is on ${short(request.from)} again`);
    } catch (error) {
      const also = error instanceof Error ? error.message : String(error);
      const failure = `${why}; and going back failed: ${also}`;
      status.finish("broken", failure);
      tellHowBack(request, backup?.path, failure);
    }
  } finally {
    held = false;
    restarting = undefined;
    // A stop asked for while the restart was under way is taken now.
    if (heldSignals > 0) {
      say("taking the stop asked for during the restart");
      heldSignals = 0;
      stopping = true;
      stopSignal();
    }
  }
}

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://supervisor").pathname;
  if (!authorized(request)) {
    response.writeHead(403).end();
    return;
  }
  if (request.method === "GET" && path === "/ping") {
    response.writeHead(204).end();
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  let body = "";
  for await (const part of request) {
    body += part;
  }
  let said;
  try {
    said = JSON.parse(body);
  } catch {
    response.writeHead(400).end();
    return;
  }
  if (path === "/hello") {
    // Which process the host is, said as it began: what a stop asks.
    if (Number.isInteger(said?.pid) && said.pid > 0) {
      hostPid = said.pid;
    }
    response.writeHead(204).end();
    return;
  }
  if (path === "/ready") {
    told = said;
    response.writeHead(204).end();
    return;
  }
  if (path === "/restart") {
    if (restarting !== undefined) {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "a restart is already under way" }));
      return;
    }
    if (
      typeof said?.id !== "string" ||
      typeof said.from !== "string" ||
      typeof said.to !== "string" ||
      typeof said.root !== "string" ||
      typeof said.dataDir !== "string" ||
      !Array.isArray(said.swaps)
    ) {
      response.writeHead(400).end();
      return;
    }
    restarting = said;
    held = true;
    // From here the status is this process's to write: should it be killed, the next start
    // reads a status nobody is doing.
    statusOf(said.dataDir).phase("stopping");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    say(
      `update ${short(said.from)} to ${short(said.to)} asked for: waiting for the host to stop`,
    );
    // The old host stops itself; this goes on from its end.
    restarting.promise = awaitOldHost().then(() => restart(said));
    return;
  }
  response.writeHead(404).end();
});

const port = await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", () => {
    resolve(server.address().port);
  });
});

startHost();
