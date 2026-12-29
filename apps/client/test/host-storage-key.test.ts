import { Storage } from "nsh";
import { test as asyncTest } from "./async-test";
import {
  pairedHosts,
  forgetPair,
  rememberHost,
  rememberedHost,
} from "../src/services/remembered-host";
import { expect, test } from "nsh/test";
import {
  canUsePairings,
  hostDisplayHost,
  hostDisplayOrigin,
  hostIdentity,
  hostStorageKey,
  sameHostIdentity,
  shouldPersistHostAddress,
} from "../src/services/host-storage-key";
import type { HostAddress } from "../src/services/host";
import type { RelayHostProfile } from "../src/services/relay-transport";

function makeRelayProfile(
  relayHostId: string,
  overrides: Partial<RelayHostProfile> = {},
): RelayHostProfile {
  return {
    url: "wss://relay.example.com",
    relayHostId,
    relayEpoch: 1,
    hostName: "studio",
    hostX25519PubB64: "x-pub",
    hostEd25519PubB64: "ed-pub",
    directOrigins: [],
    deviceId: "dev-12345678",
    deviceEd25519PubB64: "dev-pub",
    deviceEd25519PrivatePkcs8B64: "dev-priv",
    resumeBundle: {
      current: { token: "tok-current", expiresAt: 2_000_000_000_000 },
    },
    mode: "relay-only",
    ...overrides,
  };
}

test("hostStorageKey scopes by origin and appends a sha256 token fingerprint without exposing the raw token", () => {
  expect(
    hostStorageKey("yuki.chat-preview.v1", {
      origin: "http://127.0.0.1:4317",
      token: "",
    }),
  ).toBe("yuki.chat-preview.v1:http://127.0.0.1:4317");

  const withToken = hostStorageKey("yuki.upgrade-restart", {
    origin: "http://127.0.0.1:4317",
    token: "secret-bearer-token",
  });
  expect(withToken).toBeDefined();
  expect(
    withToken?.startsWith("yuki.upgrade-restart:http://127.0.0.1:4317:"),
  ).toBe(true);
  expect(withToken?.includes("secret-bearer-token")).toBe(false);
  expect(
    hostStorageKey("yuki.upgrade-restart", {
      origin: "http://127.0.0.1:4317",
      token: "other-bearer-token",
    }),
  ).not.toBe(withToken);
});

test("hostIdentity and hostStorageKey isolate two Relay hosts sharing the same LAN subnet origin and hide .relay.yuki.invalid in display labels", () => {
  const hostA: HostAddress = {
    origin: "http://192.168.1.2:8788",
    relay: makeRelayProfile("host_alpha_1111", { hostName: "office-mac" }),
  };
  const hostB: HostAddress = {
    origin: "http://192.168.1.2:8788",
    relay: makeRelayProfile("host_bravo_2222", { hostName: "home-linux" }),
  };

  expect(hostIdentity(hostA)).toBe("relay:host_alpha_1111");
  expect(hostIdentity(hostB)).toBe("relay:host_bravo_2222");
  expect(sameHostIdentity(hostA, hostB)).toBe(false);
  expect(sameHostIdentity(hostA, { ...hostA })).toBe(true);
  expect(hostStorageKey("yuki.chat-preview.v1", hostA)).not.toBe(
    hostStorageKey("yuki.chat-preview.v1", hostB),
  );

  const synthetic: HostAddress = {
    origin: "https://host_alpha_1111.relay.yuki.invalid",
    relay: makeRelayProfile("host_alpha_1111", { hostName: "studio-box" }),
  };
  expect(hostDisplayOrigin(synthetic)).toBe("studio-box");
  expect(hostDisplayHost(synthetic)).toBe("studio-box");

  const unnamedSynthetic: HostAddress = {
    origin: "https://host_alpha_1111.relay.yuki.invalid",
    relay: makeRelayProfile("host_alpha_1111", {
      hostName: "  ",
      url: "wss://relay.example.com:9443",
    }),
  };
  expect(hostDisplayOrigin(unnamedSynthetic)).toBe(
    "wss://relay.example.com:9443",
  );
  expect(hostDisplayHost(unnamedSynthetic)).toBe("relay.example.com:9443");
});

