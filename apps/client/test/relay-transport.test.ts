import { openPairedSocket } from "../src/services/paired-connection";
import { delayedCloseSocket } from "./fixtures/delayed-close-socket";
import { readOverWire } from "../src/services/downloads";
import { expectPresent } from "../../../test/expect-present";
import type { WireSocket, WireSocketEvents } from "@yuki/client-transport";
import { expect } from "nsh/test";
import { test } from "./async-test";
import {
  beginRotation,
  buildDeviceAuthMessage,
  deriveRelayHostId,
  discardRejectedPending,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  encodePairingOffer,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  parsePairingOffer,
  randomTokenB64Url,
  RELAY_LIMITS,
  sha256B64Url,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeAuthenticated,
  type E2eeControlPayload,
  type E2eeReady,
  type PairingOfferV2,
  type RelayClientAuthFrame,
  type RelayClientHelloFrame,
} from "@yuki/relay-contract";
import { platform } from "nsh";
import type { HostAddress } from "../src/services/host";
import { diagnose } from "../src/pages/connection/diagnostics";
import {
  createRelayProfileFromOffer,
  openRelaySocket,
  selectDialCredential,
  type RelayHostProfile,
} from "../src/services/relay-transport";
import { createUpgradeWatch } from "../src/services/upgrade-watch";
import { pairingQrDataUrl } from "../src/pages/settings/remote-access";

async function withPatchedFetch<T>(
  replacement: typeof fetch,
  run: () => Promise<T>,
): Promise<T> {
  const previous = globalThis.fetch;
  globalThis.fetch = replacement;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

async function withPatchedWebSocket<T>(
  webSocketCtor: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const previousOs = platform.os;
  const globals = globalThis as { WebSocket?: unknown };
  const previousWebSocket = globals.WebSocket;
  (platform as { os: string }).os = "web";
  globals.WebSocket = webSocketCtor;
  try {
    return await run();
  } finally {
    (platform as { os: string }).os = previousOs;
    globals.WebSocket = previousWebSocket;
  }
}

async function makeValidOffer(
  overrides: Partial<PairingOfferV2> = {},
): Promise<PairingOfferV2> {
  const xSer = await exportKeyPair(await generateX25519KeyPair());
  const edSer = await exportKeyPair(await generateEd25519KeyPair());
  const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);
  return {
    v: 2,
    relayHostId,
    hostName: "studio",
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
    directOrigins: ["http://192.168.1.20:8788"],
    pairNonce: "pair-nonce-1",
    expiresAt: Date.now() + 600_000,
    relay: {
      url: "ws://192.168.1.20:8799",
      relayEpoch: 1,
      inviteToken: "invite-secret",
      inviteExpiresAt: Date.now() + 600_000,
    },
    mode: "relay-only",
    ...overrides,
  };
}

test("pairingQrDataUrl encodes a v2 pairing URI, rejects legacy connect links, and returns null on oversized URI", async () => {
  const offer = await makeValidOffer();
  const uri = encodePairingOffer(offer);
  const dataUrl = pairingQrDataUrl(uri);
  expect(dataUrl).not.toBeNull();
  expect(dataUrl?.startsWith("data:image/gif;base64,")).toBe(true);
  expect((dataUrl ?? "").length).toBeGreaterThan(200);
  expect(
    parsePairingOffer("yuki://connect?address=http://127.0.0.1:8788&token=abc"),
  ).toBeUndefined();

  // Multi-NIC oversized pairing URI must return null instead of throwing.
  const hugeUri = `yuki://pair?v=2&code=${"A".repeat(4000)}`;
  expect(pairingQrDataUrl(hugeUri)).toBeNull();
});

