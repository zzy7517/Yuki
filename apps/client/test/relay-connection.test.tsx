import { expect, open, test } from "nsh/test";
import {
  deriveRelayHostId,
  encodePairingOffer,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import { createRelayProfileFromOffer } from "../src/services/relay-transport";

const fixture = "./fixtures/relay-connection.tsx";

async function makeOffer(
  overrides: Partial<PairingOfferV2> = {},
): Promise<PairingOfferV2> {
  const xSer = await exportKeyPair(await generateX25519KeyPair());
  const edSer = await exportKeyPair(await generateEd25519KeyPair());
  return {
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
    ...overrides,
  };
}

test("Connection preserves initial relay profile on Connect and clears it when user edits the address", async () => {
  const initial = await createRelayProfileFromOffer(
    await makeOffer(),
    "DeepLink Phone",
  );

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

test("Connection hides .relay.yuki.invalid for relay-only offers, retries safely, and auto-recovers lost Relay connections once /up returns ok", async () => {
  const offer = await makeOffer({
    hostName: "studio-relay",
    directOrigins: [],
    relay: {
      url: "wss://relay.example.com/yuki",
      relayEpoch: 1,
      inviteToken: "invite-no-direct",
      inviteExpiresAt: Date.now() + 600_000,
    },
  });
  const initial = await createRelayProfileFromOffer(offer, "Mobile Test");

  // Placeholder .relay.yuki.invalid is replaced by hostName in the form and reconnects without addressFrom failing.
  const app1 = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
    storage: { initial: JSON.stringify(initial) },
  });
  await app1.waitFor("label:Connect");
  expect(app1.texts().join("\n")).not.toContain(".relay.yuki.invalid");
  await app1.press("label:Connect");
  await app1.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );

  // Pasting a yuki://pair?v=2 URI also populates friendly draft and preserves origin on retry.
  const appPaste = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
  });
  await appPaste.waitFor("label:Connect to an existing host");
  await appPaste.press("label:Connect to an existing host");
  await appPaste.type("label:Host address", encodePairingOffer(offer));
  await appPaste.press("label:Connect");
  await appPaste.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );
  const nonDebugTexts = appPaste
    .texts()
    .filter((line) => !line.startsWith("connected:"));
  expect(nonDebugTexts.join("\n")).not.toContain(".relay.yuki.invalid");
  // Clicking Connect again (e.g. manual retry after paste/scan) reuses preserved origin without addressFrom throwing.
  await appPaste.press("label:Connect");
  await appPaste.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );

  // Lost Relay connection auto-recovers on the 5s poll as soon as Relay /up answers 200 "ok".
  let relayHealthy = false;
  const appLost = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
    clock: {},
    storage: { initial: JSON.stringify(initial), paused: "1" },
    network: {
      "https://relay.example.com/up": () =>
        relayHealthy
          ? { status: 200, body: "ok\n" }
          : { error: "network unreachable" },
    },
  });
  await appLost.waitFor("text:studio-relay");
  expect(appLost.texts().join("\n")).not.toContain(".relay.yuki.invalid");

  // First 5s poll while Relay is down stays on the lost screen.
  await appLost.clock!.runFor(5_100);
  expect(appLost.shows("text:connected:none")).toBe(true);

  // Once Relay /up returns "ok", the next 5s poll automatically triggers onConnect(initial).
  relayHealthy = true;
  await appLost.clock!.runFor(5_100);
  await appLost.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );
});
