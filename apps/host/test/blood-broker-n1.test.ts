/*
 * Wave 1 Track N1 integration tests:
 * Connects Yuki's real `LocalDaemon` and `RemoteProgram` directly to the compiled
 * native Blood `yuki-server broker` binary in isolated temporary directories.
 * Never touches live `~/.yuki`.
 */
import { Store } from "@yuki/host-core/store";
import {
  encodeFrame,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  MAX_FRAME,
  parseJson,
  PROTOCOL,
} from "@yuki/remote-protocol";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { LocalDaemon, type LocalDaemonOptions } from "../src/local-daemon";
import { RemoteProgram, RemoteRefusal } from "../src/ssh/remote";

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

function readProp(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null) {
    return undefined;
  }
  return Reflect.get(target, key);
}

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

async function dialRaw(socketPath: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => {
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

async function openDirectProgram(socketPath: string): Promise<RemoteProgram> {
  const socket = await dialRaw(socketPath);
  return RemoteProgram.openSocket(socket, { helloMs: 3000, requestMs: 5000 });
}

describe.skipIf(process.platform === "win32")(
  "N1 Blood native local broker via real LocalDaemon & RemoteProgram",
  () => {
    const dirs: string[] = [];
    const daemons: LocalDaemon[] = [];
    const programs: RemoteProgram[] = [];
    const sockets: Socket[] = [];
    const servers: Server[] = [];
    const dbs: { close(): void }[] = [];
    const pidsToKill = new Set<number>();

    afterEach(async () => {
      for (const p of programs.splice(0)) {
        p.close();
      }
      for (const s of sockets.splice(0)) {
        s.destroy();
      }
      await Promise.all(
        servers.splice(0).map(
          async (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => {
                resolve();
              });
            }),
        ),
      );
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
        primaryId: "primary-blood",
        store,
        warn: () => undefined,
        options: {
          root: join(dir, "brokers"),
          fingerprint,
          backend: "blood",
          bloodServerBin,
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 3000, requestMs: 5000 },
          ...extra,
        },
      });
      daemons.push(daemon);
      return daemon;
    }

    it("rejects a failed broker spawn without crashing the host", async () => {
      const dir = makeTempDir("yuki-n1-spawn-");
      const bin = join(dir, "not-executable");
      writeFileSync(bin, "", { mode: 0o600 });
      const daemon = makeBloodDaemon(dir, "spawn-failure", {
        bloodServerBin: bin,
      });
      await expect(daemon.ensureConnected()).rejects.toMatchObject({
        code: "EACCES",
      });
    });

    // Clean checkouts without a pre-built binary skip unless native enforcement is active
    // (`server:test` sets YUKI_TEST_SERVER_BIN & YUKI_REQUIRE_BLOOD_BIN=1).
    const requireBloodBin =
      process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
      process.env.YUKI_TEST_SERVER_BIN !== undefined;
    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));
    test("ACP rejects unsupported launch policy and image input even if the CLI advertises images", async () => {
      const dir = makeTempDir("yuki-f6-acp-");
      const daemon = makeBloodDaemon(dir, "acp-policy", {
        acpCommand: process.execPath,
        acpArgs: [
          join(import.meta.dirname, "fixtures/mock-acp-agent.mjs"),
          "--images",
          "true",
        ],
      });
      const program = await daemon.ensureConnected();
      const blood = daemon.bloodLaunchFor(
        { id: "chat", runtime: "acp", model: null },
        { machineId: null, model: null },
      );
      const opening = {
        hostId: "chat",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: { ...blood },
      };
      await expect(
        program.request("session.start", {
          ...opening,
          blood: { ...blood, restricted: true },
        }),
      ).rejects.toThrow(/Leader/u);
      await expect(
        program.request("session.start", {
          ...opening,
          profile: { id: crypto.randomUUID() },
        }),
      ).rejects.toThrow(/profile/u);
      const started = await program.request("session.start", opening);
      expect(started.capabilities.images).toBe(false);
      expect(started.sessionId).toBe("mock-acp-sess-1");
      const other = await openDirectProgram(daemon.socketPath);
      programs.push(other);
      await expect(
        other.request("session.attach", {
          sessionId: started.sessionId,
          afterSeq: -1,
          hostId: "chat",
          runtimeId: "acp",
          expectedLaunch: { restricted: true },
        }),
      ).rejects.toThrow(/identity mismatch/u);
      // The original owner can still exercise input validation after the refused takeover.
      await expect(
        program.control({
          sessionId: started.sessionId,
          op: "prompt",
          args: {
            input: "caption",
            options: { images: [{ path: join(dir, "unread.png") }] },
          },
        }),
      ).rejects.toThrow(/images/u);
    });

    test("ACP preserves negotiated controls on takeover and only applies a steer to its owner", async () => {
      const dir = makeTempDir("n2-");
      const daemon = makeBloodDaemon(dir, "n2", {
        acpCommand: process.execPath,
        acpArgs: [
          join(repoRoot, "apps/host/test/fixtures/acp-extensions/agent.mjs"),
        ],
      });
      const program = await daemon.ensureConnected();
      const blood = daemon.bloodLaunchFor(
        { id: "chat", runtime: "acp", model: null },
        { machineId: null, model: null },
      );
      const opening = {
        hostId: "chat",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: { ...blood },
      };
      const started = await program.request("session.start", opening);
      expect(started.members.steer).toBe(true);
      expect(started.members.withdraw).toBe(true);
      expect(started.members.goal).toBe(true);
      const sessionId = started.sessionId;
      const options = { turnId: "one", inputId: "input" };
      const prompt = {
        input: "goal",
        turnId: "one",
        options,
        goal: { action: "set", objective: "work" },
      };
      await program.control({ sessionId, op: "prompt", args: prompt });
      const previous = { input: "delayed", turnId: "one" };
      const delayed = await program.control({
        sessionId,
        op: "steer",
        args: previous,
      });
      expect(delayed.kind).toBe("accepted");
      const other = await openDirectProgram(daemon.socketPath);
      programs.push(other);
      const records: string[] = [];
      other.on("session.record", (frame) => {
        records.push(JSON.stringify(frame));
      });
      other.on("session.commitBatch", (batch) => {
        other.notify("session.commitAck", {
          connGen: batch.connGen,
          sessionId: batch.sessionId,
          nativeId: batch.nativeId,
          turnId: batch.turnId,
          batchSeq: batch.batchSeq,
          ok: true,
          committedRemoteSeq: batch.commitCursorSeq ?? batch.toRemoteSeq,
          committedEntrySeq: 1,
        });
      });
      const attached = await other.request("session.attach", {
        sessionId,
        afterSeq: -1,
        hostId: "chat",
        runtimeId: "acp",
      });
      expect(attached.capabilities).toEqual(started.capabilities);
      await vi.waitFor(() => {
        expect(records.join(" ")).toContain("session_metadata");
      });
      const goal = await other.control({ sessionId, op: "goalRead" });
      expect(goal).toMatchObject({
        goal: { objective: "work", status: "active" },
      });
      const args = { input: "steered", turnId: "one" };
      const steer = { sessionId, op: "steer" as const, args };
      const stale = await program.control(steer);
      expect(stale.kind).toBe("rejected");
      const old = { ...args, turnId: "old" };
      await expect(other.control({ ...steer, args: old })).rejects.toThrow(
        /active turn/u,
      );
      const accepted = await other.control(steer);
      expect(accepted.kind).toBe("accepted");
      await vi.waitFor(() => {
        expect(records.join(" ")).toContain("turn_ended");
      });
      expect(
        records.filter((r) => r.includes('"outcome":"applied"')),
      ).toHaveLength(1);
      expect(
        records.filter((r) => r.includes('"kind":"usage_delta"')),
      ).toHaveLength(1);
      await other.control({ sessionId, op: "dispose" });
    });

    test("leaves a replacement at the socket path intact on shutdown", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-n1-replace-");
      const daemon = makeBloodDaemon(dir, "replace");
      const program = await daemon.ensureConnected();
      const pid = program.hello.pid;
      pidsToKill.add(pid);
      renameSync(daemon.socketPath, join(dir, "old.sock"));
      writeFileSync(daemon.socketPath, "replacement");
      await program.request("daemon.stop", { ifIdle: true });
      program.close();
      await vi.waitFor(() => {
        expect(pidAlive(pid)).toBe(false);
      });
      pidsToKill.delete(pid);
      expect(readFileSync(daemon.socketPath, "utf8")).toBe("replacement");
    });

    test("1. interleaves two concurrent sessions, disconnects/reattaches reader losslessly from afterSeq, drains, and exits cleanly", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-n1-stream-");
      const daemon = makeBloodDaemon(dir, "fp-n1-stream", {
        backend: "auto",
      });

      const primary = await daemon.ensureConnected();
      const hello1 = primary.hello;
      expect(hello1.name).toBe("yuki-broker-blood");
      expect(hello1.protocol).toBe(PROTOCOL);
      expect(hello1.sha256).toBe("fp-n1-stream");
      expect(hello1.pid).toBeGreaterThan(0);
      expect(readProp(hello1, "connGen")).toBe(1);
      pidsToKill.add(hello1.pid);

      // Track all interleaved records arriving on primary connection.
      const order: { sessionId: string; seq: number }[] = [];
      const primarySeqs = new Map<string, number[]>();
      primary.on("session.record", (params) => {
        const sid = String(params.sessionId);
        const seq = Number(params.seq);
        order.push({ sessionId: sid, seq });
        const list = primarySeqs.get(sid) ?? [];
        list.push(seq);
        primarySeqs.set(sid, list);
      });

      const s1 = await primary.startSession({
        hostId: "host-s1",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });
      const s2 = await primary.startSession({
        hostId: "host-s2",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });

      // Second independent RemoteProgram reader attaches to s1 before streaming begins.
      const reader2 = await openDirectProgram(daemon.socketPath);
      programs.push(reader2);
      expect(readProp(reader2.hello, "connGen")).toBe(2);

      const reader2S1Seqs: number[] = [];
      reader2.on("session.record", (params) => {
        if (params.sessionId === s1.sessionId) {
          reader2S1Seqs.push(Number(params.seq));
        }
      });
      const attach2 = await reader2.request("session.attach", {
        sessionId: s1.sessionId,
        afterSeq: -1,
      });
      expect(attach2.fromSeq).toBe(-1);
      expect(attach2.toSeq).toBe(s1.lastSeq);

      // Fire interleaved timed streaming prompts on BOTH sessions concurrently.
      const streamOpts = { emitChunks: 6, streamDelayMs: 15 };
      await Promise.all([
        primary.control({
          sessionId: s1.sessionId,
          op: "prompt",
          args: {
            input: "alpha",
            options: { inputId: crypto.randomUUID(), ...streamOpts },
          },
        }),
        primary.control({
          sessionId: s2.sessionId,
          op: "prompt",
          args: {
            input: "beta",
            options: { inputId: crypto.randomUUID(), ...streamOpts },
          },
        }),
      ]);

      // Wait until reader2 has received at least 4 records of s1, then disconnect reader2 mid-stream!
      await vi.waitFor(() => {
        expect(reader2S1Seqs.length).toBeGreaterThanOrEqual(4);
      });
      const disconnectAfterSeq = reader2S1Seqs.at(-1);
      if (disconnectAfterSeq === undefined) {
        throw new Error("expected reader2 to have received records");
      }
      reader2.close();

      // Wait for both sessions to finish all 6 streamed chunks + turn_ended on primary.
      // Expected records per session: 1 init + 1 req + 1 resp + 6 chunks + 1 turn_ended = 10 (seq 0..9).
      await vi.waitFor(
        () => {
          expect(primarySeqs.get(s1.sessionId)?.length).toBe(10);
          expect(primarySeqs.get(s2.sessionId)?.length).toBe(10);
        },
        { timeout: 5000 },
      );

      // Confirm true interleaving across both concurrent sessions.
      let switches = 0;
      for (let i = 1; i < order.length; i++) {
        if (order[i]?.sessionId !== order[i - 1]?.sessionId) {
          switches += 1;
        }
      }
      expect(switches).toBeGreaterThanOrEqual(2);

      // Reconnect reader3 and reattach to s1 strictly from `disconnectAfterSeq`.
      const reader3 = await openDirectProgram(daemon.socketPath);
      programs.push(reader3);
      expect(readProp(reader3.hello, "connGen")).toBe(3);

      const reader3S1Seqs: number[] = [];
      reader3.on("session.record", (params) => {
        if (params.sessionId === s1.sessionId) {
          reader3S1Seqs.push(Number(params.seq));
        }
      });
      const attach3 = await reader3.request("session.attach", {
        sessionId: s1.sessionId,
        afterSeq: disconnectAfterSeq,
      });
      expect(attach3.fromSeq).toBe(disconnectAfterSeq);
      expect(attach3.toSeq).toBe(9);
      expect(attach3.replayed).toBe(9 - disconnectAfterSeq);

      // Combined records from reader2 + reader3 must be dense 0..9 with zero gaps and zero duplicates.
      const stitched = [...reader2S1Seqs, ...reader3S1Seqs];
      expect(stitched).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const serverCopy = await reader3.request("session.records", {
        sessionId: s1.sessionId,
      });
      expect(serverCopy.records.map((r) => r.seq)).toEqual(stitched);
      reader3.close();

      // Dispose both sessions, observe session.closed, and verify atomic ifIdle drain + clean exit.
      const closedIds = new Set<string>();
      primary.on("session.closed", (params) => {
        closedIds.add(String(params.sessionId));
      });
      await primary.control({ sessionId: s1.sessionId, op: "dispose" });
      await primary.control({ sessionId: s2.sessionId, op: "dispose" });
      await vi.waitFor(() => {
        expect(closedIds.has(s1.sessionId)).toBe(true);
        expect(closedIds.has(s2.sessionId)).toBe(true);
      });

      // Verify ack counter progressed on primary RemoteProgram before drain.
      expect(primary.applied).toBeGreaterThanOrEqual(24);
      const ping = await primary.request("ping", {});
      expect(ping.pid).toBe(hello1.pid);

      const stopReply = await primary.request("daemon.stop", {
        ifIdle: true,
      });
      expect(stopReply).toEqual({ stopping: true, sessions: 0 });
      primary.close();

      await vi.waitFor(
        () => {
          expect(pidAlive(hello1.pid)).toBe(false);
          expect(existsSync(daemon.socketPath)).toBe(false);
        },
        { timeout: 5000 },
      );
    });

    test("2. resolves concurrent broker startup races on the same root without deleting journals (094 / A-NEG-01)", async () => {
      const dir = makeTempDir("yuki-n1-race094-");
      const daemon = makeBloodDaemon(dir, "fp-race");
      const primary = await daemon.ensureConnected();
      const ownerPid = primary.hello.pid;
      pidsToKill.add(ownerPid);

      // Create an active session so a real UUID journal segment exists on disk.
      const started = await primary.startSession({
        hostId: "host-094",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });
      await primary.control({
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "keep-my-journal" },
      });
      const journalDir = join(daemon.root, "journal");
      const beforeDirs = readdirSync(journalDir);
      expect(beforeDirs.length).toBe(1);

      // Spawn a competing broker targeting the EXACT same root.
      const loserExit = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          bloodServerBin,
          ["broker", "--root", daemon.root, "--fingerprint", "fp-race"],
          { stdio: "ignore" },
        );
        child.once("error", reject);
        child.once("exit", (code) => {
          resolve(code);
        });
      });
      expect(loserExit).toBe(0);

      // Owner broker must remain alive with the SAME PID and intact journal directory & records.
      const ping = await primary.request("ping", {});
      expect(ping.pid).toBe(ownerPid);
      expect(readdirSync(journalDir)).toEqual(beforeDirs);
      const recs = await primary.request("session.records", {
        sessionId: started.sessionId,
      });
      expect(recs.records.length).toBeGreaterThanOrEqual(4);

      // Cold-start race: two brokers launched simultaneously on a fresh root -> one exits 0, one wins.
      const coldRoot = join(dir, "cold-race-root");
      mkdirSync(coldRoot, { recursive: true, mode: 0o700 });
      const c1 = spawn(
        bloodServerBin,
        ["broker", "--root", coldRoot, "--fingerprint", "fp-cold"],
        { stdio: "ignore" },
      );
      const c2 = spawn(
        bloodServerBin,
        ["broker", "--root", coldRoot, "--fingerprint", "fp-cold"],
        { stdio: "ignore" },
      );
      if (c1.pid !== undefined) {
        pidsToKill.add(c1.pid);
      }
      if (c2.pid !== undefined) {
        pidsToKill.add(c2.pid);
      }

      const firstExit = await Promise.race([
        new Promise<{ who: number; code: number | null }>((resolve) => {
          c1.once("exit", (code) => {
            resolve({ who: 1, code });
          });
        }),
        new Promise<{ who: number; code: number | null }>((resolve) => {
          c2.once("exit", (code) => {
            resolve({ who: 2, code });
          });
        }),
      ]);
      expect(firstExit.code).toBe(0);

      const coldSocket = join(coldRoot, "run", "agent-1.sock");
      const winner = await vi.waitFor(
        async () => openDirectProgram(coldSocket),
        {
          timeout: 5000,
        },
      );
      programs.push(winner);
      expect(winner.hello.sha256).toBe("fp-cold");
      const winnerPid = winner.hello.pid;
      pidsToKill.add(winnerPid);
      await winner.request("daemon.stop", { force: true });
      winner.close();
      await vi.waitFor(() => {
        expect(pidAlive(winnerPid)).toBe(false);
      });
    });

    test("3. cleans up resources on pre-publication failure, isolates colliding session IDs, and enforces already_exists (095 / A-NEG-02,03,13)", async () => {
      const dir = makeTempDir("yuki-n1-pub095-");
      const daemon = makeBloodDaemon(dir, "fp-pub095");
      const program = await daemon.ensureConnected();
      pidsToKill.add(program.hello.pid);

      // A-NEG-02: failure reading initial records before publication must clean up journal & startingHostIds.
      const failOpts = { cwd: dir, failBeforePublish: true };
      await expect(
        program.startSession({
          hostId: "host-fail-once",
          runtimeId: "blood-echo",
          installation: null,
          options: failOpts,
        }),
      ).rejects.toMatchObject({
        remoteCode: ErrorCode.runtime_error,
      });

      const statusAfterFail = await program.request("daemon.status", {});
      expect(statusAfterFail.sessions).toHaveLength(0);
      const journalDir = join(daemon.root, "journal");
      expect(readdirSync(journalDir)).toHaveLength(0);

      // Leader preload failure returns -32016 and leaves zero leaked sessions/journals.
      const leaderFailOpts = { cwd: dir, leaderMcpPreloadFail: true };
      await expect(
        program.startSession({
          hostId: "host-fail-once",
          runtimeId: "blood-echo",
          installation: null,
          options: leaderFailOpts,
        }),
      ).rejects.toMatchObject({
        remoteCode: ErrorCode.leader_mcp_preload,
      });
      expect(readdirSync(journalDir)).toHaveLength(0);

      // Retrying the SAME hostId succeeds (startingHostIds cleaned up).
      const slashOpts = {
        cwd: dir,
        restricted: true,
        sessionId: "team/alpha",
      };
      const recovered = await program.startSession({
        hostId: "host-fail-once",
        runtimeId: "blood-echo",
        installation: null,
        options: slashOpts,
      });
      expect(recovered.sessionId).toBe("team/alpha");

      // A-NEG-13: duplicate live hostId returns already_exists (-32006) with restricted/runtimeId/cwd metadata.
      let dupError: unknown = undefined;
      try {
        await program.startSession({
          hostId: "host-fail-once",
          runtimeId: "blood-echo",
          installation: null,
          options: { cwd: dir },
        });
      } catch (error) {
        dupError = error;
      }
      if (!(dupError instanceof RemoteRefusal)) {
        throw new Error("expected RemoteRefusal for duplicate hostId");
      }
      expect(dupError.remoteCode).toBe(ErrorCode.already_exists);
      expect(dupError.data).toMatchObject({
        sessionId: "team/alpha",
        restricted: true,
        runtimeId: "blood-echo",
        cwd: dir,
      });

      // A-NEG-03: colliding external session IDs ("team/alpha" vs "team_alpha") get distinct UUID journal dirs.
      const underscoreOpts = { cwd: dir, sessionId: "team_alpha" };
      const second = await program.startSession({
        hostId: "host-collide-2",
        runtimeId: "blood-echo",
        installation: null,
        options: underscoreOpts,
      });
      expect(second.sessionId).toBe("team_alpha");
      await program.control({
        sessionId: "team/alpha",
        op: "prompt",
        args: { input: "only-in-slash" },
      });
      await program.control({
        sessionId: "team_alpha",
        op: "prompt",
        args: { input: "only-in-underscore" },
      });
      const jdirs = readdirSync(journalDir);
      expect(jdirs).toHaveLength(2);
      expect(jdirs.every((name) => !name.includes("team"))).toBe(true);
      const r1 = await program.request("session.records", {
        sessionId: "team/alpha",
      });
      const r2 = await program.request("session.records", {
        sessionId: "team_alpha",
      });
      expect(JSON.stringify(r1.records)).toContain("only-in-slash");
      expect(JSON.stringify(r1.records)).not.toContain("only-in-underscore");
      expect(JSON.stringify(r2.records)).toContain("only-in-underscore");
      expect(JSON.stringify(r2.records)).not.toContain("only-in-slash");
    });

    test("4. legacy generation returns busy (-32007) while work exists without deleting directory, then drains cleanly once idle (099 / A-NEG-05)", async () => {
      const dir = makeTempDir("yuki-n1-gen099-");
      const host1 = makeBloodDaemon(dir, "fp-v1");
      const p1 = await host1.ensureConnected();
      const v1Pid = p1.hello.pid;
      pidsToKill.add(v1Pid);

      const started = await p1.startSession({
        hostId: "host-legacy-1",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });
      // Host 1 detaches without stopping the broker (postmortem 099).
      host1.detach();
      expect(pidAlive(v1Pid)).toBe(true);
      const v1Root = host1.root;
      expect(existsSync(v1Root)).toBe(true);

      // Host 2 starts with new generation fingerprint on the same baseRoot.
      const host2 = makeBloodDaemon(dir, "fp-v2");
      const joined = await host2.tryConnectExisting();
      expect(joined).toBe(true);
      expect(host2.legacyGenerations()).toHaveLength(1);
      expect(host2.legacyGenerations()[0]?.pid).toBe(v1Pid);
      expect(
        host2.isDrainingRuntimes(host2.runtimesForSession(started.sessionId)),
      ).toBe(true);

      // Direct atomic ifIdle stop on Gen-1 MUST refuse with -32007 busy and preserve gen-fp-v1 directory.
      const legacyProgram = host2.allPrograms()[0];
      if (legacyProgram === undefined) {
        throw new Error("expected legacy program to be connected");
      }
      await expect(
        legacyProgram.request("daemon.stop", { ifIdle: true }),
      ).rejects.toMatchObject({
        remoteCode: ErrorCode.busy,
      });
      expect(existsSync(v1Root)).toBe(true);
      expect(pidAlive(v1Pid)).toBe(true);

      // Dispose the session on Gen-1 and trigger drain -> Gen-1 stops cleanly and its directory is removed!
      await legacyProgram.control({
        sessionId: started.sessionId,
        op: "dispose",
      });
      host2.triggerDrain();

      await vi.waitFor(
        () => {
          expect(host2.legacyGenerations()).toHaveLength(0);
          expect(pidAlive(v1Pid)).toBe(false);
          expect(existsSync(v1Root)).toBe(false);
        },
        { timeout: 6000 },
      );
    });

    test("5. isolates slow clients, rejects oversized frames, substitutes left-out records, and enforces gap/idempotency rules (A-NEG-06..09,14)", async () => {
      const dir = makeTempDir("yuki-n1-bp-");
      const daemon = makeBloodDaemon(dir, "fp-bp", {
        ackWindow: 2,
        retainBytes: 2048,
        journalBytes: 4096,
        remote: { helloMs: 3000, requestMs: 5000, keepaliveMs: 50 },
      });
      const healthy = await daemon.ensureConnected();
      pidsToKill.add(healthy.hello.pid);

      // Verify 0700 run dir and 0600 socket permissions (A-NEG-14).
      const runMode = statSync(join(daemon.root, "run")).mode & 0o777;
      const sockMode = statSync(daemon.socketPath).mode & 0o777;
      expect(runMode).toBe(0o700);
      expect(sockMode).toBe(0o600);

      // A-NEG-06 (wire): rogue client sending oversized frame header (> MAX_FRAME) is disconnected immediately.
      const rogue = await dialRaw(daemon.socketPath);
      sockets.push(rogue);
      const rogueClosed = new Promise<void>((resolve) => {
        rogue.once("close", () => {
          resolve();
        });
      });
      const badHeader = Buffer.alloc(13);
      badHeader.writeUInt8(FrameType.Regular, 0);
      badHeader.writeUInt32BE(1, 1);
      badHeader.writeUInt32BE(0, 5);
      badHeader.writeUInt32BE(MAX_FRAME + 1024, 9);
      rogue.write(badHeader);
      await rogueClosed;

      // Healthy client is completely unaffected.
      const pingOk = await healthy.request("ping", {});
      expect(pingOk.pid).toBe(healthy.hello.pid);

      // Start two sessions: sBackpressure and sibling sHealthy.
      const sBp = await healthy.startSession({
        hostId: "host-bp",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });
      const sHealthy = await healthy.startSession({
        hostId: "host-healthy",
        runtimeId: "blood-echo",
        installation: null,
        options: { cwd: dir },
      });

      // Raw slow client attaches to sBp and NEVER sends any frame advancing `ack` past 0 (ackWindow = 2).
      const slowSock = await dialRaw(daemon.socketPath);
      sockets.push(slowSock);
      const slowDecoder = new FrameDecoder();
      const slowRecordSeqs: number[] = [];
      let slowAttached = false;
      slowSock.on("data", (chunk: Buffer) => {
        for (const frame of [
          ...slowDecoder.feed(chunk),
          ...slowDecoder.flush(),
        ]) {
          if (frame.type !== FrameType.Regular) {
            continue;
          }
          const msg = parseJson(frame.payload);
          if ("method" in msg && msg.method === "session.record") {
            slowRecordSeqs.push(Number(msg.params?.seq));
          } else if ("id" in msg && msg.id === 1) {
            slowAttached = true;
          }
        }
      });
      slowSock.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "session.attach",
            params: { sessionId: sBp.sessionId, afterSeq: -1 },
          },
          1,
          0,
        ),
      );
      await vi.waitFor(() => {
        expect(slowAttached).toBe(true);
      });
      expect(slowRecordSeqs).toEqual([0]);

      // Drive 5 chunks on sBp and 4 chunks on sibling sHealthy.
      const healthySiblingSeqs: number[] = [];
      healthy.on("session.record", (params) => {
        if (params.sessionId === sHealthy.sessionId) {
          healthySiblingSeqs.push(Number(params.seq));
        }
      });
      const bpOpts = { emitChunks: 5 };
      const siblingOpts = { emitChunks: 4 };
      await healthy.control({
        sessionId: sBp.sessionId,
        op: "prompt",
        args: {
          input: "burst",
          options: { inputId: crypto.randomUUID(), ...bpOpts },
        },
      });
      await healthy.control({
        sessionId: sHealthy.sessionId,
        op: "prompt",
        args: {
          input: "sibling",
          options: { inputId: crypto.randomUUID(), ...siblingOpts },
        },
      });

      // Sibling healthy session gets ALL its records immediately, while slow client is capped at ackWindow = 2!
      await vi.waitFor(() => {
        expect(healthySiblingSeqs.length).toBe(7); // req + resp + 4 chunks + turn_ended
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      expect(slowRecordSeqs.length).toBe(2);

      // Sending a KeepAlive carrying updated ack=2 unblocks slow client for the next window!
      slowSock.write(encodeFrame(FrameType.KeepAlive, 2, 2, ""));
      await vi.waitFor(() => {
        expect(slowRecordSeqs.length).toBe(4);
      });
      slowSock.destroy();

      // A-NEG-06 (record): oversized record (> RECORD_MAX) becomes yuki/record-left-out + notification.
      const leftOutNotices: Record<string, unknown>[] = [];
      healthy.on("session.record_left_out", (params) => {
        leftOutNotices.push(params);
      });
      const oversizedOpts = { oversizedRecordBytes: MAX_FRAME + 2048 };
      await healthy.control({
        sessionId: sHealthy.sessionId,
        op: "prompt",
        args: {
          input: "after-big",
          options: { inputId: crypto.randomUUID(), ...oversizedOpts },
        },
      });
      await vi.waitFor(() => {
        expect(leftOutNotices.length).toBe(1);
      });
      const healthyRecs = await healthy.request("session.records", {
        sessionId: sHealthy.sessionId,
      });
      expect(
        healthyRecs.records.some(
          (r) => r.kind === "frame" && r.body.type === "yuki/record-left-out",
        ),
      ).toBe(true);

      // A-NEG-07: invalid afterSeq (-2 and > lastSeq) rejected with bad_request (-32008).
      await expect(
        healthy.request("session.attach", {
          sessionId: sHealthy.sessionId,
          afterSeq: -2,
        }),
      ).rejects.toMatchObject({ remoteCode: ErrorCode.bad_request });
      await expect(
        healthy.request("session.attach", {
          sessionId: sHealthy.sessionId,
          afterSeq: 999_999,
        }),
      ).rejects.toMatchObject({ remoteCode: ErrorCode.bad_request });

      // A-NEG-09: clientOperationId idempotency & conflicting payloadFingerprint refusal (-32008).
      const idemp1 = await healthy.control({
        sessionId: sHealthy.sessionId,
        op: "prompt",
        args: { input: "idemp-msg" },
        clientOperationId: "op-idemp-1",
        payloadFingerprint: "fp-aaa",
      });
      const idemp2 = await healthy.control({
        sessionId: sHealthy.sessionId,
        op: "prompt",
        args: { input: "idemp-msg" },
        clientOperationId: "op-idemp-1",
        payloadFingerprint: "fp-aaa",
      });
      expect(idemp2).toEqual(idemp1);
      await expect(
        healthy.control({
          sessionId: sHealthy.sessionId,
          op: "prompt",
          args: { input: "other-msg" },
          clientOperationId: "op-idemp-1",
          payloadFingerprint: "fp-bbb",
        }),
      ).rejects.toMatchObject({ remoteCode: ErrorCode.bad_request });

      // A-NEG-08: push enough records on sBp to evict seq 0 from both 2 KiB memory & 4 KiB disk WAL -> gap (-32001).
      const bigText = "G".repeat(600);
      for (let i = 0; i < 12; i++) {
        await healthy.control({
          sessionId: sBp.sessionId,
          op: "prompt",
          args: { input: `${i}-${bigText}` },
        });
      }
      const gapReader = await openDirectProgram(daemon.socketPath);
      programs.push(gapReader);
      let gapErr: unknown = undefined;
      try {
        await gapReader.request("session.attach", {
          sessionId: sBp.sessionId,
          afterSeq: -1,
        });
      } catch (error) {
        gapErr = error;
      }
      if (!(gapErr instanceof RemoteRefusal)) {
        throw new Error("expected RemoteRefusal for evicted afterSeq gap");
      }
      expect(gapErr.remoteCode).toBe(ErrorCode.gap);
      expect(gapErr.data).toMatchObject({
        sessionId: sBp.sessionId,
        afterSeq: -1,
      });
      // Session itself was NOT destroyed by the gap refusal.
      const st = await gapReader.request("daemon.status", {});
      expect(st.sessions.find((s) => s.sessionId === sBp.sessionId)?.live).toBe(
        true,
      );
    });

    test("6. cleans up sockets, handles, process groups, journals, and hostId locks on handshake timeout (095)", async () => {
      const dir = makeTempDir("yuki-n1-hstimeout-");

      // Part A: Host <-> Broker socket handshake timeout destroys client & peer sockets with zero leaked handles.
      const stallSockPath = join(dir, "stalled-broker.sock");
      let peerClosed = false;
      const peerSockets: Socket[] = [];
      const stalledServer = createServer((peer) => {
        peerSockets.push(peer);
        sockets.push(peer);
        peer.resume();
        peer.once("close", () => {
          peerClosed = true;
        });
        // Intentionally never reply to `client.hello` / `hello`.
      });
      servers.push(stalledServer);
      await new Promise<void>((resolve, reject) => {
        stalledServer.once("error", reject);
        stalledServer.listen(stallSockPath, () => {
          resolve();
        });
      });

      const clientSock = await dialRaw(stallSockPath);
      sockets.push(clientSock);
      await expect(
        RemoteProgram.openSocket(clientSock, {
          helloMs: 120,
          requestMs: 500,
        }),
      ).rejects.toThrow(/timed out|hello/iu);
      expect(clientSock.destroyed).toBe(true);
      await vi.waitFor(
        () => {
          expect(peerClosed).toBe(true);
        },
        { timeout: 2000 },
      );
      expect(peerSockets).toHaveLength(1);

      // Part B: Blood Broker <-> ACP subprocess handshake timeout reaps process group,
      // leaves zero sessions/journals, and releases hostId reservation for immediate retry (Postmortem 095).
      const grandchildPidFile = join(dir, "stalled-acp-grandchild.pid");
      const stallScript = join(dir, "stalled-acp.sh");
      writeFileSync(
        stallScript,
        `#!/bin/sh
sleep 60 &
printf '%s\\n' "$!" > ${JSON.stringify(grandchildPidFile)}
wait
`,
        { mode: 0o755 },
      );

      const daemon = makeBloodDaemon(dir, "fp-hstimeout-095", {
        acpCommand: "/bin/sh",
        acpArgs: [stallScript],
      });
      const program = await daemon.ensureConnected();
      pidsToKill.add(program.hello.pid);

      const stalledLaunch = daemon.bloodLaunchFor(
        { id: "host-timeout-095", runtime: "acp", model: null },
        { machineId: null, model: null },
      );
      if (stalledLaunch === null) {
        throw new Error("expected ACP bloodLaunchFor payload");
      }

      await expect(
        program.request("session.start", {
          hostId: "host-timeout-095",
          runtimeId: "acp",
          installation: null,
          options: { cwd: dir },
          blood: { ...stalledLaunch, timeoutMs: 250 },
        }),
      ).rejects.toMatchObject({
        remoteCode: ErrorCode.runtime_error,
      });

      const statusAfterTimeout = await program.request("daemon.status", {});
      expect(statusAfterTimeout.sessions).toHaveLength(0);
      const journalDir = join(daemon.root, "journal");
      expect(readdirSync(journalDir)).toHaveLength(0);

      if (existsSync(grandchildPidFile)) {
        const gpid = Number(readFileSync(grandchildPidFile, "utf8").trim());
        if (Number.isInteger(gpid) && gpid > 0) {
          pidsToKill.add(gpid);
          await vi.waitFor(
            () => {
              expect(pidAlive(gpid)).toBe(false);
            },
            { timeout: 2500 },
          );
          pidsToKill.delete(gpid);
        }
      }

      // Retrying the exact same hostId against a healthy ACP CLI succeeds (DriverRegistry released cleanly).
      const healthyStart = await program.request("session.start", {
        hostId: "host-timeout-095",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [join(import.meta.dirname, "fixtures/mock-acp-agent.mjs")],
          timeoutMs: 4000,
        },
      });
      expect(healthyStart.sessionId).toBe("mock-acp-sess-1");
      await program.control({
        sessionId: healthyStart.sessionId,
        op: "dispose",
      });
    });

    test("7. keeps client wire version, Broker PROTOCOL+capabilities, and ACP protocol version independent across generation upgrade & drain", async () => {
      const dir = makeTempDir("yuki-n1-versions-");

      // Axis 1 (Client <-> Host wire protocol, ADR-0012): explicit integer version independent of Broker & ACP.
      const { PROTOCOL_VERSION: clientWireProtocolVersion } = await import(
        "@yuki/client-wire-proto"
      );
      expect(clientWireProtocolVersion).toBeGreaterThanOrEqual(1);

      // Axis 2 (Broker transport PROTOCOL): mismatched Broker protocol version MUST be rejected cleanly.
      const mismatchSockPath = join(dir, "bad-proto.sock");
      const mismatchServer = createServer((peer) => {
        sockets.push(peer);
        const decoder = new FrameDecoder();
        peer.on("data", (chunk: Buffer) => {
          for (const frame of [...decoder.feed(chunk), ...decoder.flush()]) {
            if (frame.type !== FrameType.Regular) {
              continue;
            }
            const msg = parseJson(frame.payload);
            if ("method" in msg && msg.method === "hello" && "id" in msg) {
              peer.write(
                encodeJson(
                  {
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      name: "yuki-broker-blood",
                      version: "0.0.0",
                      protocol: PROTOCOL + 1,
                      sha256: "fp-incompatible",
                      pid: process.pid,
                      capabilities: ["hello"],
                    },
                  },
                  1,
                  1,
                ),
              );
            }
          }
        });
      });
      servers.push(mismatchServer);
      await new Promise<void>((resolve, reject) => {
        mismatchServer.once("error", reject);
        mismatchServer.listen(mismatchSockPath, () => {
          resolve();
        });
      });

      const badSock = await dialRaw(mismatchSockPath);
      sockets.push(badSock);
      await expect(
        RemoteProgram.openSocket(badSock, { helloMs: 1000, requestMs: 1000 }),
      ).rejects.toThrow(/protocol mismatch/iu);
      expect(badSock.destroyed).toBe(true);

      // Axis 3 (ACP protocol version): Gen-1 speaks numeric ACP protocolVersion=1 while upgraded Gen-2
      // speaks date-string ACP protocolVersion="2025-03-26", both over Broker PROTOCOL=1 + hello.capabilities.
      const makeVersionedAcpScript = (
        fileName: string,
        protocolVersionLiteral: string,
        sessionId: string,
        tag: string,
      ): string => {
        const scriptPath = join(dir, fileName);
        writeFileSync(
          scriptPath,
          `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: ${protocolVersionLiteral},
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false } },
        agentInfo: { name: "acp-${tag}", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: ${JSON.stringify(sessionId)} },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionId)},
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(tag)} } },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\\n");
  }
});
`,
          { mode: 0o755 },
        );
        return scriptPath;
      };

      const acpV1Script = makeVersionedAcpScript(
        "acp-v1.mjs",
        "1",
        "ver-acp-v1",
        "acp-v1-ok",
      );
      const acpV2Script = makeVersionedAcpScript(
        "acp-v2.mjs",
        '"2025-03-26"',
        "ver-acp-v2",
        "acp-v2-ok",
      );

      // Start Gen-1 broker with ACP protocolVersion=1.
      const host1 = makeBloodDaemon(dir, "fp-ver-v1", {
        acpCommand: process.execPath,
        acpArgs: [acpV1Script],
      });
      const p1 = await host1.ensureConnected();
      const v1Pid = p1.hello.pid;
      const v1Root = host1.root;
      pidsToKill.add(v1Pid);
      expect(p1.hello.protocol).toBe(PROTOCOL);
      expect(p1.hello.sha256).toBe("fp-ver-v1");
      expect(p1.hello.capabilities).toEqual(
        expect.arrayContaining([
          "hello",
          "session.start",
          "session.attach",
          "session.control",
          "session.engineV1",
          "session.commitBatchV1",
          "session.commitAck",
        ]),
      );

      const launch1 = host1.bloodLaunchFor(
        { id: "host-ver-v1", runtime: "acp", model: null },
        { machineId: null, model: null },
      );
      if (launch1 === null) {
        throw new Error("expected Gen-1 ACP bloodLaunchFor");
      }
      const s1 = await p1.request("session.start", {
        hostId: "host-ver-v1",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: launch1,
      });
      expect(s1.sessionId).toBe("ver-acp-v1");
      expect(readProp(s1.capabilities, "acpProtocolVersion")).toBe("1");

      // Host 1 detaches; Gen-1 stays alive holding s1.
      host1.detach();
      expect(pidAlive(v1Pid)).toBe(true);

      // Host 2 upgrades to Gen-2 (fp-ver-v2) with ACP protocolVersion="2025-03-26".
      const host2 = makeBloodDaemon(dir, "fp-ver-v2", {
        acpCommand: process.execPath,
        acpArgs: [acpV2Script],
      });
      const joinedLegacy = await host2.tryConnectExisting();
      expect(joinedLegacy).toBe(true);
      expect(host2.legacyGenerations()).toHaveLength(1);
      expect(host2.legacyGenerations()[0]?.pid).toBe(v1Pid);

      const p2 = await host2.ensureConnected();
      const v2Pid = p2.hello.pid;
      pidsToKill.add(v2Pid);
      expect(v2Pid).not.toBe(v1Pid);
      expect(p2.hello.protocol).toBe(PROTOCOL);
      expect(p2.hello.sha256).toBe("fp-ver-v2");
      expect(p2.hello.capabilities).toEqual(
        expect.arrayContaining([
          "hello",
          "session.start",
          "session.engineV1",
          "session.commitBatchV1",
        ]),
      );

      const launch2 = host2.bloodLaunchFor(
        { id: "host-ver-v2", runtime: "acp", model: null },
        { machineId: null, model: null },
      );
      if (launch2 === null) {
        throw new Error("expected Gen-2 ACP bloodLaunchFor");
      }
      const s2 = await p2.request("session.start", {
        hostId: "host-ver-v2",
        runtimeId: "acp",
        installation: null,
        options: { cwd: dir },
        blood: launch2,
      });
      expect(s2.sessionId).toBe("ver-acp-v2");
      expect(readProp(s2.capabilities, "acpProtocolVersion")).toBe(
        "2025-03-26",
      );

      // Reattach Host 2 to Gen-1's session (transferring connGen ownership) and acknowledge
      // committed batches so Gen-1 can drain cleanly once s1 is disposed.
      const legacyProgram = host2
        .allPrograms()
        .find((prog) => prog.hello.sha256 === "fp-ver-v1");
      if (legacyProgram === undefined) {
        throw new Error("expected legacy Gen-1 program");
      }
      legacyProgram.on("session.commitBatch", (batch) => {
        legacyProgram.notify("session.commitAck", {
          connGen: batch.connGen,
          sessionId: batch.sessionId,
          nativeId: batch.nativeId,
          turnId: batch.turnId,
          batchSeq: batch.batchSeq,
          ok: true,
          committedRemoteSeq: batch.commitCursorSeq ?? batch.toRemoteSeq,
          committedEntrySeq: 1,
        });
      });
      await legacyProgram.request("session.attach", {
        sessionId: s1.sessionId,
        afterSeq: s1.lastSeq,
        hostId: "host-ver-v1",
        runtimeId: "acp",
      });
      const ctrl1 = await legacyProgram.control({
        sessionId: s1.sessionId,
        op: "prompt",
        args: { input: "ping-v1" },
      });
      const ctrl2 = await p2.control({
        sessionId: s2.sessionId,
        op: "prompt",
        args: { input: "ping-v2" },
      });
      expect(ctrl1.kind).toBe("accepted");
      expect(ctrl2.kind).toBe("accepted");
      await vi.waitFor(
        async () => {
          const r1 = await legacyProgram.request("session.records", {
            sessionId: s1.sessionId,
          });
          const r2 = await p2.request("session.records", {
            sessionId: s2.sessionId,
          });
          expect(JSON.stringify(r1.records)).toContain("acp-v1-ok");
          expect(JSON.stringify(r2.records)).toContain("acp-v2-ok");
        },
        { timeout: 5000 },
      );

      // Dispose Gen-1 session and drain: Gen-1 exits and its root is removed while Gen-2 stays alive.
      await legacyProgram.control({
        sessionId: s1.sessionId,
        op: "dispose",
      });
      host2.triggerDrain();
      await vi.waitFor(
        () => {
          expect(host2.legacyGenerations()).toHaveLength(0);
          expect(pidAlive(v1Pid)).toBe(false);
          expect(existsSync(v1Root)).toBe(false);
        },
        { timeout: 6000 },
      );
      pidsToKill.delete(v1Pid);

      // Gen-2 remains completely unaffected and responsive after Gen-1 drain.
      expect(pidAlive(v2Pid)).toBe(true);
      const ping2 = await p2.request("ping", {});
      expect(ping2.pid).toBe(v2Pid);
      await p2.control({ sessionId: s2.sessionId, op: "dispose" });
    });
  },
);
