/**
 * The stand-in helper (`fixtures/fake-computer-helper.mjs`) spoken to raw, with no host code in
 * between: for holding what it answers to the lines the real helper's encoder wrote
 * (`computer-wire-golden.test.ts`). Started by `config` under a scratch directory, with the
 * fixture's token, and stopped by its pid when the test is done.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { FAKE_HELPER, QUICK, scratch } from "./computer-fixture";

/** The token the fixture's `auth` line carries. */
export const RAW_TOKEN = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One connection to the helper: what it sends, a line at a time, to whoever waits. */
class Lines {
  readonly #socket: Socket;
  readonly #queued: string[] = [];
  readonly #waiters: ((line: string) => void)[] = [];
  #buffer = "";

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.#buffer += chunk;
      for (;;) {
        const end = this.#buffer.indexOf("\n");
        if (end === -1) {
          return;
        }
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        if (line.trim() === "") {
          continue;
        }
        const waiter = this.#waiters.shift();
        if (waiter === undefined) {
          this.#queued.push(line);
        } else {
          waiter(line);
        }
      }
    });
    socket.on("error", () => undefined);
  }

  write(text: string): void {
    this.#socket.write(text);
  }

  /** The next line, waiting for one if none has come. */
  async next(): Promise<string> {
    const head = this.#queued.shift();
    if (head !== undefined) {
      return head;
    }
    return new Promise<string>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  /** What has come and not been taken yet. */
  get waiting(): readonly string[] {
    return this.#queued;
  }

  close(): void {
    this.#socket.destroy();
  }
}

/** Try the socket once: the connection when it took, null when nothing listens there yet. */
async function trySocket(path: string): Promise<Socket | null> {
  const tried = Promise.withResolvers<Socket | null>();
  const socket = connect(path);
  const settle = (taken: boolean): void => {
    socket.removeAllListeners();
    if (taken) {
      tried.resolve(socket);
    } else {
      socket.destroy();
      tried.resolve(null);
    }
  };
  socket.once("connect", () => {
    settle(true);
  });
  socket.once("error", () => {
    settle(false);
  });
  return tried.promise;
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

export interface RawHelper {
  readonly dir: string;
  /** The lines the helper sent before anything was asked: `ready`, and a notification if any. */
  readonly opening: readonly string[];
  /** One request, and the helper's answer to it, as the line that came and as JSON. */
  ask(
    method: string,
    params: Record<string, unknown>,
  ): Promise<{
    readonly line: string;
    readonly reply: Record<string, unknown>;
  }>;
  /** Ends the connection, signals the helper if it is still up, and waits for it to be gone. */
  stop(): Promise<void>;
}

/**
 * Start the stand-in under a directory of its own. `journal` is put in its action log first, as
 * a helper that died mid-action would have left one.
 */
export async function rawHelper(
  config: Record<string, unknown>,
  journal: readonly Record<string, unknown>[] = [],
): Promise<RawHelper> {
  const dir = scratch();
  const data = join(dir, "helper");
  const token = join(dir, "token");
  const socketPath = join(dir, "helper.sock");
  writeFileSync(token, `${RAW_TOKEN}\n`, { mode: 0o600 });
  if (journal.length > 0) {
    mkdirSync(data, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(data, "actions.jsonl"),
      journal.map((one) => `${JSON.stringify(one)}\n`).join(""),
    );
  }
  const child = spawn(
    process.execPath,
    [
      FAKE_HELPER,
      "--socket",
      socketPath,
      "--token-file",
      token,
      "--data-dir",
      data,
    ],
    {
      env: { ...process.env, YUKI_TEST_HELPER: JSON.stringify(config) },
      stdio: "ignore",
      detached: true,
    },
  );
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
  });
  const gone = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    await exited;
    rmSync(dir, { recursive: true, force: true });
  };

  let socket: Socket | null = null;
  const deadline = Date.now() + QUICK.connectMs;
  while (socket === null) {
    socket = await trySocket(socketPath);
    if (socket === null) {
      if (Date.now() >= deadline) {
        child.kill("SIGKILL");
        await exited;
        rmSync(dir, { recursive: true, force: true });
        throw new Error("the stand-in helper did not listen");
      }
      await sleep(QUICK.retryMs);
    }
  }
  const connection = new Lines(socket);
  connection.write(`{"type":"auth","token":"${RAW_TOKEN}"}\n`);
  const opening: string[] = [await connection.next()];
  // A notification the helper sends on connecting comes right after `ready`.
  await sleep(50);
  opening.push(...connection.waiting);
  let count = 0;
  return {
    dir,
    opening,
    async ask(method, params) {
      const id = `t${String(++count)}`;
      connection.write(`${JSON.stringify({ id, method, params })}\n`);
      for (;;) {
        const line = await connection.next();
        const reply: unknown = JSON.parse(line);
        if (isObject(reply) && reply.id === id) {
          return { line, reply };
        }
      }
    },
    stop: gone,
  };
}
