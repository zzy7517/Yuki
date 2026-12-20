/*
 * The terminals of a workspace: the set that holds them (output kept and coalesced, attach
 * replay with its `end`, input and size limits, close and dispose), the manager that resolves
 * the binding and refuses another binding's terminal, and — where this machine has a python3 —
 * a real PTY running a real shell: pwd, a tty on stdin, echo, stty size before and after a
 * resize, Ctrl-C, the exit status, and a close that leaves no process behind.
 *
 * Everything runs in temporary directories; nothing reads or writes the live data directory.
 * The real-PTY cases skip with a said reason where there is no python3 to open one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LivePty, OpenPty } from "../src/terminal/pty";
import { findPython } from "../src/terminal/pty";
import {
  TERMINAL_LIMITS,
  TerminalSet,
  terminalSize,
  type TerminalSpawn,
} from "../src/terminal/set";

/** A PTY that answers as the case hands in, and records what it was asked. */
function fakePty(onExit?: (code: number | null) => void) {
  const asked: {
    written: string[];
    resizes: [number, number][];
    killed: number;
  } = {
    written: [],
    resizes: [],
    killed: 0,
  };
  let data: ((text: string) => void) | undefined;
  let exit: ((code: number | null) => void) | undefined;
  const pty: LivePty = {
    write: (text) => asked.written.push(text),
    resize: (cols, rows) => asked.resizes.push([cols, rows]),
    kill: () => {
      asked.killed += 1;
    },
  };
  const open = (input: OpenPty): LivePty => {
    data = input.onData;
    exit = input.onExit;
    onExit?.(0);
    return pty;
  };
  return {
    asked,
    open,
    emit: (text: string) => data?.(text),
    exit: (code: number | null) => exit?.(code),
    pty,
  };
}

const spawn: TerminalSpawn = {
  file: "/bin/sh",
  args: [],
  cwd: "/tmp",
  env: {},
};

describe("terminalSize", () => {
  it("defaults and accepts the range", () => {
    expect(terminalSize(undefined, undefined)).toEqual({ cols: 80, rows: 24 });
    expect(terminalSize(1, 500)).toEqual({ cols: 1, rows: 500 });
  });
  it("refuses out of range and non-integers", () => {
    expect(() => terminalSize(0, 24)).toThrow();
    expect(() => terminalSize(80, 501)).toThrow();
    expect(() => terminalSize(80.5, 24)).toThrow();
  });
});

