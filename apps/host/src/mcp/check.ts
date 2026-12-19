/*
 * What the last check of each server found.
 *
 * A check asks a server for its tools the way a session does, through the same pool: so the
 * server a check starts is the one a session calls next, and one a session has just listed is
 * not asked again. What was found is kept in memory only (a host that starts again checks
 * again): how it went, how many tools there are, and their names and descriptions.
 *
 * A check that did not go well is made again after a wait that doubles each time, up to five
 * minutes: a local server another app starts later, a sign-in made since, a network that comes
 * back. The page is told when (`retryAt`) and asks then. One that goes well ends the ladder.
 * A server that is edited, switched or signed in to is another server: what was found before is
 * not said of it.
 */
import type { McpHealth, McpToolView } from "@eta/client-contracts";
import {
  BackendPool,
  type Hello,
  McpFailure,
  type RemoteTool,
} from "./backend";
import {
  backendKey,
  type Catalog,
  type McpRow,
  scrubSecrets,
  secretsOf,
} from "./catalog";

/** How many servers are asked at once, so that opening the page does not start them all at once. */
const AT_ONCE = 3;

/** How long after a check that did not go well the next one is made. */
export const RETRY_MS = 15_000;

/** The longest the wait grows to. */
const RETRY_MAX_MS = 5 * 60_000;

/** How much of a tool's description is kept. */
const DESCRIBED = 240;

/** How much of what a server says of itself is kept for the row. */
const SAID = 160;

interface Held {
  /** The server as it was checked: another command, address or switch is another check. */
  key: string;
  health: McpHealth | null;
  /** Its tools, once they were listed. */
  tools: { name: string; description: string }[] | null;
  /** A check is under way. */
  asking: boolean;
  asked: number;
  /** Checks in a row that did not go well. */
  fails: number;
  /** What the server told a model of itself, when the row says nothing: its first sentence. */
  said: string | null;
}

/** What a view says of a row that was never checked. */
const UNCHECKED = { health: null, checking: false, retryAt: null } as const;

/**
 * The server a check was made of, as the row is now: how it is started, whether it is on, and
 * whether anyone has signed in to it. Its name, ticks, turned-off tools and line say nothing of
 * the server, so they are edited without what was found being thrown away.
 */
const keyOf = (row: McpRow): string =>
  `${backendKey(row)}\u0000${row.enabled ? 1 : 0}\u0000${row.auth === null ? 0 : 1}`;

const blank = (key: string): Held => ({
  key,
  health: null,
  tools: null,
  asking: false,
  asked: 0,
  fails: 0,
  said: null,
});

/** A text cut at a word, with an ellipsis where it was cut. */
function cut(text: string, at: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= at) {
    return line;
  }
  const head = line.slice(0, at);
  const space = head.lastIndexOf(" ");
  return `${space > at / 2 ? head.slice(0, space) : head}…`;
}

/** A tool's description's first paragraph. */
const described = (tools: readonly RemoteTool[]): Held["tools"] =>
  tools.map((tool) => ({
    name: tool.name,
    description: cut(tool.description.split(/\n\s*\n/)[0] ?? "", DESCRIBED),
  }));

/** The first sentence of what a server says of itself, if it says anything. */
function sentence(instructions: string | null | undefined): string | null {
  if (instructions === null || instructions === undefined) {
    return null;
  }
  const line = instructions.replace(/\s+/g, " ").trim();
  if (line === "") {
    return null;
  }
  const end = line.match(/[.!?。！？](?=\s|$)/)?.index;
  return cut(end === undefined ? line : line.slice(0, end + 1), SAID);
}

/** What a failure to ask a server is, as the view says it. */
function failureOf(
  error: unknown,
  secrets: readonly string[],
  at: number,
): McpHealth {
  const said = (text: string): string => scrubSecrets(text, secrets);
  if (!(error instanceof McpFailure)) {
    return { state: "error", why: "stopped", detail: said(String(error)), at };
  }
  const { why, extra } = error;
  if (why === "auth") {
    return { state: "auth", detail: said(error.message), at };
  }
  const parts = [error.message];
  if (extra.tail !== undefined) {
    parts.push(extra.tail);
  }
  if (why === "exited" && extra.code !== undefined) {
    parts[0] = `${error.message} (code ${extra.code})`;
  }
  return {
    state: "error",
    why,
    detail: said(parts.join(": ")),
    ...(extra.code === undefined ? {} : { code: extra.code }),
    ...(extra.step === undefined ? {} : { step: extra.step }),
    ...(extra.waited === undefined ? {} : { waited: extra.waited }),
    at,
  };
}

