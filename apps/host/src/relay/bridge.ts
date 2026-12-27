/**
 * Host-side Relay bridge: maintains one outbound control WebSocket to a configured Yuki Relay
 * (same-Wi-Fi LAN or public VPS), opens an outbound E2EE v1 data leg per connecting client,
 * authenticates each device (pairing nonce or Ed25519 device signature), and attaches the
 * decrypted stream directly into Yuki's existing `PipeServer` / `Wire`.
 */
import {
  hostname as osHostname,
  networkInterfaces,
  type NetworkInterfaceInfo,
} from "node:os";
import { join } from "node:path";
import { startRelayServer, type RelayServer } from "@yuki/relay/server";
import { WebSocket } from "ws";
import {
  buildDeviceAuthMessage,
  buildHostProofTranscript,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  encodePairingOffer,
  exportKeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeAuthenticated,
  type E2eeControlPayload,
  type E2eeReady,
  type E2eeRotateCredentialResult,
  type HostToRelayControl,
  type PairingOfferV2,
  type RelayRouteMode,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import type { Connection } from "../pipe/connection";
import type { PipeServer } from "../pipe/serve";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Settings } from "../settings";
import { isLoopback } from "../access";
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
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;

const VIRTUAL_IFACE_PREFIXES = [
  "lo",
  "utun",
  "tun",
  "tap",
  "awdl",
  "llw",
  "bridge",
  "docker",
  "br-",
  "veth",
  "virbr",
  "vmnet",
  "vboxnet",
  "tailscale",
  "wg",
  "zt",
  "anpi",
];

function isPrivate172(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts[0] !== "172") {
    return false;
  }
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= 16 && second <= 31;
}

function scoreLanInterface(ifaceName: string, address: string): number {
  const lower = ifaceName.toLowerCase();
  let score = 0;
  if (!VIRTUAL_IFACE_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    score += 100;
  }
  if (address.startsWith("192.168.")) {
    score += 30;
  } else if (address.startsWith("10.")) {
    score += 20;
  } else if (isPrivate172(address)) {
    score += 10;
  } else {
    score += 5;
  }
  if (
    lower === "en0" ||
    lower === "wlan0" ||
    lower === "eth0" ||
    lower === "wi-fi" ||
    lower === "wifi"
  ) {
    score += 5;
  }
  return score;
}

/**
 * Pick the best phone-reachable LAN IPv4 address for the built-in local relay.
 * Prefers physical Wi-Fi/Ethernet RFC1918 interfaces over VPN/bridge/container interfaces.
 */
export function pickLanIpv4(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  let best: { address: string; score: number } | undefined;
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) {
        continue;
      }
      if (entry.address.startsWith("169.254.")) {
        continue;
      }
      const score = scoreLanInterface(name, entry.address);
      if (best === undefined || score > best.score) {
        best = { address: entry.address, score };
      }
    }
  }
  return best?.address;
}

function isAddrInUse(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EADDRINUSE",
  );
}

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

export function lanDirectOrigins(
  port: number,
  hostHostname = "127.0.0.1",
  allowDirectOrigins = false,
): string[] {
  const trimmed = hostHostname.trim() || "127.0.0.1";
  // Loopback binds cannot be reached from another device, and non-loopback binds enable the host's
  // HTTP bearer token gate (`access.ts`) which v2 zero-trust relay pairing codes do not carry.
  if (isLoopback(trimmed) || !allowDirectOrigins) {
    return [];
  }
  if (trimmed === "0.0.0.0" || trimmed === "::") {
    const urls: string[] = [];
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === "IPv4" && !entry.internal) {
          urls.push(`http://${entry.address}:${port}`);
        }
      }
    }
    return urls;
  }
  const clean = trimmed.replaceAll(/^\[|\]$/gu, "");
  const formatted = clean.includes(":") ? `[${clean}]` : clean;
  return [`http://${formatted}:${port}`];
}

interface PendingPairNonce {
  readonly nonce: string;
  readonly expiresAt: number;
}

