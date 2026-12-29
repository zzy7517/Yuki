import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  randomTokenB64Url,
  RELAY_LIMITS,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  type E2eeAuth,
  type E2eeHello,
  type E2eeReady,
  type HostToRelayControl,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import { Store } from "@yuki/host-core/store";
import {
  applyMigrations,
  loadMigrations,
  openDatabase,
  type DB,
} from "../src/db";
import { RelayDataLegs } from "../src/relay/data-legs";
import { PairedDevices } from "../src/relay/devices";
import { loadOrCreateHostRelayIdentity } from "../src/relay/keypair";

const migrationsDir = new URL("../src/migrations", import.meta.url).pathname;

const dirs: string[] = [];
const dbs: DB[] = [];
const servers: WebSocketServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.terminate();
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  for (const db of dbs.splice(0)) {
    db.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(`${tmpdir()}/yuki-data-legs-`);
  dirs.push(dir);
  return dir;
}

function bufferFromRaw(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  return Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
}

async function waitClose(
  ws: WebSocket,
): Promise<{ code: number; reason: string }> {
  const closed = await new Promise<{ code: number; reason: string }>(
    (resolve) => {
      ws.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString("utf8") });
      });
    },
  );
  return closed;
}

async function nextMessage(
  ws: WebSocket,
): Promise<{ data: Buffer; isBinary: boolean }> {
  const msg = await new Promise<{ data: Buffer; isBinary: boolean }>(
    (resolve, reject) => {
      ws.once("message", (raw, isBinary) => {
        resolve({ data: bufferFromRaw(raw), isBinary });
      });
      ws.once("error", reject);
      ws.once("close", (code, reason) => {
        reject(new Error(`closed ${code}: ${reason.toString("utf8")}`));
      });
    },
  );
  return msg;
}

async function createSocketPair(): Promise<{
  readonly client: WebSocket;
  readonly server: WebSocket;
}> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(wss);
  await new Promise<void>((resolve) => {
    wss.once("listening", () => {
      resolve();
    });
  });
  const addr = wss.address();
  if (typeof addr !== "object" || addr === null) {
    throw new Error("Expected bound WebSocketServer address");
  }
  const serverSide = Promise.withResolvers<WebSocket>();
  wss.once("connection", (ws) => {
    sockets.push(ws);
    serverSide.resolve(ws);
  });
  const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
  sockets.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once("open", () => {
      resolve();
    });
    client.once("error", reject);
  });
  const server = await serverSide.promise;
  return { client, server };
}

type PipeStub = ConstructorParameters<typeof RelayDataLegs>[0]["pipe"];

async function makeDataLegs(opts?: {
  connected?: () => boolean;
  controlRequest?: (
    reqId: string,
    message: HostToRelayControl,
  ) => Promise<RelayToHostControl>;
}) {
  const dataDir = createTempDir();
  const db = openDatabase(`${dataDir}/yuki.sqlite`);
  applyMigrations(db, loadMigrations(migrationsDir));
  dbs.push(db);
  const store = new Store(db);
  const devices = new PairedDevices(store);
  const identity = await loadOrCreateHostRelayIdentity(dataDir);
  const wireFrames: string[] = [];

  const fakePipe: PipeStub = {
    port: 0,
    clients: 0,
    attach(channel) {
      void channel;
      return {
        handle: async (text: string): Promise<void> => {
          wireFrames.push(text);
        },
        send: (): void => {},
        close: (): void => {},
      };
    },
    stop: async (): Promise<void> => {},
  };

  const legs = new RelayDataLegs({
    pipe: fakePipe,
    identity,
    devices,
    warn: () => {},
    push: () => {},
    connected: opts?.connected ?? (() => true),
    relayUrl: () => undefined,
    controlRequest:
      opts?.controlRequest ??
      (async (reqId, message): Promise<RelayToHostControl> => {
        if (message.type === "credential-install") {
          return {
            type: "credential-installed",
            reqId,
            deviceId: message.deviceId,
            committed: true,
            expiresAt: message.expiresAt,
          };
        }
        return {
          type: "invite-created",
          reqId,
          ok: true,
        };
      }),
  });

  return { legs, devices, identity, wireFrames };
}