export class Checks {
  readonly #held = new Map<string, Held>();

  constructor(
    private readonly deps: {
      catalog: Catalog;
      pool: BackendPool;
      now: () => number;
      warn: (message: string) => void;
    },
  ) {}

  /** Says the page is to be sent the list again: a check began or ended. */
  moved: () => void = () => undefined;

  /** What is known of a row's server, beyond what the row says. */
  state(row: McpRow): {
    health: McpHealth | null;
    checking: boolean;
    running: boolean;
    retryAt: number | null;
  } {
    const held = this.#held.get(row.id);
    if (held === undefined || held.key !== keyOf(row)) {
      return { ...UNCHECKED, running: this.deps.pool.held(row) };
    }
    const well = held.health?.state === "ok";
    return {
      health: held.health,
      checking: held.asking,
      running: this.deps.pool.held(row),
      retryAt:
        held.asking || held.health === null || well
          ? null
          : held.asked +
            Math.min(RETRY_MS * 2 ** (held.fails - 1), RETRY_MAX_MS),
    };
  }

  /** What a model is told a server is for: the row's line, else what the server said of itself. */
  says(row: McpRow): string | null {
    const held = this.#held.get(row.id);
    return row.about ?? (held?.key === keyOf(row) ? held.said : null);
  }

  /**
   * Ask servers for their tools: those named, or every one that is on. A server already being
   * asked is waited for and not asked twice. Never throws: what could not be asked is said by
   * its state.
   */
  async check(ids?: string[]): Promise<McpRow[]> {
    const catalog = this.deps.catalog;
    const rows =
      ids === undefined
        ? catalog.rows().filter((row) => row.enabled)
        : [...new Set(ids)].map((id) => catalog.require(id));
    const waiting: Promise<void>[] = [];
    for (const row of rows) {
      const known = this.#held.get(row.id);
      const held: Held =
        known !== undefined && known.key === keyOf(row)
          ? known
          : blank(keyOf(row));
      this.#held.set(row.id, held);
      if (held.asking) {
        waiting.push(this.#pending.get(row.id) ?? Promise.resolve());
        continue;
      }
      held.asking = true;
      const done = this.#one(row, held).finally(() => {
        if (this.#pending.get(row.id) === done) {
          this.#pending.delete(row.id);
        }
      });
      this.#pending.set(row.id, done);
      waiting.push(done);
    }
    if (waiting.length > 0) {
      this.moved();
    }
    await Promise.all(waiting);
    return rows;
  }

  readonly #pending = new Map<string, Promise<void>>();

  /** A session listed this server's tools: that is a check that went well. */
  reached(
    row: McpRow,
    tools: readonly RemoteTool[],
    hello: Hello | null,
  ): void {
    const known = this.#held.get(row.id);
    const held =
      known !== undefined && known.key === keyOf(row)
        ? known
        : blank(keyOf(row));
    if (held.asking) {
      return;
    }
    this.#held.set(row.id, held);
    const same =
      held.health?.state === "ok" &&
      held.tools !== null &&
      held.health.tools === tools.length;
    held.health = {
      state: "ok",
      tools: tools.length,
      ms: held.health?.state === "ok" ? held.health.ms : 0,
      name:
        hello?.name ?? (held.health?.state === "ok" ? held.health.name : null),
      version:
        hello?.version ??
        (held.health?.state === "ok" ? held.health.version : null),
      at: this.deps.now(),
    };
    held.tools = described(tools);
    held.said = sentence(hello?.instructions) ?? held.said;
    held.fails = 0;
    if (!same) {
      this.moved();
    }
  }

  /**
   * A server's tools, as its row's list shows them: listed now if they were not. Empty with
   * the state of the check when they could not be.
   */
  async tools(row: McpRow): Promise<{
    tools: McpToolView[];
    health: McpHealth | null;
  }> {
    const known = this.#held.get(row.id);
    const listed =
      known !== undefined &&
      known.key === keyOf(row) &&
      known.health?.state === "ok" &&
      known.tools !== null;
    if (!listed) {
      await this.check([row.id]);
    }
    const held = this.#held.get(row.id);
    if (
      held === undefined ||
      held.key !== keyOf(row) ||
      held.health?.state !== "ok" ||
      held.tools === null
    ) {
      return {
        tools: [],
        health: held?.key === keyOf(row) ? held.health : null,
      };
    }
    const off = new Set(row.disabledTools);
    return {
      tools: held.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        off: off.has(tool.name),
      })),
      health: held.health,
    };
  }

  /** The server is started again and its tools asked for again. */
  async reconnect(row: McpRow): Promise<McpHealth | null> {
    this.deps.pool.drop(row);
    await this.check([row.id]);
    return this.#held.get(row.id)?.health ?? null;
  }

  /** The host is stopping: what waits its turn does not take it, and nothing starts a server. */
  close(): void {
    this.#closed = true;
    this.#queue.splice(0).forEach((next) => next());
  }

  /** A server left the catalog: nothing is kept of it. */
  forget(id: string): void {
    this.#held.delete(id);
  }

  async #one(row: McpRow, held: Held): Promise<void> {
    if (!(await this.#turn())) {
      return;
    }
    try {
      await this.#ask(row, held);
    } finally {
      this.#done();
    }
  }

  async #ask(row: McpRow, held: Held): Promise<void> {
    const started = this.deps.now();
    const secrets = secretsOf(row);
    for (let try_ = 0; ; try_ += 1) {
      try {
        const got = await this.deps.pool.use(row, async (backend) => ({
          tools: await backend.list(),
          hello: await backend.hello().catch(() => null),
        }));
        this.#land(row, held, {
          health: {
            state: "ok",
            tools: got.tools.length,
            ms: this.deps.now() - started,
            name: got.hello?.name ?? null,
            version: got.hello?.version ?? null,
            at: this.deps.now(),
          },
          tools: described(got.tools),
          said: sentence(got.hello?.instructions),
        });
        return;
      } catch (error) {
        // Stopped while it was being asked (it was edited or switched, or went idle): asked once more.
        if (
          error instanceof McpFailure &&
          error.why === "stopped" &&
          try_ === 0 &&
          this.#held.get(row.id) === held
        ) {
          continue;
        }
        this.#land(row, held, {
          health: failureOf(error, secrets, this.deps.now()),
          tools: null,
          said: null,
        });
        if (!(error instanceof McpFailure)) {
          this.deps.warn(
            `[mcp] ${row.name} could not be checked: ${String(error)}`,
          );
        }
        return;
      }
    }
  }

  /** Takes one of the few places among the checks being made; false when nothing more is asked. */
  async #turn(): Promise<boolean> {
    while (!this.#closed && this.#busy >= AT_ONCE) {
      await new Promise<void>((resolve) => {
        this.#queue.push(resolve);
      });
    }
    if (this.#closed) {
      return false;
    }
    this.#busy += 1;
    return true;
  }

  /** Gives the place back: the next in line goes. */
  #done(): void {
    this.#busy -= 1;
    this.#queue.shift()?.();
  }

  readonly #queue: (() => void)[] = [];
  #busy = 0;
  #closed = false;

  #land(
    row: McpRow,
    held: Held,
    found: { health: McpHealth; tools: Held["tools"]; said: string | null },
  ): void {
    // Another server took its place under the id while it was asked: what was found is not said of that one.
    if (this.#held.get(row.id) !== held || held.key !== keyOf(row)) {
      return;
    }
    held.health = found.health;
    held.tools = found.tools;
    held.said = found.said;
    held.asking = false;
    held.asked = this.deps.now();
    held.fails = found.health.state === "ok" ? 0 : held.fails + 1;
    this.moved();
  }
}
