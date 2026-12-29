/**
 * Host-side Relay bridge: maintains one outbound control WebSocket to a configured Yuki Relay
 * (same-Wi-Fi LAN or public VPS), opens an outbound E2EE v1 data leg per connecting client,
 * authenticates each device (pairing nonce or Ed25519 device signature), and attaches the
 * decrypted stream directly into Yuki's existing `PipeServer` / `Wire`.
 */
import {
  pickLanIpv4,
  bindLocalRelay,
  pairingHost,
  retireLocalRelay,
  type LocalRelay,
} from "./lan";
import { WebSocket } from "ws";
import type { DevboxOffer } from "@yuki/client-contracts";
import { transport } from "@yuki/native/transport";
import {
  buildHostProofTranscript,
  encodePairingOffer,
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  type E2eeHello,
  type HostToRelayControl,
  type PairingOfferV2,
  type RelayRouteMode,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import { RelayDataLegs } from "./data-legs";
import type { PipeServer } from "../pipe/serve";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Settings } from "../settings";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import {
  loadOrCreateHostRelayIdentity,
  type HostRelayIdentity,
} from "./keypair";
import type { PairedDevices, PairedDeviceRecord } from "./devices";

export interface RelayConfig {
  /** Phone-reachable URL advertised in status and pairing offers. */
  readonly url: string;
  /** Optional internal dial URL (ws://127.0.0.1:<port>) for the built-in local relay. */
  readonly connectUrl?: string;
  readonly joinSecret?: string;
}

export interface RelayStatusSnapshot {
  readonly configured: boolean;
  readonly url: string | null;
  readonly managedLocal?: boolean;
  readonly status:
    | "disabled"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "error";
  readonly relayHostId: string;
  readonly relayEpoch: number;
  readonly activeClients: number;
  readonly error: string | null;
}

export interface RelayDeviceView {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  readonly revokedAt: number | null;
  readonly connected: boolean;
}

const SETTING_RELAY_URL = "relay.url";
const SETTING_RELAY_JOIN_SECRET = "relay.joinSecret";
const SETTING_RELAY_MODE = "relay.mode";
const DEFAULT_LOCAL_RELAY_PORT = 8799;
const LOCAL_RELAY_CONNECT_TIMEOUT_MS = 5000;

function normalizeRelayWsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  const withScheme = trimmed.includes("://") ? trimmed : `ws://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Refusal(
      "bad_relay_url",
      "Relay URL must use ws://, wss://, http://, or https://",
    );
  }
  return url.origin;
}

interface PendingControlRequest {
  readonly resolve: (msg: RelayToHostControl) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RelayBridgeOptions {
  readonly dataDir: string;
  readonly hostPort: number;
  readonly hostHostname?: string;
  readonly allowDirectOrigins?: boolean;
  readonly pipe: PipeServer;
  readonly wire: Wire;
  readonly devices: PairedDevices;
  readonly settings: Settings;
  readonly initialRelayUrl?: string;
  readonly initialJoinSecret?: string;
  /** Override LAN IPv4 selection (used in deterministic tests). */
  readonly pickLanIp?: () => string | undefined;
  /** Preferred port for the on-demand built-in LAN relay (default 8799, fallback 0 on EADDRINUSE). */
  readonly localRelayPort?: number;
  readonly warn: (message: string) => void;
}

export class RelayBridge {
  readonly #identity: HostRelayIdentity;
  readonly #dataDir: string;
  readonly #legs: RelayDataLegs;
  readonly #wire: Wire;
  readonly #devices: PairedDevices;
  readonly #settings: Settings;
  readonly #hostPort: number;
  readonly #hostHostname: string;
  readonly #allowDirectOrigins: boolean;
  readonly #pickLanIp: () => string | undefined;
  readonly #localRelayPort: number;
  readonly #warn: (message: string) => void;

  #config: RelayConfig | null = null;
  #status: RelayStatusSnapshot["status"] = "disabled";
  #error: string | null = null;
  #relayEpoch = 1;
  #generation = 0;
  #controlResumeSecret: string | undefined;
  #controlWs: WebSocket | null = null;
  #lastControlHeardAt = 0;
  #pingIntervalMs: number = RELAY_LIMITS.pingIntervalMs;
  #silentTimeoutMs: number = RELAY_LIMITS.silentTimeoutMs;
  #livenessTimer: ReturnType<typeof setInterval> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stableTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempts = 0;
  #stopped = false;
  #connectedSince = 0;
  #autoStartLocal = false;
  #localRelay: LocalRelay | null = null;
  #localRelayStarting: Promise<RelayStatusSnapshot> | null = null;
  #localRelayStopping: Promise<void> = Promise.resolve();
  #localOpGeneration = 0;
  readonly #connectedWaiters = new Set<() => void>();

  readonly #pendingControl = new Map<string, PendingControlRequest>();
  #unregisterWire: (() => void) | undefined;

  private constructor(
    identity: HostRelayIdentity,
    options: RelayBridgeOptions,
  ) {
    this.#identity = identity;
    this.#dataDir = options.dataDir;
    this.#legs = new RelayDataLegs({
      pipe: options.pipe,
      identity,
      devices: options.devices,
      warn: options.warn,
      push: (): void => {
        this.#push();
      },
      relayUrl: (): string | undefined =>
        this.#status === "connected" ? this.#config?.url : undefined,
      connected: (): boolean => this.#controlWs?.readyState === WebSocket.OPEN,
      controlRequest: this.#controlRequest.bind(this),
    });
    this.#wire = options.wire;
    this.#devices = options.devices;
    this.#settings = options.settings;
    this.#hostPort = options.hostPort;
    this.#hostHostname = options.hostHostname ?? "127.0.0.1";
    this.#allowDirectOrigins = options.allowDirectOrigins === true;
    this.#pickLanIp =
      options.pickLanIp ?? ((): string | undefined => pickLanIpv4());
    this.#localRelayPort = options.localRelayPort ?? DEFAULT_LOCAL_RELAY_PORT;
    this.#warn = options.warn;

    const rawSavedMode = options.settings.get(SETTING_RELAY_MODE);
    const savedMode =
      typeof rawSavedMode === "string" ? rawSavedMode : undefined;
    const rawSavedUrl = options.settings.get(SETTING_RELAY_URL);
    const savedUrl = typeof rawSavedUrl === "string" ? rawSavedUrl : undefined;
    const rawSavedSecret = options.settings.get(SETTING_RELAY_JOIN_SECRET);
    const savedSecret =
      typeof rawSavedSecret === "string" ? rawSavedSecret : undefined;
    if (options.initialRelayUrl === undefined && savedMode === "local") {
      this.#autoStartLocal = true;
    } else {
      const initialUrl = options.initialRelayUrl ?? savedUrl;
      if (initialUrl !== undefined && initialUrl.trim() !== "") {
        try {
          const joinSecret = options.initialJoinSecret ?? savedSecret;
          this.#config = {
            url: normalizeRelayWsUrl(initialUrl),
            ...(joinSecret === undefined || joinSecret === ""
              ? {}
              : { joinSecret }),
          };
        } catch (error) {
          this.#error = error instanceof Error ? error.message : String(error);
          this.#status = "error";
        }
      }
    }
  }

  static async create(options: RelayBridgeOptions): Promise<RelayBridge> {
    const identity = await loadOrCreateHostRelayIdentity(options.dataDir);
    const bridge = new RelayBridge(identity, options);
    bridge.#registerWire();
    if (bridge.#autoStartLocal) {
      void bridge.startLocal().catch((error: unknown) => {
        options.warn(
          `[relay] built-in local relay could not auto-start: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } else if (bridge.#config !== null) {
      bridge.#connectControl();
    }
    return bridge;
  }

  directOffer(): DevboxOffer {
    const expiresAt = Date.now() + RELAY_LIMITS.inviteTtlMs;
    return {
      relayHostId: this.#identity.relayHostId,
      hostX25519PubB64: this.#identity.hostX25519PubB64,
      hostEd25519PubB64: this.#identity.hostEd25519PubB64,
      hostName: pairingHost(this.#hostPort, this.#hostHostname, false).hostName,
      pairNonce: this.#legs.issuePairNonce(expiresAt, true),
      expiresAt,
      relayEpoch: this.#relayEpoch,
      url: this.#config?.url ?? "",
    };
  }

  async acceptDirect(ws: WebSocket, hello: E2eeHello): Promise<void> {
    await this.#legs.acceptDirect(ws, hello, this.#relayEpoch);
  }

  get identity(): HostRelayIdentity {
    return this.#identity;
  }

  status(): RelayStatusSnapshot {
    return {
      configured: this.#config !== null,
      url: this.#config?.url ?? null,
      ...(this.#localRelay !== null ? { managedLocal: true } : {}),
      status: this.#status,
      relayHostId: this.#identity.relayHostId,
      relayEpoch: this.#relayEpoch,
      activeClients: this.#legs.size,
      error: this.#error,
    };
  }

  deviceViews(): RelayDeviceView[] {
    const connectedIds = this.#legs.connectedDevices();
    return this.#devices.list().map((dev: PairedDeviceRecord) => ({
      id: dev.id,
      name: dev.name,
      createdAt: dev.createdAt,
      lastSeenAt: dev.lastSeenAt,
      revokedAt: dev.revokedAt,
      connected: dev.revokedAt === null && connectedIds.has(dev.id),
    }));
  }

  configure(
    url: string | null,
    joinSecret?: string | null,
  ): RelayStatusSnapshot {
    const previousUrl = this.#config?.url ?? null;
    const previousSecret = this.#config?.joinSecret;
    const wasLocal = this.#localRelay !== null;
    this.#disconnectControl();
    void this.#stopLocalRelay();
    if (url === null || url.trim() === "") {
      this.#legs.closeAll("relay_reconfigured");
      this.#settings.set(SETTING_RELAY_MODE, null);
      this.#settings.set(SETTING_RELAY_URL, null);
      this.#settings.set(SETTING_RELAY_JOIN_SECRET, null);
      this.#config = null;
      this.#status = "disabled";
      this.#error = null;
      this.#push();
      return this.status();
    }
    const normalized = normalizeRelayWsUrl(url);
    if (wasLocal || (previousUrl !== null && previousUrl !== normalized)) {
      this.#legs.closeAll("relay_reconfigured");
    }
    this.#settings.set(SETTING_RELAY_MODE, "external");
    this.#settings.set(SETTING_RELAY_URL, normalized);
    let nextSecret: string | undefined;
    if (joinSecret === undefined) {
      const rawSavedSecret = this.#settings.get(SETTING_RELAY_JOIN_SECRET);
      const savedSecret =
        typeof rawSavedSecret === "string" && rawSavedSecret !== ""
          ? rawSavedSecret
          : undefined;
      nextSecret = wasLocal ? savedSecret : (previousSecret ?? savedSecret);
    } else if (joinSecret === null || joinSecret === "") {
      this.#settings.set(SETTING_RELAY_JOIN_SECRET, null);
      nextSecret = undefined;
    } else {
      this.#settings.set(SETTING_RELAY_JOIN_SECRET, joinSecret);
      nextSecret = joinSecret;
    }
    this.#config = {
      url: normalized,
      ...(nextSecret === undefined ? {} : { joinSecret: nextSecret }),
    };
    this.#controlResumeSecret = undefined;
    this.#reconnectAttempts = 0;
    this.#error = null;
    this.#connectControl();
    return this.status();
  }

  /**
   * Start an in-process zero-trust LAN Relay on demand (bound to 0.0.0.0), connect this host
   * over loopback with an ephemeral join secret, and wait until the control session is ready.
   */
  async startLocal(): Promise<RelayStatusSnapshot> {
    if (this.#stopped) {
      throw new Refusal("relay_stopped", "Relay bridge is stopped.");
    }
    if (this.#localRelayStarting !== null) {
      return this.#localRelayStarting;
    }
    if (this.#localRelay !== null) {
      await this.#waitForConnected(LOCAL_RELAY_CONNECT_TIMEOUT_MS);
      this.#refreshLocalAdvertiseUrl();
      return this.status();
    }
    const work = this.#startLocalInner().finally(() => {
      if (this.#localRelayStarting === work) {
        this.#localRelayStarting = null;
      }
    });
    this.#localRelayStarting = work;
    return work;
  }

  async #startLocalInner(): Promise<RelayStatusSnapshot> {
    const opGen = ++this.#localOpGeneration;
    await this.#localRelayStopping;
    if (this.#stopped || opGen !== this.#localOpGeneration) {
      return this.status();
    }

    const lanIp = this.#pickLanIp();
    if (lanIp === undefined) {
      throw new Refusal(
        "no_lan_network",
        "No LAN IP address found. Join a Wi-Fi or Ethernet LAN, or configure a custom Relay address.",
      );
    }

    // Close any previous external relay session before launching the built-in LAN server.
    this.#disconnectControl();
    this.#legs.closeAll("relay_reconfigured");

    // Lock the built-in relay with an ephemeral secret so only this host process can register.
    const joinSecret = randomTokenB64Url(24);
    const server = await bindLocalRelay({
      dataDir: this.#dataDir,
      joinSecret,
      port: this.#localRelayPort,
      warn: this.#warn,
      cancelled: () => this.#stopped || opGen !== this.#localOpGeneration,
    });

    if (this.#stopped || opGen !== this.#localOpGeneration) {
      await server.stop().catch(() => undefined);
      return this.status();
    }

    const advertiseUrl = `ws://${lanIp}:${server.port}`;
    this.#localRelay = server;
    this.#settings.set(SETTING_RELAY_MODE, "local");
    this.#settings.set(SETTING_RELAY_URL, null);
    this.#settings.set(SETTING_RELAY_JOIN_SECRET, null);
    this.#config = {
      url: advertiseUrl,
      connectUrl: server.wsUrl,
      joinSecret,
    };
    this.#controlResumeSecret = undefined;
    this.#reconnectAttempts = 0;
    this.#error = null;
    this.#connectControl();

    try {
      await this.#waitForConnected(LOCAL_RELAY_CONNECT_TIMEOUT_MS);
    } catch (error) {
      if (opGen === this.#localOpGeneration && this.#localRelay === server) {
        this.#disconnectControl();
        this.#localRelay = null;
        this.#config = null;
        this.#status = "error";
        this.#error =
          error instanceof Error
            ? error.message
            : "Built-in local relay did not become ready";
        this.#push();
        await server.stop().catch(() => undefined);
      }
      throw new Refusal(
        "local_relay_failed",
        error instanceof Error
          ? error.message
          : "Built-in local relay did not become ready",
      );
    }

    return this.status();
  }

  async #waitForConnected(timeoutMs: number): Promise<void> {
    if (this.#status === "connected") {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onConnected = (): void => {
        clearTimeout(timer);
        this.#connectedWaiters.delete(onConnected);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#connectedWaiters.delete(onConnected);
        reject(new Error("Built-in local relay did not connect in time."));
      }, timeoutMs);
      timer.unref();
      this.#connectedWaiters.add(onConnected);
    });
  }

  #settleWaiters(): void {
    const waiting = [...this.#connectedWaiters];
    for (const wake of waiting) {
      wake();
    }
  }

  #refreshLocalAdvertiseUrl(): string {
    if (this.#localRelay === null || this.#config === null) {
      return this.#config?.url ?? "";
    }
    const lanIp = this.#pickLanIp();
    if (lanIp === undefined) {
      return this.#config.url;
    }
    const nextUrl = `ws://${lanIp}:${this.#localRelay.port}`;
    if (nextUrl !== this.#config.url) {
      this.#config = { ...this.#config, url: nextUrl };
      this.#push();
    }
    return nextUrl;
  }

  #stopLocalRelay(): Promise<void> {
    this.#localOpGeneration++;
    this.#settleWaiters();
    const running = this.#localRelay;
    const starting = this.#localRelayStarting;
    this.#localRelay = null;
    this.#localRelayStarting = null;
    this.#localRelayStopping = retireLocalRelay(
      this.#localRelayStopping,
      starting,
      running,
      this.#warn,
    );
    return this.#localRelayStopping;
  }

  async createPairingCode(options?: {
    mode?: RelayRouteMode;
    ttlMs?: number;
  }): Promise<{
    uri: string;
    offer: PairingOfferV2;
    expiresAt: number;
  }> {
    if (this.#config === null || this.#status !== "connected") {
      throw new Refusal(
        "relay_not_connected",
        "Connect this host to a relay before creating a pairing code.",
      );
    }
    const ttlMs = Math.min(
      options?.ttlMs ?? RELAY_LIMITS.inviteTtlMs,
      RELAY_LIMITS.inviteTtlMs,
    );
    const expiresAt = Date.now() + ttlMs;
    const inviteToken = randomTokenB64Url(32);
    const inviteTokenHash = await sha256B64Url(inviteToken);
    const reqId = randomTokenB64Url(12);

    const reply = await this.#controlRequest(reqId, {
      type: "invite-create",
      reqId,
      inviteTokenHash,
      expiresAt,
      maxUses: RELAY_LIMITS.inviteMaxUses,
    });
    if (reply.type !== "invite-created" || !reply.ok) {
      throw new Refusal(
        "relay_invite_failed",
        reply.type === "invite-created" &&
          reply.error !== undefined &&
          reply.error !== ""
          ? reply.error
          : "Relay refused to create pairing invite",
      );
    }

    const pairNonce = this.#legs.issuePairNonce(expiresAt);
    const advertisedUrl = this.#refreshLocalAdvertiseUrl() || this.#config.url;
    const mode: RelayRouteMode = options?.mode ?? "relay-only";
    const offer: PairingOfferV2 = {
      v: 2,
      relayHostId: this.#identity.relayHostId,
      hostX25519PubB64: this.#identity.hostX25519PubB64,
      hostEd25519PubB64: this.#identity.hostEd25519PubB64,
      ...pairingHost(
        this.#hostPort,
        this.#hostHostname,
        this.#allowDirectOrigins,
      ),
      pairNonce,
      expiresAt,
      relay: {
        url: advertisedUrl,
        relayEpoch: this.#relayEpoch,
        inviteToken,
        inviteExpiresAt: expiresAt,
      },
      mode,
    };
    return { uri: encodePairingOffer(offer), offer, expiresAt };
  }

  async revokeDevice(deviceId: string): Promise<{ revoked: boolean }> {
    const revoked = this.#devices.revoke(deviceId);
    // Immediately disconnect any live data legs for this device on the host side,
    // even if the relay is temporarily unreachable.
    this.#legs.closeDevice(deviceId);
    this.#push();

    if (this.#controlWs !== null && this.#status === "connected") {
      const reqId = randomTokenB64Url(12);
      await this.#controlRequest(reqId, {
        type: "device-revoke",
        reqId,
        deviceId,
      }).catch((error: unknown) => {
        this.#warn(
          `[relay] could not notify relay of device revoke (${deviceId}): ${String(error)}`,
        );
      });
    }
    return { revoked };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unregisterWire?.();
    this.#unregisterWire = undefined;
    this.#disconnectControl();
    this.#legs.closeAll("host_stopping");
    this.#config = null;
    this.#status = "disabled";
    this.#error = null;
    await this.#stopLocalRelay();
  }

  // ----------------------------------------------------------------- Wire registration

  #registerWire(): void {
    const offs = [
      publish(
        this.#wire,
        "relay",
        {
          status: () => this.status(),
          devices: () => this.deviceViews(),
        },
        { eager: true },
      ),
      op(this.#wire, "relay", "status", () => this.status(), {
        unordered: true,
      }),
      op(
        this.#wire,
        "relay",
        "devices",
        () => ({ devices: this.deviceViews() }),
        {
          unordered: true,
        },
      ),
      op(this.#wire, "relay", "configure", (args) =>
        this.configure(
          args.nullableString("url") ?? null,
          args.nullableString("joinSecret"),
        ),
      ),
      op(this.#wire, "relay", "startLocal", this.startLocal.bind(this)),
      op(
        this.#wire,
        "relay",
        "createPairingCode",
        async (args) => {
          const modeArg = args.optionalString("mode");
          const mode: RelayRouteMode | undefined =
            modeArg === "auto" || modeArg === "relay-only"
              ? modeArg
              : undefined;
          return this.createPairingCode(mode === undefined ? {} : { mode });
        },
        { unordered: true },
      ),
      op(
        this.#wire,
        "relay",
        "revokeDevice",
        async (args) => {
          const result = await this.revokeDevice(args.string("deviceId"));
          return result;
        },
        { unordered: true },
      ),
    ];
    this.#unregisterWire = (): void => {
      for (const off of offs) {
        off();
      }
    };
  }

  #push(): void {
    this.#wire.pushNow("relay");
  }

  // ----------------------------------------------------------------- Control plane

  #connectControl(): void {
    if (this.#stopped || this.#config === null) {
      return;
    }
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#status =
      this.#reconnectAttempts === 0 ? "connecting" : "reconnecting";
    this.#push();

    const config = this.#config;
    const dialUrl = config.connectUrl ?? config.url;
    const ws = new WebSocket(
      `${dialUrl}/v1/host/control?hostId=${encodeURIComponent(this.#identity.relayHostId)}`,
    );
    this.#controlWs = ws;

    ws.once("open", () => {
      if (this.#controlWs !== ws) {
        return;
      }
      this.#lastControlHeardAt = Date.now();
      this.#sendControl(ws, {
        type: "host-hello",
        v: RELAY_PROTOCOL_VERSION,
        relayHostId: this.#identity.relayHostId,
        relayEpoch: this.#relayEpoch,
        hostX25519PubB64: this.#identity.hostX25519PubB64,
        hostEd25519PubB64: this.#identity.hostEd25519PubB64,
        ...(this.#controlResumeSecret === undefined
          ? {}
          : { controlResumeSecret: this.#controlResumeSecret }),
        ...(config.joinSecret === undefined
          ? {}
          : { joinSecret: config.joinSecret }),
      });
    });

    ws.on("message", (raw) => {
      if (this.#controlWs !== ws) {
        return;
      }
      this.#lastControlHeardAt = Date.now();
      let msg: RelayToHostControl;
      try {
        const text = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
        msg = JSON.parse(text) as RelayToHostControl;
      } catch {
        return;
      }
      void this.#onControlMessage(ws, msg).catch((error: unknown) => {
        this.#warn(`[relay] control handling failed: ${String(error)}`);
      });
    });

    ws.on("close", (code, reasonBuf) => {
      if (this.#controlWs !== ws) {
        return;
      }
      this.#onControlClosed(code, reasonBuf.toString("utf8"));
    });

    ws.on("error", (error) => {
      if (this.#controlWs !== ws) {
        return;
      }
      this.#error = error.message;
      // close event always follows
    });
  }

  async #onControlMessage(
    ws: WebSocket,
    msg: RelayToHostControl,
  ): Promise<void> {
    switch (msg.type) {
      case "host-challenge": {
        const transcript = buildHostProofTranscript({
          relayHostId: this.#identity.relayHostId,
          relayEpoch: msg.relayEpoch,
          challengeId: msg.challengeId,
          nonceB64: msg.nonceB64,
          hostX25519PubB64: this.#identity.hostX25519PubB64,
          hostEd25519PubB64: this.#identity.hostEd25519PubB64,
        });
        const signatureB64 = await signEd25519(
          this.#identity.ed25519PrivateKey,
          transcript,
        );
        this.#sendControl(ws, {
          type: "host-proof",
          challengeId: msg.challengeId,
          signatureB64,
        });
        return;
      }

      case "hello-ack": {
        this.#generation = msg.generation;
        this.#relayEpoch = Math.max(this.#relayEpoch, msg.relayEpoch);
        this.#controlResumeSecret = msg.controlResumeSecret;
        this.#pingIntervalMs = msg.pingIntervalMs;
        this.#silentTimeoutMs = msg.silentTimeoutMs;
        this.#status = "connected";
        this.#legs.relayAvailable();
        this.#error = null;
        this.#connectedSince = Date.now();
        this.#startLiveness(ws);
        clearTimeout(this.#stableTimer);
        this.#stableTimer = setTimeout(() => {
          if (this.#status === "connected") {
            this.#reconnectAttempts = 0;
          }
        }, 60_000);
        this.#stableTimer.unref();
        this.#push();
        this.#settleWaiters();
        return;
      }

      case "ping": {
        this.#sendControl(ws, { type: "pong", ts: msg.ts });
        return;
      }

      case "pong":
        return;

      case "conn-open": {
        const config = this.#config;
        const generation = this.#generation;
        if (config === null || this.#stopped) {
          return;
        }
        try {
          await this.#legs.open(msg, {
            generation,
            dialUrl: config.connectUrl ?? config.url,
            current: (): boolean =>
              this.#controlWs === ws &&
              this.#generation === generation &&
              this.#config === config,
          });
        } catch (error) {
          this.#warn(
            `[relay] failed to open data leg ${msg.connId}: ${String(error)}`,
          );
        }
        return;
      }

      case "invite-created":
      case "credential-installed":
      case "device-revoked": {
        const pending = this.#pendingControl.get(msg.reqId);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          this.#pendingControl.delete(msg.reqId);
          pending.resolve(msg);
        }
        return;
      }

      case "drain": {
        this.#warn(`[relay] relay draining: ${msg.reason}`);
        ws.close(RelayCloseCode.Draining, "ack_drain");
        return;
      }

      case "relay-moved": {
        this.#warn(
          `[relay] ignoring unsigned relay-moved directive to ${msg.relayUrl} (epoch ${msg.relayEpoch})`,
        );
        return;
      }
    }
  }

  #startLiveness(ws: WebSocket): void {
    clearInterval(this.#livenessTimer);
    this.#livenessTimer = setInterval(() => {
      if (this.#controlWs !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (
        transport.yuki_relay_tick(
          Date.now() - this.#lastControlHeardAt,
          0,
          this.#silentTimeoutMs,
        ) === 2
      ) {
        ws.close(RelayCloseCode.PeerGone, "relay_silent");
        return;
      }
      this.#sendControl(ws, { type: "ping", ts: Date.now() });
    }, this.#pingIntervalMs);
    this.#livenessTimer.unref();
  }

  #onControlClosed(code: number, reason: string): void {
    clearInterval(this.#livenessTimer);
    this.#livenessTimer = undefined;
    clearTimeout(this.#stableTimer);
    this.#stableTimer = undefined;
    this.#controlWs = null;
    const connectedSince = this.#connectedSince;
    this.#connectedSince = 0;

    for (const [reqId, pending] of this.#pendingControl) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`relay control closed (${code} ${reason})`));
      this.#pendingControl.delete(reqId);
    }

    if (this.#stopped || this.#config === null) {
      this.#status = "disabled";
      this.#push();
      return;
    }

    if (connectedSince > 0 && Date.now() - connectedSince >= 60_000) {
      this.#reconnectAttempts = 0;
    }
    this.#reconnectAttempts += 1;
    this.#status = "reconnecting";
    if (reason !== "") {
      this.#error = `${code}: ${reason}`;
    }
    this.#push();

    const delay = transport.yuki_retry(
      this.#reconnectAttempts,
      code,
      Math.random(),
    );
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connectControl();
    }, delay);
    this.#reconnectTimer.unref();
  }

  #disconnectControl(): void {
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    clearInterval(this.#livenessTimer);
    this.#livenessTimer = undefined;
    clearTimeout(this.#stableTimer);
    this.#stableTimer = undefined;
    this.#connectedSince = 0;
    for (const [reqId, pending] of this.#pendingControl) {
      clearTimeout(pending.timer);
      this.#pendingControl.delete(reqId);
      pending.reject(new Error("relay control disconnected"));
    }
    const ws = this.#controlWs;
    this.#controlWs = null;
    if (ws !== null) {
      try {
        ws.close(1000, "reconfigure");
      } catch {
        ws.terminate();
      }
    }
  }

  #sendControl(ws: WebSocket, msg: HostToRelayControl): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  #controlRequest(
    reqId: string,
    msg: HostToRelayControl,
    timeoutMs = 10_000,
  ): Promise<RelayToHostControl> {
    const ws = this.#controlWs;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("relay control is not connected"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingControl.delete(reqId);
        reject(new Error(`relay control request ${msg.type} timed out`));
      }, timeoutMs);
      timer.unref();
      this.#pendingControl.set(reqId, { resolve, reject, timer });
      this.#sendControl(ws, msg);
    });
  }
}
