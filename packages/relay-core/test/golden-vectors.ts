import { expect, describe, test, vi } from "vitest";
import { isRecord } from "@yuki/json";
import type { transport as TransportExports } from "@yuki/native/transport";
import {
  buildHostProofTranscript,
  deriveRelayHostId,
  E2EE_VERSION,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  type E2eeHello,
  type E2eeReady,
} from "@yuki/relay-contract";
import {
  createRelayEngine,
  RelayLedger,
  type RelayDatabase,
  type RelayOptions,
  type RelaySocket,
} from "../src/engine";

export type TransportApi = typeof TransportExports;

interface TransportVector<K extends keyof TransportApi> {
  readonly name: string;
  readonly args: Parameters<TransportApi[K]>;
  readonly expected: number;
}

export const CONTROL_VECTORS: readonly TransportVector<"yuki_relay_control">[] =
  [
    {
      name: "new host when no prior session exists",
      args: [0, 0, -1, 1000, 0],
      expected: 0,
    },
    {
      name: "resumes live session when resume secret matches and no detached deadline",
      args: [1, 1, -1, 1000, 0],
      expected: 1,
    },
    {
      name: "resumes detached session strictly before TTL expiry",
      args: [1, 1, 5000, 4999, 0],
      expected: 1,
    },
    {
      name: "replaces detached session at exact TTL boundary",
      args: [1, 1, 5000, 5000, 0],
      expected: 2,
    },
    {
      name: "replaces live session when resume secret does not match",
      args: [1, 0, -1, 1000, 0],
      expected: 2,
    },
    {
      name: "draining overrides new, resume, and replace",
      args: [1, 1, 5000, 1000, 1],
      expected: 3,
    },
  ];

export const ADMIT_VECTORS: readonly TransportVector<"yuki_relay_admit">[] = [
  {
    name: "accepts when host is online and under limit",
    args: [0, 1, 3, 4, 8],
    expected: 0,
  },
  {
    name: "rejects host offline",
    args: [0, 0, 0, 0, 8],
    expected: 1,
  },
  {
    name: "rejects full when active + waiting reaches limit",
    args: [0, 1, 3, 5, 8],
    expected: 2,
  },
  {
    name: "rejects full safely when active exceeds limit",
    args: [0, 1, 9, 0, 8],
    expected: 2,
  },
  {
    name: "draining takes priority over offline and capacity",
    args: [1, 0, 0, 0, 8],
    expected: 3,
  },
];

export const ATTACH_VECTORS: readonly TransportVector<"yuki_relay_attach">[] = [
  {
    name: "attaches before deadline with valid ticket, generation, and open peers",
    args: [999, 1000, 1, 4, 4, 4, 1],
    expected: 0,
  },
  {
    name: "times out at exact deadline even before timer runs",
    args: [1000, 1000, 1, 4, 4, 4, 1],
    expected: 1,
  },
  {
    name: "rejects bad ticket without consuming",
    args: [500, 1000, 0, 4, 4, 4, 1],
    expected: 2,
  },
  {
    name: "rejects mismatched supplied generation without consuming",
    args: [500, 1000, 1, 3, 4, 4, 1],
    expected: 2,
  },
  {
    name: "reports peer gone when host control generation moved on",
    args: [500, 1000, 1, 4, 4, 5, 1],
    expected: 3,
  },
  {
    name: "reports peer gone when either socket is no longer open",
    args: [500, 1000, 1, 4, 4, 4, 0],
    expected: 3,
  },
];

export const TICK_VECTORS: readonly TransportVector<"yuki_relay_tick">[] = [
  {
    name: "waits below ping interval",
    args: [14_999, 15_000, 75_000],
    expected: 0,
  },
  {
    name: "pings at exact interval",
    args: [15_000, 15_000, 75_000],
    expected: 1,
  },
  {
    name: "still pings at exact silence boundary",
    args: [75_000, 15_000, 75_000],
    expected: 1,
  },
  {
    name: "closes strictly past silence boundary",
    args: [75_001, 15_000, 75_000],
    expected: 2,
  },
];

