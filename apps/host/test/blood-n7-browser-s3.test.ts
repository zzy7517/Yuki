/**
 * Wave 12 Track 12-4 (`S3`) verification suite:
 * - Static & contract parity gate for `native/server/domain_browser.blood` against
 *   `@yuki/client-contracts` (`OPERATION_ACTIONS`, `DYNAMIC_STATE_TARGET_SECTIONS`,
 *   `BROWSER_HOST_ACTIONS`, `BROWSER_WORKSPACE_ACTIONS`).
 * - Full runtime schema validation via `runtime-schema-validator.ts` for ALL 14 browser
 *   Wire ops (`OperationArgs` + `OperationResults`), BOTH dynamic state target families
 *   (`taskWorkspace.browsers.<browserId>` & `browserHost.commands.<nodeId>`), and
 *   `BrowserHostCommandEvent` / `WorkspaceBrowserEvent`.
 * - Live 5-frame NDJSON stdio companion protocol compatibility test (`ready` / `command` /
 *   `result` / `event` / `shutdown`) against real `src/browser-companion.ts`, real
 *   `BrowserEngine` (over in-memory `FakeCdpSocket`), and `browser-agent.mjs` in an
 *   isolated temp directory (ZERO `~/.yuki` touches, ZERO network).
 */
import { BrowserEngine, type CdpSocket } from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_HOST_ACTIONS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  BROWSER_WORKSPACE_ACTIONS,
  DYNAMIC_STATE_TARGET_SECTIONS,
  OPERATION_ACTIONS,
  type BrowserTabState,
} from "@yuki/client-contracts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  validateExportedType,
  validateOperationArgs,
  validateOperationResult,
  validateStateSnapshot,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import {
  parseCompanionCliArgs,
  runBrowserCompanionStdio,
} from "@yuki/browser-engine/companion";
import { FakeCdpSocket } from "./browser-fake-socket";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const domainBrowserBloodPath = join(
  repoRoot,
  "native",
  "server",
  "domain_browser.blood",
);
const browserAgentEntryPath = join(
  repoRoot,
  "packages",
  "browser-engine",
  "bin",
  "browser-agent.mjs",
);

const VALID_JPEG_BASE64 = Buffer.from(
  "ffd8ffe000104a4649460001010000010001ffd9",
  "hex",
).toString("base64");

const cleanups: (() => void)[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

class MinimalFakeCdpServer {
  #nextTarget = 1;
  #nextSession = 1;
  readonly #sessions = new Map<string, { targetId: string; url: string }>();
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
        for (const sock of this.#sockets) {
          sock.close();
        }
        for (const fn of exitListeners) {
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
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.id !== "number" ||
      typeof parsed.method !== "string"
    ) {
      return;
    }
    const reqId = parsed.id;
    const method = parsed.method;
    const params = isRecord(parsed.params) ? parsed.params : undefined;
    const sessionId =
      typeof parsed.sessionId === "string" && parsed.sessionId !== ""
        ? parsed.sessionId
        : undefined;
    const reply = (result: Record<string, unknown>) => {
      socket.deliver(JSON.stringify({ id: reqId, result }));
    };
    const sess =
      sessionId !== undefined ? this.#sessions.get(sessionId) : undefined;
    switch (method) {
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
      case "Page.stopScreencast":
      case "Target.disposeBrowserContext":
        reply({});
        return;
      case "Target.createBrowserContext":
        reply({ browserContextId: `ctx-${String(this.#nextTarget)}` });
        return;
      case "Target.createTarget": {
        const targetId = `target-${String(this.#nextTarget++)}`;
        reply({ targetId });
        return;
      }
      case "Target.attachToTarget": {
        const newSessionId = `sess-${String(this.#nextSession++)}`;
        const targetId =
          typeof params?.targetId === "string" ? params.targetId : "";
        this.#sessions.set(newSessionId, { targetId, url: "about:blank" });
        reply({ sessionId: newSessionId });
        return;
      }
      case "Target.closeTarget": {
        const targetId =
          typeof params?.targetId === "string" ? params.targetId : "";
        for (const [sid, info] of this.#sessions.entries()) {
          if (info.targetId === targetId) {
            this.#sessions.delete(sid);
          }
        }
        reply({ success: true });
        return;
      }
      case "Page.navigate": {
        const url =
          typeof params?.url === "string" ? params.url : "about:blank";
        if (sess !== undefined) {
          sess.url = url;
        }
        reply({ frameId: "frame-1" });
        if (sessionId !== undefined) {
          socket.deliver(
            JSON.stringify({
              method: "Page.frameNavigated",
              sessionId,
              params: { frame: { id: "frame-1", url } },
            }),
          );
          socket.deliver(
            JSON.stringify({
              method: "Page.loadEventFired",
              sessionId,
              params: { timestamp: Date.now() / 1000 },
            }),
          );
        }
        return;
      }
      case "Page.getNavigationHistory":
        reply({
          currentIndex: 0,
          entries: [
            {
              id: 1,
              url: sess?.url ?? "about:blank",
              title: "Mock Page",
            },
          ],
        });
        return;
      case "Page.startScreencast":
        reply({});
        if (sessionId !== undefined) {
          this.emitScreencastFrame(sessionId, VALID_JPEG_BASE64, 1);
        }
        return;
      case "Runtime.evaluate":
        reply({ result: { type: "string", value: "Mock Page" } });
        return;
      default:
        reply({});
    }
  }
}

