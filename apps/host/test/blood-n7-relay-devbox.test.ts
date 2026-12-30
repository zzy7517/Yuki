/*
 * Wave 10: Native Blood Outbound Relay Bridge (`yuki-server relay-bridge`) &
 * Devbox Private Unix Socket Bridge (`yuki-server devbox-serve`) E2E Suite.
 *
 * Verifies real OS processes with ZERO Node Host:
 * 1. `wss://` fail-closed boundary (refuses to silently downgrade to cleartext `ws://`).
 * 2. Wrong `--relay-join-secret` rejected by real `apps/relay` with zero secret leakage.
 * 3. Real `apps/relay` + real `yuki-server host` + real `yuki-server relay-bridge`:
 *    - Persistent `0600` `relay-keypair.json` + valid `yuki://pair?v=2&code=...` offer.
 *    - Real `@yuki/relay-contract` E2EE v1 (`E2eeSession.forClient`) pairing + host Ed25519
 *      proof verification + Wire `hello` + RPC round-trip (`auth.status`, `projects.create/list`).
 *    - Paired device `mode: "device"` reconnect using installed resume credential.
 *    - Fail-closed rejection (`4401`) of unauthorized / invalid-signature device.
 *    - Relay server drop & restart on the same port -> automatic reconnect with backoff ->
 *      post-reconnect Wire RPC round-trip.
 *    - Clean `SIGTERM` shutdown with exit code 0 and zero orphan processes.
 * 4. Real `yuki-server devbox-serve` on a temp `0700` dir + `0600` Unix socket:
 *    - Refuses `0755` shared directory and preserves regular file occupying socket path.
 *    - Verifies `0600` socket file mode.
 *    - Rejects unauthorized `/ws` client (HTTP 401); accepts concurrent authorized clients
 *      for Wire `hello` + RPC round-trip.
 *    - Supports `POST /pair` (validated by `readOffer`) + direct E2EE v1 `/connect/<relayHostId>`
 *      handshake, pairing, device reconnect, host-key mismatch `4401`, and bad-signature `4401`.
 *    - Clean `SIGTERM` shutdown unlinks the Unix socket cleanly.
 *
 * Uses isolated temporary directories and loopback TCP / Unix sockets only. NEVER touches `~/.yuki`.
 */
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  parsePairingOffer,
  randomTokenB64Url,
  RELAY_PROTOCOL_VERSION,
  sha256B64Url,
  sha256Hex,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeHello,
  type E2eeReady,
} from "@yuki/relay-contract";
import { startRelayServer, type RelayServer } from "@yuki/relay/server";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createConnection } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createServer as createTlsServer } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { readOffer } from "../src/devbox/offer";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const tempBaseDir = process.env.TMPDIR ?? "/tmp";
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";

function bloodEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(localSqlite350)) {
    env.YUKI_SQLITE_LIB = localSqlite350;
  }
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new TypeError(`expected JSON object, got ${typeof parsed}`);
  }
  return parsed;
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw new TypeError(`expected string field '${key}', got ${typeof v}`);
  }
  return v;
}

function numberField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number") {
    throw new TypeError(`expected numeric field '${key}', got ${typeof v}`);
  }
  return v;
}

function recordField(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const v = obj[key];
  if (!isRecord(v)) {
    throw new TypeError(`expected object field '${key}', got ${typeof v}`);
  }
  return v;
}

