import { WebSocket, type RawData } from "ws";
import { isRecord, parseJson } from "@yuki/json";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  randomTokenB64Url,
  RELAY_LIMITS,
  RelayCloseCode,
  signEd25519,
  verifyEd25519,
  type DecryptedFrame,
  type E2eeAuth,
  type E2eeAuthenticated,
  type E2eeReady,
  type E2eeRelayAvailable,
  type E2eeHello,
  type RelayClientHelloFrame,
  type E2eeRotateCredentialRequest,
  type E2eeRotateCredentialResult,
  type HostToRelayControl,
  type RelayToHostControl,
  type SubtleCryptoKey,
} from "@yuki/relay-contract";
import type { Connection } from "../pipe/connection";
import type { PipeServer } from "../pipe/serve";
import type { HostRelayIdentity } from "./keypair";
import type { PairedDevices } from "./devices";

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;

interface PendingPairNonce {
  readonly direct: boolean;
  readonly expiresAt: number;
}

/** A pair nonce is valid only on its issuing transport (direct vs relay) and strictly before expiry. */
function isPairNonceValid(
  pending: PendingPairNonce | undefined,
  legDirect: boolean,
  now: number,
): pending is PendingPairNonce {
  return (
    pending !== undefined &&
    pending.direct === legDirect &&
    pending.expiresAt > now
  );
}

interface ActiveDataLeg {
  readonly direct: boolean;
  notifyRelay?: () => void;
  readonly connId: string;
  deviceId: string | undefined;
  connection: Connection | undefined;
  close: (code?: number, reason?: string) => void;
}

type PayloadType = (typeof E2eePayloadType)[keyof typeof E2eePayloadType];

interface LegChannel {
  readonly leg: ActiveDataLeg;
  readonly session: E2eeSession;
  readonly isLegClosed: () => boolean;
  clearAuthTimer(): void;
  readonly sendEncrypted: (type: PayloadType, payload: string) => Promise<void>;
  readonly flushed: () => Promise<void>;
}

async function readDeviceKey(
  raw: string,
): Promise<SubtleCryptoKey | undefined> {
  try {
    return await importEd25519PublicKey(raw);
  } catch {
    return undefined;
  }
}

function messageBytes(raw: RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  return Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
}

interface RelayDataContext {
  readonly pipe: PipeServer;
  readonly identity: HostRelayIdentity;
  readonly devices: PairedDevices;
  readonly warn: (message: string) => void;
  push(): void;
  connected(): boolean;
  relayUrl(): string | undefined;
  controlRequest(
    reqId: string,
    message: HostToRelayControl,
  ): Promise<RelayToHostControl>;
}

interface DataRoute {
  readonly generation: number;
  readonly dialUrl: string;
  current(): boolean;
}

type ClientControl = E2eeAuth | E2eeRotateCredentialRequest;

function isClientControl(value: unknown): value is ClientControl {
  if (!isRecord(value)) {
    return false;
  }
  if (value.type === "e2ee-rotate-credential") {
    return (
      typeof value.reqId === "string" &&
      typeof value.resumeTokenHash === "string"
    );
  }
  if (
    value.type !== "e2ee-auth" ||
    value.v !== E2EE_VERSION ||
    typeof value.transcriptHashB64 !== "string" ||
    typeof value.deviceId !== "string" ||
    typeof value.signatureB64 !== "string"
  ) {
    return false;
  }
  if (value.mode === "device") {
    return true;
  }
  return (
    value.mode === "pair" &&
    typeof value.pairNonce === "string" &&
    typeof value.deviceName === "string" &&
    typeof value.devicePubKeyB64 === "string" &&
    typeof value.resumeTokenHash === "string" &&
    typeof value.installReqId === "string"
  );
}