test("shouldPersistHostAddress persists pending pairing credentials and secure Web Relay profiles while keeping plain HTTP rules", () => {
  const plainHttp: HostAddress = {
    origin: "http://127.0.0.1:4317",
    token: "tok",
  };
  expect(
    shouldPersistHostAddress(plainHttp, { os: "macos", hasConnected: false }),
  ).toBe(false);
  expect(
    shouldPersistHostAddress(plainHttp, { os: "macos", hasConnected: true }),
  ).toBe(true);
  expect(
    shouldPersistHostAddress(plainHttp, {
      os: "web",
      hasConnected: true,
      pageUrl: "https://yuki.example.com/",
      secureContext: true,
    }),
  ).toBe(false);

  const pairingPending: HostAddress = {
    origin: "https://host_alpha_1111.relay.yuki.invalid",
    relay: makeRelayProfile("host_alpha_1111", {
      resumeBundle: {
        pending: { reqId: "req-1", token: "pending-tok", createdAt: 100 },
      },
    }),
  };
  expect(
    shouldPersistHostAddress(pairingPending, {
      os: "ios",
      hasConnected: false,
    }),
  ).toBe(true);
  expect(
    shouldPersistHostAddress(pairingPending, {
      os: "web",
      hasConnected: false,
      pageUrl: "https://app.yuki.example/",
      secureContext: true,
    }),
  ).toBe(true);
  expect(
    shouldPersistHostAddress(pairingPending, {
      os: "web",
      hasConnected: true,
      pageUrl: "http://192.168.1.50:8080/",
      secureContext: true,
    }),
  ).toBe(false);
});

asyncTest(
  "the remembered host keeps local, pending and committed relay addresses intact",
  async () => {
    const relay = makeRelayProfile("test-host", {
      resumeBundle: {
        pending: { reqId: "install", token: "next", createdAt: 100 },
        current: { token: "current", expiresAt: 200 },
        grace: { token: "grace", expiresAt: 150 },
      },
      pair: {
        pairNonce: "nonce",
        inviteToken: "token",
        inviteExpiresAt: 100,
        deviceName: "phone",
      },
    });
    for (const address of [
      { origin: "http://127.0.0.1:8788", token: "local", local: true },
      { origin: "https://test-host.relay.yuki.invalid", relay },
    ]) {
      await rememberHost(address);
      expect(await rememberedHost()).toEqual(address);
    }
  },
);

asyncTest(
  "invalid stored credentials never downgrade to a direct connection or erase the original",
  async () => {
    const relay = makeRelayProfile("test-host");
    for (const raw of [
      "{",
      "[]",
      '{"origin":0}',
      JSON.stringify({
        origin: "https://test",
        relay: { ...relay, resumeBundle: { pending: null } },
      }),
      JSON.stringify({
        origin: "https://test",
        relay: { ...relay, directOrigins: [null] },
      }),
    ]) {
      await Storage.setItem("yuki.host", raw);
      expect(await rememberedHost()).toBeUndefined();
      expect(await Storage.getItem("yuki.host")).toBe(raw);
    }
  },
);

asyncTest(
  "preserves the previous paired host on switch without persisting the desktop tunnel grant",
  async () => {
    const first = {
      origin: "https://one.invalid",
      relay: makeRelayProfile("office-1"),
      sshHostId: "lab",
    };
    await Storage.setItem("yuki.host", JSON.stringify(first));
    const second = {
      origin: "https://two.invalid",
      relay: makeRelayProfile("office-2"),
    };
    await rememberHost({
      ...second,
      tunnel: { ticket: "grant", url: "ws://localhost/devbox" },
    });
    expect(await rememberedHost()).toEqual(second);
    const { hosts: items } = await pairedHosts();
    expect(items.find((one) => one.relay.relayHostId === "office-1")).toEqual(
      first,
    );
    expect(items.find((one) => one.relay.relayHostId === "office-2")).toEqual(
      second,
    );
    await forgetPair("office-1");
    const { hosts: remaining } = await pairedHosts();
    expect(
      remaining.some((item) => item.relay.relayHostId === "office-1"),
    ).toBe(false);
    expect(await rememberedHost()).toEqual(second);
  },
);

test("web pairing reads and writes require a trusted site", () => {
  const os = "web";
  const pageUrl = "https://app.example.com/";
  expect(canUsePairings({ os, pageUrl })).toBe(true);
  expect(canUsePairings({ os, pageUrl, secureContext: false })).toBe(false);
  expect(canUsePairings({ os })).toBe(false);
  expect(canUsePairings({ os, pageUrl: "http://localhost:8788" })).toBe(true);
  expect(canUsePairings({ os, pageUrl: "http://app.example.com/" })).toBe(
    false,
  );
  expect(canUsePairings({ os, pageUrl: "yuki://localhost/" })).toBe(false);
});

asyncTest(
  "broken pairing records do not hide unrelated hosts or get silently overwritten",
  async () => {
    const bad = "yuki.paired.broken";
    const healthy = {
      origin: "https://good.invalid",
      relay: makeRelayProfile("working"),
    };
    await Storage.setItem(bad, "{broken");
    await Storage.setItem("yuki.host", "{legacy");
    await rememberHost(healthy);
    const result = await pairedHosts();
    expect(
      result.hosts.find((item) => item.relay.relayHostId === "working"),
    ).toEqual(healthy);
    expect(result.invalidKeys).toContain(bad);
    expect(await Storage.getItem(bad)).toBe("{broken");
    expect(await Storage.getItem("yuki.invalid.yuki.host")).toBe("{legacy");
    await Storage.removeItem(bad);
    await Storage.removeItem("yuki.invalid.yuki.host");
    await forgetPair("working");
  },
);
