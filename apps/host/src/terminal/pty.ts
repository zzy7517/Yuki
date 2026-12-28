/**
 * A pseudo-terminal running one program on this machine.
 *
 * Node has no PTY of its own. Backends are tried in this order:
 *
 * - The opt-in Linux x64 Blood helper, using the same pipes as Python.
 *
 * - `node-pty`, when it can be loaded (`createRequire`): it ships prebuilt binaries for macOS
 *   and Windows, and a source build elsewhere. Nothing here installs it; a deployment that has
 *   it uses it.
 * - a small Python helper (`PYTHON_HELPER` below), run as `python3 -c …`: `pty.fork` gives the
 *   program a real controlling terminal, and the helper proxies bytes between it and this
 *   process over pipes. This is what a Linux machine without a C compiler uses; it needs
 *   `python3` on the PATH, nothing else.
 *
 * Where none is available, `openPty` throws and the host does not declare the terminal ops at
 * all (`ptyBackend`), so the client draws no terminal entry.
 *
 * The helper's protocol: stdin carries the user's keys to the program, stdout carries the
 * program's output back, and fd 3 carries control lines from this process, one JSON object per
 * line — `{"resize": [cols, rows]}` (the helper sets the window size; the kernel then sends
 * SIGWINCH to the foreground process group, which is how `ssh -tt` learns to tell the remote
 * side) and `{"close": true}` (hang up: close the master, wait a moment, kill the program's
 * group). When this process goes away the pipes close and the helper takes the program down
 * with it. The helper exits with the program's status.
 */
import { nativeBinary } from "@yuki/native";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import process from "node:process";

export interface LivePty {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  /** End the program. A second call does nothing. */
  kill: () => void;
}

export interface OpenPty {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (text: string) => void;
  /** The program has gone. `code` is its exit status, or null when there is none. */
  onExit: (code: number | null) => void;
}

/** How long a killed program is given to die on the hangup before it is killed outright. */
const KILL_MS = 1000;
/** How long this process waits for the helper itself before killing it. */
const HELPER_KILL_MS = KILL_MS + 1500;