export const PAIR_DEADLINE_VECTORS: readonly TransportVector<"yuki_pair_deadline">[] =
  [
    {
      name: "picks earlier nonce deadline",
      args: [1000, 1500, 2000],
      expected: 1500,
    },
    {
      name: "picks earlier invite deadline",
      args: [1000, 2000, 1500],
      expected: 1500,
    },
    {
      name: "expires at nonce boundary",
      args: [1500, 1500, 2000],
      expected: 0,
    },
    {
      name: "expires at invite boundary",
      args: [2000, 3000, 2000],
      expected: 0,
    },
  ];

export const INVITE_VECTORS: readonly TransportVector<"yuki_relay_invite">[] = [
  {
    name: "consumes valid invite at exact cooldown end",
    args: [1500, 2000, 1, 1500],
    expected: 0,
  },
  {
    name: "expires at exact expiry boundary before exhaustion or cooldown",
    args: [2000, 2000, 0, 2500],
    expected: 1,
  },
  {
    name: "exhausted takes priority over cooldown",
    args: [1000, 2000, 0, 1500],
    expected: 2,
  },
  {
    name: "blocks during active cooldown",
    args: [1499, 2000, 2, 1500],
    expected: 3,
  },
];

export const ROUTE_VECTORS: readonly TransportVector<"yuki_route">[] = [
  {
    name: "falls back to relay before attach on network error",
    args: [1, 0, 1],
    expected: 1,
  },
  {
    name: "never falls back after attach",
    args: [1, 1, 1],
    expected: 0,
  },
  {
    name: "never falls back on authentication error",
    args: [1, 0, 0],
    expected: 0,
  },
];

export const RETRY_VECTORS: readonly TransportVector<"yuki_retry">[] = [
  {
    name: "first attempt spreads within 1.5s without base delay",
    args: [1, RelayCloseCode.Draining, 0.5],
    expected: 750,
  },
  {
    name: "drain close widens jitter spread on retry",
    args: [2, RelayCloseCode.Draining, 0.5],
    expected: 7000,
  },
  {
    name: "caps backoff at 5 minutes",
    args: [12, 0, 0.5],
    expected: 300_000,
  },
];

export const QUEUE_VECTORS: readonly TransportVector<"yuki_relay_queue">[] = [
  {
    name: "forwards directly below high watermark even with zero shared budget",
    args: [1, 0, 256, 0, 0, 512, 16, 4096, 0],
    expected: 0,
  },
  {
    name: "enqueues when buffered reaches high watermark within budget",
    args: [1, 256, 256, 0, 0, 512, 16, 4096, 512],
    expected: 1,
  },
  {
    name: "rejects when max queue frames reached",
    args: [1, 256, 256, 16, 512, 64, 16, 4096, 4096],
    expected: 2,
  },
  {
    name: "rejects when max queue bytes exceeded",
    args: [1, 256, 256, 1, 4000, 97, 16, 4096, 4096],
    expected: 2,
  },
  {
    name: "rejects when shared process budget exceeded",
    args: [1, 256, 256, 1, 512, 129, 16, 4096, 128],
    expected: 2,
  },
  {
    name: "enqueues when target is not yet open if within caps",
    args: [0, 0, 256, 0, 0, 64, 16, 4096, 1024],
    expected: 1,
  },
];

export const FLOW_VECTORS: readonly TransportVector<"yuki_relay_flow">[] = [
  {
    name: "stays unpaused below high watermark",
    args: [0, 255, 64, 256, 0, 0, 1000, 128],
    expected: 0,
  },
  {
    name: "pauses at exact high watermark",
    args: [0, 256, 64, 256, 0, 0, 1000, 128],
    expected: 1,
  },
  {
    name: "stays paused above low watermark before stall window",
    args: [1, 128, 64, 256, 999, 0, 1000, 128],
    expected: 0,
  },
  {
    name: "resumes at exact low watermark",
    args: [1, 64, 64, 256, 1000, 0, 1000, 128],
    expected: 2,
  },
  {
    name: "resets stall window when drained meets minimum rate",
    args: [1, 128, 64, 256, 1000, 128, 1000, 128],
    expected: 3,
  },
  {
    name: "declares wedged when drained is below minimum rate",
    args: [1, 128, 64, 256, 1000, 127, 1000, 128],
    expected: 4,
  },
];

