import { expectPresent } from "../../../test/expect-present";
import { expect, open } from "nsh/test";
import { test } from "./async-test";
import {
  deriveRelayHostId,
  encodePairingOffer,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import { createPairingInput } from "../src/pages/connection/pairing-input";
import type { HostAddress } from "../src/services/host";
import { createRelayProfileFromOffer } from "../src/services/relay-transport";

const fixture = "./fixtures/connection-convergence.tsx";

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

test("after an invalid scan, the next code connects to the Devbox in the invitation", async () => {
  const offer = await makeOffer({ hostName: "devbox", directOrigins: [] });
  const address = await new Promise<HostAddress>((resolve) => {
    const input = createPairingInput(resolve);
    input.scan();
    input.code("unrelated QR");
    expect(input.scanned()).toBe(false);
    expect(input.scanFailure()).toBe("invalid");
    input.scan();
    expect(input.scanFailure()).toBe(undefined);
    input.code(encodePairingOffer(offer));
  });
  expect(address.relay?.relayHostId).toBe(offer.relayHostId);
  expect(address.relay?.url).toBe(offer.relay.url);
});

test("an expired saved relay profile asks for a fresh code instead of retrying a dead address", async () => {
  const built = await createRelayProfileFromOffer(await makeOffer());
  const initial = {
    origin: built.origin,
    relay: {
      ...built.relay,
      pair: undefined,
      resumeBundle: { current: { token: "expired", expiresAt: 1 } },
    },
  };
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "zh-CN",
    platform: "android",
    storage: { initial: JSON.stringify(initial), preFailed: "1" },
  });
  await app.waitFor("text:配对已过期，请在电脑上生成新的二维码");
  expect(app.shows("label:重试")).toBe(false);
  expect(app.enabled("label:扫描电脑上的二维码")).toBe(true);
  expect(app.shows("text:connected:none")).toBe(true);
});

test("Retry preserves the mobile pairing profile including its direct origin", async () => {
  const initial = await createRelayProfileFromOffer(
    await makeOffer(),
    "DeepLink Phone",
  );
  const app = await open(fixture, {
    width: 1024,
    height: 768,
    locale: "en-US",
    platform: "android",
    storage: { initial: JSON.stringify(initial), paused: "1" },
  });
  await app.waitFor("label:Retry");
  expect(app.shows("label:Host address")).toBe(false);
  await app.press("label:Retry");
  await app.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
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

  const app1 = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "android",
    storage: { initial: JSON.stringify(initial), paused: "1" },
  });
  await app1.waitFor("label:Retry");
  expect(app1.texts().join("\n")).not.toContain(".relay.yuki.invalid");
  await app1.press("label:Retry");
  await app1.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );

  const appPaste = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "android",
  });
  await appPaste.waitFor("label:Paste pairing link");
  await appPaste.press("label:Paste pairing link");
  await appPaste.type("label:Pairing link", encodePairingOffer(offer));
  await appPaste.press("label:Connect");
  await appPaste.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );
  const nonDebugTexts = appPaste
    .texts()
    .filter((line) => !line.startsWith("connected:"));
  expect(nonDebugTexts.join("\n")).not.toContain(".relay.yuki.invalid");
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
  await expectPresent(appLost.clock).runFor(5100);
  expect(appLost.shows("text:connected:none")).toBe(true);

  // Once Relay /up returns "ok", the next 5s poll automatically triggers onConnect(initial).
  relayHealthy = true;
  await expectPresent(appLost.clock).runFor(5100);
  await appLost.waitFor(
    `text:connected:${initial.origin}|relay:${initial.relay.url}`,
  );
});

test("desktop Retry reconnects the selected host instead of booting the local service", async () => {
  const initial = await createRelayProfileFromOffer(
    await makeOffer({ directOrigins: [] }),
  );
  const app = await open(fixture, {
    width: 1200,
    height: 820,
    locale: "en-US",
    platform: "macos",
    storage: { initial: JSON.stringify(initial), paused: "1" },
  });
  await app.press("label:Retry");
  expect(app.shows("text:retries:0")).toBe(true);
  expect(
    app.shows(`text:connected:${initial.origin}|relay:${initial.relay.url}`),
  ).toBe(true);
});

for (const platform of ["android", "ios", "macos", "web"] as const) {
  test(`${platform} only offers stored hosts in a trusted context`, async () => {
    const { initial, other, profile, origin } = await storedHosts();
    const app = await open(fixture, {
      width: platform === "android" ? 390 : 1024,
      height: 844,
      locale: "en-US",
      platform,
      storage: {
        initial: JSON.stringify(initial),
        paused: "1",
        [`yuki.paired.${profile.relayHostId}`]: JSON.stringify(other),
      },
    });
    const label = `label:Switch host · Other · ${profile.relayHostId.slice(-8)}`;
    if (platform === "web") {
      // This headless web view has no trusted page origin.
      await app.waitFor("label:Retry");
      expect(app.shows(label)).toBe(false);
      return;
    }
    await app.waitFor(label);
    expect(app.shows("text:connected:none")).toBe(true);
    await app.press(label);
    await app.waitFor(`text:connected:${origin}|relay:${profile.url}`);
  });
}

