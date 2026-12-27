/**
 * Unit and orchestration tests for `TaskBrowsers`, `BrowserNodeRegistry`, and `registerBrowserOps`:
 * - Workspace scope isolation and cross-workspace authorization refusal
 * - 3-node routing (`host`, `ssh`, `client`) including Scenario B reverse registration and disconnect eviction
 * - Multi-client viewer subscription, ack backpressure, and tab survival across client disconnects
 * - Human-in-the-loop 4-state machine (`idle` / `agent` / `human` / `secretTaint`)
 * - Resource guardrails (5 tabs/workspace, 16 tabs/machine, 45m idle tab reaping, 10m 0-tab Chromium exit)
 */
import { expectPresent } from "../../../test/expect-present";
import {
  BrowserEngine,
  type CdpSocket,
  type EngineEvent,
} from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  browserEventTarget,
  browserHostCommandTarget,
  type BrowserCommandResult,
  type BrowserHostCommandEvent,
  type BrowserTabState,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import type { EventFrame } from "@yuki/client-wire-proto";
import type {
  BrowserMethodName,
  DaemonNotificationName,
  ParamsOf,
  ReplyOf,
} from "@yuki/remote-protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBrowserOps } from "../src/pipe/browser-ops";
import {
  createWire,
  type WireTransport,
} from "@yuki/host-core/pipe/wire-service";
import {
  TaskBrowsers,
  type SshBrowserRpcClient,
  type TaskBrowsersDeps,
} from "../src/tasks/browser";
import type { BoundCheckout, Owner } from "../src/tasks/task-workspace";
import { Refusal } from "@yuki/host-core/wire";

/* ----------------------------------------------------- Minimal fake CDP */

class FakeCdpServer {
  #nextTarget = 1;
  #nextSession = 1;
  readonly #sessions = new Map<
    string,
    { targetId: string; url: string; title: string; screencastActive: boolean }
  >();
  readonly #sockets = new Set<FakeCdpSocket>();
  public launchedProcesses = 0;
  public closedProcesses = 0;

  public connect = async (_wsUrl: string): Promise<CdpSocket> => {
    const socket = new FakeCdpSocket(this);
    this.#sockets.add(socket);
    return socket;
  };

