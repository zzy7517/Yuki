/*
 * Wave 6 Track 3 (N5) Remote Blood Daemon & SSH Binary Deployment Test Suite:
 *
 * 1. Pure & POSIX-shell tests for SSH native binary negotiation (`uname -s`/`uname -m`/`ldd --version`),
 *    unverified-platform fallback to two-file JS channel, SHA-256 tamper refusal before atomic `mv`,
 *    health-check failure atomic rollback, and draining generation preservation (Postmortem 094/099).
 * 2. End-to-end isolated SSH-tunnel simulation driving the real compiled Blood binary:
 *    - `yuki-server remote-daemon --socket <tmp>/remote.sock` (`0600` perms, UDS surviving disconnects)
 *    - `yuki-server remote-daemon --stdio-bridge <tmp>/remote.sock` (thin SSH transport bridge)
 *    - Live Blood ACP turn (`mock-acp-agent.mjs`): `SIGKILL` bridge mid-turn -> daemon + ACP child
 *      keep running and finish the turn -> 2nd bridge reconnects with monotonic `connGen=2` ->
 *      exact replay from committed cursor with 0 duplicate rows/billing -> stale `connGen=1`
 *      cancel/dispose rejected (`stale_owner`) without affecting live state (Postmortem 083).
 *    - Live Blood PTY over `remote-daemon` surviving bridge `SIGKILL`, `machine.resources`, `status`,
 *      `drain`, and `shutdown`.
 *
 * Honors clean-checkout skip unless `YUKI_REQUIRE_BLOOD_BIN=1` (or `YUKI_TEST_SERVER_BIN` is set).
 * Headless temp dirs only; NEVER touches `~/.yuki` or external SSH hosts.
 */
import {
  encodeFrame,
  ErrorCode,
  FrameDecoder,
  FrameType,
  parseJson,
  SentinelReader,
} from "@yuki/remote-protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bloodVersionDirOf,
  createLinkBloodRemoteExecutor,
  deployBloodRemoteBinary,
  negotiateRemoteChannel,
  parseLddVersion,
  selectPrunableGenerations,
  type BloodRemoteDeployExecutor,
  type KnownGoodGeneration,
  type RemotePlatformProbe,
} from "../src/ssh/blood-remote-deploy";
import { RemoteProgram } from "../src/ssh/remote";
import {
  bloodServerBin,
  isPidAlive,
  mockAcpAgentPath,
  readProp,
  waitPidGone,
} from "./blood-cp1-harness";

type TestLinkAccess = Parameters<typeof createLinkBloodRemoteExecutor>[0];
type TestSshStream = Parameters<typeof RemoteProgram.open>[0];
type TestSshRun = Awaited<TestSshStream["done"]>;

const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodBinTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function findSessionRecord(
  list: unknown,
  sessionId: string,
): Record<string, unknown> | undefined {
  if (!Array.isArray(list)) {
    return undefined;
  }
  for (const item of list) {
    if (isRecord(item) && readProp(item, "sessionId") === sessionId) {
      return item;
    }
  }
  return undefined;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function waitForSocket(
  socketPath: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`Timed out waiting for socket ${socketPath}`);
}

