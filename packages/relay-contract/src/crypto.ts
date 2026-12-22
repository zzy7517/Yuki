/**
 * Pure WebCrypto primitives for Yuki Relay:
 * - Self-certifying host ID (`sha256(hostX25519Pub).base64url[:16]`)
 * - Ed25519 host control challenge/proof and device authentication signatures
 * - Noise-IK-style dual-X25519 + HKDF-SHA256 + AES-256-GCM E2EE v1 session framing
 *   with 42-byte AAD header, strict 64-bit monotonic replay counters, and failure lockout.
 */
import {
  E2EE_VERSION,
  E2eeDirection,
  RELAY_LIMITS,
  type E2eeDirectionValue,
  type E2eeHello,
  type E2eePayloadTypeValue,
  type E2eeReady,
} from "./protocol";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Copy into a fresh ArrayBuffer-backed Uint8Array for strict WebCrypto BufferSource types. */
function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

export function concatBytes(
  ...parts: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function base64UrlToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + "=".repeat(pad));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function randomTokenB64Url(byteLength = 32): string {
  return bytesToBase64Url(randomBytes(byteLength));
}

export async function sha256Bytes(
  data: Uint8Array | string,
): Promise<Uint8Array<ArrayBuffer>> {
  const input =
    typeof data === "string"
      ? copyBytes(encoder.encode(data))
      : copyBytes(data);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

export async function sha256B64Url(data: Uint8Array | string): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(data));
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = await sha256Bytes(data);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

// ------------------------------------------------------------------- Key generation & serialization

export type SubtleCryptoKey = Awaited<
  ReturnType<typeof globalThis.crypto.subtle.importKey>
>;

export interface SubtleKeyPair {
  readonly publicKey: SubtleCryptoKey;
  readonly privateKey: SubtleCryptoKey;
}

export interface SerializedKeyPair {
  readonly publicKeyB64: string;
  readonly privateKeyPkcs8B64: string;
}

export async function generateX25519KeyPair(): Promise<SubtleKeyPair> {
  return (await globalThis.crypto.subtle.generateKey(
    { name: "X25519" } as never,
    true,
    ["deriveBits"],
  )) as SubtleKeyPair;
}

export async function generateEd25519KeyPair(): Promise<SubtleKeyPair> {
  return (await globalThis.crypto.subtle.generateKey(
    { name: "Ed25519" } as never,
    true,
    ["sign", "verify"],
  )) as SubtleKeyPair;
}

export async function exportKeyPair(
  pair: SubtleKeyPair,
): Promise<SerializedKeyPair> {
  const [pubRaw, privPkcs8] = await Promise.all([
    globalThis.crypto.subtle.exportKey("raw", pair.publicKey),
    globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey),
  ]);
  return {
    publicKeyB64: bytesToBase64Url(new Uint8Array(pubRaw)),
    privateKeyPkcs8B64: bytesToBase64Url(new Uint8Array(privPkcs8)),
  };
}

export async function importX25519PublicKey(
  publicKeyB64: string,
): Promise<SubtleCryptoKey> {
  return await globalThis.crypto.subtle.importKey(
    "raw",
    base64UrlToBytes(publicKeyB64),
    { name: "X25519" } as never,
    true,
    [],
  );
}

export async function importX25519PrivateKey(
  privateKeyPkcs8B64: string,
): Promise<SubtleCryptoKey> {
  return await globalThis.crypto.subtle.importKey(
    "pkcs8",
    base64UrlToBytes(privateKeyPkcs8B64),
    { name: "X25519" } as never,
    false,
    ["deriveBits"],
  );
}

export async function importEd25519PublicKey(
  publicKeyB64: string,
): Promise<SubtleCryptoKey> {
  return await globalThis.crypto.subtle.importKey(
    "raw",
    base64UrlToBytes(publicKeyB64),
    { name: "Ed25519" } as never,
    true,
    ["verify"],
  );
}

export async function importEd25519PrivateKey(
  privateKeyPkcs8B64: string,
): Promise<SubtleCryptoKey> {
  return await globalThis.crypto.subtle.importKey(
    "pkcs8",
    base64UrlToBytes(privateKeyPkcs8B64),
    { name: "Ed25519" } as never,
    false,
    ["sign"],
  );
}

/**
 * Self-certifying host ID derived from its pinned X25519 public key:
 * `base64url(sha256(rawPublicKey)).slice(0, 16)`.
 */
