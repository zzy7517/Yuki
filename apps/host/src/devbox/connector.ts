import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import {
  randomTokenB64Url,
  RELAY_LIMITS,
  RelayCloseCode,
} from "@yuki/relay-contract";
import { transport } from "@yuki/native/transport";
import { readOffer, hostPattern } from "./offer";
import { op, Refusal } from "@yuki/host-core/wire";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { SshHosts } from "../ssh/hosts";

import {
  failureOfRun,
  remoteCommand,
  runSsh,
  spawnSshStream,
  sshArgs,
} from "../ssh/run";

const helper = 'exec "$HOME/.local/bin/yuki-devbox" ';
interface Ticket {
  hostId: string;
  pairedHostId: string;
  fallback: boolean;
}

export interface DevboxConnector {
  upgrade: (req: IncomingMessage, peer: Duplex, head: Buffer) => Promise<void>;
  stop: () => void;
}

/** The SSH target comes exclusively from a saved local record. A random in-memory
 * grant lets the desktop reopen its tunnel after switching away from the local Wire. */
export function createDevboxConnector(
  wire: Wire,
  ssh: SshHosts,
): DevboxConnector {
  const tickets = new Map<string, Ticket>();
  const peers = new Set<Duplex>();
  const errors = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  let stopped = false;

  async function command(
    hostId: string,
  ): Promise<{ program: string; args: string[] }> {
    const target = await ssh.terminal(ssh.require(hostId).machineId);
    const args = sshArgs(
      target.route,
      {
        ...target.options,
        explicit: target.explicit,
        keys: { ...target.keys, strict: "yes" },
      },
      null,
    );
    return { program: target.program, args };
  }

  const off = op(wire, "relay", "devbox", async (args, context) => {
    if (context.deviceId !== undefined) {
      throw new Refusal("local_only", "Open Devbox from the local desktop");
    }
    const hostId = args.string("hostId");
    const known = args.optionalString("pairedHostId");
    const fallback = args.optionalBoolean("fallback") === true;
    const { program, args: route } = await command(hostId);
    let offer: ReturnType<typeof readOffer> | null = null;
    if (known === undefined) {
      const result = await runSsh(
        program,
        [...route, remoteCommand(`${helper}offer`)],
        RELAY_LIMITS.sshConnectMs,
      );
      if (result.code !== 0) {
        const failure = failureOfRun(result);
        throw new Refusal(
          "ssh_failed",
          result.code === 127
            ? "Install yuki-devbox on the SSH host first."
            : failure.text,
        );
      }
      offer = readOffer(result.stdout);
    }
    const pairedHostId = known ?? offer?.relayHostId;
    if (
      stopped ||
      pairedHostId === undefined ||
      !hostPattern.test(pairedHostId)
    ) {
      throw new Error("Invalid Devbox host");
    }
    const ticket = randomTokenB64Url(32);
    if (tickets.size >= 64) {
      const first = tickets.keys().next();
      if (first.done !== true) {
        tickets.delete(first.value);
      }
    }
    tickets.set(ticket, { hostId, pairedHostId, fallback });
    return { ticket, ...(offer ? { offer } : {}) };
  });

  async function upgrade(
    req: IncomingMessage,
    peer: Duplex,
    head: Buffer,
  ): Promise<void> {
    const bearer = req.headers.authorization;
    const ticket =
      bearer?.startsWith("Bearer ") === true
        ? tickets.get(bearer.slice(7))
        : undefined;
    const key = req.headers["sec-websocket-key"];
    const hello = req.headers["x-yuki-e2ee-hello"];
    if (
      stopped ||
      !ticket ||
      req.url !== `/devbox/${ticket.pairedHostId}` ||
      req.method !== "GET" ||
      typeof key !== "string" ||
      !/^[A-Za-z0-9+/]{22}==$/u.test(key) ||
      typeof hello !== "string" ||
      !/^[A-Za-z0-9_-]{1,2048}$/u.test(hello) ||
      head.length > 0 ||
      peers.size >= 16
    ) {
      peer.destroy();
      return;
    }
    peers.add(peer);
    peer.once("close", () => {
      peers.delete(peer);
    });
    peer.on("error", () => {
      peer.destroy();
    });
    const { program, args } = await command(ticket.hostId);
    if (!peers.has(peer) || peer.destroyed) {
      return;
    }
    const stream = spawnSshStream(program, [
      ...args,
      remoteCommand(`${helper}connect`),
    ]);
    let attached = false;
    const isAttached = (): boolean => attached;
    const timer = setTimeout(() => {
      stream.kill();
    }, RELAY_LIMITS.sshConnectMs);
    timer.unref();
    peer.once("close", () => {
      clearTimeout(timer);
      stream.kill();
    });
    stream.stdin.on("error", () => {
      /* ssh exit is handled by done */
    });
    stream.stdout.on("error", () => {
      peer.destroy();
    });
    stream.stdout.once("data", () => {
      attached = true;
      clearTimeout(timer);
    });
    // Rebuild the upgrade from the two permitted headers only. The local grant
    // never leaves this process and no relay resume credential enters the tunnel.
    stream.stdin.write(
      [
        `GET /connect/${ticket.pairedHostId} HTTP/1.1`,
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${key}`,
        `X-Yuki-E2ee-Hello: ${hello}`,
        "",
        "",
      ].join("\r\n"),
    );
    peer.pipe(stream.stdin);
    stream.stdout.pipe(peer, { end: false });
    const result = await stream.done;
    clearTimeout(timer);
    if (!peers.has(peer)) {
      return;
    }
    if (isAttached()) {
      peer.end();
      return;
    }
    const kind = failureOfRun(result).kind;
    const network =
      result.code === 255 &&
      ["refused", "host-name", "unreachable", "timeout"].includes(kind);
    const retry =
      transport.yuki_route(
        Number(ticket.fallback),
        Number(attached),
        Number(network),
      ) === 1;
    peer.unpipe(stream.stdin);
    errors.handleUpgrade(req, peer, head, (socket) => {
      peer.resume();
      socket.on("error", () => {
        socket.terminate();
      });
      socket.close(
        retry ? RelayCloseCode.SshUnreachable : RelayCloseCode.BadCredential,
        retry ? "ssh_unreachable" : `ssh_${kind}`,
      );
    });
  }
  return {
    upgrade,
    stop(): void {
      stopped = true;
      off();
      tickets.clear();
      for (const peer of peers) {
        peer.destroy();
      }
      errors.close();
    },
  };
}
