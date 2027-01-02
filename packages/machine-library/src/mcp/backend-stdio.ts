import { isRecord } from "@yuki/json";
import {
  McpError,
  CALL_MS,
  LIST_MS,
  helloOf,
  initializeParams,
  resultOf,
  protocolFailure,
  listTools,
  type Backend,
  type RemoteTool,
  type Hello,
  type Rpc,
} from "./backend-protocol";
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { FrameReader, encodeFrame } from "./frame";

/** How much of a server's error stream is kept, to say why it stopped. */
const TAIL = 2000;
const ANSI_SEQUENCE = new RegExp(
  String.raw`${String.fromCodePoint(27)}\[[0-9;]*[A-Za-z]`,
  "gu",
);

/** The last lines of a server's error stream, without colour codes: at most three. */
function lastLines(tail: string | undefined): string | undefined {
  if (tail === undefined) {
    return undefined;
  }
  const plain = tail.replaceAll(ANSI_SEQUENCE, "");
  const lines = plain
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length === 0 ? undefined : lines.slice(-3).join("\n");
}

export interface McpChild {
  stdin: Writable;
  stdout: Readable;
  /** What the server writes to its error stream: kept for why it stopped. */
  stderr?: Readable | undefined;
  kill(): void;
  /** `problem` is the system's code when it could not be started at all (`ENOENT`). */
  onExit(cb: (code: number | null, problem?: string) => void): void;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export type Spawner = (spec: SpawnSpec) => McpChild;

export function spawnProcess(spec: SpawnSpec): McpChild {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => {
      child.kill("SIGTERM");
    },
    onExit: (cb) => {
      // One of the two: a process that could not start gives `error` and no `exit`.
      let said = false;
      child.once("error", (error) => {
        if (said) {
          return;
        }
        said = true;
        cb(
          null,
          "code" in error && typeof error.code === "string"
            ? error.code
            : "error",
        );
      });
      child.once("exit", (code) => {
        if (said) {
          return;
        }
        said = true;
        cb(code);
      });
    },
  };
}

export class StdioBackend implements Backend {
  readonly #reader = new FrameReader();
  readonly #waiters = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  #next = 1;
  #tools: RemoteTool[] | undefined;
  #listing: Promise<RemoteTool[]> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #dead = false;
  #hello: Hello | undefined;
  #tail = "";
  #gone: (() => void) | undefined;

  constructor(
    private readonly child: McpChild,
    private readonly command: string,
  ) {
    child.stdout.on("data", (chunk: Buffer) => {
      let messages: unknown[] = [];
      try {
        messages = this.#reader.push(chunk);
      } catch {
        // Let go of while it still runs, it is stopped too: nothing more is sent to it, and the
        // next call starts a new one.
        if (!this.#dead) {
          this.child.kill();
        }
        this.#fail(
          new McpError("protocol", "the server's answer was not JSON"),
        );
        return;
      }
      for (const message of messages) {
        if (!isRecord(message)) {
          if (!this.#dead) {
            this.child.kill();
          }
          this.#fail(protocolFailure());
          return;
        }
        this.#on(message);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#tail = (this.#tail + chunk.toString("utf8")).slice(-TAIL);
    });
    // A server that went away refuses what is written to it; its going away is what is said.
    child.stdin.on("error", () => {});
    child.onExit((code, problem) => {
      const exited = code ?? undefined;
      const tail = lastLines(this.#tail);
      this.#fail(
        problem === "ENOENT"
          ? new McpError("notfound", `${this.command} is not on the PATH`)
          : new McpError(
              "exited",
              code === null
                ? "the MCP server could not start"
                : "the MCP server stopped",
              {
                ...(exited !== undefined ? { code: exited } : {}),
                ...(tail !== undefined ? { tail } : {}),
              },
            ),
      );
    });
  }

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    this.#listing ??= this.#loadTools();
    const pending = this.#listing;
    try {
      return await pending;
    } catch (error) {
      if (this.#listing === pending) {
        this.#listing = undefined;
      }
      throw error;
    }
  }

  async #loadTools(): Promise<RemoteTool[]> {
    this.#hello = helloOf(
      await this.#request("initialize", initializeParams()),
    );
    this.#notify("notifications/initialized");
    this.#tools = await listTools(async (params) => {
      const resolved = await this.#request("tools/list", params);
      return resolved;
    });
    return this.#tools;
  }

  async hello(): Promise<Hello> {
    await this.list();
    return this.#hello ?? { name: null, version: null, instructions: null };
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const reply = await this.#request("tools/call", { name, arguments: args });
    return reply;
  }

  stop(): void {
    this.#dead = true;
    this.child.kill();
    this.#fail(new McpError("stopped", "the MCP server stopped"));
  }

  #notify(method: string): void {
    if (this.#dead) {
      return;
    }
    this.child.stdin.write(encodeFrame({ jsonrpc: "2.0", method }));
  }

  async #request(method: string, params: unknown): Promise<unknown> {
    const previous = this.#queue;
    const slot = Promise.withResolvers<void>();
    this.#queue = slot.promise;
    try {
      await previous;
      return await this.#once(method, params);
    } finally {
      slot.resolve();
    }
  }

  async #once(method: string, params: unknown): Promise<unknown> {
    if (this.#dead) {
      throw new McpError("stopped", "the MCP server stopped");
    }
    const id = this.#next++;
    const limit = method === "tools/list" ? LIST_MS : CALL_MS;
    const reply = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        reject(
          new McpError(
            "timeout",
            `no answer to ${method} in ${limit / 1000}s`,
            {
              step: method,
              waited: limit,
            },
          ),
        );
      }, limit);
      timer.unref();
      this.#waiters.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.child.stdin.write(
          encodeFrame({ jsonrpc: "2.0", id, method, params }),
        );
      } catch (error) {
        this.#waiters.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return reply;
  }

  #on(message: Rpc): void {
    if (typeof message.id !== "number" && typeof message.id !== "string") {
      return;
    }
    const waiter = this.#waiters.get(Number(message.id));
    if (waiter === undefined) {
      return;
    }
    this.#waiters.delete(Number(message.id));
    try {
      waiter.resolve(resultOf(message));
    } catch (error) {
      waiter.reject(error instanceof McpError ? error : protocolFailure());
    }
  }

  /** The server is gone: nothing more is sent to it, and every request waiting is refused. */
  #fail(error: Error): void {
    const first = !this.#dead;
    this.#dead = true;
    for (const waiter of this.#waiters.values()) {
      waiter.reject(error);
    }
    this.#waiters.clear();
    // It went away by itself: the pool is told, so the next call starts it again.
    if (first && !(error instanceof McpError && error.why === "stopped")) {
      this.#gone?.();
    }
  }

  onGone(cb: () => void): void {
    this.#gone = cb;
  }
}