export async function deriveRelayHostId(
  hostX25519PubB64: string,
): Promise<string> {
  const digest = await sha256B64Url(base64UrlToBytes(hostX25519PubB64));
  return digest.slice(0, 16);
}

export async function signEd25519(
  privateKey: SubtleCryptoKey,
  message: Uint8Array | string,
): Promise<string> {
  const input =
    typeof message === "string"
      ? copyBytes(encoder.encode(message))
      : copyBytes(message);
  const sig = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" } as never,
    privateKey,
    input,
  );
  return bytesToBase64Url(new Uint8Array(sig));
}

export async function verifyEd25519(
  publicKey: SubtleCryptoKey,
  signatureB64: string,
  message: Uint8Array | string,
): Promise<boolean> {
  const input =
    typeof message === "string"
      ? copyBytes(encoder.encode(message))
      : copyBytes(message);
  try {
    return await globalThis.crypto.subtle.verify(
      { name: "Ed25519" } as never,
      publicKey,
      base64UrlToBytes(signatureB64),
      input,
    );
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------- Host control proof transcript

export interface HostProofInputs {
  readonly relayHostId: string;
  readonly relayEpoch: number;
  readonly challengeId: string;
  readonly nonceB64: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
}

export function buildHostProofTranscript(inputs: HostProofInputs): string {
  return [
    "yuki-relay-host-proof-v1",
    inputs.relayHostId,
    String(inputs.relayEpoch),
    inputs.challengeId,
    inputs.nonceB64,
    inputs.hostX25519PubB64,
    inputs.hostEd25519PubB64,
  ].join("\n");
}

// ------------------------------------------------------------------- E2EE v1 key schedule & framing

/**
 * Header layout (42 bytes, used verbatim as AES-256-GCM AAD):
 * - [0..32)  sessionId (32B)
 * - [32]     direction (1B: 1 = client->host, 2 = host->client)
 * - [33]     payloadType (1B: 1 = wire-text, 2 = auth-json, 3 = binary)
 * - [34..42) counter (8B big-endian unsigned integer, strictly monotonic per direction+type)
 */
export const E2EE_HEADER_BYTES = 42;
export const E2EE_TAG_BYTES = 16;

export interface E2eeTranscriptInputs {
  readonly relayHostId: string;
  readonly hostX25519PubB64: string;
  readonly hello: E2eeHello;
  readonly ready: E2eeReady;
}

export async function computeE2eeTranscriptHash(
  inputs: E2eeTranscriptInputs,
): Promise<Uint8Array<ArrayBuffer>> {
  const canonical = [
    `yuki-e2ee-v${String(E2EE_VERSION)}`,
    inputs.relayHostId,
    inputs.hostX25519PubB64,
    inputs.hello.clientEphemeralPubB64,
    inputs.hello.clientNonceB64,
    inputs.ready.sessionIdB64,
    inputs.ready.hostEphemeralPubB64,
    inputs.ready.hostNonceB64,
  ].join("\n");
  return await sha256Bytes(canonical);
}

async function deriveX25519Bits(
  privateKey: SubtleCryptoKey,
  publicKey: SubtleCryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "X25519", public: publicKey } as never,
    privateKey,
    256,
  );
  return new Uint8Array(bits);
}