interface RpcResponse {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

interface RpcNotification {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/**
 * Framed JSON-RPC client driving `yuki-server remote-daemon --stdio-bridge <sock>`
 * using the real `@yuki/remote-protocol` sentinel reader and 13-byte frame codec.
 */
class StdioBridgeClient {
  readonly proc: ChildProcess;
  readonly notifications: RpcNotification[] = [];
  readonly #decoder = new FrameDecoder();
  readonly #sentinel = new SentinelReader();
  readonly #pending = new Map<
    number,
    {
      resolve: (res: RpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  readonly #notifyWaiters: {
    pred: (n: RpcNotification) => boolean;
    resolve: (n: RpcNotification) => void;
  }[] = [];
  #ready = false;
  readonly #readyPromise: Promise<void>;
  #nextId = 1;
  #frameId = 1;
  #ack = 0;
  stderr = "";
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;

  constructor(bin: string, socketPath: string) {
    this.proc = spawn(bin, ["remote-daemon", "--stdio-bridge", socketPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const readyDef = Promise.withResolvers<void>();
    this.#readyPromise = readyDef.promise;

    const exitDef = Promise.withResolvers<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>();
    this.exited = exitDef.promise;

    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });

    this.proc.stdout?.on("data", (chunk: Buffer) => {
      let body: Buffer | null = chunk;
      if (!this.#ready) {
        const res = this.#sentinel.feed(chunk);
        if (res.kind === "waiting") {
          return;
        }
        if (res.kind === "refused") {
          readyDef.reject(new Error(`bridge refused: ${res.line}`));
          return;
        }
        this.#ready = true;
        readyDef.resolve();
        body = res.rest.length > 0 ? res.rest : null;
      }
      if (body === null) {
        return;
      }
      const frames = this.#decoder.feed(body);
      for (const frame of frames) {
        if (frame.type === FrameType.KeepAlive) {
          continue;
        }
        const msg: unknown = parseJson(frame.payload);
        if (!isRecord(msg)) {
          continue;
        }
        if (typeof msg.id === "number") {
          const pending = this.#pending.get(msg.id);
          if (pending !== undefined) {
            this.#pending.delete(msg.id);
            const errRaw = msg.error;
            pending.resolve({
              id: msg.id,
              ...(isRecord(msg.result) ? { result: msg.result } : {}),
              ...(isRecord(errRaw) &&
              typeof errRaw.code === "number" &&
              typeof errRaw.message === "string"
                ? {
                    error: {
                      code: errRaw.code,
                      message: errRaw.message,
                      ...(errRaw.data !== undefined
                        ? { data: errRaw.data }
                        : {}),
                    },
                  }
                : {}),
            });
          }
        } else if (typeof msg.method === "string") {
          const params = isRecord(msg.params) ? msg.params : {};
          if (msg.method === "session.record") {
            this.#ack += 1;
          }
          const note: RpcNotification = { method: msg.method, params };
          this.notifications.push(note);
          for (let i = this.#notifyWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = this.#notifyWaiters[i];
            if (waiter !== undefined && waiter.pred(note)) {
              this.#notifyWaiters.splice(i, 1);
              waiter.resolve(note);
            }
          }
        }
      }
    });

    this.proc.on("exit", (code, signal) => {
      exitDef.resolve({ code, signal });
      readyDef.reject(
        new Error(
          `bridge exited before ready (code=${String(code)}, signal=${String(signal)}): ${this.stderr}`,
        ),
      );
      for (const [id, pending] of this.#pending) {
        this.#pending.delete(id);
        pending.reject(
          new Error(
            `bridge closed while awaiting id=${id} (signal=${String(signal)})`,
          ),
        );
      }
    });
  }

  async waitReady(timeoutMs = 5000): Promise<void> {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      timeout.reject(new Error("Timed out waiting for bridge sentinel"));
    }, timeoutMs);
    try {
      await Promise.race([this.#readyPromise, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<RpcResponse> {
    const id = this.#nextId++;
    const payload = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      "utf8",
    );
    const frame = encodeFrame(
      FrameType.Regular,
      this.#frameId++,
      this.#ack,
      payload,
    );
    const def = Promise.withResolvers<RpcResponse>();
    this.#pending.set(id, { resolve: def.resolve, reject: def.reject });
    this.proc.stdin?.write(frame);
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      this.#pending.delete(id);
      timeout.reject(new Error(`RPC ${method} (id=${id}) timed out`));
    }, timeoutMs);
    try {
      return await Promise.race([def.promise, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async waitNotification(
    pred: (n: RpcNotification) => boolean,
    timeoutMs = 10_000,
  ): Promise<RpcNotification> {
    const existing = this.notifications.find(pred);
    if (existing !== undefined) {
      return existing;
    }
    const def = Promise.withResolvers<RpcNotification>();
    const entry = { pred, resolve: def.resolve };
    this.#notifyWaiters.push(entry);
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const idx = this.#notifyWaiters.indexOf(entry);
      if (idx !== -1) {
        this.#notifyWaiters.splice(idx, 1);
      }
      timeout.reject(new Error("Timed out waiting for notification"));
    }, timeoutMs);
    try {
      return await Promise.race([def.promise, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  sigkill(): void {
    this.proc.kill("SIGKILL");
  }

  close(): void {
    this.proc.stdin?.end();
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGTERM");
    }
  }
}

function spawnLocalSh(script: string): TestSshStream {
  const child = spawn("/bin/sh", ["-c", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let doneFlag = false;
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const done = new Promise<TestSshRun>((resolve) => {
    child.on("close", (code) => {
      doneFlag = true;
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    missing: () => false,
    kill: () => {
      child.kill("SIGKILL");
    },
    ended: () => doneFlag,
  };
}

/** Local POSIX `sh -c` `LinkAccess` shim for testing real shell scripts without real SSH. */
function createLocalShellLink(): TestLinkAccess {
  return {
    async command(script: string): Promise<TestSshRun> {
      const s = spawnLocalSh(script);
      s.stdin.end();
      return s.done;
    },
    async stream(script: string): Promise<TestSshStream> {
      return spawnLocalSh(script);
    },
    deploying: () => {},
    note: () => {},
  };
}

/** Wrap a spawned `--stdio-bridge` process as an `SshStream` for real `RemoteProgram.open`. */
function spawnBridgeAsSshStream(
  bin: string,
  socketPath: string,
): TestSshStream {
  const child = spawn(bin, ["remote-daemon", "--stdio-bridge", socketPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let doneFlag = false;
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const done = new Promise<TestSshRun>((resolve) => {
    child.on("close", (code) => {
      doneFlag = true;
      resolve({ code: code ?? 1, stdout: "", stderr });
    });
  });
  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    missing: () => false,
    kill: () => {
      child.kill("SIGKILL");
    },
    ended: () => doneFlag,
  };
}

const versionScript = (version: string) =>
  Buffer.from(`#!/bin/sh\necho yuki-server ${version}\n`);

describe("Wave 6 N5: SSH Blood Binary Deployment, Rollback & Two-File Fallback", () => {
  const dirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("negotiates Linux x86_64 glibc >= 2.34 for blood-native and falls back to two-file JS on unverified platforms", () => {
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "ldd (GNU libc) 2.34",
      }),
    ).toEqual({
      channel: "blood-native",
      target: "linux-x64-glibc",
      os: "linux",
      arch: "x86_64",
      libc: "glibc",
      glibcVersion: "2.34",
    });

    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "ldd (Ubuntu GLIBC 2.39-0ubuntu8.3) 2.39",
      }),
    ).toEqual({
      channel: "blood-native",
      target: "linux-x64-glibc",
      os: "linux",
      arch: "x86_64",
      libc: "glibc",
      glibcVersion: "2.39",
    });

    // macOS Intel -> fallback to two-file JS
    expect(
      negotiateRemoteChannel({
        unameS: "Darwin",
        unameM: "x86_64",
        lddVersionOutput: "",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "unsupported_os",
    });

    // macOS Apple Silicon -> fallback to two-file JS
    expect(
      negotiateRemoteChannel({
        unameS: "Darwin",
        unameM: "arm64",
        lddVersionOutput: "",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "unsupported_os",
    });

    // Alpine musl -> fallback to two-file JS
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "musl libc (x86_64)\nVersion 1.2.4",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "musl_libc",
      libc: "musl",
    });

    // Linux ARM64 -> fallback to two-file JS
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "aarch64",
        lddVersionOutput: "ldd (GNU libc) 2.39",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "unsupported_arch",
    });

    // Old glibc 2.31 (< 2.34) -> fallback to two-file JS
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "ldd (Debian GLIBC 2.31-13+deb11u8) 2.31",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "glibc_too_old",
      glibcVersion: "2.31",
    });

    // Unknown libc & error strings masquerading as glibc -> fail closed to two-file JS
    expect(parseLddVersion("custom-ldd 1.0")).toEqual({
      libc: "unknown",
      glibcVersion: null,
    });
    expect(
      parseLddVersion("error: /opt/glibc-2.39/bin/ldd: permission denied"),
    ).toEqual({
      libc: "unknown",
      glibcVersion: null,
    });
    expect(
      parseLddVersion("ldd: cannot load glibc 2.39 shared object"),
    ).toEqual({
      libc: "unknown",
      glibcVersion: null,
    });
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "ldd (GNU libc) 2.34.1",
      }),
    ).toMatchObject({
      channel: "blood-native",
      glibcVersion: "2.34",
    });
    expect(
      negotiateRemoteChannel({
        unameS: "Linux",
        unameM: "x86_64",
        lddVersionOutput: "ldd (GNU libc) 2.9",
      }),
    ).toMatchObject({
      channel: "two-file-js",
      reason: "glibc_too_old",
      glibcVersion: "2.9",
    });
  });

