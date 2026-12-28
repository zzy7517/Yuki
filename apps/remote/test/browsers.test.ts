/*
 * Remote daemon embedded browser integration tests:
 * - Unit tests for `createRemoteBrowsers` (managed & attach modes, policy guards,
 *   command execution, on-demand screencast, `< 256 KiB` frame cap, ack-window=1
 *   backpressure, socket write backpressure, client disconnect detach, and idle reaping).
 * - End-to-end tests against the real esbuild-bundled `yuki-remote.cjs` daemon over framed
 *   RPC with a local loopback fake Chromium process (managed lifecycle, zero-zombie cleanup on
 *   shutdown & unattended idle timeout, attach mode preserving user Chrome, frame backpressure
 *   without starving `session.record`, and bundle/selftest verification).
 */
import { expectPresent } from "../../../test/expect-present";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserEngine,
  type BrowserDoctorReport,
  type CdpSocket,
} from "@yuki/browser-engine";
import {
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
} from "@yuki/client-contracts";
import { createRemoteBrowsers } from "../src/daemon/browsers";
import {
  BROWSER_FRAME_MAX_BYTES,
  MAX_FRAME,
  ErrorCode,
  type RemoteBrowserClosedNotification,
  type RemoteBrowserFrameNotification,
  type RemoteBrowserStateNotification,
} from "@yuki/remote-protocol";
import {
  built,
  Client,
  installed,
  remove,
  startDaemon,
  until,
  type Daemon,
} from "./yard";

/** Valid minimal 20-byte JPEG (starts with SOI `ff d8 ff e0`, base64 starts with `/9j/`). */
const VALID_SMALL_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9,
]).toString("base64");

/** Oversized JPEG (> 256 KiB raw bytes, still valid JPEG header). */
const OVERSIZED_JPEG_BASE64 = (() => {
  const buf = Buffer.alloc(BROWSER_MAX_FRAME_BYTES + 1024, 0x42);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf.toString("base64");
})();

/* --------------------------------------------------- in-memory fake CDP */

interface RecordedCall {
  readonly id: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
}

class FakeCdpServer {
  public readonly calls: RecordedCall[] = [];
  readonly #messageListeners = new Set<(data: string) => void>();
  readonly #closeListeners = new Set<(code: number, reason: string) => void>();
  readonly #handlers = new Map<
    string,
    (call: RecordedCall) => Record<string, unknown>
  >();
  #closed = false;

  public onCommand(
    method: string,
    handler: (call: RecordedCall) => Record<string, unknown>,
  ): void {
    this.#handlers.set(method, handler);
  }

