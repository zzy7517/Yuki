import { lstatSync, chmodSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { isRecord, parseJson } from "@yuki/json";
import {
  E2EE_VERSION,
  RelayCloseCode,
  RELAY_LIMITS,
  type E2eeHello,
} from "@yuki/relay-contract";
import type { RelayBridge } from "../relay/bridge";

function helloOf(header: string | string[] | undefined): E2eeHello | undefined {
  if (typeof header !== "string") {
    return undefined;
  }
  try {
    const value = parseJson(Buffer.from(header, "base64url").toString("utf8"));
    if (
      isRecord(value) &&
      value.v === E2EE_VERSION &&
      typeof value.clientEphemeralPubB64 === "string" &&
      typeof value.clientNonceB64 === "string"
    ) {
      return {
        v: E2EE_VERSION,
        clientEphemeralPubB64: value.clientEphemeralPubB64,
        clientNonceB64: value.clientNonceB64,
      };
    }
  } catch {
    // Fail the upgrade before creating any device or Wire state.
  }
  return undefined;
}

export function checkDevboxDirectory(dataDir: string): void {
  const dir = lstatSync(dataDir);
  if (
    process.platform !== "linux" ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    (dir.mode & 0o077) !== 0
  ) {
    throw new Error("Devbox requires a private Linux data directory (0700)");
  }
}

/** This socket is also the local pairing authority. It must never listen on TCP.
 * The caller owns the exclusive host directory lease before removing a stale socket. */
export async function listenDevbox(
  dataDir: string,
  relay: RelayBridge,
): Promise<{ stop(): Promise<void> }> {
  const path = join(dataDir, "host.sock");
  if (Buffer.byteLength(path) > 107) {
    throw new Error("Devbox socket path too long");
  }
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old) {
    if (!old.isSocket()) {
      throw new Error("Devbox socket path already occupied");
    }
    unlinkSync(path);
  }
  const server = createServer((request, response) => {
    const handle = async (): Promise<void> => {
      response.setHeader("cache-control", "no-store");
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      try {
        if (request.url === "/relay") {
          const url = request.headers["x-yuki-relay"];
          const secret = request.headers.authorization;
          if (
            typeof url !== "string" ||
            !url.startsWith("wss://") ||
            secret?.startsWith("Bearer ") !== true ||
            secret.length <= 7
          ) {
            response.writeHead(400).end();
            return;
          }
          relay.configure(url, secret.slice(7));
          response.end(
            "Relay configured. Run yuki-devbox pair once connected.\n",
          );
          return;
        }
        if (request.url === "/phone") {
          const { uri } = await relay.createPairingCode();
          response.end(`${uri}\n`);
          return;
        }
        if (request.url === "/pair") {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(relay.directOffer()));
          return;
        }
        response.writeHead(404).end();
      } catch {
        response.writeHead(503).end();
      }
    };
    void handle();
  });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.maxDataFrameBytes,
  });
  server.on("upgrade", (request, peer, head) => {
    const hello = helloOf(request.headers["x-yuki-e2ee-hello"]);
    if (!hello || request.url?.startsWith("/connect/") !== true) {
      peer.destroy();
      return;
    }
    sockets.handleUpgrade(request, peer, head, (ws) => {
      ws.on("error", () => {
        ws.terminate();
      });
      if (request.url !== `/connect/${relay.identity.relayHostId}`) {
        ws.close(RelayCloseCode.BadCredential, "host_key_mismatch");
        return;
      }
      const attach = async (): Promise<void> => {
        try {
          await relay.acceptDirect(ws, hello);
        } catch {
          ws.terminate();
        }
      };
      void attach();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    async stop() {
      for (const ws of sockets.clients) {
        ws.terminate();
      }
      sockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