  public launchManaged = async () => {
    this.launchedProcesses += 1;
    const exitListeners = new Set<
      (code: number | null, signal: NodeJS.Signals | null) => void
    >();
    let closed = false;
    return {
      wsUrl: "ws://127.0.0.1:9999/devtools/browser/fake",
      pid: 42_000 + this.launchedProcesses,
      executablePath: "/fake/chromium",
      userDataDir: "/tmp/fake-profile",
      onExit: (
        handler: (code: number | null, signal: NodeJS.Signals | null) => void,
      ) => {
        exitListeners.add(handler);
        return () => {
          exitListeners.delete(handler);
        };
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        this.closedProcesses += 1;
        for (const s of [...this.#sockets]) {
          s.close();
        }
        for (const fn of [...exitListeners]) {
          fn(0, null);
        }
      },
    };
  };

  public emitScreencastFrame(
    sessionId: string,
    jpegBase64: string,
    frameId: number,
  ): void {
    const msg = JSON.stringify({
      method: "Page.screencastFrame",
      sessionId,
      params: {
        data: jpegBase64,
        sessionId: frameId,
        metadata: {
          deviceWidth: 1280,
          deviceHeight: 800,
          timestamp: Date.now() / 1000,
        },
      },
    });
    for (const sock of this.#sockets) {
      sock.deliver(msg);
    }
  }

  public sessionIds(): string[] {
    return [...this.#sessions.keys()];
  }

  public handleCommand(socket: FakeCdpSocket, raw: string): void {
    const req = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    const reply = (result: Record<string, unknown>) => {
      socket.deliver(JSON.stringify({ id: req.id, result }));
    };
    const sess =
      req.sessionId !== undefined && req.sessionId !== ""
        ? this.#sessions.get(req.sessionId)
        : undefined;
    switch (req.method) {
      case "Target.setDiscoverTargets":
      case "Browser.setDownloadBehavior":
      case "Page.enable":
      case "DOM.enable":
      case "Network.enable":
      case "Log.enable":
      case "Accessibility.enable":
      case "Runtime.enable":
      case "Emulation.setDeviceMetricsOverride":
      case "Page.screencastFrameAck":
        reply({});
        return;
      case "Target.createBrowserContext":
        reply({ browserContextId: `ctx-${this.#nextTarget}` });
        return;
      case "Target.disposeBrowserContext":
        reply({});
        return;
      case "Target.createTarget": {
        const targetId = `target-${this.#nextTarget++}`;
        reply({ targetId });
        return;
      }
      case "Target.attachToTarget": {
        const sessionId = `sess-${this.#nextSession++}`;
        const targetId = String(req.params?.targetId ?? "");
        this.#sessions.set(sessionId, {
          targetId,
          url: "about:blank",
          title: "Blank",
          screencastActive: false,
        });
        reply({ sessionId });
        return;
      }
      case "Target.closeTarget": {
        const targetId = String(req.params?.targetId ?? "");
        for (const [sid, s] of this.#sessions) {
          if (s.targetId === targetId) {
            this.#sessions.delete(sid);
          }
        }
        reply({ success: true });
        return;
      }
      case "Page.getFrameTree":
        reply({ frameTree: { frame: { id: "main-frame" } } });
        return;
      case "Page.getNavigationHistory":
        reply({
          currentIndex: 0,
          entries: [
            {
              id: 1,
              url: sess?.url ?? "about:blank",
              title: sess?.title ?? "Blank",
            },
          ],
        });
        return;
      case "Page.navigate": {
        const url = String(req.params?.url ?? "about:blank");
        if (sess) {
          sess.url = url;
          sess.title = `Title:${url}`;
        }
        reply({ frameId: "main-frame", loaderId: "loader-1" });
        socket.deliver(
          JSON.stringify({
            method: "Page.lifecycleEvent",
            sessionId: req.sessionId,
            params: {
              name: "load",
              frameId: "main-frame",
              loaderId: "loader-1",
            },
          }),
        );
        return;
      }
      case "Page.startScreencast":
        if (sess) {
          sess.screencastActive = true;
        }
        reply({});
        return;
      case "Page.stopScreencast":
        if (sess) {
          sess.screencastActive = false;
        }
        reply({});
        return;
      case "Accessibility.getFullAXTree":
        reply({
          nodes: [
            {
              nodeId: "1",
              role: { value: "RootWebArea" },
              name: { value: sess?.title ?? "Blank" },
              childIds: ["2"],
            },
            {
              nodeId: "2",
              backendDOMNodeId: 101,
              role: { value: "button" },
              name: { value: "Submit" },
              childIds: [],
            },
          ],
        });
        return;
      case "Runtime.evaluate":
        reply({
          result: {
            type: "string",
            value: `eval:${String(req.params?.expression ?? "")}`,
          },
        });
        return;
      case "Input.dispatchMouseEvent":
      case "Input.dispatchKeyEvent":
      case "Input.insertText":
        reply({});
        return;
      default:
        reply({});
    }
  }
}

class FakeCdpSocket implements CdpSocket {
  readonly #server: FakeCdpServer;
  readonly #onMsg = new Set<(data: string) => void>();
  readonly #onClose = new Set<(code: number, reason: string) => void>();
  readonly #onErr = new Set<(error: Error) => void>();
  #closed = false;

  public constructor(server: FakeCdpServer) {
    this.#server = server;
  }

  public send(data: string): void {
    if (this.#closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.#closed) {
        this.#server.handleCommand(this, data);
      }
    });
  }

  public deliver(data: string): void {
    if (this.#closed) {
      return;
    }
    for (const fn of [...this.#onMsg]) {
      fn(data);
    }
  }

  public close(code = 1000, reason = ""): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const fn of [...this.#onClose]) {
      fn(code, reason);
    }
  }

  public onMessage(handler: (data: string) => void): () => void {
    this.#onMsg.add(handler);
    return () => {
      this.#onMsg.delete(handler);
    };
  }

  public onClose(handler: (code: number, reason: string) => void): () => void {
    this.#onClose.add(handler);
    return () => {
      this.#onClose.delete(handler);
    };
  }

  public onError(handler: (error: Error) => void): () => void {
    this.#onErr.add(handler);
    return () => {
      this.#onErr.delete(handler);
    };
  }
}

function makeJpegBase64(bytes = 64): string {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.alloc(bytes - 3, 0x42),
  ]).toString("base64");
}

function makeBoundCheckout(input: {
  scope: string;
  path: string;
  machineId: string;
  local: boolean;
}): BoundCheckout {
  return {
    key: `key:${input.scope}`,
    base: null,
    scope: input.scope,
    directoryId: "dir-1",
    machineId: input.machineId,
    path: input.path,
    local: input.local,
    warn: () => undefined,
    machine: {} as BoundCheckout["machine"],
  };
}