function parseE2eeReady(obj: Record<string, unknown>): E2eeReady {
  if (obj.v !== E2EE_VERSION) {
    throw new TypeError(`unexpected E2eeReady version: ${String(obj.v)}`);
  }
  return {
    v: E2EE_VERSION,
    sessionIdB64: stringField(obj, "sessionIdB64"),
    hostEphemeralPubB64: stringField(obj, "hostEphemeralPubB64"),
    hostNonceB64: stringField(obj, "hostNonceB64"),
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function rawDataToBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(
      raw.filter((part): part is Buffer => Buffer.isBuffer(part)),
    );
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  if (typeof raw === "string") {
    return Buffer.from(raw, "utf8");
  }
  throw new TypeError(`unexpected ws payload type ${typeof raw}`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface SpawnedProc {
  readonly child: ChildProcess;
  readonly exited: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  readonly output: () => string;
}

interface E2eeWireClient {
  readonly ws: WebSocket;
  readonly auth: Record<string, unknown>;
  sendWire(frame: Record<string, unknown>): Promise<void>;
  recvWire(timeoutMs?: number): Promise<Record<string, unknown>>;
  call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function unixHttpPost(
  socketPath: string,
  path: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: "POST",
        path,
        ...(headers === undefined ? {} : { headers }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

class PlainWireWsClient {
  readonly ws: WebSocket;
  readonly #frames: Record<string, unknown>[] = [];
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;
  readonly closePromise: Promise<{ code: number; reason: string }>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closePromise = new Promise((resolve) => {
      ws.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString("utf8") });
      });
    });
    ws.on("message", (raw) => {
      const frame = parseJsonRecord(rawDataToBuffer(raw).toString("utf8"));
      this.#frames.push(frame);
      for (let i = this.#waiters.length - 1; i >= 0; i--) {
        const w = this.#waiters[i];
        if (w !== undefined && w.pred(frame)) {
          this.#waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    });
  }

  static async connect(
    url: string,
    token?: string,
  ): Promise<PlainWireWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        url,
        token === undefined
          ? undefined
          : { headers: { authorization: `Bearer ${token}` } },
      );
      ws.once("open", () => {
        resolve(new PlainWireWsClient(ws));
      });
      ws.once("error", reject);
    });
  }

  async waitForFrame(
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs = 8000,
  ): Promise<Record<string, unknown>> {
    for (const f of this.#frames) {
      if (pred(f)) {
        return f;
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (f: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(f);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx !== -1) {
          this.#waiters.splice(idx, 1);
        }
        reject(new Error("timed out waiting for plain Wire frame"));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(): Promise<Record<string, unknown>> {
    this.ws.send(
      JSON.stringify({ op: "hello", protocolVersion: PROTOCOL_VERSION }),
    );
    return this.waitForFrame((f) => f.type === "hello" || f.type === "error");
  }

  async call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = `req-${String(this.#nextReq++)}`;
    this.ws.send(
      JSON.stringify({
        op: "call",
        target,
        action,
        ...(args === undefined ? {} : { args }),
        requestId,
      }),
    );
    return this.waitForFrame(
      (f) => f.type === "reply" && f.requestId === requestId,
    );
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, "done");
    }
    await this.closePromise;
  }
}

describe.skipIf(process.platform === "win32")(
  "Wave 10: Native Blood Relay Bridge & Devbox Unix Socket E2E (zero Node Host)",
  () => {
    const dirs: string[] = [];
    const children: ChildProcess[] = [];
    const relays: RelayServer[] = [];
    const sockets: WebSocket[] = [];
    const extraServers: Server[] = [];

    afterEach(async () => {
      for (const ws of sockets.splice(0)) {
        ws.terminate();
      }
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            child.once("exit", () => {
              resolve();
            });
          });
        }
      }
      for (const relay of relays.splice(0)) {
        await relay.stop().catch(() => undefined);
      }
      for (const srv of extraServers.splice(0)) {
        await new Promise<void>((resolve) => {
          srv.close(() => {
            resolve();
          });
          srv.closeAllConnections();
        });
      }
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(`${tempBaseDir}/${prefix}`);
      chmodSync(dir, 0o700);
      dirs.push(dir);
      return dir;
    }

    function spawnServer(
      args: readonly string[],
      extraEnv?: Readonly<Record<string, string>>,
    ): SpawnedProc {
      const child = spawn(bloodServerBin, [...args], {
        cwd: repoRoot,
        env:
          extraEnv === undefined ? bloodEnv() : { ...bloodEnv(), ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let combined = "";
      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => {
          resolve({ code, signal });
        });
      });
      return { child, exited, output: () => combined };
    }

    async function bootBloodHost(opts: {
      dataDir: string;
      authToken: string;
    }): Promise<{ proc: SpawnedProc; port: number }> {
      const readyFile = `${opts.dataDir}/host-ready.json`;
      const proc = spawnServer([
        "host",
        "--data-dir",
        opts.dataDir,
        "--migrations-dir",
        migrationsDir,
        "--port",
        "0",
        "--ready-file",
        readyFile,
        "--auth-token",
        opts.authToken,
      ]);
      await vi.waitFor(
        () => {
          if (proc.child.exitCode !== null) {
            throw new Error(
              `yuki-server host exited early (${String(proc.child.exitCode)}): ${proc.output()}`,
            );
          }
          expect(existsSync(readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );
      const ready = parseJsonRecord(readFileSync(readyFile, "utf8"));
      return { proc, port: numberField(ready, "port") };
    }

    async function dialE2eeClient(opts: {
      wsUrl: string;
      direct: boolean;
      relayHostId: string;
      hostX25519PubB64: string;
      hostEd25519PubB64: string;
      deviceId: string;
      deviceKeyPair: Awaited<ReturnType<typeof generateEd25519KeyPair>>;
      mode: "pair" | "device";
      credential?: string;
      pairNonce?: string;
      resumeToken?: string;
      corruptSignature?: boolean;
    }): Promise<E2eeWireClient> {
      const clientEph = await generateX25519KeyPair();
      const clientEphSer = await exportKeyPair(clientEph);
      const e2eeHello: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: clientEphSer.publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };

      const ws = opts.direct
        ? new WebSocket(opts.wsUrl, {
            headers: {
              "x-yuki-e2ee-hello": Buffer.from(
                JSON.stringify(e2eeHello),
                "utf8",
              ).toString("base64url"),
            },
          })
        : new WebSocket(opts.wsUrl);
      sockets.push(ws);

      const incoming: Buffer[] = [];
      let waiter: ((buf: Buffer) => void) | undefined = undefined;
      let closedInfo: { code: number; reason: string } | undefined = undefined;

      ws.on("message", (raw) => {
        const buf = rawDataToBuffer(raw);
        if (waiter !== undefined) {
          const resolve = waiter;
          waiter = undefined;
          resolve(buf);
        } else {
          incoming.push(buf);
        }
      });
      ws.on("close", (code, reason) => {
        closedInfo = { code, reason: reason.toString("utf8") };
      });

      const nextFrame = async (timeoutMs = 8000): Promise<Buffer> => {
        const queued = incoming.shift();
        if (queued !== undefined) {
          return queued;
        }
        if (closedInfo !== undefined) {
          throw new Error(
            `closed ${String(closedInfo.code)}: ${closedInfo.reason}`,
          );
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiter = undefined;
            ws.off("close", onClose);
            reject(new Error("timed out waiting for E2EE ws frame"));
          }, timeoutMs);
          const onClose = (code: number, reason: Buffer): void => {
            clearTimeout(timer);
            waiter = undefined;
            reject(
              new Error(`closed ${String(code)}: ${reason.toString("utf8")}`),
            );
          };
          waiter = (buf) => {
            clearTimeout(timer);
            ws.off("close", onClose);
            resolve(buf);
          };
          ws.once("close", onClose);
        });
      };

      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          resolve();
        });
        ws.once("error", reject);
      });

      if (!opts.direct) {
        ws.send(
          JSON.stringify({
            type: "relay-auth",
            v: RELAY_PROTOCOL_VERSION,
            credential: opts.credential ?? "",
            deviceId: opts.deviceId,
            e2eeHello,
          }),
        );
      }

      const relayHelloRaw = await nextFrame();
      const relayHello = parseJsonRecord(relayHelloRaw.toString("utf8"));
      expect(relayHello.ok).toBe(true);
      const e2eeReady = parseE2eeReady(recordField(relayHello, "e2eeReady"));

      const cipher = await E2eeSession.forClient({
        relayHostId: opts.relayHostId,
        hostX25519PubB64: opts.hostX25519PubB64,
        clientEphemeralPrivateKey: clientEph.privateKey,
        hello: e2eeHello,
        ready: e2eeReady,
      });

      const devSer = await exportKeyPair(opts.deviceKeyPair);
      const buildAuth = async (): Promise<E2eeAuth> => {
        if (opts.mode === "pair") {
          const pairNonce = opts.pairNonce ?? "";
          const msg = buildDeviceAuthMessage(
            cipher.transcriptHashB64,
            opts.deviceId,
            "pair",
            pairNonce,
          );
          const sig = await signEd25519(opts.deviceKeyPair.privateKey, msg);
          return {
            type: "e2ee-auth",
            v: E2EE_VERSION,
            mode: "pair",
            transcriptHashB64: cipher.transcriptHashB64,
            pairNonce,
            deviceId: opts.deviceId,
            deviceName: "Wave10 E2E Client",
            devicePubKeyB64: devSer.publicKeyB64,
            signatureB64:
              opts.corruptSignature === true ? "AAAA".repeat(21) : sig,
            resumeTokenHash: await sha256B64Url(
              opts.resumeToken ?? randomTokenB64Url(24),
            ),
            installReqId: randomTokenB64Url(12),
          };
        }
        const msg = buildDeviceAuthMessage(
          cipher.transcriptHashB64,
          opts.deviceId,
          "device",
        );
        const sig = await signEd25519(opts.deviceKeyPair.privateKey, msg);
        return {
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "device",
          transcriptHashB64: cipher.transcriptHashB64,
          deviceId: opts.deviceId,
          signatureB64:
            opts.corruptSignature === true ? "AAAA".repeat(21) : sig,
        };
      };
      const authMsg = await buildAuth();

      const sealedAuth = await cipher.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify(authMsg),
      );
      ws.send(sealedAuth, { binary: true });

      const authReplyEnc = await nextFrame();
      const authReplyDec = await cipher.decrypt(authReplyEnc);
      expect(authReplyDec.payloadType).toBe(E2eePayloadType.AuthJson);
      const authReply = parseJsonRecord(cipher.decodeText(authReplyDec));
      expect(authReply.type).toBe("e2ee-authenticated");
      expect(authReply.deviceId).toBe(opts.deviceId);
      expect(authReply.transcriptHashB64).toBe(cipher.transcriptHashB64);

      // Verify the Blood Host's Ed25519 authentication signature!
      const hostPubKey = await importEd25519PublicKey(opts.hostEd25519PubB64);
      const hostProofOk = await verifyEd25519(
        hostPubKey,
        stringField(authReply, "hostSignatureB64"),
        `yuki-host-auth-v1\n${cipher.transcriptHashB64}\n${opts.deviceId}`,
      );
      expect(hostProofOk).toBe(true);

      let reqCounter = 1;
      const sendWire = async (
        frame: Record<string, unknown>,
      ): Promise<void> => {
        const sealed = await cipher.encrypt(
          E2eePayloadType.WireText,
          JSON.stringify(frame),
        );
        ws.send(sealed, { binary: true });
      };
      const recvWire = async (
        timeoutMs = 8000,
      ): Promise<Record<string, unknown>> => {
        for (;;) {
          const enc = await nextFrame(timeoutMs);
          const dec = await cipher.decrypt(enc);
          if (dec.payloadType === E2eePayloadType.WireText) {
            return parseJsonRecord(cipher.decodeText(dec));
          }
        }
      };

      return {
        ws,
        auth: authReply,
        sendWire,
        recvWire,
        async call(target, action, args) {
          const requestId = `e2ee-req-${String(reqCounter++)}`;
          await sendWire({
            op: "call",
            target,
            action,
            ...(args === undefined ? {} : { args }),
            requestId,
          });
          for (;;) {
            const frame = await recvWire();
            if (frame.type === "reply" && frame.requestId === requestId) {
              return frame;
            }
          }
        },
        async close() {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, "done");
          }
          await new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            ws.once("close", () => {
              resolve();
            });
          });
        },
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("1. relay-bridge fails closed on wss:// when TLS unavailable, verifies real loopback wss:// with CA (and rejects untrusted CA), and rejects bad join-secret without logging secrets", async () => {
      const workDir = makeTempDir("yuki-w10-wss-");

      // 1a. wss:// MUST fail closed with clear TLS boundary diagnostic when OpenSSL 3 cannot be loaded
      // (explicit YUKI_TLS_LIB override is strictly fail-closed and NEVER downgrades to ws://).
      const wssProc = spawnServer(
        [
          "relay-bridge",
          "--relay",
          "wss://relay.example.com",
          "--data-dir",
          workDir,
          "--host-ws",
          "ws://127.0.0.1:9999/ws",
        ],
        { YUKI_TLS_LIB: "/nonexistent/yuki-missing-libssl.so.3" },
      );
      const wssExit = await wssProc.exited;
      expect(wssExit.code).toBe(1);
      expect(wssProc.output()).toMatch(/wss:\/\/.*TLS/iu);

      // 1a-ii. devbox-serve --host-ws wss://... MUST fail closed (NEVER downgrade to ws:// or bind host.sock).
      const devboxWssDir = makeTempDir("yuki-w12-devbox-wss-");
      const devboxWssReady = `${devboxWssDir}/ready.json`;
      const devboxWssProc = spawnServer([
        "devbox-serve",
        "--host-ws",
        "wss://127.0.0.1:19999/ws",
        "--data-dir",
        devboxWssDir,
        "--ready-file",
        devboxWssReady,
      ]);
      const devboxWssExit = await devboxWssProc.exited;
      expect(devboxWssExit.code).toBe(1);
      expect(existsSync(devboxWssReady)).toBe(false);
      expect(devboxWssProc.output()).toMatch(/wss:\/\//iu);

      // 1b. Wrong join secret against real apps/relay: rejected fail-closed & secret never logged.
      const relayDir = makeTempDir("yuki-w10-badsec-relay-");
      const bridgeDir = makeTempDir("yuki-w10-badsec-bridge-");
      const realSecret = "top-secret-relay-join-987654";
      const wrongSecret = "wrong-join-secret-do-not-log-123456";
      const relay = await startRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: `${relayDir}/relay.sqlite`,
        joinSecret: realSecret,
      });
      relays.push(relay);

      const bridge = spawnServer([
        "relay-bridge",
        "--relay",
        relay.wsUrl,
        "--relay-join-secret",
        wrongSecret,
        "--data-dir",
        bridgeDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
        "--reconnect-base-ms",
        "100",
      ]);

      await sleep(350);
      expect(relay.hosts()).toBe(0);

      bridge.child.kill("SIGTERM");
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
      expect(bridge.output()).not.toContain(wrongSecret);
      expect(bridge.output()).not.toContain(realSecret);

      // 1c. Real loopback wss:// TLS 1.2+ handshake against real apps/relay behind a loopback TLS terminator:
      //     - Untrusted CA MUST be rejected (relay.hosts() remains 0, zero silent downgrade).
      //     - Verified CA (YUKI_TLS_CA_FILE) MUST complete TLS + Relay control handshake (relay.hosts() === 1).
      let hasOpenssl = false;
      try {
        execFileSync("openssl", ["version"], { stdio: "ignore" });
        hasOpenssl = true;
      } catch {
        hasOpenssl = false;
      }
      if (hasOpenssl) {
        const tlsDir = makeTempDir("yuki-s5-wss-tls-");
        const caKey = `${tlsDir}/ca.key`;
        const caCrt = `${tlsDir}/ca.crt`;
        const wrongCaKey = `${tlsDir}/wrong-ca.key`;
        const wrongCaCrt = `${tlsDir}/wrong-ca.crt`;
        const srvKey = `${tlsDir}/srv.key`;
        const srvCsr = `${tlsDir}/srv.csr`;
        const srvCrt = `${tlsDir}/srv.crt`;
        const extPath = `${tlsDir}/srv.ext`;
        writeFileSync(
          extPath,
          "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
          "utf8",
        );
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            caKey,
            "-out",
            caCrt,
            "-days",
            "1",
            "-subj",
            "/CN=Yuki W12 Test CA",
          ],
          { stdio: "ignore" },
        );
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            wrongCaKey,
            "-out",
            wrongCaCrt,
            "-days",
            "1",
            "-subj",
            "/CN=Yuki W12 Untrusted CA",
          ],
          { stdio: "ignore" },
        );
        execFileSync(
          "openssl",
          [
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            srvKey,
            "-out",
            srvCsr,
            "-subj",
            "/CN=localhost",
          ],
          { stdio: "ignore" },
        );
        execFileSync(
          "openssl",
          [
            "x509",
            "-req",
            "-in",
            srvCsr,
            "-CA",
            caCrt,
            "-CAkey",
            caKey,
            "-CAcreateserial",
            "-out",
            srvCrt,
            "-days",
            "1",
            "-extfile",
            extPath,
          ],
          { stdio: "ignore" },
        );

        const tlsProxy = createTlsServer(
          {
            key: readFileSync(srvKey),
            cert: readFileSync(srvCrt),
            minVersion: "TLSv1.2",
          },
          (tlsSock) => {
            const upstream = createConnection({
              host: "127.0.0.1",
              port: relay.port,
            });
            tlsSock.pipe(upstream);
            upstream.pipe(tlsSock);
            tlsSock.on("error", () => {
              upstream.destroy();
            });
            upstream.on("error", () => {
              tlsSock.destroy();
            });
          },
        );
        tlsProxy.on("tlsClientError", () => undefined);
        const tlsPort = await new Promise<number>((resolve, reject) => {
          tlsProxy.once("error", reject);
          tlsProxy.listen(0, "127.0.0.1", () => {
            const addr = tlsProxy.address();
            if (addr !== null && typeof addr === "object") {
              resolve(addr.port);
            } else {
              reject(new Error("failed to bind loopback TLS proxy"));
            }
          });
        });

        try {
          // Untrusted CA MUST fail closed (never connects to relay).
          const untrustedDir = makeTempDir("yuki-s5-wss-untrusted-");
          const badBridge = spawnServer(
            [
              "relay-bridge",
              "--relay",
              `wss://127.0.0.1:${String(tlsPort)}`,
              "--relay-join-secret",
              realSecret,
              "--data-dir",
              untrustedDir,
              "--host-ws",
              "ws://127.0.0.1:9999/ws",
              "--reconnect-base-ms",
              "100",
            ],
            { YUKI_TLS_CA_FILE: wrongCaCrt },
          );
          await sleep(400);
          expect(relay.hosts()).toBe(0);
          badBridge.child.kill("SIGTERM");
          expect(await badBridge.exited).toEqual({ code: 0, signal: null });

          // Verified CA MUST succeed end-to-end over wss://!
          const trustedDir = makeTempDir("yuki-s5-wss-trusted-");
          const tlsReadyFile = `${trustedDir}/tls-ready.json`;
          const goodBridge = spawnServer(
            [
              "relay-bridge",
              "--relay",
              `wss://127.0.0.1:${String(tlsPort)}`,
              "--relay-join-secret",
              realSecret,
              "--data-dir",
              trustedDir,
              "--host-ws",
              "ws://127.0.0.1:9999/ws",
              "--ready-file",
              tlsReadyFile,
              "--reconnect-base-ms",
              "50",
            ],
            { YUKI_TLS_CA_FILE: caCrt },
          );
          await vi.waitFor(
            () => {
              if (goodBridge.child.exitCode !== null) {
                throw new Error(
                  `wss relay-bridge exited early (${String(goodBridge.child.exitCode)}): ${goodBridge.output()}`,
                );
              }
              expect(existsSync(tlsReadyFile)).toBe(true);
            },
            { timeout: 10_000, interval: 25 },
          );
          const tlsReady = parseJsonRecord(readFileSync(tlsReadyFile, "utf8"));
          expect(tlsReady.ready).toBe(true);
          expect(tlsReady.relayUrl).toBe(`wss://127.0.0.1:${String(tlsPort)}`);
          expect(relay.hosts()).toBe(1);

          goodBridge.child.kill("SIGTERM");
          expect(await goodBridge.exited).toEqual({ code: 0, signal: null });
        } finally {
          await new Promise<void>((resolve) => {
            tlsProxy.close(() => {
              resolve();
            });
          });
        }
      }
    });

    test("2. relay-bridge E2E: real apps/relay + yuki-server host + E2EE v1 pairing, Wire hello/RPC, device reconnect, bad-sig refusal, relay drop/reconnect, and clean SIGTERM shutdown", async () => {
      const relayDir = makeTempDir("yuki-w10-relay-");
      const hostDir = makeTempDir("yuki-w10-host-");
      const bridgeDir = makeTempDir("yuki-w10-bridge-");
      const joinSecret = "wave10-join-secret-xyz";
      const hostAuthToken = "wave10-host-token-abc";
      const relayDbPath = `${relayDir}/relay.sqlite`;

      // Boot real apps/relay server.
      const relay1 = await startRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: relayDbPath,
        joinSecret,
      });
      relays.push(relay1);
      const relayPort = relay1.port;

      // Boot real standalone Blood Host (`yuki-server host`).
      const host = await bootBloodHost({
        dataDir: hostDir,
        authToken: hostAuthToken,
      });

      // Boot real Blood outbound Relay bridge (`yuki-server relay-bridge`).
      const readyFile = `${bridgeDir}/relay-ready.json`;
      const offerFile = `${bridgeDir}/pair-offer.json`;
      const bridge = spawnServer([
        "relay-bridge",
        "--relay",
        relay1.wsUrl,
        "--relay-join-secret",
        joinSecret,
        "--data-dir",
        bridgeDir,
        "--host-ws",
        `ws://127.0.0.1:${String(host.port)}/ws`,
        "--host-auth-token",
        hostAuthToken,
        "--ready-file",
        readyFile,
        "--pair-offer-file",
        offerFile,
        "--reconnect-base-ms",
        "50",
      ]);

      await vi.waitFor(
        () => {
          if (bridge.child.exitCode !== null) {
            throw new Error(
              `relay-bridge exited early (${String(bridge.child.exitCode)}): ${bridge.output()}`,
            );
          }
          expect(relay1.hosts()).toBe(1);
          expect(existsSync(readyFile)).toBe(true);
          expect(existsSync(offerFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      // Verify keypair 0600 mode, ready-file hygiene, and PairingOfferV2 compatibility.
      const kpPath = `${bridgeDir}/relay-keypair.json`;
      expect(statSync(kpPath).mode & 0o777).toBe(0o600);
      const readyRaw = readFileSync(readyFile, "utf8");
      expect(readyRaw).not.toContain(joinSecret);
      expect(readyRaw).not.toContain(hostAuthToken);
      const ready = parseJsonRecord(readyRaw);
      expect(ready.status).toBe("connected");
      expect(ready.reconnectCount).toBe(0);

      const offerData = parseJsonRecord(readFileSync(offerFile, "utf8"));
      const parsedOffer = parsePairingOffer(stringField(offerData, "uri"));
      expect(parsedOffer).toBeDefined();
      expect(parsedOffer?.relayHostId).toBe(stringField(ready, "relayHostId"));

      const relayHostId = stringField(ready, "relayHostId");
      const hostX25519PubB64 = stringField(ready, "hostX25519PubB64");
      const hostEd25519PubB64 = stringField(ready, "hostEd25519PubB64");
      const pairNonce = stringField(offerData, "pairNonce");
      const inviteToken = stringField(offerData, "inviteToken");

      // 2a. Pair a real E2EE v1 client via apps/relay -> relay-bridge -> yuki-server host!
      const deviceId = "dev_wave10_phone_01";
      const deviceKeyPair = await generateEd25519KeyPair();
      const resumeToken = randomTokenB64Url(32);

      const client1 = await dialE2eeClient({
        wsUrl: `${relay1.wsUrl}/v1/connect/${relayHostId}`,
        direct: false,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId,
        deviceKeyPair,
        mode: "pair",
        credential: inviteToken,
        pairNonce,
        resumeToken,
      });
      expect(client1.auth.resumeCommitted).toBe(true);

      await client1.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      const hello1 = await client1.recvWire();
      expect(hello1).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });

      const relayStatus = await client1.call("relay", "status");
      expect(relayStatus).toMatchObject({
        ok: true,
        result: {
          configured: false,
          status: "disabled",
        },
      });
      expect(
        stringField(recordField(relayStatus, "result"), "relayHostId"),
      ).toHaveLength(16);

      const projDir = makeTempDir("yuki-w10-relay-proj-");
      const created = await client1.call("projects", "create", {
        name: "Relayed Blood Project",
        path: projDir,
      });
      expect(created).toMatchObject({ ok: true });
      await client1.close();

      // 2b. Reconnect using paired device resume credential (`mode: "device"`).
      const client2 = await dialE2eeClient({
        wsUrl: `${relay1.wsUrl}/v1/connect/${relayHostId}`,
        direct: false,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId,
        deviceKeyPair,
        mode: "device",
        credential: resumeToken,
      });
      await client2.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      const hello2 = await client2.recvWire();
      expect(hello2).toMatchObject({ type: "hello" });
      expect(JSON.stringify(hello2)).toContain("Relayed Blood Project");
      await client2.close();

      // 2c. Reject invalid device signature fail-closed (`4401 bad_device_signature`).
      await expect(
        dialE2eeClient({
          wsUrl: `${relay1.wsUrl}/v1/connect/${relayHostId}`,
          direct: false,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId,
          deviceKeyPair,
          mode: "device",
          credential: resumeToken,
          corruptSignature: true,
        }),
      ).rejects.toThrow(/4401/u);

      // 2d. Relay disconnect & automatic reconnect on same port!
      await relay1.stop();
      const idx1 = relays.indexOf(relay1);
      if (idx1 !== -1) {
        relays.splice(idx1, 1);
      }

      await sleep(120);
      const relay2 = await startRelayServer({
        port: relayPort,
        hostname: "127.0.0.1",
        dbPath: relayDbPath,
        joinSecret,
      });
      relays.push(relay2);

      await vi.waitFor(
        () => {
          expect(relay2.hosts()).toBe(1);
          const refreshed = parseJsonRecord(readFileSync(readyFile, "utf8"));
          expect(
            numberField(refreshed, "reconnectCount"),
          ).toBeGreaterThanOrEqual(1);
        },
        { timeout: 10_000, interval: 25 },
      );

      // Verify full Wire RPC round-trip after automatic reconnect!
      const client3 = await dialE2eeClient({
        wsUrl: `${relay2.wsUrl}/v1/connect/${relayHostId}`,
        direct: false,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId,
        deviceKeyPair,
        mode: "device",
        credential: resumeToken,
      });
      await client3.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      const hello3 = await client3.recvWire();
      expect(hello3).toMatchObject({ type: "hello" });
      expect(JSON.stringify(hello3)).toContain("Relayed Blood Project");
      await client3.close();

      // 2e. Clean SIGTERM shutdown with zero orphan processes and zero secret leakage.
      const bridgePid = bridge.child.pid ?? 0;
      const hostPid = host.proc.child.pid ?? 0;
      bridge.child.kill("SIGTERM");
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
      await vi.waitFor(
        () => {
          expect(relay2.hosts()).toBe(0);
        },
        { timeout: 5000, interval: 25 },
      );
      host.proc.child.kill("SIGTERM");
      expect(await host.proc.exited).toEqual({ code: 0, signal: null });
      expect(isPidAlive(bridgePid)).toBe(false);
      expect(isPidAlive(hostPid)).toBe(false);
      expect(bridge.output()).not.toContain(joinSecret);
      expect(bridge.output()).not.toContain(hostAuthToken);
    });

    test("3. devbox-serve E2E: enforces 0700 dir, preserves occupied non-socket file, 0600 Unix socket, auth gate, Wire RPC + E2EE /connect round-trip, and clean unlink on SIGTERM", async () => {
      const hostDir = makeTempDir("yuki-w10-dbx-host-");
      const devboxDir = makeTempDir("yuki-w10-dbx-");
      const hostAuthToken = "wave10-dbx-host-token";
      const devboxAuthToken = "wave10-dbx-client-token";

      // 3a. Refuses non-private 0755 directory.
      const sharedDir = makeTempDir("yuki-w10-dbx-shared-");
      chmodSync(sharedDir, 0o755);
      const badDirProc = spawnServer([
        "devbox-serve",
        "--data-dir",
        sharedDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
      ]);
      const badDirExit = await badDirProc.exited;
      expect(badDirExit.code).toBe(1);
      expect(badDirProc.output()).toMatch(/private data directory/iu);

      // 3b. Refuses occupied regular file at socket path and preserves it (Postmortem 138).
      const occDir = makeTempDir("yuki-w10-dbx-occ-");
      const occFile = `${occDir}/host.sock`;
      writeFileSync(occFile, "precious-regular-file");
      const occProc = spawnServer([
        "devbox-serve",
        "--data-dir",
        occDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
      ]);
      const occExit = await occProc.exited;
      expect(occExit.code).toBe(1);
      expect(readFileSync(occFile, "utf8")).toBe("precious-regular-file");

      // 3c. Boot real standalone Blood Host + real `yuki-server devbox-serve`.
      const host = await bootBloodHost({
        dataDir: hostDir,
        authToken: hostAuthToken,
      });
      const socketPath = `${devboxDir}/host.sock`;
      const readyFile = `${devboxDir}/devbox-ready.json`;
      const devbox = spawnServer([
        "devbox-serve",
        "--data-dir",
        devboxDir,
        "--socket-path",
        socketPath,
        "--host-ws",
        `ws://127.0.0.1:${String(host.port)}/ws`,
        "--host-auth-token",
        hostAuthToken,
        "--auth-token",
        devboxAuthToken,
        "--host-name",
        "wave10-devbox",
        "--ready-file",
        readyFile,
      ]);

      await vi.waitFor(
        () => {
          if (devbox.child.exitCode !== null) {
            throw new Error(
              `devbox-serve exited early (${String(devbox.child.exitCode)}): ${devbox.output()}`,
            );
          }
          expect(existsSync(readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      // Verify exact 0600 permissions on the Unix domain socket!
      expect(existsSync(socketPath)).toBe(true);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);

      // 3d. Fail-closed auth gate on `/ws` over Unix socket!
      const unixWsUrl = `ws+unix://${socketPath}:/ws`;
      await expect(PlainWireWsClient.connect(unixWsUrl)).rejects.toThrow(
        /401/u,
      );
      await expect(
        PlainWireWsClient.connect(unixWsUrl, "wrong-devbox-token"),
      ).rejects.toThrow(/401/u);

      // Concurrent authorized clients over Unix socket perform Wire hello + RPC round-trip!
      const [c1, c2] = await Promise.all([
        PlainWireWsClient.connect(unixWsUrl, devboxAuthToken),
        PlainWireWsClient.connect(unixWsUrl, devboxAuthToken),
      ]);
      const [h1, h2] = await Promise.all([c1.hello(), c2.hello()]);
      expect(h1).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(h2).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });

      const projDir = makeTempDir("yuki-w10-devbox-proj-");
      const mkProj = await c1.call("projects", "create", {
        name: "Devbox Unix Socket Project",
        path: projDir,
      });
      expect(mkProj).toMatchObject({ ok: true });

      const statusFromC2 = await c2.call("relay", "status");
      expect(statusFromC2).toMatchObject({ ok: true });
      await Promise.all([c1.close(), c2.close()]);

      // 3e. `POST /pair` (matching `apps/host/src/devbox/socket.ts` + `offer.ts::readOffer`)
      //     and direct E2EE v1 tunnel over `/connect/<relayHostId>`!
      const pairRes = await unixHttpPost(socketPath, "/pair");
      expect(pairRes.status).toBe(200);
      const offer = readOffer(pairRes.body);
      expect(offer.hostName).toBe("wave10-devbox");

      // Mismatched hostId on `/connect/<wrong>` closes with 4401 host_key_mismatch.
      const wrongDevKey = await generateEd25519KeyPair();
      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/wronghostid12345`,
          direct: true,
          relayHostId: offer.relayHostId,
          hostX25519PubB64: offer.hostX25519PubB64,
          hostEd25519PubB64: offer.hostEd25519PubB64,
          deviceId: "dev_wave10_ssh_01",
          deviceKeyPair: wrongDevKey,
          mode: "pair",
          pairNonce: offer.pairNonce,
        }),
      ).rejects.toThrow(/4401.*host_key_mismatch/u);

      // Valid E2EE direct pair + Wire RPC round-trip!
      const directDevId = "dev_wave10_ssh_01";
      const directDevKey = await generateEd25519KeyPair();
      const e2ee1 = await dialE2eeClient({
        wsUrl: `ws+unix://${socketPath}:/connect/${offer.relayHostId}`,
        direct: true,
        relayHostId: offer.relayHostId,
        hostX25519PubB64: offer.hostX25519PubB64,
        hostEd25519PubB64: offer.hostEd25519PubB64,
        deviceId: directDevId,
        deviceKeyPair: directDevKey,
        mode: "pair",
        pairNonce: offer.pairNonce,
      });
      await e2ee1.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      const e2eeHello = await e2ee1.recvWire();
      expect(e2eeHello).toMatchObject({ type: "hello" });
      expect(JSON.stringify(e2eeHello)).toContain("Devbox Unix Socket Project");
      await e2ee1.close();

      // Reconnect using `mode: "device"` (no pairNonce needed once paired) & reject bad signature!
      const e2ee2 = await dialE2eeClient({
        wsUrl: `ws+unix://${socketPath}:/connect/${offer.relayHostId}`,
        direct: true,
        relayHostId: offer.relayHostId,
        hostX25519PubB64: offer.hostX25519PubB64,
        hostEd25519PubB64: offer.hostEd25519PubB64,
        deviceId: directDevId,
        deviceKeyPair: directDevKey,
        mode: "device",
      });
      await e2ee2.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await e2ee2.recvWire()).toMatchObject({ type: "hello" });
      await e2ee2.close();

      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${offer.relayHostId}`,
          direct: true,
          relayHostId: offer.relayHostId,
          hostX25519PubB64: offer.hostX25519PubB64,
          hostEd25519PubB64: offer.hostEd25519PubB64,
          deviceId: directDevId,
          deviceKeyPair: directDevKey,
          mode: "device",
          corruptSignature: true,
        }),
      ).rejects.toThrow(/4401/u);

      // 3f. Clean SIGTERM shutdown unlinks Unix socket and exits 0 with zero orphans!
      const devboxPid = devbox.child.pid ?? 0;
      const hostPid = host.proc.child.pid ?? 0;
      devbox.child.kill("SIGTERM");
      expect(await devbox.exited).toEqual({ code: 0, signal: null });
      expect(existsSync(socketPath)).toBe(false);
      expect(isPidAlive(devboxPid)).toBe(false);

      host.proc.child.kill("SIGTERM");
      expect(await host.proc.exited).toEqual({ code: 0, signal: null });
      expect(isPidAlive(hostPid)).toBe(false);
      expect(devbox.output()).not.toContain(devboxAuthToken);
      expect(devbox.output()).not.toContain(hostAuthToken);
    });

    test("4. relay-bridge recovers from both unauthenticated handshake stall and blackholed silent-timeout without deadlocking", async () => {
      const bridgeDir = makeTempDir("yuki-w10-blackhole-");
      const readyFile = `${bridgeDir}/ready.json`;
      let controlAttempts = 0;

      const wss = new WebSocketServer({ noServer: true });
      const server = createServer();
      extraServers.push(server);
      server.on("upgrade", (req, sock, head) => {
        wss.handleUpgrade(req, sock, head, (ws) => {
          sockets.push(ws);
          controlAttempts += 1;
          const attempt = controlAttempts;
          // Attempt 1: blackhole BEFORE hello-ack (never sends host-challenge or closes TCP).
          if (attempt === 1) {
            return;
          }
          // Attempt 2: complete handshake -> hello-ack, then blackhole all pings (never sends pong or closes TCP).
          // Attempt 3+: complete handshake -> hello-ack and stay healthy!
          ws.on("message", (raw) => {
            const msg = parseJsonRecord(rawDataToBuffer(raw).toString("utf8"));
            if (msg.type === "host-hello") {
              ws.send(
                JSON.stringify({
                  type: "host-challenge",
                  challengeId: `ch-${String(attempt)}`,
                  nonceB64: randomTokenB64Url(16),
                  relayEpoch: 1,
                  expiresAt: Date.now() + 10_000,
                }),
              );
            } else if (msg.type === "host-proof") {
              ws.send(
                JSON.stringify({
                  type: "hello-ack",
                  generation: attempt,
                  relayEpoch: 1,
                  controlResumeSecret: randomTokenB64Url(16),
                  pingIntervalMs: 1000,
                  silentTimeoutMs: 75_000,
                  activeConnIds: [],
                }),
              );
            } else if (msg.type === "ping" && attempt >= 3) {
              ws.send(JSON.stringify({ type: "pong", ts: msg.ts }));
            }
          });
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("expected numeric port");
      }

      const bridge = spawnServer([
        "relay-bridge",
        "--relay",
        `ws://127.0.0.1:${String(addr.port)}`,
        "--data-dir",
        bridgeDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
        "--ready-file",
        readyFile,
        "--reconnect-base-ms",
        "50",
        "--handshake-timeout-ms",
        "200",
        "--silent-timeout-ms",
        "300",
      ]);

      // Must recover from Attempt 1 (handshake stall) AND Attempt 2 (silent blackhole) to reach Attempt 3!
      await vi.waitFor(
        () => {
          if (bridge.child.exitCode !== null) {
            throw new Error(`relay-bridge exited early: ${bridge.output()}`);
          }
          expect(controlAttempts).toBeGreaterThanOrEqual(3);
          expect(existsSync(readyFile)).toBe(true);
          const ready = parseJsonRecord(readFileSync(readyFile, "utf8"));
          expect(numberField(ready, "generation")).toBeGreaterThanOrEqual(3);
          expect(numberField(ready, "reconnectCount")).toBeGreaterThanOrEqual(
            1,
          );
        },
        { timeout: 10_000, interval: 25 },
      );

      bridge.child.kill("SIGTERM");
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
    });

    test("5. relay-bridge ignores stale credential-installed across closed Leg A and recycled-FD Leg B", async () => {
      const hostDir = makeTempDir("yuki-w10-stale-host-");
      const bridgeDir = makeTempDir("yuki-w10-stale-bridge-");
      const hostAuthToken = "wave10-stale-host-tok";
      const host = await bootBloodHost({
        dataDir: hostDir,
        authToken: hostAuthToken,
      });

      const readyFile = `${bridgeDir}/ready.json`;
      const offerFile = `${bridgeDir}/offer.json`;

      const ctrlState: { ws: WebSocket | undefined } = { ws: undefined };
      let heldInstallReqId: string | undefined = undefined;
      let heldInstallDeviceId: string | undefined = undefined;
      const dataSockets = new Map<
        string,
        { ws: WebSocket; ready: E2eeReady; frames: Buffer[] }
      >();

      const wss = new WebSocketServer({ noServer: true });
      const server = createServer();
      extraServers.push(server);
      server.on("upgrade", (req, sock, head) => {
        const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
        wss.handleUpgrade(req, sock, head, (ws) => {
          sockets.push(ws);
          if (urlPath === "/v1/host/control") {
            ctrlState.ws = ws;
            ws.on("message", (raw) => {
              const msg = parseJsonRecord(
                rawDataToBuffer(raw).toString("utf8"),
              );
              if (msg.type === "host-hello") {
                ws.send(
                  JSON.stringify({
                    type: "host-challenge",
                    challengeId: "ch-stale",
                    nonceB64: randomTokenB64Url(16),
                    relayEpoch: 1,
                    expiresAt: Date.now() + 10_000,
                  }),
                );
              } else if (msg.type === "host-proof") {
                ws.send(
                  JSON.stringify({
                    type: "hello-ack",
                    generation: 1,
                    relayEpoch: 1,
                    controlResumeSecret: randomTokenB64Url(16),
                    pingIntervalMs: 15_000,
                    silentTimeoutMs: 75_000,
                    activeConnIds: [],
                  }),
                );
              } else if (msg.type === "invite-create") {
                ws.send(
                  JSON.stringify({
                    type: "invite-created",
                    reqId: msg.reqId,
                    ok: true,
                  }),
                );
              } else if (msg.type === "credential-install") {
                // Intentionally HOLD the credential-installed reply!
                heldInstallReqId = stringField(msg, "reqId");
                heldInstallDeviceId = stringField(msg, "deviceId");
              }
            });
          } else if (urlPath.startsWith("/v1/host/data/")) {
            const connId = urlPath.slice("/v1/host/data/".length);
            const readyHdr = req.headers["x-yuki-e2ee-ready"];
            if (typeof readyHdr !== "string") {
              ws.close();
              return;
            }
            const ready = parseE2eeReady(
              parseJsonRecord(
                Buffer.from(readyHdr, "base64url").toString("utf8"),
              ),
            );
            const frames: Buffer[] = [];
            const entry = { ws, ready, frames };
            dataSockets.set(connId, entry);
            ws.on("message", (raw) => {
              entry.frames.push(rawDataToBuffer(raw));
            });
          }
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("expected numeric port");
      }

      const bridge = spawnServer([
        "relay-bridge",
        "--relay",
        `ws://127.0.0.1:${String(addr.port)}`,
        "--data-dir",
        bridgeDir,
        "--host-ws",
        `ws://127.0.0.1:${String(host.port)}/ws`,
        "--host-auth-token",
        hostAuthToken,
        "--ready-file",
        readyFile,
        "--pair-offer-file",
        offerFile,
      ]);

      await vi.waitFor(
        () => {
          expect(existsSync(readyFile)).toBe(true);
          expect(existsSync(offerFile)).toBe(true);
          expect(ctrlState.ws).toBeDefined();
        },
        { timeout: 10_000, interval: 25 },
      );

      const ready = parseJsonRecord(readFileSync(readyFile, "utf8"));
      const offer = parseJsonRecord(readFileSync(offerFile, "utf8"));
      const relayHostId = stringField(ready, "relayHostId");
      const hostX25519PubB64 = stringField(ready, "hostX25519PubB64");
      const pairNonce = stringField(offer, "pairNonce");

      // Open Leg A and send valid `mode: "pair"` e2ee-auth so relay-bridge sends `credential-install`.
      const ephA = await generateX25519KeyPair();
      const ephASer = await exportKeyPair(ephA);
      const helloA: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: ephASer.publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };
      const connIdA = `${relayHostId}.legA`;
      ctrlState.ws?.send(
        JSON.stringify({
          type: "conn-open",
          connId: connIdA,
          connTicket: "ticket-a",
          credentialKind: "invite",
          attachDeadlineMs: 10_000,
          e2eeHello: helloA,
        }),
      );
      await vi.waitFor(() => {
        expect(dataSockets.has(connIdA)).toBe(true);
      });
      const legA = dataSockets.get(connIdA);
      if (legA === undefined) {
        throw new Error("missing legA");
      }
      const cipherA = await E2eeSession.forClient({
        relayHostId,
        hostX25519PubB64,
        clientEphemeralPrivateKey: ephA.privateKey,
        hello: helloA,
        ready: legA.ready,
      });
      const devKeyA = await generateEd25519KeyPair();
      const devKeyASer = await exportKeyPair(devKeyA);
      const authMsgA = buildDeviceAuthMessage(
        cipherA.transcriptHashB64,
        "dev_stale_leg_a",
        "pair",
        pairNonce,
      );
      const sigA = await signEd25519(devKeyA.privateKey, authMsgA);
      const resumeTokenHashA = await sha256B64Url(randomTokenB64Url(24));
      const pairFrameA = await cipherA.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify({
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "pair",
          transcriptHashB64: cipherA.transcriptHashB64,
          pairNonce,
          deviceId: "dev_stale_leg_a",
          deviceName: "Leg A",
          devicePubKeyB64: devKeyASer.publicKeyB64,
          signatureB64: sigA,
          resumeTokenHash: resumeTokenHashA,
          installReqId: "req-stale-leg-a",
        } satisfies E2eeAuth),
      );
      legA.ws.send(pairFrameA, { binary: true });

      // Wait until relay-bridge sends `credential-install` for Leg A, then immediately close Leg A!
      await vi.waitFor(() => {
        expect(heldInstallReqId).toBe("req-stale-leg-a");
      });
      legA.ws.terminate();
      await sleep(80);

      // Now open unauthenticated Leg B (which recycles Leg A's closed POSIX FD!).
      const ephB = await generateX25519KeyPair();
      const ephBSer = await exportKeyPair(ephB);
      const helloB: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: ephBSer.publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };
      const connIdB = `${relayHostId}.legB`;
      ctrlState.ws?.send(
        JSON.stringify({
          type: "conn-open",
          connId: connIdB,
          connTicket: "ticket-b",
          credentialKind: "invite",
          attachDeadlineMs: 10_000,
          e2eeHello: helloB,
        }),
      );
      await vi.waitFor(() => {
        expect(dataSockets.has(connIdB)).toBe(true);
      });
      const legB = dataSockets.get(connIdB);
      if (legB === undefined) {
        throw new Error("missing legB");
      }
      const cipherB = await E2eeSession.forClient({
        relayHostId,
        hostX25519PubB64,
        clientEphemeralPrivateKey: ephB.privateKey,
        hello: helloB,
        ready: legB.ready,
      });

      // Now deliver the STALE `credential-installed` for Leg A's reqId!
      ctrlState.ws?.send(
        JSON.stringify({
          type: "credential-installed",
          reqId: heldInstallReqId,
          deviceId: heldInstallDeviceId,
          committed: true,
          expiresAt: Date.now() + 60_000,
        }),
      );

      // Also attempt to send an unauthenticated Wire `hello` on Leg B.
      const wireHelloB = await cipherB.encrypt(
        E2eePayloadType.WireText,
        JSON.stringify({ op: "hello", protocolVersion: PROTOCOL_VERSION }),
      );
      legB.ws.send(wireHelloB, { binary: true });

      await sleep(250);
      // Leg B MUST NOT have received `e2ee-authenticated` OR any Wire `hello` reply!
      expect(legB.frames).toHaveLength(0);

      bridge.child.kill("SIGTERM");
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
      host.proc.child.kill("SIGTERM");
      expect(await host.proc.exited).toEqual({ code: 0, signal: null });
    });

    test("pairing preserves invites, uses and device scopes across a host restart", async () => {
      const dataDir = makeTempDir("yuki-w11a-invite-");
      const opts = { dataDir, authToken: "w11a-invite" };
      const first = await bootBloodHost(opts);
      const httpCall = async (
        port: number,
        method: "GET" | "POST",
        path: string,
        body?: Record<string, unknown>,
      ): Promise<{ status: number; json: Record<string, unknown> }> => {
        const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${opts.authToken}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return {
          status: res.status,
          json: parseJsonRecord(await res.text()),
        };
      };
      const invRes = await httpCall(
        first.port,
        "POST",
        "/api/v1/pairing/invites",
        {
          scopes: ["artifacts.list"],
          maxUses: 3,
          ttlMs: 120_000,
        },
      );
      expect(invRes.status).toBe(200);
      const invite = invRes.json;
      const inviteId = stringField(invite, "inviteId");
      const redeem = {
        inviteToken: stringField(invite, "inviteToken"),
        deviceId: "phone-a",
        deviceName: "Phone",
        pubKey: "ed25519:phone-a",
      };
      const firstRedeem = await httpCall(
        first.port,
        "POST",
        "/api/v1/pairing/redeem",
        redeem,
      );
      expect(firstRedeem.status).toBe(200);
      expect(firstRedeem.json).toMatchObject({ pubKey: redeem.pubKey });
      first.proc.child.kill("SIGTERM");
      expect(await first.proc.exited).toEqual({ code: 0, signal: null });
      rmSync(`${dataDir}/host-ready.json`, { force: true });

      const second = await bootBloodHost(opts);
      const st1 = await httpCall(second.port, "GET", "/api/v1/pairing/status");
      expect(st1.json).toMatchObject({
        activeInviteCount: 1,
        invites: [{ inviteId, usesLeft: 2 }],
        devices: [
          { id: "phone-a", scopes: ["artifacts.list"], pubKey: redeem.pubKey },
        ],
      });
      const dupRedeem = await httpCall(
        second.port,
        "POST",
        "/api/v1/pairing/redeem",
        redeem,
      );
      expect(dupRedeem.status).toBe(400);
      expect(dupRedeem.json).toMatchObject({
        ok: false,
        code: "device_register_failed",
      });
      const secondRedeem = await httpCall(
        second.port,
        "POST",
        "/api/v1/pairing/redeem",
        {
          ...redeem,
          deviceId: "phone-b",
          pubKey: "ed25519:phone-b",
        },
      );
      expect(secondRedeem.status).toBe(200);
      expect(secondRedeem.json).toMatchObject({ inviteId });
      const st2 = await httpCall(second.port, "GET", "/api/v1/pairing/status");
      expect(st2.json).toMatchObject({
        invites: [{ inviteId, usesLeft: 1 }],
      });
      const revokeRes = await httpCall(
        second.port,
        "POST",
        "/api/v1/pairing/revoke",
        {
          inviteId,
          deviceId: "phone-b",
        },
      );
      expect(revokeRes.status).toBe(200);
      expect(revokeRes.json).toMatchObject({
        inviteRevoked: true,
        deviceRevoked: true,
      });
      const st3 = await httpCall(second.port, "GET", "/api/v1/pairing/status");
      expect(st3.json).toMatchObject({
        activeInviteCount: 0,
        invites: [],
        devices: [{ id: "phone-a" }],
      });
      expect(existsSync(`${dataDir}/pairing.sqlite`)).toBe(false);
      second.proc.child.kill("SIGTERM");
      expect(await second.proc.exited).toEqual({ code: 0, signal: null });
    });

    test("standalone Devbox can initialize a fresh directory before the Host", async () => {
      const dataDir = makeTempDir("yuki-w11a-init-");
      const ready = `${dataDir}/devbox-ready.json`;
      const devbox = spawnServer([
        "devbox-serve",
        "--data-dir",
        dataDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
        "--ready-file",
        ready,
      ]);
      await vi.waitFor(
        () => {
          expect(existsSync(ready), devbox.output()).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );
      devbox.child.kill("SIGTERM");
      expect(await devbox.exited).toEqual({ code: 0, signal: null });

      const host = await bootBloodHost({ dataDir, authToken: "w11a-init" });
      host.proc.child.kill("SIGTERM");
      expect(await host.proc.exited).toEqual({ code: 0, signal: null });
    });

    test("legacy archive includes committed WAL rows without its original sidecars", async () => {
      const dataDir = makeTempDir("yuki-w11a-wal-");
      const path = `${dataDir}/relay-devices.sqlite`;
      const source = new DatabaseSync(path);
      try {
        source.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA wal_autocheckpoint = 0;
          CREATE TABLE paired_device (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, pub_key TEXT NOT NULL,
            created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER
          );
          INSERT INTO paired_device VALUES ('phone', 'Phone', 'key', 0, 30, NULL);
          PRAGMA wal_checkpoint(TRUNCATE);
          UPDATE paired_device SET revoked_at = 50 WHERE id = 'phone';
        `);
        expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
        const host = await bootBloodHost({ dataDir, authToken: "w11a-wal" });
        host.proc.child.kill("SIGTERM");
        expect(await host.proc.exited).toEqual({ code: 0, signal: null });
      } finally {
        source.close();
      }

      for (const dbPath of [
        `${path}.migrated-v1.bak`,
        `${dataDir}/yuki.sqlite`,
      ]) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(
            db
              .prepare(
                "SELECT created_at, revoked_at FROM paired_device WHERE id = 'phone'",
              )
              .get(),
            dbPath,
          ).toEqual({ created_at: 0, revoked_at: 50 });
        } finally {
          db.close();
        }
      }
    });

    test("6. Wave 11A F5: 4-DB legacy consolidation (revocation-wins, least-privilege scopes, pubkey quarantine, 0600 .migrated-v1.bak), live relay-bridge + devbox-serve, corrupt fail-closed, and db-check downgradeSafe: true", async () => {
      const dataDir = makeTempDir("yuki-w11a-f5-data-");
      const relayDir = makeTempDir("yuki-w11a-f5-relay-");
      const hostAuthToken = "wave11a-f5-host-token";
      const devboxAuthToken = "wave11a-f5-devbox-token";
      const joinSecret = "wave11a-f5-join-secret";
      const yukiDbPath = `${dataDir}/yuki.sqlite`;
      const snapPath = `${dataDir}/pre-consolidation-snap.json`;

      // 6a. Boot real Blood Host once to create a full 0084-migrated `yuki.sqlite`, then stop cleanly.
      const initHost = await bootBloodHost({
        dataDir,
        authToken: hostAuthToken,
      });
      initHost.proc.child.kill("SIGTERM");
      expect(await initHost.proc.exited).toEqual({ code: 0, signal: null });
      rmSync(`${dataDir}/host-ready.json`, { force: true });
      expect(existsSync(yukiDbPath)).toBe(true);

      // Capture baseline 0084 schema snapshot via `yuki-server db-check`.
      const snapProc = spawnServer([
        "db-check",
        "--db",
        yukiDbPath,
        "--migrations-dir",
        migrationsDir,
        "--write-snapshot",
        snapPath,
      ]);
      expect(await snapProc.exited).toEqual({ code: 0, signal: null });
      const baselineCheck = parseJsonRecord(snapProc.output().trim());
      expect(baselineCheck.ok).toBe(true);
      expect(baselineCheck.migrationsValid).toBe(true);
      expect(existsSync(snapPath)).toBe(true);

      // 6b. Generate real Ed25519 device keypairs & seed ALL 4 legacy DBs in `dataDir`!
      const nodeActiveKey = await generateEd25519KeyPair();
      const nodeActiveSer = await exportKeyPair(nodeActiveKey);
      const dualActiveKey = await generateEd25519KeyPair();
      const dualActiveSer = await exportKeyPair(dualActiveKey);
      const revokedInYukiKey = await generateEd25519KeyPair();
      const revokedInYukiSer = await exportKeyPair(revokedInYukiKey);
      const revokedInRelayKey = await generateEd25519KeyPair();
      const revokedInRelaySer = await exportKeyPair(revokedInRelayKey);
      const conflictKeyA = await generateEd25519KeyPair();
      const conflictKeyASer = await exportKeyPair(conflictKeyA);
      const conflictKeyB = await generateEd25519KeyPair();
      const conflictKeyBSer = await exportKeyPair(conflictKeyB);

      const bearerTokenPlain = "yuki-legacy-scoped-bearer-token-w11a";
      const bearerTokenHash = await sha256Hex(bearerTokenPlain);
      const disjointBearerPlain = "yuki-disjoint-scopes-bearer-token-w11a";
      const disjointBearerHash = await sha256Hex(disjointBearerPlain);
      const nometaBearerPlain = "yuki-nometa-bearer-token-w11a";
      const nometaBearerHash = await sha256Hex(nometaBearerPlain);
      const nowMs = Date.now();

      // Seed DB 1: `yuki.sqlite` (Node-paired row with NO meta + revoked device + placeholder for scoped bearer
      // + disjoint-scope bearer + missing-meta synthetic bearer + empty-pubkey placeholder).
      {
        const ydb = new DatabaseSync(yukiDbPath);
        try {
          const insDev = ydb.prepare(
            `INSERT INTO paired_device (id, name, pub_key, created_at, last_seen_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          );
          insDev.run(
            "dev_node_active",
            "Node Paired Phone",
            nodeActiveSer.publicKeyB64,
            1000,
            1500,
            null,
          );
          insDev.run(
            "dev_revoked_in_yuki",
            "Revoked In Yuki",
            revokedInYukiSer.publicKeyB64,
            1000,
            1200,
            2000,
          );
          insDev.run("dev_scoped_bearer", "Scoped CLI", "", 1000, 1100, null);
          insDev.run(
            "dev_disjoint_bearer",
            "Disjoint Scopes",
            `bearer-sha256:${disjointBearerHash}`,
            1000,
            1100,
            null,
          );
          insDev.run(
            "dev_nometa_bearer",
            "NoMeta Bearer",
            `bearer-sha256:${nometaBearerHash}`,
            1000,
            1100,
            null,
          );
          insDev.run("dev_empty_pubkey", "Empty Pubkey", "", 1000, 1100, null);
          ydb
            .prepare(
              `INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)`,
            )
            .run(
              "paired_device.meta.dev_disjoint_bearer",
              JSON.stringify({
                scopes: ["a", "b"],
                transport: "bearer",
                tokenHash: disjointBearerHash,
                expiresAt: null,
                inviteId: null,
              }),
              1000,
            );
        } finally {
          ydb.close();
        }
      }

      // Seed DB 2: legacy `relay-devices.sqlite` (unrevoked copy of `dev_revoked_in_yuki` with
      // newer `last_seen_at`, revoked `dev_revoked_in_relay`, active `dev_dual_active`, `dev_conflict` keyA).
      const relayLegacyPath = `${dataDir}/relay-devices.sqlite`;
      {
        const rdb = new DatabaseSync(relayLegacyPath);
        try {
          rdb.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE paired_device (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              pub_key TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              last_seen_at INTEGER,
              revoked_at INTEGER
            );
          `);
          const ins = rdb.prepare(
            "INSERT INTO paired_device VALUES (?, ?, ?, ?, ?, ?)",
          );
          ins.run(
            "dev_revoked_in_yuki",
            "Revoked In Yuki",
            revokedInYukiSer.publicKeyB64,
            1000,
            nowMs + 5000,
            null,
          );
          ins.run(
            "dev_revoked_in_relay",
            "Revoked In Relay",
            revokedInRelaySer.publicKeyB64,
            1100,
            1300,
            2500,
          );
          ins.run(
            "dev_dual_active",
            "Dual Active",
            dualActiveSer.publicKeyB64,
            1500,
            3000,
            null,
          );
          ins.run(
            "dev_conflict",
            "Conflict Device",
            conflictKeyASer.publicKeyB64,
            1600,
            2000,
            null,
          );
        } finally {
          rdb.close();
        }
      }

      // Seed DB 3: legacy `devbox-devices.sqlite` (unrevoked copy of `dev_revoked_in_relay` with
      // newer `last_seen_at`, matching `dev_dual_active`, conflicting `dev_conflict` keyB).
      const devboxLegacyPath = `${dataDir}/devbox-devices.sqlite`;
      {
        const ddb = new DatabaseSync(devboxLegacyPath);
        try {
          ddb.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE paired_device (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              pub_key TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              last_seen_at INTEGER,
              revoked_at INTEGER
            );
          `);
          const ins = ddb.prepare(
            "INSERT INTO paired_device VALUES (?, ?, ?, ?, ?, ?)",
          );
          ins.run(
            "dev_revoked_in_relay",
            "Revoked In Relay",
            revokedInRelaySer.publicKeyB64,
            1200,
            nowMs + 9000,
            null,
          );
          ins.run(
            "dev_dual_active",
            "Dual Active",
            dualActiveSer.publicKeyB64,
            1200,
            4000,
            null,
          );
          ins.run(
            "dev_conflict",
            "Conflict Device",
            conflictKeyBSer.publicKeyB64,
            1650,
            2100,
            null,
          );
        } finally {
          ddb.close();
        }
      }

      // Seed DB 4: legacy `pairing.sqlite` (scoped bearer token + 1 active & 1 expired invite).
      const pairingLegacyPath = `${dataDir}/pairing.sqlite`;
      {
        const pdb = new DatabaseSync(pairingLegacyPath);
        try {
          pdb.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE pairing_invites (
              invite_id TEXT PRIMARY KEY,
              invite_hash TEXT NOT NULL UNIQUE,
              label TEXT NOT NULL,
              scopes TEXT NOT NULL,
              max_uses INTEGER NOT NULL DEFAULT 1,
              uses_left INTEGER NOT NULL DEFAULT 1,
              expires_at INTEGER NOT NULL,
              revoked_at INTEGER,
              redeemed_at INTEGER,
              redeemed_device_id TEXT,
              created_at INTEGER NOT NULL
            );
            CREATE TABLE pairing_device_tokens (
              device_id TEXT PRIMARY KEY,
              token_hash TEXT NOT NULL UNIQUE,
              scopes TEXT NOT NULL,
              invite_id TEXT,
              expires_at INTEGER,
              revoked_at INTEGER,
              last_used_at INTEGER,
              created_at INTEGER NOT NULL
            );
          `);
          const insTok = pdb.prepare(
            "INSERT INTO pairing_device_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          );
          insTok.run(
            "dev_scoped_bearer",
            bearerTokenHash,
            JSON.stringify(["projects.list", "auth.status"]),
            "inv_legacy_1",
            nowMs + 3_600_000,
            null,
            5000,
            950,
          );
          insTok.run(
            "dev_disjoint_bearer",
            disjointBearerHash,
            JSON.stringify(["c", "d"]),
            null,
            null,
            null,
            5000,
            950,
          );
          pdb
            .prepare(
              "INSERT INTO pairing_invites VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
            )
            .run(
              "inv_legacy_active",
              await sha256Hex("active-inv-secret"),
              "Active Legacy",
              JSON.stringify(["read"]),
              1,
              1,
              nowMs + 600_000,
              1000,
            );
          pdb
            .prepare(
              "INSERT INTO pairing_invites VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
            )
            .run(
              "inv_legacy_expired",
              await sha256Hex("expired-inv-secret"),
              "Expired Legacy",
              JSON.stringify(["read"]),
              1,
              1,
              nowMs - 10_000,
              1000,
            );
        } finally {
          pdb.close();
        }
      }

      // 6c. Also verify fail-closed on a corrupt legacy DB AND a symlink legacy DB in separate temp dirs.
      const corruptDir = makeTempDir("yuki-w11a-f5-corrupt-");
      writeFileSync(
        `${corruptDir}/pairing.sqlite`,
        "CORRUPTED NON-SQLITE BYTES",
      );
      const corruptProc = spawnServer([
        "devbox-serve",
        "--data-dir",
        corruptDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
      ]);
      const corruptExit = await corruptProc.exited;
      expect(corruptExit.code).toBe(1);
      expect(corruptProc.output()).toContain("failed integrity check");
      expect(existsSync(`${corruptDir}/pairing.sqlite`)).toBe(true);
      expect(existsSync(`${corruptDir}/pairing.sqlite.migrated-v1.bak`)).toBe(
        false,
      );

      // Symlink legacy DB MUST fail closed without importing external rows or unlinking symlink.
      const symlinkDir = makeTempDir("yuki-w11a-f5-symlink-");
      const extDbPath = `${corruptDir}/external-injected.sqlite`;
      {
        const edb = new DatabaseSync(extDbPath);
        try {
          edb.exec(`
            CREATE TABLE paired_device (
              id TEXT PRIMARY KEY, name TEXT NOT NULL, pub_key TEXT NOT NULL,
              created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER
            );
            INSERT INTO paired_device VALUES ('injected_via_symlink', 'Evil', 'EdKeyInjected', 1000, 2000, NULL);
          `);
        } finally {
          edb.close();
        }
      }
      symlinkSync(extDbPath, `${symlinkDir}/relay-devices.sqlite`);
      const symProc = spawnServer([
        "devbox-serve",
        "--data-dir",
        symlinkDir,
        "--host-ws",
        "ws://127.0.0.1:9999/ws",
      ]);
      const symExit = await symProc.exited;
      expect(symExit.code).toBe(1);
      expect(symProc.output()).toContain("refusing symlink");
      expect(
        lstatSync(`${symlinkDir}/relay-devices.sqlite`).isSymbolicLink(),
      ).toBe(true);
      expect(
        existsSync(`${symlinkDir}/relay-devices.sqlite.migrated-v1.bak`),
      ).toBe(false);

      // 6d. Boot Blood Host + Devbox + Relay Bridge ALL sharing the SAME `dataDir` (`yuki.sqlite`)!
      const host = await bootBloodHost({ dataDir, authToken: hostAuthToken });
      const pairingStatusRes = await fetch(
        `http://127.0.0.1:${String(host.port)}/api/v1/pairing/status`,
        { headers: { authorization: `Bearer ${hostAuthToken}` } },
      );
      expect(pairingStatusRes.status).toBe(200);
      expect(parseJsonRecord(await pairingStatusRes.text())).toMatchObject({
        activeInviteCount: 1,
        invites: [{ inviteId: "inv_legacy_active", scopes: ["read"] }],
      });
      const relay = await startRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: `${relayDir}/relay.sqlite`,
        joinSecret,
      });
      relays.push(relay);

      const socketPath = `${dataDir}/host.sock`;
      const devboxReadyFile = `${dataDir}/devbox-ready.json`;
      const devbox = spawnServer([
        "devbox-serve",
        "--data-dir",
        dataDir,
        "--socket-path",
        socketPath,
        "--host-ws",
        `ws://127.0.0.1:${String(host.port)}/ws`,
        "--host-auth-token",
        hostAuthToken,
        "--auth-token",
        devboxAuthToken,
        "--host-name",
        "w11a-unified",
        "--ready-file",
        devboxReadyFile,
      ]);

      await vi.waitFor(
        () => {
          if (devbox.child.exitCode !== null) {
            throw new Error(
              `devbox-serve exited early (${String(devbox.child.exitCode)}): ${devbox.output()}`,
            );
          }
          expect(existsSync(devboxReadyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      // Verify all 3 legacy DB files were consolidated & archived to 0600 `.migrated-v1.bak`!
      for (const legacyPath of [
        pairingLegacyPath,
        relayLegacyPath,
        devboxLegacyPath,
      ]) {
        expect(existsSync(legacyPath)).toBe(false);
        expect(existsSync(`${legacyPath}-wal`)).toBe(false);
        expect(existsSync(`${legacyPath}-shm`)).toBe(false);
        const bak = `${legacyPath}.migrated-v1.bak`;
        expect(existsSync(bak)).toBe(true);
        expect(statSync(bak).mode & 0o777).toBe(0o600);
      }

      // Loud pubkey conflict quarantine warning must have been emitted by the consolidating boot!
      expect(`${host.proc.output()}\n${devbox.output()}`).toContain(
        "device_pubkey_conflict_quarantined",
      );

      // Also start `relay-bridge` sharing the exact same `dataDir` (idempotent rerun).
      const relayReadyFile = `${dataDir}/relay-ready.json`;
      const relayOfferFile = `${dataDir}/relay-offer.json`;
      const bridge = spawnServer([
        "relay-bridge",
        "--relay",
        relay.wsUrl,
        "--relay-join-secret",
        joinSecret,
        "--data-dir",
        dataDir,
        "--host-ws",
        `ws://127.0.0.1:${String(host.port)}/ws`,
        "--host-auth-token",
        hostAuthToken,
        "--ready-file",
        relayReadyFile,
        "--pair-offer-file",
        relayOfferFile,
        "--reconnect-base-ms",
        "50",
      ]);

      await vi.waitFor(
        () => {
          if (bridge.child.exitCode !== null) {
            throw new Error(
              `relay-bridge exited early (${String(bridge.child.exitCode)}): ${bridge.output()}`,
            );
          }
          expect(relay.hosts()).toBe(1);
          expect(existsSync(relayReadyFile)).toBe(true);
          expect(existsSync(relayOfferFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      const devboxReady = parseJsonRecord(
        readFileSync(devboxReadyFile, "utf8"),
      );
      const relayHostId = stringField(devboxReady, "relayHostId");
      const hostX25519PubB64 = stringField(devboxReady, "hostX25519PubB64");
      const hostEd25519PubB64 = stringField(devboxReady, "hostEd25519PubB64");

      // 6e. Live E2EE verification against unified `yuki.sqlite`:
      // - Node-paired active device (no meta row) works!
      const cNode = await dialE2eeClient({
        wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
        direct: true,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId: "dev_node_active",
        deviceKeyPair: nodeActiveKey,
        mode: "device",
      });
      await cNode.sendWire({ op: "hello", protocolVersion: PROTOCOL_VERSION });
      expect(await cNode.recvWire()).toMatchObject({ type: "hello" });
      await cNode.close();

      // - Merged `relay+devbox` active device works!
      const cDual = await dialE2eeClient({
        wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
        direct: true,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId: "dev_dual_active",
        deviceKeyPair: dualActiveKey,
        mode: "device",
      });
      await cDual.sendWire({ op: "hello", protocolVersion: PROTOCOL_VERSION });
      expect(await cDual.recvWire()).toMatchObject({ type: "hello" });
      await cDual.close();

      // - Revocation strictly wins: BOTH `dev_revoked_in_yuki` and `dev_revoked_in_relay` REJECTED!
      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
          direct: true,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: "dev_revoked_in_yuki",
          deviceKeyPair: revokedInYukiKey,
          mode: "device",
        }),
      ).rejects.toThrow(/4401.*device_revoked/u);

      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
          direct: true,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: "dev_revoked_in_relay",
          deviceKeyPair: revokedInRelayKey,
          mode: "device",
        }),
      ).rejects.toThrow(/4401.*device_revoked/u);

      // - Conflicting Ed25519 pubkey across relay & devbox -> quarantined & REJECTED!
      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
          direct: true,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: "dev_conflict",
          deviceKeyPair: conflictKeyA,
          mode: "device",
        }),
      ).rejects.toThrow(/4401.*device_revoked/u);

      // - Migrated scoped bearer token authenticates on `/ws`!
      const bearerWs = await PlainWireWsClient.connect(
        `ws+unix://${socketPath}:/ws`,
        bearerTokenPlain,
      );
      expect(await bearerWs.hello()).toMatchObject({ type: "hello" });
      await bearerWs.close();

      // - Disjoint-scope bearer (`scopes: []`) and missing-meta synthetic bearer MUST fail closed (401)!
      await expect(
        PlainWireWsClient.connect(
          `ws+unix://${socketPath}:/ws`,
          disjointBearerPlain,
        ),
      ).rejects.toThrow(/401/u);
      await expect(
        PlainWireWsClient.connect(
          `ws+unix://${socketPath}:/ws`,
          nometaBearerPlain,
        ),
      ).rejects.toThrow(/401/u);

      // - Empty-pubkey placeholder device MUST be rejected immediately on E2EE `/connect` (`4401 device_revoked`)!
      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
          direct: true,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: "dev_empty_pubkey",
          deviceKeyPair: nodeActiveKey,
          mode: "device",
        }),
      ).rejects.toThrow(/4401.*device_revoked/u);

      // - Pair a brand-new device via `relay-bridge`, then verify it immediately works on
      //   `devbox-serve` (single DB!), then revoke it via devbox `POST /devices/revoke` and
      //   verify BOTH `devbox-serve` AND `relay-bridge` reject it (`4401 device_revoked`)!
      const relayOffer = parseJsonRecord(readFileSync(relayOfferFile, "utf8"));
      const freshDevId = "dev_w11a_unified_pair";
      const freshDevKey = await generateEd25519KeyPair();
      const freshResume = randomTokenB64Url(32);

      const cFreshRelay = await dialE2eeClient({
        wsUrl: `${relay.wsUrl}/v1/connect/${relayHostId}`,
        direct: false,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId: freshDevId,
        deviceKeyPair: freshDevKey,
        mode: "pair",
        credential: stringField(relayOffer, "inviteToken"),
        pairNonce: stringField(relayOffer, "pairNonce"),
        resumeToken: freshResume,
      });
      await cFreshRelay.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await cFreshRelay.recvWire()).toMatchObject({ type: "hello" });
      await cFreshRelay.close();

      // Same device paired on relay-bridge is immediately recognized by devbox-serve (zero split-brain)!
      const cFreshDevbox = await dialE2eeClient({
        wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
        direct: true,
        relayHostId,
        hostX25519PubB64,
        hostEd25519PubB64,
        deviceId: freshDevId,
        deviceKeyPair: freshDevKey,
        mode: "device",
      });
      await cFreshDevbox.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await cFreshDevbox.recvWire()).toMatchObject({ type: "hello" });
      await cFreshDevbox.close();

      // Revoke via devbox-serve -> BOTH devbox-serve AND relay-bridge reject immediately!
      const revokeRes = await unixHttpPost(socketPath, "/devices/revoke", {
        authorization: `Bearer ${devboxAuthToken}`,
        "x-yuki-device-id": freshDevId,
      });
      expect(revokeRes.status).toBe(200);
      expect(parseJsonRecord(revokeRes.body).revoked).toBe(true);

      await expect(
        dialE2eeClient({
          wsUrl: `ws+unix://${socketPath}:/connect/${relayHostId}`,
          direct: true,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: freshDevId,
          deviceKeyPair: freshDevKey,
          mode: "device",
        }),
      ).rejects.toThrow(/4401.*device_revoked/u);

      await expect(
        dialE2eeClient({
          wsUrl: `${relay.wsUrl}/v1/connect/${relayHostId}`,
          direct: false,
          relayHostId,
          hostX25519PubB64,
          hostEd25519PubB64,
          deviceId: freshDevId,
          deviceKeyPair: freshDevKey,
          mode: "device",
          credential: freshResume,
        }),
      ).rejects.toThrow(/4401/u);

      // 6f. Clean SIGTERM shutdown of all 3 processes.
      bridge.child.kill("SIGTERM");
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
      devbox.child.kill("SIGTERM");
      expect(await devbox.exited).toEqual({ code: 0, signal: null });
      host.proc.child.kill("SIGTERM");
      expect(await host.proc.exited).toEqual({ code: 0, signal: null });

      // 6g. Verify `yuki.sqlite` preserved least-privilege scopes & ZERO 0084 schema drift!
      {
        const ydb = new DatabaseSync(yukiDbPath, { readOnly: true });
        try {
          const metaRow = ydb
            .prepare("SELECT value FROM setting WHERE key = ?")
            .get("paired_device.meta.dev_scoped_bearer");
          expect(isRecord(metaRow)).toBe(true);
          if (isRecord(metaRow)) {
            const meta = parseJsonRecord(stringField(metaRow, "value"));
            expect(meta.scopes).toEqual(["projects.list", "auth.status"]);
            expect(meta.transport).toBe("bearer");
          }
          const dualMetaRow = ydb
            .prepare("SELECT value FROM setting WHERE key = ?")
            .get("paired_device.meta.dev_dual_active");
          expect(isRecord(dualMetaRow)).toBe(true);
          if (isRecord(dualMetaRow)) {
            const meta = parseJsonRecord(stringField(dualMetaRow, "value"));
            expect(meta.transport).toBe("relay+devbox");
          }
        } finally {
          ydb.close();
        }
      }

      const finalCheckProc = spawnServer([
        "db-check",
        "--db",
        yukiDbPath,
        "--migrations-dir",
        migrationsDir,
        "--snapshot",
        snapPath,
      ]);
      expect(await finalCheckProc.exited).toEqual({ code: 0, signal: null });
      const finalCheck = parseJsonRecord(finalCheckProc.output().trim());
      expect(finalCheck.ok).toBe(true);
      expect(finalCheck.downgradeSafe).toBe(true);
      expect(finalCheck.snapshotMatched).toBe(true);
    });

    test("7. Wave 11B in-process `yuki-server host --relay --relay-join-secret --devbox` single-binary E2E", async () => {
      const relayDir = makeTempDir("yuki-w11b-inproc-relay-");
      const dataDir = makeTempDir("yuki-w11b-inproc-host-");
      chmodSync(dataDir, 0o700);
      const authToken = "wave11b-inproc-master-token";
      const joinSecret = "wave11b-inproc-join-secret";

      const relay = await startRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: `${relayDir}/relay.sqlite`,
        joinSecret,
      });
      relays.push(relay);

      const readyFile = `${dataDir}/host-ready.json`;
      const hostProc = spawnServer([
        "host",
        "--data-dir",
        dataDir,
        "--port",
        "0",
        "--ready-file",
        readyFile,
        "--auth-token",
        authToken,
        "--relay",
        relay.wsUrl,
        "--relay-join-secret",
        joinSecret,
        "--devbox",
      ]);

      await vi.waitFor(
        () => {
          expect(existsSync(readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );
      const ready = parseJsonRecord(readFileSync(readyFile, "utf8"));
      const hostPort = numberField(ready, "port");

      // 7a. In-process `--devbox` bound private 0600 `host.sock` in the same process!
      const socketPath = `${dataDir}/host.sock`;
      expect(existsSync(socketPath)).toBe(true);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);

      // 7b. In-process `--relay` connects live and updates `relay.status` via Shared<Mutex<RelayLiveSnapshot>>!
      const wsClient = await PlainWireWsClient.connect(
        `ws://127.0.0.1:${String(hostPort)}/ws`,
        authToken,
      );
      sockets.push(wsClient.ws);
      await wsClient.hello();
      await vi.waitFor(
        async () => {
          const st = await wsClient.call("relay", "status");
          expect(st).toMatchObject({
            ok: true,
            result: {
              configured: true,
              status: "connected",
              url: relay.wsUrl,
            },
          });
        },
        { timeout: 10_000, interval: 50 },
      );
      await wsClient.close();

      // 7c. Devbox Unix socket serves authenticated Wire hello + RPC from the same process!
      const unixClient = await PlainWireWsClient.connect(
        `ws+unix://${socketPath}:/ws`,
        authToken,
      );
      sockets.push(unixClient.ws);
      const uHello = await unixClient.hello();
      expect(uHello).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await unixClient.call("relay", "status")).toMatchObject({
        ok: true,
        result: { status: "connected" },
      });
      await unixClient.close();

      // 7d. Clean SIGTERM shuts down main loop + in-process relay & devbox workers with exit 0 & unlinked host.sock!
      hostProc.child.kill("SIGTERM");
      expect(await hostProc.exited).toEqual({ code: 0, signal: null });
      expect(existsSync(socketPath)).toBe(false);
    });
  },
);