async function deriveDirectionKeys(
  ikm: Uint8Array<ArrayBuffer>,
  clientNonce: Uint8Array<ArrayBuffer>,
  hostNonce: Uint8Array<ArrayBuffer>,
  transcriptHash: Uint8Array<ArrayBuffer>,
): Promise<{ c2h: SubtleCryptoKey; h2c: SubtleCryptoKey }> {
  const label = encoder.encode(`yuki-e2ee-v${String(E2EE_VERSION)}`);
  const salt = await sha256Bytes(concatBytes(label, clientNonce, hostNonce));
  const info = concatBytes(label, transcriptHash);
  const hkdfKey = await globalThis.crypto.subtle.importKey(
    "raw",
    ikm,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const material = new Uint8Array(
    await globalThis.crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      hkdfKey,
      512,
    ),
  );
  const [c2h, h2c] = await Promise.all([
    globalThis.crypto.subtle.importKey(
      "raw",
      copyBytes(material.subarray(0, 32)),
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    ),
    globalThis.crypto.subtle.importKey(
      "raw",
      copyBytes(material.subarray(32, 64)),
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);
  return { c2h, h2c };
}

function buildIv(
  direction: E2eeDirectionValue,
  payloadType: E2eePayloadTypeValue,
  counter: bigint,
): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  iv[0] = direction;
  iv[1] = payloadType;
  iv[2] = 0;
  iv[3] = 0;
  new DataView(iv.buffer).setBigUint64(4, counter, false);
  return iv;
}

function buildHeader(
  sessionId: Uint8Array<ArrayBuffer>,
  direction: E2eeDirectionValue,
  payloadType: E2eePayloadTypeValue,
  counter: bigint,
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(E2EE_HEADER_BYTES);
  header.set(sessionId, 0);
  header[32] = direction;
  header[33] = payloadType;
  new DataView(header.buffer).setBigUint64(34, counter, false);
  return header;
}

export class E2eeDecryptError extends Error {
  readonly lockedOut: boolean;
  constructor(message: string, lockedOut = false) {
    super(message);
    this.name = "E2eeDecryptError";
    this.lockedOut = lockedOut;
  }
}

export interface DecryptedFrame {
  readonly payloadType: E2eePayloadTypeValue;
  readonly counter: bigint;
  readonly plaintext: Uint8Array<ArrayBuffer>;
}

/**
 * Stateful E2EE v1 cipher session with independent directional keys, strict per-(direction,type)
 * 64-bit monotonic counters, and 5-consecutive-failure lockout.
 */
export class E2eeSession {
  readonly sessionId: Uint8Array<ArrayBuffer>;
  readonly transcriptHashB64: string;
  readonly #sendDirection: E2eeDirectionValue;
  readonly #recvDirection: E2eeDirectionValue;
  readonly #sendKey: SubtleCryptoKey;
  readonly #recvKey: SubtleCryptoKey;
  readonly #sendCounters = new Map<E2eePayloadTypeValue, bigint>();
  readonly #recvCounters = new Map<E2eePayloadTypeValue, bigint>();
  #consecutiveFailures = 0;
  #lockedOut = false;

  private constructor(options: {
    sessionId: Uint8Array<ArrayBuffer>;
    transcriptHashB64: string;
    role: "client" | "host";
    c2h: SubtleCryptoKey;
    h2c: SubtleCryptoKey;
  }) {
    this.sessionId = options.sessionId;
    this.transcriptHashB64 = options.transcriptHashB64;
    if (options.role === "client") {
      this.#sendDirection = E2eeDirection.ClientToHost;
      this.#recvDirection = E2eeDirection.HostToClient;
      this.#sendKey = options.c2h;
      this.#recvKey = options.h2c;
    } else {
      this.#sendDirection = E2eeDirection.HostToClient;
      this.#recvDirection = E2eeDirection.ClientToHost;
      this.#sendKey = options.h2c;
      this.#recvKey = options.c2h;
    }
  }

  static async forClient(options: {
    relayHostId: string;
    hostX25519PubB64: string;
    clientEphemeralPrivateKey: SubtleCryptoKey;
    hello: E2eeHello;
    ready: E2eeReady;
  }): Promise<E2eeSession> {
    const sessionId = base64UrlToBytes(options.ready.sessionIdB64);
    if (sessionId.byteLength !== 32) {
      throw new Error("E2EE sessionId must be 32 bytes");
    }
    const [hostEphPub, hostStaticPub, transcriptHash] = await Promise.all([
      importX25519PublicKey(options.ready.hostEphemeralPubB64),
      importX25519PublicKey(options.hostX25519PubB64),
      computeE2eeTranscriptHash({
        relayHostId: options.relayHostId,
        hostX25519PubB64: options.hostX25519PubB64,
        hello: options.hello,
        ready: options.ready,
      }),
    ]);
    const [ee, es] = await Promise.all([
      deriveX25519Bits(options.clientEphemeralPrivateKey, hostEphPub),
      deriveX25519Bits(options.clientEphemeralPrivateKey, hostStaticPub),
    ]);
    const keys = await deriveDirectionKeys(
      concatBytes(ee, es),
      base64UrlToBytes(options.hello.clientNonceB64),
      base64UrlToBytes(options.ready.hostNonceB64),
      transcriptHash,
    );
    return new E2eeSession({
      sessionId,
      transcriptHashB64: bytesToBase64Url(transcriptHash),
      role: "client",
      c2h: keys.c2h,
      h2c: keys.h2c,
    });
  }

  static async forHost(options: {
    relayHostId: string;
    hostX25519PubB64: string;
    hostStaticPrivateKey: SubtleCryptoKey;
    hostEphemeralPrivateKey: SubtleCryptoKey;
    hello: E2eeHello;
    ready: E2eeReady;
  }): Promise<E2eeSession> {
    const sessionId = base64UrlToBytes(options.ready.sessionIdB64);
    if (sessionId.byteLength !== 32) {
      throw new Error("E2EE sessionId must be 32 bytes");
    }
    const [clientEphPub, transcriptHash] = await Promise.all([
      importX25519PublicKey(options.hello.clientEphemeralPubB64),
      computeE2eeTranscriptHash({
        relayHostId: options.relayHostId,
        hostX25519PubB64: options.hostX25519PubB64,
        hello: options.hello,
        ready: options.ready,
      }),
    ]);
    const [ee, es] = await Promise.all([
      deriveX25519Bits(options.hostEphemeralPrivateKey, clientEphPub),
      deriveX25519Bits(options.hostStaticPrivateKey, clientEphPub),
    ]);
    const keys = await deriveDirectionKeys(
      concatBytes(ee, es),
      base64UrlToBytes(options.hello.clientNonceB64),
      base64UrlToBytes(options.ready.hostNonceB64),
      transcriptHash,
    );
    return new E2eeSession({
      sessionId,
      transcriptHashB64: bytesToBase64Url(transcriptHash),
      role: "host",
      c2h: keys.c2h,
      h2c: keys.h2c,
    });
  }

  get lockedOut(): boolean {
    return this.#lockedOut;
  }

  async encrypt(
    payloadType: E2eePayloadTypeValue,
    plaintext: Uint8Array | string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (this.#lockedOut) {
      throw new E2eeDecryptError("E2EE session is locked out", true);
    }
    const counter = this.#sendCounters.get(payloadType) ?? 0n;
    this.#sendCounters.set(payloadType, counter + 1n);
    const header = buildHeader(
      this.sessionId,
      this.#sendDirection,
      payloadType,
      counter,
    );
    const iv = buildIv(this.#sendDirection, payloadType, counter);
    const body =
      typeof plaintext === "string"
        ? copyBytes(encoder.encode(plaintext))
        : copyBytes(plaintext);
    const ciphertext = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: header },
        this.#sendKey,
        body,
      ),
    );
    return concatBytes(header, ciphertext);
  }

  async decrypt(frame: Uint8Array): Promise<DecryptedFrame> {
    if (this.#lockedOut) {
      throw new E2eeDecryptError("E2EE session is locked out", true);
    }
    const fail = (reason: string): never => {
      this.#consecutiveFailures += 1;
      if (this.#consecutiveFailures >= RELAY_LIMITS.maxDecryptFailures) {
        this.#lockedOut = true;
      }
      throw new E2eeDecryptError(reason, this.#lockedOut);
    };

    if (frame.byteLength < E2EE_HEADER_BYTES + E2EE_TAG_BYTES) {
      fail("E2EE frame too short");
    }
    for (let i = 0; i < 32; i += 1) {
      if (frame[i] !== this.sessionId[i]) {
        fail("E2EE sessionId mismatch");
      }
    }
    const direction = frame[32];
    if (direction !== this.#recvDirection) {
      fail("E2EE unexpected frame direction");
    }
    const payloadType = frame[33] as E2eePayloadTypeValue;
    if (payloadType !== 1 && payloadType !== 2 && payloadType !== 3) {
      fail("E2EE unknown payload type");
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const counter = view.getBigUint64(34, false);
    const expected = this.#recvCounters.get(payloadType) ?? 0n;
    if (counter !== expected) {
      fail(
        counter < expected
          ? "E2EE counter replay detected"
          : "E2EE counter gap detected",
      );
    }
    const header = copyBytes(frame.subarray(0, E2EE_HEADER_BYTES));
    const ciphertext = copyBytes(frame.subarray(E2EE_HEADER_BYTES));
    const iv = buildIv(this.#recvDirection, payloadType, counter);
    let decrypted: ArrayBuffer;
    try {
      decrypted = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: header },
        this.#recvKey,
        ciphertext,
      );
    } catch {
      fail("E2EE authentication tag verification failed");
    }
    this.#consecutiveFailures = 0;
    this.#recvCounters.set(payloadType, counter + 1n);
    return {
      payloadType,
      counter,
      plaintext: new Uint8Array(decrypted!),
    };
  }

  decodeText(frame: DecryptedFrame): string {
    return decoder.decode(frame.plaintext);
  }
}

export function buildDeviceAuthMessage(
  transcriptHashB64: string,
  deviceId: string,
  mode: "pair" | "device",
  pairNonce?: string,
): string {
  return [
    "yuki-device-auth-v1",
    mode,
    deviceId,
    transcriptHashB64,
    pairNonce ?? "",
  ].join("\n");
}