test("createRelayProfileFromOffer verifies relayHostId derivation and generates device keys without pre-populating uninstalled pending", async () => {
  const offer = await makeValidOffer();
  const parsed = parsePairingOffer(encodePairingOffer(offer));
  expect(parsed).toEqual(offer);

  const built = await createRelayProfileFromOffer(offer, "iPhone Test");
  expect(built.origin).toBe("http://192.168.1.20:8788");
  expect(built.relay.relayHostId).toBe(offer.relayHostId);
  expect(built.relay.mode).toBe("relay-only");
  expect(built.relay.deviceId.length).toBeGreaterThan(8);
  expect(built.relay.deviceEd25519PubB64.length).toBeGreaterThan(20);
  expect(built.relay.resumeBundle.pending).toBeUndefined();
  expect(built.relay.pair?.deviceName).toBe("iPhone Test");

  // Mismatched relayHostId vs hostX25519PubB64 must be rejected.
  const tampered: PairingOfferV2 = {
    ...offer,
    relayHostId: "0000000000000000",
  };
  let rejected = false;
  try {
    await createRelayProfileFromOffer(tampered, "iPhone Test");
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
});

test("selectDialCredential dials invite on fresh profile, tries pending first during mid-pairing recovery, then falls back to invite", async () => {
  const offer = await makeValidOffer();
  const built = await createRelayProfileFromOffer(offer, "iPhone Test");

  // Fresh profile dials inviteToken directly in pair mode (no uninstalled pending token).
  const initial = selectDialCredential(built.relay);
  expect(initial?.candidateKind).toBe("invite");
  expect(initial?.mode).toBe("pair");
  expect(initial?.credential).toBe(offer.relay.inviteToken);

  // Once a pairing attempt has minted & persisted a pending token (crash recovery),
  // selectDialCredential tries pending first.
  const midPair = {
    ...built.relay,
    resumeBundle: beginRotation(built.relay.resumeBundle, {
      token: randomTokenB64Url(32),
      reqId: randomTokenB64Url(12),
      createdAt: Date.now(),
    }),
  };
  const first = selectDialCredential(midPair);
  expect(first?.candidateKind).toBe("pending");
  expect(first?.mode).toBe("device");
  expect(first?.credential).toBe(midPair.resumeBundle.pending?.token);
  const expired = {
    ...midPair,
    pair: {
      pairNonce: offer.pairNonce,
      deviceName: "phone",
      inviteToken: offer.relay.inviteToken,
      inviteExpiresAt: 1,
    },
  };
  expect(selectDialCredential(expired)?.candidateKind).toBe("pending");
  expect(selectDialCredential({ ...expired, resumeBundle: {} })).toBeNull();

  // After a rejected pending is discarded, selectDialCredential falls back to invite.
  const afterDiscard = {
    ...midPair,
    resumeBundle: discardRejectedPending(midPair.resumeBundle),
  };
  const second = selectDialCredential(afterDiscard);
  expect(second?.candidateKind).toBe("invite");
  expect(second?.mode).toBe("pair");
  expect(second?.credential).toBe(offer.relay.inviteToken);
});

test("a cancelled relay cannot discard the next attempt's pending credential", async () => {
  const { relay } = await createRelayProfileFromOffer(await makeValidOffer());
  const profile = {
    ...relay,
    resumeBundle: beginRotation(
      {},
      {
        reqId: "request",
        token: "pending",
        createdAt: Date.now(),
      },
    ),
  };
  const { DelayedSocket, listening } = delayedCloseSocket();
  const updates: RelayHostProfile[] = [];
  await withPatchedWebSocket(DelayedSocket, async () => {
    const socket = openRelaySocket(
      profile,
      { open() {}, message() {}, close() {} },
      {
        onProfileChange: (next) => {
          updates.push(next);
        },
      },
    );
    const rejectOld = await listening;
    socket.close();
    rejectOld({ code: 4401 });
    expect(updates).toEqual([]);
  });
});

test("automatic LAN routing suppresses stale direct socket close/message on fallback without leaking relay socket", async () => {
  const offer = await makeValidOffer({ mode: "auto" });
  const built = await createRelayProfileFromOffer(offer, "Auto Test");

  let directEvents: WireSocketEvents | undefined;
  let relayEvents: WireSocketEvents | undefined;
  let directClosed = 0;
  let relayClosed = 0;
  const relaySent: string[] = [];
  const received: string[] = [];
  let openedCount = 0;
  let closedCount = 0;

  const wrapper = openPairedSocket(
    built,
    {
      open: () => {
        openedCount += 1;
      },
      message: (text) => {
        received.push(text);
      },
      close: () => {
        closedCount += 1;
      },
    },
    {
      direct: (_addr, events): WireSocket => {
        directEvents = events;
        return {
          send: () => {},
          close: () => {
            directClosed += 1;
            // Simulate a socket that fires close synchronously when closed during fallback.
            events.close();
          },
        };
      },
      dial: (_profile, events): WireSocket => {
        relayEvents = events;
        return {
          send: (text) => {
            relaySent.push(text);
          },
          close: () => {
            relayClosed += 1;
          },
        };
      },
      fallbackMs: 25,
    },
  );

  // Wait for auto-mode fallback timer to fire.
  await new Promise((resolve) => {
    setTimeout(resolve, 60);
  });

  expect(directClosed).toBe(1);
  expect(relayEvents).toBeDefined();
  // Stale direct close during fallback must NOT invoke outer events.close()!
  expect(closedCount).toBe(0);

  // Late message/close from superseded direct socket must also be ignored.
  directEvents?.message("stale-direct");
  directEvents?.close();
  expect(received).toEqual([]);
  expect(closedCount).toBe(0);

  // Relay socket operates normally.
  relayEvents?.open();
  relayEvents?.message("from-relay");
  wrapper.send("to-relay");
  expect(openedCount).toBe(1);
  expect(received).toEqual(["from-relay"]);
  expect(relaySent).toEqual(["to-relay"]);

  // Closing wrapper closes the relay socket cleanly.
  wrapper.close();
  expect(relayClosed).toBe(1);
});

test("readOverWire reassembles multi-chunk base64 payloads, reports progress, and honors AbortSignal", async () => {
  const full = "hello-relay-chunked-download-1234567890";
  const part1 = full.slice(0, 16);
  const part2 = full.slice(16);
  const progress: number[] = [];

  const result = await readOverWire(
    {
      attachmentId: "att-1",
      readAttachment: async ({ offset = 0 }) => {
        if (offset === 0) {
          return {
            id: "att-1",
            name: "sample.txt",
            contentType: "text/plain",
            size: full.length,
            offset: 0,
            data: btoa(part1),
            done: false,
          };
        }
        return {
          id: "att-1",
          name: "sample.txt",
          contentType: "text/plain",
          size: full.length,
          offset: 16,
          data: btoa(part2),
          done: true,
        };
      },
    },
    (p) => {
      progress.push(p);
    },
  );

  expect(result.name).toBe("sample.txt");
  expect(result.contentType).toBe("text/plain");
  expect(new TextDecoder().decode(result.bytes)).toBe(full);
  expect(progress.length).toBe(2);
  expect(progress[1]).toBe(1);

  // Aborting after first chunk stops requesting remaining chunks and rejects.
  const controller = new AbortController();
  let calls = 0;
  let aborted = false;
  try {
    await readOverWire(
      {
        attachmentId: "att-1",
        readAttachment: async ({ offset = 0 }) => {
          calls += 1;
          if (offset === 0) {
            controller.abort();
            return {
              id: "att-1",
              name: "sample.txt",
              contentType: "text/plain",
              size: full.length,
              offset: 0,
              data: btoa(part1),
              done: false,
            };
          }
          return {
            id: "att-1",
            name: "sample.txt",
            contentType: "text/plain",
            size: full.length,
            offset: 16,
            data: btoa(part2),
            done: true,
          };
        },
      },
      undefined,
      controller.signal,
    );
  } catch (err) {
    aborted = err instanceof Error && err.name === "AbortError";
  }
  expect(aborted).toBe(true);
  expect(calls).toBe(1);
});

test("createUpgradeWatch restarts probe when relay mode or relay URL changes on the same origin", async () => {
  const offer = await makeValidOffer({ mode: "relay-only" });
  const built = await createRelayProfileFromOffer(offer, "Watch Test");

  let fetchCalls = 0;
  await withPatchedFetch(
    (async () => {
      fetchCalls += 1;
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    async () => {
      const watch = createUpgradeWatch(() => {});

      // Start in relay-only mode -> must NOT poll HTTP.
      watch.start(built);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(fetchCalls).toBe(0);

      // Switch to direct mode on the SAME origin -> address change must be detected and poll HTTP!
      const directSameOrigin: HostAddress = { origin: built.origin };
      watch.start(directSameOrigin);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(fetchCalls).toBe(1);

      // Switch back to relayed mode on the SAME origin -> must reset and stop HTTP polling.
      watch.start({
        ...built,
        relay: { ...built.relay, mode: "auto", url: "ws://192.168.1.99:8799" },
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(fetchCalls).toBe(1);

      watch.start(null);
    },
  );
});

test("openRelaySocket rotates expiring credentials and recovers a lost SSH pairing receipt with the same device key", async () => {
  const hostX = await generateX25519KeyPair();
  const hostEd = await generateEd25519KeyPair();
  const hostXSer = await exportKeyPair(hostX);
  const hostEdSer = await exportKeyPair(hostEd);
  const relayHostId = await deriveRelayHostId(hostXSer.publicKeyB64);

  const devPair = await generateEd25519KeyPair();
  const devSer = await exportKeyPair(devPair);
  const now = Date.now();
  const oldCurrentToken = "expiring-resume-token-1234567890";
  // Less than half of 30d remaining -> needsRotation(resumeBundle, now) is true!
  const initialProfile: RelayHostProfile = {
    url: "wss://relay.example.com",
    relayHostId,
    relayEpoch: 1,
    hostName: "studio",
    hostX25519PubB64: hostXSer.publicKeyB64,
    hostEd25519PubB64: hostEdSer.publicKeyB64,
    directOrigins: [],
    deviceId: "device_rot_1234",
    deviceEd25519PubB64: devSer.publicKeyB64,
    deviceEd25519PrivatePkcs8B64: devSer.privateKeyPkcs8B64,
    resumeBundle: {
      current: {
        token: oldCurrentToken,
        expiresAt: now + 5 * 24 * 60 * 60_000,
      },
    },
    mode: "relay-only",
  };

  const profileUpdates: RelayHostProfile[] = [];
  let rotatedTokenHash: string | undefined;
  const newExpiresAt = now + RELAY_LIMITS.resumeTtlMs;

  class FakeRelayWebSocket {
    static readonly OPEN = 1;
    binaryType = "arraybuffer";
    readyState = FakeRelayWebSocket.OPEN;
    readonly #listeners = new Map<string, Array<(ev: unknown) => void>>();
    #hostSession: E2eeSession | undefined;

    constructor(readonly url: string) {
      queueMicrotask(() => {
        this.#emit("open", {});
      });
    }

    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = this.#listeners.get(type) ?? [];
      list.push(fn);
      this.#listeners.set(type, list);
    }

    #emit(type: string, ev: unknown) {
      for (const fn of this.#listeners.get(type) ?? []) {
        fn(ev);
      }
    }

    send(data: string | Uint8Array) {
      void this.#handleClientSend(data);
    }

    close() {
      this.readyState = 3;
      this.#emit("close", { code: 1000 });
    }

    async #handleClientSend(data: string | Uint8Array) {
      if (typeof data === "string") {
        const frame = JSON.parse(data) as RelayClientAuthFrame;
        expect(frame.credential).toBe(
          this.url.startsWith("ws://localhost/")
            ? "local-grant"
            : oldCurrentToken,
        );
        const hostEph = await generateX25519KeyPair();
        const e2eeReady: E2eeReady = {
          v: E2EE_VERSION,
          sessionIdB64: randomTokenB64Url(32),
          hostEphemeralPubB64: (await exportKeyPair(hostEph)).publicKeyB64,
          hostNonceB64: randomTokenB64Url(32),
        };
        this.#hostSession = await E2eeSession.forHost({
          relayHostId,
          hostX25519PubB64: hostXSer.publicKeyB64,
          hostStaticPrivateKey: hostX.privateKey,
          hostEphemeralPrivateKey: hostEph.privateKey,
          hello: frame.e2eeHello,
          ready: e2eeReady,
        });
        const hello: RelayClientHelloFrame = {
          type: "relay-hello",
          ok: true,
          connId: "conn-rot-1",
          credentialKind: "resume",
          acceptedAs: "current",
          resumeExpiresAt: expectPresent(initialProfile.resumeBundle.current)
            .expiresAt,
          relayEpoch: 1,
          e2eeReady,
        };
        this.#emit("message", { data: JSON.stringify(hello) });
        return;
      }

      const session = expectPresent(this.#hostSession);
      const dec = await session.decrypt(data);
      const text = session.decodeText(dec);
      if (dec.payloadType === E2eePayloadType.AuthJson) {
        const msg = JSON.parse(text) as E2eeControlPayload;
        if (msg.type === "e2ee-auth") {
          const auth = msg as E2eeAuth;
          expect(auth.mode).toBe("device");
          const pub = await importEd25519PublicKey(devSer.publicKeyB64);
          expect(
            await verifyEd25519(
              pub,
              auth.signatureB64,
              buildDeviceAuthMessage(
                session.transcriptHashB64,
                auth.deviceId,
                "device",
              ),
            ),
          ).toBe(true);
          const hostSig = await signEd25519(
            hostEd.privateKey,
            `yuki-host-auth-v1\n${session.transcriptHashB64}\n${auth.deviceId}`,
          );
          const reply: E2eeAuthenticated = {
            type: "e2ee-authenticated",
            v: E2EE_VERSION,
            transcriptHashB64: session.transcriptHashB64,
            deviceId: auth.deviceId,
            hostEd25519PubB64: hostEdSer.publicKeyB64,
            hostSignatureB64: hostSig,
          };
          const sealed = await session.encrypt(
            E2eePayloadType.AuthJson,
            JSON.stringify(reply),
          );
          this.#emit("message", { data: sealed.buffer });
          return;
        }
        if (msg.type === "e2ee-rotate-credential") {
          rotatedTokenHash = msg.resumeTokenHash;
          const sealed = await session.encrypt(
            E2eePayloadType.AuthJson,
            JSON.stringify({
              type: "e2ee-rotate-credential-result",
              reqId: msg.reqId,
              ok: true,
              committed: true,
              expiresAt: newExpiresAt,
            } satisfies E2eeControlPayload),
          );
          this.#emit("message", { data: sealed.buffer });
        }
      }
    }
  }

  await withPatchedWebSocket(FakeRelayWebSocket, async () => {
    let opened = false;
    const sock = openRelaySocket(
      initialProfile,
      {
        open: () => {
          opened = true;
        },
        message: () => {},
        close: () => {},
      },
      {
        onProfileChange: (next) => {
          profileUpdates.push(next);
        },
      },
    );

    const deadline = Date.now() + 2000;
    while (profileUpdates.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    sock.close();

    expect(opened).toBe(true);
    // Update 1 persists `pending` BEFORE sending rotation RPC; Update 2 commits rotated `current` + `grace`.
    expect(profileUpdates.length).toBe(2);
    expect(profileUpdates[0]?.resumeBundle.pending).toBeDefined();
    const committed = expectPresent(profileUpdates[1]);
    expect(committed.resumeBundle.pending).toBeUndefined();
    expect(committed.resumeBundle.current?.expiresAt).toBe(newExpiresAt);
    expect(committed.resumeBundle.current?.token).not.toBe(oldCurrentToken);
    expect(
      await sha256B64Url(expectPresent(committed.resumeBundle.current).token),
    ).toBe(rotatedTokenHash);
    expect(committed.resumeBundle.grace?.token).toBe(oldCurrentToken);

    // Lose the initial SSH receipt after registration. The fake Host above
    // verifies a device signature and rejects a second pairing attempt.
    const pending = { reqId: "lost", token: "pending", createdAt: now };
    const unconfirmed = {
      ...initialProfile,
      pair: {
        pairNonce: "spent",
        inviteToken: "",
        inviteExpiresAt: now - 1,
        deviceName: "desktop",
      },
      resumeBundle: { pending },
    };
    const recovered: RelayHostProfile[] = [];
    await new Promise<void>((resolve, reject) => {
      const ssh = openRelaySocket(
        unconfirmed,
        {
          open() {
            resolve();
            ssh.close();
          },
          message() {},
          close() {
            reject(new Error("SSH recovery failed"));
          },
        },
        {
          tunnel: { url: "ws://localhost/devbox/one", ticket: "local-grant" },
          onProfileChange(next) {
            recovered.push(next);
          },
        },
      );
    });
    expect(recovered).toEqual([
      { ...initialProfile, resumeBundle: { pending } },
    ]);
  });
});

test("createUpgradeWatch rejects malformed details before reporting a completed restart", async () => {
  const offer = await makeValidOffer({ mode: "relay-only", directOrigins: [] });
  const address = await createRelayProfileFromOffer(offer, "Upgrade details");
  const status = {
    id: "watched",
    state: "done",
    phase: "verifying",
    from: "1111111",
    to: "2222222",
    startedAt: 1000,
    log: ["installed"],
  };
  for (const invalid of [
    { log: [null] },
    { busy: [{ kind: "task", name: "one", number: "1" }] },
    { busy: [null] },
    { finishedAt: false },
    { error: { message: "failed" } },
  ]) {
    let finished = 0;
    const reply = Promise.resolve({ status: { ...status, ...invalid } });
    const watch = createUpgradeWatch(
      () => {
        finished += 1;
      },
      async () => {
        const response = await reply;
        return response;
      },
    );
    try {
      watch.start(address);
      watch.follow(status.id);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(watch.status()).toBe(undefined);
      expect(watch.outcome()).toBe(undefined);
      expect(finished).toBe(0);
    } finally {
      watch.start(null);
    }
  }
});

test("createUpgradeWatch polls upgrade.status over Wire for relayed hosts and diagnose distinguishes ok/not-yuki/unreachable", async () => {
  const offer = await makeValidOffer({ mode: "relay-only", directOrigins: [] });
  const built = await createRelayProfileFromOffer(offer, "Wire Upgrade Test");

  let fetchCalls = 0;
  let relayUpMode: "ok" | "wrong" | "down" = "ok";
  await withPatchedFetch(
    (async () => {
      fetchCalls += 1;
      if (relayUpMode === "down") {
        throw new Error("network down");
      }
      if (relayUpMode === "wrong") {
        return new Response("<html>not yuki</html>", { status: 200 });
      }
      return new Response("ok\n", { status: 200 });
    }) as typeof fetch,
    async () => {
      expect(await diagnose(built)).toBe("lost");
      relayUpMode = "wrong";
      expect(await diagnose(built)).toBe("not-yuki");
      relayUpMode = "down";
      expect(await diagnose(built)).toBe("address");

      const httpCallsBeforeWatch = fetchCalls;
      let finishedCount = 0;
      const wireStatuses: Array<
        | {
            status: {
              id: string;
              state: "running" | "done";
              phase: "restarting" | "verifying";
              from: string;
              to: string;
              startedAt: number;
              log: string[];
            } | null;
          }
        | "unavailable"
      > = [
        {
          status: {
            id: "upg-relay-1",
            state: "running",
            phase: "restarting",
            from: "1111111",
            to: "2222222",
            startedAt: 1000,
            log: ["restarting over relay"],
          },
        },
        "unavailable",
        {
          status: {
            id: "upg-relay-1",
            state: "done",
            phase: "verifying",
            from: "1111111",
            to: "2222222",
            startedAt: 1000,
            log: ["done over relay"],
          },
        },
      ];

      const watch = createUpgradeWatch(
        () => {
          finishedCount += 1;
        },
        async () => wireStatuses.shift() ?? { status: null },
      );

      watch.start(built);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(fetchCalls).toBe(httpCallsBeforeWatch);
      expect(watch.status()?.id).toBe("upg-relay-1");
      expect(watch.status()?.state).toBe("running");
      expect(watch.unreachable()).toBe(false);

      // Host goes down mid-restart -> unreachable becomes true while keeping running status.
      watch.refresh();
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(watch.unreachable()).toBe(true);
      expect(watch.status()?.state).toBe("running");

      // Host reconnects and reports done -> unreachable clears, onFinished fires, outcome is set.
      watch.refresh();
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(watch.unreachable()).toBe(false);
      expect(watch.status()?.state).toBe("done");
      expect(watch.outcome()?.id).toBe("upg-relay-1");
      expect(finishedCount).toBe(1);

      watch.start(null);
    },
  );
});

test("Devbox redirects once on network refusal and ignores late SSH events, never on authentication or after attach", async () => {
  const {
    relay: { pair: _pair, ...profile },
  } = await createRelayProfileFromOffer(await makeValidOffer());
  const tunnel = { ticket: "local-only", url: "ws://localhost/devbox/one" };
  for (const [code, attached, redirect, reason, issue] of [
    [4410, false, true, "", undefined],
    [4401, false, false, "ssh_auth", "ssh"],
    [4401, false, false, "ssh_timeout", undefined],
    [4401, false, false, "unknown_credential", "denied"],
    [4401, false, false, "host_key_mismatch", "identity"],
    [4401, false, false, "invite_cooldown", undefined],
    [4401, false, false, "credential_expired", "expired"],
    [4401, true, false, "device_revoked", "denied"],
    [4410, true, false, "", undefined],
  ] as const) {
    const calls: string[] = [];
    const issues: string[] = [];
    const attempts: WireSocketEvents[] = [];
    const codes: ((value: number | null, reason: string) => void)[] = [];
    const socket = openPairedSocket(
      { origin: "https://fixture.invalid", relay: profile, tunnel },
      {
        open() {
          calls.push("open");
        },
        message(value) {
          calls.push(value);
        },
        close() {
          calls.push("close");
        },
      },
      {
        direct() {
          throw new Error("unexpected LAN attempt");
        },
        onIssue(value) {
          issues.push(value);
        },
        dial: (_profile, events, options) => {
          attempts.push(events);
          if (options?.onCloseCode) {
            codes.push(options.onCloseCode);
          }
          const target = options?.tunnel ? "ssh" : "relay";
          calls.push(target);
          return {
            send(text) {
              calls.push(target + text);
            },
            close() {},
          };
        },
      },
    );
    const ssh = expectPresent(attempts[0]);
    if (attached) {
      ssh.open();
    }
    expectPresent(codes[0])(code, reason);
    ssh.close();
    expectPresent(codes[0])(4401, "device_revoked");
    expect(issues).toEqual(issue ? [issue] : []);
    ssh.message("late");
    ssh.close();
    if (redirect) {
      expectPresent(attempts[1]).open();
      socket.send("write");
      expect(calls).toEqual(["ssh", "relay", "open", "relaywrite"]);
    } else {
      expect(calls).toEqual(
        attached ? ["ssh", "open", "close"] : ["ssh", "close"],
      );
    }
    socket.close();
  }
});

test("a rejected current credential still permits a grace retry", async () => {
  const {
    relay: { pair: _pair, ...base },
  } = await createRelayProfileFromOffer(await makeValidOffer());
  const expiresAt = Date.now() + 600_000;
  const profile = {
    ...base,
    resumeBundle: {
      current: { token: "current", expiresAt },
      grace: { token: "grace", expiresAt },
    },
  };
  const { DelayedSocket, listening } = delayedCloseSocket();
  await withPatchedWebSocket(DelayedSocket, async () => {
    const reasons: string[] = [];
    openRelaySocket(
      profile,
      { open() {}, message() {}, close() {} },
      {
        onCloseCode: (_code, reason) => {
          reasons.push(reason);
        },
      },
    );
    const closed = await listening;
    closed({ code: 4401, reason: "unknown_credential" });
    expect(selectDialCredential(profile)?.candidateKind).toBe("grace");
    expect(reasons).toEqual(["retry_credential"]);
  });
});

test("unconfirmed SSH pairing tries the stored identity before spending the nonce again", async () => {
  const { relay } = await createRelayProfileFromOffer(await makeValidOffer());
  const profile = {
    ...relay,
    resumeBundle: beginRotation(
      {},
      { reqId: "req", token: "pending", createdAt: Date.now() },
    ),
  };
  for (const reason of ["device_revoked", "unknown_direct_device"]) {
    const { DelayedSocket, listening } = delayedCloseSocket();
    const updates: RelayHostProfile[] = [];
    await withPatchedWebSocket(DelayedSocket, async () => {
      openRelaySocket(
        profile,
        { open() {}, message() {}, close() {} },
        {
          tunnel: { ticket: "ticket", url: "ws://localhost/devbox/one" },
          onProfileChange: (next) => {
            updates.push(next);
          },
        },
      );
      const closed = await listening;
      closed({ code: 4401, reason });
    });
    expect(updates.length).toBe(reason === "device_revoked" ? 0 : 1);
    if (reason === "unknown_direct_device") {
      const next = expectPresent(updates[0]);
      expect(next.deviceId).toBe(profile.deviceId);
      expect(next.resumeBundle.pending).toBeUndefined();
      expect(next.pair).toEqual(profile.pair);
    }
  }
});