describe("S3 Blood browser domain (`domain_browser.blood`) & companion protocol", () => {
  it("exports exact 14 canonical P1 ops, 2 dynamic state target families, required module hooks, and zero float/libm ops", () => {
    expect(existsSync(domainBrowserBloodPath)).toBe(true);
    const src = readFileSync(domainBrowserBloodPath, "utf8");

    // Extract op descriptors from `domain_browser_ops()`
    const opsBlockMatch =
      /pub fn domain_browser_ops\(\) -> Vec<HostWireOpDesc> \{([\s\S]*?)^\}/mu.exec(
        src,
      );
    expect(opsBlockMatch).not.toBeNull();
    const opsBlock = opsBlockMatch?.[1] ?? "";
    const declaredOps: string[] = [];
    for (const m of opsBlock.matchAll(
      /HostWireOpDesc \{ name: "([^"]+)", target: "([^"]+)", action: "([^"]+)"/gu,
    )) {
      const [, name, target, action] = m;
      expect(name).toBe(`${target}.${action}`);
      declaredOps.push(name ?? "");
    }

    const expectedOps = [
      ...BROWSER_HOST_ACTIONS.map((a) => `browserHost.${a}`),
      ...BROWSER_WORKSPACE_ACTIONS.map((a) => `taskWorkspace.${a}`),
    ];
    expect(declaredOps).toHaveLength(14);
    expect(new Set(declaredOps)).toEqual(new Set(expectedOps));
    for (const op of declaredOps) {
      const [target, action] = op.split(".");
      if (target === "browserHost") {
        expect(OPERATION_ACTIONS.browserHost).toContain(action);
      } else {
        expect(target).toBe("taskWorkspace");
        expect(OPERATION_ACTIONS.taskWorkspace).toContain(action);
      }
    }

    // Required module exports for `w12-integrator`
    for (const sym of [
      "pub fn domain_browser_ops(",
      "pub fn domain_browser_dispatch(",
      "pub fn domain_browser_project_state(",
      "pub fn domain_browser_on_socket_drop(",
      "pub fn domain_browser_is_unordered(",
      "pub fn domain_browser_shutdown(",
    ]) {
      expect(src).toContain(sym);
    }

    // Exact 2 dynamic state target prefixes & zero float/libm dependencies in code
    expect(src).toContain('"taskWorkspace.browsers."');
    expect(src).toContain('"browserHost.commands."');
    expect(DYNAMIC_STATE_TARGET_SECTIONS["taskWorkspace.browsers.*"]).toEqual([
      "state",
      "status",
    ]);
    expect(DYNAMIC_STATE_TARGET_SECTIONS["browserHost.commands.*"]).toEqual([
      "status",
    ]);
    const codeOnly = src.replaceAll(/\/\/[^\n]*/gu, "");
    expect(codeOnly).not.toMatch(/\.floor\(/u);
    expect(codeOnly).not.toMatch(/\bf64\b/u);
    expect(codeOnly).not.toMatch(/\bf32\b/u);
  });

  it("validates ALL 14 browser op args/results and BOTH dynamic state target schemas against @yuki/client-contracts", () => {
    const sampleState: BrowserTabState = {
      browserId: "br-1000-1",
      control: "idle",
      secretTaint: false,
      url: "https://example.com",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      consoleErrorCount: 0,
      viewport: { width: 1280, height: 800, dpr: 1.5 },
      viewerCount: 1,
      updatedAt: 10_010,
    };
    const sampleBrowserInfo = {
      ...sampleState,
      nodeId: "host:primary-1",
      nodeKind: "host" as const,
      nodeLabel: "This Computer",
      machineId: "primary-1",
      mode: "managed" as const,
      profile: { kind: "named" as const, name: "default" },
      open: true,
      startedAt: 10_000,
    };

    const opSamples: readonly {
      readonly target: string;
      readonly action: string;
      readonly args: unknown;
      readonly result: unknown;
    }[] = [
      {
        target: "browserHost",
        action: "register",
        args: {
          nodeId: "mac-desk-1",
          label: "MacBook Pro",
          platform: "darwin",
          arch: "arm64",
          defaultMode: "attach",
          supportedModes: ["managed", "attach"],
          capabilities: {
            managed: true,
            attach: true,
            headless: false,
            persistentProfiles: true,
            maxTabs: 8,
            maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          },
        },
        result: {
          nodeId: "mac-desk-1",
          commandTarget: "browserHost.commands.mac-desk-1",
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          ackWindow: BROWSER_STREAM_ACK_WINDOW,
        },
      },
      {
        target: "browserHost",
        action: "unregister",
        args: { nodeId: "mac-desk-1", reason: "user_disabled" },
        result: { unregistered: true },
      },
      {
        target: "browserHost",
        action: "reply",
        args: {
          kind: "result",
          nodeId: "mac-desk-1",
          commandId: "cmd_1000-1",
          ok: true,
          result: { kind: "close", closed: true },
        },
        result: { accepted: true },
      },
      {
        target: "taskWorkspace",
        action: "browserNodes",
        args: { taskId: "task-1", refresh: true },
        result: {
          nodes: [
            {
              nodeId: "host:primary-1",
              kind: "host",
              label: "This Computer",
              machineId: "primary-1",
              platform: "linux",
              arch: "x64",
              status: "ready",
              isWorkspaceDefault: true,
              defaultMode: "managed",
              supportedModes: ["managed", "attach"],
              activeTabs: 1,
              capabilities: {
                managed: true,
                attach: true,
                headless: true,
                persistentProfiles: true,
                maxTabs: 16,
                maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
              },
            },
            {
              nodeId: "mac-desk-1",
              kind: "client",
              label: "MacBook Pro",
              platform: "darwin",
              arch: "arm64",
              status: "ready",
              isWorkspaceDefault: false,
              defaultMode: "attach",
              supportedModes: ["managed", "attach"],
              activeTabs: 0,
              capabilities: {
                managed: true,
                attach: true,
                headless: false,
                persistentProfiles: true,
                maxTabs: 8,
                maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
              },
            },
          ],
          defaultNodeId: "host:primary-1",
        },
      },
      {
        target: "taskWorkspace",
        action: "browserList",
        args: { taskId: "task-1" },
        result: { browsers: [sampleBrowserInfo] },
      },
      {
        target: "taskWorkspace",
        action: "browserOpen",
        args: {
          taskId: "task-1",
          url: "https://example.com",
          node: "workspace",
          mode: "managed",
          profile: { kind: "named", name: "default" },
          viewport: { width: 1280, height: 800, dpr: 1.5 },
        },
        result: { browser: sampleBrowserInfo },
      },
      {
        target: "taskWorkspace",
        action: "browserClose",
        args: { taskId: "task-1", browserId: "br-1000-1" },
        result: { closed: true },
      },
      {
        target: "taskWorkspace",
        action: "browserAttach",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          viewerId: "viewer-1",
          viewport: { width: 1280, height: 800, dpr: 1.5 },
          quality: 80,
        },
        result: {
          browser: sampleBrowserInfo,
          lastSeq: 0,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          ackWindow: BROWSER_STREAM_ACK_WINDOW,
        },
      },
      {
        target: "taskWorkspace",
        action: "browserDetach",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          viewerId: "viewer-1",
        },
        result: { detached: true },
      },
      {
        target: "taskWorkspace",
        action: "browserFrameAck",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          viewerId: "viewer-1",
          seq: 1,
        },
        result: { ok: true },
      },
      {
        target: "taskWorkspace",
        action: "browserNavigate",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          action: { kind: "url", url: "https://example.com/next" },
        },
        result: { state: sampleState },
      },
      {
        target: "taskWorkspace",
        action: "browserInput",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          event: {
            kind: "mouse",
            action: "down",
            x: 100,
            y: 200,
            button: "left",
          },
        },
        result: { ok: true },
      },
      {
        target: "taskWorkspace",
        action: "browserControl",
        args: {
          taskId: "task-1",
          browserId: "br-1000-1",
          action: { kind: "secretTaint", enabled: true },
        },
        result: {
          state: {
            ...sampleState,
            control: "secretTaint",
            secretTaint: true,
          },
        },
      },
      {
        target: "taskWorkspace",
        action: "browserConsole",
        args: { taskId: "task-1", browserId: "br-1000-1" },
        result: {
          entries: [
            {
              level: "error",
              text: "Uncaught ReferenceError: x",
              timestamp: 10_015,
              url: "https://example.com/app.js",
              lineNumber: 42,
            },
          ],
        },
      },
    ];

    expect(opSamples).toHaveLength(14);
    for (const sample of opSamples) {
      expect(
        validateOperationArgs(sample.target, sample.action, sample.args),
      ).toEqual([]);
      expect(
        validateOperationResult(sample.target, sample.action, sample.result),
      ).toEqual([]);
    }

    // Validate BOTH dynamic state targets across all HITL control variants
    for (const stateVariant of [
      sampleState,
      {
        ...sampleState,
        control: "agent",
        secretTaint: false,
        activeAgentLabel: "Coder",
      },
      { ...sampleState, control: "human", secretTaint: false },
      { ...sampleState, control: "secretTaint", secretTaint: true },
    ]) {
      expect(
        validateStateSnapshot("taskWorkspace.browsers.br-1000-1", {
          state: stateVariant,
          status: { open: true, viewerCount: 1 },
        }),
      ).toEqual([]);
    }
    expect(
      validateStateSnapshot("browserHost.commands.mac-desk-1", {
        status: { nodeId: "mac-desk-1", active: true },
      }),
    ).toEqual([]);

    // Validate Scenario B reverse command event & browser tab events
    expect(
      validateExportedType("BrowserHostCommandEvent", {
        nodeId: "mac-desk-1",
        commandId: "cmd_1000-1",
        command: {
          kind: "open",
          scope: "task:task-1:dir-1",
          url: "https://example.com",
          mode: "attach",
          attachPort: 9222,
          profile: { kind: "named", name: "default" },
          viewport: { width: 1280, height: 800, dpr: 1 },
        },
        issuedAt: 10_000,
      }),
    ).toEqual([]);
    expect(
      validateExportedType("WorkspaceBrowserEvent", {
        kind: "frame",
        browserId: "br-1000-1",
        viewerId: "viewer-1",
        seq: 1,
        jpegBase64: VALID_JPEG_BASE64,
        width: 1280,
        height: 800,
        timestamp: 10_015,
      }),
    ).toEqual([]);
  });

  it("drives real browser-companion.ts over the exact 5-frame NDJSON stdio protocol (ready/command/result/event/shutdown) compatible with browser-agent.mjs", async () => {
    // Verify `packages/browser-engine/bin/browser-agent.mjs` entrypoint and CLI arg parsing
    expect(existsSync(browserAgentEntryPath)).toBe(true);
    const agentSrc = readFileSync(browserAgentEntryPath, "utf8");
    expect(agentSrc).toContain("runBrowserCompanionCli");
    expect(agentSrc).toContain("runBrowserCompanionCli");

    const dir = mkdtempSync(join(tmpdir(), "yuki-s3-comp-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cliParsed = parseCompanionCliArgs([
      "--mode",
      "managed",
      "--attach-port",
      "9222",
      "--label",
      "BloodLocalCompanion",
      "--data-dir",
      dir,
    ]);
    expect(cliParsed).toEqual({
      defaultMode: "managed",
      attachPort: 9222,
      label: "BloodLocalCompanion",
      dataDir: dir,
    });

    const fakeCdp = new MinimalFakeCdpServer();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Record<string, unknown>[] = [];
    let buffer = "";
    const waiters: (() => void)[] = [];

    stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed)) {
            received.push(parsed);
          }
          for (const wake of waiters.splice(0)) {
            wake();
          }
        }
        nl = buffer.indexOf("\n");
      }
    });

    const waitFor = async (
      predicate: () => boolean,
      timeoutMs = 3000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for companion NDJSON frame; received=${JSON.stringify(received)}`,
          );
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    };

    const runPromise = runBrowserCompanionStdio({
      input: stdin,
      output: stdout,
      dataDir: dir,
      label: "BloodLocalCompanion",
      platform: "linux",
      arch: "x64",
      tabSweepIntervalMs: 0,
      probeEnvironment: async () => ({
        ok: true,
        platform: "linux",
        executablePath: "/usr/bin/chromium",
        source: "system",
        version: "Chromium 136",
        issues: [],
      }),
      probeAttach: async () => ({
        wsUrl: "ws://127.0.0.1:9222/devtools/browser/fake",
        browserVersion: "Chromium 136",
      }),
      createLocalEngine: ({ mode, onEvent }) =>
        new BrowserEngine({
          mode,
          socketFactory: fakeCdp.connect,
          launchManaged: fakeCdp.launchManaged,
          onEvent,
        }),
    });

    // Frame #1: `ready` with contract-valid `browserHost.register` payload (0 browsers launched yet!)
    await waitFor(() => received.some((f) => f.type === "ready"));
    expect(fakeCdp.launchedProcesses).toBe(0);
    const readyFrame = received.find((f) => f.type === "ready");
    expect(readyFrame?.type).toBe("ready");
    expect(
      validateOperationArgs(
        "browserHost",
        "register",
        readyFrame?.registration,
      ),
    ).toEqual([]);

    // Frame #2 (`command`: open) -> lazy spawn + Frame #3 (`result`: ok)
    stdin.write(
      `${JSON.stringify({
        type: "command",
        commandId: "cmd-open-1",
        command: {
          kind: "open",
          scope: "task:task-1:dir-1",
          url: "https://example.com",
          mode: "managed",
          profile: { kind: "named", name: "default" },
          viewport: BROWSER_DEFAULT_VIEWPORT,
        },
      })}\n`,
    );
    await waitFor(() =>
      received.some((f) => f.type === "result" && f.commandId === "cmd-open-1"),
    );
    expect(fakeCdp.launchedProcesses).toBe(1);
    const openResult = received.find(
      (f) => f.type === "result" && f.commandId === "cmd-open-1",
    );
    expect(openResult?.ok).toBe(true);
    const openPayload = isRecord(openResult?.result)
      ? openResult.result
      : undefined;
    const browserId =
      typeof openPayload?.browserId === "string" ? openPayload.browserId : "";
    expect(browserId.length).toBeGreaterThan(0);

    // Frame #2 (`command`: streamAttach) -> Frame #4 (`event`: frame) + Frame #3 (`result`: streamAttach)
    stdin.write(
      `${JSON.stringify({
        type: "command",
        commandId: "cmd-attach-1",
        command: {
          kind: "streamAttach",
          browserId,
          viewerId: "viewer-1",
          viewport: BROWSER_DEFAULT_VIEWPORT,
        },
      })}\n`,
    );
    await waitFor(
      () =>
        received.some(
          (f) => f.type === "result" && f.commandId === "cmd-attach-1",
        ) &&
        received.some(
          (f) =>
            f.type === "event" && isRecord(f.event) && f.event.kind === "frame",
        ),
    );
    const frameEvent = received.find(
      (f) =>
        f.type === "event" && isRecord(f.event) && f.event.kind === "frame",
    );
    expect(frameEvent?.type).toBe("event");
    expect(
      validateExportedType("WorkspaceBrowserEvent", frameEvent?.event),
    ).toEqual([]);

    // Policy rejection over companion bridge (`file://` blocked!)
    stdin.write(
      `${JSON.stringify({
        type: "command",
        commandId: "cmd-bad-url",
        command: {
          kind: "command",
          browserId,
          actor: "human",
          command: { kind: "navigate", url: "file:///etc/passwd" },
        },
      })}\n`,
    );
    await waitFor(() =>
      received.some(
        (f) => f.type === "result" && f.commandId === "cmd-bad-url",
      ),
    );
    const badUrlResult = received.find(
      (f) => f.type === "result" && f.commandId === "cmd-bad-url",
    );
    const badErr = isRecord(badUrlResult?.error)
      ? badUrlResult.error
      : undefined;
    expect(badUrlResult?.ok).toBe(false);
    expect(badErr?.code).toBe("browser_policy_denied");

    // Frame #5 (`shutdown`) -> clean teardown & managed process close
    stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
    await runPromise;
    expect(fakeCdp.closedProcesses).toBe(1);
  });
});