function parseE2eeReady(candidate: unknown): E2eeReady {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !("v" in candidate) ||
    !("sessionIdB64" in candidate) ||
    !("hostEphemeralPubB64" in candidate) ||
    !("hostNonceB64" in candidate) ||
    candidate.v !== E2EE_VERSION ||
    typeof candidate.sessionIdB64 !== "string" ||
    typeof candidate.hostEphemeralPubB64 !== "string" ||
    typeof candidate.hostNonceB64 !== "string"
  ) {
    throw new TypeError("Invalid e2eeReady payload");
  }
  return {
    v: E2EE_VERSION,
    sessionIdB64: candidate.sessionIdB64,
    hostEphemeralPubB64: candidate.hostEphemeralPubB64,
    hostNonceB64: candidate.hostNonceB64,
  };
}

function readE2eeReadyFromHello(raw: Buffer): E2eeReady {
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("e2eeReady" in parsed)
  ) {
    throw new TypeError("Expected relay-hello with e2eeReady");
  }
  return parseE2eeReady(parsed.e2eeReady);
}

async function openDirectSession(
  legs: RelayDataLegs,
  identity: Awaited<ReturnType<typeof loadOrCreateHostRelayIdentity>>,
) {
  const { client, server } = await createSocketPair();
  const eph = await generateX25519KeyPair();
  const ephExported = await exportKeyPair(eph);
  const hello: E2eeHello = {
    v: E2EE_VERSION,
    clientEphemeralPubB64: ephExported.publicKeyB64,
    clientNonceB64: randomTokenB64Url(32),
  };
  const helloMsg = nextMessage(client);
  await legs.acceptDirect(server, hello, 1);
  const helloFrame = await helloMsg;
  const ready = readE2eeReadyFromHello(helloFrame.data);
  const session = await E2eeSession.forClient({
    relayHostId: identity.relayHostId,
    hostX25519PubB64: identity.hostX25519PubB64,
    clientEphemeralPrivateKey: eph.privateKey,
    hello,
    ready,
  });
  return { client, server, session };
}

async function openRelayLegSession(
  legs: RelayDataLegs,
  identity: Awaited<ReturnType<typeof loadOrCreateHostRelayIdentity>>,
) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(wss);
  await new Promise<void>((resolve) => {
    wss.once("listening", () => {
      resolve();
    });
  });
  const addr = wss.address();
  if (typeof addr !== "object" || addr === null) {
    throw new Error("Expected bound WebSocketServer address");
  }
  const eph = await generateX25519KeyPair();
  const ephExported = await exportKeyPair(eph);
  const hello: E2eeHello = {
    v: E2EE_VERSION,
    clientEphemeralPubB64: ephExported.publicKeyB64,
    clientNonceB64: randomTokenB64Url(32),
  };
  const connected = Promise.withResolvers<{
    ws: WebSocket;
    readyHeader: string;
  }>();
  wss.once("connection", (ws, req) => {
    sockets.push(ws);
    const header = req.headers["x-yuki-e2ee-ready"];
    connected.resolve({
      ws,
      readyHeader: typeof header === "string" ? header : "",
    });
  });
  const connId = `${identity.relayHostId}.${randomTokenB64Url(12)}`;
  await legs.open(
    {
      type: "conn-open",
      connId,
      connTicket: "test-ticket",
      credentialKind: "invite",
      attachDeadlineMs: 10_000,
      e2eeHello: hello,
    },
    {
      generation: 1,
      dialUrl: `ws://127.0.0.1:${addr.port}`,
      current: () => true,
    },
  );
  const { ws, readyHeader } = await connected.promise;
  const decodedReady = Buffer.from(readyHeader, "base64url").toString("utf8");
  const parsedReady: unknown = JSON.parse(decodedReady);
  const ready = parseE2eeReady(parsedReady);
  const session = await E2eeSession.forClient({
    relayHostId: identity.relayHostId,
    hostX25519PubB64: identity.hostX25519PubB64,
    clientEphemeralPrivateKey: eph.privateKey,
    hello,
    ready,
  });
  return { client: ws, session };
}