export const CREDIT_VECTORS: readonly TransportVector<"yuki_relay_credit">[] = [
  {
    name: "admits max data frame from full bucket",
    args: [
      RELAY_LIMITS.spliceMaxQueueBytes,
      0,
      RELAY_LIMITS.spliceMaxQueueBytes,
      RELAY_LIMITS.maxDataFrameBytes,
    ],
    expected: RELAY_LIMITS.spliceMaxQueueBytes - RELAY_LIMITS.maxDataFrameBytes,
  },
  {
    name: "goes negative when burst exceeds remaining credit",
    args: [100, 0, 1000, 101],
    expected: -1,
  },
  {
    name: "refills linearly over partial second",
    args: [100, 500, 1000, 600],
    expected: 0,
  },
  {
    name: "caps refill at bucket limit",
    args: [900, 5000, 1000, 1000],
    expected: 0,
  },
  {
    name: "clamps negative elapsed (clock step backward) to zero instead of subtracting credit",
    args: [500, -2000, 1000, 100],
    expected: 400,
  },
  {
    name: "fails closed on NaN credit inputs instead of propagating NaN",
    args: [Number.NaN, 0, 1000, 100],
    expected: -1,
  },
  {
    name: "fails closed on +Infinity elapsed with zero limit (prevents Inf*0=NaN)",
    args: [0, Number.POSITIVE_INFINITY, 0, 0],
    expected: -1,
  },
  {
    name: "fails closed on NaN elapsed",
    args: [500, Number.NaN, 1000, 100],
    expected: -1,
  },
  {
    name: "fails closed on -Infinity elapsed",
    args: [500, Number.NEGATIVE_INFINITY, 1000, 100],
    expected: -1,
  },
];

export const SPLICE_CLOSE_VECTORS = [
  {
    fromHost: true,
    code: RelayCloseCode.BadCredential,
    reason: "device_revoked",
    expected: { code: RelayCloseCode.BadCredential, reason: "device_revoked" },
  },
  {
    fromHost: true,
    code: RelayCloseCode.BadCredential,
    reason: "bad_device_signature",
    expected: {
      code: RelayCloseCode.BadCredential,
      reason: "bad_device_signature",
    },
  },
  {
    fromHost: true,
    code: RelayCloseCode.BadCredential,
    reason: "invalid_pair_nonce",
    expected: {
      code: RelayCloseCode.BadCredential,
      reason: "invalid_pair_nonce",
    },
  },
  {
    fromHost: true,
    code: RelayCloseCode.BadCredential,
    reason: "transcript_mismatch",
    expected: {
      code: RelayCloseCode.BadCredential,
      reason: "transcript_mismatch",
    },
  },
  {
    fromHost: true,
    code: RelayCloseCode.BadCredential,
    reason: "private detail",
    expected: { code: RelayCloseCode.PeerGone, reason: "peer_closed" },
  },
  {
    fromHost: true,
    code: RelayCloseCode.SshUnreachable,
    reason: "ssh_unreachable",
    expected: { code: RelayCloseCode.PeerGone, reason: "peer_closed" },
  },
  {
    fromHost: false,
    code: RelayCloseCode.BadCredential,
    reason: "device_revoked",
    expected: { code: RelayCloseCode.PeerGone, reason: "peer_closed" },
  },
] as const;