async function storedHosts(hostName = "Other") {
  const initial = await createRelayProfileFromOffer(await makeOffer());
  const {
    origin,
    relay: { pair: _pair, ...profile },
  } = await createRelayProfileFromOffer(
    await makeOffer({ directOrigins: [], hostName }),
  );
  const other = {
    origin,
    relay: {
      ...profile,
      resumeBundle: {
        current: { token: "current", expiresAt: Date.now() + 600_000 },
      },
    },
  };
  return { initial, other, profile, origin };
}

for (const platform of ["android", "ios"] as const) {
  test(`${platform} switches from the chat title or scans a new host without opening Settings`, async () => {
    const { initial, other, profile } = await storedHosts();
    const app = await open("./fixtures/tablet-list.tsx", {
      width: 360,
      height: 780,
      locale: "en-US",
      platform,
      storage: {
        "yuki.host": JSON.stringify(initial),
        [`yuki.paired.${profile.relayHostId}`]: JSON.stringify(other),
      },
    });
    await app.waitFor("label:Switch host · studio");
    await app.press("label:Switch host · studio");
    await app.waitFor("label:Other");
    expect(app.layout("label:Other")?.clipped).toBe(false);
    expect(app.layout("label:Scan the code on your computer")?.clipped).toBe(
      false,
    );
    expect(app.shows("text:Current host")).toBe(true);
    expect(app.shows("label:Forget pairing")).toBe(false);
    expect(app.shows("label:Relay address")).toBe(false);
    await app.press("label:Other");
    await app.waitFor("label:Switch host · Other");
    expect(app.shows("text:Current host")).toBe(false);
    await app.press("label:Switch host · Other");
    await app.press("label:Scan the code on your computer");
    await app.waitFor("id:pairing-scanner");
    app.dispose();
  });
}

test("the switcher disambiguates matching names and skips expired pairings", async () => {
  const { other: initial } = await storedHosts("studio");
  const { other, profile } = await storedHosts("studio");
  const { other: expired } = await storedHosts("offline");
  const { other: unnamed } = await storedHosts("   ");
  expired.relay.resumeBundle.current.expiresAt = Date.now() - 1;
  const app = await open("./fixtures/tablet-list.tsx", {
    width: 360,
    height: 780,
    locale: "en-US",
    platform: "android",
    storage: {
      "yuki.host": JSON.stringify(initial),
      [`yuki.paired.${profile.relayHostId}`]: JSON.stringify(other),
      [`yuki.paired.${expired.relay.relayHostId}`]: JSON.stringify(expired),
      [`yuki.paired.${unnamed.relay.relayHostId}`]: JSON.stringify(unnamed),
    },
  });
  const current = `studio · ${initial.relay.relayHostId.slice(-8)}`;
  const target = `studio · ${profile.relayHostId.slice(-8)}`;
  await app.waitFor(`label:Switch host · ${current}`);
  await app.press(`label:Switch host · ${current}`);
  await app.waitFor(`label:${target}`);
  expect(app.shows(`text:${current}`)).toBe(true);
  expect(app.shows("label:offline")).toBe(false);
  expect(app.shows(`label:Host · ${unnamed.relay.relayHostId.slice(-8)}`)).toBe(
    true,
  );
  await app.press(`label:${target}`);
  await app.waitFor(`label:Switch host · ${target}`);
  app.dispose();
});

test("denied access keeps the retry banner clear of the chat host switcher", async () => {
  const { initial, other, profile } = await storedHosts();
  const app = await open("./fixtures/tablet-list.tsx", {
    width: 360,
    height: 780,
    locale: "en-US",
    platform: "android",
    urlScheme: "yuki://fixture/denied",
    storage: {
      "yuki.host": JSON.stringify(initial),
      [`yuki.paired.${profile.relayHostId}`]: JSON.stringify(other),
    },
  });
  await app.waitFor("label:Switch host · studio");
  const title = expectPresent(app.layout("label:Switch host · studio"));
  const warning = expectPresent(app.layout("text:Device access was denied"));
  const retry = expectPresent(app.layout("label:Retry"));
  expect(warning.height).toBeGreaterThan(0);
  expect(title.y).toBeGreaterThanOrEqual(retry.y + retry.height);
  await app.press("label:Switch host · studio");
  await app.waitFor("label:Other");
  await app.press("label:Other");
  await app.waitFor("label:Switch host · Other");
  app.dispose();
});

test("the switcher can resume pending device access after the invitation expires", async () => {
  const { initial, other } = await storedHosts();
  const invite = await createRelayProfileFromOffer(
    await makeOffer({ hostName: "Invite only" }),
  );
  const pending = {
    ...initial.relay,
    pair: { ...initial.relay.pair, inviteExpiresAt: Date.now() - 1 },
    resumeBundle: {
      pending: { reqId: "rotate", token: "pending", createdAt: Date.now() },
    },
  };
  const app = await open("./fixtures/tablet-list.tsx", {
    width: 360,
    height: 780,
    locale: "en-US",
    platform: "ios",
    storage: {
      "yuki.host": JSON.stringify(other),
      [`yuki.paired.${pending.relayHostId}`]: JSON.stringify({
        ...initial,
        relay: pending,
      }),
      [`yuki.paired.${invite.relay.relayHostId}`]: JSON.stringify(invite),
    },
  });
  await app.waitFor("label:Switch host · Other");
  await app.press("label:Switch host · Other");
  await app.waitFor("label:studio");
  expect(app.shows("label:Invite only")).toBe(false);
  await app.press("label:studio");
  await app.waitFor("label:Switch host · studio");
  app.dispose();
});