function readClientControl(text: string): ClientControl | undefined {
  try {
    const value = parseJson(text);
    return isClientControl(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Own the authenticated client connections separately from the relay's control socket.
 * An established leg survives a control reconnect. A pending leg belongs to its opening route. */
export class RelayDataLegs {
  readonly #context: RelayDataContext;
  readonly #activeLegs = new Map<string, ActiveDataLeg>();
  readonly #pairNonces = new Map<string, PendingPairNonce>();

  constructor(context: RelayDataContext) {
    this.#context = context;
  }

  get size(): number {
    return this.#activeLegs.size;
  }

  connectedDevices(): Set<string> {
    const ids = new Set<string>();
    for (const leg of this.#activeLegs.values()) {
      if (leg.deviceId !== undefined) {
        ids.add(leg.deviceId);
      }
    }
    return ids;
  }

  issuePairNonce(expiresAt: number, direct = false): string {
    const nonce = randomTokenB64Url(24);
    this.#sweepExpiredNonces();
    this.#pairNonces.set(nonce, { expiresAt, direct });
    return nonce;
  }

  closeAll(reason: string): void {
    const current = [...this.#activeLegs.values()];
    for (const leg of current) {
      if (!leg.direct || reason === "host_stopping") {
        leg.close(RelayCloseCode.PeerGone, reason);
      }
    }
    for (const [key, nonce] of this.#pairNonces) {
      if (!nonce.direct || reason === "host_stopping") {
        this.#pairNonces.delete(key);
      }
    }
  }

  relayAvailable(): void {
    for (const leg of this.#activeLegs.values()) {
      leg.notifyRelay?.();
    }
  }

  closeDevice(deviceId: string): void {
    const current = [...this.#activeLegs.values()];
    for (const leg of current) {
      if (leg.deviceId === deviceId) {
        leg.close(RelayCloseCode.BadCredential, "device_revoked");
      }
    }
  }

  async open(
    open: Extract<RelayToHostControl, { type: "conn-open" }>,
    route: DataRoute,
  ): Promise<void> {
    const { session, e2eeReady } = await this.#prepare(open.e2eeHello);
    if (!route.current() || this.#activeLegs.has(open.connId)) {
      return;
    }
    const dataWs = new WebSocket(
      `${route.dialUrl}/v1/host/data/${encodeURIComponent(open.connId)}`,
      {
        headers: {
          "x-yuki-conn-ticket": open.connTicket,
          "x-yuki-generation": String(route.generation),
          "x-yuki-e2ee-ready": Buffer.from(
            JSON.stringify(e2eeReady),
            "utf8",
          ).toString("base64url"),
        },
      },
    );
    this.#attach(open.connId, dataWs, session, false, open.deviceId);
  }

  /** Only the private Devbox socket may enter here. Signatures are still mandatory. */
  async acceptDirect(
    ws: WebSocket,
    hello: E2eeHello,
    relayEpoch: number,
  ): Promise<void> {
    const { session, e2eeReady } = await this.#prepare(hello);
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.#activeLegs.size >= RELAY_LIMITS.maxConnsPerHost) {
      ws.close(RelayCloseCode.OverloadedOrWedged, "busy");
      return;
    }
    const connId = randomTokenB64Url(24);
    this.#attach(connId, ws, session, true);
    ws.send(
      JSON.stringify({
        type: "relay-hello",
        ok: true,
        connId,
        credentialKind: "resume",
        relayEpoch,
        e2eeReady,
      } satisfies RelayClientHelloFrame),
    );
  }

  async #prepare(
    hello: E2eeHello,
  ): Promise<{ session: E2eeSession; e2eeReady: E2eeReady }> {
    const hostEph = await generateX25519KeyPair();
    const hostEphSer = await exportKeyPair(hostEph);
    const e2eeReady: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: hostEphSer.publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };

    const session = await E2eeSession.forHost({
      relayHostId: this.#context.identity.relayHostId,
      hostX25519PubB64: this.#context.identity.hostX25519PubB64,
      hostStaticPrivateKey: this.#context.identity.x25519PrivateKey,
      hostEphemeralPrivateKey: hostEph.privateKey,
      hello,
      ready: e2eeReady,
    });

    return { session, e2eeReady };
  }

  #attach(
    connId: string,
    dataWs: WebSocket,
    session: E2eeSession,
    direct: boolean,
    deviceId?: string,
  ): void {
    let legClosed = false;
    const isLegClosed = (): boolean => legClosed;
    let sendChain: Promise<void> = Promise.resolve();
    let authTimer: ReturnType<typeof setTimeout> | undefined = undefined;
    const leg: ActiveDataLeg = {
      connId,
      direct,
      deviceId,
      connection: undefined,
      close: (code = RelayCloseCode.PeerGone, reason = "closed") => {
        if (legClosed) {
          return;
        }
        legClosed = true;
        clearTimeout(authTimer);
        authTimer = undefined;
        leg.connection?.close();
        leg.connection = undefined;
        if (
          dataWs.readyState === WebSocket.OPEN ||
          dataWs.readyState === WebSocket.CONNECTING
        ) {
          try {
            dataWs.close(code, reason);
          } catch {
            dataWs.terminate();
          }
        }
        if (this.#activeLegs.delete(connId)) {
          this.#context.push();
        }
      },
    };
    this.#activeLegs.set(connId, leg);
    this.#context.push();

    authTimer = setTimeout(() => {
      if (leg.connection === undefined) {
        leg.close(RelayCloseCode.BadCredential, "e2ee_auth_timeout");
      }
    }, RELAY_LIMITS.challengeTimeoutMs);
    authTimer.unref();

    const isOpen = (): boolean =>
      !legClosed && dataWs.readyState === WebSocket.OPEN;
    // Keep frame counters in delivery order, including the final protocol refusal.
    const transmit = async (
      previous: Promise<void>,
      payloadType: PayloadType,
      payload: string,
    ): Promise<void> => {
      try {
        await previous;
        if (!isOpen()) {
          return;
        }
        const sealed = await session.encrypt(payloadType, payload);
        if (isOpen()) {
          dataWs.send(sealed, { binary: true });
        }
      } catch {
        leg.close(RelayCloseCode.PeerGone, "encrypt_failed");
      }
    };
    const channel: LegChannel = {
      leg,
      session,
      isLegClosed,
      clearAuthTimer: () => {
        clearTimeout(authTimer);
      },
      sendEncrypted: async (payloadType, payload): Promise<void> => {
        sendChain = transmit(sendChain, payloadType, payload);
        await sendChain;
      },
      flushed: async (): Promise<void> => {
        await sendChain;
      },
    };

    dataWs.on("close", () => {
      clearTimeout(authTimer);
      leg.close(RelayCloseCode.PeerGone, "data_closed");
    });
    dataWs.on("error", () => {
      clearTimeout(authTimer);
      leg.close(RelayCloseCode.PeerGone, "data_error");
    });

    let recvChain: Promise<void> = Promise.resolve();
    dataWs.on("message", (raw) => {
      recvChain = this.#receive(recvChain, channel, raw);
    });
  }

  async #decrypt(
    leg: ActiveDataLeg,
    session: E2eeSession,
    raw: RawData,
  ): Promise<DecryptedFrame | undefined> {
    try {
      return await session.decrypt(messageBytes(raw));
    } catch (error) {
      if (session.lockedOut) {
        leg.close(RelayCloseCode.BadCredential, "decrypt_lockout");
      } else {
        this.#context.warn(
          `[relay] decrypt failure on ${leg.connId}: ${String(error)}`,
        );
      }
      return undefined;
    }
  }

  async #receive(
    previous: Promise<void>,
    channel: LegChannel,
    raw: RawData,
  ): Promise<void> {
    const { leg, session, isLegClosed } = channel;
    try {
      await previous;
      if (isLegClosed()) {
        return;
      }
      const decrypted = await this.#decrypt(leg, session, raw);
      if (decrypted === undefined || isLegClosed()) {
        return;
      }
      const text = session.decodeText(decrypted);
      if (decrypted.payloadType === E2eePayloadType.AuthJson) {
        const control = readClientControl(text);
        if (control === undefined) {
          leg.close(RelayCloseCode.BadCredential, "bad_auth_json");
          return;
        }
        await (control.type === "e2ee-auth"
          ? this.#authenticate(control, channel)
          : this.#rotate(control, channel));
        return;
      }
      if (
        decrypted.payloadType === E2eePayloadType.WireText &&
        leg.connection !== undefined
      ) {
        if (leg.deviceId !== undefined) {
          const dev = this.#context.devices.get(leg.deviceId);
          if (dev === undefined || dev.revokedAt !== null) {
            leg.close(RelayCloseCode.BadCredential, "device_revoked");
            return;
          }
        }
        await leg.connection.handle(text);
      }
    } catch (error) {
      this.#context.warn(
        `[relay] data leg ${leg.connId} message error: ${String(error)}`,
      );
      leg.close(RelayCloseCode.PeerGone, "data_leg_error");
    }
  }

  async #authenticate(control: E2eeAuth, channel: LegChannel): Promise<void> {
    const { leg, session, isLegClosed, sendEncrypted, flushed } = channel;
    if (leg.connection !== undefined) {
      return;
    }
    const authed = await this.#verifyE2eeAuth(
      control,
      session.transcriptHashB64,
      leg,
      isLegClosed,
    );
    if (isLegClosed()) {
      return;
    }
    if (!authed.ok) {
      leg.close(RelayCloseCode.BadCredential, authed.reason);
      return;
    }
    channel.clearAuthTimer();
    leg.deviceId = authed.deviceId;

    const hostSig = await signEd25519(
      this.#context.identity.ed25519PrivateKey,
      `yuki-host-auth-v1\n${session.transcriptHashB64}\n${authed.deviceId}`,
    );
    if (isLegClosed()) {
      return;
    }
    const reply: E2eeAuthenticated = {
      type: "e2ee-authenticated",
      v: E2EE_VERSION,
      transcriptHashB64: session.transcriptHashB64,
      deviceId: authed.deviceId,
      hostEd25519PubB64: this.#context.identity.hostEd25519PubB64,
      hostSignatureB64: hostSig,
      ...(authed.resumeCommitted === undefined
        ? {}
        : { resumeCommitted: authed.resumeCommitted }),
      ...(authed.resumeExpiresAt === undefined
        ? {}
        : { resumeExpiresAt: authed.resumeExpiresAt }),
    };
    await sendEncrypted(E2eePayloadType.AuthJson, JSON.stringify(reply));
    if (isLegClosed()) {
      return;
    }
    const currentDev = this.#context.devices.get(authed.deviceId);
    if (currentDev === undefined || currentDev.revokedAt !== null) {
      leg.close(RelayCloseCode.BadCredential, "device_revoked");
      return;
    }

    // The authenticated peer now negotiates the client protocol over WireText.
    leg.connection = this.#context.pipe.attach({
      deviceId: authed.deviceId,
      disconnect: () => {
        // Flush the encrypted rejection before closing this leg.
        const finish = async (): Promise<void> => {
          await flushed();
          leg.close(RelayCloseCode.PeerGone, "protocol_mismatch");
        };
        void finish();
      },
      send: (frame) => {
        void sendEncrypted(E2eePayloadType.WireText, JSON.stringify(frame));
      },
    });
    if (leg.direct) {
      leg.notifyRelay = (): void => {
        const url = this.#context.relayUrl();
        if (url !== undefined) {
          void sendEncrypted(
            E2eePayloadType.AuthJson,
            JSON.stringify({
              type: "e2ee-relay-available",
              url,
            } satisfies E2eeRelayAvailable),
          );
        }
      };
      leg.notifyRelay();
    }
    this.#context.push();
  }

  async #rotate(
    control: E2eeRotateCredentialRequest,
    channel: LegChannel,
  ): Promise<void> {
    const { leg, sendEncrypted } = channel;
    if (leg.connection === undefined || leg.deviceId === undefined) {
      return;
    }
    const dev = this.#context.devices.get(leg.deviceId);
    if (dev === undefined || dev.revokedAt !== null) {
      leg.close(RelayCloseCode.BadCredential, "device_revoked");
      return;
    }
    const expiresAt = Date.now() + RELAY_LIMITS.resumeTtlMs;
    try {
      const res = await this.#context.controlRequest(control.reqId, {
        type: "credential-install",
        reqId: control.reqId,
        deviceId: leg.deviceId,
        connId: leg.connId,
        resumeTokenHash: control.resumeTokenHash,
        expiresAt,
      });
      const out: E2eeRotateCredentialResult =
        res.type === "credential-installed" && res.committed
          ? {
              type: "e2ee-rotate-credential-result",
              reqId: control.reqId,
              ok: true,
              committed: true,
              expiresAt: res.expiresAt,
            }
          : {
              type: "e2ee-rotate-credential-result",
              reqId: control.reqId,
              ok: false,
              ...(res.type === "credential-installed"
                ? { committed: false }
                : {}),
              error:
                res.type === "credential-installed" && res.error !== undefined
                  ? res.error
                  : "relay did not commit rotation",
            };
      await sendEncrypted(E2eePayloadType.AuthJson, JSON.stringify(out));
    } catch (error) {
      const out: E2eeRotateCredentialResult = {
        type: "e2ee-rotate-credential-result",
        reqId: control.reqId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      await sendEncrypted(E2eePayloadType.AuthJson, JSON.stringify(out));
    }
  }

  async #verifyE2eeAuth(
    auth: E2eeAuth,
    expectedTranscriptHashB64: string,
    leg: ActiveDataLeg,
    isLegClosed: () => boolean,
  ): Promise<
    | {
        ok: true;
        deviceId: string;
        resumeCommitted?: boolean;
        resumeExpiresAt?: number;
      }
    | { ok: false; reason: string }
  > {
    if (auth.transcriptHashB64 !== expectedTranscriptHashB64) {
      return { ok: false, reason: "transcript_mismatch" };
    }
    if (!DEVICE_ID_PATTERN.test(auth.deviceId)) {
      return { ok: false, reason: "invalid_device_id" };
    }

    if (auth.mode === "pair") {
      this.#sweepExpiredNonces();
      if (
        !isPairNonceValid(
          this.#pairNonces.get(auth.pairNonce),
          leg.direct,
          Date.now(),
        )
      ) {
        return { ok: false, reason: "invalid_pair_nonce" };
      }
      if (this.#context.devices.get(auth.deviceId) !== undefined) {
        return { ok: false, reason: "device_id_exists" };
      }
      const pubKey = await readDeviceKey(auth.devicePubKeyB64);
      if (pubKey === undefined) {
        return { ok: false, reason: "bad_device_key" };
      }
      const msg = buildDeviceAuthMessage(
        expectedTranscriptHashB64,
        auth.deviceId,
        "pair",
        auth.pairNonce,
      );
      if (!(await verifyEd25519(pubKey, auth.signatureB64, msg))) {
        return { ok: false, reason: "bad_device_signature" };
      }
      if (isLegClosed()) {
        return { ok: false, reason: "data_closed" };
      }
      // Atomically claim the pairNonce before issuing credential-install to Relay so
      // two concurrent pairing attempts on the same nonce can never both install credentials.
      const claimed = this.#pairNonces.get(auth.pairNonce);
      if (!isPairNonceValid(claimed, leg.direct, Date.now())) {
        return { ok: false, reason: "invalid_pair_nonce" };
      }
      if (this.#context.devices.get(auth.deviceId) !== undefined) {
        return { ok: false, reason: "device_id_exists" };
      }
      if (leg.direct) {
        // A direct pair must work offline. The device can install its independent
        // relay credential afterwards through the authenticated rotation path.
        this.#pairNonces.delete(auth.pairNonce);
        this.#context.devices.register({
          id: auth.deviceId,
          name: auth.deviceName.trim() || "Desktop",
          pubKeyB64: auth.devicePubKeyB64,
        });
        return { ok: true, deviceId: auth.deviceId, resumeCommitted: false };
      }
      if (!this.#context.connected()) {
        return { ok: false, reason: "credential_install_failed" };
      }
      this.#pairNonces.delete(auth.pairNonce);

      const expiresAt = Date.now() + RELAY_LIMITS.resumeTtlMs;
      const installed = await this.#context.controlRequest(auth.installReqId, {
        type: "credential-install",
        reqId: auth.installReqId,
        deviceId: auth.deviceId,
        resumeTokenHash: auth.resumeTokenHash,
        expiresAt,
        connId: leg.connId,
      });
      if (isLegClosed()) {
        return { ok: false, reason: "data_closed" };
      }
      if (installed.type !== "credential-installed" || !installed.committed) {
        // Restore only on explicit Relay refusal; ambiguous timeouts keep the nonce spent.
        if (
          installed.type === "credential-installed" &&
          !installed.committed &&
          claimed.expiresAt > Date.now()
        ) {
          this.#pairNonces.set(auth.pairNonce, claimed);
        }
        return { ok: false, reason: "credential_install_failed" };
      }

      try {
        this.#context.devices.register({
          id: auth.deviceId,
          name: auth.deviceName.trim() || "Mobile device",
          pubKeyB64: auth.devicePubKeyB64,
        });
      } catch {
        return { ok: false, reason: "device_id_exists" };
      }
      return {
        ok: true,
        deviceId: auth.deviceId,
        resumeCommitted: true,
        resumeExpiresAt: installed.expiresAt,
      };
    }

    // Paired device reconnect
    const dev = this.#context.devices.get(auth.deviceId);
    if (leg.direct && dev === undefined) {
      // The desktop may have persisted its key before the initial pair frame arrived.
      return { ok: false, reason: "unknown_direct_device" };
    }
    if (dev === undefined || dev.revokedAt !== null) {
      return { ok: false, reason: "device_revoked" };
    }
    const pubKey = await readDeviceKey(dev.pubKeyB64);
    if (pubKey === undefined) {
      return { ok: false, reason: "bad_stored_key" };
    }
    const msg = buildDeviceAuthMessage(
      expectedTranscriptHashB64,
      auth.deviceId,
      "device",
    );
    if (!(await verifyEd25519(pubKey, auth.signatureB64, msg))) {
      return { ok: false, reason: "bad_device_signature" };
    }
    if (isLegClosed()) {
      return { ok: false, reason: "data_closed" };
    }
    this.#context.devices.touch(dev.id);
    return { ok: true, deviceId: dev.id };
  }

  #sweepExpiredNonces(): void {
    const now = Date.now();
    for (const [key, entry] of this.#pairNonces) {
      if (entry.expiresAt <= now) {
        this.#pairNonces.delete(key);
      }
    }
  }
}
