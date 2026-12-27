import {
  hostname as osHostname,
  networkInterfaces,
  type NetworkInterfaceInfo,
} from "node:os";
import { join } from "node:path";
import { startRelayServer, type RelayServer } from "@yuki/relay/server";
import { isLoopback } from "../access";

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
  let best: { address: string; score: number } | undefined = undefined;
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
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "EADDRINUSE"
  );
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

export function pairingHost(
  port: number,
  hostname: string,
  allowDirectOrigins: boolean,
): { hostName: string; directOrigins: string[] } {
  return {
    hostName: osHostname(),
    directOrigins: lanDirectOrigins(port, hostname, allowDirectOrigins),
  };
}

export type LocalRelay = Pick<RelayServer, "port" | "wsUrl" | "stop">;

interface BindOptions {
  readonly dataDir: string;
  readonly joinSecret: string;
  readonly port: number;
  readonly warn: (message: string) => void;
  readonly cancelled: () => boolean;
}

export async function bindLocalRelay(
  options: BindOptions,
): Promise<LocalRelay> {
  const config = {
    hostname: "0.0.0.0",
    dbPath: join(options.dataDir, "relay.sqlite"),
    joinSecret: options.joinSecret,
    warn: options.warn,
  };
  try {
    return await startRelayServer({ ...config, port: options.port });
  } catch (error) {
    if (options.port === 0 || !isAddrInUse(error) || options.cancelled()) {
      throw error;
    }
    return startRelayServer({ ...config, port: 0 });
  }
}

/** Replacements wait for the previous server and any late bind to finish closing. */
export async function retireLocalRelay(
  previous: Promise<void>,
  starting: Promise<unknown> | null,
  running: LocalRelay | null,
  warn: (message: string) => void,
): Promise<void> {
  const [result] = await Promise.allSettled([
    running?.stop(),
    previous,
    starting,
  ]);
  if (result.status === "rejected") {
    warn(
      `[relay] could not stop built-in local relay: ${String(result.reason)}`,
    );
  }
}