describe("TerminalSet", () => {
  let set: TerminalSet;
  let fake: ReturnType<typeof fakePty>;
  const events: { id: string; text: string; end: number }[] = [];
  const exits: { id: string; code: number | null }[] = [];

  beforeEach(() => {
    fake = fakePty();
    events.length = 0;
    exits.length = 0;
    set = new TerminalSet({
      open: fake.open,
      onData: (id, text, end) => events.push({ id, text, end }),
      onExit: (id, code) => exits.push({ id, code }),
    });
  });

  afterEach(() => set.dispose());

  it("opens, lists by tag, and attaches with the kept output and its end", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(info.open).toBe(true);
    expect(info.tag).toBe("a");
    fake.emit("hello ");
    // The leading edge: a chunk that arrives after a quiet window goes out at once, so an
    // isolated echo is not held back by the flush timer.
    expect(events).toEqual([{ id: info.terminalId, text: "hello ", end: 6 }]);
    fake.emit("world");
    // A burst inside the window still coalesces on the flush timer.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events).toEqual([
      { id: info.terminalId, text: "hello ", end: 6 },
      { id: info.terminalId, text: "world", end: 11 },
    ]);
    const replay = set.attach(info.terminalId);
    expect(replay).toEqual({
      text: "hello world",
      end: 11,
      open: true,
      code: null,
    });
    expect(set.list("a").map((t) => t.terminalId)).toEqual([info.terminalId]);
    expect(set.list("b")).toEqual([]);
  });

  it("keeps only the last keepChars, on a character boundary", async () => {
    const info = await set.open({ tag: "a", spawn });
    // One flush at the limit: pending reaches flushChars and goes out at once.
    fake.emit("x".repeat(TERMINAL_LIMITS.flushChars));
    fake.emit("y".repeat(TERMINAL_LIMITS.keepChars));
    const replay = set.attach(info.terminalId)!;
    expect(replay.text.length).toBeLessThanOrEqual(TERMINAL_LIMITS.keepChars);
    expect(replay.end).toBe(
      TERMINAL_LIMITS.flushChars + TERMINAL_LIMITS.keepChars,
    );
    expect(replay.text.endsWith("y".repeat(100))).toBe(true);
  });

  it("does not start a kept tail inside a surrogate pair", async () => {
    const info = await set.open({ tag: "a", spawn });
    // An emoji is two UTF-16 units; the tail must not begin on the second.
    const emoji = "😀";
    fake.emit(
      "a".repeat(TERMINAL_LIMITS.keepChars - 1) + emoji + "z".repeat(10),
    );
    const replay = set.attach(info.terminalId)!;
    expect(replay.text.length).toBeLessThanOrEqual(TERMINAL_LIMITS.keepChars);
    expect(replay.text.startsWith("\udc00")).toBe(false);
  });

  it("sends input and resize to the program, and refuses a paste over the limit", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(set.input(info.terminalId, "ls\n")).toEqual({ ok: true });
    expect(fake.asked.written).toEqual(["ls\n"]);
    expect(set.resize(info.terminalId, 120, 40)).toEqual({ ok: true });
    expect(fake.asked.resizes).toEqual([[120, 40]]);
    expect(() =>
      set.input(info.terminalId, "x".repeat(TERMINAL_LIMITS.maxInputBytes + 1)),
    ).toThrow();
  });

  it("does not send a resize that changes nothing", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(set.resize(info.terminalId, 120, 40)).toEqual({ ok: true });
    expect(set.resize(info.terminalId, 120, 40)).toEqual({ ok: true });
    expect(fake.asked.resizes).toEqual([[120, 40]]);
    expect(set.resize(info.terminalId, 100, 40)).toEqual({ ok: true });
    expect(fake.asked.resizes).toEqual([
      [120, 40],
      [100, 40],
    ]);
  });

  it("answers ok:false for a terminal that is not running", async () => {
    const info = await set.open({ tag: "a", spawn });
    fake.exit(0);
    expect(set.input(info.terminalId, "x")).toEqual({ ok: false });
    expect(set.resize(info.terminalId, 80, 24)).toEqual({ ok: false });
    expect(exits).toEqual([{ id: info.terminalId, code: 0 }]);
    expect(set.attach(info.terminalId)?.open).toBe(false);
  });

  it("close ends the program and forgets the terminal", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(set.close(info.terminalId)).toEqual({ closed: true });
    expect(fake.asked.killed).toBe(1);
    expect(set.attach(info.terminalId)).toBeUndefined();
    expect(set.close(info.terminalId)).toEqual({ closed: false });
  });

  it("keeps one ended terminal per tag and prunes the older", async () => {
    // A clock that moves between opens, so "newest" is not a tie.
    let at = 1000;
    const clocked = new TerminalSet({
      open: fake.open,
      now: () => (at += 1000),
      onData: () => undefined,
      onExit: () => undefined,
    });
    const first = await clocked.open({ tag: "a", spawn });
    fake.exit(1);
    const second = await clocked.open({ tag: "a", spawn });
    fake.exit(2);
    const third = await clocked.open({ tag: "a", spawn });
    // The first ended terminal was pruned when the second ended.
    expect(clocked.attach(first.terminalId)).toBeUndefined();
    expect(clocked.attach(second.terminalId)?.code).toBe(2);
    expect(clocked.list("a").length).toBe(2);
    clocked.close(third.terminalId);
    clocked.dispose();
  });

  it("refuses more than maxOpen running terminals", async () => {
    const opened: string[] = [];
    for (let i = 0; i < TERMINAL_LIMITS.maxOpen; i++) {
      opened.push((await set.open({ tag: "a", spawn })).terminalId);
    }
    // open is synchronous now: the refusal throws at the call, not as a rejected promise.
    expect(() => set.open({ tag: "a", spawn })).toThrow(/at most/);
    for (const id of opened) set.close(id);
  });

  it("dispose ends every terminal", async () => {
    const one = await set.open({ tag: "a", spawn });
    const two = await set.open({ tag: "b", spawn });
    set.dispose();
    expect(set.attach(one.terminalId)).toBeUndefined();
    expect(set.attach(two.terminalId)).toBeUndefined();
    expect(() => set.open({ tag: "a", spawn })).toThrow(/closed/);
  });
});

/* ------------------------------------------------------------------ a real PTY */

const python = findPython();
const realPty = python === null ? it.skip : it;

