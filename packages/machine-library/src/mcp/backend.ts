/**
 * One running MCP server. A stdio command is one process for every agent that shares it, started
 * in the host's directory (a direct command is not here: the session starts that one itself, in
 * its project). A URL is one client a row. Ten minutes after the last call, it is stopped; the
 * next call starts it again. Switching a server off, or deleting it, stops it at once.
 */
import { homedir } from "node:os";
import { backendKey, type Catalog, type McpRow } from "./catalog";
import type { OAuth } from "./oauth";

import { StdioBackend, type Spawner } from "./backend-stdio";
import { HttpBackend } from "./backend-http";
import { McpError, type Backend } from "./backend-protocol";

export {
  McpError as McpFailure,
  type Backend,
  type McpWhy,
  type RemoteTool,
  type Hello,
} from "./backend-protocol";
export {
  spawnProcess,
  type McpChild,
  type Spawner,
  type SpawnSpec,
} from "./backend-stdio";
/** How long a backend nobody calls is kept. The next call starts it again. */
export const IDLE_MS = 10 * 60 * 1000;

export interface Clock {
  wait(ms: number, fn: () => void): { cancel(): void };
}

export const systemClock: Clock = {
  wait(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return {
      cancel: () => {
        clearTimeout(timer);
      },
    };
  },
};

/** A single pool entry spans startup, active calls and idle time. All three can be stopped. */
class HeldBackend {
  #users = 0;
  #stopped = false;
  #timer: { cancel(): void } | undefined;
  #ready: Promise<unknown> | undefined;

  constructor(
    private readonly backend: Backend,
    private readonly remove: () => void,
    private readonly options: { clock: Clock; idleMs: number },
  ) {
    backend.onGone?.(() => {
      this.#release();
    });
  }

  async use<T>(
    initialize: boolean,
    run: (backend: Backend) => Promise<T>,
  ): Promise<T> {
    this.#users++;
    this.#timer?.cancel();
    this.#timer = undefined;
    try {
      if (initialize) {
        try {
          this.#ready ??= this.backend.list();
          await this.#ready;
        } catch (error) {
          this.stop();
          throw error;
        }
      }
      if (this.#stopped) {
        throw new McpError("stopped", "the MCP server stopped");
      }
      return await run(this.backend);
    } finally {
      this.#users--;
      if (!this.#stopped && this.#users === 0) {
        this.#timer = this.options.clock.wait(this.options.idleMs, () => {
          this.stop();
        });
      }
    }
  }

  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#release();
    this.backend.stop();
  }
  #release(): void {
    this.#stopped = true;
    this.#timer?.cancel();
    this.remove();
  }
}

/**
 * The backends the router is holding. `use` starts one when the call needs it and resets its
 * idle clock. `retain` stops any whose server is no longer on.
 */
export class BackendPool {
  readonly #live = new Map<string, HeldBackend>();
  constructor(
    private readonly options: {
      catalog: Catalog;
      oauth: OAuth;
      spawn: Spawner;
      fetch: typeof fetch;
      clock: Clock;
      idleMs: number;
      cwd: string;
    },
  ) {}

  async use<T>(row: McpRow, run: (backend: Backend) => Promise<T>): Promise<T> {
    const key = backendKey(row);
    let live = this.#live.get(key);
    if (live === undefined) {
      const created: HeldBackend = new HeldBackend(
        this.#backend(row),
        () => {
          if (this.#live.get(key) === created) {
            this.#live.delete(key);
          }
        },
        this.options,
      );
      live = created;
      this.#live.set(key, live);
    }
    return live.use(row.transport === "stdio", run);
  }

  /** Whether this row's server is held now: started, and not yet stopped for being idle. */
  held(row: McpRow): boolean {
    return this.#live.has(backendKey(row));
  }

  /** Stop this row's server where it is held. The next call to it starts it again. */
  drop(row: McpRow): void {
    this.#live.get(backendKey(row))?.stop();
  }

  /** Stop every backend whose key is not in `keys` (switched off, deleted, or edited). */
  retain(keys: ReadonlySet<string>): void {
    for (const [key, live] of this.#live) {
      if (!keys.has(key)) {
        live.stop();
      }
    }
  }

  stopAll(): void {
    for (const live of this.#live.values()) {
      live.stop();
    }
    this.#live.clear();
  }

  #backend(row: McpRow): Backend {
    if (row.transport === "stdio") {
      if (row.command === null) {
        throw new Error("a command server needs a command");
      }
      const child = this.options.spawn({
        command: row.command,
        args: row.args,
        env: row.env,
        cwd: this.options.cwd,
      });
      return new StdioBackend(child, row.command);
    }
    return new HttpBackend(
      () => this.options.catalog.require(row.id),
      async () => {
        const current = this.options.catalog.require(row.id);
        const headers = { ...current.headers };
        const token = await this.options.oauth.token(
          this.options.catalog,
          current,
        );
        if (token !== null) {
          headers.authorization = `Bearer ${token}`;
        }
        return headers;
      },
      this.options.fetch,
      async () => {
        await this.options.oauth.rejected(this.options.catalog, row.id);
      },
    );
  }
}

export function poolCwd(): string {
  return homedir();
}