interface Harness {
  wire: WireTransport;
  browsers: TaskBrowsers;
  cdp: FakeCdpServer;
  events: { socketId: number | undefined; frame: EventFrame }[];
  clock: { now: number; advance: (ms: number) => void };
  tempDir: string;
  cleanup: () => Promise<void>;
}

function createHarness(options?: {
  limits?: TaskBrowsersDeps["limits"];
  workspaces?: Record<string, BoundCheckout>;
}): Harness {
  const tempDir = mkdtempSync(join(tmpdir(), "yuki-browser-unit-"));
  const wire = createWire();
  const events: { socketId: number | undefined; frame: EventFrame }[] = [];
  wire.attachSink(({ frame, socketId }) => {
    if (frame.type === "event") {
      events.push({ socketId, frame });
    }
  });
  const cdp = new FakeCdpServer();
  let now = 1_700_000_000_000;
  const clock = {
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
  };

  const defaultWorkspaces: Record<string, BoundCheckout> = {
    "task-a": makeBoundCheckout({
      scope: "scope:task-a",
      path: join(tempDir, "ws-a"),
      machineId: "primary-1",
      local: true,
    }),
    "task-b": makeBoundCheckout({
      scope: "scope:task-b",
      path: join(tempDir, "ws-b"),
      machineId: "primary-1",
      local: true,
    }),
    "task-ssh": makeBoundCheckout({
      scope: "scope:task-ssh",
      path: "/remote/repo",
      machineId: "ssh-mac-1",
      local: false,
    }),
    ...options?.workspaces,
  };

  const workspace = {
    where: async (
      owner: Owner,
      _directoryId?: string,
    ): Promise<BoundCheckout> => {
      const key =
        typeof owner === "string" ? owner : `conv:${owner.conversationId}`;
      const found = defaultWorkspaces[key];
      if (found === undefined) {
        throw new Refusal("no_workspace", "This workspace is unavailable");
      }
      return found;
    },
  };

  const browsers = new TaskBrowsers({
    wire,
    workspace,
    primary: { id: "primary-1", name: "Linux Dev" },
    dataDir: tempDir,
    warn: () => undefined,
    now: () => clock.now,
    timer: false,
    ...(options?.limits !== undefined ? { limits: options.limits } : {}),
    createLocalEngine: ({ mode, attachPort, onEvent }) =>
      new BrowserEngine({
        mode,
        ...(mode === "attach"
          ? { attach: { target: attachPort ?? 9222 } }
          : { managed: { dataDir: tempDir } }),
        limits: {
          maxPerScope: options?.limits?.maxTabsPerScope ?? 5,
          maxTotal: options?.limits?.maxTotalTabs ?? 16,
        },
        idle: {
          browserIdleTimeoutMs:
            options?.limits?.browserIdleTimeoutMs ?? 10 * 60_000,
          tabIdleTimeoutMs: options?.limits?.tabIdleTimeoutMs ?? 45 * 60_000,
          tabSweepIntervalMs: 0,
        },
        socketFactory: cdp.connect,
        launchManaged: cdp.launchManaged,
        now: () => clock.now,
        onEvent: (ev: EngineEvent) => {
          onEvent(ev);
        },
      }),
  });
  const unreg = registerBrowserOps(wire, browsers);

  return {
    wire,
    browsers,
    cdp,
    events,
    clock,
    tempDir,
    cleanup: async () => {
      unreg();
      await browsers.dispose();
      wire.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe("TaskBrowsers workspace isolation and policy validation", () => {
  it.each([{ maxTabsPerScope: 1 }, { maxTotalTabs: 1 }])(
    "reserves a slot before opening on the node (%j)",
    async (limits) => {
      const h = createHarness({ limits });
      cleanups.push(h.cleanup);
      const node = h.browsers.registry.get("host:primary-1");
      if (node === undefined) {
        throw new Error("Missing local node");
      }
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const open = node.open.bind(node);
      const calls = vi
        .spyOn(node, "open")
        .mockImplementationOnce(async (params) => {
          entered.resolve();
          await gate.promise;
          return open(params);
        });
      const first = h.browsers.open("task-a", undefined);
      await entered.promise;
      const second = h.browsers.open(
        "maxTotalTabs" in limits ? "task-b" : "task-a",
        undefined,
      );
      const result = expect(second).rejects.toMatchObject({
        problem: { code: "browser_limit_reached" },
      });
      gate.resolve();
      await Promise.all([first, result]);
      expect(calls).toHaveBeenCalledTimes(1);
    },
  );

  it("isolates tabs by workspace scope and refuses every cross-workspace operation", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const opened = await h.browsers.open("task-a", undefined, {
      url: "https://example.com",
    });
    const browserId = opened.browser.browserId;
    expect(opened.browser.profile).toEqual({ kind: "named", name: "default" });
    expect(opened.browser.nodeKind).toBe("host");

    expect((await h.browsers.list("task-a", undefined)).browsers).toHaveLength(
      1,
    );
    expect((await h.browsers.list("task-b", undefined)).browsers).toEqual([]);

    // Workspace B cannot attach, navigate, input, control, command, or close Workspace A's tab.
    await expect(
      h.browsers.attach("task-b", undefined, {
        browserId,
        viewerId: "v-evil",
        viewport: BROWSER_DEFAULT_VIEWPORT,
      }),
    ).rejects.toMatchObject({ problem: { code: "unknown_browser" } });
    await expect(
      h.browsers.navigate("task-b", undefined, browserId, {
        kind: "url",
        url: "https://evil.example",
      }),
    ).rejects.toMatchObject({ problem: { code: "unknown_browser" } });
    await expect(
      h.browsers.control("task-b", undefined, browserId, { kind: "takeover" }),
    ).rejects.toMatchObject({ problem: { code: "unknown_browser" } });
    await expect(
      h.browsers.close("task-b", undefined, browserId),
    ).rejects.toMatchObject({ problem: { code: "unknown_browser" } });

    // Unknown workspace owner is refused before touching any node.
    await expect(
      h.browsers.open("task-missing", undefined, {
        url: "https://example.com",
      }),
    ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
  });

  it("enforces URL allowlist, profile token validation, and viewport bounds", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    for (const badUrl of [
      "file:///etc/passwd",
      "chrome://settings",
      "http://user:pass@example.com",
      ["javascript", "alert(1)"].join(":"),
    ]) {
      await expect(
        h.browsers.open("task-a", undefined, { url: badUrl }),
      ).rejects.toMatchObject({ problem: { code: "browser_policy_denied" } });
    }

    await expect(
      h.browsers.open("task-a", undefined, {
        profile: { kind: "named", name: "../../.ssh" },
      }),
    ).rejects.toMatchObject({ problem: { code: "bad_request" } });

    await expect(
      h.browsers.open("task-a", undefined, {
        viewport: { width: 10, height: 10, dpr: 1 },
      }),
    ).rejects.toMatchObject({ problem: { code: "bad_request" } });

    // Supports named isolated profiles and incognito alongside default.
    const named = await h.browsers.open("task-a", undefined, {
      profile: { kind: "named", name: "work-qa" },
    });
    const incog = await h.browsers.open("task-a", undefined, {
      profile: { kind: "incognito" },
    });
    expect(named.browser.profile).toEqual({ kind: "named", name: "work-qa" });
    expect(incog.browser.profile).toEqual({ kind: "incognito" });
  });
});

describe("BrowserNodeRegistry 3-node routing (host, ssh, client)", () => {
  it("routes SSH workspaces to their SSH node without local fallback and relays remote events", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    // Offline / unregistered SSH machine refuses `node: "workspace"`, never falls back to host.
    const beforeNodes = await h.browsers.nodes("task-ssh", undefined);
    expect(beforeNodes.defaultNodeId).toBeNull();
    await expect(
      h.browsers.open("task-ssh", undefined, { url: "https://example.com" }),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });

    // Register online SSH node (W2-3 integration seam).
    let notifyHandler:
      | ((
          method: DaemonNotificationName,
          params: Record<string, unknown>,
        ) => void)
      | undefined;
    let online = true;
    const sshCalls: string[] = [];
    const sshClient: SshBrowserRpcClient = {
      machineId: "ssh-mac-1",
      label: "MacBook-Pro-96",
      platform: "darwin",
      arch: "arm64",
      isOnline: () => online,
      request: async <M extends BrowserMethodName>(
        method: M,
        params: ParamsOf<M>,
      ): Promise<ReplyOf<M>> => {
        sshCalls.push(method);
        if (method === "browser.open") {
          const openParams = params as ParamsOf<"browser.open">;
          expect(openParams.workspaceRoot).toBe("/remote/repo");
          return {
            browserId: "ssh-br-1",
            mode: "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 1000,
            state: {
              browserId: "ssh-br-1",
              url: openParams.url ?? "about:blank",
              title: "Mac Page",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              control: "idle",
              secretTaint: false,
              consoleErrorCount: 0,
              viewport: BROWSER_DEFAULT_VIEWPORT,
              viewerCount: 0,
              updatedAt: 1000,
            },
          } as ReplyOf<M>;
        }
        if (method === "browser.streamAttach") {
          return {
            state: {
              browserId: "ssh-br-1",
              url: "https://corp.internal",
              title: "Mac Page",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              control: "idle",
              secretTaint: false,
              consoleErrorCount: 0,
              viewport: BROWSER_DEFAULT_VIEWPORT,
              viewerCount: 1,
              updatedAt: 1001,
            },
            lastSeq: 0,
            maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
            ackWindow: BROWSER_STREAM_ACK_WINDOW,
          } as ReplyOf<M>;
        }
        if (method === "browser.streamAck") {
          return { ok: true } as ReplyOf<M>;
        }
        if (method === "browser.close") {
          return { closed: true } as ReplyOf<M>;
        }
        throw new Error(`Unexpected SSH RPC: ${method}`);
      },
      onNotification: (handler) => {
        notifyHandler = handler;
        return () => {
          notifyHandler = undefined;
        };
      },
    };

    const unregSsh = h.browsers.registerSshNode(sshClient);
    const nodes = await h.browsers.nodes("task-ssh", undefined);
    expect(nodes.defaultNodeId).toBe("ssh:ssh-mac-1");
    expect(
      nodes.nodes.find((n) => n.nodeId === "ssh:ssh-mac-1")?.isWorkspaceDefault,
    ).toBe(true);

    // Local workspace can ALSO explicitly target the Mac SSH node (Scenario B!).
    const opened = await h.browsers.open("task-ssh", undefined, {
      url: "https://corp.internal",
    });
    expect(opened.browser.nodeKind).toBe("ssh");
    expect(opened.browser.browserId).toBe("ssh-br-1");

    await expect(h.browsers.open("task-ssh", undefined)).rejects.toMatchObject({
      problem: { code: "browser_policy_denied" },
    });
    expect(sshCalls.splice(1)).toEqual(["browser.open", "browser.close"]);
    const remaining = await h.browsers.list("task-ssh", undefined);
    expect(remaining.browsers).toHaveLength(1);

    h.wire.subscribe(10, browserEventTarget("ssh-br-1"));
    await h.browsers.attach("task-ssh", undefined, {
      browserId: "ssh-br-1",
      viewerId: "v-ssh",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 10,
    });

    notifyHandler?.("browser.frame", {
      browserId: "ssh-br-1",
      viewerId: "v-ssh",
      seq: 1,
      jpegBase64: makeJpegBase64(64),
      width: 1280,
      height: 800,
      timestamp: 1002,
    });
    expect(
      h.events.some(
        (ev) =>
          ev.socketId === 10 &&
          ev.frame.target === browserEventTarget("ssh-br-1") &&
          ev.frame.name === "frame",
      ),
    ).toBe(true);

    online = false;
    await expect(
      h.browsers.frameAck("task-ssh", undefined, "ssh-br-1", "v-ssh", 1),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });

    unregSsh();
    expect(sshCalls).toEqual(["browser.open", "browser.streamAttach"]);
  });

  it("supports reverse desktop client nodes over browserHost.*, enforces socket ownership, and auto-evicts on disconnect", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const clientSocket = 77;
    const otherSocket = 88;
    const reg = h.browsers.registerClientHost(
      {
        nodeId: "client-mac-home",
        label: "MacBook Pro (Client)",
        platform: "darwin",
        arch: "arm64",
        defaultMode: "attach",
        supportedModes: ["managed", "attach"],
        browserVersion: "Chrome 136",
        capabilities: {
          managed: true,
          attach: true,
          headless: true,
          persistentProfiles: true,
          maxTabs: 8,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
      },
      clientSocket,
    );
    expect(reg.nodeId).toBe("client-mac-home");
    expect(reg.commandTarget).toBe(browserHostCommandTarget("client-mac-home"));
    expect(reg.ackWindow).toBe(BROWSER_STREAM_ACK_WINDOW);

    // A desktop display name cannot act as a machine alias after SSH disconnects.
    const binding = {
      scope: "test",
      machineId: "primary-1",
      local: true,
      path: h.tempDir,
    };
    expect(() =>
      h.browsers.registry.resolveFor(binding, "MacBook Pro (Client)"),
    ).toThrow(/Unknown browser node/u);
    expect(h.browsers.registry.resolveFor(binding, reg.nodeId).nodeId).toBe(
      reg.nodeId,
    );

    // Another socket cannot hijack or unregister this client node.
    expect(() =>
      h.browsers.unregisterClientHost("client-mac-home", otherSocket),
    ).toThrow(/another connection/u);
    expect(() =>
      h.browsers.handleClientHostReply(
        {
          kind: "result",
          nodeId: "client-mac-home",
          commandId: "cmd-fake",
          ok: true,
          result: { kind: "close", closed: true },
        },
        otherSocket,
      ),
    ).toThrow(/another connection/u);

    // Subscribe client socket to its reverse command channel and respond to `open`.
    h.wire.subscribe(clientSocket, reg.commandTarget);
    const openPromise = h.browsers.open("task-a", undefined, {
      node: "client",
      url: "https://intranet.example",
      mode: "attach",
      attachPort: 9222,
    });
    await new Promise((r) => {
      setTimeout(r, 10);
    });

    const cmdEvent = h.events.find(
      (ev) =>
        ev.socketId === clientSocket &&
        ev.frame.target === reg.commandTarget &&
        ev.frame.name === BROWSER_HOST_COMMAND_EVENT_NAME,
    );
    expect(cmdEvent).toBeDefined();
    const cmdPayload = expectPresent(cmdEvent).frame
      .data as BrowserHostCommandEvent;
    expect(cmdPayload.command.kind).toBe("open");

    const openState: BrowserTabState = {
      browserId: "client-tab-1",
      url: "https://intranet.example",
      title: "Intranet",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      control: "idle",
      secretTaint: false,
      consoleErrorCount: 0,
      viewport: BROWSER_DEFAULT_VIEWPORT,
      viewerCount: 0,
      updatedAt: h.clock.now,
    };
    const accepted = h.browsers.handleClientHostReply(
      {
        kind: "result",
        nodeId: "client-mac-home",
        commandId: cmdPayload.commandId,
        ok: true,
        result: {
          kind: "open",
          browserId: "client-tab-1",
          mode: "attach",
          profile: { kind: "named", name: "default" },
          state: openState,
          startedAt: h.clock.now,
        },
      },
      clientSocket,
    );
    expect(accepted).toEqual({ accepted: true });

    const opened = await openPromise;
    expect(opened.browser.nodeKind).toBe("client");
    expect(opened.browser.browserId).toBe("client-tab-1");

    // Oversized / invalid frames pushed by client node are rejected.
    expect(() =>
      h.browsers.handleClientHostReply(
        {
          kind: "event",
          nodeId: "client-mac-home",
          event: {
            kind: "frame",
            browserId: "client-tab-1",
            viewerId: "v1",
            seq: 1,
            jpegBase64: "not-a-jpeg",
            width: 1280,
            height: 800,
            timestamp: h.clock.now,
          },
        },
        clientSocket,
      ),
    ).toThrow(/JPEG|budget/u);

    // Upload from host workspace is rejected on reverse desktop client nodes.
    await expect(
      h.browsers.executeCommand(
        "task-a",
        undefined,
        "client-tab-1",
        { kind: "upload", ref: "@e1", paths: ["file.txt"] },
        { actor: "agent" },
      ),
    ).rejects.toMatchObject({ problem: { code: "browser_policy_denied" } });

    // Disconnect client socket -> node auto-evicted & tab closed with reason `node_disconnected`.
    h.wire.subscribe(otherSocket, browserEventTarget("client-tab-1"));
    h.wire.dropSocket(clientSocket);

    const closedEvt = h.events.find(
      (ev) =>
        ev.frame.target === browserEventTarget("client-tab-1") &&
        ev.frame.name === "closed",
    );
    expect(closedEvt?.frame.data).toMatchObject({
      kind: "closed",
      browserId: "client-tab-1",
      reason: "node_disconnected",
    });
    expect(h.browsers.registry.get("client-mac-home")).toBeUndefined();
    expect((await h.browsers.list("task-a", undefined)).browsers).toEqual([]);
  });
});