/** Run all shared transport Blood golden vectors against Node or Cloudflare Worker Wasm exports. */
export function assertTransportGoldenVectors(api: TransportApi): void {
  for (const v of CONTROL_VECTORS) {
    expect(api.yuki_relay_control(...v.args), v.name).toBe(v.expected);
  }
  for (const v of ADMIT_VECTORS) {
    expect(api.yuki_relay_admit(...v.args), v.name).toBe(v.expected);
  }
  for (const v of ATTACH_VECTORS) {
    expect(api.yuki_relay_attach(...v.args), v.name).toBe(v.expected);
  }
  for (const v of TICK_VECTORS) {
    expect(api.yuki_relay_tick(...v.args), v.name).toBe(v.expected);
  }
  for (const v of PAIR_DEADLINE_VECTORS) {
    expect(api.yuki_pair_deadline(...v.args), v.name).toBe(v.expected);
  }
  for (const v of INVITE_VECTORS) {
    expect(api.yuki_relay_invite(...v.args), v.name).toBe(v.expected);
  }
  for (const v of ROUTE_VECTORS) {
    expect(api.yuki_route(...v.args), v.name).toBe(v.expected);
  }
  for (const v of RETRY_VECTORS) {
    expect(api.yuki_retry(...v.args), v.name).toBe(v.expected);
  }
  for (const v of QUEUE_VECTORS) {
    expect(api.yuki_relay_queue(...v.args), v.name).toBe(v.expected);
  }
  for (const v of FLOW_VECTORS) {
    expect(api.yuki_relay_flow(...v.args), v.name).toBe(v.expected);
  }
  for (const v of CREDIT_VECTORS) {
    expect(api.yuki_relay_credit(...v.args), v.name).toBe(v.expected);
  }
}

export interface MockPeer {
  readonly socket: RelaySocket;
  readonly sentText: string[];
  readonly sentBinary: Buffer[];
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  waitForText(index: number): Promise<string>;
  closedInfo(): { readonly code: number; readonly reason: string } | undefined;
  deliverText(text: string): void;
  deliverBinary(data: Uint8Array): void;
  drop(code?: number, reason?: string): void;
}

export interface EngineHarness {
  createDatabase(): RelayDatabase;
  createPeer(maxPayload: number): MockPeer;
}

function parseSentJson(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new TypeError(`Expected JSON object frame, got ${text}`);
  }
  return parsed;
}