/** `node-pty`'s `spawn`, the one thing used of it. */
type NodePtySpawn = (
  file: string,
  args: string[],
  options: {
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    env?: Record<string, string>;
  },
) => {
  onData: (listener: (data: string) => void) => void;
  onExit: (listener: (event: { exitCode: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
};

let nodePty: NodePtySpawn | null | undefined;

/** `node-pty`'s spawn, null when it cannot be loaded, undefined when not asked yet. */
function loadNodePty(): NodePtySpawn | null {
  if (nodePty !== undefined) {
    return nodePty;
  }
  try {
    nodePty = (
      createRequire(import.meta.url)("node-pty") as { spawn: NodePtySpawn }
    ).spawn;
  } catch {
    nodePty = null;
  }
  return nodePty;
}

/** The python to run the helper with, null when none answers, undefined when not asked yet. */
let python: string | null | undefined;

/**
 * The python3 (or python) that can run the helper, proved by running it once. The probe is
 * cached: a host asks it at startup and again at most on the first terminal.
 */
export function findPython(): string | null {
  if (python !== undefined) {
    return python;
  }
  python = null;
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(
      candidate,
      ["-c", "import pty, fcntl, json, select, struct, termios"],
      { timeout: 10_000, stdio: "ignore" },
    );
    if (probe.status === 0 && !probe.error) {
      python = candidate;
      break;
    }
  }
  return python;
}

/** Whether this machine can open a PTY at all: what the terminal ops are declared on.
 *  Keep the selection order in sync with openPty. */
export function ptyBackend(): boolean {
  return (
    nativeBinary("pty") !== undefined ||
    loadNodePty() !== null ||
    (process.platform !== "win32" && findPython() !== null)
  );
}

export function openPty(input: OpenPty): LivePty {
  const native = nativeBinary("pty");
  if (native !== undefined) {
    return openPipePty(input, native, []);
  }
  const spawn1 = loadNodePty();
  if (spawn1 !== null) {
    return openNodePty(input, spawn1);
  }
  const interpreter = findPython();
  if (interpreter !== null && process.platform !== "win32") {
    return openPipePty(input, interpreter, ["-c", PYTHON_HELPER]);
  }
  throw new Error(
    "this machine cannot open a terminal: neither node-pty nor python3 is available",
  );
}

function openNodePty(input: OpenPty, spawn1: NodePtySpawn): LivePty {
  let killed = false;
  const pty = spawn1(input.file, input.args, {
    name: "xterm-256color",
    cols: input.cols,
    rows: input.rows,
    cwd: input.cwd,
    env: input.env,
  });
  pty.onData((data) => {
    if (data !== "") {
      input.onData(data);
    }
  });
  pty.onExit(({ exitCode }) => {
    input.onExit(typeof exitCode === "number" ? exitCode : null);
  });
  return {
    write(data) {
      if (!killed) {
        pty.write(data);
      }
    },
    resize(cols, rows) {
      if (!killed) {
        pty.resize(cols, rows);
      }
    },
    kill() {
      if (killed) {
        return;
      }
      killed = true;
      pty.kill();
    },
  };
}

/**
 * The Python helper, as one program string run with `python3 -c`. Kept here rather than in a
 * file of its own so that however the host is packaged — a checkout, a bundle — the helper
 * comes with it, and no temporary file is written to run it.
 *
 * argv after the source: the program and its args. Environment: `PTY_CWD`, `PTY_COLS`,
 * `PTY_ROWS` say where and how big; they are stripped before the program is exec'd. Stdio:
 * stdin is keys in, stdout is output out, fd 3 is the control line channel. The child of
 * `pty.fork` has the slave as its controlling terminal on fds 0–2, so a program that asks for
 * a word on `/dev/tty` (ssh with a password) is answered in the terminal itself.
 */
export const PYTHON_HELPER = String.raw`
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios

POLL = 65536

def winsize(cols, rows):
    return struct.pack("HHHH", rows, cols, 0, 0)

def main():
    args = sys.argv[1:]
    if not args:
        os.write(2, b"usage: helper <file> [args...]\n")
        return 2
    cwd = os.environ.get("PTY_CWD") or None
    cols = int(os.environ.get("PTY_COLS") or "80")
    rows = int(os.environ.get("PTY_ROWS") or "24")
    env = {k: v for k, v in os.environ.items() if not k.startswith("PTY_")}

    # The control pipe (fd 3) is this helper's alone: mark it close-on-exec so the program
    # pty.fork() execs does not inherit it (libuv clears CLOEXEC on the stdio fds it dups, and
    # PEP 446 only governs fds Python itself creates). A program holding the read end could
    # consume resize and close messages meant for the helper.
    try:
        os.set_inheritable(3, False)
    except OSError:
        pass

    pid, master = pty.fork()
    if pid == 0:
        try:
            if cwd:
                os.chdir(cwd)
            fcntl.ioctl(0, termios.TIOCSWINSZ, winsize(cols, rows))
            os.execvpe(args[0], args, env)
        except BaseException as error:
            os.write(2, ("could not start %s: %s\r\n" % (args[0], error)).encode())
            os._exit(127)

    control = 3
    buf = b""
    closing = False
    status = None

    def reap(block):
        nonlocal status
        while status is None:
            try:
                done, sts = os.waitpid(pid, 0 if block else os.WNOHANG)
            except ChildProcessError:
                status = 0
                return
            if done == 0:
                return
            status = sts
            if not block:
                return

    def session_pids():
        me = os.getpid()
        found = []
        if os.path.isdir("/proc"):
            try:
                entries = os.listdir("/proc")
            except OSError:
                entries = []
            for name in entries:
                if not name.isdigit():
                    continue
                p = int(name)
                if p == me:
                    continue
                try:
                    with open("/proc/%d/stat" % p, "rb") as fh:
                        raw = fh.read()
                except OSError:
                    continue
                end = raw.rfind(b")")
                if end < 0:
                    continue
                fields = raw[end + 2:].split()
                if len(fields) < 4 or fields[0] == b"Z":
                    continue
                if int(fields[3]) == pid:
                    found.append(p)
            return found
        try:
            out = subprocess.check_output(
                ["ps", "-axo", "pid=,stat="],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=2,
            )
        except Exception:
            return found
        for line in out.splitlines():
            parts = line.split()
            if len(parts) < 2 or not parts[0].isdigit() or "Z" in parts[1]:
                continue
            p = int(parts[0])
            if p == me:
                continue
            try:
                if os.getsid(p) == pid:
                    found.append(p)
            except OSError:
                continue
        return found

    def signal_session(sig):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        for p in session_pids():
            try:
                os.kill(p, sig)
            except (ProcessLookupError, PermissionError):
                pass

    def shutdown():
        try:
            os.close(master)
        except OSError:
            pass
        signal_session(signal.SIGHUP)
        for _ in range(20):
            reap(False)
            if status is not None and not session_pids():
                return
            select.select([], [], [], 0.05)
        signal_session(signal.SIGKILL)
        reap(True)

    try:
        while True:
            if status is not None or closing:
                break
            try:
                readable, _, _ = select.select([master, 0, control], [], [], 0.1)
            except (OSError, ValueError):
                break
            if master in readable:
                try:
                    data = os.read(master, POLL)
                except OSError:
                    data = b""
                if data:
                    os.write(1, data)
                else:
                    reap(False)
                    if status is not None:
                        break
            if 0 in readable:
                try:
                    data = os.read(0, POLL)
                except OSError:
                    data = b""
                if not data:
                    shutdown()
                    break
                try:
                    os.write(master, data)
                except OSError:
                    pass
            if control in readable:
                try:
                    chunk = os.read(control, POLL)
                except OSError:
                    chunk = b""
                if not chunk:
                    shutdown()
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        message = json.loads(line.decode("utf8", "replace"))
                    except ValueError:
                        continue
                    if "resize" in message:
                        c, r = message["resize"]
                        try:
                            fcntl.ioctl(master, termios.TIOCSWINSZ, winsize(int(c), int(r)))
                        except OSError:
                            pass
                    if message.get("close"):
                        closing = True
                        shutdown()
                        break
                if closing:
                    break
            reap(False)
    except BrokenPipeError:
        shutdown()
    finally:
        try:
            os.close(master)
        except OSError:
            pass

    reap(True)
    if status is None:
        return 1
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1

sys.exit(main())
`;

function openPipePty(
  input: OpenPty,
  command: string,
  prefix: string[],
): LivePty {
  let killed = false;
  let exited = false;
  const decoder = new TextDecoder();
  const child: ChildProcess = spawn(
    command,
    [...prefix, input.file, ...input.args],
    {
      env: {
        ...input.env,
        PTY_CWD: input.cwd,
        PTY_COLS: String(input.cols),
        PTY_ROWS: String(input.rows),
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      // Its own process group: the backstop below stops the whole group, and the helper's own
      // child sits in a session of its own either way.
      detached: process.platform !== "win32",
    },
  );
  const control = child.stdio[3];
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (
    control === null ||
    control === undefined ||
    !("write" in control) ||
    stdin === null ||
    stdout === null
  ) {
    child.kill("SIGKILL");
    throw new Error("this machine cannot open a terminal");
  }
  // A pipe that closes under a write is not an error to crash on: the program is gone.
  stdin.on("error", () => undefined);
  control.on("error", () => undefined);
  // The helper's own stderr is drained so a full pipe can never block it, and kept: a helper
  // that crashes says why in the terminal instead of closing silently.
  const stderr = child.stderr;
  let helperSaid = "";
  stderr?.on("data", (chunk: Buffer) => {
    helperSaid = (helperSaid + chunk.toString("utf8")).slice(-4096);
  });
  stdout.on("data", (chunk: Buffer) => {
    const text = decoder.decode(chunk, { stream: true });
    if (text !== "") {
      input.onData(text);
    }
  });
  let code: number | null = null;
  let stdoutEnded = false;
  let delivered = false;
  const deliver = (): void => {
    // Once: the error, end and exit handlers can each arrive, and only the last may deliver.
    if (delivered || !exited || !stdoutEnded) {
      return;
    }
    delivered = true;
    const rest = decoder.decode();
    if (rest !== "") {
      input.onData(rest);
    }
    if (helperSaid !== "") {
      input.onData(helperSaid);
    }
    input.onExit(code);
  };
  stdout.on("end", () => {
    stdoutEnded = true;
    deliver();
  });
  child.on("exit", (status, signal) => {
    exited = true;
    const number =
      signal === null
        ? null
        : (osConstants.signals[signal as keyof typeof osConstants.signals] ??
          null);
    code = status ?? (number === null ? null : 128 + number);
    deliver();
  });
  child.on("error", () => {
    // The helper itself could not be started: say the program is gone.
    if (exited) {
      return;
    }
    exited = true;
    stdoutEnded = true;
    code = null;
    deliver();
  });
  const send = (message: unknown): void => {
    if (killed || exited) {
      return;
    }
    try {
      control.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Gone.
    }
  };
  return {
    write(data) {
      if (killed || data === "") {
        return;
      }
      try {
        stdin.write(data);
      } catch {
        // Gone.
      }
    },
    resize(cols, rows) {
      send({ resize: [cols, rows] });
    },
    kill() {
      if (killed || exited) {
        return;
      }
      // Ask the helper to hang up before the flag goes up: `send` answers nothing once
      // `killed` is set, so the close message must go first. The helper closes the master
      // (SIGHUP to the program), waits `KILL_MS`, then kills the program's group. This process
      // keeps a backstop for a helper that is itself stuck; killing it closes the master all
      // the same.
      send({ close: true });
      killed = true;
      try {
        stdin.end();
      } catch {
        // Gone.
      }
      const timer = setTimeout(() => {
        try {
          if (child.pid !== undefined) {
            process.kill(-child.pid, "SIGKILL");
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }, HELPER_KILL_MS);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
      });
    },
  };
}
