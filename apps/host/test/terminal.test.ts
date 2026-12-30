/*
 * The terminals of a workspace: the set that holds them (output kept and coalesced, attach
 * replay with its `end`, input and size limits, close and dispose), the manager that resolves
 * the binding and refuses another binding's terminal, and — where this machine has a PTY binding —
 * a real PTY running a real shell: pwd, a tty on stdin, echo, stty size before and after a
 * resize, Ctrl-C, the exit status, and a close that leaves no process behind.
 *
 * Everything runs in temporary directories; nothing reads or writes the live data directory.
 * The real-PTY cases skip with a said reason without a Unix shell or PTY binding.
 */
import { expectPresent } from "../../../test/expect-present";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LivePty, type OpenPty, ptyBackend } from "../src/terminal/pty";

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
    /** Writes and resizes in the order the PTY saw them. */
    ops: string[];
    killed: number;
  } = {
    written: [],
    resizes: [],
    ops: [],
    killed: 0,
  };
  let data: ((text: string) => void) | undefined;
  let exit: ((code: number | null) => void) | undefined;
  const pty: LivePty = {
    write: (text) => {
      asked.written.push(text);
      asked.ops.push(`w:${text}`);
    },
    resize: (cols, rows) => {
      asked.resizes.push([cols, rows]);
      asked.ops.push(`r:${cols}x${rows}`);
    },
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

/** One macrotask: the keys a turn held have reached the PTY by the time it resolves. */
const nextTurn = async () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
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
      onData: (id, text, end) => {
        events.push({ id, text, end });
      },
      onExit: (id, code) => {
        exits.push({ id, code });
      },
    });
  });

  afterEach(() => {
    set.dispose();
  });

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
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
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
    const replay = expectPresent(set.attach(info.terminalId));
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
    const replay = expectPresent(set.attach(info.terminalId));
    expect(replay.text.length).toBeLessThanOrEqual(TERMINAL_LIMITS.keepChars);
    expect(replay.text.startsWith("\udc00")).toBe(false);
  });

  it("keeps a bounded tail and coalesced events across a flood of small writes", async () => {
    const info = await set.open({ tag: "a", spawn });
    // Far more output than the tail keeps, in small emits across many flush windows. A
    // group's first emit goes out on the leading edge and the rest coalesce on the flush
    // timer; timers cannot fire inside synchronous code, so each group is one window.
    const groups = 10;
    const emitsPerGroup = 2000;
    const charsPerEmit = 8;
    let said = "";
    for (let group = 0; group < groups; group++) {
      for (let i = 0; i < emitsPerGroup; i++) {
        const piece = `${group}.${i};`.padStart(charsPerEmit, "0");
        fake.emit(piece);
        said += piece;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
      const replay = set.attach(info.terminalId);
      // The tail never grows past keepChars however long the flood runs, and `end` keeps
      // counting every character.
      expect(replay?.end).toBe(said.length);
      expect(replay?.text.length ?? 0).toBeLessThanOrEqual(
        TERMINAL_LIMITS.keepChars,
      );
      expect(replay?.text).toBe(said.slice(-TERMINAL_LIMITS.keepChars));
    }
    // Not one event per emit: every window left at most its two coalesced events (the
    // leading edge and the timer flush), so 20,000 emits left at most 20 events.
    expect(events.length).toBeGreaterThanOrEqual(groups);
    expect(events.length).toBeLessThanOrEqual(groups * 2);
    // Every event is a contiguous piece of the flood with an honest `end`, and together
    // they are all of it.
    let at = 0;
    for (const event of events) {
      expect(event.end).toBe(at + event.text.length);
      expect(event.text).toBe(said.slice(at, event.end));
      at = event.end;
    }
    expect(at).toBe(said.length);
  });

  it("sends input and resize to the program, and refuses a paste over the limit", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(set.input(info.terminalId, "ls\n")).toEqual({ ok: true });
    // The keys of a turn are held and written as one batch on the next turn.
    expect(fake.asked.written).toEqual([]);
    await nextTurn();
    expect(fake.asked.written).toEqual(["ls\n"]);
    expect(set.resize(info.terminalId, 120, 40)).toEqual({ ok: true });
    expect(fake.asked.resizes).toEqual([[120, 40]]);
    expect(() =>
      set.input(info.terminalId, "x".repeat(TERMINAL_LIMITS.maxInputBytes + 1)),
    ).toThrow();
  });

  it("writes the keys of one turn to the PTY as a single batch", async () => {
    const info = await set.open({ tag: "a", spawn });
    expect(set.input(info.terminalId, "pw")).toEqual({ ok: true });
    expect(set.input(info.terminalId, "d\n")).toEqual({ ok: true });
    await nextTurn();
    expect(fake.asked.written).toEqual(["pwd\n"]);
  });

  it("writes held keys before a resize, so the size change never overtakes them", async () => {
    const info = await set.open({ tag: "a", spawn });
    set.input(info.terminalId, "ls\n");
    // No macrotask in between: the resize itself flushed the held keys first.
    set.resize(info.terminalId, 132, 43);
    expect(fake.asked.ops).toEqual(["w:ls\n", "r:132x43"]);
  });

  it("close drops keys that have not reached the program", async () => {
    const info = await set.open({ tag: "a", spawn });
    set.input(info.terminalId, "sleep 100\n");
    expect(set.close(info.terminalId)).toEqual({ closed: true });
    await nextTurn();
    expect(fake.asked.written).toEqual([]);
    expect(fake.asked.killed).toBe(1);
  });

  it("keys held when the program ends are not written after it", async () => {
    const info = await set.open({ tag: "a", spawn });
    set.input(info.terminalId, "x");
    fake.exit(0);
    await nextTurn();
    expect(fake.asked.written).toEqual([]);
    expect(set.attach(info.terminalId)?.open).toBe(false);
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
    await nextTurn();
    // Refused input is not held either: nothing reaches the PTY later.
    expect(fake.asked.written).toEqual([]);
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
    expect(() => set.open({ tag: "a", spawn })).toThrow(/at most/u);
    for (const id of opened) {
      set.close(id);
    }
  });

  it("dispose ends every terminal", async () => {
    const one = await set.open({ tag: "a", spawn });
    const two = await set.open({ tag: "b", spawn });
    set.dispose();
    expect(set.attach(one.terminalId)).toBeUndefined();
    expect(set.attach(two.terminalId)).toBeUndefined();
    expect(() => set.open({ tag: "a", spawn })).toThrow(/closed/u);
  });
});

