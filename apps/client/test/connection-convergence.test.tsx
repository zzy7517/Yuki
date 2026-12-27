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

const fixture = "./fixtures/connection-convergence.tsx";

async function makeOffer(): Promise<PairingOfferV2> {
  const xSer = await exportKeyPair(await generateX25519KeyPair());
  const edSer = await exportKeyPair(await generateEd25519KeyPair());
  return {
    v: 2,
    relayHostId: await deriveRelayHostId(xSer.publicKeyB64),
    hostName: "studio",
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
    directOrigins: [],
    pairNonce: "pair-nonce-mobile-scan",
    expiresAt: Date.now() + 600_000,
    relay: {
      url: "wss://relay.example.com/yuki",
      relayEpoch: 1,
      inviteToken: "invite-mobile-scan",
      inviteExpiresAt: Date.now() + 600_000,
    },
    mode: "relay-only",
  };
}

test("desktop local-only mode hides remote host selection and offers only local retry on startup failure", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
    storage: {
      localError: "The packaged Yuki host is missing.",
    },
  });

  await app.waitFor("text:Yuki couldn't start the host");
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Yuki couldn't start the host",
  );
  expect(app.shows("text:The packaged Yuki host is missing.")).toBe(true);
  expect(app.shows("label:Retry")).toBe(true);
  expect(app.shows("label:Change connection")).toBe(false);
  expect(app.shows("text:Where should the host run?")).toBe(false);
  expect(app.shows("label:Connect to an existing host")).toBe(false);
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);

  await app.press("label:Retry");
  await app.waitFor("text:retries:1");
  expect(app.shows("text:retries:1")).toBe(true);
  expect(app.shows("text:The packaged Yuki host is missing.")).toBe(false);
  expect(app.enabled("label:Retry")).toBe(false);
});

test("desktop bootstrap diagnostics keep the module error and retry reachable on short windows", async () => {
  const detail = `Error [ERR_MODULE_NOT_FOUND]: Cannot find module ${"/long/path".repeat(
    80,
  )}/host/src/store`;
  const app = await open(fixture, {
    width: 860,
    height: 440,
    locale: "en-US",
    platform: "macos",
    storage: { localError: detail },
  });
  await app.waitFor("text:Yuki couldn't start the host");
  expect(
    app.shows("text:The bundled host couldn't find a required module."),
  ).toBe(true);
  expect(app.shows("label:Details")).toBe(true);
  expect(app.texts()).toContain(detail);
  await app.press("label:Details");
  expect(app.texts()).not.toContain(detail);
  await app.press("label:Retry");
  await app.waitFor("text:retries:1");
});

test("desktop reconnecting banner hides Change host when host switching is disabled", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
    storage: { view: "banner" },
  });

  await app.waitFor("text:/reconnecting/i");
  expect(app.shows("label:Change host")).toBe(false);
});

test("desktop local-only mode never shows remote host options while starting", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
  });

  await app.waitFor("text:Starting Yuki on this computer");
  expect(app.count("role:dialog")).toBe(1);
  expect(app.shows("text:Where should the host run?")).toBe(false);
  expect(app.shows("label:Connect to an existing host")).toBe(false);
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);
});

test("mobile phone opens directly to QR scan pairing without manual address or token fields", async () => {
  const offer = await makeOffer();
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
  });

  await app.waitFor("label:Scan the code on your computer");
  expect(app.count("role:dialog")).toBe(0);
  expect(app.shows("label:Paste pairing link")).toBe(true);
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);

  // Opening the paste-link fallback accepts only valid yuki://pair?v=2 offers, not raw IPs.
  await app.press("label:Paste pairing link");
  await app.waitFor("label:Pairing link");
  expect(app.shows("label:Host token")).toBe(false);

  await app.type("label:Pairing link", "192.168.1.50:8788");
  await app.press("label:Connect");
  await app.waitFor("text:That isn't a Yuki connect code.");
  expect(app.shows("text:connected:none")).toBe(true);

  await app.clear("label:Pairing link");
  await app.type(
    "label:Pairing link",
    encodePairingOffer({ ...offer, expiresAt: 1 }),
  );
  await app.press("label:Connect");
  await app.waitFor(
    "text:Pairing expired. Generate a new code on your computer",
  );
  expect(app.shows("text:connected:none")).toBe(true);

  await app.clear("label:Pairing link");
  await app.type("label:Pairing link", encodePairingOffer(offer));
  await app.press("label:Connect");
  await app.waitFor(String.raw`text:/relay:wss:\/\/relay\.example\.com\/yuki/`);
  expect(
    app.shows(String.raw`text:/relay:wss:\/\/relay\.example\.com\/yuki/`),
  ).toBe(true);
});