  public emitEvent(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): void {
    if (this.#closed) {
      return;
    }
    const payload = JSON.stringify({
      method,
      params,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
    for (const listener of this.#messageListeners) {
      listener(payload);
    }
  }

  public createSocket(): CdpSocket {
    return {
      send: (data: string): void => {
        if (this.#closed) {
          throw new Error("closed");
        }
        const parsed = JSON.parse(data) as {
          id?: number;
          method?: string;
          sessionId?: string;
          params?: Record<string, unknown>;
        };
        const call: RecordedCall = {
          id: parsed.id ?? 0,
          method: parsed.method ?? "",
          ...(parsed.sessionId !== undefined
            ? { sessionId: parsed.sessionId }
            : {}),
          ...(parsed.params !== undefined ? { params: parsed.params } : {}),
        };
        this.calls.push(call);
        const handler = this.#handlers.get(call.method);
        const result = handler !== undefined ? handler(call) : {};
        queueMicrotask(() => {
          if (this.#closed) {
            return;
          }
          const reply = JSON.stringify({ id: call.id, result });
          for (const listener of this.#messageListeners) {
            listener(reply);
          }
        });
      },
      close: (code = 1000, reason = ""): void => {
        if (this.#closed) {
          return;
        }
        this.#closed = true;
        for (const listener of this.#closeListeners) {
          listener(code, reason);
        }
      },
      onMessage: (handler) => {
        this.#messageListeners.add(handler);
        return () => {
          this.#messageListeners.delete(handler);
        };
      },
      onClose: (handler) => {
        this.#closeListeners.add(handler);
        return () => {
          this.#closeListeners.delete(handler);
        };
      },
      onError: () => () => undefined,
    };
  }
}

function wireStandardFakeCdp(cdp: FakeCdpServer): {
  currentUrl: () => string;
  sessionId: () => string;
  screencastStarts: () => number;
  screencastStops: () => number;
} {
  let targetCounter = 0;
  let lastSessionId = "sess-1";
  let url = "about:blank";
  let title = "Blank";
  let starts = 0;
  let stops = 0;

  cdp.onCommand("Target.createTarget", () => {
    targetCounter += 1;
    return { targetId: `target-${targetCounter}` };
  });
  cdp.onCommand("Target.attachToTarget", (call) => {
    lastSessionId = `sess-${String(call.params?.targetId ?? targetCounter)}`;
    return { sessionId: lastSessionId };
  });
  cdp.onCommand("Target.createBrowserContext", () => ({
    browserContextId: `ctx-${targetCounter + 1}`,
  }));
  cdp.onCommand("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "frame-1", url } },
  }));
  cdp.onCommand("Page.getNavigationHistory", () => ({
    currentIndex: 0,
    entries: [{ id: 1, url, title }],
  }));
  cdp.onCommand("Page.navigate", (call) => {
    url = String(call.params?.url ?? "about:blank");
    title = `Title for ${url}`;
    const navigation = {
      frameId: "frame-1",
      loaderId: `loader-${String(Date.now())}`,
    };
    queueMicrotask(() => {
      cdp.emitEvent(
        "Page.lifecycleEvent",
        { name: "load", ...navigation },
        call.sessionId,
      );
    });
    return navigation;
  });
  cdp.onCommand("Accessibility.getFullAXTree", () => ({
    nodes: [
      {
        nodeId: "1",
        backendDOMNodeId: 10,
        role: { value: "RootWebArea" },
        name: { value: title },
        childIds: ["2"],
      },
      {
        nodeId: "2",
        backendDOMNodeId: 11,
        role: { value: "button" },
        name: { value: "Sign In" },
        childIds: [],
      },
    ],
  }));
  cdp.onCommand("Runtime.evaluate", (call) => {
    const expr = String(call.params?.expression ?? "");
    if (expr.includes("1 + 1")) {
      return { result: { type: "number", value: 2 } };
    }
    return { result: { type: "string", value: "ok" } };
  });
  cdp.onCommand("Page.startScreencast", () => {
    starts += 1;
    return {};
  });
  cdp.onCommand("Page.stopScreencast", () => {
    stops += 1;
    return {};
  });
  return {
    currentUrl: () => url,
    sessionId: () => lastSessionId,
    screencastStarts: () => starts,
    screencastStops: () => stops,
  };
}

/* ------------------------------------------- real loopback WS fake Chrome */

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

const OPCODE_MASK = 15;
const PAYLOAD_LENGTH_MASK = 127;
function decodeWsFrames(buf: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = expectPresent(buf[offset]) & OPCODE_MASK;
    const masked = (expectPresent(buf[offset + 1]) & 0x80) !== 0;
    let len = expectPresent(buf[offset + 1]) & PAYLOAD_LENGTH_MASK;
    let cursor = offset + 2;
    if (len === 126) {
      if (cursor + 2 > buf.length) {
        break;
      }
      len = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buf.length) {
        break;
      }
      len = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + len > buf.length) {
      break;
    }
    const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buf.subarray(cursor, cursor + len));
    if (mask !== null) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = expectPresent(payload[i]) ^ expectPresent(mask[i % 4]);
      }
    }
    offset = cursor + len;
    if (opcode === 0x01) {
      messages.push(payload.toString("utf8"));
    }
  }
  return { messages, rest: buf.subarray(offset) };
}

