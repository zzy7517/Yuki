/*
 * SSH remote browser proxy adapter tests (`apps/host/src/ssh/browsers.ts` + `SshHosts` wiring):
 * - Scenario A: SSH Linux workspace defaults to running the browser locally on that Linux dev
 *   machine (`isWorkspaceDefault: true`, forwarding `workspaceRoot` for upload containment,
 *   reaching `127.0.0.1:<devPort>` with `ClearAllForwardings=yes` untouched).
 * - Scenario B Step 1: Agent on Linux `dev` transparently routes `yuki-browser` to an online
 *   SSH Mac node (`MacBook-Pro-96`) supporting both managed Chrome and loopback `--remote-debugging-port`
 *   Chrome attach, without leaking Linux `workspaceRoot` paths to macOS.
 * - Backward compatibility with older remote daemons, offline refusal (never falling back to local),
 *   defensive frame validation, and automatic `node_disconnected` close notifications.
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
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import { ErrorCode, PROTOCOL, type Hello } from "@yuki/remote/protocol";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "../src/pipe/wire-service";
import {
  daemonSupportsBrowser,
  REQUIRED_REMOTE_BROWSER_CAPABILITIES,
  SshBrowsers,
  sshBrowserNodeId,
  type SshBrowserHostsPort,
} from "../src/ssh/browsers";
import { SshHosts, type SshHostRecord } from "../src/ssh/hosts";
import { Store } from "../src/store";
import { RemoteProgram, RemoteRefusal } from "../src/ssh/remote";
import { fixed } from "../src/ssh/run";
import {
  remove,
  startDaemon,
  until,
  type Daemon,
} from "../../remote/test/yard";

const VALID_SMALL_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9,
]).toString("base64");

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

function makeFakeProgram(options: {
  platform: string;
  arch: string;
  capabilities?: readonly string[];
  onRequest: (method: string, params: Record<string, unknown>) => unknown;
}): RemoteProgram {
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
  const fake = {
    hello,
    async request(method: string, params: Record<string, unknown>) {
      return options.onRequest(method, params);
    },
  };
  return fake as unknown as RemoteProgram;
}

class FakeHostsPort implements SshBrowserHostsPort {
  readonly #records = new Map<string, SshHostRecord>();
  readonly #programs = new Map<string, RemoteProgram | null>();
  readonly #watchers = new Map<
    string,
    Set<(method: string, params: Record<string, unknown>) => void>
  >();
  readonly #changeHandlers = new Set<(machineId: string) => void>();

  public addHost(record: SshHostRecord, program: RemoteProgram | null): void {
    this.#records.set(record.machineId, record);
    this.#programs.set(record.machineId, program);
  }

  public setProgram(machineId: string, program: RemoteProgram | null): void {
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

  public machineView(record: SshHostRecord) {
    const program = this.#programs.get(record.machineId) ?? null;
    return {
      id: record.machineId,
      name: record.label || record.host,
      status: program !== null ? ("online" as const) : ("offline" as const),
      platform:
        program !== null
          ? `${program.hello.platform}-${program.hello.arch}`
          : null,
    };
  }

  public program(machineId: string): RemoteProgram | null {
    return this.#programs.get(machineId) ?? null;
  }

  public watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    const set = this.#watchers.get(machineId) ?? new Set();
    set.add(handler);
    this.#watchers.set(machineId, set);
    return () => set.delete(handler);
  }

  public onChange(handler: (machineId: string) => void): () => void {
    this.#changeHandlers.add(handler);
    return () => this.#changeHandlers.delete(handler);
  }
}

function createFakeChromiumScript(dir: string): string {
  const scriptPath = join(dir, "fake-chrome.mjs");
  const script = `#!${process.execPath}
import { createHash } from "node:crypto";
import { createServer } from "node:http";

if (process.argv.includes("--version")) {
  process.stdout.write("Google Chrome 131.0.6778.0\\n");
  process.exit(0);
}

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
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (len === 126) {
      if (cursor + 2 > buf.length) break;
      len = buf.readUInt16BE(cursor);
      cursor += 2;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + len > buf.length) break;
    const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buf.subarray(cursor, cursor + len));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    offset = cursor + len;
    if (opcode === 0x01) messages.push(payload.toString("utf8"));
  }
  return { messages, rest: buf.subarray(offset) };
}

let t = 0;
let url = "about:blank";
const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1")
    .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const d = decodeWs(pending);
    pending = Buffer.from(d.rest);
    for (const raw of d.messages) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === "Target.createTarget") { t += 1; result = { targetId: "t-" + t }; }
      else if (msg.method === "Target.attachToTarget") { result = { sessionId: "s-" + t }; }
      else if (msg.method === "Page.getFrameTree") { result = { frameTree: { frame: { id: "f-1", url } } }; }
      else if (msg.method === "Page.getNavigationHistory") { result = { currentIndex: 0, entries: [{ id: 1, url, title: "SSH Remote Tab" }] }; }
      else if (msg.method === "Page.navigate") {
        url = String(msg.params?.url ?? "about:blank");
        result = { frameId: "f-1", loaderId: "l-" + Date.now() };
        queueMicrotask(() => {
          if (!socket.destroyed) socket.write(encodeWs(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: msg.sessionId })));
        });
      }
      else if (msg.method === "Page.startScreencast") {
        queueMicrotask(() => {
          if (!socket.destroyed) {
            socket.write(encodeWs(JSON.stringify({
              method: "Page.screencastFrame",
              sessionId: msg.sessionId,
              params: { data: validJpeg, sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
            })));
          }
        });
      }
      else if (msg.method === "Browser.close") {
        socket.write(encodeWs(JSON.stringify({ id: msg.id, result: {} })));
        setTimeout(() => process.exit(0), 20);
        return;
      }
      if (!socket.destroyed) socket.write(encodeWs(JSON.stringify({ id: msg.id, result })));
    }
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stderr.write("DevTools listening on ws://127.0.0.1:" + server.address().port + "/devtools/browser/ssh\\n");
});
process.on("SIGTERM", () => process.exit(0));
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const daemons: Daemon[] = [];
const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close();
  }
  for (const daemon of daemons.splice(0)) {
    await daemon.stop("SIGKILL");
    remove(daemon);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SshBrowsers Scenario A (SSH Linux) and Scenario B (MacBook-Pro-96)", () => {
  it("keeps SSH ClearAllForwardings=yes intact", () => {
    const args = fixed(undefined, undefined, false);
    expect(args).toContain("ClearAllForwardings=yes");
  });

  it("routes Scenario A workspace browser to the SSH Linux machine with workspaceRoot and Scenario B to MacBook-Pro-96 without leaking Linux workspaceRoot", async () => {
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

    const linuxOpenCalls: Record<string, unknown>[] = [];
    const macOpenCalls: Record<string, unknown>[] = [];

    const linuxProgram = makeFakeProgram({
      platform: "linux",
      arch: "x64",
      onRequest: (method, params) => {
        if (method === "browser.probe") {
          return {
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
          };
        }
        if (method === "browser.open") {
          linuxOpenCalls.push(params);
          return {
            browserId: "tab_linux_1",
            mode: "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 100,
            state: {
              browserId: "tab_linux_1",
              url: String(params.url ?? "about:blank"),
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
        }
        return {};
      },
    });

    const macProgram = makeFakeProgram({
      platform: "darwin",
      arch: "arm64",
      onRequest: (method, params) => {
        if (method === "browser.probe") {
          return {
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
          };
        }
        if (method === "browser.open") {
          macOpenCalls.push(params);
          return {
            browserId: "tab_mac_1",
            mode: params.mode ?? "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 200,
            state: {
              browserId: "tab_mac_1",
              url: String(params.url ?? "about:blank"),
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
        }
        return {};
      },
    });

    hosts.addHost(devLinux, linuxProgram);
    hosts.addHost(macBook, macProgram);

    const browsers = new SshBrowsers(hosts);
    closers.push(() => browsers.dispose());

    // Node discovery marks dev-linux as workspace default and lists MacBook-Pro-96 as ready darwin/arm64 node.
    const nodes = await browsers.listNodes({
      workspaceMachineId: devLinux.machineId,
    });
    expect(nodes).toHaveLength(2);
    const linuxNode = nodes.find((n) => n.machineId === devLinux.machineId);
    const macNode = nodes.find((n) => n.machineId === macBook.machineId);
    expect(linuxNode).toMatchObject({
      nodeId: sshBrowserNodeId(devLinux.machineId),
      kind: "ssh",
      status: "ready",
      isWorkspaceDefault: true,
      platform: "linux",
      arch: "x64",
    });
    expect(macNode).toMatchObject({
      nodeId: sshBrowserNodeId(macBook.machineId),
      kind: "ssh",
      label: "MacBook-Pro-96",
      status: "ready",
      isWorkspaceDefault: false,
      platform: "darwin",
      arch: "arm64",
    });

    // Scenario A: default workspace open hits dev-linux directly and forwards workspaceRoot.
    const linuxTab = await browsers.open({
      scope: "ws-linux-app",
      workspaceMachineId: devLinux.machineId,
      workspaceRoot: "/home/dev/app",
      url: "http://127.0.0.1:3000",
    });
    expect(linuxTab.browserId).toBe("tab_linux_1");
    expect(linuxTab.machineId).toBe(devLinux.machineId);
    expect(linuxOpenCalls[0]).toMatchObject({
      scope: "ws-linux-app",
      url: "http://127.0.0.1:3000",
      workspaceRoot: "/home/dev/app",
    });

    // Scenario B Step 1: Agent on Linux dev routes to MacBook-Pro-96 in attach mode.
    // Linux workspaceRoot MUST NOT be forwarded to MacBook-Pro-96!
    const macTab = await browsers.open({
      scope: "ws-linux-app",
      node: "MacBook-Pro-96",
      workspaceMachineId: devLinux.machineId,
      workspaceRoot: "/home/dev/app",
      mode: "attach",
      attachPort: 9222,
      url: "https://internal.corp.example",
    });
    expect(macTab.browserId).toBe("tab_mac_1");
    expect(macTab.machineId).toBe(macBook.machineId);
    expect(macTab.mode).toBe("attach");
    expect(macOpenCalls[0]).toMatchObject({
      scope: "ws-linux-app",
      mode: "attach",
      attachPort: 9222,
      url: "https://internal.corp.example",
    });
    expect("workspaceRoot" in macOpenCalls[0]!).toBe(false);

    // Events & disconnect handling: malformed frames dropped, valid frames forwarded, disconnect closes tabs.
    const events: WorkspaceBrowserEvent[] = [];
    browsers.onEvent((event) => events.push(event));

    // Malformed (non-JPEG) frame dropped defensively.
    hosts.emitNotification(macBook.machineId, "browser.frame", {
      browserId: "tab_mac_1",
      viewerId: "v-1",
      seq: 1,
      jpegBase64: "not-a-jpeg",
      width: 1280,
      height: 800,
      timestamp: 1000,
    });
    expect(events).toHaveLength(0);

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
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "frame",
      browserId: "tab_mac_1",
      seq: 2,
    });

    // When MacBook-Pro-96 disconnects, tracked tabs emit `node_disconnected` close events.
    hosts.setProgram(macBook.machineId, null);
    expect(events.at(-1)).toMatchObject({
      kind: "closed",
      browserId: "tab_mac_1",
      reason: "node_disconnected",
    });
    expect(browsers.machineIdOf("tab_mac_1")).toBeUndefined();
  });

  it("handles older daemons without browser capabilities, offline refusal, and RemoteRefusal translation", async () => {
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
      onRequest: () => ({}),
    });
    expect(daemonSupportsBrowser(oldProgram.hello)).toBe(false);

    const busyProgram = makeFakeProgram({
      platform: "darwin",
      arch: "arm64",
      onRequest: (method) => {
        if (method === "browser.open") {
          throw new RemoteRefusal(
            ErrorCode.browser_limit_reached,
            "max tabs reached",
          );
        }
        return {};
      },
    });

    hosts.addHost(oldHost, oldProgram);
    hosts.addHost(offlineHost, null);
    hosts.addHost(busyHost, busyProgram);

    const browsers = new SshBrowsers(hosts);
    closers.push(() => browsers.dispose());

    const nodes = await browsers.listNodes();
    expect(nodes.find((n) => n.machineId === "mach-old")).toMatchObject({
      status: "unavailable",
    });
    expect(nodes.find((n) => n.machineId === "mach-off")).toMatchObject({
      status: "offline",
    });

    await expect(
      browsers.open({ scope: "s", machineId: "mach-old" }),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });

    await expect(
      browsers.open({ scope: "s", machineId: "mach-off" }),
    ).rejects.toMatchObject({ problem: { code: "machine_offline" } });

    await expect(
      browsers.open({ scope: "s", machineId: "mach-busy" }),
    ).rejects.toMatchObject({ problem: { code: "browser_limit_reached" } });
  });

  it("drives a real bundled yuki-remote.cjs daemon end-to-end through RemoteProgram + SshBrowsers", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "yuki-ssh-browsers-e2e-"));
    dirs.push(fixtureDir);
    const fakeChrome = createFakeChromiumScript(fixtureDir);

    const one = await startDaemon({
      env: { YUKI_CHROME_PATH: fakeChrome },
    });
    daemons.push(one);

    const socket = createConnection(one.paths.socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const program = await RemoteProgram.openSocket(socket);
    closers.push(() => program.close());

    const hosts = new FakeHostsPort();
    const remoteNode = makeHostRecord({
      id: "host-e2e",
      machineId: "mach-macbook-e2e",
      label: "MacBook-Pro-96",
      host: "MacBook-Pro-96",
      configHost: "MacBook-Pro-96",
    });
    hosts.addHost(remoteNode, program);
    for (const method of ["browser.frame", "browser.state", "browser.closed"]) {
      program.on(method, (params) => {
        hosts.emitNotification(remoteNode.machineId, method, params);
      });
    }

    const browsers = new SshBrowsers(hosts);
    closers.push(() => browsers.dispose());

    const events: WorkspaceBrowserEvent[] = [];
    browsers.onEvent((event) => events.push(event));

    const nodes = await browsers.listNodes();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.status).toBe("ready");
    expect(nodes[0]!.browserVersion).toContain("131.0.6778.0");

    const tab = await browsers.open({
      scope: "ws-e2e",
      node: "MacBook-Pro-96",
      url: "http://127.0.0.1:4173/preview",
    });
    expect(tab.nodeLabel).toBe("MacBook-Pro-96");
    expect(tab.url).toBe("http://127.0.0.1:4173/preview");

    const attached = await browsers.streamAttach(tab.browserId, {
      viewerId: "viewer-e2e",
      viewport: { width: 1280, height: 800, dpr: 1 },
    });
    expect(attached.ackWindow).toBe(1);

    await until(
      () => events.some((e) => e.kind === "frame"),
      "browser.frame over RemoteProgram",
    );
    const frameEvent = events.find((e) => e.kind === "frame");
    expect(frameEvent).toBeDefined();
    if (frameEvent !== undefined && frameEvent.kind === "frame") {
      const ack = await browsers.streamAck(
        tab.browserId,
        "viewer-e2e",
        frameEvent.seq,
      );
      expect(ack.ok).toBe(true);
    }

    const detached = await browsers.streamDetach(tab.browserId, "viewer-e2e");
    expect(detached.detached).toBe(true);

    const closed = await browsers.close(tab.browserId, "user_closed");
    expect(closed.closed).toBe(true);
    await until(
      () =>
        events.some(
          (e) => e.kind === "closed" && e.browserId === tab.browserId,
        ),
      "browser.closed event",
    );
  }, 30_000);

  it("wires SshHosts.browsers() cleanly against real SQLite SshHosts records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-hosts-browsers-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "host.sqlite"));
    const migrations = loadMigrations(
      join(import.meta.dirname, "..", "src", "migrations"),
    );
    applyMigrations(db, migrations);
    const store = new Store(db);
    const wire = createWire({ warn: () => undefined });
    const hosts = new SshHosts(store, {
      wire,
      dataDir: dir,
      configDir: join(dir, "empty-ssh"),
      warn: () => undefined,
    });
    closers.push(() => {
      hosts.dispose();
      db.close();
    });

    const addedMac = hosts.add({
      label: "MacBook-Pro-96",
      host: "macbook-pro-96.local",
      username: "alice",
    }).record;
    const addedLinux = hosts.add({
      label: "dev-linux",
      host: "dev.internal",
      username: "dev",
    }).record;

    const first = hosts.browsers();
    expect(hosts.browsers()).toBe(first);

    expect(
      first.resolveTarget({ workspaceMachineId: addedLinux.machineId }),
    ).toMatchObject({
      machineId: addedLinux.machineId,
      nodeId: sshBrowserNodeId(addedLinux.machineId),
      isWorkspaceDefault: true,
    });
    expect(
      first.resolveTarget({
        node: "MacBook-Pro-96",
        workspaceMachineId: addedLinux.machineId,
      }),
    ).toMatchObject({
      machineId: addedMac.machineId,
      nodeId: sshBrowserNodeId(addedMac.machineId),
      isWorkspaceDefault: false,
    });

    const nodes = await first.listNodes({
      workspaceMachineId: addedLinux.machineId,
    });
    expect(nodes).toHaveLength(2);
    expect(
      nodes.find((n) => n.machineId === addedLinux.machineId),
    ).toMatchObject({
      status: "offline",
      isWorkspaceDefault: true,
    });
    expect(nodes.find((n) => n.machineId === addedMac.machineId)).toMatchObject(
      {
        label: "MacBook-Pro-96",
        status: "offline",
        isWorkspaceDefault: false,
      },
    );
  });
});
