import { execFile } from "node:child_process";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@yuki/json";
import {
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
  VERSION_BUILD_RE,
  type Frame,
} from "@yuki/remote-protocol";
import type { DaemonInstance, DaemonEnd } from "./daemon-settings";
import { sweepJournals } from "./records";

/** Whether a process is there to be signalled (it is, or it is somebody else's: either way alive). */
function living(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === "EPERM";
  }
}

/**
 * What the process of a pid was run as, where the system says (Linux, in `/proc`; elsewhere, as
 * macOS, with `ps`): its command line. Null where it does not say.
 */
async function commandLineOf(pid: number): Promise<string | null> {
  const fromProc = await readFile(`/proc/${pid}/cmdline`, "utf8").then(
    (text) => text.split("\0").join(" "),
    () => null,
  );
  if (fromProc !== null) {
    return fromProc;
  }
  return new Promise<string | null>((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

/** A build of this program where the host puts them on the machine (`versions/<hash>.cjs`). */
const A_BUILD = VERSION_BUILD_RE;
/** This process's own program file, as a daemon of this program is named in a command line. */
const OWN_FILE = basename(process.argv[1] ?? "");

/** Whether a command line is that of a daemon of this program: this build's file, or another build's. */
const ofThisProgram = (line: string): boolean =>
  A_BUILD.test(line) || (OWN_FILE !== "" && line.includes(OWN_FILE));

/** What another daemon on this socket says of itself, or null when there is none. */
async function whoIsThere(
  socketPath: string,
): Promise<Record<string, unknown> | null> {
  const socket = createConnection(socketPath);
  const answer = new Promise<Record<string, unknown> | null>((resolve) => {
    const decoder = new FrameDecoder();
    let done = false;
    const finish = (value: Record<string, unknown> | null): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish(null);
    }, 2000);
    socket.once("connect", () => {
      socket.write(
        encodeJson(
          { jsonrpc: "2.0", id: 1, method: "hello", params: {} },
          1,
          0,
        ),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      let frames: Frame[] = [];
      try {
        frames = decodeAllFrames(decoder, chunk);
      } catch {
        finish(null);
        return;
      }
      for (const frame of frames) {
        if (frame.type !== FrameType.Regular) {
          continue;
        }
        try {
          const message = parseJson(frame.payload);
          if (
            !("method" in message) &&
            message.id === 1 &&
            isRecord(message.result)
          ) {
            finish(message.result);
          }
        } catch {
          // Not an answer.
        }
      }
    });
    socket.once("error", () => {
      finish(null);
    });
    socket.once("end", () => {
      finish(null);
    });
  });
  try {
    return await answer;
  } finally {
    socket.destroy();
  }
}

async function checkAddress(
  instance: DaemonInstance,
): Promise<DaemonEnd | undefined> {
  const { at, isNamedPipe, writeLog: log } = instance;
  // One daemon for a user and a protocol: one that is already listening is left to it.
  const other = await whoIsThere(at.socket);
  if (other !== null) {
    await log(
      "daemon",
      "another daemon is listening on this socket: leaving it to it",
      {
        pid: other.pid,
        sha256: other.sha256,
      },
    );
    return { code: 0, why: "another daemon is listening" };
  }
  const pidKept = await readFile(at.pidFile, "utf8").catch(() => "");
  const [pidWord] = pidKept.split(" ");
  const pid = Number(pidWord);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && living(pid)) {
    // After a restart of the machine the number may be another process's: the file is then one a
    // daemon that died left, and is no daemon's word to leave the socket to. It is refused only
    // where the process is a daemon of this program, or where the system does not say what it is.
    const run = await commandLineOf(pid);
    if (run === null || ofThisProgram(run)) {
      await log(
        "daemon",
        "refusing to start: the pid file names a living process",
        { pidFile: at.pidFile, pid },
      );
      return { code: 3, why: `the pid file names a living process (${pid})` };
    }
    await log(
      "daemon",
      "the pid file names a process that is no daemon of this program: one left behind, and replaced",
      { pidFile: at.pidFile, pid, run: run.slice(0, 200) },
    );
  }
  // A socket file left by a daemon that died: nothing answers on it (named pipes on Windows are not filesystem paths).
  if (!isNamedPipe) {
    await rm(at.socket, { force: true }).catch(() => {});
  }
  return undefined;
}

/**
 * Nobody can take another daemon's files between checking its PID and listening.
 * This empty, per-socket SQLite file only supplies an OS lock. It has no tables or
 * application state, and a crash releases it without leaving a stale lock to steal.
 */
export async function startExclusive(
  instance: DaemonInstance,
  start: (instance: DaemonInstance) => Promise<{ ended: Promise<DaemonEnd> }>,
): Promise<DaemonEnd | { ended: Promise<DaemonEnd> }> {
  const lock = new DatabaseSync(`${instance.at.pidFile}.startup`);
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (!isRecord(error) || error.errcode !== 5) {
        throw error;
      }
      const why = "another daemon is starting";
      await instance.writeLog("daemon", why);
      return { code: 0, why };
    }
    const unavailable = await checkAddress(instance);
    if (unavailable) {
      return unavailable;
    }
    const running = await start(instance);
    return running;
  } finally {
    lock.close();
  }
}

export async function takeAway(instance: DaemonInstance): Promise<void> {
  const { at, pidText, isNamedPipe } = instance;
  const kept = await readFile(at.pidFile, "utf8").catch(() => "");
  if (kept !== pidText) {
    return;
  }
  await rm(at.pidFile, { force: true }).catch(() => {});
  if (!isNamedPipe) {
    await rm(at.socket, { force: true }).catch(() => {});
  }
}

export async function listen(
  instance: DaemonInstance,
  server: Server,
): Promise<void> {
  const { at, pidText, isNamedPipe, writeLog, startedAt } = instance;
  // The pid file before the socket can be connected to: a relay reads it once, as it connects,
  // and ends when the process it names is gone; one a dead daemon left names that daemon still.
  await writeFile(at.pidFile, pidText, { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(at.socket, () => {
        // No other daemon can still own these journals. Run inside the listen callback
        // before resolving so accepted connections and startup waiters never observe
        // stale journals left behind by a previous daemon.
        sweepJournals(at.journal);
        resolve();
      });
    });
  } catch (error) {
    // Not a daemon's word after all. The socket is left: a listen refused may have found one there.
    const kept = await readFile(at.pidFile, "utf8").catch(() => "");
    if (kept === pidText) {
      await rm(at.pidFile, { force: true }).catch(() => {});
    }
    throw error;
  }
  if (!isNamedPipe) {
    await chmod(at.socket, 0o600).catch(() => {});
  }
  await writeLog("daemon", "listening", {
    pid: process.pid,
    socket: at.socket,
    pidFile: at.pidFile,
    startupMs: Date.now() - startedAt,
  });
}
