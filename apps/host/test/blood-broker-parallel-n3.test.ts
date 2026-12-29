/*
 * Wave 6 Track 2 (`w6-n3-broker-parallel`) integration tests:
 * Proves non-blocking concurrent ACP `session.start` on the real compiled Blood
 * `yuki-server broker` binary over AF_UNIX via `LocalDaemon` and `RemoteProgram`.
 * Never touches live `~/.yuki`.
 */
import { Store } from "@yuki/host-core/store";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { LocalDaemon, type LocalDaemonOptions } from "../src/local-daemon";
import { RemoteProgram } from "../src/ssh/remote";

const migrationsDir = resolvePath(import.meta.dirname, "../src/migrations");
const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text.length > 0) {
        return text;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error(`Timed out waiting for file ${path}`);
}

async function waitPidDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  return !pidAlive(pid);
}

async function openDirectProgram(socketPath: string): Promise<{
  program: RemoteProgram;
  socket: Socket;
}> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const conn = createConnection(socketPath);
    conn.once("connect", () => {
      resolve(conn);
    });
    conn.once("error", reject);
  });
  const program = await RemoteProgram.openSocket(socket, {
    helloMs: 3000,
    requestMs: 8000,
  });
  return { program, socket };
}

function readProp(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null) {
    return undefined;
  }
  return Reflect.get(target, key);
}

function readChildPid(target: unknown): number {
  const value = readProp(target, "childPid");
  return typeof value === "number" ? value : 0;
}

function parseCommitBatch(raw: unknown): {
  connGen: number;
  sessionId: string;
  nativeId: string;
  turnId: string;
  batchSeq: number;
  toRemoteSeq: number;
  final: boolean;
} | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const connGen = readProp(raw, "connGen");
  const sessionId = readProp(raw, "sessionId");
  const nativeId = readProp(raw, "nativeId");
  const turnId = readProp(raw, "turnId");
  const batchSeq = readProp(raw, "batchSeq");
  const toRemoteSeq = readProp(raw, "toRemoteSeq");
  const isFinal = readProp(raw, "final");
  if (
    typeof connGen !== "number" ||
    typeof sessionId !== "string" ||
    typeof nativeId !== "string" ||
    typeof turnId !== "string" ||
    typeof batchSeq !== "number" ||
    typeof toRemoteSeq !== "number" ||
    typeof isFinal !== "boolean"
  ) {
    return null;
  }
  return {
    connGen,
    sessionId,
    nativeId,
    turnId,
    batchSeq,
    toRemoteSeq,
    final: isFinal,
  };
}

