/*
 * LocalDaemon reconnect and legacy generation lifecycle tests (V-50, V-64).
 */
import {
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  parseJson,
  PROTOCOL,
} from "@yuki/remote-protocol";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { localBrokerPaths } from "../src/local-daemon/broker-main";
import { LocalDaemon } from "../src/local-daemon";
import { RemoteProgram } from "../src/ssh/remote";
import { Store } from "@yuki/host-core/store";

const migrationsDir = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

interface FakeBroker {
  readonly server: Server;
  readonly sockets: Set<Socket>;
  connectionCount(): number;
  close(): Promise<void>;
}

async function startFakeBroker(
  socketPath: string,
  options: {
    sha256: string;
    busy?: boolean;
    beforeReply?(method: string): void;
    sessions: readonly { sessionId: string; live: boolean; unread?: boolean }[];
  },
): Promise<FakeBroker> {
  mkdirSync(dirname(socketPath), { recursive: true });
  const sockets = new Set<Socket>();
  let connections = 0;

  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });

    const decoder = new FrameDecoder();
    let frameId = 1;
    socket.on("data", (chunk: Buffer) => {
      for (const frame of [...decoder.feed(chunk), ...decoder.flush()]) {
        if (
          frame.type !== FrameType.Regular &&
          frame.type !== FrameType.Handshake
        ) {
          continue;
        }
        const message = parseJson(frame.payload);
        if (!("id" in message) || !("method" in message)) {
          continue;
        }
        const id = message.id;
        const method = message.method;
        options.beforeReply?.(method);
        if (method === "hello") {
          socket.write(
            encodeJson(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  protocol: PROTOCOL,
                  sha256: options.sha256,
                  pid: process.pid,
                  node: process.version,
                  platform: process.platform,
                  arch: process.arch,
                  libc: null,
                  runtimes: [],
                  capabilities: [],
                },
              },
              frameId++,
              0,
            ),
          );
        } else if (method === "daemon.status") {
          socket.write(
            encodeJson(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  sessions: options.sessions,
                  bridges: [],
                },
              },
              frameId++,
              0,
            ),
          );
        } else if (method === "daemon.stop") {
          socket.write(
            encodeJson(
              options.busy === true
                ? {
                    jsonrpc: "2.0",
                    id,
                    error: { code: ErrorCode.busy, message: "busy" },
                  }
                : { jsonrpc: "2.0", id, result: { stopping: true } },
              frameId++,
              0,
            ),
          );
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });

  return {
    server,
    sockets,
    connectionCount: () => connections,
    close: async () => {
      const openSockets = [...sockets];
      for (const sock of openSockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("LocalDaemon reconnect and legacy dedup", () => {
  const dirs: string[] = [];
  const brokers: FakeBroker[] = [];
  const daemons: LocalDaemon[] = [];
  const dbs: { close(): void }[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of daemons.splice(0)) {
      d.detach();
    }
    for (const b of brokers.splice(0)) {
      await b.close();
    }
    for (const db of dbs.splice(0)) {
      db.close();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeLocalDaemon(fingerprint = "current-fp"): {
    dir: string;
    daemon: LocalDaemon;
  } {
    const dir = mkdtempSync(join(tmpdir(), "yuki-local-daemon-"));
    dirs.push(dir);
    const db = openDatabase(":memory:");
    dbs.push(db);
    applyMigrations(db, loadMigrations(migrationsDir));
    const store = new Store(db);
    const daemon = new LocalDaemon({
      dataDir: dir,
      primaryId: "primary-machine",
      store,
      warn: () => undefined,
      options: {
        root: join(dir, "brokers"),
        fingerprint,
        remote: { helloMs: 2000 },
      },
    });
    daemons.push(daemon);
    return { dir, daemon };
  }

  it("rejects a handshake that completes after detach, without publishing or spawning", async () => {
    const { daemon } = makeLocalDaemon();
    let changes = 0;
    daemon.onChange(() => {
      changes++;
    });
    const broker = await startFakeBroker(daemon.socketPath, {
      sha256: daemon.fingerprint,
      sessions: [],
      beforeReply(method) {
        if (method === "hello") {
          daemon.detach();
        }
      },
    });
    brokers.push(broker);
    await expect(daemon.ensureConnected()).rejects.toThrow(/cancelled/u);
    expect(daemon.program).toBeNull();
    await expect(daemon.ensureConnected()).rejects.toThrow(/cancelled/u);
    expect(changes).toBe(0);
    expect(broker.connectionCount()).toBe(1);
    await vi.waitFor(() => {
      expect(broker.sockets.size).toBe(0);
    });
  });

  it("does not adopt an older generation whose session inventory arrived after detach", async () => {
    const { daemon } = makeLocalDaemon();
    const broker = await startFakeBroker(
      localBrokerPaths(daemon.baseRoot).socket,
      {
        sha256: "oldbuild",
        sessions: [{ sessionId: "legacy", live: true }],
        beforeReply(method) {
          if (method === "daemon.status") {
            daemon.detach();
          }
        },
      },
    );
    brokers.push(broker);
    expect(await daemon.tryConnectExisting()).toBe(false);
    expect(daemon.connected).toBe(false);
    expect(daemon.legacyGenerations()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(broker.sockets.size).toBe(0);
    });
  });

  it("shares the current broker handshake with startup discovery", async () => {
    const { daemon } = makeLocalDaemon();
    const broker = await startFakeBroker(daemon.socketPath, {
      sha256: daemon.fingerprint,
      sessions: [],
    });
    brokers.push(broker);
    const [joined, program] = await Promise.all([
      daemon.tryConnectExisting(),
      daemon.ensureConnected(),
    ]);
    expect(joined).toBe(true);
    expect(daemon.program).toBe(program);
    expect(broker.connectionCount()).toBe(1);
    expect(broker.sockets.size).toBe(1);
  });

  it("keeps a previous generation discoverable if its atomic idle check refuses to stop", async () => {
    const { daemon } = makeLocalDaemon();
    const root = join(daemon.baseRoot, "gen-oldbuild");
    const broker = await startFakeBroker(localBrokerPaths(root).socket, {
      sha256: "oldbuild",
      sessions: [],
      busy: true,
    });
    brokers.push(broker);
    expect(await daemon.tryConnectExisting()).toBe(false);
    expect(existsSync(root)).toBe(true);
    await vi.waitFor(() => {
      expect(broker.sockets.size).toBe(0);
    });
  });

  it("keeps a draining generation's socket directory after a transient disconnect", async () => {
    const { daemon } = makeLocalDaemon();
    const root = join(daemon.baseRoot, "gen-oldbuild");
    const broker = await startFakeBroker(localBrokerPaths(root).socket, {
      sha256: "oldbuild",
      sessions: [{ sessionId: "live", live: true }],
    });
    brokers.push(broker);
    expect(await daemon.tryConnectExisting()).toBe(true);
    for (const socket of broker.sockets) {
      socket.destroy();
    }
    await vi.waitFor(() => {
      expect(daemon.connected).toBe(false);
    });
    expect(existsSync(root)).toBe(true);
    expect(await daemon.tryConnectExisting()).toBe(true);
  });

  it("retries program.reattach() on reconnect backoff when ensureConnected() succeeded but reattach() threw (V-50)", async () => {
    const { daemon } = makeLocalDaemon("fp-reconnect");
    const broker = await startFakeBroker(daemon.socketPath, {
      sha256: "fp-reconnect",
      sessions: [],
    });
    brokers.push(broker);

    await daemon.ensureConnected();
    expect(daemon.currentConnected).toBe(true);

    let reattachAttempts = 0;
    let secondAttemptDone!: () => void;
    const secondAttemptPromise = new Promise<void>((resolve) => {
      secondAttemptDone = resolve;
    });
    vi.spyOn(RemoteProgram.prototype, "reattach").mockImplementation(
      async () => {
        reattachAttempts += 1;
        if (reattachAttempts === 1) {
          throw new Error("transient reattach failure");
        }
        secondAttemptDone();
      },
    );

    // Drop the initial connection so #bindCurrent schedules reconnect + reattach.
    const openSockets = [...broker.sockets];
    for (const sock of openSockets) {
      sock.destroy();
    }

    await secondAttemptPromise;
    expect(reattachAttempts).toBe(2);
    expect(daemon.currentConnected).toBe(true);
  }, 15_000);

  it("does not re-dial or leak sockets/timers when tryConnectExisting() is called repeatedly with a legacy single-root broker (V-64)", async () => {
    const { daemon } = makeLocalDaemon("fp-new");
    const legacySocketPath = localBrokerPaths(daemon.baseRoot).socket;
    const legacyBroker = await startFakeBroker(legacySocketPath, {
      sha256: "oldbuild123",
      sessions: [{ sessionId: "live-sess-1", live: true }],
    });
    brokers.push(legacyBroker);

    const joinedFirst = await daemon.tryConnectExisting();
    expect(joinedFirst).toBe(true);
    expect(daemon.legacyGenerations()).toHaveLength(1);
    expect(daemon.legacyGenerations()[0]?.fingerprint).toBe(
      "legacy-oldbuild123",
    );
    expect(legacyBroker.connectionCount()).toBe(1);
    expect(legacyBroker.sockets.size).toBe(1);

    // Second sequential call must recognize the already-attached legacy single-root broker.
    const joinedSecond = await daemon.tryConnectExisting();
    expect(joinedSecond).toBe(true);
    expect(legacyBroker.connectionCount()).toBe(1);
    expect(legacyBroker.sockets.size).toBe(1);
    expect(daemon.legacyGenerations()).toHaveLength(1);

    // Detaching closes the single attached socket cleanly with zero leaked connections.
    daemon.detach();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(legacyBroker.sockets.size).toBe(0);
  }, 15_000);
});
