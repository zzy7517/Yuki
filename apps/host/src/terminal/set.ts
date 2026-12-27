/**
 * The interactive terminals this host is holding open.
 *
 * Each terminal is one program in one pseudo-terminal, started for a person at a keyboard.
 * The set, not any client, owns them: a client that disconnects, crashes or closes the panel
 * leaves the program running, and a client that comes back lists the terminals of its binding
 * and attaches to one.
 *
 * Attaching returns the tail of what the program has printed (bounded by `keepChars`) together
 * with `end` — how many characters the program has printed in total since it started. Every
 * later chunk of output also carries its own `end`, so a client that draws the replay and then
 * the live events can drop anything it has already drawn: the two sources join without
 * duplicates and without gaps.
 *
 * Output is coalesced before it is sent on (`flushMs` or `flushChars`, whichever comes first),
 * so a program that prints in small pieces does not produce one message per piece.
 *
 * Keys are batched in the other direction: `input` holds what one turn brings and hands it to
 * the program in a single write on the next turn, so a key at a time does not become a write
 * (and an ssh packet) at a time. A resize writes what is held before it applies the new size,
 * so a size change never overtakes typed bytes; a close drops keys that have not reached the
 * program, because a close ends it rather than running what was typed.
 *
 * A terminal ends when its program exits, when someone closes it, or when the host goes away;
 * ended terminals are kept briefly per binding so a client that comes back can see how one
 * ended.
 */
import { randomUUID } from "node:crypto";
import { openPty, type LivePty, type OpenPty } from "./pty";

export const TERMINAL_LIMITS = {
  /** Bytes of one input; a larger paste is refused. */
  maxInputBytes: 1024 * 1024,
  /** Window sizes a client may ask for, in cells. */
  minCells: 1,
  maxCells: 500,
  defaultCols: 80,
  defaultRows: 24,
  /** Characters of output kept per terminal for the next client that attaches. */
  keepChars: 64 * 1024,
  /** Output is sent on at most this often, and at least this much per message. */
  flushMs: 16,
  flushChars: 16 * 1024,
  /** Ended terminals kept per binding, so a returning client can see how one ended. */
  keepEnded: 1,
  /** Open terminals on one host: bounds what can be left running. */
  maxOpen: 16,
} as const;

/** One terminal, as a list reports it. */
export interface TerminalInfo {
  terminalId: string;
  /** The binding this terminal belongs to; only that binding's clients see it. */
  tag: string;
  open: boolean;
  /** The exit status once exited; null while running or when there is none. */
  code: number | null;
  startedAt: number;
}

/** What attaching hands over: the kept output tail and where it ends. */
export interface TerminalReplay {
  text: string;
  end: number;
  open: boolean;
  code: number | null;
}

/** The program a terminal runs, chosen by the caller (a local shell, or `ssh -tt`). */
export interface TerminalSpawn {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface TerminalSetOptions {
  /** Output, with `end` the total characters printed since the program started. */
  onData: (terminalId: string, text: string, end: number) => void;
  onExit: (terminalId: string, code: number | null) => void;
  /** How a PTY is opened; a test hands in a fake. */
  open?: ((input: OpenPty) => LivePty) | undefined;
  now?: (() => number) | undefined;
}

interface Live {
  info: TerminalInfo;
  pty: LivePty | undefined;
  /** The output tail kept for the next attach, as whole chunks with a running length: the
      string is joined only in attach, so a flush never re-copies the tail. Dropped chunks
      stay before `keptHead` until a compaction, so eviction never shifts the array. */
  keptChunks: string[];
  keptHead: number;
  keptLength: number;
  /** Characters printed in total since the program started. */
  end: number;
  /** Output not sent on yet. */
  pending: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Keys not written to the PTY yet: what one turn brought, written as one batch on the next
      turn. */
  held: string;
  heldTimer: ReturnType<typeof setImmediate> | undefined;
  /** When the last flush went out: a chunk that arrives after a quiet window is sent at once
      (the leading edge) instead of waiting out the flush timer. */
  lastFlushAt: number | undefined;
  /** The window size the program has now, so a resize that changes nothing is not sent. */
  cols: number;
  rows: number;
}

/** A window size from a call; anything outside the range is the caller's error. */
export function terminalSize(
  cols: number | undefined,
  rows: number | undefined,
): { cols: number; rows: number } {
  const checked = (name: string, value: number): number => {
    if (
      !Number.isInteger(value) ||
      value < TERMINAL_LIMITS.minCells ||
      value > TERMINAL_LIMITS.maxCells
    ) {
      throw new Error(
        `terminal ${name} must be an integer from ${TERMINAL_LIMITS.minCells} to ${TERMINAL_LIMITS.maxCells}`,
      );
    }
    return value;
  };
  return {
    cols: checked("cols", cols ?? TERMINAL_LIMITS.defaultCols),
    rows: checked("rows", rows ?? TERMINAL_LIMITS.defaultRows),
  };
}

/** The last `room` characters of `text`, never starting inside a surrogate pair. */
function lastChars(text: string, room: number): string {
  if (text.length <= room) {
    return text;
  }
  let start = text.length - room;
  const first = text.charCodeAt(start);
  if (first >= 0xdc_00 && first <= 0xdf_ff) {
    start += 1;
  }
  return text.slice(start);
}

export class TerminalSet {
  readonly #options: TerminalSetOptions;
  readonly #terminals = new Map<string, Live>();
  /** Every clock read goes through here, so a test can pin it. */
  readonly #now: () => number;
  #disposed = false;