interface PendingControlRequest {
  readonly resolve: (msg: RelayToHostControl) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveDataLeg {
  readonly connId: string;
  deviceId: string | undefined;
  readonly socket: WebSocket;
  connection: Connection | undefined;
  close: (code?: number, reason?: string) => void;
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
  readonly #pipe: PipeServer;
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
  #localRelay: RelayServer | null = null;
  #localRelayStarting: Promise<RelayStatusSnapshot> | null = null;
  #localRelayStopping: Promise<void> = Promise.resolve();
  #localOpGeneration = 0;
  readonly #connectedWaiters = new Set<() => void>();

  readonly #pendingControl = new Map<string, PendingControlRequest>();
  readonly #pairNonces = new Map<string, PendingPairNonce>();
  readonly #activeLegs = new Map<string, ActiveDataLeg>();
  #unregisterWire: (() => void) | undefined;

  private constructor(
    identity: HostRelayIdentity,
    options: RelayBridgeOptions,
  ) {
    this.#identity = identity;
    this.#dataDir = options.dataDir;
    this.#pipe = options.pipe;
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
      activeClients: this.#activeLegs.size,
      error: this.#error,
    };
  }

  deviceViews(): RelayDeviceView[] {
    const connectedIds = new Set<string>();
    for (const leg of this.#activeLegs.values()) {
      if (leg.deviceId !== undefined) {
        connectedIds.add(leg.deviceId);
      }
    }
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
    this.#localOpGeneration++;
    this.#disconnectControl();
    if (wasLocal) {
      void this.#stopLocalRelay();
    }
    if (url === null || url.trim() === "") {
      for (const leg of [...this.#activeLegs.values()]) {
        leg.close(RelayCloseCode.PeerGone, "relay_reconfigured");
      }
      this.#activeLegs.clear();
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
      for (const leg of [...this.#activeLegs.values()]) {
        leg.close(RelayCloseCode.PeerGone, "relay_reconfigured");
      }
      this.#activeLegs.clear();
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
    if (this.#localRelay !== null && this.#status === "connected") {
      this.#refreshLocalAdvertiseUrl();
      return this.status();
    }
    if (this.#localRelayStarting !== null) {
      return this.#localRelayStarting;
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
    for (const leg of [...this.#activeLegs.values()]) {
      leg.close(RelayCloseCode.PeerGone, "relay_reconfigured");
    }
    this.#activeLegs.clear();

    // Lock the built-in relay with an ephemeral secret so only this host process can register.
    const joinSecret = randomTokenB64Url(24);
    const dbPath = join(this.#dataDir, "relay.sqlite");
    const server = await this.#bindLocalRelay(dbPath, joinSecret);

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
      await this.#waitForConnected(opGen, LOCAL_RELAY_CONNECT_TIMEOUT_MS);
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

  async #bindLocalRelay(
    dbPath: string,
    joinSecret: string,
  ): Promise<RelayServer> {
    const startOn = (port: number): Promise<RelayServer> =>
      startRelayServer({
        port,
        hostname: "0.0.0.0",
        dbPath,
        joinSecret,
        warn: this.#warn,
      });
    try {
      return await startOn(this.#localRelayPort);
    } catch (error) {
      if (this.#localRelayPort !== 0 && isAddrInUse(error)) {
        return startOn(0);
      }
      throw error;
    }
  }

  #waitForConnected(opGen: number, timeoutMs: number): Promise<void> {
    if (this.#status === "connected") {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#connectedWaiters.delete(onConnected);
      };
      const onConnected = (): void => {
        done();
        if (this.#stopped || opGen !== this.#localOpGeneration) {
          reject(new Error("Built-in local relay start was cancelled."));
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        this.#connectedWaiters.delete(onConnected);
        reject(new Error("Built-in local relay did not connect in time."));
      }, timeoutMs);
      timer.unref();
      this.#connectedWaiters.add(onConnected);
    });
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
    const running = this.#localRelay;
    this.#localRelay = null;
    if (running === null) {
      return this.#localRelayStopping;
    }
    const stopWork = this.#localRelayStopping
      .then(() =>
        running.stop().catch((error: unknown) => {
          this.#warn(
            `[relay] could not stop built-in local relay: ${String(error)}`,
          );
        }),
      )
      .catch(() => undefined);
    this.#localRelayStopping = stopWork;
    return stopWork;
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

    const pairNonce = randomTokenB64Url(24);
    this.#sweepExpiredNonces();
    this.#pairNonces.set(pairNonce, { nonce: pairNonce, expiresAt });

    const advertisedUrl = this.#refreshLocalAdvertiseUrl() || this.#config.url;
    const mode: RelayRouteMode = options?.mode ?? "relay-only";
    const offer: PairingOfferV2 = {
      v: 2,
      relayHostId: this.#identity.relayHostId,
      hostName: osHostname(),
      hostX25519PubB64: this.#identity.hostX25519PubB64,
      hostEd25519PubB64: this.#identity.hostEd25519PubB64,
      directOrigins: lanDirectOrigins(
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
    for (const [connId, leg] of [...this.#activeLegs]) {
      if (leg.deviceId === deviceId) {
        leg.close(RelayCloseCode.BadCredential, "device_revoked");
        this.#activeLegs.delete(connId);
      }
    }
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
    this.#localOpGeneration++;
    this.#unregisterWire?.();
    this.#unregisterWire = undefined;
    this.#disconnectControl();
    for (const leg of [...this.#activeLegs.values()]) {
      leg.close(RelayCloseCode.PeerGone, "host_stopping");
    }
    this.#activeLegs.clear();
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
      op(this.#wire, "relay", "startLocal", async () => this.startLocal()),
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
        async (args) => this.revokeDevice(args.string("deviceId")),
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
    const ws = new WebSocket(`${dialUrl}/v1/host/control`);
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
        for (const notify of [...this.#connectedWaiters]) {
          notify();
        }
        return;
      }

      case "ping": {
        this.#sendControl(ws, { type: "pong", ts: msg.ts });
        return;
      }

      case "pong":
        return;

      case "conn-open": {
        void this.#openDataLeg(msg).catch((error: unknown) => {
          this.#warn(
            `[relay] failed to open data leg ${msg.connId}: ${String(error)}`,
          );
        });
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
      if (Date.now() - this.#lastControlHeardAt > this.#silentTimeoutMs) {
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

    // Pacing: exponential backoff capped at 5 min + random spread to avoid thundering herd.
    const spreadMax =
      code === RelayCloseCode.Draining
        ? 10_000
        : code === RelayCloseCode.BadCredential
          ? 2_000
          : 3_000;
    const base = Math.min(
      5 * 60_000,
      1000 * 2 ** Math.min(this.#reconnectAttempts - 1, 9),
    );
    const delay =
      this.#reconnectAttempts === 1
        ? Math.floor(Math.random() * Math.min(spreadMax, 1500))
        : Math.min(5 * 60_000, Math.floor(base + Math.random() * spreadMax));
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

  // ----------------------------------------------------------------- Data legs (per client)

  async #openDataLeg(
    open: Extract<RelayToHostControl, { type: "conn-open" }>,
  ): Promise<void> {
    const config = this.#config;
    const generation = this.#generation;
    if (config === null || this.#stopped) {
      return;
    }

    const hostEph = await generateX25519KeyPair();
    const hostEphSer = await exportKeyPair(hostEph);
    const e2eeReady: E2eeReady = {
      v: E2EE_VERSION,
      sessionIdB64: randomTokenB64Url(32),
      hostEphemeralPubB64: hostEphSer.publicKeyB64,
      hostNonceB64: randomTokenB64Url(32),
    };

    const session = await E2eeSession.forHost({
      relayHostId: this.#identity.relayHostId,
      hostX25519PubB64: this.#identity.hostX25519PubB64,
      hostStaticPrivateKey: this.#identity.x25519PrivateKey,
      hostEphemeralPrivateKey: hostEph.privateKey,
      hello: open.e2eeHello,
      ready: e2eeReady,
    });

    if (
      this.#stopped ||
      this.#config !== config ||
      this.#generation !== generation
    ) {
      return;
    }

    const dialUrl = config.connectUrl ?? config.url;
    const dataWs = new WebSocket(
      `${dialUrl}/v1/host/data/${encodeURIComponent(open.connId)}`,
      {
        headers: {
          "x-yuki-conn-ticket": open.connTicket,
          "x-yuki-generation": String(generation),
          "x-yuki-e2ee-ready": Buffer.from(
            JSON.stringify(e2eeReady),
            "utf8",
          ).toString("base64url"),
        },
      },
    );

    let legClosed = false;
    let sendChain: Promise<void> = Promise.resolve();
    let authTimer: ReturnType<typeof setTimeout> | undefined;
    const leg: ActiveDataLeg = {
      connId: open.connId,
      deviceId: open.deviceId,
      socket: dataWs,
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
        if (this.#activeLegs.delete(open.connId)) {
          this.#push();
        }
      },
    };
    this.#activeLegs.set(open.connId, leg);
    this.#push();

    authTimer = setTimeout(() => {
      if (leg.connection === undefined) {
        leg.close(RelayCloseCode.BadCredential, "e2ee_auth_timeout");
      }
    }, RELAY_LIMITS.challengeTimeoutMs);
    authTimer.unref();

    const sendEncrypted = (
      payloadType: (typeof E2eePayloadType)[keyof typeof E2eePayloadType],
      payload: string,
    ): Promise<void> => {
      sendChain = sendChain
        .then(async () => {
          if (legClosed || dataWs.readyState !== WebSocket.OPEN) {
            return;
          }
          const sealed = await session.encrypt(payloadType, payload);
          if (!legClosed && dataWs.readyState === WebSocket.OPEN) {
            dataWs.send(sealed, { binary: true });
          }
        })
        .catch(() => {
          leg.close(RelayCloseCode.PeerGone, "encrypt_failed");
        });
      return sendChain;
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
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      recvChain = recvChain
        .then(async () => {
          if (legClosed) {
            return;
          }
          let decrypted;
          try {
            decrypted = await session.decrypt(buf);
          } catch (error) {
            if (session.lockedOut) {
              leg.close(RelayCloseCode.BadCredential, "decrypt_lockout");
            } else {
              this.#warn(
                `[relay] decrypt failure on ${open.connId}: ${String(error)}`,
              );
            }
            return;
          }
          const text = session.decodeText(decrypted);

          if (decrypted.payloadType === E2eePayloadType.AuthJson) {
            let control: E2eeControlPayload;
            try {
              control = JSON.parse(text) as E2eeControlPayload;
            } catch {
              leg.close(RelayCloseCode.BadCredential, "bad_auth_json");
              return;
            }

            if (control.type === "e2ee-auth") {
              if (leg.connection !== undefined) {
                return;
              }
              const authed = await this.#verifyE2eeAuth(
                control,
                session.transcriptHashB64,
                open.connId,
              );
              if (legClosed || this.#stopped) {
                return;
              }
              if (!authed.ok) {
                leg.close(RelayCloseCode.BadCredential, authed.reason);
                return;
              }
              clearTimeout(authTimer);
              leg.deviceId = authed.deviceId;

              const hostSig = await signEd25519(
                this.#identity.ed25519PrivateKey,
                `yuki-host-auth-v1\n${session.transcriptHashB64}\n${authed.deviceId}`,
              );
              if (legClosed || this.#stopped) {
                return;
              }
              const reply: E2eeAuthenticated = {
                type: "e2ee-authenticated",
                v: E2EE_VERSION,
                transcriptHashB64: session.transcriptHashB64,
                deviceId: authed.deviceId,
                hostEd25519PubB64: this.#identity.hostEd25519PubB64,
                hostSignatureB64: hostSig,
                ...(authed.resumeCommitted === undefined
                  ? {}
                  : { resumeCommitted: authed.resumeCommitted }),
                ...(authed.resumeExpiresAt === undefined
                  ? {}
                  : { resumeExpiresAt: authed.resumeExpiresAt }),
              };
              await sendEncrypted(
                E2eePayloadType.AuthJson,
                JSON.stringify(reply),
              );
              if (legClosed || this.#stopped) {
                return;
              }
              const currentDev = this.#devices.get(authed.deviceId);
              if (currentDev === undefined || currentDev.revokedAt !== null) {
                leg.close(RelayCloseCode.BadCredential, "device_revoked");
                return;
              }

              // The authenticated peer now negotiates the client protocol over WireText.
              leg.connection = this.#pipe.attach({
                disconnect: () => {
                  // Flush the encrypted rejection before closing this leg.
                  const finish = async (): Promise<void> => {
                    await sendChain;
                    leg.close(RelayCloseCode.PeerGone, "protocol_mismatch");
                  };
                  void finish();
                },
                send: (frame) => {
                  void sendEncrypted(
                    E2eePayloadType.WireText,
                    JSON.stringify(frame),
                  );
                },
              });
              this.#push();
              return;
            }

            if (
              control.type === "e2ee-rotate-credential" &&
              leg.connection !== undefined &&
              leg.deviceId !== undefined
            ) {
              const dev = this.#devices.get(leg.deviceId);
              if (dev === undefined || dev.revokedAt !== null) {
                leg.close(RelayCloseCode.BadCredential, "device_revoked");
                return;
              }
              const expiresAt = Date.now() + RELAY_LIMITS.resumeTtlMs;
              try {
                const res = await this.#controlRequest(control.reqId, {
                  type: "credential-install",
                  reqId: control.reqId,
                  deviceId: leg.deviceId,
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
                          res.type === "credential-installed" &&
                          res.error !== undefined
                            ? res.error
                            : "relay did not commit rotation",
                      };
                await sendEncrypted(
                  E2eePayloadType.AuthJson,
                  JSON.stringify(out),
                );
              } catch (error) {
                const out: E2eeRotateCredentialResult = {
                  type: "e2ee-rotate-credential-result",
                  reqId: control.reqId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                };
                await sendEncrypted(
                  E2eePayloadType.AuthJson,
                  JSON.stringify(out),
                );
              }
              return;
            }
            return;
          }

          if (
            decrypted.payloadType === E2eePayloadType.WireText &&
            leg.connection !== undefined
          ) {
            if (leg.deviceId !== undefined) {
              const dev = this.#devices.get(leg.deviceId);
              if (dev === undefined || dev.revokedAt !== null) {
                leg.close(RelayCloseCode.BadCredential, "device_revoked");
                return;
              }
            }
            await leg.connection.handle(text);
          }
        })
        .catch((error: unknown) => {
          this.#warn(
            `[relay] data leg ${open.connId} message error: ${String(error)}`,
          );
          leg.close(RelayCloseCode.PeerGone, "data_leg_error");
        });
    });
  }

