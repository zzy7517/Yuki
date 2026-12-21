/**
 * Persistent host identity keypair (`<dataDir>/relay-keypair.json`, mode 0600).
 *
 * Security invariant: if the file already exists on disk but cannot be read or parsed,
 * throw and refuse to regenerate it — silently regenerating would orphan every paired phone.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  deriveRelayHostId,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  importX25519PrivateKey,
  importX25519PublicKey,
  type SerializedKeyPair,
  type SubtleCryptoKey,
} from "@yuki/relay-contract";

interface StoredRelayKeypair {
  readonly v: 1;
  readonly relayHostId: string;
  readonly x25519: SerializedKeyPair;
  readonly ed25519: SerializedKeyPair;
}

export interface HostRelayIdentity {
  readonly relayHostId: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly x25519PublicKey: SubtleCryptoKey;
  readonly x25519PrivateKey: SubtleCryptoKey;
  readonly ed25519PublicKey: SubtleCryptoKey;
  readonly ed25519PrivateKey: SubtleCryptoKey;
}

export const KEYPAIR_FILENAME = "relay-keypair.json";

export async function loadOrCreateHostRelayIdentity(
  dataDir: string,
): Promise<HostRelayIdentity> {
  const filePath = join(dataDir, KEYPAIR_FILENAME);
  if (existsSync(filePath)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      throw new Error(
        `relay keypair at ${filePath} exists but cannot be read (refusing to regenerate): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `relay keypair at ${filePath} is corrupt JSON (refusing to regenerate)`,
        { cause: error },
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as Record<string, unknown>).v !== 1
    ) {
      throw new Error(
        `relay keypair at ${filePath} has invalid format (refusing to regenerate)`,
      );
    }
    const stored = parsed as StoredRelayKeypair;
    if (
      typeof stored.relayHostId !== "string" ||
      typeof stored.x25519?.publicKeyB64 !== "string" ||
      typeof stored.x25519?.privateKeyPkcs8B64 !== "string" ||
      typeof stored.ed25519?.publicKeyB64 !== "string" ||
      typeof stored.ed25519?.privateKeyPkcs8B64 !== "string"
    ) {
      throw new Error(
        `relay keypair at ${filePath} is missing required fields (refusing to regenerate)`,
      );
    }
    const derived = await deriveRelayHostId(stored.x25519.publicKeyB64);
    if (derived !== stored.relayHostId) {
      throw new Error(
        `relay keypair at ${filePath} has mismatched relayHostId (refusing to regenerate)`,
      );
    }
    const [
      x25519PublicKey,
      x25519PrivateKey,
      ed25519PublicKey,
      ed25519PrivateKey,
    ] = await Promise.all([
      importX25519PublicKey(stored.x25519.publicKeyB64),
      importX25519PrivateKey(stored.x25519.privateKeyPkcs8B64),
      importEd25519PublicKey(stored.ed25519.publicKeyB64),
      importEd25519PrivateKey(stored.ed25519.privateKeyPkcs8B64),
    ]);
    chmodSync(filePath, 0o600);
    return {
      relayHostId: stored.relayHostId,
      hostX25519PubB64: stored.x25519.publicKeyB64,
      hostEd25519PubB64: stored.ed25519.publicKeyB64,
      x25519PublicKey,
      x25519PrivateKey,
      ed25519PublicKey,
      ed25519PrivateKey,
    };
  }

  const [xPair, edPair] = await Promise.all([
    generateX25519KeyPair(),
    generateEd25519KeyPair(),
  ]);
  const [xSer, edSer] = await Promise.all([
    exportKeyPair(xPair),
    exportKeyPair(edPair),
  ]);
  const relayHostId = await deriveRelayHostId(xSer.publicKeyB64);
  const record: StoredRelayKeypair = {
    v: 1,
    relayHostId,
    x25519: xSer,
    ed25519: edSer,
  };
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(filePath, 0o600);
  return {
    relayHostId,
    hostX25519PubB64: xSer.publicKeyB64,
    hostEd25519PubB64: edSer.publicKeyB64,
    x25519PublicKey: xPair.publicKey,
    x25519PrivateKey: xPair.privateKey,
    ed25519PublicKey: edPair.publicKey,
    ed25519PrivateKey: edPair.privateKey,
  };
}
