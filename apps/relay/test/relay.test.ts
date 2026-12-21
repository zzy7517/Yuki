import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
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
  type RelayClientHelloFrame,
  type RelayToHostControl,
  type SubtleKeyPair,
} from "@yuki/relay-contract";
import { startRelayServer, type RelayServer } from "../src/server";

const servers: RelayServer[] = [];
const openSockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    ws.terminate();
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
});

function track(ws: WebSocket): WebSocket {
  openSockets.push(ws);
  return ws;
}

function nextMessage(
  ws: WebSocket,
): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    ws.once("message", (raw, isBinary) => {
      const data = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      resolve({ data, isBinary });
    });
    ws.once("error", reject);
    ws.once("close", (code, reason) =>
      reject(new Error(`closed ${code}: ${reason.toString()}`)),
    );
  });
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) =>
      resolve({ code, reason: reason.toString() }),
    );
  });
}

async function connectHostControl(
  relay: RelayServer,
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

  const ws = track(new WebSocket(`${relay.wsUrl}/v1/host/control`));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(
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

  const challenge = JSON.parse(
    (await nextMessage(ws)).data.toString("utf8"),
  ) as Extract<RelayToHostControl, { type: "host-challenge" }>;
  expect(challenge.type).toBe("host-challenge");

  const transcript = buildHostProofTranscript({
    relayHostId,
    relayEpoch: challenge.relayEpoch,
    challengeId: challenge.challengeId,
    nonceB64: challenge.nonceB64,
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
  });
  const signatureB64 = await signEd25519(ed25519.privateKey, transcript);
  ws.send(
    JSON.stringify({
      type: "host-proof",
      challengeId: challenge.challengeId,
      signatureB64,
    }),
  );

  const ack = JSON.parse(
    (await nextMessage(ws)).data.toString("utf8"),
  ) as Extract<RelayToHostControl, { type: "hello-ack" }>;
  expect(ack.type).toBe("hello-ack");
  return { ws, relayHostId, x25519, ed25519, xSer, edSer, ack };
}

describe("standalone single-node relay server", () => {
  test("fast-fails with 4404 when host is offline and serves /up and /version", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);

    const up = await fetch(`${relay.url}/up`);
    expect(up.status).toBe(200);
    expect((await up.text()).trim()).toBe("ok");

    const ver = (await (await fetch(`${relay.url}/version`)).json()) as {
      name: string;
      protocol: number;
    };
    expect(ver.name).toBe("yuki-relay");
    expect(ver.protocol).toBe(1);

    const ws = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/missinghost1234`),
    );
    const closed = await waitClose(ws);
    expect(closed.code).toBe(RelayCloseCode.HostOffline);
  });

  test("authenticates host, splices E2EE data legs, enforces credential revoke, and rebinds control", async () => {
    const relay = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      joinSecret: "lan-secret",
      inviteCooldownMs: 0,
    });
    servers.push(relay);

    // Wrong join secret is rejected
    const badWs = track(new WebSocket(`${relay.wsUrl}/v1/host/control`));
    await new Promise<void>((resolve) => badWs.once("open", () => resolve()));
    badWs.send(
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
    expect((await waitClose(badWs)).code).toBe(RelayCloseCode.BadCredential);

    // Connect real host
    const host = await connectHostControl(relay, { joinSecret: "lan-secret" });
    expect(relay.hosts()).toBe(1);

    // Install resume credential (idempotent by reqId)
    const resumeToken = randomTokenB64Url(32);
    const resumeHash = await sha256B64Url(resumeToken);
    const installMsg = {
      type: "credential-install",
      reqId: "req-1",
      deviceId: "phone-1",
      resumeTokenHash: resumeHash,
      expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
    };
    host.ws.send(JSON.stringify(installMsg));
    const installed1 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "credential-installed" }>;
    expect(installed1.committed).toBe(true);

    // Repeat same reqId is idempotent
    host.ws.send(JSON.stringify(installMsg));
    const installed2 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "credential-installed" }>;
    expect(installed2.expiresAt).toBe(installed1.expiresAt);

    // Client connects with first-frame auth (browser-compatible path)
    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const clientWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) =>
      clientWs.once("open", () => resolve()),
    );
    clientWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello,
      }),
    );

    const connOpen = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "conn-open" }>;
    expect(connOpen.type).toBe("conn-open");
    expect(connOpen.deviceId).toBe("phone-1");

    // Host opens outbound data leg
    const hostEph = await generateX25519KeyPair();
    const e2eeReady: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: (await exportKeyPair(hostEph)).publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };
    const hostDataWs = track(
      new WebSocket(`${relay.wsUrl}/v1/host/data/${connOpen.connId}`, {
        headers: {
          "x-yuki-conn-ticket": connOpen.connTicket,
          "x-yuki-generation": String(host.ack.generation),
          "x-yuki-e2ee-ready": Buffer.from(
            JSON.stringify(e2eeReady),
            "utf8",
          ).toString("base64url"),
        },
      }),
    );
    await new Promise<void>((resolve) =>
      hostDataWs.once("open", () => resolve()),
    );

    // Client receives relay-hello
    const relayHello = JSON.parse(
      (await nextMessage(clientWs)).data.toString("utf8"),
    ) as RelayClientHelloFrame;
    expect(relayHello.ok).toBe(true);
    expect(relayHello.acceptedAs).toBe("current");
    expect(relay.activeSplices()).toBe(1);

    // Exchange encrypted binary frames through the splice
    const clientCipher = await E2eeSession.forClient({
      relayHostId: host.relayHostId,
      hostX25519PubB64: host.xSer.publicKeyB64,
      clientEphemeralPrivateKey: clientEph.privateKey,
      hello: e2eeHello,
      ready: relayHello.e2eeReady,
    });
    const hostCipher = await E2eeSession.forHost({
      relayHostId: host.relayHostId,
      hostX25519PubB64: host.xSer.publicKeyB64,
      hostStaticPrivateKey: host.x25519.privateKey,
      hostEphemeralPrivateKey: hostEph.privateKey,
      hello: connOpen.e2eeHello,
      ready: e2eeReady,
    });

    const ct = await clientCipher.encrypt(
      E2eePayloadType.WireText,
      "sealed-ping",
    );
    clientWs.send(ct, { binary: true });
    const received = await nextMessage(hostDataWs);
    expect(received.isBinary).toBe(true);
    expect(hostCipher.decodeText(await hostCipher.decrypt(received.data))).toBe(
      "sealed-ping",
    );

    // Control rebind preserves generation and active splice
    const rebound = await connectHostControl(relay, {
      joinSecret: "lan-secret",
      controlResumeSecret: host.ack.controlResumeSecret,
      x25519: host.x25519,
      ed25519: host.ed25519,
    });
    expect(rebound.ack.generation).toBe(host.ack.generation);
    expect(rebound.ack.activeConnIds).toContain(connOpen.connId);

    // Revoking device closes its live splice immediately and rejects reconnect with 4401
    const clientClosed = waitClose(clientWs);
    rebound.ws.send(
      JSON.stringify({
        type: "device-revoke",
        reqId: "rev-1",
        deviceId: "phone-1",
      }),
    );
    const revokedAck = JSON.parse(
      (await nextMessage(rebound.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "device-revoked" }>;
    expect(revokedAck.ok).toBe(true);
    expect((await clientClosed).code).toBe(RelayCloseCode.BadCredential);
    expect(relay.activeSplices()).toBe(0);

    // Reconnect attempt with revoked resume token fails 4401
    const retryWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => retryWs.once("open", () => resolve()));
    retryWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello,
      }),
    );
    expect((await waitClose(retryWs)).code).toBe(RelayCloseCode.BadCredential);
  });

  test("drain notifies hosts and rejects new client connections with 4503", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);
    const host = await connectHostControl(relay);

    const drainMsg = nextMessage(host.ws);
    relay.drain(5_000, "rolling-upgrade");
    const parsed = JSON.parse(
      (await drainMsg).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "drain" }>;
    expect(parsed.type).toBe("drain");
    expect(parsed.reason).toBe("rolling-upgrade");

    const ws = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    expect((await waitClose(ws)).code).toBe(RelayCloseCode.Draining);
  });
});
