/*
 * Wave 4 N5 Production Host Terminal Test Suite:
 * Drives Host's REAL Terminal stack (`openPty`, `TerminalSet`, and formal `startHost` ->
 * WebSocket Wire -> `TaskTerminals` -> `TerminalSet` -> `openPty`) backed by the compiled
 * Blood `yuki-server pty-serve` binary on Linux x64, with the legacy `@lydell/node-pty`
 * fallback HARD-DISABLED to prove it is never touched.
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activePtyBackend,
  bloodPtySupported,
  legacyNodePty,
  openPty,
  ptyBackend,
  resolveBloodPtyBinary,
} from "../src/terminal/pty";
import { TerminalSet, type TerminalSpawn } from "../src/terminal/set";
import {
  bloodServerBin,
  isPidAlive,
  readProp,
  waitPidGone,
} from "./blood-cp1-harness";
import { registryOf, runtimeOf, World } from "./world";

const requireBloodBin = process.env.YUKI_REQUIRE_BLOOD_BIN === "1";
const bloodPtyTest = it.skipIf(
  !bloodPtySupported() || (!requireBloodBin && !existsSync(bloodServerBin)),
);

function forbidLegacyNodePty(): never {
  throw new Error(
    "LEGACY @lydell/node-pty INVOKED DURING BLOOD TERMINAL N5 RUN",
  );
}

describe("Wave 4 N5: Production Host Terminal backed by Blood yuki-server pty-serve", () => {
  const savedEnv = new Map<string, string | undefined>();
  const dirs: string[] = [];

  function setEnv(key: string, value: string | undefined): void {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, prev] of savedEnv) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    savedEnv.clear();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  bloodPtyTest(
    "reports exit 127 when the initial spawn frame exceeds the line limit",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const cwd = makeTempDir("yuki-blood-pty-spawn-");
      const exit = Promise.withResolvers<number | null>();
      let status: number | null | undefined = undefined;
      let text = "";
      const terminal = openPty({
        file: "/bin/sh",
        args: ["-c", "x".repeat(2_097_152)],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd },
        cols: 80,
        rows: 24,
        onData: (chunk) => {
          text += chunk;
        },
        onExit: (code) => {
          status = code;
          exit.resolve(code);
        },
      });
      try {
        await expect
          .poll(() => text, { timeout: 5000 })
          .toContain("could not start");
        await expect.poll(() => status, { timeout: 3000 }).toBe(127);
      } finally {
        terminal.kill();
        await exit.promise;
      }
    },
    15_000,
  );

  bloodPtyTest(
    "matches native-pty.test.ts exactly: drains 131 KiB + multi-byte UTF-8 before SIGTERM exit 143 with legacy node-pty disabled",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(forbidLegacyNodePty);

      expect(resolveBloodPtyBinary()).toBe(bloodServerBin);
      expect(activePtyBackend()).toBe("blood");
      expect(ptyBackend()).toBe(true);

      const cwd = makeTempDir("yuki-blood-pty-drain-");
      const exit = Promise.withResolvers<number | null>();
      let text = "";
      const terminal = openPty({
        file: "/bin/sh",
        args: [
          "-c",
          String.raw`stty size; head -c 131072 /dev/zero | tr "\000" x; printf 尾; kill -TERM $$`,
        ],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd },
        cols: 119,
        rows: 32,
        onData: (chunk) => {
          text += chunk;
        },
        onExit: exit.resolve,
      });
      try {
        expect(await exit.promise).toBe(143);
        expect(text).toBe(`32 119\r\n${"x".repeat(131_072)}尾`);
        expect(legacySpy).not.toHaveBeenCalled();
      } finally {
        terminal.kill();
      }
    },
    20_000,
  );

  bloodPtyTest(
    "drives real Host World (startHost -> Wire -> TaskTerminals -> Blood PTY): write, stty resize(119, 37), Ctrl-C, replay, and exit 42",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      setEnv("YUKI_TERMINAL_SHELL", "/bin/sh");
      setEnv("YUKI_TERMINAL_SECRET_TOKEN", "must-not-leak-into-pty");
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(forbidLegacyNodePty);

      const root = makeTempDir("yuki-blood-host-term-");
      const workDir = join(root, "workspace");
      mkdirSync(workDir, { recursive: true });

      const world = await World.start({
        dataDir: join(root, "data"),
        timer: false,
        runtimes: registryOf(
          runtimeOf("claude", (turn) => {
            turn.say("ok");
          }),
        ),
      });
      try {
        expect(world.client.state().ops).toContain(
          "taskWorkspace.terminalOpen",
        );
        const { project } = await world.project(workDir);
        const agent = await world.agent("Ada");
        const directoryId = project.directories?.[0]?.id;
        expect(directoryId).toBeDefined();
        if (directoryId === undefined) {
          throw new Error("Expected project directory");
        }
        const chat = await world.legacyTopic(
          project.id,
          "Blood Terminal",
          [directoryId],
          [agent.id],
        );
        const target = { conversationId: chat.id, directoryId };

        const { terminalId } = await world.call<{ terminalId: string }>(
          "taskWorkspace",
          "terminalOpen",
          { ...target, cols: 80, rows: 24 },
        );

        const chunks: string[] = [];
        let exitedCode: number | null | undefined = undefined;
        const wireTarget = `taskWorkspace.terminals.${terminalId}`;
        world.client.wire.onEvent(wireTarget, (event) => {
          if (event.name === "data") {
            const text = readProp(event.data, "text");
            if (typeof text === "string") {
              chunks.push(text);
            }
          } else if (event.name === "exit") {
            const code = readProp(event.data, "code");
            exitedCode = typeof code === "number" ? code : null;
          }
        });
        world.client.wire.subscribe(wireTarget);
        const said = () => chunks.join("");

        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: `pwd; test -t 0 && printf 'TTY:%s\\n' YES; printf 'SEC:%s\\n' "$YUKI_TERMINAL_SECRET_TOKEN"; printf 'SZ1:%s\\n' "$(stty size)"\n`,
        });
        await expect.poll(said, { timeout: 10_000 }).toContain(workDir);
        await expect.poll(said, { timeout: 10_000 }).toContain("TTY:YES");
        await expect.poll(said, { timeout: 10_000 }).toContain("SZ1:24 80");
        expect(said()).toContain("SEC:\r\n");
        expect(said()).not.toContain("must-not-leak-into-pty");

        // Live TIOCSWINSZ resize to cols=119, rows=37 -> `stty size` reports `37 119`.
        expect(
          await world.call("taskWorkspace", "terminalResize", {
            ...target,
            terminalId,
            cols: 119,
            rows: 37,
          }),
        ).toEqual({ ok: true });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 150);
        });
        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: `printf 'SZ2:%s\\n' "$(stty size)"\n`,
        });
        await expect.poll(said, { timeout: 10_000 }).toContain("SZ2:37 119");

        // Interactive foreground job interrupted via Ctrl-C (`\u0003`).
        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: "sleep 30\n",
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 250);
        });
        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: "\u0003",
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 200);
        });
        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: "printf 'AFTER-%s\\n' \"$?\"\n",
        });
        await expect.poll(said, { timeout: 10_000 }).toContain("AFTER-130");

        // Attach replay carries monotonic `end` and full recent output.
        const replay = await world.call<{
          text: string;
          end: number;
          open: boolean;
        }>("taskWorkspace", "terminalAttach", { ...target, terminalId });
        expect(replay.open).toBe(true);
        expect(replay.end).toBeGreaterThan(0);
        expect(replay.text).toContain("SZ2:37 119");

        // Clean shell exit with status 42.
        await world.call("taskWorkspace", "terminalInput", {
          ...target,
          terminalId,
          data: "exit 42\n",
        });
        await expect.poll(() => exitedCode, { timeout: 10_000 }).toBe(42);
        const afterExit = await world.call<{
          open: boolean;
          code: number | null;
        }>("taskWorkspace", "terminalAttach", { ...target, terminalId });
        expect(afterExit.open).toBe(false);
        expect(afterExit.code).toBe(42);
        expect(legacySpy).not.toHaveBeenCalled();
      } finally {
        await world.stop();
      }
    },
    30_000,
  );

  bloodPtyTest(
    "cancel/close reaps foreground + HUP-immune background children with 0 orphans (ESRCH) while sibling stays alive",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(forbidLegacyNodePty);

      const cwd = makeTempDir("yuki-blood-pty-reap-");
      const set = new TerminalSet({
        onData: () => undefined,
        onExit: () => undefined,
      });
      const shSpawn: TerminalSpawn = {
        file: "/bin/sh",
        args: [],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd, TERM: "xterm-256color" },
      };

      try {
        const first = set.open({ tag: "n5", spawn: shSpawn });
        const second = set.open({ tag: "n5", spawn: shSpawn });
        const out1 = () => set.attach(first.terminalId)?.text ?? "";
        const out2 = () => set.attach(second.terminalId)?.text ?? "";

        set.input(
          first.terminalId,
          "(trap '' HUP; exec sleep 100) & printf 'BG=%s SH=%s\\n' \"$!\" \"$$\"\n",
        );
        await expect.poll(out1, { timeout: 10_000 }).toMatch(/BG=\d+ SH=\d+/u);
        const match1 = /BG=(\d+) SH=(\d+)/u.exec(out1());
        const bgPid = Number(match1?.[1]);
        const shPid = Number(match1?.[2]);
        expect(bgPid).toBeGreaterThan(1);
        expect(shPid).toBeGreaterThan(1);
        expect(isPidAlive(bgPid)).toBe(true);
        expect(isPidAlive(shPid)).toBe(true);

        // Give the HUP-immune background job a brief moment to settle in its process group.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 200);
        });

        // Close first terminal -> BOTH shell and HUP-immune background child must be reaped (ESRCH).
        expect(set.close(first.terminalId)).toEqual({ closed: true });
        expect(await waitPidGone(shPid, 3000)).toBe(true);
        expect(await waitPidGone(bgPid, 3000)).toBe(true);

        // Sibling terminal remains fully interactive.
        set.input(second.terminalId, "printf 'SIBLING-%s\\n' \"$((20+22))\"\n");
        await expect.poll(out2, { timeout: 10_000 }).toContain("SIBLING-42");

        // FD hygiene: child must not inherit helper control pipe fd 3.
        // Run directly (not inside `$(...)`, where bash allocates fd 3 for the substitution pipe).
        set.input(
          second.terminalId,
          "if [ -e /proc/$$/fd/3 ] || ( : <&3 ) 2>/dev/null; then printf 'FD3:%s\\n' OPEN; else printf 'FD3:%s\\n' CLEAN; fi\n",
        );
        await expect.poll(out2, { timeout: 10_000 }).toContain("FD3:CLEAN");
        expect(out2()).not.toContain("FD3:OPEN");

        set.close(second.terminalId);
        expect(legacySpy).not.toHaveBeenCalled();
      } finally {
        set.dispose();
      }
    },
    30_000,
  );

  bloodPtyTest(
    "reports missing executable with exit 127 and refuses silent legacy fallback when YUKI_PTY_BACKEND=blood binary is absent",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(forbidLegacyNodePty);

      const cwd = makeTempDir("yuki-blood-pty-err-");
      const exit = Promise.withResolvers<number | null>();
      let text = "";
      const missing = openPty({
        file: join(cwd, "no-such-program"),
        args: [],
        cwd,
        env: {},
        cols: 80,
        rows: 24,
        onData: (chunk) => {
          text += chunk;
        },
        onExit: exit.resolve,
      });
      missing.kill();
      expect(await exit.promise).toBe(127);
      expect(text).toContain("could not start");

      // When YUKI_PTY_BACKEND=blood points at a nonexistent binary, openPty must throw — never fall back to node-pty!
      setEnv("YUKI_BLOOD_SERVER_BIN", join(cwd, "missing-yuki-server"));
      setEnv("YUKI_TEST_SERVER_BIN", join(cwd, "missing-yuki-server"));
      expect(activePtyBackend()).toBe("none");
      expect(() =>
        openPty({
          file: "/bin/sh",
          args: [],
          cwd,
          env: { PATH: "/usr/bin:/bin" },
          cols: 80,
          rows: 24,
          onData: () => undefined,
          onExit: () => undefined,
        }),
      ).toThrow(/Blood PTY binary not available/u);
      expect(legacySpy).not.toHaveBeenCalled();
    },
    15_000,
  );

  bloodPtyTest(
    "full-duplex 128 KiB raw cat paste and 1.7 MiB chunked write complete without deadlock or byte loss",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(forbidLegacyNodePty);

      const cwd = makeTempDir("yuki-blood-pty-duplex-");

      // Part A (P1 #1 repro): 128 KiB paste into `stty raw -echo; exec cat` fills the slave->master
      // buffer concurrently while pty-serve writes; must round-trip all 131,072 bytes losslessly
      // without deadlocking (deterministic under parallel CI load, unlike kernel n_tty 4 KiB echo_buf).
      let receivedA = 0;
      const ready = Promise.withResolvers<void>();
      const rawExit = Promise.withResolvers<number | null>();
      const rawPty = openPty({
        file: "/bin/sh",
        args: ["-c", "stty raw -echo; printf GO!; exec cat"],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd },
        cols: 80,
        rows: 24,
        onData: (chunk) => {
          for (let i = 0; i < chunk.length; i += 1) {
            if (chunk.charAt(i) === "A") {
              receivedA += 1;
            }
          }
          if (chunk.includes("GO!")) {
            ready.resolve();
          }
        },
        onExit: rawExit.resolve,
      });
      try {
        await ready.promise;
        const startedAt = Date.now();
        rawPty.write("A".repeat(131_072));
        await expect.poll(() => receivedA, { timeout: 5000 }).toBe(131_072);
        expect(Date.now() - startedAt).toBeLessThan(4500);
      } finally {
        rawPty.kill();
      }
      await rawExit.promise;

      // Part B (P1 #2 Repro C): 1.7 MiB paste exceeds 2 MiB JSON if unchunked; chunked write delivers every byte losslessly.
      const outPath = join(cwd, "big.txt");
      const bigBytes = 1_750_000;
      const bigExit = Promise.withResolvers<number | null>();
      const bigReady = Promise.withResolvers<void>();
      const bigPty = openPty({
        file: "/bin/sh",
        args: [
          "-c",
          `stty raw -echo; printf GO; head -c ${String(bigBytes)} > "${outPath}"`,
        ],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd },
        cols: 80,
        rows: 24,
        onData: (chunk) => {
          if (chunk.includes("GO")) {
            bigReady.resolve();
          }
        },
        onExit: bigExit.resolve,
      });
      try {
        await bigReady.promise;
        bigPty.write("B".repeat(bigBytes));
        expect(await bigExit.promise).toBe(0);
        expect(readFileSync(outPath).length).toBe(bigBytes);
      } finally {
        bigPty.kill();
      }
      expect(legacySpy).not.toHaveBeenCalled();
    },
    30_000,
  );

  bloodPtyTest(
    "pty-serve resyncs NDJSON on invalid UTF-8 and >2 MiB oversized lines without dropping subsequent close",
    async () => {
      const cwd = makeTempDir("yuki-blood-pty-resync-");

      async function runScenario(
        sendBadAndClose: (stdin: NodeJS.WritableStream) => void,
      ): Promise<{ errors: number; exited: boolean; exitCode: number | null }> {
        const proc = spawn(bloodServerBin, ["pty-serve"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { PATH: "/usr/bin:/bin", HOME: cwd, TERM: "xterm-256color" },
        });
        proc.stderr.resume();
        const spawned = Promise.withResolvers<void>();
        const exitedEvent = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<number | null>();
        let errors = 0;
        let sawExit = false;
        let buf = "";

        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          buf += chunk;
          for (;;) {
            const nl = buf.indexOf("\n");
            if (nl === -1) {
              break;
            }
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.trim() === "") {
              continue;
            }
            const parsed: unknown = JSON.parse(line);
            const type = readProp(parsed, "type");
            if (type === "spawned") {
              spawned.resolve();
            } else if (type === "error") {
              errors += 1;
            } else if (type === "exit") {
              sawExit = true;
              exitedEvent.resolve();
            }
          }
        });
        proc.once("close", (code) => {
          closed.resolve(code);
        });

        try {
          proc.stdin.write(
            `${JSON.stringify({
              op: "spawn",
              file: "/bin/sh",
              args: ["-c", "exec sleep 30"],
              cwd,
              cols: 80,
              rows: 24,
            })}\n`,
          );
          await spawned.promise;
          sendBadAndClose(proc.stdin);
          await exitedEvent.promise;
          const exitCode = await closed.promise;
          return { errors, exited: sawExit, exitCode };
        } finally {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill("SIGKILL");
          }
        }
      }

      // Repro A: invalid UTF-8 line + `{"op":"close"}\n` in one write must emit 1 error and still honor `close` (stdin stays open).
      const invalidUtf8 = await runScenario((stdin) => {
        stdin.write(
          Buffer.concat([
            Buffer.from([255, 254, 10]),
            Buffer.from('{"op":"close"}\n', "utf8"),
          ]),
        );
      });
      expect(invalidUtf8).toEqual({ errors: 1, exited: true, exitCode: 0 });

      // Repro B: 2.3 MiB oversized line (> 2 MiB max) followed by `{"op":"close"}\n` must emit EXACTLY 1 error and honor `close`.
      const oversized = await runScenario((stdin) => {
        const prefix = '{"op":"write","b64":"';
        const suffix = '"}\n{"op":"close"}\n';
        stdin.write(prefix);
        const block = "A".repeat(65_536);
        for (let i = 0; i < 36; i += 1) {
          stdin.write(block);
        }
        stdin.write(suffix);
      });
      expect(oversized).toEqual({ errors: 1, exited: true, exitCode: 0 });
    },
    30_000,
  );
});
