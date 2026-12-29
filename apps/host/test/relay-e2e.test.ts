import { isRecord, parseJson } from "@yuki/json";
import { expectPresent } from "../../../test/expect-present";
import { clientHello } from "@yuki/client-wire-proto";
import { createServer } from "node:http";
import { gated, registryOf, runtimeOf } from "./world";
import { yard } from "./sshyard";
import type { DevboxRoute } from "@yuki/client-contracts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { startRelayServer, type RelayServer } from "@yuki/relay/server";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { startHost, type Host } from "../src/host";
import { lanDirectOrigins } from "../src/relay/lan";
import { MutationDedup, PairedDevices } from "../src/relay/devices";
import {
  KEYPAIR_FILENAME,
  loadOrCreateHostRelayIdentity,
} from "../src/relay/keypair";
import { Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";

const cleanupDirs: string[] = [];
const activeHosts: Host[] = [];
const activeRelays: RelayServer[] = [];
const activeSockets: WebSocket[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const ws of activeSockets.splice(0)) {
    ws.terminate();
  }
  for (const host of activeHosts.splice(0)) {
    await host.stop();
  }
  for (const relay of activeRelays.splice(0)) {
    await relay.stop();
  }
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
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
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
  snapshot(target: string): Promise<Record<string, unknown>>;
  installRelay(token: string): Promise<void>;
  waitClose(): Promise<{ code: number; reason: string }>;
  close(): void;
}

async function dialRelayedHost(options: {
  offer: Pick<
    PairingOfferV2,
    "relayHostId" | "hostX25519PubB64" | "hostEd25519PubB64" | "pairNonce"
  > & { relay?: { url: string } };
  tunnel?: string;
  expectedRelayUrl?: string;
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
  const ws =
    options.tunnel !== undefined
      ? new WebSocket(options.tunnel, {
          headers: {
            Authorization: `Bearer ${options.credential}`,
            "x-yuki-e2ee-hello": Buffer.from(
              JSON.stringify(e2eeHello),
            ).toString("base64url"),
          },
        })
      : new WebSocket(
          `${expectPresent(options.offer.relay).url}/v1/connect/${options.offer.relayHostId}`,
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
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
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
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });

  if (options.tunnel === undefined) {
    ws.send(
      JSON.stringify({
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: options.credential,
        deviceId: options.deviceId,
        e2eeHello,
      }),
    );
  }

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
      resumeTokenHash: await sha256B64Url(expectPresent(options.resumeToken)),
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

  ws.send(await cipher.encrypt(E2eePayloadType.WireText, clientHello()), {
    binary: true,
  });
  // An already connected relay is advertised on the SSH leg before Wire hello.
  if (options.expectedRelayUrl !== undefined) {
    const notification = await nextFrame();
    const frame = await cipher.decrypt(notification.data);
    expect(frame.payloadType).toBe(E2eePayloadType.AuthJson);
    expect(parseJson(cipher.decodeText(frame))).toEqual({
      type: "e2ee-relay-available",
      url: options.expectedRelayUrl,
    });
  }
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
    async snapshot(target) {
      ws.send(
        await cipher.encrypt(
          E2eePayloadType.WireText,
          JSON.stringify({ op: "subscribe", target }),
        ),
        { binary: true },
      );
      for (;;) {
        const frame = await nextFrame();
        const decoded = await cipher.decrypt(frame.data);
        const value = parseJson(cipher.decodeText(decoded));
        if (
          isRecord(value) &&
          value.type === "state" &&
          value.target === target &&
          isRecord(value.snapshot) &&
          isRecord(value.snapshot.sections)
        ) {
          return value.snapshot.sections;
        }
      }
    },
    async installRelay(token) {
      const reqId = randomTokenB64Url(12);
      const resumeTokenHash = await sha256B64Url(token);
      ws.send(
        await cipher.encrypt(
          E2eePayloadType.AuthJson,
          JSON.stringify({
            type: "e2ee-rotate-credential",
            reqId,
            resumeTokenHash,
          }),
        ),
      );
      let notified = options.expectedRelayUrl !== undefined;
      for (;;) {
        const raw = await nextFrame();
        const frame = await cipher.decrypt(raw.data);
        const result = parseJson(cipher.decodeText(frame));
        if (!isRecord(result)) {
          throw new Error("Missing control frame");
        }
        if (result.type === "e2ee-relay-available") {
          notified = true;
        }
        if (result.reqId === reqId) {
          expect(notified).toBe(true);
          expect(result.committed).toBe(true);
          return;
        }
      }
    },
    waitClose() {
      if (closedInfo !== undefined) {
        return Promise.resolve(closedInfo);
      }
      return new Promise((resolve) => {
        closeWaiter = resolve;
      });
    },
    close() {
      ws.close();
    },
  };
}