/* ------------------------------------------------------------------ a real PTY */

const havePty = ptyBackend();
const realPty = !havePty || process.platform === "win32" ? it.skip : it;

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
      onData: (_id, text, end) => {
        output.push({ text, end });
      },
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
      if (said().includes(needle)) {
        return said();
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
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
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      send("stty size\n");
      expect(await untilSaid("43 132")).toContain("43 132");

      // Ctrl-C interrupts a running command; the shell answers 130.
      send("sleep 30\n");
      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });
      send("\x03");
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      send("echo AFTER-$?\n");
      expect(await untilSaid("AFTER-130")).toContain("AFTER-130");

      // The exit status comes back as the program's own.
      send("exit 42\n");
      const end = Date.now() + 10_000;
      while (exited === undefined && Date.now() < end) {
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      }
      expect(exited).toEqual({ code: 42 });
      expect(set.attach(info.terminalId)?.open).toBe(false);
    },
    30_000,
  );

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        return false;
      }
      throw error;
    }
  }

  // The wire forgets a closed terminal synchronously. Hangup and reaping
  // follow asynchronously. Include group and zombie state on timeout (#206).
  async function expectGone(pid: number): Promise<void> {
    await expect
      .poll(
        () => {
          if (!alive(pid)) {
            return undefined;
          }
          const ps = spawnSync(
            "ps",
            ["-o", "pid,ppid,pgid,stat,comm", "-p", String(pid)],
            { encoding: "utf8" },
          );
          return ps.stdout?.trim() || String(pid);
        },
        { timeout: 2500, interval: 100 },
      )
      .toBeUndefined();
  }

  realPty(
    "close hangs up the shell and leaves no process behind",
    async () => {
      const info = set.open({ tag: "a", spawn: shellSpawn(root) });
      await untilSaid("$ ");
      set.input(info.terminalId, "sleep 100 & echo BG-$!\n");
      // The echo of the command itself contains BG- but no numeric pid.
      await expect.poll(said, { timeout: 10_000 }).toMatch(/BG-\d+/u);
      const child = Number(/BG-(\d+)/u.exec(said())?.[1]);
      expect(alive(child)).toBe(true);
      set.close(info.terminalId);
      await expectGone(child);
    },
    30_000,
  );

  realPty(
    "close kills a background job in its own process group even when it ignores SIGHUP",
    async () => {
      const info = set.open({ tag: "a", spawn: shellSpawn(root) });
      await untilSaid("$ ");
      set.input(
        info.terminalId,
        "(trap '' HUP; exec sleep 100) & echo HUP-$!\n",
      );
      await expect.poll(said, { timeout: 10_000 }).toMatch(/HUP-\d+/u);
      const child = Number(/HUP-(\d+)/u.exec(said())?.[1]);
      expect(alive(child)).toBe(true);
      // Let the background job settle into its own process group and install the HUP trap.
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      set.close(info.terminalId);
      await expectGone(child);
    },
    30_000,
  );

  realPty(
    "closing one busy PTY ends its shell and foreground job while its neighbor stays interactive",
    async () => {
      async function busy() {
        const { terminalId } = set.open({ tag: "a", spawn: shellSpawn(root) });
        const output = () => set.attach(terminalId)?.text ?? "";
        await expect.poll(output, { timeout: 10_000 }).toContain("$ ");
        set.input(
          terminalId,
          "echo SHELL-$$; sh -c 'echo JOB-$$; exec sleep 60'\n",
        );
        await expect
          .poll(output, { timeout: 10_000 })
          .toMatch(/SHELL-\d+.*JOB-\d+/su);
        const shell = Number(/SHELL-(\d+)/u.exec(output())?.[1]);
        const job = Number(/JOB-(\d+)/u.exec(output())?.[1]);
        expect(alive(shell)).toBe(true);
        expect(alive(job)).toBe(true);
        return { terminalId, shell, job, output };
      }
      const first = await busy();
      const second = await busy();
      expect(set.close(first.terminalId)).toEqual({ closed: true });
      expect(set.close(first.terminalId)).toEqual({ closed: false });
      expect(set.attach(first.terminalId)).toBeUndefined();
      expect(set.list("a").map((one) => one.terminalId)).toEqual([
        second.terminalId,
      ]);
      await Promise.all([expectGone(first.shell), expectGone(first.job)]);
      expect(alive(second.shell)).toBe(true);
      expect(alive(second.job)).toBe(true);
      set.input(second.terminalId, "\x03");
      await expectGone(second.job);
      set.input(second.terminalId, "echo OK-$((20+22))\n");
      await expect.poll(second.output, { timeout: 10_000 }).toContain("OK-42");
      set.close(second.terminalId);
      await expectGone(second.shell);
    },
    60_000,
  );

  realPty(
    "the program does not inherit the helper's control pipe (fd 3)",
    async (ctx) => {
      if (process.platform === "win32") {
        ctx.skip();
        return;
      }
      const info = await set.open({
        tag: "a",
        spawn: {
          file: "/bin/sh",
          args: [
            "-c",
            "if [ -e /proc/$$/fd/3 ] || ( : <&3 ) 2>/dev/null; then echo FD3-OPEN; else echo FD3-CLEAN; fi",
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
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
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
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      }
      expect(exited).toEqual({ code: 127 });
      expect(said()).toContain("could not start");
      expect(set.attach(info.terminalId)?.open).toBe(false);
    },
    20_000,
  );
});
