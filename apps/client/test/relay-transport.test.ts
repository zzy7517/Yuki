import type { WireSocket, WireSocketEvents } from "@yuki/client-contracts/wire";
import { expect, test } from "nsh/test";
import {
  deriveRelayHostId,
  discardRejectedPending,
  encodePairingOffer,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  parsePairingOffer,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import { openAutoRelaySocket, type HostAddress } from "../src/services/host";
import {
  createRelayProfileFromOffer,
  readAttachmentOverWire,
  selectDialCredential,
} from "../src/services/relay-transport";
import { createUpgradeWatch } from "../src/services/upgrade-watch";
import { pairingQrDataUrl } from "../src/pages/settings/machines/relay-panel";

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

test("createRelayProfileFromOffer verifies relayHostId derivation and generates device keys + pending credential", async () => {
  const offer = await makeValidOffer();
  const parsed = parsePairingOffer(encodePairingOffer(offer));
  expect(parsed).toEqual(offer);

  const built = await createRelayProfileFromOffer(offer, "iPhone Test");
  expect(built.origin).toBe("http://192.168.1.20:8788");
  expect(built.relay.relayHostId).toBe(offer.relayHostId);
  expect(built.relay.mode).toBe("relay-only");
  expect(built.relay.deviceId.length).toBeGreaterThan(8);
  expect(built.relay.deviceEd25519PubB64.length).toBeGreaterThan(20);
  expect(built.relay.resumeBundle.pending?.token.length).toBeGreaterThan(20);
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

test("selectDialCredential tries pending resume first during pairing recovery, then falls back to invite", async () => {
  const offer = await makeValidOffer();
  const built = await createRelayProfileFromOffer(offer, "iPhone Test");

  // With both pair and pending present, selectDialCredential must try pending first.
  const first = selectDialCredential(built.relay);
  expect(first?.candidateKind).toBe("pending");
  expect(first?.mode).toBe("device");
  expect(first?.credential).toBe(built.relay.resumeBundle.pending?.token);

  // After a rejected pending is discarded, selectDialCredential falls back to invite.
  const afterDiscard = {
    ...built.relay,
    resumeBundle: discardRejectedPending(built.relay.resumeBundle),
  };
  const second = selectDialCredential(afterDiscard);
  expect(second?.candidateKind).toBe("invite");
  expect(second?.mode).toBe("pair");
  expect(second?.credential).toBe(offer.relay.inviteToken);
});

test("openAutoRelaySocket suppresses stale direct socket close/message on fallback without leaking relay socket", async () => {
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

  const wrapper = openAutoRelaySocket(
    built,
    built.relay,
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
    (_addr, events): WireSocket => {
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
    (_profile, events): WireSocket => {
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
    25,
  );

  // Wait for auto-mode fallback timer to fire.
  await new Promise((r) => setTimeout(r, 60));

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

test("readAttachmentOverWire reassembles multi-chunk base64 payloads, reports progress, and honors AbortSignal", async () => {
  const full = "hello-relay-chunked-download-1234567890";
  const part1 = full.slice(0, 16);
  const part2 = full.slice(16);
  const progress: number[] = [];

  const result = await readAttachmentOverWire(
    async ({ offset = 0 }) => {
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
    "att-1",
    (p) => progress.push(p),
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
    await readAttachmentOverWire(
      async ({ offset = 0 }) => {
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
      "att-1",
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

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const watch = createUpgradeWatch(() => {});

    // Start in relay-only mode -> must NOT poll HTTP.
    watch.start(built);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchCalls).toBe(0);

    // Switch to direct mode on the SAME origin -> address change must be detected and poll HTTP!
    const directSameOrigin: HostAddress = { origin: built.origin };
    watch.start(directSameOrigin);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchCalls).toBe(1);

    // Switch back to relayed mode on the SAME origin -> must reset and stop HTTP polling.
    watch.start({
      ...built,
      relay: { ...built.relay, mode: "auto", url: "ws://192.168.1.99:8799" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchCalls).toBe(1);

    watch.start(null);
  } finally {
    globalThis.fetch = origFetch;
  }
});