async function sendPairAuth(
  client: WebSocket,
  session: E2eeSession,
  pairNonce: string,
  deviceId: string,
  devPair?: Awaited<ReturnType<typeof generateEd25519KeyPair>>,
) {
  const keys = devPair ?? (await generateEd25519KeyPair());
  const ser = await exportKeyPair(keys);
  const msg = buildDeviceAuthMessage(
    session.transcriptHashB64,
    deviceId,
    "pair",
    pairNonce,
  );
  const frame: E2eeAuth = {
    type: "e2ee-auth",
    v: E2EE_VERSION,
    mode: "pair",
    transcriptHashB64: session.transcriptHashB64,
    pairNonce,
    deviceId,
    deviceName: "Test Device",
    devicePubKeyB64: ser.publicKeyB64,
    signatureB64: await signEd25519(keys.privateKey, msg),
    resumeTokenHash: await sha256B64Url("test-resume-token"),
    installReqId: randomTokenB64Url(12),
  };
  client.send(
    await session.encrypt(E2eePayloadType.AuthJson, JSON.stringify(frame)),
  );
  return keys;
}

describe("RelayDataLegs pure rules & host enforcement", () => {
  test("isolates direct and relay pair nonces and rejects expired nonces", async () => {
    const { legs, identity } = await makeDataLegs();
    const relayNonce = legs.issuePairNonce(Date.now() + 60_000, false);
    const directNonce = legs.issuePairNonce(Date.now() + 60_000, true);
    const expiredNonce = legs.issuePairNonce(Date.now() - 1, true);

    // Relay nonce presented on a direct leg -> 4401 invalid_pair_nonce.
    const direct1 = await openDirectSession(legs, identity);
    const closed1 = waitClose(direct1.client);
    await sendPairAuth(
      direct1.client,
      direct1.session,
      relayNonce,
      "dev_direct_1",
    );
    expect(await closed1).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "invalid_pair_nonce",
    });

    // Direct nonce presented on a relay leg -> 4401 invalid_pair_nonce.
    const relay1 = await openRelayLegSession(legs, identity);
    const closed2 = waitClose(relay1.client);
    await sendPairAuth(
      relay1.client,
      relay1.session,
      directNonce,
      "dev_relay_1",
    );
    expect(await closed2).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "invalid_pair_nonce",
    });

    // Expired direct nonce -> 4401 invalid_pair_nonce.
    const direct2 = await openDirectSession(legs, identity);
    const closed3 = waitClose(direct2.client);
    await sendPairAuth(
      direct2.client,
      direct2.session,
      expiredNonce,
      "dev_exp_1",
    );
    expect(await closed3).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "invalid_pair_nonce",
    });
  });

  test("restores pair nonce only on explicit Relay refusal while unexpired, never on ambiguous failure", async () => {
    let attempt = 0;
    const { legs, identity } = await makeDataLegs({
      controlRequest: async (reqId, message): Promise<RelayToHostControl> => {
        attempt += 1;
        if (message.type !== "credential-install") {
          return { type: "invite-created", reqId, ok: true };
        }
        if (attempt === 1) {
          return {
            type: "credential-installed",
            reqId,
            deviceId: message.deviceId,
            committed: false,
            expiresAt: 0,
            error: "temporary_refusal",
          };
        }
        if (attempt === 2) {
          return {
            type: "credential-installed",
            reqId,
            deviceId: message.deviceId,
            committed: true,
            expiresAt: message.expiresAt,
          };
        }
        return {
          type: "drain",
          reason: "ambiguous",
          graceMs: 1000,
        };
      },
    });

    const nonce1 = legs.issuePairNonce(Date.now() + 60_000, false);

    // Explicit refusal restores nonce1.
    const r1 = await openRelayLegSession(legs, identity);
    const r1Closed = waitClose(r1.client);
    await sendPairAuth(r1.client, r1.session, nonce1, "dev_retry_1");
    expect(await r1Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "credential_install_failed",
    });

    // Retry with restored nonce1 succeeds.
    const r2 = await openRelayLegSession(legs, identity);
    const r2Reply = nextMessage(r2.client);
    await sendPairAuth(r2.client, r2.session, nonce1, "dev_retry_1");
    const r2Frame = await r2Reply;
    const dec = await r2.session.decrypt(r2Frame.data);
    expect(r2.session.decodeText(dec)).toContain('"resumeCommitted":true');

    // Ambiguous failure keeps nonce2 spent.
    const nonce2 = legs.issuePairNonce(Date.now() + 60_000, false);
    const r3 = await openRelayLegSession(legs, identity);
    const r3Closed = waitClose(r3.client);
    await sendPairAuth(r3.client, r3.session, nonce2, "dev_ambig_1");
    expect(await r3Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "credential_install_failed",
    });

    const r4 = await openRelayLegSession(legs, identity);
    const r4Closed = waitClose(r4.client);
    await sendPairAuth(r4.client, r4.session, nonce2, "dev_ambig_1");
    expect(await r4Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "invalid_pair_nonce",
    });
  });

  test("distinguishes unknown_direct_device vs device_revoked and cuts revoked legs on next WireText", async () => {
    const { legs, devices, identity, wireFrames } = await makeDataLegs();
    const devKeys = await generateEd25519KeyPair();

    // Unknown device on direct leg -> 4401 unknown_direct_device.
    const d1 = await openDirectSession(legs, identity);
    const d1Closed = waitClose(d1.client);
    const sig1 = await signEd25519(
      devKeys.privateKey,
      buildDeviceAuthMessage(
        d1.session.transcriptHashB64,
        "dev_unknown_1",
        "device",
      ),
    );
    d1.client.send(
      await d1.session.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify({
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "device",
          transcriptHashB64: d1.session.transcriptHashB64,
          deviceId: "dev_unknown_1",
          signatureB64: sig1,
        } satisfies E2eeAuth),
      ),
    );
    expect(await d1Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "unknown_direct_device",
    });

    // Unknown device on relay leg -> 4401 device_revoked.
    const r1 = await openRelayLegSession(legs, identity);
    const r1Closed = waitClose(r1.client);
    const sig2 = await signEd25519(
      devKeys.privateKey,
      buildDeviceAuthMessage(
        r1.session.transcriptHashB64,
        "dev_unknown_1",
        "device",
      ),
    );
    r1.client.send(
      await r1.session.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify({
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "device",
          transcriptHashB64: r1.session.transcriptHashB64,
          deviceId: "dev_unknown_1",
          signatureB64: sig2,
        } satisfies E2eeAuth),
      ),
    );
    expect(await r1Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "device_revoked",
    });

    // Pair direct device, send WireText, revoke in store -> next WireText closes 4401 device_revoked.
    const nonce = legs.issuePairNonce(Date.now() + 60_000, true);
    const d2 = await openDirectSession(legs, identity);
    const authReply = nextMessage(d2.client);
    await sendPairAuth(d2.client, d2.session, nonce, "dev_live_1", devKeys);
    await authReply;

    d2.client.send(await d2.session.encrypt(E2eePayloadType.WireText, "hello"));
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(wireFrames).toEqual(["hello"]);

    devices.revoke("dev_live_1");
    const d2Closed = waitClose(d2.client);
    d2.client.send(
      await d2.session.encrypt(E2eePayloadType.WireText, "after-revoke"),
    );
    expect(await d2Closed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "device_revoked",
    });
    expect(wireFrames).toEqual(["hello"]);
  });

  test("enforces maxConnsPerHost on acceptDirect with 4429 busy", async () => {
    const { legs, identity } = await makeDataLegs();
    for (let i = 0; i < RELAY_LIMITS.maxConnsPerHost; i += 1) {
      await openDirectSession(legs, identity);
    }
    expect(legs.size).toBe(RELAY_LIMITS.maxConnsPerHost);

    const { client, server } = await createSocketPair();
    const closed = waitClose(client);
    const eph = await generateX25519KeyPair();
    const ephExported = await exportKeyPair(eph);
    await legs.acceptDirect(
      server,
      {
        v: E2EE_VERSION,
        clientEphemeralPubB64: ephExported.publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      },
      1,
    );
    expect(await closed).toEqual({
      code: RelayCloseCode.OverloadedOrWedged,
      reason: "busy",
    });
    legs.closeAll("host_stopping");
  });
});
