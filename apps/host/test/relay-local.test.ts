import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync } from "node:fs";
import { type NetworkInterfaceInfo, tmpdir } from "node:os";

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  parsePairingOffer,
  randomTokenB64Url,
  RELAY_PROTOCOL_VERSION,
  sha256B64Url,
  signEd25519,
  type E2eeAuth,
  type E2eeAuthenticated,
  type RelayClientAuthFrame,
  type RelayClientHelloFrame,
} from "@yuki/relay-contract";
import { type RelayServer, startRelayServer } from "@yuki/relay/server";
import {
  applyMigrations,
  loadMigrations,
  openDatabase,
  type DB,
} from "../src/db";
import { servePipe, type PipeServer } from "../src/pipe/serve";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { PairedDevices } from "../src/relay/devices";
import { RelayBridge } from "../src/relay/bridge";
import { pickLanIpv4 } from "../src/relay/lan";
import { Settings } from "../src/settings";
import { Store } from "@yuki/host-core/store";

const migrationsDir = fileURLToPath(
  new URL("../src/migrations", import.meta.url),
);
const dirs: string[] = [];
const bridges: RelayBridge[] = [];
const pipes: PipeServer[] = [];
const relays: RelayServer[] = [];
const dbs: DB[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function iface(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

async function waitUntil(
  check: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createTestStore(dataDir: string): Store {
  const db = openDatabase(join(dataDir, "yuki.sqlite"));
  applyMigrations(db, loadMigrations(migrationsDir));
  dbs.push(db);
  return new Store(db);
}

async function makeBridge(options: {
  dataDir?: string;
  store?: Store;
  pickLanIp?: () => string | undefined;
  localRelayPort?: number;
}) {
  const dataDir = options.dataDir ?? tempDir("yuki-local-relay-");
  const store = options.store ?? createTestStore(dataDir);
  const wire = createWire();
  const pipe = await servePipe(
    { wire, mounted: () => [], warn: () => {} },
    { port: 0, hostname: "127.0.0.1", authorize: () => undefined },
  );
  pipes.push(pipe);
  const bridge = await RelayBridge.create({
    dataDir,
    hostPort: pipe.port,
    pipe,
    wire,
    devices: new PairedDevices(store),
    settings: new Settings(store),
    pickLanIp: options.pickLanIp ?? (() => "192.168.50.10"),
    localRelayPort: options.localRelayPort ?? 0,
    warn: () => {},
  });
  bridges.push(bridge);
  return { dataDir, store, bridge };
}

async function pauseFirstBind() {
  const relayServers = await import("@yuki/relay/server");
  const bound = Promise.withResolvers<RelayServer>();
  const release = Promise.withResolvers<void>();
  const start = relayServers.startRelayServer;
  const started = vi
    .spyOn(relayServers, "startRelayServer")
    .mockImplementationOnce(async (options) => {
      const server = await start(options);
      bound.resolve(server);
      await release.promise;
      return server;
    });
  return { started, bound: bound.promise, release: release.resolve };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const b of bridges.splice(0)) {
    await b.stop();
  }
  for (const p of pipes.splice(0)) {
    await p.stop();
  }
  for (const r of relays.splice(0)) {
    await r.stop();
  }
  for (const db of dbs.splice(0)) {
    db.close();
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("pickLanIpv4", () => {
  test("prefers physical Wi-Fi RFC1918 address over VPN, container, link-local, and loopback", () => {
    const picked = pickLanIpv4({
      lo0: [iface("127.0.0.1", true)],
      utun3: [iface("192.168.100.5")],
      docker0: [iface("172.17.0.1")],
      awdl0: [iface("169.254.12.34")],
      en0: [iface("192.168.1.42")],
    });
    expect(picked).toBe("192.168.1.42");
  });

  test("falls back to 10.x / 172.16-31.x when no 192.168.x exists", () => {
    expect(
      pickLanIpv4({
        lo: [iface("127.0.0.1", true)],
        eth0: [iface("10.0.4.18")],
      }),
    ).toBe("10.0.4.18");
  });

  test("returns undefined when only loopback or link-local addresses exist", () => {
    expect(
      pickLanIpv4({
        lo0: [iface("127.0.0.1", true)],
        en0: [iface("169.254.1.2")],
      }),
    ).toBeUndefined();
  });
});

describe("RelayBridge built-in on-demand local relay", () => {
  test("stop waits for a pending bind to release the listening server", async () => {
    const { bridge } = await makeBridge({});
    const { bound, release } = await pauseFirstBind();
    const starting = bridge.startLocal();
    const server = await bound;
    const close = vi.spyOn(server, "stop");
    let stopped = false;
    const stop = async (): Promise<void> => {
      await bridge.stop();
      stopped = true;
    };
    const stopping = stop();
    try {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(stopped).toBe(false);
    } finally {
      release();
      await Promise.allSettled([starting, stopping]);
    }
    expect(close).toHaveBeenCalledTimes(1);
    expect(bridge.status().managedLocal).toBeUndefined();
    expect(bridge.status().status).toBe("disabled");
  });

  test("a start after cancellation cannot reuse the cancelled bind", async () => {
    const { bridge } = await makeBridge({});
    const { bound, release } = await pauseFirstBind();
    const starting = bridge.startLocal();
    await bound;
    bridge.configure(null);
    const restarting = bridge.startLocal();
    release();
    await starting;
    const restarted = await restarting;
    expect(restarted.status).toBe("connected");
    expect(restarted.managedLocal).toBe(true);
  });

  test("startLocal during control reconnect keeps its listening server and port", async () => {
    const { bridge } = await makeBridge({});
    const sent = vi.spyOn(WebSocket.prototype, "send");
    const { started, bound, release } = await pauseFirstBind();
    release();
    const first = await bridge.startLocal();
    const server = await bound;
    const expectedUrl = `${server.wsUrl}/v1/host/control?hostId=${bridge.identity.relayHostId}`;
    const control = expectPresent(
      sent.mock.contexts.find(
        (socket): socket is WebSocket =>
          socket instanceof WebSocket && socket.url === expectedUrl,
      ),
    );
    const restarting = Promise.withResolvers<typeof first>();
    control.once("close", () => {
      restarting.resolve(bridge.startLocal());
    });
    control.terminate();
    try {
      const second = await restarting.promise;
      expect(second.status).toBe("connected");
      expect(second.url).toBe(first.url);
      expect(started).toHaveBeenCalledTimes(1);
    } finally {
      if (started.mock.calls.length > 1) {
        await server.stop();
      }
    }
  });

  test("stays disabled on fresh start, starts on demand, pairs a real E2EE client, and shuts down on disconnect", async () => {
    const { bridge } = await makeBridge({
      pickLanIp: () => "192.168.50.10",
    });

    // Fresh host opens zero relay sockets until requested.
    expect(bridge.status().status).toBe("disabled");
    expect(bridge.status().configured).toBe(false);
    expect(bridge.status().managedLocal).toBeUndefined();

    // One-click startLocal boots the in-process LAN relay and awaits control hello-ack.
    const started = await bridge.startLocal();
    expect(started.status).toBe("connected");
    expect(started.configured).toBe(true);
    expect(started.managedLocal).toBe(true);
    expect(started.url).toMatch(/^ws:\/\/192\.168\.50\.10:\d+$/u);

    const port = Number(new URL(expectPresent(started.url)).port);
    expect(port).toBeGreaterThan(0);

    // Immediately generate a pairing QR code carrying the advertised LAN IP.
    const pairing = await bridge.createPairingCode({ mode: "relay-only" });
    const offer = parsePairingOffer(pairing.uri);
    expect(offer).toBeDefined();
    expect(expectPresent(offer).relay.url).toBe(started.url);

    // A rogue host without the ephemeral joinSecret is rejected by the built-in relay.
    const rogueClosed = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/host/control`);
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "host-hello",
            v: RELAY_PROTOCOL_VERSION,
            relayHostId: expectPresent(offer).relayHostId,
            relayEpoch: 1,
            hostX25519PubB64: expectPresent(offer).hostX25519PubB64,
            hostEd25519PubB64: expectPresent(offer).hostEd25519PubB64,
          }),
        );
      });
      ws.once("close", (code) => {
        resolve(code);
      });
      ws.once("error", reject);
    });
    expect(rogueClosed).toBe(4401);

    // Real E2EE mobile pairing completes through the built-in relay (connecting via loopback port).
    const devPair = await generateEd25519KeyPair();
    const devSer = await exportKeyPair(devPair);
    const ephPair = await generateX25519KeyPair();
    const ephSer = await exportKeyPair(ephPair);
    const deviceId = randomTokenB64Url(12);
    const e2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: ephSer.publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    } as const;

    const authenticated = await new Promise<E2eeAuthenticated>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/v1/connect/${encodeURIComponent(expectPresent(offer).relayHostId)}`,
        );
        let session: E2eeSession | undefined;
        ws.once("open", () => {
          const auth: RelayClientAuthFrame = {
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: expectPresent(offer).relay.inviteToken,
            deviceId,
            e2eeHello,
          };
          ws.send(JSON.stringify(auth));
        });
        ws.on("message", async (raw, isBinary) => {
          try {
            if (!isBinary) {
              const hello = JSON.parse(String(raw)) as RelayClientHelloFrame;
              expect(hello.ok).toBe(true);
              session = await E2eeSession.forClient({
                relayHostId: expectPresent(offer).relayHostId,
                hostX25519PubB64: expectPresent(offer).hostX25519PubB64,
                clientEphemeralPrivateKey: ephPair.privateKey,
                hello: e2eeHello,
                ready: hello.e2eeReady,
              });
              const msg = buildDeviceAuthMessage(
                session.transcriptHashB64,
                deviceId,
                "pair",
                expectPresent(offer).pairNonce,
              );
              const frame: E2eeAuth = {
                type: "e2ee-auth",
                v: E2EE_VERSION,
                mode: "pair",
                transcriptHashB64: session.transcriptHashB64,
                pairNonce: expectPresent(offer).pairNonce,
                deviceId,
                deviceName: "Test Phone",
                devicePubKeyB64: devSer.publicKeyB64,
                signatureB64: await signEd25519(devPair.privateKey, msg),
                resumeTokenHash: await sha256B64Url(randomTokenB64Url(32)),
                installReqId: randomTokenB64Url(12),
              };
              ws.send(
                await session.encrypt(
                  E2eePayloadType.AuthJson,
                  JSON.stringify(frame),
                ),
              );
              return;
            }
            const bytes = Buffer.isBuffer(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : new Uint8Array(raw as ArrayBuffer);
            const dec = await expectPresent(session).decrypt(bytes);
            if (dec.payloadType === E2eePayloadType.AuthJson) {
              const reply = JSON.parse(
                expectPresent(session).decodeText(dec),
              ) as E2eeAuthenticated;
              ws.close();
              resolve(reply);
            }
          } catch (err) {
            ws.close();
            reject(err);
          }
        });
        ws.once("error", reject);
      },
    );
    expect(authenticated.type).toBe("e2ee-authenticated");
    expect(authenticated.resumeCommitted).toBe(true);
    expect(bridge.deviceViews().map((d) => d.name)).toContain("Test Phone");

    // Disconnect stops the built-in relay server cleanly.
    const disconnected = bridge.configure(null);
    expect(disconnected.status).toBe("disabled");
    expect(disconnected.managedLocal).toBeUndefined();
    await waitUntil(
      () =>
        fetch(`http://127.0.0.1:${port}/up`)
          .then(() => false)
          .catch(() => true) as unknown as boolean,
      100,
    ).catch(() => {});
    // Confirm the server actually stopped listening.
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    await expect(
      fetch(`http://127.0.0.1:${port}/up`, {
        signal: AbortSignal.timeout(500),
      }),
    ).rejects.toThrow();
  });

  test("refuses startLocal cleanly when no LAN IPv4 is available", async () => {
    const { bridge } = await makeBridge({ pickLanIp: () => undefined });
    await expect(bridge.startLocal()).rejects.toThrow(/No LAN IP address/u);
    expect(bridge.status().status).toBe("disabled");
    expect(bridge.status().managedLocal).toBeUndefined();
  });

  test("switches cleanly from built-in local relay to custom external relay and restores local mode on restart", async () => {
    const dataDir = tempDir("yuki-local-switch-");
    const store = createTestStore(dataDir);

    const first = await makeBridge({ dataDir, store });
    const localStatus = await first.bridge.startLocal();
    expect(localStatus.managedLocal).toBe(true);
    await first.bridge.stop();

    // Restarting with relay.mode === "local" saved auto-starts the built-in local relay.
    const second = await makeBridge({ dataDir, store });
    await waitUntil(
      () =>
        second.bridge.status().status === "connected" &&
        second.bridge.status().managedLocal === true,
    );

    // Switching to an external relay stops the built-in local relay and connects externally.
    const extDir = tempDir("yuki-ext-relay-");
    const extRelay = await startRelayServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: join(extDir, "relay.sqlite"),
    });
    relays.push(extRelay);

    second.bridge.configure(extRelay.wsUrl);
    await waitUntil(
      () =>
        second.bridge.status().status === "connected" &&
        second.bridge.status().url === extRelay.wsUrl,
    );
    expect(second.bridge.status().managedLocal).toBeUndefined();
    expect(extRelay.hosts()).toBe(1);
  });
});