describe("a real PTY on this machine", () => {
  let root: string;
  let set: TerminalSet;
  const output: { text: string; end: number }[] = [];
  let exited: { code: number | null } | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "yuki-terminal-"));
    output.length = 0;
    exited = undefined;
    set = new TerminalSet({
      onData: (_id, text, end) => output.push({ text, end }),
      onExit: (_id, code) => {
        exited = { code };
      },
    });
  });

  afterEach(() => {
    set.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  /** All output so far, as one string. */
  const said = () => output.map((one) => one.text).join("");

  /** Wait until the output says `needle`, or the wait runs out. */
  const untilSaid = async (needle: string, ms = 10_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (said().includes(needle)) return said();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return said();
  };

  const shellSpawn = (cwd: string): TerminalSpawn => ({
    file: "/bin/sh",
    args: [],
    cwd,
    env: { PATH: "/usr/bin:/bin", HOME: root, TERM: "xterm-256color" },
  });

  realPty(
    "runs a real shell: pwd, a tty, echo, size, resize, Ctrl-C, exit status",
    async () => {
      const info = await set.open({
        tag: "a",
        spawn: shellSpawn(root),
        cols: 90,
        rows: 30,
      });
      const send = (data: string) => set.input(info.terminalId, data);

      await untilSaid("$ ");
      send("pwd\n");
      expect(await untilSaid(root)).toContain(root);

      send("test -t 0 && echo TTY-YES || echo TTY-NO\n");
      expect(await untilSaid("TTY-YES")).toContain("TTY-YES");

      send("echo hello-$((20+22))\n");
      expect(await untilSaid("hello-42")).toContain("hello-42");

      send("stty size\n");
      expect(await untilSaid("30 90")).toContain("30 90");

      // A resize reaches the program: the kernel sends SIGWINCH to the foreground group.
      set.resize(info.terminalId, 132, 43);
      await new Promise((resolve) => setTimeout(resolve, 300));
      send("stty size\n");
      expect(await untilSaid("43 132")).toContain("43 132");

      // Ctrl-C interrupts a running command; the shell answers 130.
      send("sleep 30\n");
      await new Promise((resolve) => setTimeout(resolve, 400));
      send("\x03");
      await new Promise((resolve) => setTimeout(resolve, 300));
      send("echo AFTER-$?\n");
      expect(await untilSaid("AFTER-130")).toContain("AFTER-130");

      // The exit status comes back as the program's own.
      send("exit 42\n");
      const end = Date.now() + 10_000;
      while (exited === undefined && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(exited).toEqual({ code: 42 });
      expect(set.attach(info.terminalId)?.open).toBe(false);
    },
    30_000,
  );

  realPty(
    "close hangs up the shell and leaves no process behind",
    async () => {
      const info = await set.open({ tag: "a", spawn: shellSpawn(root) });
      const send = (data: string) => set.input(info.terminalId, data);
      await untilSaid("$ ");
      send("sleep 100 & echo BG-$!\n");
      const said1 = await untilSaid("BG-");
      const match = /BG-(\d+)/.exec(said1);
      expect(match).not.toBeNull();
      const child = Number(match![1]);

      set.close(info.terminalId);
      // The hangup and the kill land within the close's grace.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(alive(child)).toBe(false);
    },
    20_000,
  );

  realPty(
    "the program does not inherit the helper's control pipe (fd 3)",
    async (ctx) => {
      if (process.platform !== "linux") {
        ctx.skip();
        return;
      }
      const info = await set.open({
        tag: "a",
        spawn: {
          file: "/bin/sh",
          args: [
            "-c",
            "test -e /proc/self/fd/3 && echo FD3-OPEN || echo FD3-CLEAN",
          ],
          cwd: root,
          env: { PATH: "/usr/bin:/bin", HOME: root },
        },
      });
      const said1 = await untilSaid("FD3-");
      expect(said1).toContain("FD3-CLEAN");
      expect(said1).not.toContain("FD3-OPEN");
      const end = Date.now() + 10_000;
      while (exited === undefined && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(exited).toEqual({ code: 0 });
      expect(set.attach(info.terminalId)?.open).toBe(false);
    },
    20_000,
  );

  realPty(
    "a program that cannot start says so in the terminal and exits 127",
    async () => {
      const info = await set.open({
        tag: "a",
        spawn: {
          file: join(root, "no-such-program"),
          args: [],
          cwd: root,
          env: {},
        },
      });
      const end = Date.now() + 10_000;
      while (exited === undefined && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(exited).toEqual({ code: 127 });
      expect(said()).toContain("could not start");
      expect(set.attach(info.terminalId)?.open).toBe(false);
    },
    20_000,
  );
});
