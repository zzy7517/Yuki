import { isE2eeReady } from "@yuki/relay-core";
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
  type RelayToHostControl,
  type SubtleKeyPair,
} from "@yuki/relay-contract";
import { startRelayServer, type RelayServer } from "../src/server";
import { RelayStore } from "../src/store";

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

function messageBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  return Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
}

function nextMessage(
  ws: WebSocket,
): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    ws.once("message", (raw, isBinary) => {
      const data = messageBuffer(raw);
      resolve({ data, isBinary });
    });
    ws.once("error", reject);
    ws.once("close", (code, reason) => {
      reject(new Error(`closed ${code}: ${reason.toString()}`));
    });
  });
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

async function connectHostControl(
  relay: Pick<RelayServer, "wsUrl">,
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

  const ws = track(
    new WebSocket(`${relay.wsUrl}/v1/host/control?hostId=${relayHostId}`),
  );
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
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

    await exerciseRelay(relay);
  });

  // Opt in to replay the same protocol through a local workerd instance.
  const port = process.env.YUKI_TEST_WORKER_PORT;
  if (port !== undefined && /^\d{1,5}$/u.test(port)) {
    test("Workerd relay accepts the Node host and client protocol", async () => {
      await exerciseRelay({ wsUrl: `ws://127.0.0.1:${port}` });
    });
  }

  async function exerciseRelay(
    relay: Pick<RelayServer, "wsUrl"> &
      Partial<Pick<RelayServer, "hosts" | "activeSplices">>,
  ): Promise<void> {
    // Wrong join secret is rejected
    const badWs = track(
      new WebSocket(`${relay.wsUrl}/v1/host/control?hostId=0123456789abcdef`),
    );
    await new Promise<void>((resolve) => {
      badWs.once("open", () => {
        resolve();
      });
    });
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

    // The unauthenticated query hint never grants authority over a different host.
    const wrong = track(
      new WebSocket(`${relay.wsUrl}/v1/host/control?hostId=0123456789abcdef`),
    );
    const wrongClose = waitClose(wrong);
    await new Promise<void>((resolve, reject) => {
      wrong.once("open", () => {
        resolve();
      });
      wrong.once("error", reject);
    });
    const { publicKeyB64: otherKey } = await exportKeyPair(
      await generateX25519KeyPair(),
    );
    wrong.send(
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
    expect(await wrongClose).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "relay_host_id_mismatch",
    });

    // Connect real host
    const host = await connectHostControl(relay, { joinSecret: "lan-secret" });
    if (relay.hosts) {
      expect(relay.hosts()).toBe(1);
    }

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
    await new Promise<void>((resolve) => {
      clientWs.once("open", () => {
        resolve();
      });
    });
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
    const helloPending = nextMessage(clientWs);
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
    await new Promise<void>((resolve) => {
      hostDataWs.once("open", () => {
        resolve();
      });
    });

    // Client receives relay-hello
    const helloMessage = await helloPending;
    const relayHello: unknown = JSON.parse(helloMessage.data.toString("utf8"));
    if (
      relayHello === null ||
      typeof relayHello !== "object" ||
      !("ok" in relayHello) ||
      !("acceptedAs" in relayHello) ||
      !("e2eeReady" in relayHello) ||
      !isE2eeReady(relayHello.e2eeReady)
    ) {
      throw new Error("Invalid relay-hello");
    }
    expect(relayHello.ok).toBe(true);
    expect(relayHello.acceptedAs).toBe("current");
    if (relay.activeSplices) {
      expect(relay.activeSplices()).toBe(1);
    }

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
    const receiving = nextMessage(hostDataWs);
    clientWs.send(ct, { binary: true });
    const received = await receiving;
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

    // A second client can be waiting for the host data leg at revocation.
    const encodedHello = Buffer.from(JSON.stringify(e2eeHello)).toString(
      "base64url",
    );
    const waiting = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`, {
        headers: {
          authorization: `Bearer ${resumeToken}`,
          "x-yuki-e2ee-hello": encodedHello,
        },
      }),
    );
    const waitingClosed = waitClose(waiting);
    const waitingOpen = await nextMessage(rebound.ws);
    expect(waitingOpen.data.toString("utf8")).toContain('"conn-open"');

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
    expect(await waitingClosed).toEqual({
      code: RelayCloseCode.BadCredential,
      reason: "device_revoked",
    });
    expect((await clientClosed).code).toBe(RelayCloseCode.BadCredential);
    if (relay.activeSplices) {
      expect(relay.activeSplices()).toBe(0);
    }

    // Reconnect attempt with revoked resume token fails 4401
    const retryWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      retryWs.once("open", () => {
        resolve();
      });
    });
    retryWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello,
      }),
    );
    expect((await waitClose(retryWs)).code).toBe(RelayCloseCode.BadCredential);
  }

  test("drain notifies hosts and rejects new client connections with 4503", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);
    const host = await connectHostControl(relay);

    const drainMsg = nextMessage(host.ws);
    relay.drain(5000, "rolling-upgrade");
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

  test("refuses to re-activate a revoked device via credential-install", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);
    const host = await connectHostControl(relay);

    const token1 = randomTokenB64Url(32);
    const token2 = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "req-1",
        deviceId: "revoked-dev-1",
        resumeTokenHash: await sha256B64Url(token1),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    const installed1 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "credential-installed" }>;
    expect(installed1.committed).toBe(true);

    host.ws.send(
      JSON.stringify({
        type: "device-revoke",
        reqId: "rev-1",
        deviceId: "revoked-dev-1",
      }),
    );
    await nextMessage(host.ws);

    // Attempting to install a new credential for the revoked device must be refused.
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "req-2",
        deviceId: "revoked-dev-1",
        resumeTokenHash: await sha256B64Url(token2),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    const installed2 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "credential-installed" }>;
    expect(installed2.committed).toBe(false);
    expect(installed2.error).toBe("device_revoked");

    // Token2 must not authenticate.
    const verify = relay.store.verifyCredential(
      host.relayHostId,
      await sha256B64Url(token2),
    );
    expect(verify.ok).toBe(false);
  });

  test("supports detached host resume after control disconnect and closes splices on TTL expiry", async () => {
    const relay = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      detachedHostTtlMs: 250,
    });
    servers.push(relay);

    const host = await connectHostControl(relay);
    const resumeToken = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "req-det-1",
        deviceId: "device-det-1",
        resumeTokenHash: await sha256B64Url(resumeToken),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    await nextMessage(host.ws);

    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const clientWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      clientWs.once("open", () => {
        resolve();
      });
    });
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
    await new Promise<void>((resolve) => {
      hostDataWs.once("open", () => {
        resolve();
      });
    });
    await nextMessage(clientWs);
    expect(relay.activeSplices()).toBe(1);

    // Drop control WS completely BEFORE reconnecting -> host moves into detachedHosts.
    const oldControlClosed = waitClose(host.ws);
    host.ws.close();
    await oldControlClosed;
    expect(relay.hosts()).toBe(0);
    expect(relay.activeSplices()).toBe(1);

    // Reconnect within TTL using controlResumeSecret -> preserves generation and live splice.
    const resumed = await connectHostControl(relay, {
      controlResumeSecret: host.ack.controlResumeSecret,
      x25519: host.x25519,
      ed25519: host.ed25519,
    });
    expect(resumed.ack.generation).toBe(host.ack.generation);
    expect(resumed.ack.activeConnIds).toContain(connOpen.connId);

    // Splice still forwards frames cleanly.
    clientWs.send(Buffer.from("still-alive"), { binary: true });
    const echoed = await nextMessage(hostDataWs);
    expect(echoed.data.toString("utf8")).toBe("still-alive");

    // Now drop control WS and let detachedHostTtlMs expire -> active splice is torn down.
    const clientClosed = waitClose(clientWs);
    resumed.ws.close();
    expect((await clientClosed).code).toBe(RelayCloseCode.HostOffline);
    expect(relay.activeSplices()).toBe(0);

    // Also verify stop() synchronously cleans up detached hosts with long TTLs.
    const relayLongTtl = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      detachedHostTtlMs: 30_000,
    });
    servers.push(relayLongTtl);
    const host2 = await connectHostControl(relayLongTtl);
    const tok2 = randomTokenB64Url(32);
    host2.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "req-stop-1",
        deviceId: "device-stop-1",
        resumeTokenHash: await sha256B64Url(tok2),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    await nextMessage(host2.ws);
    const client2 = track(
      new WebSocket(`${relayLongTtl.wsUrl}/v1/connect/${host2.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      client2.once("open", () => {
        resolve();
      });
    });
    client2.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: tok2,
        e2eeHello,
      }),
    );
    const open2 = JSON.parse(
      (await nextMessage(host2.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "conn-open" }>;
    const data2 = track(
      new WebSocket(`${relayLongTtl.wsUrl}/v1/host/data/${open2.connId}`, {
        headers: {
          "x-yuki-conn-ticket": open2.connTicket,
          "x-yuki-generation": String(host2.ack.generation),
          "x-yuki-e2ee-ready": Buffer.from(
            JSON.stringify(e2eeReady),
            "utf8",
          ).toString("base64url"),
        },
      }),
    );
    await new Promise<void>((resolve) => {
      data2.once("open", () => {
        resolve();
      });
    });
    await nextMessage(client2);
    const detached2 = waitClose(host2.ws);
    host2.ws.close();
    await detached2;
    expect(relayLongTtl.activeSplices()).toBe(1);

    const client2Closed = waitClose(client2);
    servers.splice(servers.indexOf(relayLongTtl), 1);
    await relayLongTtl.stop();
    expect((await client2Closed).code).toBe(RelayCloseCode.Draining);
    expect(relayLongTtl.activeSplices()).toBe(0);
  });

  test("tracks deviceId on initial invite pairing splice upon credential-install so revoke kills it", async () => {
    const relay = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      inviteCooldownMs: 0,
    });
    servers.push(relay);
    const host = await connectHostControl(relay);

    const inviteToken = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "invite-create",
        reqId: "inv-1",
        inviteTokenHash: await sha256B64Url(inviteToken),
        expiresAt: Date.now() + 60_000,
        maxUses: 2,
      }),
    );
    await nextMessage(host.ws);

    // Client connects with invite (so pending.deviceId is undefined).
    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const clientWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      clientWs.once("open", () => {
        resolve();
      });
    });
    clientWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: inviteToken,
        e2eeHello,
      }),
    );
    const connOpen = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "conn-open" }>;
    expect(connOpen.credentialKind).toBe("invite");
    expect(connOpen.deviceId).toBeUndefined();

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
    await new Promise<void>((resolve) => {
      hostDataWs.once("open", () => {
        resolve();
      });
    });
    await nextMessage(clientWs);

    // Host installs credential during pairing (without passing connId -> matches unique untracked splice).
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "pair-inst-1",
        deviceId: "paired-phone-1",
        resumeTokenHash: await sha256B64Url(randomTokenB64Url(32)),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    const instAck = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "credential-installed" }>;
    expect(instAck.committed).toBe(true);

    // Revoking paired-phone-1 must kill the live initial pairing splice immediately!
    const clientClosed = waitClose(clientWs);
    host.ws.send(
      JSON.stringify({
        type: "device-revoke",
        reqId: "pair-rev-1",
        deviceId: "paired-phone-1",
      }),
    );
    await nextMessage(host.ws);
    expect((await clientClosed).code).toBe(RelayCloseCode.BadCredential);
    expect(relay.activeSplices()).toBe(0);
  });

  test("enforces maxConnsPerHost including pendingAttaches and serializes control frames", async () => {
    const relay = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      attachDeadlineMs: 10_000,
    });
    servers.push(relay);
    const host = await connectHostControl(relay);

    // Pipeline credential-install and device-revoke back-to-back in the same tick.
    const receivedControl: string[] = [];
    const controlWaiters: ((type: string) => void)[] = [];
    host.ws.on("message", (raw) => {
      const msg: unknown = JSON.parse(messageBuffer(raw).toString("utf8"));
      if (
        typeof msg !== "object" ||
        msg === null ||
        !("type" in msg) ||
        typeof msg.type !== "string"
      ) {
        throw new TypeError("Expected a relay control message");
      }
      const waiter = controlWaiters.shift();
      if (waiter !== undefined) {
        waiter(msg.type);
      } else {
        receivedControl.push(msg.type);
      }
    });
    const nextControlType = async (): Promise<string> => {
      const queued = receivedControl.shift();
      if (queued !== undefined) {
        return queued;
      }
      const type = await new Promise<string>((resolve) => {
        controlWaiters.push(resolve);
      });
      return type;
    };

    const revokedToken = randomTokenB64Url(32);
    const activeToken = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "pipe-1",
        deviceId: "pipe-dev-1",
        resumeTokenHash: await sha256B64Url(revokedToken),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    host.ws.send(
      JSON.stringify({
        type: "device-revoke",
        reqId: "pipe-2",
        deviceId: "pipe-dev-1",
      }),
    );
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "pipe-3",
        deviceId: "pipe-dev-2",
        resumeTokenHash: await sha256B64Url(activeToken),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    expect(await nextControlType()).toBe("credential-installed");
    expect(await nextControlType()).toBe("device-revoked");
    expect(await nextControlType()).toBe("credential-installed");
    expect(
      relay.store.verifyCredential(
        host.relayHostId,
        await sha256B64Url(revokedToken),
      ).ok,
    ).toBe(false);

    // Fill maxConnsPerHost slots purely with pendingAttaches (host does not attach data legs).
    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const pendingCloses = [];
    for (let i = 0; i < RELAY_LIMITS.maxConnsPerHost; i += 1) {
      const ws = track(
        new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
      );
      await new Promise<void>((resolve) => {
        ws.once("open", () => {
          resolve();
        });
      });
      ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: activeToken,
          e2eeHello,
        }),
      );
      expect(await nextControlType()).toBe("conn-open");
      pendingCloses.push(waitClose(ws));
    }

    // The (maxConnsPerHost + 1)-th connection must be rejected with 4429 host_conn_limit.
    const overflowWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      overflowWs.once("open", () => {
        resolve();
      });
    });
    overflowWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: activeToken,
        e2eeHello,
      }),
    );
    const overflowClose = await waitClose(overflowWs);
    expect(overflowClose.code).toBe(RelayCloseCode.OverloadedOrWedged);
    expect(overflowClose.reason).toBe("host_conn_limit");

    relay.drain();
    expect(await Promise.all(pendingCloses)).toEqual(
      Array.from({ length: RELAY_LIMITS.maxConnsPerHost }, () => ({
        code: RelayCloseCode.Draining,
        reason: "draining",
      })),
    );
  });

  test("an invite in cooldown keeps its remaining use and expires even when exhausted", () => {
    let now = 1000;
    const store = new RelayStore(":memory:", () => now);
    const relayHostId = "host_alpha_12345";
    const verify = () => store.verifyCredential(relayHostId, "invite-hash", 50);
    try {
      store.upsertHost({
        relayHostId,
        hostX25519PubB64: "x",
        hostEd25519PubB64: "ed",
        relayEpoch: 1,
      });
      store.createInvite({
        relayHostId,
        inviteTokenHash: "invite-hash",
        expiresAt: 1075,
        maxUses: 2,
      });
      expect(verify()).toEqual({ ok: true, kind: "invite" });
      expect(verify()).toEqual({ ok: false, reason: "invite_cooldown" });
      now = 1050;
      expect(verify()).toEqual({ ok: true, kind: "invite" });
      expect(verify()).toEqual({ ok: false, reason: "invite_exhausted" });
      now = 1075;
      expect(verify()).toEqual({ ok: false, reason: "invite_expired" });
      expect(verify()).toEqual({ ok: false, reason: "unknown_credential" });
    } finally {
      store.close();
    }
  });

  test("preserves 24h grace credential across same-hash replay, writes revoke tombstones, and sweeps expired rows", async () => {
    let now = 1_000_000;
    const store = new RelayStore(":memory:", () => now);
    try {
      store.upsertHost({
        relayHostId: "host_alpha_12345",
        hostX25519PubB64: "x-pub-1",
        hostEd25519PubB64: "ed-pub-1",
        relayEpoch: 1,
      });

      // 1. Install token A, rotate to token B (A moves into 24h grace), then replay token B with a new reqId.
      const hashA = await sha256B64Url("resume-token-A");
      const hashB = await sha256B64Url("resume-token-B");
      expect(
        store.installCredential({
          relayHostId: "host_alpha_12345",
          deviceId: "dev-grace-1",
          reqId: "req-a",
          resumeTokenHash: hashA,
          expiresAt: now + RELAY_LIMITS.resumeTtlMs,
        }).committed,
      ).toBe(true);

      now += 5000;
      const expectedGraceExpiry = now + RELAY_LIMITS.graceTtlMs;
      expect(
        store.installCredential({
          relayHostId: "host_alpha_12345",
          deviceId: "dev-grace-1",
          reqId: "req-b1",
          resumeTokenHash: hashB,
          expiresAt: now + RELAY_LIMITS.resumeTtlMs,
        }).committed,
      ).toBe(true);

      // Replay same resumeTokenHash (hashB) under a different reqId (req-b2): grace_hash/grace_expires_at MUST survive!
      now += 1000;
      expect(
        store.installCredential({
          relayHostId: "host_alpha_12345",
          deviceId: "dev-grace-1",
          reqId: "req-b2",
          resumeTokenHash: hashB,
          expiresAt: now + RELAY_LIMITS.resumeTtlMs,
        }).committed,
      ).toBe(true);

      const verifyGrace = store.verifyCredential("host_alpha_12345", hashA);
      expect(verifyGrace).toEqual({
        ok: true,
        kind: "resume",
        deviceId: "dev-grace-1",
        acceptedAs: "grace",
        expiresAt: expectedGraceExpiry,
      });
      const verifyCurrent = store.verifyCredential("host_alpha_12345", hashB);
      expect(verifyCurrent.ok).toBe(true);

      // 2. Revoking a device before any device_credentials row exists writes a tombstone and blocks subsequent install.
      expect(store.revokeDevice("unknown_host_id", "dev-pre-revoked")).toBe(
        false,
      );
      expect(store.revokeDevice("host_alpha_12345", "dev-pre-revoked")).toBe(
        true,
      );
      // Second revoke on an already-revoked device returns false.
      expect(store.revokeDevice("host_alpha_12345", "dev-pre-revoked")).toBe(
        false,
      );
      const blockedInstall = store.installCredential({
        relayHostId: "host_alpha_12345",
        deviceId: "dev-pre-revoked",
        reqId: "req-late-pair",
        resumeTokenHash: await sha256B64Url("late-pair-token"),
        expiresAt: now + RELAY_LIMITS.resumeTtlMs,
      });
      expect(blockedInstall).toEqual({
        committed: false,
        expiresAt: 0,
        error: "device_revoked",
      });

      // 3. sweepExpired removes expired invites & fully expired credentials while retaining active grace and recent tombstones.
      const invExpired = await sha256B64Url("inv-expired");
      const invActive = await sha256B64Url("inv-active");
      store.createInvite({
        relayHostId: "host_alpha_12345",
        inviteTokenHash: invExpired,
        expiresAt: now + 10_000,
        maxUses: 2,
      });
      store.createInvite({
        relayHostId: "host_alpha_12345",
        inviteTokenHash: invActive,
        expiresAt: now + 100_000,
        maxUses: 2,
      });
      const hashExpiring = await sha256B64Url("expiring-token");
      store.installCredential({
        relayHostId: "host_alpha_12345",
        deviceId: "dev-short-ttl",
        reqId: "req-short",
        resumeTokenHash: hashExpiring,
        expiresAt: now + 20_000,
      });

      now += 25_000;
      const swept1 = store.sweepExpired(now);
      expect(swept1).toEqual({ invites: 1, credentials: 1 });
      // Active invite, active grace device, and recent tombstone must still be intact.
      expect(store.verifyCredential("host_alpha_12345", invActive, 0).ok).toBe(
        true,
      );
      expect(store.verifyCredential("host_alpha_12345", hashA).ok).toBe(true);
      expect(
        store.installCredential({
          relayHostId: "host_alpha_12345",
          deviceId: "dev-pre-revoked",
          reqId: "req-still-blocked",
          resumeTokenHash: await sha256B64Url("still-blocked"),
          expiresAt: now + RELAY_LIMITS.resumeTtlMs,
        }).committed,
      ).toBe(false);

      // Once resumeTtlMs passes beyond all expiries & tombstone age, remaining expired rows sweep cleanly.
      now += RELAY_LIMITS.resumeTtlMs + RELAY_LIMITS.graceTtlMs + 1000;
      const swept2 = store.sweepExpired(now);
      expect(swept2).toEqual({ invites: 1, credentials: 2 });
    } finally {
      store.close();
    }
  });

  test("V-01: detached host TTL timer does not wipe live splices after concurrent control resume", async () => {
    const relay = await startRelayServer({
      port: 0,
      dbPath: ":memory:",
      detachedHostTtlMs: 80,
    });
    servers.push(relay);

    const host = await connectHostControl(relay);
    const resumeToken = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "v01-inst",
        deviceId: "v01-dev",
        resumeTokenHash: await sha256B64Url(resumeToken),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    await nextMessage(host.ws);

    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const clientWs = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      clientWs.once("open", () => {
        resolve();
      });
    });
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
    await new Promise<void>((resolve) => {
      hostDataWs.once("open", () => {
        resolve();
      });
    });
    await nextMessage(clientWs);
    expect(relay.activeSplices()).toBe(1);

    // Start second control socket up to host-challenge, then send host-proof and drop first socket simultaneously.
    const ws2 = track(new WebSocket(`${relay.wsUrl}/v1/host/control`));
    await new Promise<void>((resolve) => {
      ws2.once("open", () => {
        resolve();
      });
    });
    ws2.send(
      JSON.stringify({
        type: "host-hello",
        v: RELAY_PROTOCOL_VERSION,
        relayHostId: host.relayHostId,
        relayEpoch: 1,
        hostX25519PubB64: host.xSer.publicKeyB64,
        hostEd25519PubB64: host.edSer.publicKeyB64,
        controlResumeSecret: host.ack.controlResumeSecret,
      }),
    );
    const ch2 = JSON.parse(
      (await nextMessage(ws2)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "host-challenge" }>;
    const sig2 = await signEd25519(
      host.ed25519.privateKey,
      buildHostProofTranscript({
        relayHostId: host.relayHostId,
        relayEpoch: ch2.relayEpoch,
        challengeId: ch2.challengeId,
        nonceB64: ch2.nonceB64,
        hostX25519PubB64: host.xSer.publicKeyB64,
        hostEd25519PubB64: host.edSer.publicKeyB64,
      }),
    );
    ws2.send(
      JSON.stringify({
        type: "host-proof",
        challengeId: ch2.challengeId,
        signatureB64: sig2,
      }),
    );
    host.ws.close();

    const ack2 = JSON.parse(
      (await nextMessage(ws2)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "hello-ack" }>;
    expect(ack2.generation).toBe(host.ack.generation);
    expect(ack2.activeConnIds).toContain(connOpen.connId);

    // Wait well past detachedHostTtlMs (80ms) — healthy resumed host splice must stay alive!
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(relay.activeSplices()).toBe(1);
    clientWs.send(Buffer.from("after-ttl"), { binary: true });
    expect((await nextMessage(hostDataWs)).data.toString("utf8")).toBe(
      "after-ttl",
    );
  });

  test("V-02 + V-29: duplicate data attaches splice once and stale-generation attaches are rejected", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);

    const host = await connectHostControl(relay);
    const resumeToken = randomTokenB64Url(32);
    host.ws.send(
      JSON.stringify({
        type: "credential-install",
        reqId: "v02-inst",
        deviceId: "v02-dev",
        resumeTokenHash: await sha256B64Url(resumeToken),
        expiresAt: Date.now() + RELAY_LIMITS.resumeTtlMs,
      }),
    );
    await nextMessage(host.ws);

    const clientEph = await generateX25519KeyPair();
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };

    // V-02: two concurrent host data legs racing on the exact same connId.
    const client1 = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    const client1Frames: string[] = [];
    client1.on("message", (raw, isBinary) => {
      if (!isBinary) {
        client1Frames.push(messageBuffer(raw).toString("utf8"));
      }
    });
    await new Promise<void>((resolve) => {
      client1.once("open", () => {
        resolve();
      });
    });
    client1.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello,
      }),
    );
    const open1 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "conn-open" }>;

    const hostEph = await generateX25519KeyPair();
    const e2eeReady: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: (await exportKeyPair(hostEph)).publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };
    const headers = {
      "x-yuki-conn-ticket": open1.connTicket,
      "x-yuki-generation": String(host.ack.generation),
      "x-yuki-e2ee-ready": Buffer.from(
        JSON.stringify(e2eeReady),
        "utf8",
      ).toString("base64url"),
    };
    const dataA = track(
      new WebSocket(`${relay.wsUrl}/v1/host/data/${open1.connId}`, { headers }),
    );
    const dataB = track(
      new WebSocket(`${relay.wsUrl}/v1/host/data/${open1.connId}`, { headers }),
    );
    const closedA = waitClose(dataA);
    const closedB = waitClose(dataB);
    const loser = await Promise.race([
      closedA.then((c) => ({ which: "A", ...c })),
      closedB.then((c) => ({ which: "B", ...c })),
    ]);
    expect(loser.code).toBe(RelayCloseCode.HostOffline);
    expect(loser.reason).toBe("unknown_conn");
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(client1Frames).toHaveLength(1);
    expect(relay.activeSplices()).toBe(1);
    client1.close();

    // V-29: stale-generation attach after host reconnects without controlResumeSecret.
    const client2 = track(
      new WebSocket(`${relay.wsUrl}/v1/connect/${host.relayHostId}`),
    );
    await new Promise<void>((resolve) => {
      client2.once("open", () => {
        resolve();
      });
    });
    client2.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello,
      }),
    );
    const open2 = JSON.parse(
      (await nextMessage(host.ws)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "conn-open" }>;

    const hostGen2 = await connectHostControl(relay, {
      x25519: host.x25519,
      ed25519: host.ed25519,
    });
    expect(hostGen2.ack.generation).toBeGreaterThan(host.ack.generation);

    const client2Closed = waitClose(client2);
    const staleData = track(
      new WebSocket(`${relay.wsUrl}/v1/host/data/${open2.connId}`, {
        headers: {
          "x-yuki-conn-ticket": open2.connTicket,
          "x-yuki-generation": String(host.ack.generation),
          "x-yuki-e2ee-ready": Buffer.from(
            JSON.stringify(e2eeReady),
            "utf8",
          ).toString("base64url"),
        },
      }),
    );
    const staleDataClosed = await waitClose(staleData);
    expect(staleDataClosed.code).toBe(RelayCloseCode.PeerGone);
    expect((await client2Closed).code).toBe(RelayCloseCode.PeerGone);
    expect(relay.activeSplices()).toBe(0);
  });

  test("V-27 + V-28: dead control socket is never installed into hosts and superseded control cannot mutate", async () => {
    const relay = await startRelayServer({ port: 0, dbPath: ":memory:" });
    servers.push(relay);

    // V-27: disconnect immediately after sending host-proof.
    const x25519 = await generateX25519KeyPair();
    const ed25519 = await generateEd25519KeyPair();
    const xSer = await exportKeyPair(x25519);
    const edSer = await exportKeyPair(ed25519);
    const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);

    const deadWs = track(new WebSocket(`${relay.wsUrl}/v1/host/control`));
    await new Promise<void>((resolve) => {
      deadWs.once("open", () => {
        resolve();
      });
    });
    deadWs.send(
      JSON.stringify({
        type: "host-hello",
        v: RELAY_PROTOCOL_VERSION,
        relayHostId,
        relayEpoch: 1,
        hostX25519PubB64: xSer.publicKeyB64,
        hostEd25519PubB64: edSer.publicKeyB64,
      }),
    );
    const ch = JSON.parse(
      (await nextMessage(deadWs)).data.toString("utf8"),
    ) as Extract<RelayToHostControl, { type: "host-challenge" }>;
    const sig = await signEd25519(
      ed25519.privateKey,
      buildHostProofTranscript({
        relayHostId,
        relayEpoch: ch.relayEpoch,
        challengeId: ch.challengeId,
        nonceB64: ch.nonceB64,
        hostX25519PubB64: xSer.publicKeyB64,
        hostEd25519PubB64: edSer.publicKeyB64,
      }),
    );
    deadWs.send(
      JSON.stringify({
        type: "host-proof",
        challengeId: ch.challengeId,
        signatureB64: sig,
      }),
    );
    deadWs.close();
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    expect(relay.hosts()).toBe(0);

    // V-28: concurrent proofs — superseded control connection cannot apply invite-create.
    const s1 = await connectHostControl(relay, { x25519, ed25519 });
    const s1Closed = waitClose(s1.ws);
    const s2 = await connectHostControl(relay, { x25519, ed25519 });
    const orphanInvite = randomTokenB64Url(32);
    if (s1.ws.readyState === WebSocket.OPEN) {
      s1.ws.send(
        JSON.stringify({
          type: "invite-create",
          reqId: "orphan-inv",
          inviteTokenHash: await sha256B64Url(orphanInvite),
          expiresAt: Date.now() + 60_000,
          maxUses: 1,
        }),
      );
    }
    expect((await s1Closed).code).toBe(RelayCloseCode.PeerGone);
    expect(
      relay.store.verifyCredential(
        relayHostId,
        await sha256B64Url(orphanInvite),
        0,
      ).ok,
    ).toBe(false);
    expect(s2.ws.readyState).toBe(WebSocket.OPEN);
  });
});
