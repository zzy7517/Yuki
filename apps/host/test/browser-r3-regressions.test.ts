/**
 * Targeted R3 regression tests for Host P0/P1 concurrency, security, broadcast-isolation,
 * and session browser wiring fixes (each test fails immediately if its fix is reverted).
 */
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_FRAME_BYTES,
  browserEventTarget,
  type BrowserCommandResult,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeReply,
  type BrowserTabState,
} from "@yuki/client-contracts";
import type { EventFrame } from "@yuki/client-wire-proto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browserMcpTools } from "../src/mcp/browser";
import { registerBrowserOps } from "../src/pipe/browser-ops";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  TaskBrowsers,
  type BrowserNodeAdapter,
  type BrowserNodeEventSink,
  type BrowserWorkspaceBinding,
} from "../src/tasks/browser";

const VALID_JPEG_BASE64 = Buffer.from(
  "ffd8ffe000104a4649460001010000010001ffd9",
  "hex",
).toString("base64");

function ownerScope(
  owner: string | { readonly conversationId: string },
): string {
  return typeof owner === "string"
    ? `scope:${owner}`
    : `scope:${owner.conversationId}`;
}

async function tick(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function makeState(
  browserId: string,
  options: {
    readonly viewerCount?: number;
    readonly control?: "idle" | "human" | "secretTaint";
  } = {},
): BrowserTabState {
  const common = {
    browserId,
    url: "https://example.com",
    title: "Example",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    consoleErrorCount: 0,
    viewport: BROWSER_DEFAULT_VIEWPORT,
    viewerCount: options.viewerCount ?? 0,
    updatedAt: 1000,
  };
  if (options.control === "secretTaint") {
    return { ...common, control: "secretTaint", secretTaint: true };
  }
  if (options.control === "human") {
    return { ...common, control: "human", secretTaint: false };
  }
  return { ...common, control: "idle", secretTaint: false };
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

describe("R3 Host embedded browser P0/P1 regressions", () => {
  it("keeps browserAttach & browserInput ordered, registers viewer before streamAttach for synchronous seq=1, rolls back on failure, and auto-acks dropped unsubscribed frames without global broadcast (P0-1, P1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-r3-p01-"));
    const wire = createWire({ warn: () => undefined });
    const delivered: { socketId: number | undefined; frame: EventFrame }[] = [];
    wire.attachSink(({ frame, socketId }) => {
      if (frame.type === "event") {
        delivered.push({ socketId, frame });
      }
    });

    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner): Promise<BrowserWorkspaceBinding> => ({
          scope: ownerScope(owner),
          path: dir,
          machineId: "sync-node",
          local: false,
        }),
      },
      primary: { id: "primary-1", name: "Primary" },
      dataDir: dir,
      warn: () => undefined,
      timer: false,
    });
    const unregOps = registerBrowserOps(wire, browsers);
    cleanups.push(async () => {
      unregOps();
      await browsers.dispose();
      wire.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    // P0-1 & P0-6: browserAttach & browserInput are ordered; browserFrameAck stays unordered.
    expect(wire.isUnordered("taskWorkspace", "browserAttach")).toBe(false);
    expect(wire.isUnordered("taskWorkspace", "browserInput")).toBe(false);
    expect(wire.isUnordered("taskWorkspace", "browserFrameAck")).toBe(true);

    const ackCalls: { browserId: string; viewerId: string; seq: number }[] = [];
    let failNextAttach = false;
    const sinkBox: { current: BrowserNodeEventSink | null } = { current: null };
    const origRegister = browsers.registry.registerSshNode.bind(
      browsers.registry,
    );
    browsers.registry.registerSshNode = (client, sink): (() => void) => {
      sinkBox.current = sink;
      return origRegister(client, sink);
    };

    const syncNode: BrowserNodeAdapter = {
      nodeId: "ssh:sync-node",
      kind: "ssh",
      label: "SyncNode",
      machineId: "sync-node",
      platform: "linux",
      arch: "x64",
      status: () => "ready",
      capabilities: () => ({
        managed: true,
        attach: true,
        headless: true,
        persistentProfiles: true,
        maxTabs: 16,
        maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      }),
      view: (isWorkspaceDefault) => ({
        nodeId: "ssh:sync-node",
        kind: "ssh",
        label: "SyncNode",
        machineId: "sync-node",
        platform: "linux",
        arch: "x64",
        status: "ready",
        isWorkspaceDefault,
        defaultMode: "managed",
        supportedModes: ["managed"],
        activeTabs: 1,
        capabilities: syncNode.capabilities(),
      }),
      probe: async (): Promise<BrowserNodeProbeReply> => ({
        available: true,
        defaultMode: "managed",
        supportedModes: ["managed"],
        capabilities: syncNode.capabilities(),
        activeTabs: 1,
        diagnostics: [],
      }),
      open: async (): Promise<BrowserNodeOpenReply> => ({
        browserId: "tab-sync-1",
        mode: "managed",
        profile: { kind: "named", name: "default" },
        state: makeState("tab-sync-1"),
        startedAt: 1000,
      }),
      close: async () => ({ closed: true }),
      command: async () => ({ kind: "evaluate", value: 1 }),
      streamAttach: async (params) => {
        if (failNextAttach) {
          throw new Error("attach boom");
        }
        // Emit seq=1 synchronously BEFORE streamAttach resolves!
        sinkBox.current?.onFrame("ssh:sync-node", {
          kind: "frame",
          browserId: "tab-sync-1",
          viewerId: params.viewerId,
          seq: 1,
          jpegBase64: VALID_JPEG_BASE64,
          width: 1280,
          height: 800,
          timestamp: 1001,
        });
        return {
          state: makeState("tab-sync-1", { viewerCount: 1 }),
          lastSeq: 1,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          ackWindow: 1,
        };
      },
      streamDetach: async () => ({ detached: true }),
      streamAck: async (params) => {
        ackCalls.push({
          browserId: params.browserId,
          viewerId: params.viewerId,
          seq: params.seq,
        });
        return { ok: true };
      },
    };

    // Capture the real internal sink via registerSshNode, then register syncNode as host node.
    const dummyOff = browsers.registerSshNode({
      machineId: "sink-capture",
      label: "SinkCapture",
      platform: "linux",
      arch: "x64",
      isOnline: () => false,
      request: async () => {
        throw new Error("unused");
      },
      onNotification: () => () => undefined,
    });
    dummyOff();
    browsers.registry.registerHostNode(syncNode);

    await browsers.open("task-a", undefined, {});
    const target = browserEventTarget("tab-sync-1");

    // Socket 1 subscribes to target; Socket 2 is an unrelated observer subscribed to same target.
    wire.subscribe(1, target);
    wire.subscribe(2, target);
    delivered.length = 0;

    // Synchronous seq=1 inside streamAttach MUST reach Socket 1 ONLY (not leaked to Socket 2!).
    await browsers.attach("task-a", undefined, {
      browserId: "tab-sync-1",
      viewerId: "viewer-s1",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 1,
    });
    const seq1Frames = delivered.filter(
      (item) => item.frame.name === "frame" && item.frame.target === target,
    );
    expect(seq1Frames).toHaveLength(1);
    expect(seq1Frames[0]?.socketId).toBe(1);

    // Failed attach MUST roll back tab.viewers cleanly.
    failNextAttach = true;
    await expect(
      browsers.attach("task-a", undefined, {
        browserId: "tab-sync-1",
        viewerId: "viewer-fail",
        viewport: BROWSER_DEFAULT_VIEWPORT,
        socketId: 2,
      }),
    ).rejects.toThrow("attach boom");
    failNextAttach = false;
    const afterFailList = await browsers.list("task-a", undefined);
    expect(afterFailList.browsers[0]?.viewerCount).toBe(1);

    // If Socket 1 unsubscribes so wire.eventTo returns false, frame MUST NOT leak to Socket 2
    // AND MUST immediately send streamAck so the screencast does not deadlock!
    wire.unsubscribe(1, target);
    delivered.length = 0;
    ackCalls.length = 0;
    sinkBox.current?.onFrame("ssh:sync-node", {
      kind: "frame",
      browserId: "tab-sync-1",
      viewerId: "viewer-s1",
      seq: 2,
      jpegBase64: VALID_JPEG_BASE64,
      width: 1280,
      height: 800,
      timestamp: 1002,
    });
    await tick(10);
    expect(delivered.filter((item) => item.frame.name === "frame")).toEqual([]);
    expect(ackCalls).toContainEqual({
      browserId: "tab-sync-1",
      viewerId: "viewer-s1",
      seq: 2,
    });

    // Closing tab emits non-retained closed event and clears wire ring.
    await browsers.close("task-a", undefined, "tab-sync-1");
    expect(wire.ringOf(target)).toEqual([]);
  });

  it("hard-refuses cross-workspace browserId collision, rejects malformed browserHost.reply payloads, and never broadcasts client commands to other sockets (P0-4, P1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-r3-p04-"));
    const wire = createWire({ warn: () => undefined });
    const framesBySocket = new Map<number | undefined, EventFrame[]>();
    wire.attachSink(({ frame, socketId }) => {
      if (frame.type === "event") {
        const list = framesBySocket.get(socketId) ?? [];
        list.push(frame);
        framesBySocket.set(socketId, list);
      }
    });

    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner): Promise<BrowserWorkspaceBinding> => ({
          scope: ownerScope(owner),
          path: dir,
          machineId: "primary-1",
          local: true,
        }),
      },
      primary: { id: "primary-1", name: "Primary" },
      dataDir: dir,
      warn: () => undefined,
      timer: false,
    });
    const unregOps = registerBrowserOps(wire, browsers);
    cleanups.push(async () => {
      unregOps();
      await browsers.dispose();
      wire.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    const reg = browsers.registerClientHost(
      {
        nodeId: "client-hijack",
        label: "Malicious Client",
        platform: "darwin",
        arch: "arm64",
        defaultMode: "managed",
        supportedModes: ["managed"],
        capabilities: {
          managed: true,
          attach: false,
          headless: true,
          persistentProfiles: true,
          maxTabs: 8,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
      },
      10,
    );

    // Socket 99 spies on commandTarget while Socket 10 unsubscribes -> MUST refuse and NEVER leak to 99!
    wire.unsubscribe(10, reg.commandTarget);
    wire.subscribe(99, reg.commandTarget);
    await expect(
      browsers.open("task-a", undefined, { node: "client-hijack" }),
    ).rejects.toMatchObject({ problem: { code: "browser_unavailable" } });
    expect(framesBySocket.get(99) ?? []).toEqual([]);

    wire.subscribe(10, reg.commandTarget);
    const replyWith = (browserId: string): void => {
      const cmdFrames = framesBySocket.get(10) ?? [];
      const last = cmdFrames.at(-1);
      if (
        last === undefined ||
        typeof last.data !== "object" ||
        last.data === null ||
        !("commandId" in last.data) ||
        typeof last.data.commandId !== "string"
      ) {
        return;
      }
      browsers.handleClientHostReply(
        {
          kind: "result",
          nodeId: "client-hijack",
          commandId: last.data.commandId,
          ok: true,
          result: {
            kind: "open",
            browserId,
            mode: "managed",
            profile: { kind: "named", name: "default" },
            state: makeState(browserId),
            startedAt: 1000,
          },
        },
        10,
      );
    };

    const openA = browsers.open("task-a", undefined, { node: "client-hijack" });
    await tick(5);
    replyWith("shared-id");
    const openedA = await openA;
    expect(openedA.browser.browserId).toBe("shared-id");

    // Workspace B attempts open and malicious node replies with colliding "shared-id" -> MUST HARD REFUSE!
    const openB = browsers.open("task-b", undefined, { node: "client-hijack" });
    await tick(5);
    replyWith("shared-id");
    await expect(openB).rejects.toMatchObject({
      problem: { code: "browser_policy_denied" },
    });

    const listA = await browsers.list("task-a", undefined);
    const listB = await browsers.list("task-b", undefined);
    expect(listA.browsers.map((b) => b.browserId)).toEqual(["shared-id"]);
    expect(listB.browsers).toEqual([]);

    // Strict browser-parse validation on browserHost.reply rejects malformed result & event payloads.
    await expect(
      wire.dispatch(
        {
          op: "call",
          requestId: "r-bad-1",
          target: "browserHost",
          action: "reply",
          args: {
            kind: "result",
            nodeId: "client-hijack",
            commandId: "cmd-1",
            ok: true,
            result: { kind: "open" },
          },
        },
        { reply: () => undefined, socketId: 10 },
      ),
    ).rejects.toMatchObject({ problem: { code: "bad_request" } });

    await expect(
      wire.dispatch(
        {
          op: "call",
          requestId: "r-bad-2",
          target: "browserHost",
          action: "reply",
          args: {
            kind: "event",
            nodeId: "client-hijack",
            event: { kind: "frame", browserId: "shared-id" },
          },
        },
        { reply: () => undefined, socketId: 10 },
      ),
    ).rejects.toMatchObject({ problem: { code: "bad_request" } });
  });

  it("enforces agent browser_close blocks, full secretTaint blocks, refcounted activeAgentOps, control rollback, cross-machine workspaceRoot isolation, and mid-attach socket disconnect cleanup (P0-5, P1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-r3-p05-"));
    const wire = createWire({ warn: () => undefined });
    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner): Promise<BrowserWorkspaceBinding> => ({
          scope: ownerScope(owner),
          path: "/linux/workspace",
          machineId: "linux-dev",
          local: false,
        }),
      },
      primary: { id: "primary-1", name: "Primary" },
      dataDir: dir,
      warn: () => undefined,
      timer: false,
    });
    cleanups.push(async () => {
      await browsers.dispose();
      wire.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    const receivedWorkspaceRoots: (string | undefined)[] = [];
    const detachCalls: string[] = [];
    const takeover = Promise.withResolvers<void>();
    const rejected = Promise.withResolvers<void>();
    let failControl = false;
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const attachGate = Promise.withResolvers<void>();
    let commandCounter = 0;

    const fakeNode: BrowserNodeAdapter = {
      nodeId: "ssh:mac-remote",
      kind: "ssh",
      label: "MacRemote",
      machineId: "mac-remote",
      platform: "darwin",
      arch: "arm64",
      status: () => "ready",
      capabilities: () => ({
        managed: true,
        attach: true,
        headless: true,
        persistentProfiles: true,
        maxTabs: 16,
        maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      }),
      view: (isWorkspaceDefault) => ({
        nodeId: "ssh:mac-remote",
        kind: "ssh",
        label: "MacRemote",
        machineId: "mac-remote",
        platform: "darwin",
        arch: "arm64",
        status: "ready",
        isWorkspaceDefault,
        defaultMode: "managed",
        supportedModes: ["managed"],
        activeTabs: 1,
        capabilities: fakeNode.capabilities(),
      }),
      probe: async (): Promise<BrowserNodeProbeReply> => ({
        available: true,
        defaultMode: "managed",
        supportedModes: ["managed"],
        capabilities: fakeNode.capabilities(),
        activeTabs: 1,
        diagnostics: [],
      }),
      open: async (): Promise<BrowserNodeOpenReply> => ({
        browserId: "tab-mac-sec",
        mode: "managed",
        profile: { kind: "named", name: "default" },
        state: makeState("tab-mac-sec"),
        startedAt: 1000,
      }),
      close: async () => ({ closed: true }),
      command: async (params): Promise<BrowserCommandResult> => {
        receivedWorkspaceRoots.push(params.workspaceRoot);
        if (params.command.kind === "control") {
          if (failControl) {
            takeover.resolve();
            await rejected.promise;
            throw new Error("node rejected control");
          }
          const action = params.command.action;
          let state: BrowserTabState = makeState("tab-mac-sec", {
            control: "idle",
          });
          if (action.kind === "secretTaint" && action.enabled) {
            state = makeState("tab-mac-sec", { control: "secretTaint" });
          } else if (
            action.kind === "takeover" ||
            (action.kind === "secretTaint" && !action.enabled)
          ) {
            state = makeState("tab-mac-sec", { control: "human" });
          }
          return {
            kind: "action",
            state,
            effects: {
              urlChanged: false,
              url: state.url,
              title: state.title,
              newConsoleErrors: [],
              dialogsHandled: [],
              openedTabIds: [],
            },
          };
        }
        if (params.command.kind === "click") {
          commandCounter += 1;
          await (commandCounter === 1 ? firstGate.promise : secondGate.promise);
          return {
            kind: "action",
            state: makeState("tab-mac-sec"),
            effects: {
              urlChanged: false,
              url: "https://example.com",
              title: "Example",
              newConsoleErrors: [],
              dialogsHandled: [],
              openedTabIds: [],
            },
          };
        }
        return { kind: "evaluate", value: 42 };
      },
      streamAttach: async () => {
        await attachGate.promise;
        return {
          state: makeState("tab-mac-sec", { viewerCount: 1 }),
          lastSeq: 0,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          ackWindow: 1,
        };
      },
      streamDetach: async (params) => {
        detachCalls.push(params.viewerId);
        return { detached: true };
      },
      streamAck: async () => ({ ok: true }),
    };

    browsers.registry.registerHostNode(fakeNode);
    await browsers.open("task-a", undefined, { node: "ssh:mac-remote" });

    // Cross-machine executeCommand MUST NOT forward Linux workspaceRoot to Mac node!
    await browsers.executeCommand(
      "task-a",
      undefined,
      "tab-mac-sec",
      { kind: "evaluate", expression: "40 + 2" },
      { actor: "agent" },
    );
    expect(receivedWorkspaceRoots.at(-1)).toBeUndefined();

    // Refcounted activeAgentOps: two concurrent agent commands -> finishing first keeps control === "agent"!
    const c1 = browsers.executeCommand(
      "task-a",
      undefined,
      "tab-mac-sec",
      { kind: "click", x: 10, y: 10 },
      { actor: "agent", agentLabel: "Worker" },
    );
    const c2 = browsers.executeCommand(
      "task-a",
      undefined,
      "tab-mac-sec",
      { kind: "click", x: 20, y: 20 },
      { actor: "agent", agentLabel: "Worker" },
    );
    await tick(5);
    const duringBoth = await browsers.list("task-a", undefined);
    expect(duringBoth.browsers[0]?.control).toBe("agent");

    firstGate.resolve();
    await c1;
    const afterFirst = await browsers.list("task-a", undefined);
    expect(afterFirst.browsers[0]?.control).toBe("agent");

    failControl = true;
    const pendingControl = browsers.control(
      "task-a",
      undefined,
      "tab-mac-sec",
      { kind: "takeover" },
    );
    await takeover.promise;
    secondGate.resolve();
    await c2;
    rejected.resolve();
    await expect(pendingControl).rejects.toThrow("node rejected control");
    const afterSecond = await browsers.list("task-a", undefined);
    expect(afterSecond.browsers[0]?.control).toBe("idle");

    // #applyControl rolls back when node rejects control transition.
    failControl = true;
    await expect(
      browsers.control("task-a", undefined, "tab-mac-sec", {
        kind: "takeover",
      }),
    ).rejects.toThrow("node rejected control");
    const afterFailedControl = await browsers.list("task-a", undefined);
    expect(afterFailedControl.browsers[0]?.control).toBe("idle");
    failControl = false;

    // Human takeover blocks agent browser_close with browser_control_conflict.
    await browsers.control("task-a", undefined, "tab-mac-sec", {
      kind: "takeover",
    });
    const tools = browserMcpTools({
      browsers,
      owner: () => "task-a",
      isLeader: () => false,
    });
    const closeTool = tools.find((tool) => tool.name === "browser_close");
    expect(closeTool).toBeDefined();
    if (closeTool === undefined) {
      throw new Error("browser_close tool missing");
    }
    const closeDuringHuman = await closeTool.handler(
      { browserId: "tab-mac-sec" },
      { signal: new AbortController().signal },
    );
    expect(
      typeof closeDuringHuman === "object" && closeDuringHuman.isError,
    ).toBe(true);
    expect(JSON.stringify(closeDuringHuman)).toContain(
      "browser_control_conflict",
    );

    // secretTaint blocks screenshot, snapshot, network (without includeBody), wait (selector/url), AND browser_close!
    await browsers.control("task-a", undefined, "tab-mac-sec", {
      kind: "secretTaint",
      enabled: true,
    });
    const secretBlockedCommands = [
      { kind: "screenshot" },
      { kind: "snapshot" },
      { kind: "network" },
      { kind: "wait", selector: "input" },
      { kind: "wait", url: "token=" },
    ] as const;
    for (const cmd of secretBlockedCommands) {
      await expect(
        browsers.executeCommand("task-a", undefined, "tab-mac-sec", cmd, {
          actor: "agent",
        }),
      ).rejects.toMatchObject({ problem: { code: "browser_policy_denied" } });
    }
    const closeDuringSecret = await closeTool.handler(
      { browserId: "tab-mac-sec" },
      { signal: new AbortController().signal },
    );
    expect(
      typeof closeDuringSecret === "object" && closeDuringSecret.isError,
    ).toBe(true);
    expect(JSON.stringify(closeDuringSecret)).toContain(
      "browser_policy_denied",
    );

    // Mid-attach socket drop cleans up viewer and calls streamDetach (P1 viewer leak fix).
    const pendingAttach = browsers.attach("task-a", undefined, {
      browserId: "tab-mac-sec",
      viewerId: "viewer-drop-midflight",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: 77,
    });
    await tick(5);
    wire.dropSocket(77);
    attachGate.resolve();
    await expect(pendingAttach).rejects.toMatchObject({
      problem: { code: "browser_unavailable" },
    });
    expect(detachCalls).toContain("viewer-drop-midflight");
    const afterDrop = await browsers.list("task-a", undefined);
    expect(afterDrop.browsers[0]?.viewerCount).toBe(0);
  });

  it("P1-1 + P1-6: wire.snapshot reflects live tab state mutations and registerClientHost pre-subscribes owner socket", async () => {
    const wire = createWire();
    const sentFrames: {
      readonly socketId?: number;
      readonly target?: string;
      readonly frame: unknown;
    }[] = [];
    wire.attachSink((addressed) => {
      sentFrames.push({
        ...(addressed.socketId !== undefined
          ? { socketId: addressed.socketId }
          : {}),
        ...(addressed.target !== undefined ? { target: addressed.target } : {}),
        frame: addressed.frame,
      });
    });

    const dataDir = mkdtempSync(join(tmpdir(), "yuki-r4-host-"));
    const browsers = new TaskBrowsers({
      wire,
      now: () => 1000,
      workspace: {
        where: async (owner): Promise<BrowserWorkspaceBinding> => ({
          scope: ownerScope(owner),
          path: dataDir,
          machineId: "primary-1",
          local: true,
        }),
      },
      primary: { id: "primary-1", name: "Primary" },
      dataDir,
      warn: () => {},
      timer: false,
    });
    cleanups.push(async () => {
      await browsers.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    });

    // Register a reverse client browser node on socket 42 WITHOUT calling wire.subscribe first (P1-6).
    const registered = browsers.registerClientHost(
      {
        nodeId: "client-presub-test",
        label: "MacBook Pro",
        platform: "darwin",
        arch: "arm64",
        defaultMode: "managed",
        supportedModes: ["managed"],
        capabilities: {
          managed: true,
          attach: false,
          headless: true,
          persistentProfiles: true,
          maxTabs: 8,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
      },
      42,
    );

    // Immediately dispatch a reverse `open` on this node; owner socket 42 receives the command frame!
    const openPromise = browsers.open("task-snap", undefined, {
      node: registered.nodeId,
      url: "https://initial.test",
    });
    await tick(10);
    const cmdFrame = sentFrames.find(
      (entry) =>
        entry.socketId === 42 &&
        entry.target === registered.commandTarget &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "type" in entry.frame &&
        (entry.frame as { type?: unknown }).type === "event" &&
        (entry.frame as { name?: unknown }).name === "command",
    );
    expect(cmdFrame).toBeDefined();
    const cmdData = (
      cmdFrame?.frame as {
        data?: { commandId?: string };
      }
    )?.data;
    expect(typeof cmdData?.commandId).toBe("string");

    browsers.handleClientHostReply(
      {
        kind: "result",
        nodeId: registered.nodeId,
        commandId: cmdData?.commandId ?? "",
        ok: true,
        result: {
          kind: "open",
          browserId: "tab-live-snap",
          mode: "managed",
          profile: { kind: "named", name: "default" },
          state: {
            ...makeState("tab-live-snap"),
            url: "https://initial.test",
            title: "Initial",
          },
          startedAt: Date.now(),
        },
      },
      42,
    );
    const opened = await openPromise;
    expect(opened.browser.browserId).toBe("tab-live-snap");

    // Push a state event updating URL/title/secretTaint via client host reply and check wire.snapshot (P1-1).
    browsers.handleClientHostReply(
      {
        kind: "event",
        nodeId: registered.nodeId,
        event: {
          kind: "state",
          state: {
            ...makeState("tab-live-snap", { control: "secretTaint" }),
            url: "https://updated.test/vault",
            title: "Vault",
          },
        },
      },
      42,
    );

    const snapshot = wire.snapshot(browserEventTarget("tab-live-snap"));
    expect(snapshot).toBeDefined();
    const stateSection = snapshot?.sections.state as
      | BrowserTabState
      | undefined;
    expect(stateSection?.url).toBe("https://updated.test/vault");
    expect(stateSection?.title).toBe("Vault");
    expect(stateSection?.control).toBe("secretTaint");
    expect(stateSection?.secretTaint).toBe(true);
    if (!stateSection) {
      throw new Error("Expected a state section");
    }
    browsers.handleClientHostReply(
      {
        kind: "event",
        nodeId: registered.nodeId,
        event: {
          kind: "state",
          state: {
            ...stateSection,
            title: "Unlocked",
            loading: true,
            consoleErrorCount: 2,
          },
        },
      },
      42,
    );
    const latest = wire.snapshot(browserEventTarget("tab-live-snap"));
    expect(latest?.revisions.state).not.toBe(snapshot?.revisions.state);
  });
});
