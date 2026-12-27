/*
 * SSH remote browser bridge tests (`apps/host/src/ssh/browsers.ts` -> `TaskBrowsers` /
 * `BrowserNodeRegistry` + `SshHosts` wiring):
 * - Scenario A: SSH Linux workspace defaults to running the browser locally on that Linux dev
 *   machine (`isWorkspaceDefault: true`, forwarding `workspaceRoot` for upload containment,
 *   reaching `127.0.0.1:<devPort>` with `ClearAllForwardings=yes` untouched).
 * - Scenario B Step 1: Agent on Linux `dev` transparently routes `yuki-browser` to an online
 *   SSH Mac node (`MacBook-Pro-96`) supporting both managed Chrome and loopback `--remote-debugging-port`
 *   Chrome attach, without leaking Linux `workspaceRoot` paths to macOS.
 * - Backward compatibility with older remote daemons, offline refusal (never falling back to local),
 *   `RemoteRefusal` translation, oversized-frame auto-ack, SSH `browser.opened` popup adoption,
 *   and automatic `node_disconnected` close notifications.
 * - Full end-to-end test over `RemoteProgram.openSocket` connected to the real bundled
 *   `yuki-remote.cjs` daemon.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_MAX_FRAME_BYTES,
  browserEventTarget,
  type MachineView,
} from "@yuki/client-contracts";
import type { EventFrame } from "@yuki/client-wire-proto";
import {
  BROWSER_OPENED_NOTIFICATION,
  ErrorCode,
  PROTOCOL,
  type BrowserMethodName,
  type Hello,
  type ParamsOf,
  type ReplyOf,
} from "@yuki/remote-protocol";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  attachSshBrowserNodes,
  daemonSupportsBrowser,
  REQUIRED_REMOTE_BROWSER_CAPABILITIES,
  sshBrowserNodeId,
  type SshBrowserHostsPort,
  type SshBrowserProgram,
} from "../src/ssh/browsers";
import type { SshHostRecord } from "../src/ssh/hosts";
import { RemoteProgram, RemoteRefusal } from "../src/ssh/remote";
import { fixed } from "../src/ssh/run";
import { TaskBrowsers } from "../src/tasks/browser";
import type { BrowserWorkspaceBinding } from "../src/tasks/browser-registry";
import type { Owner } from "../src/tasks/task-workspace";
import { Refusal } from "@yuki/host-core/wire";
import {
  remove,
  startDaemon,
  until,
  type Daemon,
} from "../../remote/test/yard";

const VALID_SMALL_JPEG_BASE64 = Buffer.from(
  "ffd8ffe000104a4649460001010000010001ffd9",
  "hex",
).toString("base64");

function makeHostRecord(
  overrides: Partial<SshHostRecord> & {
    id: string;
    machineId: string;
    host: string;
  },
): SshHostRecord {
  return {
    id: overrides.id,
    machineId: overrides.machineId,
    label: overrides.label ?? overrides.host,
    host: overrides.host,
    port: overrides.port ?? 22,
    username: overrides.username ?? "dev",
    identityFile: overrides.identityFile ?? "",
    proxyCommand: overrides.proxyCommand ?? "",
    jumpHost: overrides.jumpHost ?? "",
    configHost: overrides.configHost ?? overrides.host,
    source: overrides.source ?? "ssh-config",
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    lastTest: overrides.lastTest ?? null,
  };
}

type FakeBrowserHandlers = {
  [M in BrowserMethodName]?: (params: ParamsOf<M>) => ReplyOf<M>;
};

function makeFakeProgram(options: {
  platform: string;
  arch: string;
  capabilities?: readonly string[];
  handlers: FakeBrowserHandlers;
}): SshBrowserProgram {
  const hello: Hello = {
    name: "yuki-remote",
    version: "0.1.0",
    protocol: PROTOCOL,
    oar: "0.157.0",
    node: "v24.0.0",
    execPath: "/usr/bin/node",
    bundle: "/tmp/yuki-remote.cjs",
    sha256: "a".repeat(64),
    platform: options.platform,
    arch: options.arch,
    libc: options.platform === "darwin" ? "darwin" : "glibc",
    pid: 1234,
    capabilities: options.capabilities ?? [
      "hello",
      "ping",
      ...REQUIRED_REMOTE_BROWSER_CAPABILITIES,
    ],
    runtimes: [],
    loginShell: {
      status: "captured",
      shell: "/bin/zsh",
      ms: 10,
      timedOut: false,
      pathSegments: 3,
    },
    idleMs: 900_000,
    unattendedMs: 600_000,
    retainBytes: 32 * 1024 * 1024,
    home: "/home/dev",
    own: {},
  };
  return {
    hello,
    request: async <M extends BrowserMethodName>(
      method: M,
      params: ParamsOf<M>,
    ): Promise<ReplyOf<M>> => {
      const handler = options.handlers[method];
      if (handler === undefined) {
        throw new Error(`unexpected fake RPC method: ${method}`);
      }
      await Promise.resolve();
      return handler(params);
    },
  };
}

class FakeHostsPort implements SshBrowserHostsPort {
  readonly #records = new Map<string, SshHostRecord>();
  readonly #programs = new Map<string, SshBrowserProgram | null>();
  readonly #watchers = new Map<
    string,
    Set<(method: string, params: Record<string, unknown>) => void>
  >();
  readonly #changeHandlers = new Set<(machineId: string) => void>();

  public addHost(
    record: SshHostRecord,
    program: SshBrowserProgram | null,
  ): void {
    this.#records.set(record.machineId, record);
    this.#programs.set(record.machineId, program);
  }

  public setProgram(
    machineId: string,
    program: SshBrowserProgram | null,
  ): void {
    this.#programs.set(machineId, program);
    for (const handler of this.#changeHandlers) {
      handler(machineId);
    }
  }

  public emitNotification(
    machineId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    for (const handler of this.#watchers.get(machineId) ?? []) {
      handler(method, params);
    }
  }

  public list(): readonly SshHostRecord[] {
    return [...this.#records.values()];
  }

  public byMachine(machineId: string): SshHostRecord | undefined {
    return this.#records.get(machineId);
  }

  public machineView(
    record: SshHostRecord,
  ): Pick<MachineView, "id" | "name" | "status" | "platform"> {
    const program = this.#programs.get(record.machineId) ?? null;
    return {
      id: record.machineId,
      name: record.label,
      status: program !== null ? "online" : "offline",
      platform:
        program !== null
          ? `${program.hello.platform}-${program.hello.arch}`
          : null,
    };
  }

  public program(machineId: string): SshBrowserProgram | null {
    return this.#programs.get(machineId) ?? null;
  }

  public watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    let set = this.#watchers.get(machineId);
    if (set === undefined) {
      set = new Set();
      this.#watchers.set(machineId, set);
    }
    const targetSet = set;
    targetSet.add(handler);
    return () => {
      targetSet.delete(handler);
    };
  }

  public onChange(handler: (machineId: string) => void): () => void {
    this.#changeHandlers.add(handler);
    return () => {
      this.#changeHandlers.delete(handler);
    };
  }
}

function createFakeChromiumScript(dir: string): string {
  const scriptPath = join(dir, "fake-chromium.mjs");
  const script = `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createServer } from "node:http";

if (process.argv.includes("--version")) {
  process.stdout.write("Chromium 131.0.6778.0\\n");
  process.exit(0);
}

const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
  0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9,
]).toString("base64");

function encodeWsText(text) {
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

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b1 = buffer[offset];
    const b2 = buffer[offset + 1];
    const opcode = b1 & 0x0f;
    const masked = (b2 & 0x80) !== 0;
    let len = b2 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buffer.length) break;
    const payload = Buffer.alloc(len);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      pos += 4;
      for (let i = 0; i < len; i += 1) {
        payload[i] = buffer[pos + i] ^ mask[i % 4];
      }
    } else {
      buffer.copy(payload, 0, pos, pos + len);
    }
    offset = pos + len;
    if (opcode === 0x01) messages.push(payload.toString("utf8"));
  }
  return { messages, rest: buffer.subarray(offset) };
}

let nextTarget = 1;
const server = createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = createHash("sha1")
    .update(String(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\\r\\n" +
      "Upgrade: websocket\\r\\n" +
      "Connection: Upgrade\\r\\n" +
      "Sec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n",
  );
  let buf = Buffer.alloc(0);
  const send = (obj) => {
    if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify(obj)));
  };
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const decoded = decodeWsFrames(buf);
    buf = decoded.rest;
    for (const raw of decoded.messages) {
      const reqObj = JSON.parse(raw);
      const { id, method, params = {}, sessionId } = reqObj;
      let result = {};
      if (method === "Target.createTarget") {
        result = { targetId: "t-" + String(nextTarget++) };
      } else if (method === "Target.attachToTarget") {
        result = { sessionId: "s-" + String(params.targetId) };
      } else if (method === "Target.closeTarget") {
        result = { success: true };
      } else if (method === "Page.getNavigationHistory") {
        result = {
          currentIndex: 0,
          entries: [{ id: 1, url: "http://127.0.0.1:4173/preview", title: "Preview" }],
        };
      } else if (method === "Page.navigate") {
        result = { frameId: "frame-1" };
        setTimeout(() => send({ method: "Page.loadEventFired", sessionId, params: {} }), 5);
      } else if (method === "Page.startScreencast") {
        setTimeout(() => {
          send({
            method: "Page.screencastFrame",
            sessionId,
            params: {
              data: VALID_JPEG,
              sessionId: 1,
              metadata: { deviceWidth: 1280, deviceHeight: 800 },
            },
          });
        }, 10);
      }
      send({ id, result, ...(sessionId ? { sessionId } : {}) });
    }
  });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  process.stderr.write("DevTools listening on ws://127.0.0.1:" + String(port) + "/devtools/browser/fake\\n");
});
process.on("SIGTERM", () => process.exit(0));
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const daemons: Daemon[] = [];
const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) {
    await close();
  }
  for (const d of daemons.splice(0).toReversed()) {
    remove(d);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("attachSshBrowserNodes Scenario A (SSH Linux) and Scenario B (MacBook-Pro-96)", () => {
  it("keeps SSH ClearAllForwardings=yes intact", () => {
    const args = fixed(undefined, undefined, false);
    expect(args).toContain("ClearAllForwardings=yes");
  });

  it("routes Scenario A to SSH Linux with workspaceRoot, Scenario B to MacBook-Pro-96 without leaking Linux path, adopts SSH popups, auto-acks dropped frames, and evicts on disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-bridge-unit-"));
    dirs.push(dir);
    const wire = createWire({ warn: () => undefined });
    const events: EventFrame[] = [];
    wire.attachSink(({ frame }) => {
      if (frame.type === "event") {
        events.push(frame);
      }
    });

    const hosts = new FakeHostsPort();
    const devLinux = makeHostRecord({
      id: "host-linux",
      machineId: "mach-dev-linux",
      label: "dev-linux",
      host: "dev-linux",
      configHost: "dev-linux",
    });
    const macBook = makeHostRecord({
      id: "host-mac",
      machineId: "mach-macbook-96",
      label: "MacBook-Pro-96",
      host: "MacBook-Pro-96",
      configHost: "MacBook-Pro-96",
    });

    const linuxOpenCalls: ParamsOf<"browser.open">[] = [];
    const macOpenCalls: ParamsOf<"browser.open">[] = [];
    const macAckCalls: ParamsOf<"browser.streamAck">[] = [];

    const linuxProgram = makeFakeProgram({
      platform: "linux",
      arch: "x64",
      handlers: {
        "browser.probe": () => ({
          available: true,
          defaultMode: "managed",
          supportedModes: ["managed", "attach"],
          browserVersion: "Chromium 131.0.0.0",
          capabilities: {
            managed: true,
            attach: true,
            headless: true,
            persistentProfiles: true,
            maxTabs: 16,
            maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          },
          activeTabs: 0,
          diagnostics: [],
        }),
        "browser.open": (params) => {
          linuxOpenCalls.push(params);
          return {
            browserId: "tab_linux_1",
            mode: "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 100,
            state: {
              browserId: "tab_linux_1",
              url: params.url ?? "about:blank",
              title: "Local Dev Server",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              control: "idle",
              secretTaint: false,
              consoleErrorCount: 0,
              viewport: { width: 1280, height: 800, dpr: 1 },
              viewerCount: 0,
              updatedAt: 100,
            },
          };
        },
        "browser.close": () => ({ closed: true }),
      },
    });

    const macProgram = makeFakeProgram({
      platform: "darwin",
      arch: "arm64",
      handlers: {
        "browser.probe": () => ({
          available: true,
          defaultMode: "managed",
          supportedModes: ["managed", "attach"],
          browserVersion: "Google Chrome 131.0.0.0",
          capabilities: {
            managed: true,
            attach: true,
            headless: true,
            persistentProfiles: true,
            maxTabs: 16,
            maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          },
          activeTabs: 0,
          diagnostics: [],
        }),
        "browser.open": (params) => {
          macOpenCalls.push(params);
          return {
            browserId: "tab_mac_1",
            mode: params.mode ?? "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 200,
            state: {
              browserId: "tab_mac_1",
              url: params.url ?? "about:blank",
              title: "Mac Chrome",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              control: "idle",
              secretTaint: false,
              consoleErrorCount: 0,
              viewport: { width: 1280, height: 800, dpr: 1 },
              viewerCount: 0,
              updatedAt: 200,
            },
          };
        },
        "browser.streamAttach": (params) => ({
          state: {
            browserId: params.browserId,
            url: "https://internal.corp.example",
            title: "Mac Chrome",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            control: "idle",
            secretTaint: false,
            consoleErrorCount: 0,
            viewport: { width: 1280, height: 800, dpr: 1 },
            viewerCount: 1,
            updatedAt: 201,
          },
          lastSeq: 0,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          ackWindow: 1,
        }),
        "browser.streamAck": (params) => {
          macAckCalls.push(params);
          return { ok: true };
        },
        "browser.close": () => ({ closed: true }),
      },
    });

    hosts.addHost(devLinux, linuxProgram);
    hosts.addHost(macBook, macProgram);

    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner: Owner): Promise<BrowserWorkspaceBinding> => {
          if (owner === "task-linux") {
            return {
              scope: "ws-linux-app",
              path: "/home/dev/app",
              machineId: devLinux.machineId,
              local: false,
            };
          }
          throw new Refusal("no_workspace", "unknown");
        },
      },
      primary: { id: "primary-local", name: "Primary Host" },
      dataDir: dir,
      warn: () => undefined,
      timer: false,
    });
    const offSsh = attachSshBrowserNodes(hosts, browsers);
    closers.push(async () => {
      offSsh();
      await browsers.dispose();
      wire.dispose();
    });

    // Node discovery marks dev-linux as workspace default and lists MacBook-Pro-96 as ready darwin/arm64 node.
    const discovered = await browsers.nodes("task-linux", undefined, false);
    expect(discovered.defaultNodeId).toBe(sshBrowserNodeId(devLinux.machineId));
    expect(
      discovered.nodes.find((n) => n.machineId === macBook.machineId),
    ).toMatchObject({
      nodeId: sshBrowserNodeId(macBook.machineId),
      kind: "ssh",
      label: "MacBook-Pro-96",
      status: "ready",
      isWorkspaceDefault: false,
      platform: "darwin",
      arch: "arm64",
    });

    // Scenario A: default workspace open hits dev-linux directly and forwards workspaceRoot.
    const linuxTab = await browsers.open("task-linux", undefined, {
      url: "http://127.0.0.1:3000",
    });
    expect(linuxTab.browser.browserId).toBe("tab_linux_1");
    expect(linuxTab.browser.machineId).toBe(devLinux.machineId);
    expect(linuxOpenCalls[0]).toMatchObject({
      scope: "ws-linux-app",
      url: "http://127.0.0.1:3000",
      workspaceRoot: "/home/dev/app",
    });

    // Scenario B Step 1: Agent on Linux dev routes to MacBook-Pro-96 in attach mode.
    // Linux workspaceRoot MUST NOT be forwarded to MacBook-Pro-96!
    const macTab = await browsers.open("task-linux", undefined, {
      node: "MacBook-Pro-96",
      mode: "attach",
      attachPort: 9222,
      url: "https://internal.corp.example",
    });
    expect(macTab.browser.browserId).toBe("tab_mac_1");
    expect(macTab.browser.machineId).toBe(macBook.machineId);
    expect(macTab.browser.mode).toBe("attach");
    const firstMacOpen = macOpenCalls[0];
    expect(firstMacOpen).toBeDefined();
    expect(firstMacOpen).toMatchObject({
      scope: "ws-linux-app",
      mode: "attach",
      attachPort: 9222,
      url: "https://internal.corp.example",
    });
    expect(firstMacOpen !== undefined && "workspaceRoot" in firstMacOpen).toBe(
      false,
    );

    // Subscribe viewer and attach stream.
    const macTarget = browserEventTarget("tab_mac_1");
    wire.subscribe(1, macTarget);
    await browsers.attach("task-linux", undefined, {
      browserId: "tab_mac_1",
      viewerId: "v-1",
      viewport: { width: 1280, height: 800, dpr: 1 },
      socketId: 1,
    });
    events.length = 0;

    // Malformed (non-JPEG) frame dropped defensively AND auto-acked so stream doesn't deadlock.
    hosts.emitNotification(macBook.machineId, "browser.frame", {
      browserId: "tab_mac_1",
      viewerId: "v-1",
      seq: 1,
      jpegBase64: "not-a-jpeg",
      width: 1280,
      height: 800,
      timestamp: 1000,
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(events.filter((e) => e.name === "frame")).toHaveLength(0);
    expect(macAckCalls).toContainEqual({
      browserId: "tab_mac_1",
      viewerId: "v-1",
      seq: 1,
    });

    // Valid JPEG frame forwarded.
    hosts.emitNotification(macBook.machineId, "browser.frame", {
      browserId: "tab_mac_1",
      viewerId: "v-1",
      seq: 2,
      jpegBase64: VALID_SMALL_JPEG_BASE64,
      width: 1280,
      height: 800,
      timestamp: 1001,
    });
    expect(events.filter((e) => e.name === "frame")).toHaveLength(1);

    // SSH popup adoption (`browser.opened`) registers the popup tab in the same workspace!
    hosts.emitNotification(macBook.machineId, BROWSER_OPENED_NOTIFICATION, {
      browserId: "tab_mac_popup",
      scope: "ws-linux-app",
      mode: "attach",
      profile: { kind: "named", name: "default" },
      startedAt: 250,
      state: {
        browserId: "tab_mac_popup",
        url: "https://internal.corp.example/oauth",
        title: "OAuth Popup",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        control: "idle",
        secretTaint: false,
        consoleErrorCount: 0,
        viewport: { width: 1280, height: 800, dpr: 1 },
        viewerCount: 0,
        updatedAt: 250,
      },
    });
    const afterPopup = await browsers.list("task-linux", undefined);
    expect(afterPopup.browsers.map((b) => b.browserId)).toContain(
      "tab_mac_popup",
    );

    hosts.addHost({ ...macBook, label: "Renamed Mac" }, macProgram);
    hosts.setProgram(macBook.machineId, macProgram);
    const afterRename = await browsers.list("task-linux", undefined);
    expect(
      afterRename.browsers.filter((b) => b.nodeLabel === "Renamed Mac"),
    ).toHaveLength(2);
    expect(
      browsers.registry.get(sshBrowserNodeId(macBook.machineId))?.aliases,
    ).toContain("Renamed Mac");

    // When MacBook-Pro-96 disconnects, tracked tabs emit `node_disconnected` close events.
    hosts.setProgram(macBook.machineId, null);
    expect(
      events.some(
        (e) =>
          e.target === macTarget &&
          e.name === "closed" &&
          typeof e.data === "object" &&
          e.data !== null &&
          "reason" in e.data &&
          e.data.reason === "node_disconnected",
      ),
    ).toBe(true);
    const remaining = await browsers.list("task-linux", undefined);
    expect(remaining.browsers.map((b) => b.browserId)).toEqual(["tab_linux_1"]);
  });

  it("handles older daemons without browser capabilities, offline refusal, and RemoteRefusal translation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-bridge-compat-"));
    dirs.push(dir);
    const wire = createWire({ warn: () => undefined });
    const hosts = new FakeHostsPort();

    const oldHost = makeHostRecord({
      id: "host-old",
      machineId: "mach-old",
      host: "old-box",
    });
    const offlineHost = makeHostRecord({
      id: "host-off",
      machineId: "mach-off",
      host: "offline-mac",
    });
    const busyHost = makeHostRecord({
      id: "host-busy",
      machineId: "mach-busy",
      host: "busy-mac",
    });

    const oldProgram = makeFakeProgram({
      platform: "linux",
      arch: "x64",
      capabilities: ["hello", "ping"],
      handlers: {},
    });
    expect(daemonSupportsBrowser(oldProgram.hello)).toBe(false);

    const busyProgram = makeFakeProgram({
      platform: "darwin",
      arch: "arm64",
      handlers: {
        "browser.open": () => {
          throw new RemoteRefusal(
            ErrorCode.browser_limit_reached,
            "max tabs reached",
          );
        },
      },
    });

    hosts.addHost(oldHost, oldProgram);
    hosts.addHost(offlineHost, null);
    hosts.addHost(busyHost, busyProgram);

    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner: Owner): Promise<BrowserWorkspaceBinding> => {
          const id = typeof owner === "string" ? owner : owner.conversationId;
          return {
            scope: `scope:${id}`,
            path: "/home/dev/repo",
            machineId: id,
            local: false,
          };
        },
      },
      primary: { id: "primary-local", name: "Primary Host" },
      dataDir: dir,
      warn: () => undefined,
      timer: false,
    });
    const offSsh = attachSshBrowserNodes(hosts, browsers);
    closers.push(async () => {
      offSsh();
      await browsers.dispose();
      wire.dispose();
    });

    // Old daemon and offline host are NOT registered (never silently fall back to local host!).
    await expect(
      browsers.open("mach-old", undefined, {}),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });

    await expect(
      browsers.open("mach-off", undefined, {}),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });

    // RemoteRefusal code is translated cleanly to `browser_limit_reached`.
    await expect(
      browsers.open("mach-busy", undefined, {}),
    ).rejects.toMatchObject({ problem: { code: "browser_limit_reached" } });
  });

  it("drives a real bundled yuki-remote.cjs daemon end-to-end through RemoteProgram + attachSshBrowserNodes + TaskBrowsers", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "yuki-ssh-browsers-e2e-"));
    dirs.push(fixtureDir);
    const fakeChrome = createFakeChromiumScript(fixtureDir);

    const one = await startDaemon({
      env: { YUKI_CHROME_PATH: fakeChrome },
    });
    daemons.push(one);

    const socket = createConnection(one.paths.socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => {
        resolve();
      });
      socket.once("error", reject);
    });
    const program = await RemoteProgram.openSocket(socket);
    closers.push(() => {
      program.close();
    });

    const hosts = new FakeHostsPort();
    const remoteNode = makeHostRecord({
      id: "host-e2e",
      machineId: "mach-macbook-e2e",
      label: "MacBook-Pro-96",
      host: "MacBook-Pro-96",
      configHost: "MacBook-Pro-96",
    });
    hosts.addHost(remoteNode, program);
    for (const method of [
      "browser.frame",
      "browser.state",
      "browser.selectPopup",
      "browser.download",
      "browser.closed",
      BROWSER_OPENED_NOTIFICATION,
    ]) {
      program.on(method, (params) => {
        hosts.emitNotification(remoteNode.machineId, method, params);
      });
    }

    const wire = createWire({ warn: () => undefined });
    const events: EventFrame[] = [];
    wire.attachSink(({ frame }) => {
      if (frame.type === "event") {
        events.push(frame);
      }
    });
    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (): Promise<BrowserWorkspaceBinding> => ({
          scope: "ws-e2e",
          path: "/home/dev/e2e",
          machineId: remoteNode.machineId,
          local: false,
        }),
      },
      primary: { id: "primary-local", name: "Primary Host" },
      dataDir: fixtureDir,
      warn: () => undefined,
      timer: false,
    });
    const offSsh = attachSshBrowserNodes(hosts, browsers);
    closers.push(async () => {
      offSsh();
      await browsers.dispose();
      wire.dispose();
    });

    const discovered = await browsers.nodes("task-e2e", undefined, true);
    const macView = discovered.nodes.find(
      (n) => n.machineId === remoteNode.machineId,
    );
    expect(macView).toBeDefined();
    expect(macView?.status).toBe("ready");
    expect(macView?.browserVersion).toContain("131.0.6778.0");

    const opened = await browsers.open("task-e2e", undefined, {
      node: "MacBook-Pro-96",
      url: "http://127.0.0.1:4173/preview",
    });
    expect(opened.browser.nodeLabel).toBe("MacBook-Pro-96");
    expect(opened.browser.url).toBe("http://127.0.0.1:4173/preview");

    const target = browserEventTarget(opened.browser.browserId);
    wire.subscribe(10, target);
    const attached = await browsers.attach("task-e2e", undefined, {
      browserId: opened.browser.browserId,
      viewerId: "viewer-e2e",
      viewport: { width: 1280, height: 800, dpr: 1 },
      socketId: 10,
    });
    expect(attached.ackWindow).toBe(1);

    await until(
      () => events.some((e) => e.target === target && e.name === "frame"),
      "browser.frame over RemoteProgram",
    );
    const frameEvent = events.find(
      (e) => e.target === target && e.name === "frame",
    );
    expect(frameEvent).toBeDefined();
    if (
      frameEvent !== undefined &&
      typeof frameEvent.data === "object" &&
      frameEvent.data !== null &&
      "seq" in frameEvent.data &&
      typeof frameEvent.data.seq === "number"
    ) {
      const ack = await browsers.frameAck(
        "task-e2e",
        undefined,
        opened.browser.browserId,
        "viewer-e2e",
        frameEvent.data.seq,
      );
      expect(ack.ok).toBe(true);
    }

    const detached = await browsers.detach(
      "task-e2e",
      undefined,
      opened.browser.browserId,
      "viewer-e2e",
    );
    expect(detached.detached).toBe(true);

    const closed = await browsers.close(
      "task-e2e",
      undefined,
      opened.browser.browserId,
      "user_closed",
    );
    expect(closed.closed).toBe(true);
    await until(
      () => events.some((e) => e.target === target && e.name === "closed"),
      "browser.closed event",
    );
  }, 30_000);
});
