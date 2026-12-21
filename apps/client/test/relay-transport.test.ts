import { expect, test } from "nsh/test";
import {
  encodePairingOffer,
  parsePairingOffer,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import {
  createRelayProfileFromOffer,
  readAttachmentOverWire,
} from "../src/services/relay-transport";
import { pairingQrDataUrl } from "../src/pages/settings/machines/relay-panel";

test("pairingQrDataUrl encodes a v2 pairing URI as a scannable data URL and rejects legacy connect links", () => {
  const offer: PairingOfferV2 = {
    v: 2,
    relayHostId: "host1234abcd5678",
    hostName: "studio",
    hostX25519PubB64: "xpub-placeholder",
    hostEd25519PubB64: "epub-placeholder",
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
  };
  const uri = encodePairingOffer(offer);
  const dataUrl = pairingQrDataUrl(uri);
  expect(dataUrl.startsWith("data:image/gif;base64,")).toBe(true);
  expect(dataUrl.length).toBeGreaterThan(200);
  expect(
    parsePairingOffer("yuki://connect?address=http://127.0.0.1:8788&token=abc"),
  ).toBeUndefined();
});

test("createRelayProfileFromOffer generates device Ed25519 keys and pending resume credential", async () => {
  const offer: PairingOfferV2 = {
    v: 2,
    relayHostId: "host1234abcd5678",
    hostName: "studio",
    hostX25519PubB64: "xpub-placeholder",
    hostEd25519PubB64: "epub-placeholder",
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
  };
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
});

test("readAttachmentOverWire reassembles multi-chunk base64 payloads and reports progress", async () => {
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
});