  async #verifyE2eeAuth(
    auth: E2eeAuth,
    expectedTranscriptHashB64: string,
    connId: string,
  ): Promise<
    | {
        ok: true;
        deviceId: string;
        resumeCommitted?: boolean;
        resumeExpiresAt?: number;
      }
    | { ok: false; reason: string }
  > {
    if (
      auth.v !== E2EE_VERSION ||
      auth.transcriptHashB64 !== expectedTranscriptHashB64
    ) {
      return { ok: false, reason: "transcript_mismatch" };
    }
    if (
      typeof auth.deviceId !== "string" ||
      !DEVICE_ID_PATTERN.test(auth.deviceId)
    ) {
      return { ok: false, reason: "invalid_device_id" };
    }

    if (auth.mode === "pair") {
      this.#sweepExpiredNonces();
      const pending = this.#pairNonces.get(auth.pairNonce);
      if (pending === undefined || pending.expiresAt <= Date.now()) {
        return { ok: false, reason: "invalid_pair_nonce" };
      }
      if (this.#devices.get(auth.deviceId) !== undefined) {
        return { ok: false, reason: "device_id_exists" };
      }
      const pubKey = await importEd25519PublicKey(auth.devicePubKeyB64).catch(
        () => undefined,
      );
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
      // Atomically claim the pairNonce before issuing credential-install to Relay so
      // two concurrent pairing attempts on the same nonce can never both install credentials.
      const claimed = this.#pairNonces.get(auth.pairNonce);
      if (claimed === undefined || claimed.expiresAt <= Date.now()) {
        return { ok: false, reason: "invalid_pair_nonce" };
      }
      if (this.#devices.get(auth.deviceId) !== undefined) {
        return { ok: false, reason: "device_id_exists" };
      }
      if (
        this.#controlWs === null ||
        this.#controlWs.readyState !== WebSocket.OPEN
      ) {
        return { ok: false, reason: "credential_install_failed" };
      }
      this.#pairNonces.delete(auth.pairNonce);

      const expiresAt = Date.now() + RELAY_LIMITS.resumeTtlMs;
      const installed = await this.#controlRequest(auth.installReqId, {
        type: "credential-install",
        reqId: auth.installReqId,
        deviceId: auth.deviceId,
        resumeTokenHash: auth.resumeTokenHash,
        expiresAt,
        connId,
      });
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
        this.#devices.register({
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
    const dev = this.#devices.get(auth.deviceId);
    if (dev === undefined || dev.revokedAt !== null) {
      return { ok: false, reason: "device_revoked" };
    }
    const pubKey = await importEd25519PublicKey(dev.pubKeyB64).catch(
      () => undefined,
    );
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
    this.#devices.touch(dev.id);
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