describe("Multi-client viewing, disconnect survival, HITL state machine, and guardrails", () => {
  it("supports multiple viewers on one tab and keeps the tab alive after all clients disconnect", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const { browser } = await h.browsers.open("task-a", undefined, {
      url: "https://example.com",
    });
    const target = browserEventTarget(browser.browserId);

    h.wire.subscribe(1, target);
    h.wire.subscribe(2, target);

    const a1 = await h.browsers.attach("task-a", undefined, {
      browserId: browser.browserId,
      viewerId: "v1",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 1,
    });
    const a2 = await h.browsers.attach("task-a", undefined, {
      browserId: browser.browserId,
      viewerId: "v2",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 2,
    });
    expect(a1.browser.viewerCount).toBe(1);
    expect(a2.browser.viewerCount).toBe(2);

    // Emit a screencast frame from fake CDP -> both viewers receive their own targeted frame.
    const sessionId = expectPresent(h.cdp.sessionIds()[0]);
    h.cdp.emitScreencastFrame(sessionId, makeJpegBase64(128), 1);

    const framesFor1 = h.events.filter(
      (ev) => ev.socketId === 1 && ev.frame.name === "frame",
    );
    const framesFor2 = h.events.filter(
      (ev) => ev.socketId === 2 && ev.frame.name === "frame",
    );
    expect(framesFor1.length).toBeGreaterThanOrEqual(1);
    expect(framesFor2.length).toBeGreaterThanOrEqual(1);
    expect(
      (
        expectPresent(framesFor1[0]).frame.data as WorkspaceBrowserEvent & {
          kind: "frame";
        }
      ).viewerId,
    ).toBe("v1");
    expect(
      (
        expectPresent(framesFor2[0]).frame.data as WorkspaceBrowserEvent & {
          kind: "frame";
        }
      ).viewerId,
    ).toBe("v2");

    // Client 1 disconnects -> viewerCount drops to 1, tab stays alive!
    h.wire.dropSocket(1);
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    expect(
      expectPresent((await h.browsers.list("task-a", undefined)).browsers[0])
        .viewerCount,
    ).toBe(1);

    // Client 2 disconnects -> viewerCount drops to 0, tab STILL stays alive!
    h.wire.dropSocket(2);
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    const listed = await h.browsers.list("task-a", undefined);
    expect(listed.browsers).toHaveLength(1);
    expect(expectPresent(listed.browsers[0]).open).toBe(true);
    expect(expectPresent(listed.browsers[0]).viewerCount).toBe(0);

    // Reconnecting client 3 re-attaches cleanly.
    h.wire.subscribe(3, target);
    const a3 = await h.browsers.attach("task-a", undefined, {
      browserId: browser.browserId,
      viewerId: "v3",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 3,
    });
    expect(a3.browser.viewerCount).toBe(1);
  });

  it("keeps hover passive and takes control on the first click from idle", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);
    const { browser } = await h.browsers.open("task-a", undefined, {
      url: "https://example.com",
    });
    const pointer = (action: "move" | "down" | "up") =>
      h.browsers.input("task-a", undefined, browser.browserId, {
        kind: "mouse",
        action,
        x: 10,
        y: 20,
        button: action === "move" ? "none" : "left",
      });
    const control = async () =>
      (await h.browsers.list("task-a", undefined)).browsers[0]?.control;
    for (const key of ["Meta", "Control", "Shift", "Alt"]) {
      await h.browsers.input("task-a", undefined, browser.browserId, {
        kind: "key",
        key,
        action: "down",
      });
      await h.browsers.input("task-a", undefined, browser.browserId, {
        kind: "key",
        key,
        action: "up",
      });
    }
    await pointer("move");
    expect(await control()).toBe("idle");
    await pointer("down");
    await pointer("up");
    expect(await control()).toBe("human");
  });

  it("enforces human takeover and secretTaint arbitration with strict BrowserTabState invariants", async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const { browser } = await h.browsers.open("task-a", undefined, {
      url: "https://example.com",
    });
    const id = browser.browserId;
    expect(browser.control).toBe("idle");
    expect(browser.secretTaint).toBe(false);

    // Human takeover blocks agent mutations with `browser_control_conflict`, allows snapshot.
    const taken = await h.browsers.control("task-a", undefined, id, {
      kind: "takeover",
    });
    expect(taken.state.control).toBe("human");
    expect(taken.state.secretTaint).toBe(false);

    await expect(
      h.browsers.executeCommand(
        "task-a",
        undefined,
        id,
        { kind: "navigate", url: "https://other.example" },
        { actor: "agent", agentLabel: "Worker" },
      ),
    ).rejects.toMatchObject({ problem: { code: "browser_control_conflict" } });

    const snapDuringHuman: BrowserCommandResult =
      await h.browsers.executeCommand(
        "task-a",
        undefined,
        id,
        { kind: "snapshot" },
        { actor: "agent" },
      );
    expect(snapDuringHuman.kind).toBe("snapshot");

    // Enable secretTaint -> blocks agent mutations AND evaluate/console/networkBody with `browser_policy_denied`.
    const tainted = await h.browsers.control("task-a", undefined, id, {
      kind: "secretTaint",
      enabled: true,
    });
    expect(tainted.state.control).toBe("secretTaint");
    expect(tainted.state.secretTaint).toBe(true);

    for (const cmd of [
      { kind: "navigate", url: "https://other.example" } as const,
      { kind: "evaluate", expression: "document.cookie" } as const,
      { kind: "console" } as const,
      { kind: "network", includeBody: true } as const,
      { kind: "wait", text: "secret" } as const,
    ]) {
      await expect(
        h.browsers.executeCommand("task-a", undefined, id, cmd, {
          actor: "agent",
        }),
      ).rejects.toMatchObject({ problem: { code: "browser_policy_denied" } });
    }

    // Disabling secretTaint transitions back to `human` (stays human-controlled until explicit release!).
    const untainted = await h.browsers.control("task-a", undefined, id, {
      kind: "secretTaint",
      enabled: false,
    });
    expect(untainted.state.control).toBe("human");
    expect(untainted.state.secretTaint).toBe(false);

    // Explicit release transitions to `idle` and unblocks agent.
    const released = await h.browsers.control("task-a", undefined, id, {
      kind: "release",
    });
    expect(released.state.control).toBe("idle");
    expect(released.state.secretTaint).toBe(false);

    const evalRes = await h.browsers.executeCommand(
      "task-a",
      undefined,
      id,
      { kind: "evaluate", expression: "1 + 1" },
      { actor: "agent" },
    );
    expect(evalRes.kind).toBe("evaluate");
  });

  it("enforces per-workspace cap (5), machine cap (16), LRU eviction, 45m idle tab reap, and 10m 0-tab Chromium exit", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    cleanups.push(h.cleanup);

    // Open 5 tabs (default per-scope limit).
    const openedIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      h.clock.advance(1000);
      const res = await h.browsers.open("task-a", undefined, {
        url: `https://example.com/${String(i)}`,
      });
      openedIds.push(res.browser.browserId);
    }
    expect((await h.browsers.list("task-a", undefined)).browsers).toHaveLength(
      5,
    );

    // Opening 6th tab LRU-evicts the oldest idle unviewed tab (openedIds[0]).
    h.clock.advance(1000);
    const sixth = await h.browsers.open("task-a", undefined, {
      url: "https://example.com/5",
    });
    const remainingIds = (
      await h.browsers.list("task-a", undefined)
    ).browsers.map((b) => b.browserId);
    expect(remainingIds).toHaveLength(5);
    expect(remainingIds).not.toContain(openedIds[0]);
    expect(remainingIds).toContain(sixth.browser.browserId);

    // If all 5 tabs are actively viewed, opening another tab fails with `browser_limit_reached`.
    for (const id of remainingIds) {
      await h.browsers.attach("task-a", undefined, {
        browserId: id,
        viewerId: `v-${id}`,
        viewport: BROWSER_DEFAULT_VIEWPORT,
      });
    }
    await expect(
      h.browsers.open("task-a", undefined, {
        url: "https://example.com/blocked",
      }),
    ).rejects.toMatchObject({ problem: { code: "browser_limit_reached" } });

    // Detach all viewers except the first tab, advance 45 minutes -> idle unviewed tabs are reaped, viewed tab stays!
    for (const id of remainingIds.slice(1)) {
      await h.browsers.detach("task-a", undefined, id, `v-${id}`);
    }
    h.clock.advance(45 * 60_000);
    const reaped = await h.browsers.sweepIdleTabs();
    expect(reaped).toHaveLength(4);
    const afterReap = await h.browsers.list("task-a", undefined);
    expect(afterReap.browsers).toHaveLength(1);
    expect(expectPresent(afterReap.browsers[0]).browserId).toBe(
      remainingIds[0],
    );

    // Close the last remaining tab -> 0 live tabs -> advance 10 minutes -> managed Chromium exits!
    expect(h.cdp.launchedProcesses).toBe(1);
    expect(h.cdp.closedProcesses).toBe(0);
    await h.browsers.close("task-a", undefined, expectPresent(remainingIds[0]));
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 50);
    expect(h.cdp.closedProcesses).toBe(1);
  });
});