async function startLoopbackFakeAttachChrome(): Promise<{
  port: number;
  server: Server;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Duplex>();
  let targetCounter = 0;
  let currentUrl = "about:blank";

  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/131.0.6778.0-Attached",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/attached`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeWsFrames(pending);
      pending = Buffer.from(decoded.rest);
      for (const raw of decoded.messages) {
        const msg = JSON.parse(raw) as {
          id: number;
          method: string;
          sessionId?: string;
          params?: Record<string, unknown>;
        };
        let result: Record<string, unknown> = {};
        if (msg.method === "Target.createTarget") {
          targetCounter += 1;
          result = { targetId: `attach-t-${targetCounter}` };
        } else if (msg.method === "Target.attachToTarget") {
          result = { sessionId: `attach-s-${targetCounter}` };
        } else if (msg.method === "Page.getFrameTree") {
          result = { frameTree: { frame: { id: "f-1", url: currentUrl } } };
        } else if (msg.method === "Page.getNavigationHistory") {
          result = {
            currentIndex: 0,
            entries: [{ id: 1, url: currentUrl, title: "Attached Chrome" }],
          };
        } else if (msg.method === "Page.navigate") {
          currentUrl = String(msg.params?.url ?? "about:blank");
          const navigation = {
            frameId: "f-1",
            loaderId: `l-${String(Date.now())}`,
          };
          result = navigation;
          queueMicrotask(() => {
            if (!socket.destroyed) {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    method: "Page.lifecycleEvent",
                    params: { name: "load", ...navigation },
                    sessionId: msg.sessionId,
                  }),
                ),
              );
            }
          });
        } else if (msg.method === "Runtime.evaluate") {
          result = {
            result: { type: "string", value: "from-attached-chrome" },
          };
        }
        if (!socket.destroyed) {
          socket.write(
            encodeWsTextFrame(JSON.stringify({ id: msg.id, result })),
          );
        }
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  return {
    port,
    server,
    close: async () => {
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/**
 * Create a standalone executable fake Chromium script for `YUKI_CHROME_PATH`.
 * Supports `--version` and launching a real loopback WebSocket fake CDP server
 * that emits a burst of screencast frames when `Page.startScreencast` is called.
 */
function createFakeChromiumScript(dir: string, pidOutFile: string): string {
  const scriptPath = join(dir, "fake-chromium.mjs");
  const script = `#!${process.execPath}
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

if (process.argv.includes("--version")) {
  process.stdout.write("Chromium 131.0.6778.0-FakeManaged\\n");
  process.exit(0);
}

writeFileSync(${JSON.stringify(pidOutFile)}, String(process.pid), "utf8");

const validJpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9,
]).toString("base64");

function encodeWs(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWs(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0F;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7F;
    let cursor = offset + 2;
    if (len === 126) {
      if (cursor + 2 > buf.length) break;
      len = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + len > buf.length) break;
    const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buf.subarray(cursor, cursor + len));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    offset = cursor + len;
    if (opcode === 0x01) messages.push(payload.toString("utf8"));
  }
  return { messages, rest: buf.subarray(offset) };
}

let targetCounter = 0;
let currentUrl = "about:blank";
let frameSeq = 0;

const server = createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " +
      accept +
      "\\r\\n\\r\\n",
  );
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const decoded = decodeWs(pending);
    pending = Buffer.from(decoded.rest);
    for (const raw of decoded.messages) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === "Target.createTarget") {
        targetCounter += 1;
        result = { targetId: "t-" + targetCounter };
      } else if (msg.method === "Target.attachToTarget") {
        result = { sessionId: "s-" + targetCounter };
      } else if (msg.method === "Page.getFrameTree") {
        result = { frameTree: { frame: { id: "f-1", url: currentUrl } } };
      } else if (msg.method === "Page.getNavigationHistory") {
        result = {
          currentIndex: 0,
          entries: [{ id: 1, url: currentUrl, title: "Fake Managed Page" }],
        };
      } else if (msg.method === "Page.navigate") {
        currentUrl = String(msg.params?.url ?? "about:blank");
        const navigation = { frameId: "f-1", loaderId: "l-" + Date.now() };
        result = navigation;
        queueMicrotask(() => {
          if (!socket.destroyed) {
            socket.write(
              encodeWs(
                JSON.stringify({
                  method: "Page.lifecycleEvent",
                  params: { name: "load", ...navigation },
                  sessionId: msg.sessionId,
                }),
              ),
            );
          }
        });
      } else if (msg.method === "Page.startScreencast") {
        queueMicrotask(() => {
          for (let i = 0; i < 4; i += 1) {
            frameSeq += 1;
            if (!socket.destroyed) {
              socket.write(
                encodeWs(
                  JSON.stringify({
                    method: "Page.screencastFrame",
                    sessionId: msg.sessionId,
                    params: {
                      data: validJpeg,
                      sessionId: frameSeq,
                      metadata: { deviceWidth: 1280, deviceHeight: 800 },
                    },
                  }),
                ),
              );
            }
          }
        });
      } else if (msg.method === "Browser.close") {
        socket.write(encodeWs(JSON.stringify({ id: msg.id, result: {} })));
        setTimeout(() => process.exit(0), 20);
        return;
      }
      if (!socket.destroyed) {
        socket.write(encodeWs(JSON.stringify({ id: msg.id, result })));
      }
    }
  });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stderr.write(
    "DevTools listening on ws://127.0.0.1:" + addr.port + "/devtools/browser/fake\\n",
  );
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const living = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/* --------------------------------------------------------------- lifecycle */

const daemons: Daemon[] = [];
const dirs: string[] = [];
const cleanupFns: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanupFns.splice(0)) {
    await fn().catch(() => undefined);
  }
  for (const daemon of daemons.splice(0)) {
    await daemon.stop("SIGKILL");
    remove(daemon);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------- tests */

describe("createRemoteBrowsers unit behavior", () => {
  it("probes managed Chromium, maps diagnostics, and supports attach port fallback without leaking paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-remote-browser-unit-"));
    dirs.push(dir);

    const managedDoctor: BrowserDoctorReport = {
      ok: true,
      platform: "linux",
      executablePath: "/usr/bin/chromium",
      source: "system",
      version: "Chromium 131.0.6778.0",
      issues: [
        {
          severity: "warning",
          code: "MISSING_ZH_FONTS",
          message: "No Chinese fonts detected",
        },
        {
          severity: "warning",
          code: "SANDBOX_HINT",
          message: "Sandbox restricted",
        },
      ],
    };

    const manager = createRemoteBrowsers({
      root: dir,
      env: {},
      platform: "linux",
      log: () => undefined,
      isClientWritable: () => true,
      onFrame: () => undefined,
      onState: () => undefined,
      onClosed: () => undefined,
      probeEnvironment: async () => managedDoctor,
      probeAttach: async () => ({
        wsUrl: "ws://127.0.0.1:9222/devtools/browser/1",
        browserVersion: "Chrome/131.0.6778.0",
      }),
    });

    const probe = await manager.probe({ checkAttachPort: 9222 });
    expect(probe.available).toBe(true);
    expect(probe.defaultMode).toBe("managed");
    expect(probe.supportedModes).toEqual(["managed", "attach"]);
    expect(probe.browserVersion).toBe("Chromium 131.0.6778.0");
    expect(probe.capabilities.maxFrameBytes).toBe(BROWSER_FRAME_MAX_BYTES);
    expect(probe.diagnostics.map((d) => d.code)).toEqual([
      "missing_cjk_fonts",
      "sandbox_restricted",
    ]);

    // When managed Chromium is missing but loopback Chrome attach is reachable, default to attach.
    const attachOnly = createRemoteBrowsers({
      root: dir,
      env: {},
      platform: "darwin",
      log: () => undefined,
      isClientWritable: () => true,
      onFrame: () => undefined,
      onState: () => undefined,
      onClosed: () => undefined,
      probeEnvironment: async () => ({
        ok: false,
        platform: "darwin",
        executablePath: null,
        source: "none",
        version: null,
        issues: [
          {
            severity: "error",
            code: "BROWSER_MISSING",
            message: "No browser found",
          },
        ],
      }),
      probeAttach: async () => ({
        wsUrl: "ws://127.0.0.1:9222/devtools/browser/mac",
        browserVersion: "Chrome/131.0.0.0",
      }),
    });
    const macProbe = await attachOnly.probe({ checkAttachPort: 9222 });
    expect(macProbe.available).toBe(true);
    expect(macProbe.defaultMode).toBe("attach");
    expect(macProbe.supportedModes).toEqual(["attach"]);
    expect(macProbe.browserVersion).toBe("Chrome/131.0.0.0");

    // Rejects invalid ports.
    await expect(
      manager.probe({ checkAttachPort: 70_000 }),
    ).rejects.toMatchObject({
      shape: { code: ErrorCode.bad_request },
    });
  });

  it("enforces on-demand screencast, 256 KiB cap, ack-window=1, socket backpressure, and disconnect detach", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-remote-browser-stream-"));
    dirs.push(dir);

    const cdp = new FakeCdpServer();
    const fakeState = wireStandardFakeCdp(cdp);
    let writable = true;
    const frames: RemoteBrowserFrameNotification[] = [];
    const states: RemoteBrowserStateNotification[] = [];
    const closed: RemoteBrowserClosedNotification[] = [];
    let managedClosed = 0;

    const manager = createRemoteBrowsers({
      root: dir,
      env: {},
      platform: "linux",
      log: () => undefined,
      isClientWritable: () => writable,
      onFrame: (_clientId, frame) => {
        frames.push(frame);
      },
      onState: (state) => {
        states.push(state);
      },
      onClosed: (note) => {
        closed.push(note);
      },
      createEngine: (engineOptions) =>
        new BrowserEngine({
          ...engineOptions,
          socketFactory: async () => cdp.createSocket(),
          launchManaged: async () => ({
            wsUrl: "ws://127.0.0.1:9999/devtools/browser/unit",
            pid: 42_000,
            executablePath: "/usr/bin/chromium",
            userDataDir: join(dir, "profile"),
            onExit: () => () => undefined,
            close: async () => {
              managedClosed += 1;
            },
          }),
        }),
    });
    cleanupFns.push(async () => manager.closeAll());

    // Blocked URL rejected before opening.
    await expect(
      manager.open({ scope: "ws-1", url: "file:///etc/passwd" }),
    ).rejects.toMatchObject({
      shape: { code: ErrorCode.browser_policy_denied },
    });

    const opened = await manager.open({
      scope: "ws-1",
      url: "http://127.0.0.1:3000/app",
    });
    expect(opened.mode).toBe("managed");
    expect(opened.profile).toEqual({ kind: "named", name: "default" });
    // Zero screencast started without a viewer.
    expect(fakeState.screencastStarts()).toBe(0);

    // Cap page-controlled text before encoding a human console reply over SSH.
    const longText = "字".repeat(120_000);
    for (let i = 0; i < 20; i++) {
      cdp.emitEvent(
        "Log.entryAdded",
        {
          entry: {
            level: "error",
            text: longText,
            url: "https://example.com/" + longText,
          },
        },
        fakeState.sessionId(),
      );
    }
    const errors = await manager.command({
      browserId: opened.browserId,
      actor: "human",
      command: { kind: "console", level: "error", limit: 20 },
    });
    expect(Buffer.byteLength(JSON.stringify(errors))).toBeLessThan(MAX_FRAME);
    expect(errors.kind === "console" && errors.entries.length).toBe(20);

    // Commands: snapshot, evaluate, control takeover & secretTaint guards.
    const snap = await manager.command({
      browserId: opened.browserId,
      actor: "agent",
      command: { kind: "snapshot", interactive: true },
    });
    expect(snap.kind).toBe("snapshot");
    if (snap.kind === "snapshot") {
      expect(snap.tree).toContain("Sign In");
    }

    const evalRes = await manager.command({
      browserId: opened.browserId,
      actor: "agent",
      command: { kind: "evaluate", expression: "1 + 1" },
    });
    expect(evalRes).toEqual({ kind: "evaluate", value: 2 });

    await manager.command({
      browserId: opened.browserId,
      actor: "human",
      command: { kind: "control", action: { kind: "takeover" } },
    });
    await expect(
      manager.command({
        browserId: opened.browserId,
        actor: "agent",
        command: { kind: "navigate", url: "https://example.com" },
      }),
    ).rejects.toMatchObject({
      shape: { code: ErrorCode.browser_control_conflict },
    });

    await manager.command({
      browserId: opened.browserId,
      actor: "human",
      command: {
        kind: "control",
        action: { kind: "secretTaint", enabled: true },
      },
    });
    await expect(
      manager.command({
        browserId: opened.browserId,
        actor: "agent",
        command: { kind: "evaluate", expression: "1 + 1" },
      }),
    ).rejects.toMatchObject({
      shape: { code: ErrorCode.browser_policy_denied },
    });

    await manager.command({
      browserId: opened.browserId,
      actor: "human",
      command: { kind: "control", action: { kind: "release" } },
    });

    for (const event of [
      { kind: "key", action: "down", key: "a", code: "KeyA", text: "a" },
      { kind: "insertText", text: "你好" },
    ]) {
      await manager.command({
        browserId: opened.browserId,
        actor: "human",
        command: { kind: "input", event },
      });
    }
    expect(
      cdp.calls.filter((call) => call.method.startsWith("Input.")),
    ).toMatchObject([
      {
        method: "Input.dispatchKeyEvent",
        params: { type: "keyDown", code: "KeyA", text: "a" },
      },
      { method: "Input.insertText", params: { text: "你好" } },
    ]);

    // Attach viewer -> starts screencast.
    const attached = await manager.streamAttach(7, {
      browserId: opened.browserId,
      viewerId: "viewer-a",
      viewport: { width: 1280, height: 800, dpr: 2 },
    });
    expect(attached.ackWindow).toBe(BROWSER_STREAM_ACK_WINDOW);
    expect(attached.maxFrameBytes).toBe(BROWSER_FRAME_MAX_BYTES);
    expect(fakeState.screencastStarts()).toBe(1);
    expect(
      cdp.calls.findLast((call) => call.method === "Page.startScreencast")
        ?.params,
    ).toMatchObject({ maxWidth: 2560, maxHeight: 1600, format: "jpeg" });

    // Emit 1 oversized frame (> 256 KiB): dropped cleanly and auto-acked so stream stays alive.
    cdp.emitEvent(
      "Page.screencastFrame",
      {
        data: OVERSIZED_JPEG_BASE64,
        sessionId: 1,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      },
      fakeState.sessionId(),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(frames).toHaveLength(0);

    // Emit burst of 4 valid frames without ack -> ONLY 1 frame in flight!
    for (let i = 2; i <= 5; i += 1) {
      cdp.emitEvent(
        "Page.screencastFrame",
        {
          data: VALID_SMALL_JPEG_BASE64,
          sessionId: i,
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
        fakeState.sessionId(),
      );
    }
    expect(frames).toHaveLength(1);
    const firstSeq = expectPresent(frames[0]).seq;

    // Simulate congested SSH socket writer (`!writable`): acking releases next frame into deferred slot.
    writable = false;
    expect(
      manager.streamAck(7, {
        browserId: opened.browserId,
        viewerId: "viewer-a",
        seq: firstSeq,
      }),
    ).toEqual({ ok: true });
    expect(frames).toHaveLength(1);

    // Once writer drains, deferred frame is emitted.
    writable = true;
    manager.onClientWritable(7);
    expect(frames).toHaveLength(2);
    expect(expectPresent(frames[1]).seq).toBeGreaterThan(firstSeq);

    // An oversized frame restarts at lower quality. Disconnect stops the last encoder.
    expect(fakeState.screencastStarts()).toBeGreaterThan(1);
    expect(fakeState.screencastStops()).toBe(fakeState.screencastStarts() - 1);
    await manager.detachClient(7);
    expect(fakeState.screencastStops()).toBe(fakeState.screencastStarts());

    // Unattended timeout reaps tab and closes managed Chromium process.
    let fakeNow = 10_000;
    await manager.tick(fakeNow, false);
    expect(manager.hasLiveTabs()).toBe(true);
    fakeNow += 15 * 60_000;
    await manager.tick(fakeNow, false);
    expect(manager.hasLiveTabs()).toBe(false);
    expect(managedClosed).toBe(1);
    expect(closed.at(-1)).toMatchObject({
      browserId: opened.browserId,
      reason: "idle_timeout",
    });
    expect(states.length).toBeGreaterThan(0);
  });
});

describe("bundled yuki-remote.cjs browser integration", () => {
  it("bundles @yuki/browser-engine cleanly with zero native browser binaries and passes selftest", async () => {
    const bundle = await built();
    expect(
      bundle.meta.notices.some((n) => n.name === "@yuki/browser-engine"),
    ).toBe(true);
    // Bundle stays compact (well under 8 MiB, no Chromium binary bundled).
    expect(bundle.meta.bytes).toBeLessThan(8 * 1024 * 1024);
    expect(bundle.meta.relay.bytes).toBeLessThan(16 * 1024);

    const selftestRaw = execFileSync(
      process.execPath,
      [bundle.program, "selftest"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(selftestRaw) as { selftest: string };
    expect(parsed.selftest).toBe("ok");

    const licensesRaw = execFileSync(
      process.execPath,
      [bundle.program, "licenses"],
      { encoding: "utf8" },
    );
    expect(licensesRaw).toContain("@yuki/browser-engine");
  });

  it("handles framed RPC browser lifecycle, ack-gated frames without starving session.record, and kills managed Chromium on shutdown", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "yuki-remote-fake-chrome-"));
    dirs.push(fixtureDir);
    const pidFile = join(fixtureDir, "chrome.pid");
    const fakeChrome = createFakeChromiumScript(fixtureDir, pidFile);

    const one = await startDaemon({
      env: { YUKI_CHROME_PATH: fakeChrome },
    });
    daemons.push(one);
    const client = await Client.open(one.paths.socket);
    cleanupFns.push(async () => {
      client.end();
    });

    // 1. hello advertises all 7 browser.* capabilities.
    const hello = await client.ask<{ capabilities: string[] }>("hello");
    for (const cap of [
      "browser.probe",
      "browser.open",
      "browser.close",
      "browser.command",
      "browser.streamAttach",
      "browser.streamDetach",
      "browser.streamAck",
    ]) {
      expect(hello.capabilities).toContain(cap);
    }

    // 2. browser.probe detects our fake managed Chromium.
    const probe = await client.ask<{
      available: boolean;
      defaultMode: string;
      browserVersion?: string;
    }>("browser.probe", {});
    expect(probe.available).toBe(true);
    expect(probe.defaultMode).toBe("managed");
    expect(probe.browserVersion).toContain("131.0.6778.0-FakeManaged");

    // 3. browser.open spawns fake Chromium and opens tab.
    const opened = await client.ask<{
      browserId: string;
      state: { url: string };
    }>("browser.open", {
      scope: "ws-remote-a",
      url: "http://127.0.0.1:5173/dashboard",
    });
    expect(opened.browserId).toMatch(/^tab_/u);
    expect(existsSync(pidFile)).toBe(true);
    const chromePid = Number(readFileSync(pidFile, "utf8").trim());
    expect(living(chromePid)).toBe(true);

    // 4. Attach viewer -> receives strictly 1 frame in flight even though fake Chromium emits 4!
    const attached = await client.ask<{
      ackWindow: number;
      maxFrameBytes: number;
    }>("browser.streamAttach", {
      browserId: opened.browserId,
      viewerId: "viewer-rpc-1",
      viewport: { width: 1280, height: 800, dpr: 1 },
    });
    expect(attached.ackWindow).toBe(1);
    expect(attached.maxFrameBytes).toBe(BROWSER_FRAME_MAX_BYTES);

    const frameNotes = (): Record<string, unknown>[] =>
      client.notes
        .filter((n) => n.method === "browser.frame")
        .map((n) => n.params);

    await until(() => frameNotes().length >= 1, "first browser.frame");
    // Give any excess un-gated frames time to arrive if backpressure were broken.
    await new Promise((resolve) => {
      setTimeout(resolve, 60);
    });
    expect(frameNotes()).toHaveLength(1);

    // 5. While frame 1 is unacked, session.start + session.record still flows with zero starvation!
    const started = await client.ask<{ sessionId: string }>("session.start", {
      hostId: "host-session-1",
      runtimeId: "scripted",
      installation: installed,
      options: { cwd: one.dir, env: {} },
    });
    await until(
      () => client.records.some((r) => r.sessionId === started.sessionId),
      "session.record while browser stream active",
    );

    // 6. Sending browser.streamAck unlocks the next queued frame.
    const seq1 = Number(expectPresent(frameNotes()[0]).seq);
    const acked = await client.ask<{ ok: boolean }>("browser.streamAck", {
      browserId: opened.browserId,
      viewerId: "viewer-rpc-1",
      seq: seq1,
    });
    expect(acked.ok).toBe(true);
    await until(
      () => frameNotes().length >= 2,
      "second browser.frame after ack",
    );

    await client.ask("browser.streamDetach", {
      browserId: opened.browserId,
      viewerId: "viewer-rpc-1",
    });

    // 7. Stopping daemon terminates managed Chromium child process (zero zombie!).
    await one.stop("SIGTERM");
    await until(
      () => !living(chromePid),
      "fake Chromium process reaped on daemon stop",
    );
    expect(living(chromePid)).toBe(false);
  }, 30_000);

  it("reaps managed Chromium automatically after all clients disconnect and idle timeout elapses", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "yuki-remote-idle-chrome-"));
    dirs.push(fixtureDir);
    const pidFile = join(fixtureDir, "chrome.pid");
    const fakeChrome = createFakeChromiumScript(fixtureDir, pidFile);

    const one = await startDaemon({
      idleMs: 1500,
      unattendedMs: 1500,
      extraArgs: ["--browser-unattended-ms", "400"],
      env: { YUKI_CHROME_PATH: fakeChrome },
    });
    daemons.push(one);
    const client = await Client.open(one.paths.socket);

    await client.ask("browser.open", {
      scope: "ws-idle",
      url: "https://example.com",
    });
    const chromePid = Number(readFileSync(pidFile, "utf8").trim());
    expect(living(chromePid)).toBe(true);

    // Drop the only host connection abruptly; unattended sweep + idle exit must reap Chrome.
    client.drop();
    await until(
      () => !living(chromePid),
      "managed Chromium reaped after disconnect",
      10_000,
    );
    expect(living(chromePid)).toBe(false);
    const exit = await one.exited;
    expect(exit.code).toBe(0);
  }, 30_000);

  it("supports attach mode against a loopback Chrome debug port and never kills the external Chrome on daemon exit", async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "yuki-remote-no-chrome-"));
    dirs.push(emptyHome);
    const fakeAttach = await startLoopbackFakeAttachChrome();
    cleanupFns.push(fakeAttach.close);

    const one = await startDaemon({
      env: {
        HOME: emptyHome,
        PATH: emptyHome,
        YUKI_CHROME_PATH: "/nonexistent/chrome-disabled",
      },
    });
    daemons.push(one);
    const client = await Client.open(one.paths.socket);
    cleanupFns.push(async () => {
      client.end();
    });

    const probe = await client.ask<{
      available: boolean;
      defaultMode: string;
      supportedModes: string[];
      browserVersion?: string;
    }>("browser.probe", { checkAttachPort: fakeAttach.port });
    expect(probe.available).toBe(true);
    expect(probe.supportedModes).toContain("attach");
    if (!probe.supportedModes.includes("managed")) {
      expect(probe.defaultMode).toBe("attach");
      expect(probe.browserVersion).toContain("Attached");
    } else {
      expect(probe.defaultMode).toBe("managed");
    }

    const opened = await client.ask<{
      browserId: string;
      mode: string;
    }>("browser.open", {
      scope: "ws-mac-attach",
      mode: "attach",
      attachPort: fakeAttach.port,
      url: "https://example.com/mac-logged-in",
    });
    expect(opened.mode).toBe("attach");

    const evalRes = await client.ask<{ kind: string; value: unknown }>(
      "browser.command",
      {
        browserId: opened.browserId,
        actor: "agent",
        command: { kind: "evaluate", expression: "document.title" },
      },
    );
    expect(evalRes).toEqual({
      kind: "evaluate",
      value: "from-attached-chrome",
    });

    // Shut down daemon -> external Chrome debug server stays completely alive and listening!
    await one.stop("SIGTERM");
    expect(fakeAttach.server.listening).toBe(true);
  }, 30_000);

  it("refuses daemon.stop({ ifIdle: true }) while live browser tabs exist and succeeds once closed (P0-3)", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "yuki-remote-ifidle-"));
    dirs.push(fixtureDir);
    const pidFile = join(fixtureDir, "chrome.pid");
    const fakeChrome = createFakeChromiumScript(fixtureDir, pidFile);

    const one = await startDaemon({
      env: { YUKI_CHROME_PATH: fakeChrome },
    });
    daemons.push(one);
    const client = await Client.open(one.paths.socket);
    cleanupFns.push(async () => {
      client.end();
    });

    const opened = await client.ask<{ browserId: string }>("browser.open", {
      scope: "ws-ifidle",
      url: "http://127.0.0.1:4173/live",
    });

    // Live browser tab MUST block idle stop (`daemon.stop({ ifIdle: true })`).
    await expect(
      client.ask("daemon.stop", { ifIdle: true }),
    ).rejects.toMatchObject({
      code: ErrorCode.busy,
    });

    await client.ask("browser.close", { browserId: opened.browserId });
    const stopped = await client.ask<{ stopping: true }>("daemon.stop", {
      ifIdle: true,
    });
    expect(stopped.stopping).toBe(true);
    const exit = await one.exited;
    expect(exit.code).toBe(0);
  }, 30_000);

  it("never evicts a cold-starting engine during 1s tick() and closes idle attach CDP sockets on timeout (P0-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-remote-coldstart-"));
    dirs.push(dir);
    const cdp = new FakeCdpServer();
    wireStandardFakeCdp(cdp);
    let managedClosed = 0;
    const launchGate: { release: (() => void) | null } = { release: null };

    const manager = createRemoteBrowsers({
      root: dir,
      env: {},
      platform: "linux",
      browserIdleTimeoutMs: 5000,
      log: () => undefined,
      isClientWritable: () => true,
      onFrame: () => undefined,
      onState: () => undefined,
      onClosed: () => undefined,
      createEngine: (engineOptions) =>
        new BrowserEngine({
          ...engineOptions,
          socketFactory: async () => cdp.createSocket(),
          launchManaged: async () => {
            await new Promise<void>((resolve) => {
              launchGate.release = resolve;
            });
            return {
              wsUrl: "ws://127.0.0.1:9999/devtools/browser/slow-coldstart",
              pid: 45_000,
              executablePath: "/usr/bin/chromium",
              userDataDir: join(dir, "profile"),
              onExit: () => () => undefined,
              close: async () => {
                managedClosed += 1;
              },
            };
          },
        }),
    });
    cleanupFns.push(async () => manager.closeAll());

    // Start cold open() (Chromium hasn't finished launching yet -> engine.isRunning() === false).
    const openPromise = manager.open({
      scope: "ws-slow",
      url: "https://example.com/cold",
    });
    await until(() => launchGate.release !== null, "launchManaged started");

    // 1s daemon tick() fires mid-cold-start -> MUST NOT delete the launching engine!
    await manager.tick(1000, true);
    expect(manager.status().engines).toBe(1);

    launchGate.release?.();
    const opened = await openPromise;
    expect(manager.hasLiveTabs()).toBe(true);
    await manager.closeAll("user_closed");
    expect(managedClosed).toBe(1);
    expect(opened.browserId.length).toBeGreaterThan(0);

    // Attach mode idle timeout closes CDP WebSocket cleanly when no tabs remain.
    const attachCdp = new FakeCdpServer();
    wireStandardFakeCdp(attachCdp);
    let nowMs = 10_000;
    const attachManager = createRemoteBrowsers({
      root: dir,
      env: {},
      platform: "darwin",
      browserIdleTimeoutMs: 5000,
      now: () => nowMs,
      log: () => undefined,
      isClientWritable: () => true,
      onFrame: () => undefined,
      onState: () => undefined,
      onClosed: () => undefined,
      createEngine: (engineOptions) =>
        new BrowserEngine({
          ...engineOptions,
          attach: {
            target: "ws://127.0.0.1:9222/devtools/browser/attach-idle",
          },
          socketFactory: async () => attachCdp.createSocket(),
        }),
    });
    cleanupFns.push(async () => attachManager.closeAll());

    const attached = await attachManager.open({
      scope: "ws-attach-idle",
      mode: "attach",
      attachPort: 9222,
      url: "https://example.com/attach",
    });
    await attachManager.close({ browserId: attached.browserId });
    expect(attachManager.status().engines).toBe(1);

    nowMs += 6000;
    await attachManager.tick(nowMs, true);
    expect(attachManager.status().engines).toBe(0);
  });
});
