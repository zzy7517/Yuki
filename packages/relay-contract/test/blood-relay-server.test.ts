import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildHostProofTranscript,
  deriveRelayHostId,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  type E2eeHello,
  type E2eeReady,
  type SubtleKeyPair,
} from "../src/index";
import {
  resolveBloodServerBin,
  startBloodRelayServer,
  type BloodRelayServer,
} from "../src/blood-relay-server";

const bloodServerBin = resolveBloodServerBin();
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined ||
  process.env.YUKI_BLOOD_SERVER_BIN !== undefined;
const hasBloodBin = existsSync(bloodServerBin);

type WsEvent =
  | { readonly data: string; readonly isBinary: false }
  | { readonly data: Uint8Array; readonly isBinary: true };

interface WsQueue {
  readonly ws: WebSocket;
  nextMessage(timeoutMs?: number): Promise<WsEvent>;
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  close(): void;
}

const servers: BloodRelayServer[] = [];
const sockets: WsQueue[] = [];

afterEach(async () => {
  for (const sock of sockets.splice(0)) {
    sock.close();
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(event: WsEvent): Record<string, unknown> {
  if (event.isBinary) {
    throw new TypeError("Expected text JSON frame");
  }
  const parsed: unknown = JSON.parse(event.data);
  if (!isRecord(parsed)) {
    throw new TypeError("Expected JSON object");
  }
  return parsed;
}

function expectBinaryBytes(event: WsEvent): Uint8Array {
  if (!event.isBinary) {
    throw new TypeError("Expected binary WebSocket frame");
  }
  return event.data;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected string field '${key}'`);
  }
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number") {
    throw new TypeError(`Expected number field '${key}'`);
  }
  return value;
}

function requireStringArray(
  obj: Record<string, unknown>,
  key: string,
): string[] {
  const value = obj[key];
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw new TypeError(`Expected string[] field '${key}'`);
  }
  return value;
}

function requireE2eeHello(obj: Record<string, unknown>): E2eeHello {
  if (requireNumber(obj, "v") !== E2EE_VERSION) {
    throw new TypeError("Expected E2eeHello v=1");
  }
  return {
    v: E2EE_VERSION,
    clientEphemeralPubB64: requireString(obj, "clientEphemeralPubB64"),
    clientNonceB64: requireString(obj, "clientNonceB64"),
  };
}

function requireE2eeReady(obj: Record<string, unknown>): E2eeReady {
  if (requireNumber(obj, "v") !== E2EE_VERSION) {
    throw new TypeError("Expected E2eeReady v=1");
  }
  return {
    v: E2EE_VERSION,
    sessionIdB64: requireString(obj, "sessionIdB64"),
    hostEphemeralPubB64: requireString(obj, "hostEphemeralPubB64"),
    hostNonceB64: requireString(obj, "hostNonceB64"),
  };
}

function createSocketQueue(url: string): WsQueue {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const buffered: WsEvent[] = [];
  const waiters: ((event: WsEvent) => void)[] = [];
  const failWaiters: ((err: Error) => void)[] = [];
  let closedResult: { code: number; reason: string } | undefined = undefined;
  const closeResolvers: ((res: { code: number; reason: string }) => void)[] =
    [];

  ws.addEventListener("message", (event) => {
    const raw: unknown = event.data;
    let item: WsEvent = { data: new Uint8Array(), isBinary: true };
    if (typeof raw === "string") {
      item = { data: raw, isBinary: false };
    } else if (raw instanceof ArrayBuffer) {
      item = { data: new Uint8Array(raw), isBinary: true };
    }
    const waiter = waiters.shift();
    failWaiters.shift();
    if (waiter !== undefined) {
      waiter(item);
    } else {
      buffered.push(item);
    }
  });

  ws.addEventListener("close", (event) => {
    const result = { code: event.code, reason: event.reason };
    closedResult = result;
    for (const resolve of closeResolvers.splice(0)) {
      resolve(result);
    }
    const err = new Error(`closed ${String(event.code)}: ${event.reason}`);
    waiters.splice(0);
    for (const reject of failWaiters.splice(0)) {
      reject(err);
    }
  });

  const queue: WsQueue = {
    ws,
    async nextMessage(timeoutMs = 5000): Promise<WsEvent> {
      const queued = buffered.shift();
      if (queued !== undefined) {
        return queued;
      }
      if (closedResult !== undefined) {
        throw new Error(
          `closed ${String(closedResult.code)}: ${closedResult.reason}`,
        );
      }
      return new Promise<WsEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx !== -1) {
            waiters.splice(idx, 1);
            failWaiters.splice(idx, 1);
          }
          reject(
            new Error(
              `Timed out waiting for WS message (${String(timeoutMs)}ms)`,
            ),
          );
        }, timeoutMs);
        const onMsg = (ev: WsEvent): void => {
          clearTimeout(timer);
          resolve(ev);
        };
        const onFail = (err: Error): void => {
          clearTimeout(timer);
          reject(err);
        };
        waiters.push(onMsg);
        failWaiters.push(onFail);
      });
    },
    async waitClose(
      timeoutMs = 5000,
    ): Promise<{ code: number; reason: string }> {
      if (closedResult !== undefined) {
        return closedResult;
      }
      return new Promise<{ code: number; reason: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = closeResolvers.indexOf(onClose);
            if (idx !== -1) {
              closeResolvers.splice(idx, 1);
            }
            reject(
              new Error(
                `Timed out waiting for WS close (${String(timeoutMs)}ms)`,
              ),
            );
          }, timeoutMs);
          const onClose = (res: { code: number; reason: string }): void => {
            clearTimeout(timer);
            resolve(res);
          };
          closeResolvers.push(onClose);
        },
      );
    },
    close(): void {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
    },
  };
  sockets.push(queue);
  return queue;
}

async function openSocket(url: string): Promise<WsQueue> {
  const queue = createSocketQueue(url);
  await new Promise<void>((resolve, reject) => {
    queue.ws.addEventListener("open", () => {
      resolve();
    });
    queue.ws.addEventListener("error", () => {
      reject(new Error(`WebSocket failed to open: ${url}`));
    });
  });
  return queue;
}

async function makeE2eeHello(): Promise<{
  readonly clientEph: SubtleKeyPair;
  readonly e2eeHello: E2eeHello;
}> {
  const clientEph = await generateX25519KeyPair();
  const exported = await exportKeyPair(clientEph);
  const e2eeHello: E2eeHello = {
    v: E2EE_VERSION,
    clientEphemeralPubB64: exported.publicKeyB64,
    clientNonceB64: randomTokenB64Url(32),
  };
  return { clientEph, e2eeHello };
}

async function makeE2eeReady(): Promise<{
  readonly hostEph: SubtleKeyPair;
  readonly e2eeReady: E2eeReady;
}> {
  const hostEph = await generateX25519KeyPair();
  const exported = await exportKeyPair(hostEph);
  const e2eeReady: E2eeReady = {
    v: E2EE_VERSION,
    sessionIdB64: randomTokenB64Url(32),
    hostEphemeralPubB64: exported.publicKeyB64,
    hostNonceB64: randomTokenB64Url(32),
  };
  return { hostEph, e2eeReady };
}

async function connectHostControl(
  relay: Pick<BloodRelayServer, "wsUrl">,
  opts?: {
    joinSecret?: string;
    controlResumeSecret?: string;
    x25519?: SubtleKeyPair;
    ed25519?: SubtleKeyPair;
  },
) {
  const x25519 = opts?.x25519 ?? (await generateX25519KeyPair());
  const ed25519 = opts?.ed25519 ?? (await generateEd25519KeyPair());
  const xSer = await exportKeyPair(x25519);
  const edSer = await exportKeyPair(ed25519);
  const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);

  const sock = await openSocket(
    `${relay.wsUrl}/v1/host/control?hostId=${relayHostId}`,
  );
  sock.ws.send(
    JSON.stringify({
      type: "host-hello",
      v: RELAY_PROTOCOL_VERSION,
      relayHostId,
      relayEpoch: 1,
      hostX25519PubB64: xSer.publicKeyB64,
      hostEd25519PubB64: edSer.publicKeyB64,
      ...(opts?.controlResumeSecret === undefined
        ? {}
        : { controlResumeSecret: opts.controlResumeSecret }),
      ...(opts?.joinSecret === undefined
        ? {}
        : { joinSecret: opts.joinSecret }),
    }),
  );

  const challenge = parseJsonRecord(await sock.nextMessage());
  expect(challenge.type).toBe("host-challenge");

  const transcript = buildHostProofTranscript({
    relayHostId,
    relayEpoch: requireNumber(challenge, "relayEpoch"),
    challengeId: requireString(challenge, "challengeId"),
    nonceB64: requireString(challenge, "nonceB64"),
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
  });
  const signatureB64 = await signEd25519(ed25519.privateKey, transcript);
  sock.ws.send(
    JSON.stringify({
      type: "host-proof",
      challengeId: requireString(challenge, "challengeId"),
      signatureB64,
    }),
  );

  const ackMsg = parseJsonRecord(await sock.nextMessage());
  expect(ackMsg.type).toBe("hello-ack");
  const ack = {
    generation: requireNumber(ackMsg, "generation"),
    relayEpoch: requireNumber(ackMsg, "relayEpoch"),
    controlResumeSecret: requireString(ackMsg, "controlResumeSecret"),
    activeConnIds: requireStringArray(ackMsg, "activeConnIds"),
  };
  return { sock, relayHostId, x25519, ed25519, xSer, edSer, ack };
}

async function attachHostData(
  relay: Pick<BloodRelayServer, "wsUrl">,
  connId: string,
  connTicket: string,
  generation: number,
  e2eeReady: E2eeReady,
): Promise<WsQueue> {
  const hostData = await openSocket(`${relay.wsUrl}/v1/host/data/${connId}`);
  hostData.ws.send(
    JSON.stringify({
      type: "host-data-attach",
      connId,
      connTicket,
      generation,
      e2eeReady,
    }),
  );
  return hostData;
}

describe.skipIf(!hasBloodBin && !requireBloodBin)(
  "native Blood yuki-server relay E2E parity",
  () => {
    test("serves /up, /version, /stats and fast-fails 4404 when host is offline", async () => {
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
      });
      servers.push(relay);

      const up = await fetch(`${relay.url}/up`);
      expect(up.status).toBe(200);
      const upText = await up.text();
      expect(upText.trim()).toBe("ok");

      const verRes = await fetch(`${relay.url}/version`);
      const verBody: unknown = await verRes.json();
      expect(isRecord(verBody)).toBe(true);
      if (isRecord(verBody)) {
        expect(verBody.name).toBe("yuki-relay");
        expect(verBody.protocol).toBe(1);
      }
      expect(await relay.hosts()).toBe(0);
      expect(await relay.activeSplices()).toBe(0);

      const ws = createSocketQueue(`${relay.wsUrl}/v1/connect/missinghost1234`);
      const closed = await ws.waitClose(2000);
      expect(closed.code).toBe(RelayCloseCode.HostOffline);
      expect(closed.reason).toBe("host_offline");
    });

    test("authenticates host, splices E2EE data legs, enforces PM122 revoke, grace expiry, and rebinds control", async () => {
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
        joinSecret: "lan-secret",
        inviteCooldownMs: 0,
      });
      servers.push(relay);

      // Wrong join secret is rejected with 4401.
      const badWs = await openSocket(
        `${relay.wsUrl}/v1/host/control?hostId=0123456789abcdef`,
      );
      badWs.ws.send(
        JSON.stringify({
          type: "host-hello",
          v: 1,
          relayHostId: "0123456789abcdef",
          relayEpoch: 1,
          hostX25519PubB64: "x",
          hostEd25519PubB64: "e",
          joinSecret: "wrong",
        }),
      );
      const badClose = await badWs.waitClose();
      expect(badClose.code).toBe(RelayCloseCode.BadCredential);

      // Query hint hostId mismatch is rejected with 4401 relay_host_id_mismatch.
      const wrong = await openSocket(
        `${relay.wsUrl}/v1/host/control?hostId=0123456789abcdef`,
      );
      const otherPair = await generateX25519KeyPair();
      const { publicKeyB64: otherKey } = await exportKeyPair(otherPair);
      wrong.ws.send(
        JSON.stringify({
          type: "host-hello",
          v: 1,
          relayHostId: await deriveRelayHostId(otherKey),
          relayEpoch: 1,
          hostX25519PubB64: otherKey,
          hostEd25519PubB64: "unused",
          joinSecret: "lan-secret",
        }),
      );
      expect(await wrong.waitClose()).toEqual({
        code: RelayCloseCode.BadCredential,
        reason: "relay_host_id_mismatch",
      });

      // Connect real host.
      const host = await connectHostControl(relay, {
        joinSecret: "lan-secret",
      });
      expect(await relay.hosts()).toBe(1);

      // Install resume credential (idempotent by reqId) + rotate to test grace window.
      const resumeTokenA = randomTokenB64Url(32);
      const resumeTokenB = randomTokenB64Url(32);
      const expA = Date.now() + RELAY_LIMITS.resumeTtlMs;
      const installMsg = {
        type: "credential-install",
        reqId: "req-1",
        deviceId: "phone-1",
        resumeTokenHash: await sha256B64Url(resumeTokenA),
        expiresAt: expA,
      };
      host.sock.ws.send(JSON.stringify(installMsg));
      const installed1 = parseJsonRecord(await host.sock.nextMessage());
      expect(installed1.committed).toBe(true);
      expect(installed1.expiresAt).toBe(expA);

      // Repeat same reqId is idempotent.
      host.sock.ws.send(JSON.stringify(installMsg));
      const installed2 = parseJsonRecord(await host.sock.nextMessage());
      expect(installed2.expiresAt).toBe(installed1.expiresAt);

      // Rotate to token B so token A moves into 60s grace.
      const expB = Date.now() + RELAY_LIMITS.resumeTtlMs + 500_000;
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "req-2",
          deviceId: "phone-1",
          resumeTokenHash: await sha256B64Url(resumeTokenB),
          expiresAt: expB,
          graceMs: 60_000,
        }),
      );
      const installedB = parseJsonRecord(await host.sock.nextMessage());
      expect(installedB.committed).toBe(true);

      // Client connects with grace token A and receives acceptedAs="grace" with grace expiry (< expB).
      const { e2eeHello: graceHello } = await makeE2eeHello();
      const graceClient = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      graceClient.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeTokenA,
          e2eeHello: graceHello,
        }),
      );
      const graceOpen = parseJsonRecord(await host.sock.nextMessage());
      expect(graceOpen.deviceId).toBe("phone-1");
      const { e2eeReady: graceReady } = await makeE2eeReady();
      const graceHostData = await attachHostData(
        relay,
        requireString(graceOpen, "connId"),
        requireString(graceOpen, "connTicket"),
        host.ack.generation,
        graceReady,
      );
      const graceRelayHello = parseJsonRecord(await graceClient.nextMessage());
      expect(graceRelayHello.ok).toBe(true);
      expect(graceRelayHello.acceptedAs).toBe("grace");
      expect(requireNumber(graceRelayHello, "resumeExpiresAt")).toBeLessThan(
        expB,
      );
      graceClient.close();
      await graceHostData.waitClose();

      // Client connects with current token B and exchanges E2EE v1 encrypted binary frames.
      const { clientEph, e2eeHello } = await makeE2eeHello();
      const clientWs = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      clientWs.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeTokenB,
          e2eeHello,
        }),
      );
      const connOpen = parseJsonRecord(await host.sock.nextMessage());
      expect(connOpen.type).toBe("conn-open");
      expect(connOpen.deviceId).toBe("phone-1");
      const connId = requireString(connOpen, "connId");

      const { hostEph, e2eeReady } = await makeE2eeReady();
      const hostData = await attachHostData(
        relay,
        connId,
        requireString(connOpen, "connTicket"),
        host.ack.generation,
        e2eeReady,
      );
      const relayHello = parseJsonRecord(await clientWs.nextMessage());
      expect(relayHello.ok).toBe(true);
      expect(relayHello.acceptedAs).toBe("current");
      expect(await relay.activeSplices()).toBe(1);

      const readyObj = relayHello.e2eeReady;
      const helloObj = connOpen.e2eeHello;
      if (!isRecord(readyObj) || !isRecord(helloObj)) {
        throw new TypeError("Missing e2eeReady/e2eeHello");
      }
      const clientCipher = await E2eeSession.forClient({
        relayHostId: host.relayHostId,
        hostX25519PubB64: host.xSer.publicKeyB64,
        clientEphemeralPrivateKey: clientEph.privateKey,
        hello: e2eeHello,
        ready: requireE2eeReady(readyObj),
      });
      const hostCipher = await E2eeSession.forHost({
        relayHostId: host.relayHostId,
        hostX25519PubB64: host.xSer.publicKeyB64,
        hostStaticPrivateKey: host.x25519.privateKey,
        hostEphemeralPrivateKey: hostEph.privateKey,
        hello: requireE2eeHello(helloObj),
        ready: e2eeReady,
      });

      const ct = await clientCipher.encrypt(
        E2eePayloadType.WireText,
        "sealed-ping",
      );
      clientWs.ws.send(ct);
      const received = await hostData.nextMessage();
      expect(received.isBinary).toBe(true);
      const decrypted = await hostCipher.decrypt(expectBinaryBytes(received));
      expect(hostCipher.decodeText(decrypted)).toBe("sealed-ping");

      // Control rebind preserves generation and active splice.
      const rebound = await connectHostControl(relay, {
        joinSecret: "lan-secret",
        controlResumeSecret: host.ack.controlResumeSecret,
        x25519: host.x25519,
        ed25519: host.ed25519,
      });
      expect(rebound.ack.generation).toBe(host.ack.generation);
      expect(rebound.ack.activeConnIds).toContain(connId);

      // Postmortem 122: waiting client in pendingAttaches is evicted with 4401 device_revoked.
      const waiting = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      waiting.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeTokenB,
          e2eeHello,
        }),
      );
      const waitingOpen = parseJsonRecord(await rebound.sock.nextMessage());
      expect(waitingOpen.type).toBe("conn-open");

      rebound.sock.ws.send(
        JSON.stringify({
          type: "device-revoke",
          reqId: "rev-1",
          deviceId: "phone-1",
        }),
      );
      const revokedAck = parseJsonRecord(await rebound.sock.nextMessage());
      expect(revokedAck.ok).toBe(true);
      expect(await waiting.waitClose()).toEqual({
        code: RelayCloseCode.BadCredential,
        reason: "device_revoked",
      });
      const clientClose = await clientWs.waitClose();
      expect(clientClose.code).toBe(RelayCloseCode.BadCredential);
      expect(await relay.activeSplices()).toBe(0);

      // Re-installing credential for revoked device is refused; reconnect fails 4401.
      const readdHash = await sha256B64Url(randomTokenB64Url(32));
      rebound.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "req-readd",
          deviceId: "phone-1",
          resumeTokenHash: readdHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      const refused = parseJsonRecord(await rebound.sock.nextMessage());
      expect(refused.committed).toBe(false);
      expect(refused.error).toBe("device_revoked");

      const retryWs = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      retryWs.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeTokenB,
          e2eeHello,
        }),
      );
      const retryClose = await retryWs.waitClose();
      expect(retryClose.code).toBe(RelayCloseCode.BadCredential);
    });

    test("supports detached host resume, TTL expiry, and SIGTERM 4503 shutdown", async () => {
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
        detachedHostTtlMs: 250,
      });
      servers.push(relay);

      const host = await connectHostControl(relay);
      const resumeToken = randomTokenB64Url(32);
      const resumeHash = await sha256B64Url(resumeToken);
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "det-1",
          deviceId: "dev-det-1",
          resumeTokenHash: resumeHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      await host.sock.nextMessage();

      const { e2eeHello } = await makeE2eeHello();
      const { e2eeReady } = await makeE2eeReady();
      const clientWs = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      clientWs.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeToken,
          e2eeHello,
        }),
      );
      const connOpen = parseJsonRecord(await host.sock.nextMessage());
      const connId = requireString(connOpen, "connId");
      const hostData = await attachHostData(
        relay,
        connId,
        requireString(connOpen, "connTicket"),
        host.ack.generation,
        e2eeReady,
      );
      await clientWs.nextMessage();
      expect(await relay.activeSplices()).toBe(1);

      // Drop control WS -> enters detached state, splice stays live.
      host.sock.close();
      await host.sock.waitClose();
      expect(await relay.hosts()).toBe(0);
      expect(await relay.activeSplices()).toBe(1);

      // Resume within TTL preserves generation and splice.
      const resumed = await connectHostControl(relay, {
        controlResumeSecret: host.ack.controlResumeSecret,
        x25519: host.x25519,
        ed25519: host.ed25519,
      });
      expect(resumed.ack.generation).toBe(host.ack.generation);
      expect(resumed.ack.activeConnIds).toContain(connId);

      clientWs.ws.send(new TextEncoder().encode("still-alive"));
      const echoed = await hostData.nextMessage();
      expect(new TextDecoder().decode(expectBinaryBytes(echoed))).toBe(
        "still-alive",
      );

      // Drop control WS and let detachedHostTtlMs expire -> splice closes with 4404.
      resumed.sock.close();
      const expiredClose = await clientWs.waitClose(2000);
      expect(expiredClose.code).toBe(RelayCloseCode.HostOffline);
      expect(await relay.activeSplices()).toBe(0);

      // Reconnect and verify SIGTERM (stop) closes live splice with 4503 Draining.
      const host2 = await connectHostControl(relay, {
        x25519: host.x25519,
        ed25519: host.ed25519,
      });
      const client2 = await openSocket(
        `${relay.wsUrl}/v1/connect/${host2.relayHostId}`,
      );
      client2.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeToken,
          e2eeHello,
        }),
      );
      const open2 = parseJsonRecord(await host2.sock.nextMessage());
      await attachHostData(
        relay,
        requireString(open2, "connId"),
        requireString(open2, "connTicket"),
        host2.ack.generation,
        e2eeReady,
      );
      await client2.nextMessage();

      servers.splice(servers.indexOf(relay), 1);
      const closedOnStop = client2.waitClose(3000);
      await relay.stop();
      const stopClose = await closedOnStop;
      expect(stopClose.code).toBe(RelayCloseCode.Draining);
    });

    test("tracks initial invite pairing splice without connId so revoke kills it, and enforces maxConnsPerHost", async () => {
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
        inviteCooldownMs: 0,
        attachDeadlineMs: 10_000,
      });
      servers.push(relay);
      const host = await connectHostControl(relay);

      const inviteToken = randomTokenB64Url(32);
      const inviteHash = await sha256B64Url(inviteToken);
      host.sock.ws.send(
        JSON.stringify({
          type: "invite-create",
          reqId: "inv-1",
          inviteTokenHash: inviteHash,
          expiresAt: Date.now() + 60_000,
          maxUses: 2,
        }),
      );
      await host.sock.nextMessage();

      const { e2eeHello } = await makeE2eeHello();
      const { e2eeReady } = await makeE2eeReady();
      const clientWs = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      clientWs.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: inviteToken,
          e2eeHello,
        }),
      );
      const connOpen = parseJsonRecord(await host.sock.nextMessage());
      expect(connOpen.credentialKind).toBe("invite");
      expect(connOpen.deviceId).toBeUndefined();

      await attachHostData(
        relay,
        requireString(connOpen, "connId"),
        requireString(connOpen, "connTicket"),
        host.ack.generation,
        e2eeReady,
      );
      await clientWs.nextMessage();

      // Install credential WITHOUT connId -> attributes unique untracked pairing splice.
      const pairResumeHash = await sha256B64Url(randomTokenB64Url(32));
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "pair-inst-1",
          deviceId: "paired-phone-1",
          resumeTokenHash: pairResumeHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      const instAck = parseJsonRecord(await host.sock.nextMessage());
      expect(instAck.committed).toBe(true);

      // Revoking paired-phone-1 kills the initial pairing splice immediately.
      host.sock.ws.send(
        JSON.stringify({
          type: "device-revoke",
          reqId: "pair-rev-1",
          deviceId: "paired-phone-1",
        }),
      );
      await host.sock.nextMessage();
      const pairClose = await clientWs.waitClose();
      expect(pairClose.code).toBe(RelayCloseCode.BadCredential);
      expect(await relay.activeSplices()).toBe(0);

      // Fill maxConnsPerHost slots with pendingAttaches -> 9th immediately closes 4429 host_conn_limit!
      const activeToken = randomTokenB64Url(32);
      const activeHash = await sha256B64Url(activeToken);
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "limit-inst",
          deviceId: "limit-dev",
          resumeTokenHash: activeHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      await host.sock.nextMessage();

      for (let i = 0; i < RELAY_LIMITS.maxConnsPerHost; i += 1) {
        const ws = await openSocket(
          `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
        );
        ws.ws.send(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: activeToken,
            e2eeHello,
          }),
        );
        const msg = parseJsonRecord(await host.sock.nextMessage());
        expect(msg.type).toBe("conn-open");
      }

      const overflow = createSocketQueue(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      expect(await overflow.waitClose(2000)).toEqual({
        code: RelayCloseCode.OverloadedOrWedged,
        reason: "host_conn_limit",
      });
    });

    test("V-02 + V-29 + V-28: duplicate attach races once, stale generation rejected, superseded control blocked", async () => {
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
      });
      servers.push(relay);
      const host = await connectHostControl(relay);

      const resumeToken = randomTokenB64Url(32);
      const resumeHash = await sha256B64Url(resumeToken);
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "v-inst",
          deviceId: "v-dev",
          resumeTokenHash: resumeHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      await host.sock.nextMessage();

      const { e2eeHello } = await makeE2eeHello();
      const { e2eeReady } = await makeE2eeReady();

      // V-02: two host data legs race for the same connId -> loser gets 4404 unknown_conn.
      const client1 = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      client1.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeToken,
          e2eeHello,
        }),
      );
      const open1 = parseJsonRecord(await host.sock.nextMessage());
      const open1Id = requireString(open1, "connId");
      const open1Ticket = requireString(open1, "connTicket");

      const dataA = await attachHostData(
        relay,
        open1Id,
        open1Ticket,
        host.ack.generation,
        e2eeReady,
      );
      const dataB = await attachHostData(
        relay,
        open1Id,
        open1Ticket,
        host.ack.generation,
        e2eeReady,
      );
      const loser = await Promise.race([dataA.waitClose(), dataB.waitClose()]);
      expect(loser).toEqual({
        code: RelayCloseCode.HostOffline,
        reason: "unknown_conn",
      });
      await client1.nextMessage();
      expect(await relay.activeSplices()).toBe(1);
      client1.close();

      // V-29: stale-generation attach after host reconnect without controlResumeSecret.
      const client2 = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      client2.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeToken,
          e2eeHello,
        }),
      );
      const open2 = parseJsonRecord(await host.sock.nextMessage());

      const hostGen2 = await connectHostControl(relay, {
        x25519: host.x25519,
        ed25519: host.ed25519,
      });
      expect(hostGen2.ack.generation).toBeGreaterThan(host.ack.generation);
      // V-28: old control socket is closed with 4408.
      const oldControlClose = await host.sock.waitClose();
      expect(oldControlClose.code).toBe(RelayCloseCode.PeerGone);

      const staleData = await attachHostData(
        relay,
        requireString(open2, "connId"),
        requireString(open2, "connTicket"),
        host.ack.generation,
        e2eeReady,
      );
      const staleDataClose = await staleData.waitClose();
      const client2Close = await client2.waitClose();
      expect(staleDataClose.code).toBe(RelayCloseCode.PeerGone);
      expect(client2Close.code).toBe(RelayCloseCode.PeerGone);
      expect(await relay.activeSplices()).toBe(0);
    });

    test("CLI flags (--version, --help, invalid --port) and V-01/V-27 control lifecycle parity", async () => {
      const verOut = execFileSync(bloodServerBin, ["relay", "--version"], {
        encoding: "utf8",
      });
      expect(verOut.trim()).toBe("0.1.0");

      const helpOut = execFileSync(bloodServerBin, ["relay", "--help"], {
        encoding: "utf8",
      });
      expect(helpOut).toContain("--port");
      expect(helpOut).toContain("--host");
      expect(helpOut).toContain("--data-dir");
      expect(helpOut).toContain("--join-secret");

      let invalidPortStatus = 0;
      try {
        execFileSync(bloodServerBin, ["relay", "--port", "99999"], {
          stdio: "ignore",
        });
      } catch (error) {
        if (isRecord(error) && typeof error.status === "number") {
          invalidPortStatus = error.status;
        }
      }
      expect(invalidPortStatus).toBe(2);

      // V-27: control socket closing right after host-proof leaves hosts() === 0.
      const relay = await startBloodRelayServer({
        port: 0,
        dbPath: ":memory:",
        detachedHostTtlMs: 80,
      });
      servers.push(relay);

      const x25519 = await generateX25519KeyPair();
      const ed25519 = await generateEd25519KeyPair();
      const xSer = await exportKeyPair(x25519);
      const edSer = await exportKeyPair(ed25519);
      const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);

      const deadWs = await openSocket(`${relay.wsUrl}/v1/host/control`);
      deadWs.ws.send(
        JSON.stringify({
          type: "host-hello",
          v: RELAY_PROTOCOL_VERSION,
          relayHostId,
          relayEpoch: 1,
          hostX25519PubB64: xSer.publicKeyB64,
          hostEd25519PubB64: edSer.publicKeyB64,
        }),
      );
      const ch = parseJsonRecord(await deadWs.nextMessage());
      const sig = await signEd25519(
        ed25519.privateKey,
        buildHostProofTranscript({
          relayHostId,
          relayEpoch: requireNumber(ch, "relayEpoch"),
          challengeId: requireString(ch, "challengeId"),
          nonceB64: requireString(ch, "nonceB64"),
          hostX25519PubB64: xSer.publicKeyB64,
          hostEd25519PubB64: edSer.publicKeyB64,
        }),
      );
      deadWs.ws.send(
        JSON.stringify({
          type: "host-proof",
          challengeId: requireString(ch, "challengeId"),
          signatureB64: sig,
        }),
      );
      deadWs.close();
      await deadWs.waitClose();
      expect(await relay.hosts()).toBe(0);

      // V-01: detached host TTL does not wipe live splice after concurrent control resume.
      const host = await connectHostControl(relay, { x25519, ed25519 });
      const resumeToken = randomTokenB64Url(32);
      const resumeHash = await sha256B64Url(resumeToken);
      host.sock.ws.send(
        JSON.stringify({
          type: "credential-install",
          reqId: "v01-inst",
          deviceId: "v01-dev",
          resumeTokenHash: resumeHash,
          expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
        }),
      );
      await host.sock.nextMessage();

      const { e2eeHello } = await makeE2eeHello();
      const { e2eeReady } = await makeE2eeReady();
      const clientWs = await openSocket(
        `${relay.wsUrl}/v1/connect/${host.relayHostId}`,
      );
      clientWs.ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: resumeToken,
          e2eeHello,
        }),
      );
      const open1 = parseJsonRecord(await host.sock.nextMessage());
      const open1Id = requireString(open1, "connId");
      const hostData = await attachHostData(
        relay,
        open1Id,
        requireString(open1, "connTicket"),
        host.ack.generation,
        e2eeReady,
      );
      await clientWs.nextMessage();
      expect(await relay.activeSplices()).toBe(1);

      const resumed = await connectHostControl(relay, {
        controlResumeSecret: host.ack.controlResumeSecret,
        x25519,
        ed25519,
      });
      host.sock.close();
      expect(resumed.ack.generation).toBe(host.ack.generation);
      expect(resumed.ack.activeConnIds).toContain(open1Id);

      // Wait well past detachedHostTtlMs (80ms) — healthy resumed splice stays alive!
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(await relay.activeSplices()).toBe(1);
      clientWs.ws.send(new TextEncoder().encode("after-ttl"));
      const msg = await hostData.nextMessage();
      expect(new TextDecoder().decode(expectBinaryBytes(msg))).toBe(
        "after-ttl",
      );
    });
  },
);