function installDevboxHelper(home: string): void {
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const script = fileURLToPath(
    new URL("../../../scripts/devbox.mjs", import.meta.url),
  );
  writeFileSync(
    join(dir, "yuki-devbox"),
    `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
}

describe("Yuki Relay end-to-end (Host <-> Relay <-> E2EE Client)", () => {
  test.runIf(process.platform === "linux")(
    "Devbox requires exclusive ownership in both launch orders and releases it on shutdown",
    async () => {
      const options = {
        dataDir: tempDir("yuki-lease-"),
        port: 0,
        taskRuns: false,
        timer: false,
      };
      const devbox = { ...options, devbox: true };
      const ordinary = await startHost(options);
      activeHosts.push(ordinary);
      await expect(startHost(devbox)).rejects.toThrow(/Another Yuki host/u);
      await ordinary.stop();

      const host = await startHost(devbox);
      activeHosts.push(host);
      await expect(startHost(options)).rejects.toThrow(/Another Yuki host/u);
      await expect(startHost(devbox)).rejects.toThrow(/Another Yuki host/u);
      await host.stop();
      activeHosts.push(await startHost(devbox));
    },
  );

  test.runIf(process.platform === "linux")(
    "paired SSH desktop and relay phone share a Devbox, survive disconnects and enforce revocation",
    async () => {
      const lab = await yard();
      const running = gated("Started on SSH");
      let started = 0;
      let finished = 0;
      try {
        installDevboxHelper(lab.home);
        const { host: target } = await lab.lab();
        const options = {
          devbox: true,
          dataDir: join(lab.home, ".yuki-devbox"),
          port: 0,
          timer: false,
          runtimes: registryOf(
            runtimeOf("claude", async (turn) => {
              started++;
              await running.turn(turn);
              if (!turn.signal.aborted) {
                finished++;
              }
            }),
          ),
          isRepository: async () => false,
        };
        const devbox = await startHost(options);
        activeHosts.push(devbox);
        expect(devbox.token).toBeTruthy();
        const route = await lab.world.call<DevboxRoute>("relay", "devbox", {
          hostId: target.id,
          fallback: true,
        });
        const offer = expectPresent(route.offer);
        const tunnel = `ws://127.0.0.1:${lab.world.host.port}/devbox/${
          offer.relayHostId
        }`;
        const desktop = {
          offer,
          tunnel,
          deviceId: randomTokenB64Url(12),
          deviceKeyPair: await generateEd25519KeyPair(),
          credential: route.ticket,
        };
        const changedId = randomTokenB64Url(12);
        const stale = await lab.world.call<DevboxRoute>("relay", "devbox", {
          hostId: target.id,
          pairedHostId: changedId,
          fallback: true,
        });
        await expect(
          dialRelayedHost({
            ...desktop,
            tunnel: tunnel.replace(offer.relayHostId, changedId),
            credential: stale.ticket,
            mode: "device",
          }),
        ).rejects.toThrow(/4401: host_key_mismatch/u);
        await expect(
          dialRelayedHost({ ...desktop, mode: "device" }),
        ).rejects.toThrow(/4401: unknown_direct_device/u);
        const mac = await dialRelayedHost({
          ...desktop,
          mode: "pair",
          resumeToken: randomTokenB64Url(32),
        });
        expect(mac.auth.resumeCommitted).toBe(false);
        const project = await mac.call("projects", "create", {
          path: tempDir("devbox-project-"),
          name: "demo",
        });
        if (!isRecord(project.result) || !isRecord(project.result.project)) {
          throw new Error("No project");
        }
        const projectId = project.result.project.id;
        const agent = await mac.call("agents", "create", {
          name: "Worker",
          runtime: "claude",
        });
        if (!isRecord(agent.result) || !isRecord(agent.result.agent)) {
          throw new Error("No agent");
        }
        const agentId = agent.result.agent.id;
        const task = {
          projectId,
          clientMutationId: "same-id",
          tasks: [{ title: "work", assignee: agentId }],
        };
        const created = await mac.call("tasks", "create", task);
        expect(created.ok).toBe(true);
        if (
          !isRecord(created.result) ||
          !Array.isArray(created.result.tasks) ||
          !isRecord(created.result.tasks[0]) ||
          typeof created.result.tasks[0].id !== "string"
        ) {
          throw new Error("Missing desktop task");
        }
        const desktopTaskId = created.result.tasks[0].id;
        await waitUntil(() => started === 1);
        const selection = { hostId: target.id, updatedAt: target.updatedAt };
        await expect(
          lab.world.call("relay", "devboxPair", {
            ...selection,
            updatedAt: target.updatedAt - 1,
          }),
        ).rejects.toMatchObject({ problem: { code: "ssh_host_changed" } });
        await expect(
          lab.world.call("relay", "devboxPair", selection),
        ).rejects.toMatchObject({ problem: { code: "devbox_pair_failed" } });
        const bridge = expectPresent(devbox.relay);
        const relay = await startRelayServer({
          port: 0,
          dbPath: join(tempDir("devbox-relay-"), "db"),
        });
        activeRelays.push(relay);
        bridge.configure(relay.wsUrl);
        await waitUntil(() => bridge.status().status === "connected");
        const code = await lab.world.call<{ uri: string; expiresAt: number }>(
          "relay",
          "devboxPair",
          selection,
        );
        const invite = expectPresent(parsePairingOffer(code.uri));
        expect(invite.relayHostId).toBe(offer.relayHostId);
        expect(invite.relay.url).toBe(relay.wsUrl);
        expect(code.expiresAt).toBe(invite.expiresAt);
        const phone = await dialRelayedHost({
          offer: invite,
          deviceId: randomTokenB64Url(12),
          deviceKeyPair: await generateEd25519KeyPair(),
          credential: invite.relay.inviteToken,
          mode: "pair",
          resumeToken: randomTokenB64Url(32),
        });
        const token = randomTokenB64Url(32);
        await mac.installRelay(token);
        const status = await mac.call("relay", "status");
        expect(status.ok).toBe(true);
        mac.close();
        await waitUntil(() => bridge.status().activeClients === 1);
        // Only release the first turn once the desktop connection is gone.
        running.release();
        await waitUntil(() => finished === 1);
        const detail = await phone.snapshot(`tasks.${desktopTaskId}`);
        if (
          !isRecord(detail.task) ||
          typeof detail.task.executionConversationId !== "string"
        ) {
          throw new Error("Missing task conversation");
        }
        const thread = await phone.snapshot(
          `conversations.${detail.task.executionConversationId}`,
        );
        expect(JSON.stringify(thread.timeline)).toContain(
          "Started on SSH done.",
        );
        const other = await phone.call("tasks", "create", task);
        expect(other.ok).toBe(true);
        expect(other.result).not.toEqual(created.result);
        if (
          !isRecord(other.result) ||
          !Array.isArray(other.result.tasks) ||
          !isRecord(other.result.tasks[0]) ||
          typeof other.result.tasks[0].id !== "string"
        ) {
          throw new Error("No task");
        }
        const taskId = other.result.tasks[0].id;
        await waitUntil(() => finished === 2);
        const viaRelay = await dialRelayedHost({
          offer: invite,
          deviceId: desktop.deviceId,
          deviceKeyPair: desktop.deviceKeyPair,
          credential: token,
          mode: "device",
        });
        const routed = await viaRelay.call("tasks", "create", task);
        expect(routed.result).toEqual(created.result);
        expect(started).toBe(2);
        viaRelay.close();
        phone.close();
        await relay.stop();
        activeRelays.pop();
        await waitUntil(() => bridge.status().status !== "connected");
        bridge.configure(null);
        await devbox.stop();
        activeHosts.pop();
        const restored = await startHost(options);
        activeHosts.push(restored);
        const again = await dialRelayedHost({ ...desktop, mode: "device" });
        const retry = await again.call("tasks", "create", task);
        expect(retry.result).toEqual(created.result);
        expect(JSON.stringify(again.hello)).toContain(taskId);
        await expectPresent(restored.relay).revokeDevice(desktop.deviceId);
        const revoked = await again.waitClose();
        expect(revoked.code).toBe(RelayCloseCode.BadCredential);
        await expect(
          dialRelayedHost({ ...desktop, mode: "device" }),
        ).rejects.toThrow(/device_revoked/u);
        const failure = async (
          stderr: string,
          ticket = route.ticket,
        ): Promise<{ code: number; reason: string }> => {
          lab.ssh.plan({ fail: { stderr, code: 255, times: 1 } });
          const ws = new WebSocket(tunnel, {
            headers: {
              Authorization: `Bearer ${ticket}`,
              "x-yuki-e2ee-hello": "abc",
            },
          });
          activeSockets.push(ws);
          return new Promise((resolve, reject) => {
            ws.once("error", reject);
            ws.once("close", (closeCode, closeReason) => {
              resolve({
                code: closeCode,
                reason: closeReason.toString("utf8"),
              });
            });
          });
        };
        // Network failures before first byte authorize public relay fallback (4410) only when fallback is enabled.
        expect(
          await failure("ssh: connect to host lab port 22: Connection refused"),
        ).toEqual({
          code: RelayCloseCode.SshUnreachable,
          reason: "ssh_unreachable",
        });
        expect(
          await failure(
            "ssh: connect to host lab port 22: Connection timed out",
          ),
        ).toEqual({
          code: RelayCloseCode.SshUnreachable,
          reason: "ssh_unreachable",
        });
        const sshOnlyRoute = await lab.world.call<DevboxRoute>(
          "relay",
          "devbox",
          {
            hostId: target.id,
            pairedHostId: offer.relayHostId,
            fallback: false,
          },
        );
        expect(
          await failure(
            "ssh: connect to host lab port 22: Connection timed out",
            sshOnlyRoute.ticket,
          ),
        ).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "ssh_timeout",
        });

        // Auth rejection and host identity change must NEVER fall back to public relay (4410).
        expect(await failure("Permission denied (publickey).\n")).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "ssh_auth",
        });
        expect(
          await failure("All configured authentication methods failed\n"),
        ).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "ssh_auth",
        });
        expect(
          await failure(
            [
              "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
              "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
              "Offending ED25519 key in /home/lab/.ssh/known_hosts:1",
              "Host key verification failed.",
            ].join("\n"),
          ),
        ).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "ssh_host-key",
        });

        // Post-established disconnect: once the target has sent bytes (attached === true),
        // stopping the target Devbox closes the tunnel cleanly WITHOUT emitting 4410.
        lab.ssh.plan({});
        const freshRoute = await lab.world.call<DevboxRoute>(
          "relay",
          "devbox",
          {
            hostId: target.id,
            fallback: true,
          },
        );
        const freshOffer = expectPresent(freshRoute.offer);
        const freshPhone = await dialRelayedHost({
          offer: freshOffer,
          tunnel: `ws://127.0.0.1:${lab.world.host.port}/devbox/${freshOffer.relayHostId}`,
          deviceId: randomTokenB64Url(12),
          deviceKeyPair: await generateEd25519KeyPair(),
          credential: freshRoute.ticket,
          mode: "pair",
          resumeToken: randomTokenB64Url(32),
        });
        const postEstablishedClose = freshPhone.waitClose();
        await restored.stop();
        activeHosts.pop();
        const postClose = await postEstablishedClose;
        expect(postClose.code).not.toBe(RelayCloseCode.SshUnreachable);

        // Postmortem 126: late pairing invite rejected when the SSH record is renamed or swapped
        // while `relay.devboxPair` is in flight over SSH.
        const restartedForPair = await startHost(options);
        activeHosts.push(restartedForPair);
        const pairRelay = await startRelayServer({
          port: 0,
          dbPath: join(tempDir("devbox-pair-late-"), "db"),
        });
        activeRelays.push(pairRelay);
        expectPresent(restartedForPair.relay).configure(pairRelay.wsUrl);
        await waitUntil(
          () => restartedForPair.relay?.status().status === "connected",
        );

        const beforeRename = lab.world.host.ssh.require(target.id);
        const callsBeforeRename = lab.ssh.calls().length;
        lab.ssh.plan({ sleep: 250 });
        const lateRenamePair = lab.world.call("relay", "devboxPair", {
          hostId: target.id,
          updatedAt: beforeRename.updatedAt,
        });
        await waitUntil(() => lab.ssh.calls().length > callsBeforeRename);
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        const renamedInFlight = lab.world.host.ssh.update(target.id, {
          label: "Renamed In Flight",
        });
        expect(renamedInFlight.updatedAt).toBeGreaterThan(
          beforeRename.updatedAt,
        );
        await expect(lateRenamePair).rejects.toMatchObject({
          problem: { code: "ssh_host_changed" },
        });

        const beforeSwap = lab.world.host.ssh.require(target.id);
        const callsBeforeSwap = lab.ssh.calls().length;
        lab.ssh.plan({ sleep: 250 });
        const lateSwapPair = lab.world.call("relay", "devboxPair", {
          hostId: target.id,
          updatedAt: beforeSwap.updatedAt,
        });
        await waitUntil(() => lab.ssh.calls().length > callsBeforeSwap);
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        const swappedInFlight = lab.world.host.ssh.update(target.id, {
          host: "swapped-box.example",
        });
        expect(swappedInFlight.id).toBe(target.id);
        expect(swappedInFlight.updatedAt).toBeGreaterThan(beforeSwap.updatedAt);
        await expect(lateSwapPair).rejects.toMatchObject({
          problem: { code: "ssh_host_changed" },
        });
        lab.ssh.plan({});
      } finally {
        running.release();
        for (const active of activeHosts.splice(0)) {
          await active.stop();
        }
        await lab.close();
      }
    },
    30_000,
  );

  test.runIf(process.platform === "linux")(
    "phone pairs after desktop Host exits and resumes the same chat after Devbox restarts",
    async () => {
      const lab = await yard();
      try {
        installDevboxHelper(lab.home);
        const { host: target } = await lab.lab();
        const relay = await startRelayServer({
          port: 0,
          dbPath: join(tempDir("devbox-relay-"), "db"),
        });
        activeRelays.push(relay);
        const options = {
          devbox: true,
          dataDir: join(lab.home, ".yuki-devbox"),
          port: 0,
          timer: false,
          runtimes: registryOf(
            runtimeOf("claude", (turn) => {
              turn.say("Answered on Devbox");
            }),
          ),
        };
        const devbox = await startHost(options);
        activeHosts.push(devbox);
        const bridge = expectPresent(devbox.relay);
        bridge.configure(relay.wsUrl);
        await waitUntil(() => bridge.status().status === "connected");

        const route = await lab.world.call<DevboxRoute>("relay", "devbox", {
          hostId: target.id,
          fallback: true,
        });
        const offer = expectPresent(route.offer);
        const desktop = {
          offer,
          expectedRelayUrl: relay.wsUrl,
          deviceId: randomTokenB64Url(12),
          deviceKeyPair: await generateEd25519KeyPair(),
        };
        const tunnel = (port: number): string =>
          `ws://127.0.0.1:${port}/devbox/${offer.relayHostId}`;
        const mac = await dialRelayedHost({
          ...desktop,
          tunnel: tunnel(lab.world.host.port),
          credential: route.ticket,
          mode: "pair",
          resumeToken: randomTokenB64Url(32),
        });
        expect(relay.activeSplices()).toBe(0);
        await mac.installRelay(randomTokenB64Url(32));
        const agent = await mac.call("agents", "create", {
          name: "Worker",
          runtime: "claude",
        });
        if (!isRecord(agent.result) || !isRecord(agent.result.agent)) {
          throw new Error("Missing Devbox agent");
        }
        const chat = await mac.call("conversations", "create", {
          agentIds: [agent.result.agent.id],
        });
        if (
          !isRecord(chat.result) ||
          !isRecord(chat.result.conversation) ||
          typeof chat.result.conversation.id !== "string"
        ) {
          throw new Error("Missing Devbox conversation");
        }
        const conversationId = chat.result.conversation.id;
        const code = await lab.world.call<{ uri: string }>(
          "relay",
          "devboxPair",
          {
            hostId: target.id,
            updatedAt: target.updatedAt,
          },
        );
        const invite = expectPresent(parsePairingOffer(code.uri));
        expect(invite.relayHostId).toBe(offer.relayHostId);
        expect(invite.relay.url).toBe(relay.wsUrl);
        expect(invite.mode).toBe("relay-only");
        expect(invite.directOrigins).toEqual([]);

        // Shut down the connector itself, including its active SSH tunnel.
        await lab.world.halt();
        await mac.waitClose();
        await waitUntil(() => bridge.status().activeClients === 0);
        const calls = lab.ssh.calls().length;
        const phone = {
          offer: invite,
          deviceId: randomTokenB64Url(12),
          deviceKeyPair: await generateEd25519KeyPair(),
        };
        const resumeToken = randomTokenB64Url(32);
        const paired = await dialRelayedHost({
          ...phone,
          credential: invite.relay.inviteToken,
          mode: "pair",
          resumeToken,
        });
        expect(paired.auth.resumeCommitted).toBe(true);
        expect(relay.activeSplices()).toBe(1);
        await devbox.stop();
        activeHosts.pop();
        await paired.waitClose();
        await waitUntil(() => relay.activeSplices() === 0);

        // No fresh offer or relay configuration on either side.
        const restored = await startHost(options);
        activeHosts.push(restored);
        const online = expectPresent(restored.relay);
        await waitUntil(() => online.status().status === "connected");
        const resumed = await dialRelayedHost({
          ...phone,
          credential: resumeToken,
          mode: "device",
        });
        expect(online.deviceViews()).toHaveLength(2);
        expect(online.deviceViews()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: desktop.deviceId, connected: false }),
            expect.objectContaining({ id: phone.deviceId, connected: true }),
          ]),
        );
        const text = "Continue while the desktop is off";
        expect(
          await resumed.call("conversations", "send", { conversationId, text }),
        ).toMatchObject({ ok: true });
        await waitUntil(
          () =>
            restored.store.value(
              "SELECT count(*) FROM message WHERE conversation_id = ? AND text = ?",
              conversationId,
              "Answered on Devbox",
            ) === 1,
        );
        const thread = `conversations.${conversationId}`;
        const snapshot = await resumed.snapshot(thread);
        expect(JSON.stringify(snapshot.timeline)).toContain(
          "Answered on Devbox",
        );
        expect(lab.ssh.calls()).toHaveLength(calls);

        // The returning desktop needs a fresh local ticket, but keeps its device.
        const local = await lab.again();
        expect(expectPresent(local.host.relay).deviceViews()).toEqual([]);
        expect(
          local.host.store.value(
            "SELECT count(*) FROM conversation WHERE id = ?",
            conversationId,
          ),
        ).toBe(0);
        const next = await local.call<DevboxRoute>("relay", "devbox", {
          hostId: target.id,
          pairedHostId: offer.relayHostId,
          fallback: true,
        });
        const direct = await dialRelayedHost({
          ...desktop,
          tunnel: tunnel(local.host.port),
          credential: next.ticket,
          mode: "device",
        });
        const seen = await direct.snapshot(thread);
        expect(JSON.stringify(seen.timeline)).toContain(text);
        expect(JSON.stringify(seen.timeline)).toContain("Answered on Devbox");
        expect(online.status().activeClients).toBe(2);
        expect(relay.activeSplices()).toBe(1);
      } finally {
        for (const active of activeHosts.splice(0)) {
          await active.stop();
        }
        await lab.close();
      }
    },
    30_000,
  );

  test("refuses to regenerate a corrupt relay-keypair.json file", async () => {
    const dir = tempDir("yuki-keypair-");
    const file = join(dir, KEYPAIR_FILENAME);
    writeFileSync(file, "{corrupt-json", { mode: 0o600 });
    await expect(loadOrCreateHostRelayIdentity(dir)).rejects.toThrow(
      /refusing to regenerate/iu,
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

    const pairing = await expectPresent(host.relay).createPairingCode({
      mode: "relay-only",
    });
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
      offer: expectPresent(parsedOffer),
      deviceId,
      deviceKeyPair,
      credential: expectPresent(parsedOffer).relay.inviteToken,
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
      offer: expectPresent(parsedOffer),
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
    let offset = expectPresent(chunks[0]).byteLength;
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
      if (part.done) {
        break;
      }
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
    const revokeRes = await expectPresent(host.relay).revokeDevice(deviceId);
    expect(revokeRes.revoked).toBe(true);
    const closed = await closedPromise;
    expect(closed.code).toBe(RelayCloseCode.BadCredential);

    // Reconnect attempt with revoked token fails
    const deniedWs = new WebSocket(
      `${expectPresent(parsedOffer).relay.url}/v1/connect/${expectPresent(parsedOffer).relayHostId}`,
    );
    activeSockets.push(deniedWs);
    await new Promise<void>((resolve) => {
      deniedWs.once("open", () => {
        resolve();
      });
    });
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
    const deniedClose = await new Promise<number>((resolve) => {
      deniedWs.once("close", (code) => {
        resolve(code);
      });
    });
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

    const pairing = await expectPresent(host.relay).createPairingCode({
      mode: "relay-only",
    });
    const offer = expectPresent(parsePairingOffer(pairing.uri));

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
    ).rejects.toThrow(/closed (4401|4408)/u);
    expect(expectPresent(host.relay).deviceViews()).toHaveLength(0);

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
    expect(expectPresent(host.relay).status().activeClients).toBe(1);
    expect(
      expectPresent(host.relay)
        .deviceViews()
        .map((d) => d.id),
    ).toEqual([dev1Id]);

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
    ).rejects.toThrow(/closed (4401|4408)/u);
    expect(
      expectPresent(host.relay)
        .deviceViews()
        .map((d) => d.id),
    ).toEqual([dev1Id]);

    // 4. configure(relay2.wsUrl) with joinSecret omitted preserves existing joinSecret and closes active legs.
    const legClosed = client1.waitClose();
    expectPresent(host.relay).configure(relay2.wsUrl);
    await legClosed;
    expect(expectPresent(host.relay).status().activeClients).toBe(0);
    await waitUntil(() => host.relay?.status().status === "connected");
    expect(relay2.hosts()).toBe(1);

    // 4b. configure(null) also closes active data legs on the new relay.
    const pairing2 = await expectPresent(host.relay).createPairingCode({
      mode: "relay-only",
    });
    const offer2 = expectPresent(parsePairingOffer(pairing2.uri));
    const client2 = await dialRelayedHost({
      offer: offer2,
      deviceId: randomTokenB64Url(12),
      deviceKeyPair: await generateEd25519KeyPair(),
      credential: offer2.relay.inviteToken,
      mode: "pair",
      resumeToken: randomTokenB64Url(32),
    });
    expect(expectPresent(host.relay).status().activeClients).toBe(1);
    const leg2Closed = client2.waitClose();
    expectPresent(host.relay).configure(null);
    await leg2Closed;
    expect(expectPresent(host.relay).status().activeClients).toBe(0);
    expect(expectPresent(host.relay).status().status).toBe("disabled");

    // 5. Reconnect with secret, then explicit empty string clears joinSecret so relay2 rejects reconnect.
    expectPresent(host.relay).configure(relay2.wsUrl, "keep-my-secret");
    await waitUntil(() => host.relay?.status().status === "connected");
    expectPresent(host.relay).configure(relay2.wsUrl, "");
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

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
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
        warn: (m) => {
          warnings.push(m);
        },
        isRepository: async () => false,
      });
      activeHosts.push(host);

      await waitUntil(() => host.relay?.status().status === "connected");
      await waitUntil(() =>
        warnings.some((w) => w.includes("ignoring unsigned relay-moved")),
      );

      // Unsigned relay-moved must NOT alter configured URL or relayEpoch.
      expect(expectPresent(host.relay).status().url).toBe(fakeUrl);
      expect(expectPresent(host.relay).status().relayEpoch).toBe(1);
      expect(controlConnections).toBe(1);

      // Pending control request is rejected immediately when configure(null) disconnects control.
      const startedAt = Date.now();
      const pendingPair = expectPresent(host.relay).createPairingCode({
        mode: "relay-only",
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      expectPresent(host.relay).configure(null);
      await expect(pendingPair).rejects.toThrow(/relay control disconnected/iu);
      expect(Date.now() - startedAt).toBeLessThan(2000);

      // Exponential backoff must not reset when #connectedSince === 0 (never reached hello-ack).
      mode = "reject-immediately";
      connectTimestamps.length = 0;
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        expectPresent(host.relay).configure(fakeUrl);
        // Attempt 1 fails immediately -> retry 1 delay is 0ms -> Attempt 2 fails -> retry 2 delay is 2000ms.
        await waitUntil(() => connectTimestamps.length >= 2, 2000);
        await new Promise((resolve) => {
          setTimeout(resolve, 800);
        });
        // If #connectedSince === 0 falsely reset backoff, Attempt 3 would already have fired at 0ms.
        expect(connectTimestamps.length).toBe(2);
      } finally {
        randomSpy.mockRestore();
      }
    } finally {
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  test("V-31: concurrent pairing attempts on the same pairNonce install at most one credential on Relay", async () => {
    const relayDir = tempDir("yuki-relay-v31-");
    const hostDir = tempDir("yuki-host-v31-");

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

    const pairing = await expectPresent(host.relay).createPairingCode({
      mode: "relay-only",
    });
    const offer = expectPresent(parsePairingOffer(pairing.uri));

    const dev1Id = randomTokenB64Url(12);
    const dev2Id = randomTokenB64Url(12);
    const token1 = randomTokenB64Url(32);
    const token2 = randomTokenB64Url(32);
    const [key1, key2] = await Promise.all([
      generateEd25519KeyPair(),
      generateEd25519KeyPair(),
    ]);

    const [res1, res2] = await Promise.allSettled([
      dialRelayedHost({
        offer,
        deviceId: dev1Id,
        deviceKeyPair: key1,
        credential: offer.relay.inviteToken,
        mode: "pair",
        resumeToken: token1,
      }),
      dialRelayedHost({
        offer,
        deviceId: dev2Id,
        deviceKeyPair: key2,
        credential: offer.relay.inviteToken,
        mode: "pair",
        resumeToken: token2,
      }),
    ]);

    const fulfilled = [res1, res2].filter((r) => r.status === "fulfilled");
    const rejected = [res1, res2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(expectPresent(host.relay).deviceViews()).toHaveLength(1);

    const winnerId = expectPresent(
      expectPresent(host.relay).deviceViews()[0],
    ).id;
    const loserToken = winnerId === dev1Id ? token2 : token1;
    // The rejected pairing attempt must NOT leave an orphan credential committed on Relay!
    expect(
      relay.store.verifyCredential(
        offer.relayHostId,
        await sha256B64Url(loserToken),
      ).ok,
    ).toBe(false);
  });

  test("V-14: rotation distinguishes explicit relay refusal (committed: false) from ambiguous control disconnect", async () => {
    const hostDir = tempDir("yuki-host-v14-");
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let controlWs: WebSocket | undefined;
    let installMode: "commit" | "refuse" | "drop-control" = "commit";
    const hostDataReady = new Promise<{
      ws: WebSocket;
      e2eeReady: {
        v: 1;
        sessionIdB64: string;
        hostEphemeralPubB64: string;
        hostNonceB64: string;
      };
    }>((resolve) => {
      server.on("upgrade", (req, socket, head) => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (pathname === "/v1/host/control") {
            controlWs = ws;
            ws.on("message", (raw) => {
              const msg = JSON.parse(raw.toString("utf8")) as Record<
                string,
                unknown
              >;
              if (msg.type === "host-hello") {
                ws.send(
                  JSON.stringify({
                    type: "host-challenge",
                    challengeId: "ch-1",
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
              } else if (msg.type === "invite-create") {
                ws.send(
                  JSON.stringify({
                    type: "invite-created",
                    reqId: msg.reqId,
                    ok: true,
                  }),
                );
              } else if (msg.type === "credential-install") {
                if (installMode === "commit") {
                  ws.send(
                    JSON.stringify({
                      type: "credential-installed",
                      reqId: msg.reqId,
                      deviceId: msg.deviceId,
                      committed: true,
                      expiresAt: msg.expiresAt,
                    }),
                  );
                } else if (installMode === "refuse") {
                  ws.send(
                    JSON.stringify({
                      type: "credential-installed",
                      reqId: msg.reqId,
                      deviceId: msg.deviceId,
                      committed: false,
                      expiresAt: 0,
                      error: "device_revoked",
                    }),
                  );
                } else if (installMode === "drop-control") {
                  ws.close(RelayCloseCode.PeerGone, "control_dropped");
                }
              }
            });
            return;
          }
          if (pathname.startsWith("/v1/host/data/")) {
            const readyHeader = req.headers["x-yuki-e2ee-ready"] as string;
            const e2eeReady = JSON.parse(
              Buffer.from(readyHeader, "base64url").toString("utf8"),
            ) as {
              v: 1;
              sessionIdB64: string;
              hostEphemeralPubB64: string;
              hostNonceB64: string;
            };
            resolve({ ws, e2eeReady });
          }
        });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as { port: number }).port;
    const fakeUrl = `ws://127.0.0.1:${port}`;
    let host: Host | undefined;

    try {
      host = await startHost({
        dataDir: hostDir,
        port: 0,
        timer: false,
        taskRuns: false,
        relay: { url: fakeUrl },
        isRepository: async () => false,
      });
      activeHosts.push(host);
      await waitUntil(() => host?.relay?.status().status === "connected");

      const pairing = await expectPresent(host.relay).createPairingCode({
        mode: "relay-only",
      });
      const offer = expectPresent(parsePairingOffer(pairing.uri));

      const clientEph = await generateX25519KeyPair();
      const e2eeHello: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };
      expectPresent(controlWs).send(
        JSON.stringify({
          type: "conn-open",
          connId: "conn-v14-1",
          connTicket: "ticket-1",
          credentialKind: "invite",
          attachDeadlineMs: 10_000,
          e2eeHello,
        }),
      );
      const { ws: dataWs, e2eeReady } = await hostDataReady;
      const incoming: Buffer[] = [];
      let waiter: ((b: Buffer) => void) | undefined;
      dataWs.on("message", (raw) => {
        const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (waiter !== undefined) {
          const fn = waiter;
          waiter = undefined;
          fn(b);
        } else {
          incoming.push(b);
        }
      });
      const nextBin = (): Promise<Buffer> => {
        const q = incoming.shift();
        if (q !== undefined) {
          return Promise.resolve(q);
        }
        return new Promise((r) => {
          waiter = r;
        });
      };

      const cipher = await E2eeSession.forClient({
        relayHostId: offer.relayHostId,
        hostX25519PubB64: offer.hostX25519PubB64,
        clientEphemeralPrivateKey: clientEph.privateKey,
        hello: e2eeHello,
        ready: e2eeReady,
      });
      const devKey = await generateEd25519KeyPair();
      const devId = randomTokenB64Url(12);
      const authMsg: E2eeAuth = {
        type: "e2ee-auth",
        v: E2EE_VERSION,
        mode: "pair",
        transcriptHashB64: cipher.transcriptHashB64,
        pairNonce: offer.pairNonce,
        deviceId: devId,
        deviceName: "Phone",
        devicePubKeyB64: (await exportKeyPair(devKey)).publicKeyB64,
        signatureB64: await signEd25519(
          devKey.privateKey,
          buildDeviceAuthMessage(
            cipher.transcriptHashB64,
            devId,
            "pair",
            offer.pairNonce,
          ),
        ),
        resumeTokenHash: await sha256B64Url(randomTokenB64Url(32)),
        installReqId: "inst-1",
      };
      dataWs.send(
        await cipher.encrypt(E2eePayloadType.AuthJson, JSON.stringify(authMsg)),
        { binary: true },
      );
      const nextAuthJson = async (): Promise<Record<string, unknown>> => {
        for (;;) {
          const dec = await cipher.decrypt(await nextBin());
          if (dec.payloadType === E2eePayloadType.AuthJson) {
            return JSON.parse(cipher.decodeText(dec)) as Record<
              string,
              unknown
            >;
          }
        }
      };

      // Consume e2ee-authenticated.
      const authed = await nextAuthJson();
      expect(authed.type).toBe("e2ee-authenticated");
      // Wait for host pipe.attach (leg.connection !== undefined) by consuming wire hello.
      await waitUntil(() => host?.clients() === 1);

      // V-14a: Explicit Relay refusal -> ok: false AND committed: false.
      installMode = "refuse";
      dataWs.send(
        await cipher.encrypt(
          E2eePayloadType.AuthJson,
          JSON.stringify({
            type: "e2ee-rotate-credential",
            reqId: "rot-refused",
            resumeTokenHash: await sha256B64Url("new-tok-1"),
          }),
        ),
        { binary: true },
      );
      const refusedRes = (await nextAuthJson()) as {
        ok: boolean;
        committed?: boolean;
        reqId: string;
      };
      expect(refusedRes.reqId).toBe("rot-refused");
      expect(refusedRes.ok).toBe(false);
      expect(refusedRes.committed).toBe(false);

      // V-14b: Ambiguous control disconnect while rotation is in flight -> ok: false and committed === undefined.
      installMode = "drop-control";
      dataWs.send(
        await cipher.encrypt(
          E2eePayloadType.AuthJson,
          JSON.stringify({
            type: "e2ee-rotate-credential",
            reqId: "rot-ambiguous",
            resumeTokenHash: await sha256B64Url("new-tok-2"),
          }),
        ),
        { binary: true },
      );
      const ambiguousRes = (await nextAuthJson()) as {
        ok: boolean;
        committed?: boolean;
        reqId: string;
      };
      expect(ambiguousRes.reqId).toBe("rot-ambiguous");
      expect(ambiguousRes.ok).toBe(false);
      expect(ambiguousRes.committed).toBeUndefined();

      dataWs.close();
      await waitUntil(() => host?.relay?.status().activeClients === 0);
    } finally {
      host?.relay?.configure(null);
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  test("V-30: closing a data leg during async e2ee-auth does not attach a leaked PipeServer connection", async () => {
    const hostDir = tempDir("yuki-host-v30-");
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let controlWs: WebSocket | undefined;
    let releaseInstall: (() => void) | undefined;
    let hostDataWs: WebSocket | undefined;

    const hostDataReady = new Promise<{
      ws: WebSocket;
      e2eeReady: {
        v: 1;
        sessionIdB64: string;
        hostEphemeralPubB64: string;
        hostNonceB64: string;
      };
    }>((resolve) => {
      server.on("upgrade", (req, socket, head) => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (pathname === "/v1/host/control") {
            controlWs = ws;
            ws.on("message", (raw) => {
              const msg = JSON.parse(raw.toString("utf8")) as Record<
                string,
                unknown
              >;
              if (msg.type === "host-hello") {
                ws.send(
                  JSON.stringify({
                    type: "host-challenge",
                    challengeId: "ch-v30",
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
              } else if (msg.type === "invite-create") {
                ws.send(
                  JSON.stringify({
                    type: "invite-created",
                    reqId: msg.reqId,
                    ok: true,
                  }),
                );
              } else if (msg.type === "credential-install") {
                // Hold credential-install until data leg has closed.
                releaseInstall = () => {
                  ws.send(
                    JSON.stringify({
                      type: "credential-installed",
                      reqId: msg.reqId,
                      deviceId: msg.deviceId,
                      committed: true,
                      expiresAt: msg.expiresAt,
                    }),
                  );
                };
              }
            });
            return;
          }
          if (pathname.startsWith("/v1/host/data/")) {
            hostDataWs = ws;
            const readyHeader = req.headers["x-yuki-e2ee-ready"] as string;
            const e2eeReady = JSON.parse(
              Buffer.from(readyHeader, "base64url").toString("utf8"),
            ) as {
              v: 1;
              sessionIdB64: string;
              hostEphemeralPubB64: string;
              hostNonceB64: string;
            };
            resolve({ ws, e2eeReady });
          }
        });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as { port: number }).port;
    const fakeUrl = `ws://127.0.0.1:${port}`;
    let host: Host | undefined;

    try {
      host = await startHost({
        dataDir: hostDir,
        port: 0,
        timer: false,
        taskRuns: false,
        relay: { url: fakeUrl },
        isRepository: async () => false,
      });
      activeHosts.push(host);
      await waitUntil(() => host?.relay?.status().status === "connected");
      expect(host.clients()).toBe(0);

      const pairing = await expectPresent(host.relay).createPairingCode({
        mode: "relay-only",
      });
      const offer = expectPresent(parsePairingOffer(pairing.uri));

      const clientEph = await generateX25519KeyPair();
      const e2eeHello: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };
      expectPresent(controlWs).send(
        JSON.stringify({
          type: "conn-open",
          connId: "conn-v30-1",
          connTicket: "ticket-v30",
          credentialKind: "invite",
          attachDeadlineMs: 10_000,
          e2eeHello,
        }),
      );
      const { ws: dataWs, e2eeReady } = await hostDataReady;
      const cipher = await E2eeSession.forClient({
        relayHostId: offer.relayHostId,
        hostX25519PubB64: offer.hostX25519PubB64,
        clientEphemeralPrivateKey: clientEph.privateKey,
        hello: e2eeHello,
        ready: e2eeReady,
      });
      const devKey = await generateEd25519KeyPair();
      const devId = randomTokenB64Url(12);
      const authMsg: E2eeAuth = {
        type: "e2ee-auth",
        v: E2EE_VERSION,
        mode: "pair",
        transcriptHashB64: cipher.transcriptHashB64,
        pairNonce: offer.pairNonce,
        deviceId: devId,
        deviceName: "Closing Phone",
        devicePubKeyB64: (await exportKeyPair(devKey)).publicKeyB64,
        signatureB64: await signEd25519(
          devKey.privateKey,
          buildDeviceAuthMessage(
            cipher.transcriptHashB64,
            devId,
            "pair",
            offer.pairNonce,
          ),
        ),
        resumeTokenHash: await sha256B64Url(randomTokenB64Url(32)),
        installReqId: "inst-v30",
      };
      dataWs.send(
        await cipher.encrypt(E2eePayloadType.AuthJson, JSON.stringify(authMsg)),
        { binary: true },
      );

      // Wait until host sent credential-install, then close data leg BEFORE resolving install!
      await waitUntil(() => releaseInstall !== undefined);
      expectPresent(hostDataWs).close(
        RelayCloseCode.PeerGone,
        "closed_before_attach",
      );
      await waitUntil(() => host?.relay?.status().activeClients === 0);

      // Now resolve credential-install: host must NOT attach a leaked PipeServer client!
      expectPresent(releaseInstall)();
      await new Promise((resolve) => {
        setTimeout(resolve, 80);
      });
      expect(host.clients()).toBe(0);
      expect(expectPresent(host.relay).status().activeClients).toBe(0);
    } finally {
      host?.relay?.configure(null);
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
