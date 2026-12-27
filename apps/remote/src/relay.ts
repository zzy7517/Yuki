/*
 * `connect`: the relay each connection of the host runs. The host starts it over ssh
 * (`ssh <host> <node> <this file> connect`, in the session of the kept connection); its stdin
 * and stdout are the SSH channel, and it copies bytes both ways between them and the daemon's
 * Unix socket. It prints the sentinel line first, once the daemon has taken the socket, so the
 * host can tell a live relay from the noise a login script prints and from a machine where no
 * daemon is running.
 *
 * Backpressure holds both ways: a write that would block pauses the side it reads from until
 * the write's `drain`, so the relay never holds more than the socket buffers in flight.
 *
 * It owns nothing. When the SSH channel closes (stdin's end, stdout's error, a signal) it goes,
 * and the daemon and every session stay as they were. Those ends are watched for; and, in case
 * none of them comes (a channel left half open, a daemon whose socket is open but whose process
 * is gone), a guard looks each second at what would make the relay an orphan: its ssh session
 * gone (its parent is not the one it had), the daemon's process gone, or nothing heard from the
 * daemon for a minute. Any of them ends it.
 *
 * It is the small entry of the program: it imports the framing and nothing of oar, and runs
 * in a few milliseconds where the daemon's start reads the login shell.
 */
import { createConnection, type Socket } from "node:net";
import {
  encodeFrame,
  FrameType,
  SENTINEL,
  SENTINEL_REFUSED,
} from "@yuki/remote-protocol";
import { paths, ownProcess, safeRead, type Paths } from "./self";

interface RelayOptions {
  readonly paths?: Paths;
  /** How long to wait for the daemon's socket. */
  readonly timeoutMs?: number;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  /**
   * The guard against an orphan relay: how often it looks, and how long the daemon may say
   * nothing (it speaks at least every keepalive). False leaves the relay to the ends alone.
   */
  readonly guard?:
    | { readonly intervalMs?: number; readonly silentMs?: number }
    | false;
}

/** How often the guard looks, and the silence it takes for a daemon gone. */
const GUARD_MS = 1000;
const SILENT_MS = 60_000;

/** The pid the daemon's pid file names, when it names one; null when there is none to read. */
function daemonPid(at: Paths): number | null {
  const first = safeRead(at.pidFile).trim().split(/\s+/u)[0];
  return /^\d+$/u.test(first ?? "") ? Number(first) : null;
}

/** Whether a process is living (another user's is, as far as this one can tell). */
const living = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What the relay ended in. */
type RelayEnd =
  | { readonly why: "stdin ended"; readonly code: 0 }
  | { readonly why: "daemon closed"; readonly code: 0 }
  | { readonly why: string; readonly code: 1 }
  | { readonly why: string; readonly code: 2 };

export async function runRelay(options: RelayOptions = {}): Promise<RelayEnd> {
  const socketPath = (options.paths ?? paths()).socket;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const attempt = createConnection(socketPath);
      const timer = setTimeout(() => {
        attempt.destroy();
        reject(
          Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" }),
        );
      }, options.timeoutMs ?? 10_000);
      attempt.once("connect", () => {
        clearTimeout(timer);
        resolve(attempt);
      });
      attempt.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const why =
      code === "ENOENT" || code === "ECONNREFUSED"
        ? `no-daemon ${String(code)}`
        : `socket ${String(code ?? (error as Error).message)}`;
    await writeOut(output, `${SENTINEL_REFUSED} ${why}\n`);
    return { why: `refused: ${why}`, code: 2 };
  }

  const ended = Promise.withResolvers<RelayEnd>();
  let settled = false;
  const end = (result: RelayEnd): void => {
    if (settled) {
      return;
    }
    settled = true;
    ended.resolve(result);
  };
  // The sentinel goes out first, after the daemon took the socket.
  output.write(SENTINEL);
  // Who is on the other end of the socket, for the daemon's log: its own count, as a frame.
  const own = ownProcess();
  const hello = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "client.hello",
      params: {
        kind: "relay",
        pid: own.pid,
        ppid: own.ppid,
        session: own.session,
      },
    }),
    "utf8",
  );
  socket.write(encodeFrame(FrameType.Handshake, 1, 0, hello));

  socket.on("data", (chunk: Buffer) => {
    if (!output.write(chunk)) {
      socket.pause();
    }
  });
  input.on("data", (chunk: Buffer) => {
    if (!socket.write(chunk)) {
      input.pause();
    }
  });
  output.on("drain", () => {
    socket.resume();
  });
  socket.on("drain", () => {
    input.resume();
  });
  socket.on("end", () => {
    output.end();
    end({ why: "daemon closed", code: 0 });
  });
  socket.on("close", () => {
    output.end();
    end({ why: "daemon closed", code: 0 });
  });
  socket.on("error", (error) => {
    output.end();
    end({ why: `socket error: ${error.message}`, code: 1 });
  });
  input.on("end", () => {
    // The host closed its side (ssh is gone): nothing more comes; this side ends too.
    socket.end();
    end({ why: "stdin ended", code: 0 });
  });
  input.on("error", () => {
    socket.destroy();
    end({ why: "stdin error", code: 1 });
  });
  // The guard: what is watched above is watched here again, in case the ends never come.
  const guard = options.guard === false ? undefined : (options.guard ?? {});
  const daemon = daemonPid(options.paths ?? paths());
  let heard = Date.now();
  socket.on("data", () => {
    heard = Date.now();
  });
  const watch =
    guard === undefined
      ? undefined
      : setInterval(() => {
          if (settled) {
            return;
          }
          const silentMs = guard.silentMs ?? SILENT_MS;
          const sshGone =
            (options.input === undefined || process.stdin === options.input) &&
            own.ppid !== null &&
            process.ppid !== own.ppid;
          const daemonGone = daemon !== null && !living(daemon);
          const silent = Date.now() - heard > silentMs;
          if (!sshGone && !daemonGone && !silent) {
            return;
          }
          output.end();
          socket.destroy();
          end({
            why: sshGone
              ? "the ssh session is gone"
              : daemonGone
                ? "the daemon is gone"
                : `nothing heard from the daemon for ${Math.round(silentMs / 1000)} s`,
            code: 1,
          });
        }, guard?.intervalMs ?? GUARD_MS);
  watch?.unref();
  void ended.promise.then(() => {
    if (watch !== undefined) {
      clearInterval(watch);
    }
  });
  output.on("error", () => {
    // EPIPE: ssh is gone and nobody reads what the daemon sends.
    socket.destroy();
    end({ why: "stdout error: the SSH channel is gone", code: 1 });
  });
  return ended.promise;
}

async function writeOut(
  stream: NodeJS.WritableStream,
  text: string,
): Promise<void> {
  await new Promise<void>((resolve) => {
    stream.write(text, () => {
      resolve();
    });
  });
  stream.end();
}