  it("refuses tampered SHA-256 before atomic promote, cleans staging, and leaves active + draining dirs untouched", async () => {
    const payload = Buffer.from("fake-elf-binary-v2", "utf8");
    const expectedSha = sha256Hex(payload);
    const prevSha = sha256Hex(Buffer.from("known-good-v1", "utf8"));
    const drainingSha = sha256Hex(Buffer.from("draining-v0", "utf8"));
    const remoteRoot = "/remote/.yuki-remote";
    const activeGen: KnownGoodGeneration = {
      sha256: prevSha,
      versionDir: bloodVersionDirOf(remoteRoot, prevSha),
      binaryPath: `${bloodVersionDirOf(remoteRoot, prevSha)}/yuki-server`,
    };
    const drainingDir = bloodVersionDirOf(remoteRoot, drainingSha);

    const calls: string[] = [];
    const executor: BloodRemoteDeployExecutor = {
      async probePlatform(): Promise<RemotePlatformProbe> {
        calls.push("probe");
        return {
          unameS: "Linux",
          unameM: "x86_64",
          lddVersionOutput: "ldd (GNU libc) 2.39",
        };
      },
      async readState() {
        calls.push("readState");
        return {
          active: activeGen,
          drainingDirs: new Set([drainingDir]),
          existingVersionDirs: [activeGen.versionDir, drainingDir],
        };
      },
      async stageBinary() {
        calls.push("stageBinary");
        return {
          stagedPath: `${remoteRoot}/versions/.stage-123/yuki-server`,
          remoteSha256: "f".repeat(64), // Tampered bytes on remote!
        };
      },
      async cleanupStaging(stagedPath) {
        calls.push(`cleanupStaging:${stagedPath}`);
      },
      async promoteAtomic() {
        calls.push("promoteAtomic");
        throw new Error("promoteAtomic MUST NOT run after SHA-256 mismatch");
      },
      async healthCheck() {
        calls.push("healthCheck");
        throw new Error("healthCheck MUST NOT run after SHA-256 mismatch");
      },
    };

    const result = await deployBloodRemoteBinary({
      remoteRoot,
      binaryBytes: payload,
      expectedSha256: expectedSha,
      executor,
    });

    expect(result.outcome).toBe("rejected_sha256");
    if (result.outcome !== "rejected_sha256") {
      throw new Error("Expected rejected_sha256");
    }
    expect(result.expectedSha256).toBe(expectedSha);
    expect(result.actualSha256).toBe("f".repeat(64));
    expect(result.activePreserved).toEqual(activeGen);
    expect(result.preservedDrainingDirs).toEqual([drainingDir]);
    expect(result.transitions).toEqual([
      "probing",
      "inspecting_state",
      "staging",
      "verifying_sha256",
      "rejected_sha256",
    ]);
    expect(calls).toEqual([
      "probe",
      "readState",
      "stageBinary",
      `cleanupStaging:${remoteRoot}/versions/.stage-123/yuki-server`,
    ]);
  });

  it("rolls back atomically to previous known-good binary on health-check failure without deleting draining generation (Postmortem 094/099)", async () => {
    const payload = Buffer.from("broken-binary-v2", "utf8");
    const expectedSha = sha256Hex(payload);
    const prevSha = sha256Hex(Buffer.from("known-good-v1", "utf8"));
    const drainingSha = sha256Hex(Buffer.from("draining-v0", "utf8"));
    const remoteRoot = "/remote/.yuki-remote";
    const activeGen: KnownGoodGeneration = {
      sha256: prevSha,
      versionDir: bloodVersionDirOf(remoteRoot, prevSha),
      binaryPath: `${bloodVersionDirOf(remoteRoot, prevSha)}/yuki-server`,
    };
    const drainingDir = bloodVersionDirOf(remoteRoot, drainingSha);

    let currentActive: KnownGoodGeneration | null = activeGen;
    const deletedDirs: string[] = [];

    const executor: BloodRemoteDeployExecutor = {
      async probePlatform() {
        return {
          unameS: "Linux",
          unameM: "x86_64",
          lddVersionOutput: "ldd (GNU libc) 2.38",
        };
      },
      async readState() {
        return {
          active: currentActive,
          drainingDirs: new Set([drainingDir]),
          existingVersionDirs: [activeGen.versionDir, drainingDir],
        };
      },
      async stageBinary() {
        return {
          stagedPath: `${remoteRoot}/versions/.stage-456/yuki-server`,
          remoteSha256: expectedSha,
        };
      },
      async cleanupStaging() {},
      async promoteAtomic(params) {
        currentActive = {
          sha256: params.sha256,
          versionDir: params.versionDir,
          binaryPath: params.targetBinaryPath,
        };
      },
      async healthCheck() {
        return {
          ok: false,
          version: "",
          detail: "SIGILL on remote --version smoke check",
        };
      },
      async pruneInactiveGenerations({ prunableDirs }) {
        deletedDirs.push(...prunableDirs);
        return prunableDirs;
      },
    };

    const result = await deployBloodRemoteBinary({
      remoteRoot,
      binaryBytes: payload,
      expectedSha256: expectedSha,
      executor,
    });

    expect(result.outcome).toBe("rolled_back");
    if (result.outcome !== "rolled_back") {
      throw new Error("Expected rolled_back");
    }
    expect(result.rolledBackTo).toEqual(activeGen);
    expect(currentActive).toEqual(activeGen);
    expect(result.preservedDrainingDirs).toEqual([drainingDir]);
    expect(deletedDirs).toEqual([]);
    expect(result.transitions).toEqual([
      "probing",
      "inspecting_state",
      "staging",
      "verifying_sha256",
      "health_checking",
      "rolling_back",
      "rolled_back",
    ]);

    // Verify pure pruning filter also never selects draining or keep dirs (including trailing slashes).
    const obsoleteDir = bloodVersionDirOf(remoteRoot, "a".repeat(64));
    expect(
      selectPrunableGenerations(
        [
          `${activeGen.versionDir}/`,
          `${remoteRoot}//versions/blood-${drainingSha}`,
          obsoleteDir,
        ],
        new Set([activeGen.versionDir]),
        new Set([drainingDir]),
      ),
    ).toEqual([obsoleteDir]);
  });

  it("rolls back atomically when healthCheck throws (e.g. transient SSH error)", async () => {
    const payload = Buffer.from("health-throw-v2", "utf8");
    const expectedSha = sha256Hex(payload);
    const prevSha = sha256Hex(Buffer.from("known-good-throw-v1", "utf8"));
    const remoteRoot = "/remote/.yuki-remote/";
    const activeGen: KnownGoodGeneration = {
      sha256: prevSha,
      versionDir: bloodVersionDirOf(remoteRoot, prevSha),
      binaryPath: `${bloodVersionDirOf(remoteRoot, prevSha)}/yuki-server`,
    };
    let currentActive: KnownGoodGeneration | null = activeGen;
    let cleanupCalls = 0;

    const executor: BloodRemoteDeployExecutor = {
      async probePlatform() {
        return {
          unameS: "Linux",
          unameM: "x86_64",
          lddVersionOutput: "ldd (GNU libc) 2.39",
        };
      },
      async readState() {
        return {
          active: currentActive,
          drainingDirs: new Set(),
          existingVersionDirs: [activeGen.versionDir],
        };
      },
      async stageBinary() {
        return {
          stagedPath: "/remote/.yuki-remote/versions/.stage-t/yuki-server",
          remoteSha256: expectedSha,
        };
      },
      async cleanupStaging() {
        cleanupCalls++;
      },
      async promoteAtomic(params) {
        currentActive = {
          sha256: params.sha256,
          versionDir: params.versionDir,
          binaryPath: params.targetBinaryPath,
        };
      },
      async healthCheck() {
        throw new Error("SSH channel dropped mid health-check");
      },
    };

    const res = await deployBloodRemoteBinary({
      remoteRoot,
      binaryBytes: payload,
      expectedSha256: expectedSha,
      executor,
    });
    expect(res.outcome).toBe("rolled_back");
    expect(cleanupCalls).toBe(1);
    expect(currentActive).toEqual(activeGen);
  });

