import { describe, expect, test } from "vitest";
import {
  beginRotation,
  buildDeviceAuthMessage,
  buildHostProofTranscript,
  commitRotation,
  deriveRelayHostId,
  dialCandidates,
  discardRejectedPending,
  E2EE_VERSION,
  E2eeDecryptError,
  E2eePayloadType,
  E2eeSession,
  encodePairingOffer,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  needsRotation,
  parsePairingOffer,
  promoteAcceptedPending,
  randomTokenB64Url,
  RELAY_LIMITS,
  signEd25519,
  verifyEd25519,
  type E2eeHello,
  type E2eeReady,
  type PairingOfferV2,
} from "../src/index";

describe("relay-contract crypto & E2EE v1", () => {
  test("derives deterministic 16-char relayHostId and verifies host proof", async () => {
    const x25519 = await exportKeyPair(await generateX25519KeyPair());
    const ed25519Pair = await generateEd25519KeyPair();
    const ed25519 = await exportKeyPair(ed25519Pair);

    const id1 = await deriveRelayHostId(x25519.publicKeyB64);
    const id2 = await deriveRelayHostId(x25519.publicKeyB64);
    expect(id1).toBe(id2);
    expect(id1).toHaveLength(16);

    const transcript = buildHostProofTranscript({
      relayHostId: id1,
      relayEpoch: 1,
      challengeId: "ch-1",
      nonceB64: randomTokenB64Url(32),
      hostX25519PubB64: x25519.publicKeyB64,
      hostEd25519PubB64: ed25519.publicKeyB64,
    });
    const sig = await signEd25519(ed25519Pair.privateKey, transcript);
    const pub = await importEd25519PublicKey(ed25519.publicKeyB64);
    expect(await verifyEd25519(pub, sig, transcript)).toBe(true);
    expect(await verifyEd25519(pub, sig, `${transcript}tampered`)).toBe(false);
  });

  test("encrypts/decrypts bidirectionally, rejects replay, AAD tamper, and locks out after 5 failures", async () => {
    const hostStatic = await generateX25519KeyPair();
    const hostStaticSer = await exportKeyPair(hostStatic);
    const relayHostId = await deriveRelayHostId(hostStaticSer.publicKeyB64);

    const clientEph = await generateX25519KeyPair();
    const hostEph = await generateX25519KeyPair();
    const hello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const ready: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: (await exportKeyPair(hostEph)).publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };

    const clientSession = await E2eeSession.forClient({
      relayHostId,
      hostX25519PubB64: hostStaticSer.publicKeyB64,
      clientEphemeralPrivateKey: clientEph.privateKey,
      hello,
      ready,
    });
    const hostSession = await E2eeSession.forHost({
      relayHostId,
      hostX25519PubB64: hostStaticSer.publicKeyB64,
      hostStaticPrivateKey: hostStatic.privateKey,
      hostEphemeralPrivateKey: hostEph.privateKey,
      hello,
      ready,
    });
    expect(clientSession.transcriptHashB64).toBe(hostSession.transcriptHashB64);

    // Bidirectional encryption
    const ct1 = await clientSession.encrypt(
      E2eePayloadType.WireText,
      "hello host",
    );
    const pt1 = await hostSession.decrypt(ct1);
    expect(hostSession.decodeText(pt1)).toBe("hello host");
    expect(pt1.counter).toBe(0n);

    const ct2 = await hostSession.encrypt(
      E2eePayloadType.WireText,
      "hello phone",
    );
    const pt2 = await clientSession.decrypt(ct2);
    expect(clientSession.decodeText(pt2)).toBe("hello phone");

    // Replay rejected
    await expect(hostSession.decrypt(ct1)).rejects.toThrow(E2eeDecryptError);

    // Dropped / skipped frame (counter gap > expected) rejected without advancing counter
    const ct3 = await clientSession.encrypt(
      E2eePayloadType.WireText,
      "frame 1",
    );
    const ct4 = await clientSession.encrypt(
      E2eePayloadType.WireText,
      "frame 2",
    );
    await expect(hostSession.decrypt(ct4)).rejects.toThrow(/counter gap/iu);

    // AAD header tamper rejected
    const tampered = new Uint8Array(ct3);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await expect(hostSession.decrypt(tampered)).rejects.toThrow(
      E2eeDecryptError,
    );

    // Valid next expected frames decrypt in strict order and reset failure count
    const okFrame = await hostSession.decrypt(ct3);
    expect(hostSession.decodeText(okFrame)).toBe("frame 1");
    const okFrame2 = await hostSession.decrypt(ct4);
    expect(hostSession.decodeText(okFrame2)).toBe("frame 2");

    // 5 consecutive failures trigger lockout
    const bad = new Uint8Array(ct4);
    bad[bad.byteLength - 1] = (bad[bad.byteLength - 1] ?? 0) ^ 0x01;
    for (let i = 0; i < RELAY_LIMITS.maxDecryptFailures - 1; i += 1) {
      await expect(hostSession.decrypt(bad)).rejects.toThrow(E2eeDecryptError);
      expect(hostSession.lockedOut).toBe(false);
    }
    await expect(hostSession.decrypt(bad)).rejects.toThrow(E2eeDecryptError);
    expect(hostSession.lockedOut).toBe(true);
  });

  test("mismatched host static key fails decryption (prevents MITM)", async () => {
    const realHost = await generateX25519KeyPair();
    const mitmHost = await generateX25519KeyPair();
    const realPub = (await exportKeyPair(realHost)).publicKeyB64;
    const mitmPub = (await exportKeyPair(mitmHost)).publicKeyB64;
    const relayHostId = await deriveRelayHostId(realPub);

    const clientEph = await generateX25519KeyPair();
    const hostEph = await generateX25519KeyPair();
    const hello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: (await exportKeyPair(clientEph)).publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const ready: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: (await exportKeyPair(hostEph)).publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };

    const clientSession = await E2eeSession.forClient({
      relayHostId,
      hostX25519PubB64: realPub,
      clientEphemeralPrivateKey: clientEph.privateKey,
      hello,
      ready,
    });
    const mitmSession = await E2eeSession.forHost({
      relayHostId,
      hostX25519PubB64: mitmPub,
      hostStaticPrivateKey: mitmHost.privateKey,
      hostEphemeralPrivateKey: hostEph.privateKey,
      hello,
      ready,
    });

    const ct = await clientSession.encrypt(E2eePayloadType.WireText, "secret");
    await expect(mitmSession.decrypt(ct)).rejects.toThrow(E2eeDecryptError);
  });

  test("device auth signing binds mode, deviceId, and transcript", async () => {
    const dev = await generateEd25519KeyPair();
    const msg = buildDeviceAuthMessage("hash123", "dev-1", "device");
    const sig = await signEd25519(dev.privateKey, msg);
    expect(await verifyEd25519(dev.publicKey, sig, msg)).toBe(true);
    expect(
      await verifyEd25519(
        dev.publicKey,
        sig,
        buildDeviceAuthMessage("hash999", "dev-1", "device"),
      ),
    ).toBe(false);
  });
});