describe.skipIf(process.platform === "win32")(
  "N3 Blood broker non-blocking concurrent ACP session.start",
  () => {
    const dirs: string[] = [];
    const daemons: LocalDaemon[] = [];
    const programs: RemoteProgram[] = [];
    const sockets: Socket[] = [];
    const dbs: { close(): void }[] = [];
    const pidsToKill = new Set<number>();

    afterEach(async () => {
      for (const p of programs.splice(0)) {
        p.close();
      }
      for (const s of sockets.splice(0)) {
        s.destroy();
      }
      for (const d of daemons.splice(0)) {
        await d.stopBroker(true).catch(() => undefined);
        d.detach();
      }
      for (const pid of pidsToKill) {
        if (pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
      pidsToKill.clear();
      for (const db of dbs.splice(0)) {
        db.close();
      }
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(join(tempBaseDir, prefix));
      dirs.push(dir);
      return dir;
    }

    function makeBloodDaemon(
      dir: string,
      fingerprint: string,
      extra?: Partial<LocalDaemonOptions>,
    ): LocalDaemon {
      const db = openDatabase(":memory:");
      dbs.push(db);
      applyMigrations(db, loadMigrations(migrationsDir));
      const store = new Store(db);
      const daemon = new LocalDaemon({
        dataDir: dir,
        primaryId: "primary-blood-parallel",
        store,
        warn: () => undefined,
        options: {
          root: join(dir, "brokers"),
          fingerprint,
          backend: "blood",
          bloodServerBin,
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 3000, requestMs: 8000 },
          ...extra,
        },
      });
      daemons.push(daemon);
      return daemon;
    }

    const requireBloodBin =
      process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
      process.env.YUKI_TEST_SERVER_BIN !== undefined;
    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("opens 10 slow-handshake ACP sessions concurrently under 600ms while active session streams and timed-out sibling reaps cleanly", async () => {
      const dir = makeTempDir("yuki-n3-par-");
      const daemon = makeBloodDaemon(dir, "parallel-acp-open");
      const program = await daemon.ensureConnected();

      // 1. Open one active fast ACP session and subscribe to its commitBatch notifications.
      const activeScript = String.raw`while IFS= read -r line; do case "$line" in *\"method\":\"initialize\"*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n' ;; *\"method\":\"session/new\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"par-active"}}\n' ;; *\"method\":\"session/prompt\"*) sleep 0.12; printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"par-active","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"stream-alive"}}}}\n'; printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}\n' ;; esac; done`;
      const activeStarted = await program.request("session.start", {
        hostId: "host-active",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", activeScript],
          timeoutMs: 5000,
        },
      });
      expect(activeStarted.sessionId).toBe("par-active");
      const activePid = readChildPid(activeStarted);
      if (activePid > 0) {
        pidsToKill.add(activePid);
      }

      let activeStreamDoneAt = 0;
      let sawStreamAlive = false;
      const activeDone = new Promise<void>((resolve) => {
        program.on("session.commitBatch", (raw) => {
          const b = parseCommitBatch(raw);
          if (b === null) {
            return;
          }
          program.notify("session.commitAck", {
            connGen: b.connGen,
            sessionId: b.sessionId,
            nativeId: b.nativeId,
            turnId: b.turnId,
            batchSeq: b.batchSeq,
            ok: true,
            committedRemoteSeq: b.toRemoteSeq,
            committedEntrySeq: b.batchSeq,
          });
          const payload = JSON.stringify(raw);
          if (payload.includes("stream-alive")) {
            sawStreamAlive = true;
          }
          if (b.nativeId === "par-active" && b.final) {
            activeStreamDoneAt = performance.now();
            resolve();
          }
        });
      });

      // Kick off a streaming turn on the active session right before the concurrent open burst.
      const burstStart = performance.now();
      await program.control({
        sessionId: activeStarted.sessionId,
        op: "prompt",
        args: { input: "keep-streaming" },
      });

      // 2. Launch 10 slow-handshake ACP opens (200ms handshake delay each -> >= 2000ms if serialized!)
      //    PLUS 1 stalled open with 220ms deadline that spawns a background `sleep 60` grandchild.
      const stallPidFile = join(dir, "stall-pids.txt");
      const stallScript = String.raw`sleep 60 & gpid=$!; printf "%s %s\n" "$$" "$gpid" > "$1"; wait`;
      const stallResultPromise = (async (): Promise<unknown> => {
        try {
          await program.request("session.start", {
            hostId: "host-stall",
            runtimeId: "acp",
            installation: null,
            options: { cwd: dir },
            blood: {
              driverProtocol: "acp",
              acpCommand: "/bin/sh",
              acpArgs: ["-c", stallScript, "sh", stallPidFile],
              timeoutMs: 220,
            },
          });
          return null;
        } catch (error) {
          return error;
        }
      })();

      const parallelStarts = Array.from({ length: 10 }, async (_, idx) => {
        const sid = `par-slow-${idx}`;
        const slowScript = `while IFS= read -r line; do case "$line" in *\\"method\\":\\"initialize\\"*) sleep 0.2; printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\\n' ;; *\\"method\\":\\"session/new\\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${sid}"}}\\n' ;; esac; done`;
        return program.request("session.start", {
          hostId: `host-par-${idx}`,
          runtimeId: "acp",
          installation: null,
          options: { cwd: dir },
          blood: {
            driverProtocol: "acp",
            acpCommand: "/bin/sh",
            acpArgs: ["-c", slowScript],
            timeoutMs: 5000,
          },
        });
      });

      const opened = await Promise.all(parallelStarts);
      const parallelElapsedMs = performance.now() - burstStart;
      for (const s of opened) {
        const pid = readChildPid(s);
        if (pid > 0) {
          pidsToKill.add(pid);
        }
      }
      expect(opened).toHaveLength(10);
      // Revert-fails concurrency assertion: serialized 10 x 200ms would take >= 2,000ms!
      expect(parallelElapsedMs).toBeLessThan(600);

      // Active session MUST have completed streaming concurrently without waiting for slow opens!
      await activeDone;
      expect(sawStreamAlive).toBe(true);
      expect(activeStreamDoneAt - burstStart).toBeLessThan(600);

      // Stalled sibling MUST reject with timeout AND reap BOTH child & grandchild (0 orphans)!
      const stallError = await stallResultPromise;
      expect(stallError).toBeInstanceOf(Error);
      expect(String(stallError)).toMatch(/timed out|Timeout/iu);
      const stallPidText = await waitForFile(stallPidFile, 2000);
      const [childPidStr, grandchildPidStr] = stallPidText.split(/\s+/u);
      const stallChildPid = Number(childPidStr);
      const stallGrandchildPid = Number(grandchildPidStr);
      pidsToKill.add(stallChildPid);
      pidsToKill.add(stallGrandchildPid);
      expect(await waitPidDead(stallChildPid, 2000)).toBe(true);
      expect(await waitPidDead(stallGrandchildPid, 2000)).toBe(true);

      // Reopening the timed-out `hostId` MUST succeed immediately (single-driver lock released)!
      const quickScript = String.raw`while IFS= read -r line; do case "$line" in *\"method\":\"initialize\"*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n' ;; *\"method\":\"session/new\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"par-stall-reopened"}}\n' ;; esac; done`;
      const reopened = await program.request("session.start", {
        hostId: "host-stall",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", quickScript],
          timeoutMs: 5000,
        },
      });
      const reopenedPid = readChildPid(reopened);
      if (reopenedPid > 0) {
        pidsToKill.add(reopenedPid);
      }
      expect(reopened.sessionId).toBe("par-stall-reopened");
    });

    test("reaps in-flight ACP child process group and releases hostId when requesting client disconnects mid-handshake (PM 095)", async () => {
      const dir = makeTempDir("yuki-n3-disc-");
      const daemon = makeBloodDaemon(dir, "parallel-acp-disconnect");
      const primary = await daemon.ensureConnected();

      const secondary = await openDirectProgram(daemon.socketPath);
      programs.push(secondary.program);
      sockets.push(secondary.socket);

      const pidFile = join(dir, "disc-pids.txt");
      const stallScript = String.raw`sleep 60 & gpid=$!; printf "%s %s\n" "$$" "$gpid" > "$1"; wait`;
      const pending = (async (): Promise<null> => {
        try {
          await secondary.program.request("session.start", {
            hostId: "host-disconnect",
            runtimeId: "acp",
            installation: null,
            options: { cwd: dir },
            blood: {
              driverProtocol: "acp",
              acpCommand: "/bin/sh",
              acpArgs: ["-c", stallScript, "sh", pidFile],
              timeoutMs: 15_000,
            },
          });
        } catch {
          // Expected when secondary socket is destroyed mid-handshake.
        }
        return null;
      })();

      const pidText = await waitForFile(pidFile, 3000);
      const [childPidStr, grandchildPidStr] = pidText.split(/\s+/u);
      const childPid = Number(childPidStr);
      const grandchildPid = Number(grandchildPidStr);
      pidsToKill.add(childPid);
      pidsToKill.add(grandchildPid);

      // Hard-drop the requesting client mid-handshake.
      secondary.socket.destroy();
      await pending;

      // Broker MUST immediately abort & reap both child and grandchild and release `host-disconnect`.
      expect(await waitPidDead(childPid, 2500)).toBe(true);
      expect(await waitPidDead(grandchildPid, 2500)).toBe(true);

      const quickScript = String.raw`while IFS= read -r line; do case "$line" in *\"method\":\"initialize\"*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n' ;; *\"method\":\"session/new\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"disc-reopened"}}\n' ;; esac; done`;
      const reopened = await primary.request("session.start", {
        hostId: "host-disconnect",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", quickScript],
          timeoutMs: 5000,
        },
      });
      const reopenedPid = readChildPid(reopened);
      if (reopenedPid > 0) {
        pidsToKill.add(reopenedPid);
      }
      expect(reopened.sessionId).toBe("disc-reopened");
    });

    test("bounds handshake notification floods, delivers init commandsUpdated, validates envPairs strictly, and frees hostId on EOF", async () => {
      const dir = makeTempDir("yuki-n3-hardening-");
      const daemon = makeBloodDaemon(dir, "parallel-acp-hardening");
      const program = await daemon.ensureConnected();

      // 1. Handshake Phase 2 notification flood MUST NOT stall broker or explode RSS!
      const pad = "x".repeat(1024);
      const floodLine = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "flood-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: pad },
          },
        },
      });
      const floodScript = `read -r _init; printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\\n'; read -r _open; yes '${floodLine}'`;
      const floodResultPromise = (async (): Promise<unknown> => {
        try {
          await program.request("session.start", {
            hostId: "host-flood",
            runtimeId: "acp",
            installation: null,
            options: { cwd: dir },
            blood: {
              driverProtocol: "acp",
              acpCommand: "/bin/sh",
              acpArgs: ["-c", floodScript],
              timeoutMs: 600,
            },
          });
          return null;
        } catch (error) {
          return error;
        }
      })();

      await new Promise((resolve) => {
        setTimeout(resolve, 150);
      });
      const pingStart = performance.now();
      await program.request("daemon.status", {});
      const statusMs = performance.now() - pingStart;
      expect(statusMs).toBeLessThan(100);

      const floodErr = await floodResultPromise;
      expect(floodErr).toBeInstanceOf(Error);
      expect(String(floodErr)).toMatch(/timed out|Timeout/iu);

      if (
        process.platform === "linux" &&
        existsSync(`/proc/${program.hello.pid}/smaps_rollup`)
      ) {
        const smaps = readFileSync(
          `/proc/${program.hello.pid}/smaps_rollup`,
          "utf8",
        );
        const rssMatch = /^Rss:\s+(\d+)\s+kB/mu.exec(smaps);
        const rssKb = rssMatch ? Number(rssMatch[1]) : 0;
        // Previously spiked to 671–970 MiB; bounded early buffer keeps broker RSS < 50 MiB!
        expect(rssKb).toBeLessThan(50 * 1024);
      }

      // 2. Strict `session.acpEnvV1` validation rejects loader injection, non-string/non-array, NUL, and empty hasProfileEnv.
      const quickCmdScript = String.raw`while IFS= read -r line; do case "$line" in *\"method\":\"initialize\"*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false},"availableCommands":[{"name":"/testcmd","description":"demo"}]}}\n' ;; *\"method\":\"session/new\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"cmd-sess-1"}}\n' ;; esac; done`;
      for (const badBlood of [
        { envPairs: ["LD_PRELOAD=/tmp/evil.so", "YUKI_OK=1"] },
        { envPairs: ["DYLD_INSERT_LIBRARIES=/tmp/evil.dylib"] },
        { envPairs: ["NODE_OPTIONS=--require=/tmp/evil.js"] },
        { envPairs: ["YUKI_OK=a\u0000b"] },
        { hasProfileEnv: true, envPairs: [] },
      ]) {
        await expect(
          program.request("session.start", {
            hostId: "host-bad-env",
            runtimeId: "acp",
            installation: null,
            options: { cwd: dir },
            blood: {
              driverProtocol: "acp",
              acpCommand: "/bin/sh",
              acpArgs: ["-c", quickCmdScript],
              timeoutMs: 3000,
              ...badBlood,
            },
          }),
        ).rejects.toThrow(/forbidden|NUL|hasProfileEnv|KEY=VALUE/iu);
      }

      // 3. Init `availableCommands` MUST deliver `session.commandsUpdated` to the requesting client!
      const commandsUpdated = new Promise<string>((resolve) => {
        program.on("session.commandsUpdated", (raw) => {
          const text = JSON.stringify(raw);
          if (text.includes("testcmd")) {
            resolve(text);
          }
        });
      });
      const cmdStarted = await program.request("session.start", {
        hostId: "host-cmds",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", quickCmdScript],
          timeoutMs: 5000,
        },
      });
      const cmdPid = readChildPid(cmdStarted);
      if (cmdPid > 0) {
        pidsToKill.add(cmdPid);
      }
      expect(await commandsUpdated).toContain("testcmd");

      // 4. Natural ACP child EOF releases DriverRegistry lock so the same `hostId` can immediately reopen!
      const eofClosed = new Promise<void>((resolve) => {
        program.on("session.closed", (raw) => {
          if (JSON.stringify(raw).includes('"eof-sess-1"')) {
            resolve();
          }
        });
      });
      const eofScript = String.raw`read -r _i; printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n'; read -r _o; printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"eof-sess-1"}}\n'; sleep 0.08; exit 0`;
      const eofStarted = await program.request("session.start", {
        hostId: "host-eof-reuse",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", eofScript],
          timeoutMs: 5000,
        },
      });
      expect(eofStarted.sessionId).toBe("eof-sess-1");
      await eofClosed;

      const reopenScript = String.raw`while IFS= read -r line; do case "$line" in *\"method\":\"initialize\"*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n' ;; *\"method\":\"session/new\"*) printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"eof-sess-2"}}\n' ;; esac; done`;
      const reopenedAfterEof = await program.request("session.start", {
        hostId: "host-eof-reuse",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: "/bin/sh",
          acpArgs: ["-c", reopenScript],
          timeoutMs: 5000,
        },
      });
      const reopenPid = readChildPid(reopenedAfterEof);
      if (reopenPid > 0) {
        pidsToKill.add(reopenPid);
      }
      expect(reopenedAfterEof.sessionId).toBe("eof-sess-2");
    });
  },
);
