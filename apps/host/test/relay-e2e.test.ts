import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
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
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { startHost, type Host } from "../src/host";
import { lanDirectOrigins } from "../src/relay/bridge";
import { MutationDedup, PairedDevices } from "../src/relay/devices";
import {
  KEYPAIR_FILENAME,
  loadOrCreateHostRelayIdentity,
} from "../src/relay/keypair";
import { Store } from "../src/store";
import { Refusal } from "../src/wire";

const cleanupDirs: string[] = [];
const activeHosts: Host[] = [];
const activeRelays: RelayServer[] = [];
const activeSockets: WebSocket[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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
    // Default loopback bind must never leak unreachable LAN/Docker IPs into pairing offers.
    expect(parsedOffer?.directOrigins).toEqual([]);
    expect(lanDirectOrigins(8788, "127.0.0.1", true)).toEqual([]);
    expect(lanDirectOrigins(8788, "0.0.0.0", false)).toEqual([]);
    expect(lanDirectOrigins(8788, "192.168.1.20", true)).toEqual([
      "http://192.168.1.20:8788",
    ]);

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

    // Changing directoryIds or projectIds with the same clientMutationId is also rejected
    const dirConflict = await client.call("tasks", "create", {
      ...taskArgs,
      directoryIds: ["dir-different"],
    });
    expect(dirConflict.ok).toBe(false);
    const projIdsConflict = await client.call("tasks", "create", {
      ...taskArgs,
      projectIds: [projectId],
    });
    expect(projIdsConflict.ok).toBe(false);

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

  test("PairedDevices.register refuses overwriting existing or revoked devices and MutationDedup.runAsync deduplicates concurrent calls", async () => {
    const db = openDatabase(":memory:");
    try {
      applyMigrations(
        db,
        loadMigrations(
          fileURLToPath(new URL("../src/migrations/", import.meta.url)),
        ),
      );
      const store = new Store(db);
      const devices = new PairedDevices(store);

      const first = devices.register({
        id: "dev_alpha_1234",
        name: "Phone A",
        pubKeyB64: "pub-key-1",
      });
      expect(first.pubKeyB64).toBe("pub-key-1");

      // Overwriting an active device is refused and preserves original key.
      expect(() =>
        devices.register({
          id: "dev_alpha_1234",
          name: "Attacker",
          pubKeyB64: "pub-key-attacker",
        }),
      ).toThrow(Refusal);
      expect(devices.get("dev_alpha_1234")?.pubKeyB64).toBe("pub-key-1");

      // Revoking and attempting re-registration is refused and keeps revokedAt intact.
      expect(devices.revoke("dev_alpha_1234")).toBe(true);
      expect(() =>
        devices.register({
          id: "dev_alpha_1234",
          name: "Resurrected",
          pubKeyB64: "pub-key-2",
        }),
      ).toThrow(Refusal);
      const after = devices.get("dev_alpha_1234");
      expect(after?.revokedAt).not.toBeNull();
      expect(after?.pubKeyB64).toBe("pub-key-1");

      // MutationDedup.runAsync deduplicates concurrent in-flight calls and catches conflicting payloads.
      const dedup = new MutationDedup(store);
      let executions = 0;
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const slowWork = async () => {
        executions += 1;
        await gate;
        return { createdId: `task-${executions}` };
      };

      const p1 = dedup.runAsync(
        "mut-concurrent-1",
        "tasks.create",
        { title: "One" },
        slowWork,
      );
      const p2 = dedup.runAsync(
        "mut-concurrent-1",
        "tasks.create",
        { title: "One" },
        slowWork,
      );
      const conflictP = dedup.runAsync(
        "mut-concurrent-1",
        "tasks.create",
        { title: "Different" },
        slowWork,
      );

      await expect(conflictP).rejects.toThrow(Refusal);
      releaseFirst();
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(executions).toBe(1);
      expect(res1).toEqual({ createdId: "task-1" });
      expect(res2).toEqual({ createdId: "task-1" });

      // Failed in-flight work clears inFlight so a retry executes cleanly.
      let attempt = 0;
      await expect(
        dedup.runAsync(
          "mut-fail-1",
          "tasks.create",
          { title: "Retry" },
          async () => {
            attempt += 1;
            throw new Error("transient failure");
          },
        ),
      ).rejects.toThrow("transient failure");
      const retryRes = await dedup.runAsync(
        "mut-fail-1",
        "tasks.create",
        { title: "Retry" },
        async () => {
          attempt += 1;
          return { ok: true };
        },
      );
      expect(attempt).toBe(2);
      expect(retryRes).toEqual({ ok: true });
    } finally {
      db.close();
    }
  });

  test("rejects pairNonce reuse, malformed deviceId, and closes legs / preserves joinSecret across configure()", async () => {
    const relay1Dir = tempDir("yuki-relay-1-");
    const relay2Dir = tempDir("yuki-relay-2-");
    const hostDir = tempDir("yuki-host-cfg-");

    const relay1 = await startRelayServer({
      port: 0,
      dbPath: join(relay1Dir, "relay.sqlite"),
      joinSecret: "keep-my-secret",
      inviteCooldownMs: 0,
    });
    const relay2 = await startRelayServer({
      port: 0,
      dbPath: join(relay2Dir, "relay.sqlite"),
      joinSecret: "keep-my-secret",
      inviteCooldownMs: 0,
    });
    activeRelays.push(relay1, relay2);

    const host = await startHost({
      dataDir: hostDir,
      port: 0,
      timer: false,
      taskRuns: false,
      relay: { url: relay1.wsUrl, joinSecret: "keep-my-secret" },
      isRepository: async () => false,
    });
    activeHosts.push(host);
    await waitUntil(() => host.relay?.status().status === "connected");

    const pairing = await host.relay!.createPairingCode({ mode: "relay-only" });
    const offer = parsePairingOffer(pairing.uri)!;

    // 1. Invalid deviceId (contains newline) is rejected before pairing consumes pairNonce.
    const badKey = await generateEd25519KeyPair();
    await expect(
      dialRelayedHost({
        offer,
        deviceId: "bad-dev\ninjected",
        deviceKeyPair: badKey,
        credential: offer.relay.inviteToken,
        mode: "pair",
        resumeToken: randomTokenB64Url(32),
      }),
    ).rejects.toThrow(/closed (4401|4408)/);
    expect(host.relay!.deviceViews()).toHaveLength(0);

    // 2. Valid pairing succeeds and consumes pairNonce.
    const dev1Id = randomTokenB64Url(12);
    const dev1Key = await generateEd25519KeyPair();
    const client1 = await dialRelayedHost({
      offer,
      deviceId: dev1Id,
      deviceKeyPair: dev1Key,
      credential: offer.relay.inviteToken,
      mode: "pair",
      resumeToken: randomTokenB64Url(32),
    });
    expect(host.relay!.status().activeClients).toBe(1);
    expect(host.relay!.deviceViews().map((d) => d.id)).toEqual([dev1Id]);

    // 3. Reusing the same pairNonce for a second device is rejected and does not register it.
    const dev2Key = await generateEd25519KeyPair();
    await expect(
      dialRelayedHost({
        offer,
        deviceId: randomTokenB64Url(12),
        deviceKeyPair: dev2Key,
        credential: offer.relay.inviteToken,
        mode: "pair",
        resumeToken: randomTokenB64Url(32),
      }),
    ).rejects.toThrow(/closed (4401|4408)/);
    expect(host.relay!.deviceViews().map((d) => d.id)).toEqual([dev1Id]);

    // 4. configure(relay2.wsUrl) with joinSecret omitted preserves existing joinSecret and closes active legs.
    const legClosed = client1.waitClose();
    host.relay!.configure(relay2.wsUrl);
    await legClosed;
    expect(host.relay!.status().activeClients).toBe(0);
    await waitUntil(() => host.relay?.status().status === "connected");
    expect(relay2.hosts()).toBe(1);

    // 4b. configure(null) also closes active data legs on the new relay.
    const pairing2 = await host.relay!.createPairingCode({
      mode: "relay-only",
    });
    const offer2 = parsePairingOffer(pairing2.uri)!;
    const client2 = await dialRelayedHost({
      offer: offer2,
      deviceId: randomTokenB64Url(12),
      deviceKeyPair: await generateEd25519KeyPair(),
      credential: offer2.relay.inviteToken,
      mode: "pair",
      resumeToken: randomTokenB64Url(32),
    });
    expect(host.relay!.status().activeClients).toBe(1);
    const leg2Closed = client2.waitClose();
    host.relay!.configure(null);
    await leg2Closed;
    expect(host.relay!.status().activeClients).toBe(0);
    expect(host.relay!.status().status).toBe("disabled");

    // 5. Reconnect with secret, then explicit empty string clears joinSecret so relay2 rejects reconnect.
    host.relay!.configure(relay2.wsUrl, "keep-my-secret");
    await waitUntil(() => host.relay?.status().status === "connected");
    host.relay!.configure(relay2.wsUrl, "");
    await waitUntil(
      () =>
        host.relay?.status().status === "reconnecting" &&
        (host.relay?.status().error?.includes("4401") ?? false),
    );
  });

  test("ignores unsigned relay-moved, rejects pending control requests on disconnect, and keeps exponential backoff without resetting", async () => {
    const warnings: string[] = [];
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let controlConnections = 0;
    let mode: "move-and-stall" | "reject-immediately" = "move-and-stall";
    const connectTimestamps: number[] = [];

    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        controlConnections += 1;
        connectTimestamps.push(Date.now());
        if (mode === "reject-immediately") {
          ws.close(RelayCloseCode.PeerGone, "down");
          return;
        }
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as {
            type: string;
            challengeId?: string;
          };
          if (msg.type === "host-hello") {
            ws.send(
              JSON.stringify({
                type: "host-challenge",
                challengeId: "ch-fake-1",
                nonceB64: randomTokenB64Url(32),
                relayEpoch: 1,
                expiresAt: Date.now() + 10_000,
              }),
            );
          } else if (msg.type === "host-proof") {
            ws.send(
              JSON.stringify({
                type: "hello-ack",
                generation: 1,
                relayEpoch: 1,
                controlResumeSecret: randomTokenB64Url(32),
                pingIntervalMs: 60_000,
                silentTimeoutMs: 120_000,
                activeConnIds: [],
              }),
            );
            // Send unsigned relay-moved directive attempting to hijack config.
            ws.send(
              JSON.stringify({
                type: "relay-moved",
                relayUrl: "ws://127.0.0.1:19999",
                relayEpoch: 99,
              }),
            );
          }
          // Intentionally ignore invite-create to leave a pending control request in flight.
        });
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const fakeUrl = `ws://127.0.0.1:${port}`;

    try {
      const hostDir = tempDir("yuki-host-fake-relay-");
      const host = await startHost({
        dataDir: hostDir,
        port: 0,
        timer: false,
        taskRuns: false,
        relay: { url: fakeUrl, joinSecret: "do-not-leak" },
        warn: (m) => warnings.push(m),
        isRepository: async () => false,
      });
      activeHosts.push(host);

      await waitUntil(() => host.relay?.status().status === "connected");
      await waitUntil(() =>
        warnings.some((w) => w.includes("ignoring unsigned relay-moved")),
      );

      // Unsigned relay-moved must NOT alter configured URL or relayEpoch.
      expect(host.relay!.status().url).toBe(fakeUrl);
      expect(host.relay!.status().relayEpoch).toBe(1);
      expect(controlConnections).toBe(1);

      // Pending control request is rejected immediately when configure(null) disconnects control.
      const startedAt = Date.now();
      const pendingPair = host.relay!.createPairingCode({ mode: "relay-only" });
      await new Promise((r) => setTimeout(r, 30));
      host.relay!.configure(null);
      await expect(pendingPair).rejects.toThrow(/relay control disconnected/i);
      expect(Date.now() - startedAt).toBeLessThan(2_000);

      // Exponential backoff must not reset when #connectedSince === 0 (never reached hello-ack).
      mode = "reject-immediately";
      connectTimestamps.length = 0;
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        host.relay!.configure(fakeUrl);
        // Attempt 1 fails immediately -> retry 1 delay is 0ms -> Attempt 2 fails -> retry 2 delay is 2000ms.
        await waitUntil(() => connectTimestamps.length >= 2, 2_000);
        await new Promise((r) => setTimeout(r, 800));
        // If #connectedSince === 0 falsely reset backoff, Attempt 3 would already have fired at 0ms.
        expect(connectTimestamps.length).toBe(2);
      } finally {
        randomSpy.mockRestore();
      }
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