  it("cleanly falls back to two-file JS channel on unverified platform without staging or touching remote native dirs", async () => {
    const payload = Buffer.from("linux-x64-only-binary", "utf8");
    const expectedSha = sha256Hex(payload);
    let fallbackCalledWith: string | null = null;
    let stageCalled = false;

    const executor: BloodRemoteDeployExecutor = {
      async probePlatform() {
        return {
          unameS: "Linux",
          unameM: "x86_64",
          lddVersionOutput: "musl libc (x86_64)\nVersion 1.2.4",
        };
      },
      async readState() {
        throw new Error("readState should not run on fallback");
      },
      async stageBinary() {
        stageCalled = true;
        throw new Error("stageBinary should not run on fallback");
      },
      async cleanupStaging() {},
      async promoteAtomic() {},
      async healthCheck() {
        return { ok: true, version: "", detail: "" };
      },
      async fallbackTwoFileJs(neg) {
        fallbackCalledWith = neg.reason;
        return {
          channel: "two-file-js",
          delegated: true,
          note: "delegated to existing Deployer two-file JS channel",
        };
      },
    };

    const result = await deployBloodRemoteBinary({
      remoteRoot: "/remote/.yuki-remote",
      binaryBytes: payload,
      expectedSha256: expectedSha,
      executor,
    });

    expect(result.outcome).toBe("fallback_two_file_js");
    expect(stageCalled).toBe(false);
    expect(fallbackCalledWith).toBe("musl_libc");
    expect(result.transitions).toEqual(["probing", "fallback_two_file_js"]);
  });

  bloodBinTest(
    "a slow failed check cannot undo a newer activation, and a missing socket is unhealthy",
    async () => {
      const remoteRoot = makeTempDir("n5-");
      const executor = createLinkBloodRemoteExecutor(createLocalShellLink());
      const deploy = async (bytes: Buffer, extra = executor) =>
        deployBloodRemoteBinary({
          remoteRoot,
          executor: extra,
          binaryBytes: bytes,
          expectedSha256: sha256Hex(bytes),
        });
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await deploy(versionScript("original"));
      const first = deploy(versionScript("A"), {
        ...executor,
        async healthCheck() {
          waiting.resolve();
          await release.promise;
          throw new Error("late failure");
        },
      });
      await waiting.promise;
      const second = await deploy(versionScript("B")).finally(() => {
        release.resolve();
      });
      const failed = await first;
      expect(failed.outcome).toBe("rolled_back");
      if (second.outcome !== "deployed") {
        throw new Error(second.outcome);
      }
      expect(readlinkSync(join(remoteRoot, "versions", "current"))).toBe(
        second.active.binaryPath,
      );
      const health = await executor.healthCheck(
        second.active.binaryPath,
        join(remoteRoot, "missing.sock"),
      );
      expect(health.ok).toBe(false);
      const stale = await executor.pruneInactiveGenerations?.({
        remoteRoot,
        activePath: "old",
        prunableDirs: [second.active.versionDir],
        keepDirs: new Set(),
        drainingDirs: new Set(),
      });
      expect(stale).toEqual([]);
      expect(existsSync(second.active.binaryPath)).toBe(true);
    },
  );

  bloodBinTest(
    "POSIX shell executor deploys real yuki-server, preserves draining gen, and rolls back atomically on failed health check",
    async () => {
      const remoteRoot = makeTempDir("yuki-n5-deploy-");
      const link = createLinkBloodRemoteExecutor(createLocalShellLink());

      const realBinBytes = readFileSync(bloodServerBin);
      const realSha = sha256Hex(realBinBytes);

      // 1. Deploy real compiled Blood `yuki-server` binary.
      const deploy1 = await deployBloodRemoteBinary({
        remoteRoot,
        binaryBytes: realBinBytes,
        expectedSha256: realSha,
        executor: link,
      });
      expect(deploy1.outcome).toBe("deployed");
      if (deploy1.outcome !== "deployed") {
        throw new Error("Expected initial deploy to succeed");
      }
      expect(deploy1.active.version).toMatch(/^yuki-server /u);
      expect(readlinkSync(join(remoteRoot, "versions", "current"))).toBe(
        deploy1.active.binaryPath,
      );

      // 2. Re-deploying identical SHA-256 reuses active binary cleanly (`already_current`).
      const deploySame = await deployBloodRemoteBinary({
        remoteRoot,
        binaryBytes: realBinBytes,
        expectedSha256: realSha,
        executor: link,
      });
      expect(deploySame.outcome).toBe("already_current");

      // 3. Seed a draining generation dir AND an obsolete inactive dir (Postmortem 094/099).
      const drainingDir = bloodVersionDirOf(remoteRoot, "1".repeat(64));
      mkdirSync(drainingDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(drainingDir, ".draining"), "draining\n", "utf8");
      const obsoleteDir = bloodVersionDirOf(remoteRoot, "2".repeat(64));
      mkdirSync(obsoleteDir, { recursive: true, mode: 0o700 });

      // 4. Deploy a failing executable that passes SHA-256 verification but fails `--version`.
      const badBin = Buffer.from(
        "#!/bin/sh\necho broken >&2\nexit 1\n",
        "utf8",
      );
      const badSha = sha256Hex(badBin);
      const deployBad = await deployBloodRemoteBinary({
        remoteRoot,
        binaryBytes: badBin,
        expectedSha256: badSha,
        executor: link,
      });
      expect(deployBad.outcome).toBe("rolled_back");
      if (deployBad.outcome !== "rolled_back") {
        throw new Error("Expected bad binary deploy to roll back");
      }
      expect(deployBad.rolledBackTo?.sha256).toBe(realSha);
      expect(deployBad.preservedDrainingDirs).toContain(drainingDir);
      // Active symlink MUST point back to the previous known-good real binary!
      expect(readlinkSync(join(remoteRoot, "versions", "current"))).toBe(
        deploy1.active.binaryPath,
      );
      // Draining generation directory MUST NOT be deleted!
      expect(existsSync(drainingDir)).toBe(true);
      expect(existsSync(join(drainingDir, ".draining"))).toBe(true);

      // 5. Trailing `/` in remoteRoot and `\` in remoteRoot MUST NOT cause pruning of active/previous
      //    generations or `sha256sum` escape mismatch!
      const slashRoot = `${makeTempDir("yuki-n5-slash-")}/`;
      const backslashRoot = join(makeTempDir("yuki-n5-bs-"), String.raw`a\b`);
      mkdirSync(backslashRoot, { recursive: true, mode: 0o700 });
      const v1Script = Buffer.from(
        "#!/bin/sh\necho 'yuki-server 0.1.0-v1'\n",
        "utf8",
      );
      const v2Script = Buffer.from(
        "#!/bin/sh\necho 'yuki-server 0.1.0-v2'\n",
        "utf8",
      );
      const dSlash1 = await deployBloodRemoteBinary({
        remoteRoot: slashRoot,
        binaryBytes: v1Script,
        expectedSha256: sha256Hex(v1Script),
        executor: link,
      });
      expect(dSlash1.outcome).toBe("deployed");
      const dSlash2 = await deployBloodRemoteBinary({
        remoteRoot: slashRoot,
        binaryBytes: v2Script,
        expectedSha256: sha256Hex(v2Script),
        executor: link,
      });
      expect(dSlash2.outcome).toBe("deployed");
      // Both v1 (rollback target) and v2 (live active) MUST still exist!
      const v1Dir = bloodVersionDirOf(slashRoot, sha256Hex(v1Script));
      const v2Dir = bloodVersionDirOf(slashRoot, sha256Hex(v2Script));
      expect(existsSync(`${v1Dir}/yuki-server`)).toBe(true);
      expect(existsSync(`${v2Dir}/yuki-server`)).toBe(true);

      const dBackslash = await deployBloodRemoteBinary({
        remoteRoot: backslashRoot,
        binaryBytes: v1Script,
        expectedSha256: sha256Hex(v1Script),
        executor: link,
      });
      expect(dBackslash.outcome).toBe("deployed");
    },
    20_000,
  );
});