test("mobile tablet pairs via QR scan or pairing link without manual address or token fields", async () => {
  const offer = await makeOffer();
  const app = await open(fixture, {
    width: 1024,
    height: 768,
    locale: "en-US",
    platform: "android",
  });

  await app.waitFor("label:Scan the code on your computer");
  expect(app.count("role:dialog")).toBe(1);
  expect(app.shows("label:Paste pairing link")).toBe(true);
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);

  await app.press("label:Paste pairing link");
  await app.waitFor("label:Pairing link");
  await app.type("label:Pairing link", encodePairingOffer(offer));
  await app.press("label:Connect");
  await app.waitFor(String.raw`text:/relay:wss:\/\/relay\.example\.com\/yuki/`);
  expect(
    app.shows(String.raw`text:/relay:wss:\/\/relay\.example\.com\/yuki/`),
  ).toBe(true);
});

test("mobile lost connection returns to direct QR scan screen on Scan another host", async () => {
  const initial = await createRelayProfileFromOffer(
    await makeOffer(),
    "Mobile Test",
  );
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
    storage: {
      initial: JSON.stringify(initial),
      paused: "1",
    },
  });

  await app.waitFor("label:Scan another host");
  expect(app.shows("label:Retry")).toBe(true);
  await app.press("label:Scan another host");
  await app.waitFor("label:Scan the code on your computer");
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);
});

test("wide iPad diagnoses pre-failed relay connection and offers Retry, Scan, and Paste without manual host fields", async () => {
  const initial = await createRelayProfileFromOffer(
    await makeOffer(),
    "Wide iPad",
  );
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
    platform: "ios",
    storage: {
      initial: JSON.stringify(initial),
      preFailed: "1",
    },
    network: {
      "https://relay.example.com/up": () => ({ error: "network unreachable" }),
    },
  });

  await app.waitFor("text:Can't reach this host");
  expect(app.shows("label:Retry")).toBe(true);
  expect(app.shows("label:Scan the code on your computer")).toBe(true);
  expect(app.shows("label:Paste pairing link")).toBe(true);
  expect(app.shows("label:Host address")).toBe(false);
  expect(app.shows("label:Host token")).toBe(false);
});

test("tablet pairing leaves the full screen to the scanner", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 768,
    locale: "en-US",
    platform: "android",
  });
  await app.waitFor("label:Scan the code on your computer");
  expect(app.count("role:dialog")).toBe(1);
  await app.press("label:Scan the code on your computer");
  expect(app.count("role:dialog")).toBe(0);
});

test("Web retries its site without a host picker or manual credentials", async () => {
  const origin = "https://yuki.example.com";
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { initial: JSON.stringify({ origin }), preFailed: "1" },
    network: {
      [`${origin}/up`]: () => ({ error: "network unreachable" }),
    },
  });
  await app.waitFor("text:Can't reach this address");
  expect(app.shows("label:Change connection")).toBe(false);
  expect(app.shows("label:Connect to an existing host")).toBe(false);
  expect(app.shows("label:Host address")).toBe(false);
  await app.press("label:Retry");
  await app.waitFor(`text:connected:${origin}|relay:none`);
});

test("Web keeps the original site for retry after a 401 clears the socket", async () => {
  const origin = "https://yuki.example.com";
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
    storage: { initial: JSON.stringify({ origin }), preFailed: "1" },
    network: {
      [`${origin}/up`]: () => ({ status: 200, body: "ok" }),
      [`${origin}/ws`]: () => ({ status: 401, body: "" }),
    },
  });
  await app.waitFor("text:This site requires authorization");
  expect(
    app.shows("text:Open the link shown when the host started, then retry."),
  ).toBe(true);
  expect(app.count("role:dialog")).toBe(1);
  expect(app.shows("label:Host token")).toBe(false);
  await app.press("label:Retry");
  await app.waitFor(`text:connected:${origin}|relay:none`);
});

test("the mobile app can pair after reading a malformed saved relay without replacing it", async () => {
  const damaged = JSON.stringify({
    origin: "https://missing.relay.yuki.invalid",
    relay: { resumeBundle: null },
  });
  const app = await open("../App.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
    storage: { "yuki.host": damaged },
  });
  await app.waitFor("label:Scan the code on your computer");
  expect(app.shows("id:app-safe-area")).toBe(true);
  expect(app.storage()["yuki.host"]).toBe(damaged);
});
