import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  parsePairingOffer,
  randomTokenB64Url,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeAuthenticated,
  type E2eeHello,
  type PairingOfferV2,
  type RelayClientHelloFrame,
} from "@yuki/relay-contract";
import { startRelayServer, type RelayServer } from "@yuki/relay/src/server";
import { startHost, type Host } from "../src/host";
import {
  KEYPAIR_FILENAME,
  loadOrCreateHostRelayIdentity,
} from "../src/relay/keypair";

const cleanupDirs: string[] = [];
const activeHosts: Host[] = [];
const activeRelays: RelayServer[] = [];
const activeSockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) ws.terminate();
  for (const host of activeHosts.splice(0)) await host.stop();
  for (const relay of activeRelays.splice(0)) await relay.stop();
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function waitUntil(
  check: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for condition");
}

interface RelayedWireClient {
  readonly ws: WebSocket;
  readonly hello: Record<string, unknown>;
  readonly auth: E2eeAuthenticated;
  call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  waitClose(): Promise<{ code: number; reason: string }>;
  close(): void;
}

async function dialRelayedHost(options: {
  offer: PairingOfferV2;
  deviceId: string;
  deviceKeyPair: Awaited<ReturnType<typeof generateEd25519KeyPair>>;
  credential: string;
  mode: "pair" | "device";
  resumeToken?: string;
}): Promise<RelayedWireClient> {
  const clientEph = await generateX25519KeyPair();
  const e2eeHello: E2eeHello = {
    v: E2EE_VERSION,
    clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
    clientNonceB64: randomTokenB64Url(32),
  };
  const ws = new WebSocket(
    `${options.offer.relay.url}/v1/connect/${options.offer.relayHostId}`,
  );
  activeSockets.push(ws);

  const incoming: { data: Buffer; isBinary: boolean }[] = [];
  let waiter:
    | ((frame: { data: Buffer; isBinary: boolean }) => void)
    | undefined;
  let closedInfo: { code: number; reason: string } | undefined;
  let closeWaiter:
    | ((info: { code: number; reason: string }) => void)
    | undefined;

  ws.on("message", (raw, isBinary) => {
    const data = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    if (waiter !== undefined) {
      const resolve = waiter;
      waiter = undefined;
      resolve({ data, isBinary });
    } else {
      incoming.push({ data, isBinary });
    }
  });
  ws.on("close", (code, reason) => {
    closedInfo = { code, reason: reason.toString("utf8") };
    closeWaiter?.(closedInfo);
  });

  const nextFrame = (): Promise<{ data: Buffer; isBinary: boolean }> => {
    const queued = incoming.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (closedInfo !== undefined) {
      return Promise.reject(
        new Error(`closed ${closedInfo.code}: ${closedInfo.reason}`),
      );
    }
    return new Promise((resolve, reject) => {
      const onClose = (code: number, reason: Buffer): void => {
        waiter = undefined;
        reject(new Error(`closed ${code}: ${reason.toString("utf8")}`));
      };
      waiter = (frame) => {
        ws.off("close", onClose);
        resolve(frame);
      };
      ws.once("close", onClose);
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(
    JSON.stringify({
      type: "relay-auth",
      v: RELAY_PROTOCOL_VERSION,
      credential: options.credential,
      deviceId: options.deviceId,
      e2eeHello,
    }),
  );

  const helloRaw = await nextFrame();
  const relayHello = JSON.parse(
    helloRaw.data.toString("utf8"),
  ) as RelayClientHelloFrame;
  expect(relayHello.ok).toBe(true);

  const cipher = await E2eeSession.forClient({
    relayHostId: options.offer.relayHostId,
    hostX25519PubB64: options.offer.hostX25519PubB64,
    clientEphemeralPrivateKey: clientEph.privateKey,
    hello: e2eeHello,
    ready: relayHello.e2eeReady,
  });

  const devSer = await exportKeyPair(options.deviceKeyPair);
  let authMsg: E2eeAuth;
  if (options.mode === "pair") {
    const msg = buildDeviceAuthMessage(
      cipher.transcriptHashB64,
      options.deviceId,
      "pair",
      options.offer.pairNonce,
    );
    authMsg = {
      type: "e2ee-auth",
      v: E2EE_VERSION,
      mode: "pair",
      transcriptHashB64: cipher.transcriptHashB64,
      pairNonce: options.offer.pairNonce,
      deviceId: options.deviceId,
      deviceName: "Test Phone",
      devicePubKeyB64: devSer.publicKeyB64,
      signatureB64: await signEd25519(options.deviceKeyPair.privateKey, msg),
      resumeTokenHash: await sha256B64Url(options.resumeToken!),
      installReqId: randomTokenB64Url(12),
    };
  } else {
    const msg = buildDeviceAuthMessage(
      cipher.transcriptHashB64,
      options.deviceId,
      "device",
    );
    authMsg = {
      type: "e2ee-auth",
      v: E2EE_VERSION,
      mode: "device",
      transcriptHashB64: cipher.transcriptHashB64,
      deviceId: options.deviceId,
      signatureB64: await signEd25519(options.deviceKeyPair.privateKey, msg),
    };
  }
  ws.send(
    await cipher.encrypt(E2eePayloadType.AuthJson, JSON.stringify(authMsg)),
    { binary: true },
  );

  const authedRaw = await nextFrame();
  const authedDec = await cipher.decrypt(authedRaw.data);
  const auth = JSON.parse(cipher.decodeText(authedDec)) as E2eeAuthenticated;
  expect(auth.type).toBe("e2ee-authenticated");
  expect(auth.transcriptHashB64).toBe(cipher.transcriptHashB64);
  const hostEdPub = await importEd25519PublicKey(
    options.offer.hostEd25519PubB64,
  );
  expect(
    await verifyEd25519(
      hostEdPub,
      auth.hostSignatureB64,
      `yuki-host-auth-v1\n${cipher.transcriptHashB64}\n${options.deviceId}`,
    ),
  ).toBe(true);

  const wireHelloRaw = await nextFrame();
  const wireHelloDec = await cipher.decrypt(wireHelloRaw.data);
  const wireHello = JSON.parse(cipher.decodeText(wireHelloDec)) as Record<
    string,
    unknown
  >;
  expect(wireHello.type).toBe("hello");

  let reqSeq = 0;
  return {
    ws,
    hello: wireHello,
    auth,
    async call(target, action, args) {
      const requestId = `r${++reqSeq}`;
      const sealed = await cipher.encrypt(
        E2eePayloadType.WireText,
        JSON.stringify({ op: "call", target, action, args, requestId }),
      );
      ws.send(sealed, { binary: true });
      for (;;) {
        const frame = await nextFrame();
        const dec = await cipher.decrypt(frame.data);
        const parsed = JSON.parse(cipher.decodeText(dec)) as Record<
          string,
          unknown
        >;
        if (parsed.type === "reply" && parsed.requestId === requestId) {
          return parsed;
        }
      }
    },
    waitClose() {
      if (closedInfo !== undefined) return Promise.resolve(closedInfo);
      return new Promise((resolve) => {
        closeWaiter = resolve;
      });
    },
    close() {
      ws.close();
    },
  };
}

describe("Yuki Relay end-to-end (Host <-> Relay <-> E2EE Client)", () => {
  test("refuses to regenerate a corrupt relay-keypair.json file", async () => {
    const dir = tempDir("yuki-keypair-");
    const file = join(dir, KEYPAIR_FILENAME);
    writeFileSync(file, "{corrupt-json", { mode: 0o600 });
    await expect(loadOrCreateHostRelayIdentity(dir)).rejects.toThrow(
      /refusing to regenerate/i,
    );
    expect(readFileSync(file, "utf8")).toBe("{corrupt-json");
  });

  test("pairs over LAN relay, reconnects with resume token, downloads chunked attachment, deduplicates mutations, and revokes immediately", async () => {
    const relayDir = tempDir("yuki-relay-");
    const hostDir = tempDir("yuki-host-");
    const projectDir = tempDir("yuki-proj-");

    const relay = await startRelayServer({
      port: 0,
      dbPath: join(relayDir, "relay.sqlite"),
      inviteCooldownMs: 0,
    });
    activeRelays.push(relay);

    const host = await startHost({
      dataDir: hostDir,
      port: 0,
      timer: false,
      taskRuns: false,
      relay: { url: relay.wsUrl },
      isRepository: async () => false,
    });
    activeHosts.push(host);

    await waitUntil(() => host.relay?.status().status === "connected");
    expect(relay.hosts()).toBe(1);

    const pairing = await host.relay!.createPairingCode({ mode: "relay-only" });
    const parsedOffer = parsePairingOffer(pairing.uri);
    expect(parsedOffer).toBeDefined();
    expect(parsedOffer?.mode).toBe("relay-only");

    // 1. Pair new phone device over E2EE Relay
    const deviceId = randomTokenB64Url(12);
    const deviceKeyPair = await generateEd25519KeyPair();
    const resumeToken = randomTokenB64Url(32);

    const pairedClient = await dialRelayedHost({
      offer: parsedOffer!,
      deviceId,
      deviceKeyPair,
      credential: parsedOffer!.relay.inviteToken,
      mode: "pair",
      resumeToken,
    });
    expect(pairedClient.auth.resumeCommitted).toBe(true);
    const ops = (pairedClient.hello.ops as { name: string }[]).map(
      (o) => o.name,
    );
    expect(ops).toContain("relay.createPairingCode");
    expect(ops).toContain("attachments.readChunk");
    expect(ops).toContain("upgrade.status");

    // Simulate network switch: drop first connection and reconnect with committed resumeToken
    pairedClient.close();
    await waitUntil(() => relay.activeSplices() === 0);

    const client = await dialRelayedHost({
      offer: parsedOffer!,
      deviceId,
      deviceKeyPair,
      credential: resumeToken,
      mode: "device",
    });
    expect(relay.activeSplices()).toBe(1);

    // 2. Verify upgrade.status over Wire (no HTTP side-channel)
    const upgradeReply = await client.call("upgrade", "status", {});
    expect(upgradeReply.ok).toBe(true);

    // 3. Create project + conversation + upload attachment + read back in chunks over E2EE Relay
    const projReply = await client.call("projects", "create", {
      path: projectDir,
      name: "demo",
    });
    expect(projReply.ok).toBe(true);
    const projectId = (projReply.result as { project: { id: string } }).project
      .id;

    const agentReply = await client.call("agents", "create", {
      name: "Worker",
      runtime: "claude",
    });
    expect(agentReply.ok).toBe(true);
    const agentId = (agentReply.result as { agent: { id: string } }).agent.id;

    const chatReply = await client.call("conversations", "create", {
      projectId,
      agentIds: [agentId],
      name: "Relay Chat",
    });
    expect(chatReply.ok).toBe(true);
    const conversationId = (
      chatReply.result as { conversation: { id: string } }
    ).conversation.id;

    // Upload a binary payload via conversations.attach and fetch it via attachments.readChunk
    const rawPayload = Buffer.from(
      "hello-over-e2ee-relay-attachment!".repeat(20),
    );
    const uploadId = "att-relay-1";
    const attachReply = await client.call("conversations", "attach", {
      conversationId,
      uploadId,
      name: "note.txt",
      contentType: "text/plain",
      index: 0,
      last: true,
      data: rawPayload.toString("base64"),
    });
    expect(attachReply.ok).toBe(true);

    const chunk1 = await client.call("attachments", "readChunk", {
      attachmentId: uploadId,
      offset: 0,
      length: 128,
    });
    expect(chunk1.ok).toBe(true);
    const c1 = chunk1.result as {
      data: string;
      done: boolean;
      size: number;
    };
    expect(c1.size).toBe(rawPayload.byteLength);
    expect(c1.done).toBe(false);

    const chunks = [Buffer.from(c1.data, "base64")];
    let offset = chunks[0]!.byteLength;
    while (offset < c1.size) {
      const next = await client.call("attachments", "readChunk", {
        attachmentId: uploadId,
        offset,
        length: 128,
      });
      expect(next.ok).toBe(true);
      const part = next.result as { data: string; done: boolean };
      const buf = Buffer.from(part.data, "base64");
      chunks.push(buf);
      offset += buf.byteLength;
      if (part.done) break;
    }
    expect(Buffer.concat(chunks).equals(rawPayload)).toBe(true);

    // 4. Verify tasks.create clientMutationId deduplication (no duplicate tasks on retry)
    const mutationId = "mut-task-1";
    const taskArgs = {
      projectId,
      clientMutationId: mutationId,
      tasks: [{ title: "Build relay", assignee: agentId }],
    };
    const create1 = await client.call("tasks", "create", taskArgs);
    expect(create1.ok).toBe(true);
    const create2 = await client.call("tasks", "create", taskArgs);
    expect(create2.ok).toBe(true);
    expect((create2.result as { tasks: { id: string }[] }).tasks[0]?.id).toBe(
      (create1.result as { tasks: { id: string }[] }).tasks[0]?.id,
    );

    // Same clientMutationId with a different payload is rejected
    const conflict = await client.call("tasks", "create", {
      projectId,
      clientMutationId: mutationId,
      tasks: [{ title: "Different title", assignee: agentId }],
    });
    expect(conflict.ok).toBe(false);

    // 5. Revoke device: disconnects live data leg immediately and blocks reconnect with 4401
    const closedPromise = client.waitClose();
    const revokeRes = await host.relay!.revokeDevice(deviceId);
    expect(revokeRes.revoked).toBe(true);
    const closed = await closedPromise;
    expect(closed.code).toBe(RelayCloseCode.BadCredential);

    // Reconnect attempt with revoked token fails
    const deniedWs = new WebSocket(
      `${parsedOffer!.relay.url}/v1/connect/${parsedOffer!.relayHostId}`,
    );
    activeSockets.push(deniedWs);
    await new Promise<void>((r) => deniedWs.once("open", () => r()));
    deniedWs.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: resumeToken,
        e2eeHello: {
          v: E2EE_VERSION,
          clientEphemeralPubB64: (
            await exportKeyPair(await generateX25519KeyPair())
          ).publicKeyB64,
          clientNonceB64: randomTokenB64Url(32),
        },
      }),
    );
    const deniedClose = await new Promise<number>((resolve) =>
      deniedWs.once("close", (code) => resolve(code)),
    );
    expect(deniedClose).toBe(RelayCloseCode.BadCredential);
  });
});