  constructor(options: TerminalSetOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Start a program in a new PTY and hold it under `tag`. */
  open(input: {
    tag: string;
    spawn: TerminalSpawn;
    cols?: number | undefined;
    rows?: number | undefined;
  }): TerminalInfo {
    if (this.#disposed) {
      throw new Error("terminals are closed");
    }
    const running = [...this.#terminals.values()].filter((t) => t.info.open);
    if (running.length >= TERMINAL_LIMITS.maxOpen) {
      throw new Error(
        `at most ${TERMINAL_LIMITS.maxOpen} terminals may be open at once`,
      );
    }
    const size = terminalSize(input.cols, input.rows);
    const terminalId = randomUUID();
    const live: Live = {
      info: {
        terminalId,
        tag: input.tag,
        open: true,
        code: null,
        startedAt: this.#now(),
      },
      pty: undefined,
      keptChunks: [],
      keptHead: 0,
      keptLength: 0,
      end: 0,
      pending: "",
      timer: undefined,
      held: "",
      heldTimer: undefined,
      lastFlushAt: undefined,
      cols: size.cols,
      rows: size.rows,
    };
    this.#terminals.set(terminalId, live);
    try {
      live.pty = (this.#options.open ?? openPty)({
        file: input.spawn.file,
        args: input.spawn.args,
        cwd: input.spawn.cwd,
        env: input.spawn.env,
        cols: size.cols,
        rows: size.rows,
        onData: (text) => {
          this.#append(live, text);
        },
        onExit: (code) => {
          this.#exited(live, code);
        },
      });
    } catch (error) {
      this.#terminals.delete(terminalId);
      throw error;
    }
    this.#forgetOldEnded(input.tag);
    return { ...live.info };
  }

  /** The terminals of one binding, newest first. */
  list(tag: string): TerminalInfo[] {
    return [...this.#terminals.values()]
      .filter((t) => t.info.tag === tag)
      .map((t) => ({ ...t.info }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /** The kept output of one terminal; undefined when the set has no such terminal. */
  attach(terminalId: string): TerminalReplay | undefined {
    const live = this.#terminals.get(terminalId);
    if (live === undefined) {
      return undefined;
    }
    this.#send(live);
    return {
      text: lastChars(
        live.keptChunks.slice(live.keptHead).join(""),
        TERMINAL_LIMITS.keepChars,
      ),
      end: live.end,
      open: live.info.open,
      code: live.info.code,
    };
  }

  /** Whether the set still holds this terminal, open or kept ended. */
  has(terminalId: string): boolean {
    return this.#terminals.has(terminalId);
  }

  /** Keys for the program, held and written as one batch on the next turn. Returns
      ok:false when the terminal is not running. */
  input(terminalId: string, data: string): { ok: boolean } {
    const live = this.#running(terminalId);
    if (live === undefined) {
      return { ok: false };
    }
    if (Buffer.byteLength(data) > TERMINAL_LIMITS.maxInputBytes) {
      throw new Error("terminal input is too large");
    }
    if (data === "") {
      return { ok: true };
    }
    live.held += data;
    if (live.heldTimer === undefined) {
      live.heldTimer = setImmediate(() => {
        this.#writeHeld(live);
      });
    }
    return { ok: true };
  }

  /** A new window size for the program. Returns ok:false when not running. */
  resize(terminalId: string, cols: number, rows: number): { ok: boolean } {
    const live = this.#running(terminalId);
    if (live === undefined) {
      return { ok: false };
    }
    const size = terminalSize(cols, rows);
    // A size the program already has is not sent again: a drag reports the same cells many
    // times, and every PTY resize can make a full-screen program redraw.
    if (size.cols === live.cols && size.rows === live.rows) {
      return { ok: true };
    }
    // Held keys go to the program before its window changes, so a resize never overtakes
    // typed bytes.
    this.#writeHeld(live);
    live.cols = size.cols;
    live.rows = size.rows;
    live.pty?.resize(size.cols, size.rows);
    return { ok: true };
  }

  /** End the program and forget the terminal. False when there was none. */
  close(terminalId: string): { closed: boolean } {
    const live = this.#terminals.get(terminalId);
    if (live === undefined) {
      return { closed: false };
    }
    // Keys that have not reached the program are dropped, not delivered: a close ends the
    // program, and keys are not run by a program being ended.
    this.#dropHeld(live);
    if (live.info.open) {
      live.pty?.kill();
    }
    if (live.timer !== undefined) {
      clearTimeout(live.timer);
    }
    this.#terminals.delete(terminalId);
    return { closed: true };
  }

  /** End every terminal: the host is going away. */
  dispose(): void {
    this.#disposed = true;
    for (const id of [...this.#terminals.keys()]) {
      this.close(id);
    }
  }

  #running(terminalId: string): Live | undefined {
    const live = this.#terminals.get(terminalId);
    if (live === undefined || !live.info.open || this.#disposed) {
      return undefined;
    }
    return live;
  }

  /** Write the held keys to the program as one batch. Keys held for a program that has since
      ended, or for a terminal the set no longer holds, are dropped: they cannot be delivered
      any more. */
  #writeHeld(live: Live): void {
    if (live.heldTimer !== undefined) {
      clearImmediate(live.heldTimer);
      live.heldTimer = undefined;
    }
    const data = live.held;
    if (data === "") {
      return;
    }
    live.held = "";
    if (!live.info.open || this.#terminals.get(live.info.terminalId) !== live) {
      return;
    }
    live.pty?.write(data);
  }

  /** Held keys are forgotten without being delivered. */
  #dropHeld(live: Live): void {
    if (live.heldTimer !== undefined) {
      clearImmediate(live.heldTimer);
      live.heldTimer = undefined;
    }
    live.held = "";
  }

  /** Drop the ended terminals of a binding beyond the few kept. */
  #forgetOldEnded(tag: string): void {
    const ended = this.list(tag).filter((info) => !info.open);
    for (const info of ended.slice(TERMINAL_LIMITS.keepEnded)) {
      this.#terminals.delete(info.terminalId);
    }
  }

  /** Buffer output; send it on when a burst is full, when it arrives after a quiet window
      (the leading edge, so an isolated echo is not held back by the flush timer), or when the
      flush timer fires. */
  #append(live: Live, text: string): void {
    if (this.#disposed || text === "") {
      return;
    }
    live.pending += text;
    if (live.pending.length >= TERMINAL_LIMITS.flushChars) {
      this.#send(live);
      return;
    }
    if (live.timer !== undefined) {
      return;
    }
    const quiet =
      live.lastFlushAt === undefined ||
      this.#now() - live.lastFlushAt >= TERMINAL_LIMITS.flushMs;
    if (quiet) {
      this.#send(live);
      return;
    }
    const timer = setTimeout(() => {
      this.#send(live);
    }, TERMINAL_LIMITS.flushMs);
    timer.unref();
    live.timer = timer;
  }

  /** Send the buffered output on, and fold it into the kept tail. */
  #send(live: Live): void {
    if (live.timer !== undefined) {
      clearTimeout(live.timer);
      live.timer = undefined;
    }
    live.lastFlushAt = this.#now();
    if (live.pending === "") {
      return;
    }
    const text = live.pending;
    live.pending = "";
    live.end += text.length;
    // The tail is kept as whole chunks with a running length: whole chunks are dropped from
    // the front by moving the head (never shifting the array), and the string is joined only
    // in attach, so a flush never re-copies the tail.
    live.keptChunks.push(text);
    live.keptLength += text.length;
    while (live.keptChunks.length - live.keptHead > 1) {
      const first = live.keptChunks[live.keptHead];
      if (first === undefined) {
        break;
      }
      if (live.keptLength - first.length < TERMINAL_LIMITS.keepChars) {
        break;
      }
      live.keptLength -= first.length;
      live.keptHead += 1;
    }
    // Compact the dropped prefix now and then, so the array itself stays small.
    if (live.keptHead >= 64) {
      live.keptChunks.splice(0, live.keptHead);
      live.keptHead = 0;
    }
    // A terminal closed while its output was buffered is not heard from again.
    if (this.#terminals.get(live.info.terminalId) !== live) {
      return;
    }
    this.#options.onData(live.info.terminalId, text, live.end);
  }

  #exited(live: Live, code: number | null): void {
    if (!live.info.open || this.#disposed) {
      return;
    }
    this.#send(live);
    live.info.open = false;
    live.info.code = code;
    if (this.#terminals.get(live.info.terminalId) !== live) {
      return;
    }
    this.#options.onExit(live.info.terminalId, code);
    this.#forgetOldEnded(live.info.tag);
  }
}