async function waitForSent(
  peer: MockPeer,
  index: number,
): Promise<Record<string, unknown>> {
  return parseSentJson(await peer.waitForText(index));
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected string field ${key}`);
  }
  return value;
}

function readNumberField(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number") {
    throw new TypeError(`Expected number field ${key}`);
  }
  return value;
}

function readStringArrayField(
  obj: Record<string, unknown>,
  key: string,
): string[] {
  const value = obj[key];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new TypeError(`Expected string[] field ${key}`);
  }
  return value;
}

async function createHostIdentity() {
  const x25519 = await generateX25519KeyPair();
  const ed25519 = await generateEd25519KeyPair();
  const xSer = await exportKeyPair(x25519);
  const edSer = await exportKeyPair(ed25519);
  const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);
  return { x25519, ed25519, xSer, edSer, relayHostId };
}

async function createSampleHello(): Promise<E2eeHello> {
  const eph = await generateX25519KeyPair();
  const exported = await exportKeyPair(eph);
  return {
    v: E2EE_VERSION,
    clientEphemeralPubB64: exported.publicKeyB64,
    clientNonceB64: "test-client-nonce-0123456789abcdef",
  };
}

async function createSampleReady(): Promise<E2eeReady> {
  const eph = await generateX25519KeyPair();
  const exported = await exportKeyPair(eph);
  return {
    v: E2EE_VERSION,
    sessionIdB64: "test-session-id-0123456789abcdef",
    hostEphemeralPubB64: exported.publicKeyB64,
    hostNonceB64: "test-host-nonce-0123456789abcdef",
  };
}

async function connectHost(
  engine: ReturnType<typeof createRelayEngine>,
  harness: EngineHarness,
  identity: Awaited<ReturnType<typeof createHostIdentity>>,
  opts?: { joinSecret?: string; controlResumeSecret?: string },
) {
  const peer = harness.createPeer(RELAY_LIMITS.maxControlFrameBytes);
  engine.handleHostControl(peer.socket, identity.relayHostId);
  peer.deliverText(
    JSON.stringify({
      type: "host-hello",
      v: RELAY_PROTOCOL_VERSION,
      relayHostId: identity.relayHostId,
      relayEpoch: 1,
      hostX25519PubB64: identity.xSer.publicKeyB64,
      hostEd25519PubB64: identity.edSer.publicKeyB64,
      ...(opts?.joinSecret === undefined
        ? {}
        : { joinSecret: opts.joinSecret }),
      ...(opts?.controlResumeSecret === undefined
        ? {}
        : { controlResumeSecret: opts.controlResumeSecret }),
    }),
  );
  const challenge = await waitForSent(peer, 0);
  expect(challenge.type).toBe("host-challenge");
  const challengeId = readStringField(challenge, "challengeId");
  const nonceB64 = readStringField(challenge, "nonceB64");
  const relayEpoch = readNumberField(challenge, "relayEpoch");
  const sig = await signEd25519(
    identity.ed25519.privateKey,
    buildHostProofTranscript({
      relayHostId: identity.relayHostId,
      relayEpoch,
      challengeId,
      nonceB64,
      hostX25519PubB64: identity.xSer.publicKeyB64,
      hostEd25519PubB64: identity.edSer.publicKeyB64,
    }),
  );
  peer.deliverText(
    JSON.stringify({
      type: "host-proof",
      challengeId,
      signatureB64: sig,
    }),
  );
  const ack = await waitForSent(peer, 1);
  expect(ack.type).toBe("hello-ack");
  return {
    peer,
    generation: readNumberField(ack, "generation"),
    controlResumeSecret: readStringField(ack, "controlResumeSecret"),
    activeConnIds: readStringArrayField(ack, "activeConnIds"),
  };
}

/**
 * Shared Node + Cloudflare Worker golden engine scenarios covering replacement,
 * revocation, timeouts, and admission/draining backpressure.
 */
export function runSharedEngineGoldenSuite(
  label: string,
  harness: EngineHarness,
): void {
  describe(`${label}: shared golden scenarios`, () => {
    function makeEngine(options: RelayOptions = {}) {
      const db = harness.createDatabase();
      const ledger = new RelayLedger(db);
      const engine = createRelayEngine(ledger, {
        joinSecret: "test-join-secret",
        inviteCooldownMs: 500,
        pingIntervalMs: 1000,
        silentTimeoutMs: 3000,
        attachDeadlineMs: 1000,
        detachedHostTtlMs: 2000,
        ...options,
      });
      return {
        engine,
        ledger,
        cleanup: (): void => {
          engine.close();
          ledger.close();
        },
      };
    }

    test("replacement: control rebind preserves active splice, detached TTL expiry and bad-secret replacement drop it", async () => {
      vi.useFakeTimers({ now: 10_000 });
      const { engine, cleanup } = makeEngine();
      try {
        const identity = await createHostIdentity();
        const hello = await createSampleHello();
        const ready = await createSampleReady();
        const host1 = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });

        const token = "test-resume-token-replacement";
        host1.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "inst-1",
            deviceId: "dev-replace-1",
            resumeTokenHash: await sha256B64Url(token),
            expiresAt: Date.now() + 60_000,
          }),
        );
        const instAck = await waitForSent(host1.peer, 2);
        expect(instAck.committed).toBe(true);

        const client = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(client.socket, {}, identity.relayHostId);
        client.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: token,
            e2eeHello: hello,
          }),
        );
        const openMsg = await waitForSent(host1.peer, 3);
        const connId = readStringField(openMsg, "connId");
        const connTicket = readStringField(openMsg, "connTicket");

        const hostData = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleHostData(hostData.socket, {}, connId);
        hostData.deliverText(
          JSON.stringify({
            type: "host-data-attach",
            connId,
            connTicket,
            generation: host1.generation,
            e2eeReady: ready,
          }),
        );
        const relayHello = await waitForSent(client, 0);
        expect(relayHello.type).toBe("relay-hello");
        expect(engine.activeSplices()).toBe(1);

        // Live control rebind with valid secret preserves generation & active splice.
        const host2 = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
          controlResumeSecret: host1.controlResumeSecret,
        });
        expect(host2.generation).toBe(host1.generation);
        expect(host2.activeConnIds).toEqual([connId]);
        expect(host1.peer.closedInfo()).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "control_rebound",
        });

        // Detached resume before TTL preserves splice.
        host2.peer.drop();
        expect(engine.hosts()).toBe(0);
        expect(engine.activeSplices()).toBe(1);
        vi.advanceTimersByTime(1999);
        const host3 = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
          controlResumeSecret: host2.controlResumeSecret,
        });
        expect(host3.generation).toBe(host1.generation);
        expect(host3.activeConnIds).toEqual([connId]);

        // Replace without valid secret advances generation and drops active splice.
        const host4 = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });
        expect(host4.generation).toBeGreaterThan(host3.generation);
        expect(host4.activeConnIds).toEqual([]);
        expect(host3.peer.closedInfo()).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "control_replaced",
        });
        expect(client.closedInfo()).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "host_replaced",
        });
        expect(engine.activeSplices()).toBe(0);

        // Stale-generation attach is rejected with 4408 peer_gone.
        const client2 = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(client2.socket, {}, identity.relayHostId);
        client2.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: token,
            e2eeHello: hello,
          }),
        );
        const open2 = await waitForSent(host4.peer, 2);
        const conn2 = readStringField(open2, "connId");
        const ticket2 = readStringField(open2, "connTicket");

        const host5 = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });
        expect(host5.generation).toBeGreaterThan(host4.generation);

        const staleData = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleHostData(staleData.socket, {}, conn2);
        staleData.deliverText(
          JSON.stringify({
            type: "host-data-attach",
            connId: conn2,
            connTicket: ticket2,
            generation: host4.generation,
            e2eeReady: ready,
          }),
        );
        expect(await staleData.closed).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "peer_gone",
        });
        expect(await client2.closed).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "peer_gone",
        });

        // Detached TTL expiry tears down active splice with 4404 host_control_timeout.
        const client3 = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(client3.socket, {}, identity.relayHostId);
        client3.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: token,
            e2eeHello: hello,
          }),
        );
        const open3 = await waitForSent(host5.peer, 2);
        const data3 = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleHostData(
          data3.socket,
          {},
          readStringField(open3, "connId"),
        );
        data3.deliverText(
          JSON.stringify({
            type: "host-data-attach",
            connId: readStringField(open3, "connId"),
            connTicket: readStringField(open3, "connTicket"),
            generation: host5.generation,
            e2eeReady: ready,
          }),
        );
        await waitForSent(client3, 0);
        host5.peer.drop();
        vi.advanceTimersByTime(2000);
        expect(client3.closedInfo()).toEqual({
          code: RelayCloseCode.HostOffline,
          reason: "host_control_timeout",
        });
        expect(engine.activeSplices()).toBe(0);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });

    test("revocation: rotates grace credential, closes active & pending legs with 4401, and blocks re-install", async () => {
      vi.useFakeTimers({ now: 20_000 });
      const { engine, cleanup } = makeEngine();
      try {
        const identity = await createHostIdentity();
        const hello = await createSampleHello();
        const ready = await createSampleReady();
        const host = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });

        const tokenA = "test-token-A";
        const tokenB = "test-token-B";
        const hashA = await sha256B64Url(tokenA);
        const hashB = await sha256B64Url(tokenB);

        host.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "rot-1",
            deviceId: "dev-rev-1",
            resumeTokenHash: hashA,
            expiresAt: Date.now() + 60_000,
          }),
        );
        await waitForSent(host.peer, 2);
        host.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "rot-2",
            deviceId: "dev-rev-1",
            resumeTokenHash: hashB,
            expiresAt: Date.now() + 60_000,
            graceMs: 30_000,
          }),
        );
        await waitForSent(host.peer, 3);
        host.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "rot-3",
            deviceId: "dev-rev-1",
            resumeTokenHash: hashB,
            expiresAt: Date.now() + 60_000,
          }),
        );
        await waitForSent(host.peer, 4);

        // Active splice using grace token A.
        const activeClient = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(
          activeClient.socket,
          {},
          identity.relayHostId,
        );
        activeClient.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: tokenA,
            e2eeHello: hello,
          }),
        );
        const openActive = await waitForSent(host.peer, 5);
        const activeData = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleHostData(
          activeData.socket,
          {},
          readStringField(openActive, "connId"),
        );
        activeData.deliverText(
          JSON.stringify({
            type: "host-data-attach",
            connId: readStringField(openActive, "connId"),
            connTicket: readStringField(openActive, "connTicket"),
            generation: host.generation,
            e2eeReady: ready,
          }),
        );
        const helloActive = await waitForSent(activeClient, 0);
        expect(helloActive.acceptedAs).toBe("grace");

        // Second client pending attach using current token B.
        const pendingClient = harness.createPeer(
          RELAY_LIMITS.maxDataFrameBytes,
        );
        engine.handleClientConnect(
          pendingClient.socket,
          {},
          identity.relayHostId,
        );
        pendingClient.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: tokenB,
            e2eeHello: hello,
          }),
        );
        await waitForSent(host.peer, 6);

        // Revoke closes both active splice and pending attach immediately with 4401 device_revoked.
        host.peer.deliverText(
          JSON.stringify({
            type: "device-revoke",
            reqId: "rev-1",
            deviceId: "dev-rev-1",
          }),
        );
        const revAck = await waitForSent(host.peer, 7);
        expect(revAck.type).toBe("device-revoked");
        expect(revAck.ok).toBe(true);
        expect(activeClient.closedInfo()).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "device_revoked",
        });
        expect(pendingClient.closedInfo()).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "device_revoked",
        });
        expect(engine.activeSplices()).toBe(0);

        host.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "rot-4",
            deviceId: "dev-rev-1",
            resumeTokenHash: await sha256B64Url("test-token-C"),
            expiresAt: Date.now() + 60_000,
          }),
        );
        const refused = await waitForSent(host.peer, 8);
        expect(refused.committed).toBe(false);
        expect(refused.error).toBe("device_revoked");

        const retryClient = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(
          retryClient.socket,
          {},
          identity.relayHostId,
        );
        retryClient.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: tokenB,
            e2eeHello: hello,
          }),
        );
        const retryClosed = await retryClient.closed;
        expect(retryClosed.code).toBe(RelayCloseCode.BadCredential);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });

    test("timeouts: enforces strict heartbeat silence, attach deadline, and invite cooldown/expiry", async () => {
      vi.useFakeTimers({ now: 30_000 });
      const { engine, cleanup } = makeEngine({
        pingIntervalMs: 1000,
        silentTimeoutMs: 3000,
        attachDeadlineMs: 1000,
        inviteCooldownMs: 500,
      });
      try {
        const identity = await createHostIdentity();
        const hello = await createSampleHello();
        const ready = await createSampleReady();
        const host = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });

        const inviteToken = "test-invite-timeout";
        host.peer.deliverText(
          JSON.stringify({
            type: "invite-create",
            reqId: "inv-1",
            inviteTokenHash: await sha256B64Url(inviteToken),
            expiresAt: Date.now() + 1500,
            maxUses: 2,
          }),
        );
        await waitForSent(host.peer, 2);

        const c1 = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(c1.socket, {}, identity.relayHostId);
        c1.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: inviteToken,
            e2eeHello: hello,
          }),
        );
        const open1 = await waitForSent(host.peer, 3);
        const conn1 = readStringField(open1, "connId");
        const ticket1 = readStringField(open1, "connTicket");

        // Second connect during cooldown fails with 4401 invite_cooldown.
        const cCool = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(cCool.socket, {}, identity.relayHostId);
        cCool.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: inviteToken,
            e2eeHello: hello,
          }),
        );
        expect(await cCool.closed).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "invite_cooldown",
        });

        // Advance clock directly to attach deadline without firing timer -> late attach still times out.
        vi.setSystemTime(Date.now() + 1000);
        const lateData = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleHostData(lateData.socket, {}, conn1);
        lateData.deliverText(
          JSON.stringify({
            type: "host-data-attach",
            connId: conn1,
            connTicket: ticket1,
            generation: host.generation,
            e2eeReady: ready,
          }),
        );
        expect(await c1.closed).toEqual({
          code: RelayCloseCode.HostOffline,
          reason: "attach-timeout",
        });
        expect(await lateData.closed).toEqual({
          code: RelayCloseCode.HostOffline,
          reason: "unknown_conn",
        });

        // Invite expires at exact TTL.
        vi.setSystemTime(Date.now() + 500);
        const cExp = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(cExp.socket, {}, identity.relayHostId);
        cExp.deliverText(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: inviteToken,
            e2eeHello: hello,
          }),
        );
        expect(await cExp.closed).toEqual({
          code: RelayCloseCode.BadCredential,
          reason: "invite_expired",
        });

        // Heartbeat silence: exact boundary still pings; strictly past boundary closes control_silent.
        const beforePong = host.peer.sentText.length;
        host.peer.deliverText(JSON.stringify({ type: "ping", ts: Date.now() }));
        const pong = await waitForSent(host.peer, beforePong);
        expect(pong.type).toBe("pong");
        const beforePings = host.peer.sentText.length;
        vi.advanceTimersByTime(3000);
        expect(host.peer.closedInfo()).toBeUndefined();
        expect(host.peer.sentText.length).toBeGreaterThan(beforePings);

        vi.advanceTimersByTime(1000);
        expect(host.peer.closedInfo()).toEqual({
          code: RelayCloseCode.PeerGone,
          reason: "control_silent",
        });
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });

    test("backpressure: enforces maxConnsPerHost across pending + active and closes pending on drain", async () => {
      vi.useFakeTimers({ now: 40_000 });
      const { engine, cleanup } = makeEngine({ attachDeadlineMs: 10_000 });
      try {
        const identity = await createHostIdentity();
        const hello = await createSampleHello();
        const host = await connectHost(engine, harness, identity, {
          joinSecret: "test-join-secret",
        });

        const token = "test-cap-token";
        host.peer.deliverText(
          JSON.stringify({
            type: "credential-install",
            reqId: "cap-1",
            deviceId: "dev-cap-1",
            resumeTokenHash: await sha256B64Url(token),
            expiresAt: Date.now() + 60_000,
          }),
        );
        await waitForSent(host.peer, 2);

        const waiting: MockPeer[] = [];
        for (let i = 0; i < RELAY_LIMITS.maxConnsPerHost; i += 1) {
          const client = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
          engine.handleClientConnect(client.socket, {}, identity.relayHostId);
          client.deliverText(
            JSON.stringify({
              type: "relay-auth",
              v: RELAY_PROTOCOL_VERSION,
              credential: token,
              e2eeHello: hello,
            }),
          );
          await waitForSent(host.peer, 3 + i);
          waiting.push(client);
        }

        const overflow = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(overflow.socket, {}, identity.relayHostId);
        expect(overflow.closedInfo()).toEqual({
          code: RelayCloseCode.OverloadedOrWedged,
          reason: "host_conn_limit",
        });

        engine.drain(5000, "maintenance");
        for (const client of waiting) {
          expect(client.closedInfo()).toEqual({
            code: RelayCloseCode.Draining,
            reason: "draining",
          });
        }
        const afterDrain = harness.createPeer(RELAY_LIMITS.maxDataFrameBytes);
        engine.handleClientConnect(afterDrain.socket, {}, identity.relayHostId);
        expect(afterDrain.closedInfo()).toEqual({
          code: RelayCloseCode.Draining,
          reason: "draining",
        });
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });
  });
}
