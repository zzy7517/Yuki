/*
 * Wave 13-08: Devbox Auto-Setup & Phone-via-Relay Offline-Mac Live Task Execution E2E Suite.
 *
 * Verifies real OS processes with ZERO Node Host and ZERO `~/.yuki` access:
 * 1. Devbox launch plan and settings-page pairing via a local SSH stand-in and real Host socket.
 * 2. Live pairing offers (`yuki://pair?v=2&code=...`) via both `relay.createPairingCode` and
 *    Devbox Unix socket `POST /phone`, TTL expiry refusal, immediate live-connection eviction &
 *    resume-credential invalidation on `relay.revokeDevice`, and clean re-pairing.
 * 3. Offline-Mac live task execution over real `yuki-server relay` + real standalone persistent Devbox
 *    `yuki-server host --relay --devbox` + `mock-acp-agent.mjs` + real `@yuki/relay-contract` E2EE:
 *    Mac Host is completely stopped (`SIGTERM` + PID dead), phone creates & runs a brand-new task
 *    over E2EE Relay, ACP creates & modifies a workspace file on Devbox, phone receives real-time
 *    streaming output events (`chat:turn_started`, `chat:delta`, `chat:turn_ended`) AND reads back
 *    the latest workspace file via `taskWorkspace.file`. Also enforces `read` & `client` scope limits.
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
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeHello,
  type E2eeReady,
} from "@yuki/relay-contract";
import {
  startBloodRelayServer,
  type BloodRelayServer,
} from "@yuki/relay-contract/blood-server";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  spawnBloodProcess,
  type ChildProcess,
  type SpawnedProc,
} from "./blood-relay-process-helpers";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const tempBaseDir = process.env.TMPDIR ?? "/tmp";
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const mockAcpAgentPath = `${repoRoot}/apps/host/test/fixtures/mock-acp-agent.mjs`;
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

function arrayField(obj: Record<string, unknown>, key: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`expected array field '${key}', got ${typeof v}`);
  }
  return v;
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

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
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

class LocalWireClient {
  readonly ws: WebSocket;
  readonly #frames: Record<string, unknown>[] = [];
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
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

  static async connect(url: string, token: string): Promise<LocalWireClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
      });
      ws.once("open", () => {
        resolve(new LocalWireClient(ws));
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
        reject(new Error("timed out waiting for local Wire frame"));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(): Promise<Record<string, unknown>> {
    this.ws.send(
      JSON.stringify({ op: "hello", protocolVersion: PROTOCOL_VERSION }),
    );
    return this.waitForFrame((f) => f.type === "hello");
  }

  async call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = `local-${String(this.#nextReq++)}`;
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
    await new Promise<void>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once("close", () => {
        resolve();
      });
    });
  }
}

interface E2eePhoneClient {
  readonly ws: WebSocket;
  readonly auth: Record<string, unknown>;
  readonly wireFrames: Record<string, unknown>[];
  readonly closed: Promise<{ code: number; reason: string }>;
  sendWire(frame: Record<string, unknown>): Promise<void>;
  waitForWire(
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

describe.skipIf(process.platform === "win32")(
  "Wave 13-08: Devbox Auto-Setup & Phone-via-Relay Offline-Mac Live Task Execution E2E",
  () => {
    const dirs: string[] = [];
    const children: ChildProcess[] = [];
    const relays: BloodRelayServer[] = [];
    const sockets: WebSocket[] = [];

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
      sshDir?: string,
    ): SpawnedProc {
      const proc = spawnBloodProcess(bloodServerBin, args, repoRoot, {
        ...bloodEnv(),
        ...(sshDir !== undefined
          ? { PATH: `${sshDir}:${process.env.PATH ?? ""}` }
          : {}),
      });
      children.push(proc.child);
      return proc;
    }

    async function bootBloodHost(opts: {
      dataDir: string;
      authToken: string;
      relayUrl?: string;
      relayJoinSecret?: string;
      devbox?: boolean;
      sshDir?: string;
      acpCmd?: string;
      acpArgs?: readonly string[];
    }): Promise<{ proc: SpawnedProc; port: number }> {
      const readyFile = `${opts.dataDir}/host-ready.json`;
      const args: string[] = [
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
      ];
      if (opts.relayUrl !== undefined) {
        args.push("--relay", opts.relayUrl);
      }
      if (opts.relayJoinSecret !== undefined) {
        args.push("--relay-join-secret", opts.relayJoinSecret);
      }
      if (opts.devbox === true) {
        args.push("--devbox");
      }
      if (opts.acpCmd !== undefined) {
        args.push("--acp-cmd", opts.acpCmd);
      }
      if (opts.acpArgs !== undefined) {
        for (const a of opts.acpArgs) {
          args.push("--acp-arg", a);
        }
      }
      const proc = spawnServer(args, opts.sshDir);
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

    async function dialPhoneViaRelay(opts: {
      relayWsUrl: string;
      relayHostId: string;
      hostX25519PubB64: string;
      hostEd25519PubB64: string;
      deviceId: string;
      deviceName: string;
      deviceKeyPair: Awaited<ReturnType<typeof generateEd25519KeyPair>>;
      mode: "pair" | "device";
      credential: string;
      pairNonce?: string;
      resumeToken?: string;
    }): Promise<E2eePhoneClient> {
      const clientEph = await generateX25519KeyPair();
      const clientEphSer = await exportKeyPair(clientEph);
      const e2eeHello: E2eeHello = {
        v: E2EE_VERSION,
        clientEphemeralPubB64: clientEphSer.publicKeyB64,
        clientNonceB64: randomTokenB64Url(32),
      };

      const ws = new WebSocket(
        `${opts.relayWsUrl}/v1/connect/${opts.relayHostId}`,
      );
      sockets.push(ws);

      const incoming: Buffer[] = [];
      let rawWaiter: ((buf: Buffer) => void) | undefined = undefined;
      let closedInfo: { code: number; reason: string } | undefined = undefined;
      let resolveClosed:
        | ((info: { code: number; reason: string }) => void)
        | undefined = undefined;
      const closed = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          resolveClosed = resolve;
        },
      );

      const wireFrames: Record<string, unknown>[] = [];
      const wireWaiters: {
        pred: (f: Record<string, unknown>) => boolean;
        resolve: (f: Record<string, unknown>) => void;
      }[] = [];
      let activeCipher: E2eeSession | undefined = undefined;
      let wirePumpActive = false;
      const pendingCiphertext: Buffer[] = [];
      let drainingCiphertext = false;

      const pushWireFrame = (frame: Record<string, unknown>): void => {
        wireFrames.push(frame);
        for (let i = wireWaiters.length - 1; i >= 0; i--) {
          const w = wireWaiters[i];
          if (w !== undefined && w.pred(frame)) {
            wireWaiters.splice(i, 1);
            w.resolve(frame);
          }
        }
      };

      const drainCiphertext = async (): Promise<void> => {
        const cipherNow = activeCipher;
        if (drainingCiphertext || cipherNow === undefined) {
          return;
        }
        drainingCiphertext = true;
        try {
          while (pendingCiphertext.length > 0) {
            const nextBuf = pendingCiphertext.shift();
            if (nextBuf === undefined) {
              continue;
            }
            const dec = await cipherNow.decrypt(nextBuf);
            if (dec.payloadType === E2eePayloadType.WireText) {
              pushWireFrame(parseJsonRecord(cipherNow.decodeText(dec)));
            }
          }
        } catch {
          // Connection closing or invalid frame handled by close listener.
        } finally {
          drainingCiphertext = false;
        }
      };

      const enqueueDecrypt = (buf: Buffer): void => {
        pendingCiphertext.push(buf);
        void drainCiphertext();
      };

      ws.on("message", (raw) => {
        const buf = rawDataToBuffer(raw);
        if (wirePumpActive && activeCipher !== undefined) {
          enqueueDecrypt(buf);
          return;
        }
        if (rawWaiter !== undefined) {
          const resolve = rawWaiter;
          rawWaiter = undefined;
          resolve(buf);
        } else {
          incoming.push(buf);
        }
      });

      ws.on("close", (code, reason) => {
        closedInfo = { code, reason: reason.toString("utf8") };
        resolveClosed?.(closedInfo);
      });

      const nextRawFrame = async (timeoutMs = 8000): Promise<Buffer> => {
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
            rawWaiter = undefined;
            ws.off("close", onClose);
            reject(new Error("timed out waiting for E2EE relay frame"));
          }, timeoutMs);
          const onClose = (code: number, reason: Buffer): void => {
            clearTimeout(timer);
            rawWaiter = undefined;
            reject(
              new Error(`closed ${String(code)}: ${reason.toString("utf8")}`),
            );
          };
          rawWaiter = (buf) => {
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

      ws.send(
        JSON.stringify({
          type: "relay-auth",
          v: RELAY_PROTOCOL_VERSION,
          credential: opts.credential,
          deviceId: opts.deviceId,
          e2eeHello,
        }),
      );

      const relayHelloRaw = await nextRawFrame();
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
      activeCipher = cipher;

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
            deviceName: opts.deviceName,
            devicePubKeyB64: devSer.publicKeyB64,
            signatureB64: sig,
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
          signatureB64: sig,
        };
      };
      const authMsg = await buildAuth();

      const sealedAuth = await cipher.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify(authMsg),
      );
      ws.send(sealedAuth, { binary: true });

      const authReplyEnc = await nextRawFrame();
      const authReplyDec = await cipher.decrypt(authReplyEnc);
      expect(authReplyDec.payloadType).toBe(E2eePayloadType.AuthJson);
      const authReply = parseJsonRecord(cipher.decodeText(authReplyDec));
      expect(authReply.type).toBe("e2ee-authenticated");
      expect(authReply.deviceId).toBe(opts.deviceId);

      const hostPubKey = await importEd25519PublicKey(opts.hostEd25519PubB64);
      const hostProofOk = await verifyEd25519(
        hostPubKey,
        stringField(authReply, "hostSignatureB64"),
        `yuki-host-auth-v1\n${cipher.transcriptHashB64}\n${opts.deviceId}`,
      );
      expect(hostProofOk).toBe(true);

      // Flush any raw frames already buffered right after authentication into Wire frame queue.
      wirePumpActive = true;
      while (incoming.length > 0) {
        const buf = incoming.shift();
        if (buf !== undefined) {
          enqueueDecrypt(buf);
        }
      }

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

      const waitForWire = async (
        pred: (f: Record<string, unknown>) => boolean,
        timeoutMs = 10_000,
      ): Promise<Record<string, unknown>> => {
        for (const f of wireFrames) {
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
            const idx = wireWaiters.indexOf(waiter);
            if (idx !== -1) {
              wireWaiters.splice(idx, 1);
            }
            const tail = wireFrames.slice(-4);
            const tailJson = JSON.stringify(tail);
            reject(
              new Error(
                `timed out waiting for E2EE Wire frame (received ${String(wireFrames.length)} frames: ${tailJson})`,
              ),
            );
          }, timeoutMs);
          wireWaiters.push(waiter);
        });
      };

      return {
        ws,
        auth: authReply,
        wireFrames,
        closed,
        sendWire,
        waitForWire,
        async call(target, action, args) {
          const requestId = `phone-req-${String(reqCounter++)}`;
          await sendWire({
            op: "call",
            target,
            action,
            ...(args === undefined ? {} : { args }),
            requestId,
          });
          return waitForWire(
            (f) => f.type === "reply" && f.requestId === requestId,
          );
        },
        async close() {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, "done");
          }
          await closed;
        },
      };
    }

    const skipBlood = !requireBloodBin && !existsSync(bloodServerBin);
    const test = it.skipIf(skipBlood);

    it.skipIf(skipBlood || process.platform !== "linux")(
      "a cold host starts a working local relay and immediately pairs a phone",
      async () => {
        const dataDir = makeTempDir("yuki-cold-relay-");
        // Give LAN discovery a deterministic address even on loopback-only CI.
        writeFileSync(
          `${dataDir}/ip`,
          "#!/bin/sh\necho '2: eth0 inet 192.168.1.42/24'\n",
          { mode: 0o700 },
        );
        const authToken = "cold-relay-test";
        const host = await bootBloodHost({
          dataDir,
          authToken,
          sshDir: dataDir,
        });
        const admin = await LocalWireClient.connect(
          `ws://127.0.0.1:${String(host.port)}/ws`,
          authToken,
        );
        sockets.push(admin.ws);
        await admin.hello();
        const disabled = {
          result: { configured: false, status: "disabled", url: null },
        };
        expect(await admin.call("relay", "status")).toMatchObject(disabled);
        const started = await admin.call("relay", "startLocal");
        expect(started).toMatchObject({
          ok: true,
          result: { status: "connected", managedLocal: true },
        });
        const url = stringField(recordField(started, "result"), "url");
        const pairing = await admin.call("relay", "createPairingCode", {
          mode: "relay-only",
        });
        expect(pairing.ok).toBe(true);
        const offer = parsePairingOffer(
          stringField(recordField(pairing, "result"), "uri"),
        );
        if (offer === undefined) {
          throw new Error("Expected a local pairing offer");
        }
        expect(offer.relay.url).toBe(url);
        const phone = await dialPhoneViaRelay({
          relayWsUrl: `ws://127.0.0.1:${new URL(url).port}`,
          relayHostId: offer.relayHostId,
          hostX25519PubB64: offer.hostX25519PubB64,
          hostEd25519PubB64: offer.hostEd25519PubB64,
          deviceId: "dev_cold_phone",
          deviceName: "Cold start phone",
          deviceKeyPair: await generateEd25519KeyPair(),
          mode: "pair",
          credential: offer.relay.inviteToken,
          pairNonce: offer.pairNonce,
          resumeToken: randomTokenB64Url(32),
        });
        expect(phone.auth.resumeCommitted).toBe(true);
        await phone.close();
        await admin.call("relay", "configure", { url: null });
        await vi.waitFor(async () => {
          expect(await admin.call("relay", "status")).toMatchObject(disabled);
        });
      },
    );

    test("1. Settings-page pairing on Mac Host (preserving Mac SSH runs & isolated DB) + Devbox POST /phone, pairing TTL expiry, immediate revocation eviction & clean re-pairing", async () => {
      const relayDir = makeTempDir("yuki-w13-08-relay1-");
      const macDir = makeTempDir("yuki-w13-08-mac1-");
      const devboxDir = makeTempDir("yuki-w13-08-dbx1-");
      const joinSecret = "w13-08-join-secret-alpha";
      const macAuthToken = "w13-08-mac-token-alpha";
      const devboxAuthToken = "w13-08-devbox-token-alpha";

      const relay = await startBloodRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: `${relayDir}/relay.sqlite`,
        joinSecret,
        serverBin: bloodServerBin,
      });
      relays.push(relay);

      // Boot Mac Host and seed an online verified SSH Devbox + an active Mac-owned SSH task_run.
      // Execute the remote command locally, mapping the remote socket to this test's Devbox.
      const sshDir = makeTempDir("ssh-");
      writeFileSync(
        `${sshDir}/ssh`,
        `#!/bin/sh
for arg do cmd=$arg; done
case "$cmd" in
  *"yuki-devbox"*"offer"*)
    exec curl -q -fsS --max-time 4 --noproxy '*' --unix-socket '${devboxDir}/host.sock' -X POST http://localhost/pair
    ;;
  *"yuki-devbox"*"pair"*)
    exec curl -q -fsS --max-time 4 --noproxy '*' --unix-socket '${devboxDir}/host.sock' -X POST http://localhost/phone
    ;;
  *"/home/devbox-e2e/.yuki/devbox-hosts/sh-dbx-1/host.sock"*)
    cmd=$(printf '%s' "$cmd" | sed 's|/home/devbox-e2e/.yuki/devbox-hosts/sh-dbx-1|${devboxDir}|')
    exec sh -c "$cmd"
    ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      );
      const macHost = await bootBloodHost({
        dataDir: macDir,
        authToken: macAuthToken,
        sshDir,
      });
      {
        const mdb = new DatabaseSync(`${macDir}/yuki.sqlite`);
        try {
          mdb.exec(`
            INSERT INTO machine (id, kind, name, status, fingerprint, home, created_at)
            VALUES ('mach-dbx-1', 'ssh', 'devbox-1', 'online', 'SHA256:devbox-fp-1', '/home/devbox-e2e', 1000);
            INSERT INTO ssh_host (id, machine_id, label, host, port, source, created_at, updated_at, last_test_ok)
            VALUES ('sh-dbx-1', 'mach-dbx-1', 'Devbox 1', 'devbox-1.internal', 22, 'manual', 1000, 7777, 1);
            INSERT INTO ssh_connection (host_id, status, at) VALUES ('sh-dbx-1', 'connected', 7777);
            INSERT INTO task (id, title, description, status, machine_id, workspace_mode, created_at, updated_at)
            VALUES ('task-mac-ssh-1', 'Mac Owned SSH Task', 'keep alive', 'in_progress', 'mach-dbx-1', 'local', 1000, 1000);
            INSERT INTO task_run (id, task_id, status, machine_id, created_at)
            VALUES ('run-mac-ssh-keep', 'task-mac-ssh-1', 'running', 'mach-dbx-1', 1000);
          `);
        } finally {
          mdb.close();
        }
      }

      const macWs = await LocalWireClient.connect(
        `ws://127.0.0.1:${String(macHost.port)}/ws`,
        macAuthToken,
      );
      sockets.push(macWs.ws);
      await macWs.hello();

      // Enable remote access on Mac -> triggers first-time Devbox auto-setup without hijacking Mac runs!
      const cfgReply = await macWs.call("relay", "configure", {
        url: relay.wsUrl,
        joinSecret,
      });
      expect(cfgReply.ok).toBe(true);
      const macRelayHostId = stringField(
        recordField(cfgReply, "result"),
        "relayHostId",
      );

      // No Devbox yet. Mac must not invent pairing credentials.
      expect(
        await macWs.call("relay", "devboxPair", {
          hostId: "sh-dbx-1",
          updatedAt: 7777,
        }),
      ).toMatchObject({ ok: false });

      // Verify Mac-owned SSH run is untouched and auto-setup config points to isolated Devbox dir.
      {
        const mdb = new DatabaseSync(`${macDir}/yuki.sqlite`, {
          readOnly: true,
        });
        try {
          const runRow = mdb
            .prepare("SELECT status FROM task_run WHERE id = ?")
            .get("run-mac-ssh-keep");
          expect(runRow).toEqual({ status: "running" });
          const setupRow = mdb
            .prepare(
              "SELECT preserve_mac_ssh_runs, preserved_mac_run_ids_json, devbox_data_dir, launch_args_json FROM devbox_autosetup WHERE host_id = ?",
            )
            .get("sh-dbx-1");
          expect(isRecord(setupRow)).toBe(true);
          if (isRecord(setupRow)) {
            expect(setupRow.preserve_mac_ssh_runs).toBe(1);
            expect(
              JSON.parse(stringField(setupRow, "preserved_mac_run_ids_json")),
            ).toEqual(["run-mac-ssh-keep"]);
            const devboxDataDir = stringField(setupRow, "devbox_data_dir");
            expect(devboxDataDir).toBe(
              "/home/devbox-e2e/.yuki/devbox-hosts/sh-dbx-1",
            );
            expect(devboxDataDir.startsWith("~")).toBe(false);
            expect(devboxDataDir).not.toBe(macDir);
            expect(
              JSON.parse(stringField(setupRow, "launch_args_json")),
            ).toEqual(
              expect.arrayContaining([
                "host",
                "--relay",
                relay.wsUrl,
                "--devbox",
              ]),
            );
          }
        } finally {
          mdb.close();
        }
      }

      // Now boot real standalone persistent Devbox Host (`--relay --devbox`) in isolated `devboxDir`!
      const devboxHost = await bootBloodHost({
        dataDir: devboxDir,
        authToken: devboxAuthToken,
        relayUrl: relay.wsUrl,
        relayJoinSecret: joinSecret,
        devbox: true,
      });
      const devboxSock = `${devboxDir}/host.sock`;
      expect(existsSync(devboxSock)).toBe(true);
      expect(statSync(devboxSock).mode & 0o777).toBe(0o600);

      const dbxWs = await LocalWireClient.connect(
        `ws://127.0.0.1:${String(devboxHost.port)}/ws`,
        devboxAuthToken,
      );
      sockets.push(dbxWs.ws);
      await dbxWs.hello();

      await vi.waitFor(
        async () => {
          const st = await dbxWs.call("relay", "status");
          expect(st).toMatchObject({
            ok: true,
            result: { configured: true, status: "connected", url: relay.wsUrl },
          });
        },
        { timeout: 10_000, interval: 40 },
      );

      // Devbox Unix socket `POST /phone` returns a LIVE valid `yuki://pair?v=2&code=...` URI!
      const phoneHttpRes = await unixHttpPost(devboxSock, "/phone");
      expect(phoneHttpRes.status).toBe(200);
      const sockOffer = parsePairingOffer(phoneHttpRes.body.trim());
      expect(sockOffer).toBeDefined();
      expect(sockOffer?.relayHostId).not.toBe(macRelayHostId);
      expect(phoneHttpRes.body).not.toContain(joinSecret);

      // 2a. TTL Expiry: issue a 1s TTL pairing code via `relay.createPairingCode`, let it expire, verify 4401 refusal!
      const shortCodeReply = await dbxWs.call("relay", "createPairingCode", {
        mode: "relay-only",
        ttlMs: 1000,
      });
      expect(shortCodeReply.ok).toBe(true);
      const shortOffer = parsePairingOffer(
        stringField(recordField(shortCodeReply, "result"), "uri"),
      );
      if (shortOffer === undefined) {
        throw new Error("expected valid short-TTL PairingOfferV2");
      }
      // Wait for relay-bridge to sync invite-create AND for the 1s TTL to elapse.
      await sleepMs(1250);
      const expiredPhoneKey = await generateEd25519KeyPair();
      await expect(
        dialPhoneViaRelay({
          relayWsUrl: relay.wsUrl,
          relayHostId: shortOffer.relayHostId,
          hostX25519PubB64: shortOffer.hostX25519PubB64,
          hostEd25519PubB64: shortOffer.hostEd25519PubB64,
          deviceId: "dev_w13_expired_01",
          deviceName: "Expired Phone",
          deviceKeyPair: expiredPhoneKey,
          mode: "pair",
          credential: shortOffer.relay.inviteToken,
          pairNonce: shortOffer.pairNonce,
          resumeToken: randomTokenB64Url(32),
        }),
      ).rejects.toThrow(/4401/u);

      const devboxOfferReply = await macWs.call("relay", "devbox", {
        hostId: "sh-dbx-1",
        fallback: true,
      });
      expect(devboxOfferReply.ok).toBe(true);
      const offerObj = recordField(
        recordField(devboxOfferReply, "result"),
        "offer",
      );
      expect(stringField(offerObj, "relayHostId")).not.toBe(macRelayHostId);

      const devboxPairReply = await macWs.call("relay", "devboxPair", {
        hostId: "sh-dbx-1",
        updatedAt: 7777,
      });
      expect(devboxPairReply.ok).toBe(true);
      const macAutoPairUri = stringField(
        recordField(devboxPairReply, "result"),
        "uri",
      );
      const parsedAutoOffer = parsePairingOffer(macAutoPairUri);
      expect(parsedAutoOffer).toBeDefined();
      expect(parsedAutoOffer?.relayHostId).not.toBe(macRelayHostId);
      expect(macAutoPairUri).not.toContain(joinSecret);

      expect(parsedAutoOffer?.relayHostId).toBe(sockOffer?.relayHostId);
      expect(stringField(offerObj, "relayHostId")).toBe(sockOffer?.relayHostId);
      const offer1 = parsedAutoOffer;
      if (offer1 === undefined) {
        throw new Error("expected valid PairingOfferV2");
      }
      await sleepMs(80); // allow bridge 20ms poll tick to complete `invite-create` on yuki-server relay

      const phone1Id = "dev_w13_phone_01";
      const phone1Key = await generateEd25519KeyPair();
      const phone1Resume = randomTokenB64Url(32);
      const phone1 = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: offer1.relayHostId,
        hostX25519PubB64: offer1.hostX25519PubB64,
        hostEd25519PubB64: offer1.hostEd25519PubB64,
        deviceId: phone1Id,
        deviceName: "iPhone 16 Pro",
        deviceKeyPair: phone1Key,
        mode: "pair",
        credential: offer1.relay.inviteToken,
        pairNonce: offer1.pairNonce,
        resumeToken: phone1Resume,
      });
      expect(phone1.auth.resumeCommitted).toBe(true);
      await phone1.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await phone1.waitForWire((f) => f.type === "hello")).toMatchObject(
        { type: "hello" },
      );

      await vi.waitFor(
        async () => {
          const devsRes = await dbxWs.call("relay", "devices");
          expect(devsRes.ok).toBe(true);
          const devs = arrayField(recordField(devsRes, "result"), "devices");
          expect(devs).toContainEqual(
            expect.objectContaining({
              id: phone1Id,
              connected: true,
              revokedAt: null,
            }),
          );
        },
        { timeout: 5000, interval: 40 },
      );

      // Explicit revocation (`relay.revokeDevice`) MUST immediately evict the idle live E2EE connection!
      const revokeReply = await dbxWs.call("relay", "revokeDevice", {
        deviceId: phone1Id,
      });
      expect(revokeReply).toMatchObject({
        ok: true,
        result: { revoked: true },
      });

      const evictedClose = await phone1.closed;
      expect(evictedClose.code).toBe(4401);

      // Resume credential MUST be invalidated on BOTH Relay and Devbox Host!
      await expect(
        dialPhoneViaRelay({
          relayWsUrl: relay.wsUrl,
          relayHostId: offer1.relayHostId,
          hostX25519PubB64: offer1.hostX25519PubB64,
          hostEd25519PubB64: offer1.hostEd25519PubB64,
          deviceId: phone1Id,
          deviceName: "iPhone 16 Pro",
          deviceKeyPair: phone1Key,
          mode: "device",
          credential: phone1Resume,
        }),
      ).rejects.toThrow(/4401/u);

      // 2c. Clean re-pairing with a fresh pairing code & fresh device identity!
      const code2Reply = await dbxWs.call("relay", "createPairingCode", {
        mode: "relay-only",
      });
      expect(code2Reply.ok).toBe(true);
      const offer2 = parsePairingOffer(
        stringField(recordField(code2Reply, "result"), "uri"),
      );
      if (offer2 === undefined) {
        throw new Error("expected valid re-pair PairingOfferV2");
      }
      await sleepMs(80);

      const phone2Id = "dev_w13_phone_02";
      const phone2Key = await generateEd25519KeyPair();
      const phone2Resume = randomTokenB64Url(32);
      const phone2 = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: offer2.relayHostId,
        hostX25519PubB64: offer2.hostX25519PubB64,
        hostEd25519PubB64: offer2.hostEd25519PubB64,
        deviceId: phone2Id,
        deviceName: "iPhone Re-paired",
        deviceKeyPair: phone2Key,
        mode: "pair",
        credential: offer2.relay.inviteToken,
        pairNonce: offer2.pairNonce,
        resumeToken: phone2Resume,
      });
      await phone2.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await phone2.waitForWire((f) => f.type === "hello")).toMatchObject(
        { type: "hello" },
      );
      expect(await phone2.call("relay", "status")).toMatchObject({
        ok: true,
        result: { status: "connected" },
      });
      await phone2.close();

      await dbxWs.close();
      await macWs.close();
      devboxHost.proc.child.kill("SIGTERM");
      expect(await devboxHost.proc.exited).toEqual({ code: 0, signal: null });
      macHost.proc.child.kill("SIGTERM");
      expect(await macHost.proc.exited).toEqual({ code: 0, signal: null });
    }, 30_000);

    test("2. Offline-Mac E2EE Phone Live Task Execution on Standalone Devbox Host: creates & modifies workspace file via ACP, streams live output events, reads latest file, and enforces read/client scope limits", async () => {
      const relayDir = makeTempDir("yuki-w13-08-relay2-");
      const macDir = makeTempDir("yuki-w13-08-mac2-");
      const devboxDir = makeTempDir("yuki-w13-08-dbx2-");
      const workspaceDir = makeTempDir("yuki-w13-08-ws2-");
      const acpOutputFile = `${workspaceDir}/devbox-live-output.json`;
      const joinSecret = "w13-08-join-secret-live";
      const macAuthToken = "w13-08-mac-token-live";
      const devboxAuthToken = "w13-08-devbox-token-live";

      // 1. Start real `yuki-server relay`, Mac Host, and standalone persistent Devbox Host with mock ACP agent!
      const relay = await startBloodRelayServer({
        port: 0,
        hostname: "127.0.0.1",
        dbPath: `${relayDir}/relay.sqlite`,
        joinSecret,
        serverBin: bloodServerBin,
      });
      relays.push(relay);

      const macHost = await bootBloodHost({
        dataDir: macDir,
        authToken: macAuthToken,
      });
      const macPid = macHost.proc.child.pid ?? 0;
      expect(isPidAlive(macPid)).toBe(true);

      const devboxHost = await bootBloodHost({
        dataDir: devboxDir,
        authToken: devboxAuthToken,
        relayUrl: relay.wsUrl,
        relayJoinSecret: joinSecret,
        devbox: true,
        acpCmd: process.execPath,
        acpArgs: [mockAcpAgentPath, "--context-file", acpOutputFile],
      });

      const dbxAdmin = await LocalWireClient.connect(
        `ws://127.0.0.1:${String(devboxHost.port)}/ws`,
        devboxAuthToken,
      );
      sockets.push(dbxAdmin.ws);
      await dbxAdmin.hello();
      await vi.waitFor(
        async () => {
          const st = await dbxAdmin.call("relay", "status");
          expect(st).toMatchObject({
            ok: true,
            result: { configured: true, status: "connected" },
          });
        },
        { timeout: 10_000, interval: 40 },
      );

      // Pair Phone A (`client` scope) and Phone B (`read` scope) with Devbox Host over real E2EE Relay.
      const pairClientCode = await dbxAdmin.call("relay", "createPairingCode", {
        mode: "relay-only",
        scopes: ["client"],
      });
      expect(pairClientCode.ok).toBe(true);
      const clientOffer = parsePairingOffer(
        stringField(recordField(pairClientCode, "result"), "uri"),
      );
      const pairReadCode = await dbxAdmin.call("relay", "createPairingCode", {
        mode: "relay-only",
        scopes: ["read"],
      });
      expect(pairReadCode.ok).toBe(true);
      const readOffer = parsePairingOffer(
        stringField(recordField(pairReadCode, "result"), "uri"),
      );
      if (clientOffer === undefined || readOffer === undefined) {
        throw new Error("expected valid scoped PairingOfferV2");
      }
      await sleepMs(100);

      const phoneClientId = "dev_w13_client_phone";
      const phoneClientKey = await generateEd25519KeyPair();
      const phoneClientResume = randomTokenB64Url(32);
      const initialClient = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: clientOffer.relayHostId,
        hostX25519PubB64: clientOffer.hostX25519PubB64,
        hostEd25519PubB64: clientOffer.hostEd25519PubB64,
        deviceId: phoneClientId,
        deviceName: "Phone Client",
        deviceKeyPair: phoneClientKey,
        mode: "pair",
        credential: clientOffer.relay.inviteToken,
        pairNonce: clientOffer.pairNonce,
        resumeToken: phoneClientResume,
      });
      expect(initialClient.auth.resumeCommitted).toBe(true);
      await initialClient.close();

      const phoneReadId = "dev_w13_read_phone";
      const phoneReadKey = await generateEd25519KeyPair();
      const phoneReadResume = randomTokenB64Url(32);
      const initialRead = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: readOffer.relayHostId,
        hostX25519PubB64: readOffer.hostX25519PubB64,
        hostEd25519PubB64: readOffer.hostEd25519PubB64,
        deviceId: phoneReadId,
        deviceName: "Phone ReadOnly",
        deviceKeyPair: phoneReadKey,
        mode: "pair",
        credential: readOffer.relay.inviteToken,
        pairNonce: readOffer.pairNonce,
        resumeToken: phoneReadResume,
      });
      expect(initialRead.auth.resumeCommitted).toBe(true);
      await initialRead.close();
      await dbxAdmin.close();

      // 2. COMPLETELY STOP Mac Host — Mac is now 100% OFFLINE!
      macHost.proc.child.kill("SIGTERM");
      expect(await macHost.proc.exited).toEqual({ code: 0, signal: null });
      expect(isPidAlive(macPid)).toBe(false);

      // 3. Phone A (`client` scope) reconnects over real E2EE Relay with Mac completely offline!
      const phone = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: clientOffer.relayHostId,
        hostX25519PubB64: clientOffer.hostX25519PubB64,
        hostEd25519PubB64: clientOffer.hostEd25519PubB64,
        deviceId: phoneClientId,
        deviceName: "Phone Client",
        deviceKeyPair: phoneClientKey,
        mode: "device",
        credential: phoneClientResume,
      });
      await phone.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await phone.waitForWire((f) => f.type === "hello")).toMatchObject({
        type: "hello",
      });

      // 4. Create agent + workspace project + brand-new task over E2EE Relay!
      const agentRes = await phone.call("agents", "resolveRuntime", {
        runtime: "codex",
      });
      expect(agentRes.ok).toBe(true);
      const agentId = stringField(
        recordField(recordField(agentRes, "result"), "agent"),
        "id",
      );

      const projRes = await phone.call("projects", "create", {
        name: "Devbox Offline-Mac Project",
        path: workspaceDir,
      });
      expect(projRes.ok).toBe(true);
      const project = recordField(recordField(projRes, "result"), "project");
      const projectId = stringField(project, "id");
      const dirsArr = arrayField(project, "directories");
      const dir0 = dirsArr[0];
      if (!isRecord(dir0)) {
        throw new Error("expected project directory");
      }
      const directoryId = stringField(dir0, "id");

      expect(existsSync(acpOutputFile)).toBe(false);
      const firstDirective = "delayed-turn:120:250:60:devbox-offline-mac-v1";
      const createTaskRes = await phone.call("tasks", "create", {
        projectId,
        status: "backlog",
        tasks: [
          {
            projectId,
            directoryId,
            workspaceMode: "direct",
            title: "Phone Offline-Mac Live Task",
            description: firstDirective,
            assignee: agentId,
          },
        ],
      });
      expect(createTaskRes.ok).toBe(true);
      const createdTasks = arrayField(
        recordField(createTaskRes, "result"),
        "tasks",
      );
      const task0 = createdTasks[0];
      if (!isRecord(task0)) {
        throw new Error("expected created task");
      }
      const taskId = stringField(task0, "id");

      // Subscribe to `tasks.<taskId>` to receive real-time streaming output events over E2EE Relay!
      await phone.sendWire({ op: "subscribe", target: `tasks.${taskId}` });
      const rerun1 = await phone.call("tasks", "rerun", {
        taskId,
        clientMutationId: "w13-08-live-run-1",
      });
      expect(rerun1.ok).toBe(true);

      // Verify real-time streaming output events arrive over E2EE Relay!
      const startedEv = await phone.waitForWire(
        (f) =>
          f.type === "event" &&
          f.target === `tasks.${taskId}` &&
          f.name === "chat:turn_started",
      );
      expect(startedEv.name).toBe("chat:turn_started");

      const deltaWorking = await phone.waitForWire(
        (f) =>
          f.type === "event" &&
          f.target === `tasks.${taskId}` &&
          f.name === "chat:delta" &&
          JSON.stringify(f.data).includes("working:"),
      );
      expect(deltaWorking.name).toBe("chat:delta");

      const deltaFinal = await phone.waitForWire(
        (f) =>
          f.type === "event" &&
          f.target === `tasks.${taskId}` &&
          f.name === "chat:delta" &&
          JSON.stringify(f.data).includes("devbox-offline-mac-v1"),
      );
      expect(deltaFinal.name).toBe("chat:delta");

      const endedEv = await phone.waitForWire(
        (f) =>
          f.type === "event" &&
          f.target === `tasks.${taskId}` &&
          f.name === "chat:turn_ended",
      );
      expect(endedEv.name).toBe("chat:turn_ended");

      // Verify ACP created the workspace file on Devbox AND phone reads it back via `taskWorkspace.file`!
      expect(existsSync(acpOutputFile)).toBe(true);
      const read1 = await phone.call("taskWorkspace", "file", {
        taskId,
        path: "devbox-live-output.json",
      });
      expect(read1.ok).toBe(true);
      const lines1 = arrayField(recordField(read1, "result"), "lines").map(
        String,
      );
      const content1 = lines1.join("\n");
      expect(content1).toContain("devbox-offline-mac-v1");
      expect(content1).toBe(readFileSync(acpOutputFile, "utf8"));

      // Modify task description & run a second live ACP turn modifying the file, then read back v2!
      const secondDirective = "delayed-turn:60:120:40:devbox-offline-mac-v2";
      const updRes = await phone.call("tasks", "update", {
        taskId,
        description: secondDirective,
      });
      expect(updRes.ok).toBe(true);
      const rerun2 = await phone.call("tasks", "rerun", {
        taskId,
        clientMutationId: "w13-08-live-run-2",
      });
      expect(rerun2.ok).toBe(true);
      await phone.waitForWire(
        (f) =>
          f.type === "event" &&
          f.target === `tasks.${taskId}` &&
          f.name === "chat:delta" &&
          JSON.stringify(f.data).includes("devbox-offline-mac-v2"),
      );
      const read2 = await phone.call("taskWorkspace", "file", {
        taskId,
        path: "devbox-live-output.json",
      });
      expect(read2.ok).toBe(true);
      const content2 = arrayField(recordField(read2, "result"), "lines")
        .map(String)
        .join("\n");
      expect(content2).toContain("devbox-offline-mac-v2");
      expect(content2).toBe(readFileSync(acpOutputFile, "utf8"));

      // 5. Verify `client` scope CANNOT call admin ops or local_only ops over E2EE Relay!
      for (const [target, action, args] of [
        ["relay", "revokeDevice", { deviceId: phoneReadId }],
        ["relay", "configure", { url: null }],
        ["relay", "createPairingCode", { mode: "relay-only" }],
        ["plugins", "setEnabled", { pluginId: "p1", enabled: false }],
        ["relay", "devboxPair", { hostId: "sh-1", updatedAt: 1 }],
      ] as const) {
        const denied = await phone.call(target, action, args);
        expect(denied.ok, `${target}.${action} should be denied`).toBe(false);
        expect(stringField(recordField(denied, "problem"), "code")).toBe(
          "insufficient_scope",
        );
      }
      const deniedDevbox = await phone.call("relay", "devbox", {
        hostId: "sh-1",
        fallback: false,
      });
      expect(deniedDevbox.ok).toBe(false);
      expect(stringField(recordField(deniedDevbox, "problem"), "code")).toBe(
        "local_only",
      );
      await phone.close();

      // 6. Verify `read` scope CAN read status/tasks but CANNOT write tasks or call admin ops!
      const readPhone = await dialPhoneViaRelay({
        relayWsUrl: relay.wsUrl,
        relayHostId: readOffer.relayHostId,
        hostX25519PubB64: readOffer.hostX25519PubB64,
        hostEd25519PubB64: readOffer.hostEd25519PubB64,
        deviceId: phoneReadId,
        deviceName: "Phone ReadOnly",
        deviceKeyPair: phoneReadKey,
        mode: "device",
        credential: phoneReadResume,
      });
      await readPhone.sendWire({
        op: "hello",
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(
        await readPhone.waitForWire((f) => f.type === "hello"),
      ).toMatchObject({ type: "hello" });

      expect(await readPhone.call("relay", "status")).toMatchObject({
        ok: true,
      });
      const readCreateDenied = await readPhone.call("tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            directoryId,
            workspaceMode: "direct",
            title: "Should Be Denied",
            description: "nope",
            assignee: agentId,
          },
        ],
      });
      expect(readCreateDenied.ok).toBe(false);
      expect(
        stringField(recordField(readCreateDenied, "problem"), "code"),
      ).toBe("insufficient_scope");

      const readRevokeDenied = await readPhone.call("relay", "revokeDevice", {
        deviceId: phoneClientId,
      });
      expect(readRevokeDenied.ok).toBe(false);
      expect(
        stringField(recordField(readRevokeDenied, "problem"), "code"),
      ).toBe("insufficient_scope");

      await readPhone.close();

      // Clean shutdown of Devbox Host.
      devboxHost.proc.child.kill("SIGTERM");
      expect(await devboxHost.proc.exited).toEqual({ code: 0, signal: null });
    }, 45_000);
  },
);
