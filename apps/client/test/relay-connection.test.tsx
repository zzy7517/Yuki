import { expect, open, test } from "nsh/test";
import {
  deriveRelayHostId,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import { createRelayProfileFromOffer } from "../src/services/relay-transport";

const fixture = "./fixtures/relay-connection.tsx";

async function makeInitialRelayAddress() {
  const xSer = await exportKeyPair(await generateX25519KeyPair());
  const edSer = await exportKeyPair(await generateEd25519KeyPair());
  const offer: PairingOfferV2 = {
    v: 2,
    relayHostId: await deriveRelayHostId(xSer.publicKeyB64),
    hostName: "studio",
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
    directOrigins: ["http://192.168.1.20:8788"],
    pairNonce: "pair-nonce-deep-link",
    expiresAt: Date.now() + 600_000,
    relay: {
      url: "ws://192.168.1.20:8799",
      relayEpoch: 1,
      inviteToken: "invite-deep-link",
      inviteExpiresAt: Date.now() + 600_000,
    },
    mode: "relay-only",
  };
  return await createRelayProfileFromOffer(offer, "DeepLink Phone");
}

test("Connection preserves initial relay profile on Connect and clears it when user edits the address", async () => {
  const initial = await makeInitialRelayAddress();

  // Case 1: Deep link initial address keeps relay profile when clicking Connect.
  const app1 = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
    storage: { initial: JSON.stringify(initial) },
  });
  await app1.waitFor("label:Connect");
  await app1.press("label:Connect");
  await app1.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );
  expect(
    app1.shows(`text:connected:${initial.origin}|relay:${initial.relay.url}`),
  ).toBe(true);

  // Case 2: Editing the address field clears pendingRelay so Connect does not reuse the old relay profile.
  const app2 = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
    storage: { initial: JSON.stringify(initial) },
  });
  await app2.waitFor("label:Connect");
  await app2.clear("label:Host address");
  await app2.type("label:Host address", "192.168.1.50:8788");
  await app2.press("label:Connect");
  await app2.waitFor("text:connected:http://192.168.1.50:8788|relay:none");
  expect(app2.shows("text:connected:http://192.168.1.50:8788|relay:none")).toBe(
    true,
  );
});