describe("pairing offer v2", () => {
  test("roundtrips yuki://pair?v=2 link and rejects malformed input", () => {
    const offer: PairingOfferV2 = {
      v: 2,
      relayHostId: "abcd1234efgh5678",
      hostName: "macbook",
      hostX25519PubB64: "xpub",
      hostEd25519PubB64: "epub",
      directOrigins: ["http://192.168.1.10:8788"],
      pairNonce: "nonce-1",
      expiresAt: 1_700_000_000_000,
      relay: {
        url: "ws://192.168.1.10:8799",
        relayEpoch: 1,
        inviteToken: "inv-token",
        inviteExpiresAt: 1_700_000_000_000,
      },
      mode: "relay-only",
    };
    const uri = encodePairingOffer(offer);
    expect(uri.startsWith("yuki://pair?v=2&code=")).toBe(true);
    expect(parsePairingOffer(uri)).toEqual(offer);
    expect(
      parsePairingOffer("yuki://connect?address=http://127.0.0.1:8788"),
    ).toBeUndefined();
    expect(
      parsePairingOffer("yuki://pair?v=2&code=not-base64!!!"),
    ).toBeUndefined();
  });
});

describe("crash-safe credential rotation", () => {
  test("persists pending before commit, keeps grace, and recovers on crash", () => {
    const t0 = 1_000_000;
    const initial = {
      current: { token: "tok-1", expiresAt: t0 + RELAY_LIMITS.resumeTtlMs },
    };
    expect(needsRotation(initial, t0)).toBe(false);
    expect(needsRotation(initial, t0 + RELAY_LIMITS.resumeTtlMs * 0.6)).toBe(
      true,
    );

    // Begin rotation
    const mid = beginRotation(initial, {
      reqId: "req-1",
      token: "tok-2",
      createdAt: t0 + 100,
    });
    expect(dialCandidates(mid, t0 + 100).map((c) => c.token)).toEqual([
      "tok-2",
      "tok-1",
    ]);

    // Crash recovery path A: pending rejected -> discard pending, fall back to current
    const rolledBack = discardRejectedPending(mid);
    expect(dialCandidates(rolledBack, t0 + 200).map((c) => c.token)).toEqual([
      "tok-1",
    ]);

    // Crash recovery path B: pending accepted -> promote to current + grace
    const promoted = promoteAcceptedPending(
      mid,
      t0 + 200 + RELAY_LIMITS.resumeTtlMs,
      t0 + 200,
    );
    expect(promoted.current?.token).toBe("tok-2");
    expect(promoted.grace?.token).toBe("tok-1");
    expect(promoted.pending).toBeUndefined();

    // Normal commit path
    const committed = commitRotation(
      mid,
      "req-1",
      t0 + 200 + RELAY_LIMITS.resumeTtlMs,
      t0 + 200,
    );
    expect(committed.current?.token).toBe("tok-2");
    expect(committed.grace?.token).toBe("tok-1");
  });
});