describe("Wave 6 N5: End-to-End Isolated SSH-Tunnel Simulation (remote-daemon + --stdio-bridge)", () => {
  const dirs: string[] = [];
  const daemons: ChildProcess[] = [];
  const bridges: StdioBridgeClient[] = [];
  const programs: RemoteProgram[] = [];
  const extraPids = new Set<number>();

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const p of programs.splice(0)) {
      p.close();
    }
    for (const b of bridges.splice(0)) {
      b.close();
    }
    for (const d of daemons.splice(0)) {
      if (d.exitCode === null && d.signalCode === null) {
        d.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (d.exitCode === null && d.signalCode === null) {
              d.kill("SIGKILL");
            }
            resolve();
          }, 2000);
          d.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
    for (const pid of extraPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    extraPids.clear();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  bloodBinTest(
    "survives SIGKILL of --stdio-bridge mid Blood ACP turn, replays from committed cursor with 0 duplicate billing, and rejects stale connGen=1 cancel/dispose",
    async () => {
      const workDir = makeTempDir("yuki-n5-remote-acp-");
      const sockPath = join(workDir, "remote.sock");
      const fingerprint = sha256Hex(Buffer.from("n5-remote-test-fp", "utf8"));

      // 1. Start real `yuki-server remote-daemon --socket <tmp>/remote.sock`.
      const daemon = spawn(
        bloodServerBin,
        [
          "remote-daemon",
          "--socket",
          sockPath,
          "--fingerprint",
          fingerprint,
          "--idle-ms",
          "60000",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      daemons.push(daemon);
      await waitForSocket(sockPath);

      // Verify socket mode is strictly 0600.
      const sockMode = statSync(sockPath).mode & 0o777;
      expect(sockMode).toBe(0o600);

      // 2. Connect Bridge 1 (`--stdio-bridge <sock>`).
      const bridge1 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge1);
      await bridge1.waitReady();

      const hello1 = await bridge1.call("hello", {});
      expect(hello1.error).toBeUndefined();
      expect(hello1.result?.name).toBe("yuki-remote-blood");
      expect(hello1.result?.connGen).toBe(1);
      const daemonPid = Number(hello1.result?.pid ?? 0);
      expect(daemonPid).toBeGreaterThan(0);
      expect(isPidAlive(daemonPid)).toBe(true);
      const caps = hello1.result?.capabilities;
      expect(Array.isArray(caps)).toBe(true);
      expect(caps).toEqual(
        expect.arrayContaining([
          "machine.resources",
          "session.start",
          "session.attach",
          "session.control",
          "pty.spawn",
          "status",
          "drain",
          "shutdown",
        ]),
      );

      // Verify `machine.resources` works over the SSH stdio bridge.
      const resReply = await bridge1.call("machine.resources", {});
      expect(resReply.error).toBeUndefined();
      expect(resReply.result?.platform).toBe("linux");
      expect(isRecord(resReply.result?.machine)).toBe(true);

      // 3. Start a live Blood ACP session (`mock-acp-agent.mjs`).
      const startRes = await bridge1.call("session.start", {
        runtimeId: "acp.mock",
        hostId: "host-ssh-n5-1",
        options: {
          cwd: workDir,
        },
        blood: {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath],
        },
      });
      expect(startRes.error).toBeUndefined();
      const sessionId = asStr(startRes.result?.sessionId);
      expect(sessionId).not.toBe("");

      // Inspect `status` to obtain the real ACP child PID.
      const status1 = await bridge1.call("status", {});
      expect(status1.error).toBeUndefined();
      expect(status1.result?.mode).toBe("remote-daemon");
      const sessions1 = status1.result?.sessions;
      expect(Array.isArray(sessions1)).toBe(true);
      const activeSess = findSessionRecord(sessions1, sessionId);
      const acpChildPid = Number(readProp(activeSess, "childPid") ?? 0);
      expect(acpChildPid).toBeGreaterThan(0);
      extraPids.add(acpChildPid);
      expect(isPidAlive(acpChildPid)).toBe(true);

      // 4. Start a delayed Blood ACP turn (600ms delay, 420 input tokens, 95 output tokens).
      const promptRes = await bridge1.call("session.control", {
        sessionId,
        op: "prompt",
        args: {
          input: "delayed-turn:600:420:95:survived-ssh-drop",
        },
      });
      expect(promptRes.error).toBeUndefined();
      expect(promptRes.result?.kind).toBe("accepted");

      // Wait until the initial `"working:"` text chunk arrives on Bridge 1 (turn is live mid-flight!).
      const workingNote = await bridge1.waitNotification((n) => {
        if (n.method !== "session.record") {
          return false;
        }
        return JSON.stringify(n.params).includes("working:");
      });
      const committedSeq = Number(readProp(workingNote.params, "seq") ?? -1);
      expect(committedSeq).toBeGreaterThanOrEqual(0);

      // 5. HARD SSH DROP SIMULATION: `SIGKILL` Bridge 1 mid-turn!
      bridge1.sigkill();
      const b1Exit = await bridge1.exited;
      expect(b1Exit.signal).toBe("SIGKILL");

      // Remote daemon AND Blood ACP child MUST KEEP RUNNING undisturbed!
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(acpChildPid)).toBe(true);

      // Let the ACP child finish the turn while NO SSH bridge is connected.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 750);
      });
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(acpChildPid)).toBe(true);

      // 6. Reconnect 2nd `--stdio-bridge` -> verify monotonic `connGen=2` and exact replay!
      const bridge2 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge2);
      await bridge2.waitReady();

      const hello2 = await bridge2.call("hello", {});
      expect(hello2.error).toBeUndefined();
      expect(hello2.result?.connGen).toBe(2);

      const attach2 = await bridge2.call("session.attach", {
        sessionId,
        afterSeq: committedSeq,
      });
      expect(attach2.error).toBeUndefined();
      expect(attach2.result?.fromSeq).toBe(committedSeq);

      // Wait for the frozen/completed `session.commitBatch` with the final turn outcome.
      const finalBatchNote = await bridge2.waitNotification((n) => {
        if (n.method !== "session.commitBatch") {
          return false;
        }
        return readProp(n.params, "final") === true;
      }, 10_000);

      // Verify exact replay cursor monotonicity and zero duplicate records after `committedSeq`.
      const replayedSeqs = bridge2.notifications
        .filter((n) => n.method === "session.record")
        .map((n) => Number(readProp(n.params, "seq")));
      expect(replayedSeqs.length).toBeGreaterThan(0);
      for (let i = 0; i < replayedSeqs.length; i += 1) {
        const seq = replayedSeqs[i];
        expect(seq).toBeGreaterThan(committedSeq);
        if (i > 0) {
          expect(seq).toBe((replayedSeqs[i - 1] ?? -1) + 1);
        }
      }
      expect(new Set(replayedSeqs).size).toBe(replayedSeqs.length);

      // Verify exact final text + single assistant row + single billing delta (420 input, 95 output, 0 duplicates).
      const batchJson = JSON.stringify(finalBatchNote.params);
      expect(batchJson).toContain("survived-ssh-drop");
      const rows = readProp(finalBatchNote.params, "rows");
      expect(Array.isArray(rows)).toBe(true);
      if (!Array.isArray(rows)) {
        throw new TypeError("Expected rows array");
      }
      expect(rows.map((r) => readProp(r, "role"))).toEqual([
        "user",
        "assistant",
      ]);
      const usageDeltas = readProp(finalBatchNote.params, "usageDeltas");
      expect(Array.isArray(usageDeltas)).toBe(true);
      if (!Array.isArray(usageDeltas)) {
        throw new TypeError("Expected usageDeltas array");
      }
      expect(usageDeltas).toHaveLength(1);
      const deltaUsage = readProp(usageDeltas[0], "usage");
      expect(readProp(deltaUsage, "input")).toBe(420);
      expect(readProp(deltaUsage, "output")).toBe(95);

      // Commit-ack the replayed final batch on connGen=2.
      const batchTurnId = asStr(readProp(finalBatchNote.params, "turnId"));
      const batchSeq = Number(readProp(finalBatchNote.params, "batchSeq") ?? 0);
      const toRemoteSeq = Number(
        readProp(finalBatchNote.params, "toRemoteSeq") ?? 0,
      );
      const ackRes = await bridge2.call("session.commitAck", {
        sessionId: "host-ssh-n5-1",
        nativeId: sessionId,
        turnId: batchTurnId,
        batchSeq,
        connGen: 2,
        committedRemoteSeq: toRemoteSeq,
        committedEntrySeq: 1,
        ok: true,
      });
      expect(ackRes.error).toBeUndefined();
      expect(ackRes.result?.ok).toBe(true);

      // 7. Postmortem 083: Stale `connGen=1` cancel/dispose MUST be rejected (`stale_owner`)
      //    WITHOUT affecting live state!
      const staleAbort = await bridge2.call("session.control", {
        sessionId,
        op: "abort",
        connGen: 1,
        args: {},
      });
      expect(staleAbort.error).toBeUndefined();
      expect(staleAbort.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });

      const staleDispose = await bridge2.call("session.control", {
        sessionId,
        op: "dispose",
        connGen: 1,
        args: {},
      });
      expect(staleDispose.error).toBeUndefined();
      expect(staleDispose.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });

      // Also verify live concurrent older bridge (`connGen=2`) vs newer bridge (`connGen=3`):
      // once Bridge 3 attaches, Bridge 2's implicit `connGen=2` dispose MUST be rejected!
      const bridge3 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge3);
      await bridge3.waitReady();
      const hello3 = await bridge3.call("hello", {});
      expect(hello3.result?.connGen).toBe(3);
      const attach3 = await bridge3.call("session.attach", {
        sessionId,
        afterSeq: toRemoteSeq,
      });
      expect(attach3.error).toBeUndefined();
      expect(attach3.result?.replayed).toBe(0);

      const oldBridgeDispose = await bridge2.call("session.control", {
        sessionId,
        op: "dispose",
        args: {},
      });
      expect(oldBridgeDispose.error).toBeUndefined();
      expect(oldBridgeDispose.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });

      // Session and ACP child are STILL alive after all stale `connGen` attacks!
      expect(isPidAlive(acpChildPid)).toBe(true);
      const statusStillAlive = await bridge3.call("status", {});
      const sess3 = findSessionRecord(
        statusStillAlive.result?.sessions,
        sessionId,
      );
      expect(readProp(sess3, "live")).toBe(true);
      expect(readProp(sess3, "ownerConnGen")).toBe(3);

      // Clean dispose from current owner (`connGen=3`) succeeds and reaps ACP child.
      const cleanDispose = await bridge3.call("session.control", {
        sessionId,
        op: "dispose",
        args: {},
      });
      expect(cleanDispose.error).toBeUndefined();
      expect(cleanDispose.result?.status).toBe("disposed");
      expect(await waitPidGone(acpChildPid, 3000)).toBe(true);

      // Verify `RemoteProgram.open` (real Host SSH client) handshakes cleanly with `--stdio-bridge`!
      const realHostProgram = await RemoteProgram.open(
        spawnBridgeAsSshStream(bloodServerBin, sockPath),
        { sha256: fingerprint, sentinelMs: 4000, timeoutMs: 8000 },
      );
      programs.push(realHostProgram);
      expect(realHostProgram.hello.name).toBe("yuki-remote-blood");
      expect(realHostProgram.hello.sha256).toBe(fingerprint);
      realHostProgram.close();

      // Real Host client bumped connGen to 4, so bridge3 (connGen=3) is now stale for shutdown!
      const staleStop = await bridge3.call("shutdown", { force: true });
      expect(staleStop.error).toBeUndefined();
      expect(staleStop.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });

      // Re-handshaking advances bridge3 to connGen=5, which owns graceful shutdown cleanly.
      const hello5 = await bridge3.call("hello", {});
      expect(hello5.result?.connGen).toBe(5);
      const stopRes = await bridge3.call("shutdown", { force: true });
      expect(stopRes.error).toBeUndefined();
      expect(stopRes.result?.stopping).toBe(true);
      expect(await waitPidGone(daemonPid, 3000)).toBe(true);
      expect(existsSync(sockPath)).toBe(false);
    },
    30_000,
  );

  bloodBinTest(
    "PTY over remote-daemon survives --stdio-bridge SIGKILL, enforces connGen fencing, drain refuses new work, and shutdown cleans up",
    async () => {
      const workDir = makeTempDir("yuki-n5-remote-pty-");
      const sockPath = join(workDir, "pty-remote.sock");

      const daemon = spawn(
        bloodServerBin,
        ["remote-daemon", "--socket", sockPath, "--idle-ms", "60000"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      daemons.push(daemon);
      await waitForSocket(sockPath);

      const bridge1 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge1);
      await bridge1.waitReady();
      const hello1 = await bridge1.call("hello", {});
      expect(hello1.result?.connGen).toBe(1);
      const daemonPid = Number(hello1.result?.pid ?? 0);

      // Spawn a remote PTY that emits output after bridge drop and stays alive.
      const spawnRes = await bridge1.call("pty.spawn", {
        file: "/bin/sh",
        args: [
          "-c",
          String.raw`sleep 0.25; printf 'PTY_SURVIVED_BRIDGE_KILL\n'; sleep 10`,
        ],
        cwd: workDir,
        cols: 80,
        rows: 24,
      });
      expect(spawnRes.error).toBeUndefined();
      const ptyId = asStr(spawnRes.result?.ptyId);
      const ptyPid = Number(spawnRes.result?.pid ?? 0);
      expect(ptyId).not.toBe("");
      expect(ptyPid).toBeGreaterThan(0);
      extraPids.add(ptyPid);

      // `SIGKILL` Bridge 1 immediately while PTY is running!
      bridge1.sigkill();
      const ptyBridgeExit = await bridge1.exited;
      expect(ptyBridgeExit.signal).toBe("SIGKILL");
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(ptyPid)).toBe(true);

      // Wait for PTY to produce output while bridge is dead.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 450);
      });

      // Reconnect Bridge 2 (`connGen=2`) and reattach to PTY.
      const bridge2 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge2);
      await bridge2.waitReady();
      const hello2 = await bridge2.call("hello", {});
      expect(hello2.result?.connGen).toBe(2);

      const attachPty = await bridge2.call("pty.attach", {
        ptyId,
        afterSeq: -1,
      });
      expect(attachPty.error).toBeUndefined();
      expect(attachPty.result?.alive).toBe(true);
      expect(attachPty.result?.ownerConnGen).toBe(2);
      const chunks = attachPty.result?.chunks;
      expect(Array.isArray(chunks)).toBe(true);
      const decodedOutput = (Array.isArray(chunks) ? chunks : [])
        .map((c) =>
          Buffer.from(asStr(readProp(c, "b64")), "base64").toString("utf8"),
        )
        .join("");
      expect(decodedOutput).toContain("PTY_SURVIVED_BRIDGE_KILL");

      // Resize live PTY on current owner (`connGen=2`).
      const rz = await bridge2.call("pty.resize", {
        ptyId,
        cols: 112,
        rows: 36,
      });
      expect(rz.error).toBeUndefined();
      expect(rz.result).toMatchObject({ ok: true, cols: 112, rows: 36 });

      // Stale `connGen=1` MUST NOT close or write to the PTY owned by `connGen=2`.
      const staleClose = await bridge2.call("pty.close", {
        ptyId,
        connGen: 1,
      });
      expect(staleClose.error).toBeUndefined();
      expect(staleClose.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });
      expect(isPidAlive(ptyPid)).toBe(true);

      // `drain` marks daemon draining and refuses new work without killing active PTY.
      const drainRes = await bridge2.call("drain", {});
      expect(drainRes.error).toBeUndefined();
      expect(drainRes.result).toMatchObject({
        draining: true,
        idle: false,
        activePtys: 1,
      });

      const refusedSpawn = await bridge2.call("pty.spawn", {
        file: "/bin/sh",
        args: ["-c", "echo no"],
        cwd: workDir,
      });
      expect(refusedSpawn.error?.code).toBe(ErrorCode.busy);

      // Non-forced `shutdown` refuses while PTY is active.
      const busyShutdown = await bridge2.call("shutdown", {});
      expect(busyShutdown.error?.code).toBe(ErrorCode.busy);

      // Valid `pty.close` from owner (`connGen=2`) reaps PTY cleanly.
      const closeRes = await bridge2.call("pty.close", { ptyId });
      expect(closeRes.error).toBeUndefined();
      expect(closeRes.result).toMatchObject({ ok: true, ptyId, reaped: true });
      expect(await waitPidGone(ptyPid, 3000)).toBe(true);

      // Now non-forced `shutdown` succeeds cleanly.
      const okShutdown = await bridge2.call("shutdown", {});
      expect(okShutdown.error).toBeUndefined();
      expect(okShutdown.result?.stopping).toBe(true);
      expect(await waitPidGone(daemonPid, 3000)).toBe(true);
    },
    25_000,
  );

  bloodBinTest(
    "closes all adversarial gaps: daemon.stop fencing/PTY guard, connGen=0 & spoofing, pty.resize dims, /dev/null & half-close & EPIPE bridge, umask 0000 parent 0700",
    async () => {
      const workDir = makeTempDir("yuki-n5-adv-");
      const nestedParent = join(workDir, "fresh-parent");
      const sockPath = join(nestedParent, "remote.sock");

      // 1. Launch daemon under `umask 0000` -> newly created socket parent MUST be 0700, socket 0600.
      const daemon = spawn(
        "/bin/sh",
        [
          "-c",
          'umask 0000; exec "$1" remote-daemon --socket "$2" --idle-ms 60000',
          "_",
          bloodServerBin,
          sockPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      daemons.push(daemon);
      await waitForSocket(sockPath);
      expect(statSync(nestedParent).mode & 0o777).toBe(0o700);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // 2. Establish b1(connGen=1), b2(connGen=2), and unhandshaked b0(connGen=0).
      const b1 = new StdioBridgeClient(bloodServerBin, sockPath);
      const b2 = new StdioBridgeClient(bloodServerBin, sockPath);
      const b0 = new StdioBridgeClient(bloodServerBin, sockPath);
      bridges.push(b1, b2, b0);
      await Promise.all([b1.waitReady(), b2.waitReady(), b0.waitReady()]);

      const h1 = await b1.call("hello", {});
      const h2 = await b2.call("hello", {});
      expect(h1.result?.connGen).toBe(1);
      expect(h2.result?.connGen).toBe(2);
      const daemonPid = Number(h2.result?.pid ?? 0);

      // Spawn a live PTY on current owner b2(connGen=2).
      const sp = await b2.call("pty.spawn", {
        file: "/bin/sh",
        args: ["-c", "sleep 10"],
        cwd: workDir,
      });
      expect(sp.error).toBeUndefined();
      const ptyId = asStr(sp.result?.ptyId);
      const ptyPid = Number(sp.result?.pid ?? 0);
      extraPids.add(ptyPid);

      // Omitted dims on `pty.resize` MUST return BAD_REQUEST.
      const badResize = await b2.call("pty.resize", { ptyId });
      expect(badResize.error?.code).toBe(ErrorCode.bad_request);

      // `daemon.stop({ ifIdle: true })` on b2 MUST refuse while PTY is active.
      const stopIfIdle = await b2.call("daemon.stop", { ifIdle: true });
      expect(stopIfIdle.error?.code).toBe(ErrorCode.busy);
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(ptyPid)).toBe(true);

      // Stale b1(connGen=1) MUST be rejected on `daemon.stop`, `pty.spawn`, AND spoofed `{ connGen: 2 }`!
      for (const [method, params] of [
        ["daemon.stop", { force: true }],
        ["daemon.stop", { force: true, connGen: 2 }],
        ["shutdown", { force: true, connGen: 2 }],
        ["pty.spawn", { file: "/bin/sh", args: ["-c", "true"], cwd: workDir }],
        [
          "pty.spawn",
          { file: "/bin/sh", args: ["-c", "true"], cwd: workDir, connGen: 2 },
        ],
        ["pty.write", { ptyId, data: "spoof\n", connGen: 2 }],
        ["pty.close", { ptyId, connGen: 2 }],
      ] as const) {
        const r = await b1.call(method, { ...params });
        expect(r.error).toBeUndefined();
        expect(r.result).toMatchObject({
          kind: "rejected",
          code: "stale_owner",
        });
      }

      // Unhandshaked b0(connGen=0) MUST be rejected on `drain`, `shutdown`, `daemon.stop`, `pty.spawn`!
      for (const [method, params] of [
        ["drain", {}],
        ["shutdown", { force: true }],
        ["daemon.stop", { force: true }],
        ["pty.spawn", { file: "/bin/sh", args: ["-c", "true"], cwd: workDir }],
      ] as const) {
        const r = await b0.call(method, { ...params });
        expect(r.error).toBeUndefined();
        expect(r.result).toMatchObject({
          kind: "rejected",
          code: "stale_owner",
        });
      }
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(ptyPid)).toBe(true);

      // 3. `--stdio-bridge <sock> < /dev/null` MUST NOT hang and MUST exit 0 after sentinel!
      const devNullRes = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly stdout: string;
      }>((resolve) => {
        const p = spawn(
          bloodServerBin,
          ["remote-daemon", "--stdio-bridge", sockPath],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        p.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
        });
        p.on("exit", (code, signal) => {
          resolve({ code, signal, stdout: out });
        });
      });
      expect(devNullRes.code).toBe(0);
      expect(devNullRes.signal).toBeNull();
      expect(devNullRes.stdout).toContain("YUKI-REMOTE v1 READY\n");

      // 4. Half-closed stdin (`stdin.end(pingFrame)`) MUST receive complete `pong` reply and exit 0!
      const pingFrame = encodeFrame(
        FrameType.Regular,
        1,
        0,
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 77,
            method: "ping",
            params: {},
          }),
          "utf8",
        ),
      );
      const halfCloseRes = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly raw: Buffer;
      }>((resolve) => {
        const p = spawn(
          bloodServerBin,
          ["remote-daemon", "--stdio-bridge", sockPath],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        const chunks: Buffer[] = [];
        p.stdout.on("data", (d: Buffer) => {
          chunks.push(d);
        });
        p.stdin.end(pingFrame);
        p.on("exit", (code, signal) => {
          resolve({ code, signal, raw: Buffer.concat(chunks) });
        });
      });
      expect(halfCloseRes.code).toBe(0);
      expect(halfCloseRes.signal).toBeNull();
      const sr = new SentinelReader();
      const sentRes = sr.feed(halfCloseRes.raw);
      expect(sentRes.kind).toBe("ready");
      if (sentRes.kind !== "ready") {
        throw new TypeError("Expected ready sentinel");
      }
      const dec = new FrameDecoder();
      const replyFrames = dec.feed(sentRes.rest);
      expect(replyFrames.length).toBeGreaterThanOrEqual(1);
      const firstReply = replyFrames[0];
      expect(firstReply).toBeDefined();
      const pongObj: unknown =
        firstReply === undefined ? null : parseJson(firstReply.payload);
      expect(readProp(pongObj, "id")).toBe(77);
      expect(readProp(readProp(pongObj, "result"), "pid")).toBe(daemonPid);

      // 5. Closing stdout pipe while bridge writes MUST exit cleanly without `SIGPIPE`!
      const epipeRes = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolve) => {
        const p = spawn(
          bloodServerBin,
          ["remote-daemon", "--stdio-bridge", sockPath],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        p.stdout.once("data", () => {
          p.stdout.destroy();
          p.stdin.write(pingFrame);
        });
        p.on("exit", (code, signal) => {
          resolve({ code, signal });
        });
      });
      expect(epipeRes.signal).toBeNull();

      // Clean teardown via current owner b2(connGen=2).
      await b2.call("pty.close", { ptyId });
      expect(await waitPidGone(ptyPid, 3000)).toBe(true);
      const finalStop = await b2.call("daemon.stop", { ifIdle: true });
      expect(finalStop.error).toBeUndefined();
      expect(finalStop.result?.stopping).toBe(true);
      expect(await waitPidGone(daemonPid, 3000)).toBe(true);
    },
    25_000,
  );
});
